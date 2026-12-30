package main

import (
	"context"
	"net/http"
	"os"
	"strings"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// Like the web proxy, trace only requests with a traceparent, honoring the
// upstream sampling decision by default. Do not collect URLs or caller metadata.
type tracing struct {
	tracer      trace.Tracer
	prop        propagation.TraceContext
	allRequests bool
}

// newTracing returns nil when traces are off or can't be set up: the page works either way.
func newTracing() *tracing {
	if os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT") == "" && os.Getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") == "" {
		return nil
	}
	exp, err := otlptracehttp.New(context.Background())
	if err != nil {
		return nil
	}
	// Export is best-effort and batched; do not add relay log traffic on outage.
	otel.SetErrorHandler(otel.ErrorHandlerFunc(func(error) {}))
	return tracingTo(sdktrace.WithBatcher(exp))
}

func tracingTo(to sdktrace.TracerProviderOption) *tracing {
	service := os.Getenv("OTEL_SERVICE_NAME")
	if service == "" {
		service = "mwradar-relay"
	}
	opts := []sdktrace.TracerProviderOption{to, sdktrace.WithResource(resource.NewSchemaless(attribute.String("service.name", service)))}
	if os.Getenv("OTEL_TRACES_SAMPLER") == "" {
		opts = append(opts, sdktrace.WithSampler(sdktrace.ParentBased(sdktrace.NeverSample())))
	}
	return &tracing{tracer: sdktrace.NewTracerProvider(opts...).Tracer("own-traces"), allRequests: os.Getenv("OTEL_TRACES_SAMPLER") == "always_on"}
}

func method(m string) string {
	switch m {
	case "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS":
		return m
	}
	return "_OTHER"
}

// statusWriter remembers the status that went out.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 && code >= 200 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

// Unwrap lets http.ResponseController reach Flush and the deadlines (the reverse proxy uses it).
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// requests puts a span around every request; mux is the server's ServeMux, which knows the route.
func (t *tracing) requests(mux http.Handler) http.Handler {
	if t == nil {
		return mux
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parent := r.Header.Get("traceparent")
		if !strings.HasPrefix(r.URL.Path, "/v1/") || parent == "" && !t.allRequests {
			mux.ServeHTTP(w, r)
			return
		}
		// only traceparent: tracestate and baggage are free text of the caller's
		ctx := t.prop.Extract(r.Context(), propagation.MapCarrier{"traceparent": parent})
		ctx, span := t.tracer.Start(ctx, method(r.Method), trace.WithSpanKind(trace.SpanKindServer))
		if !span.IsRecording() {
			mux.ServeHTTP(w, r)
			return
		}
		defer span.End()
		r, sw := r.WithContext(ctx), &statusWriter{ResponseWriter: w}
		mux.ServeHTTP(sw, r)
		if sw.status == 0 {
			sw.status = http.StatusOK
		}
		if _, route, ok := strings.Cut(r.Pattern, " "); ok { // "GET /v1/frame", set by the mux
			span.SetName(method(r.Method) + " " + route)
			span.SetAttributes(attribute.String("http.route", route))
		}
		span.SetAttributes(attribute.String("http.request.method", method(r.Method)), attribute.Int("http.response.status_code", sw.status))
		if sw.status >= 500 {
			span.SetStatus(codes.Error, "")
		}
	})
}

type sourceCaller uint32

const (
	callerNone sourceCaller = iota
	callerFrame
	callerTrack
	callerDetail
	callerLogbook
)

func (c sourceCaller) String() string {
	return [...]string{"none", "frame", "track", "detail", "logbook"}[c]
}

type sourceCallerKey struct{}

func withSourceCaller(ctx context.Context, c sourceCaller) context.Context {
	if span := trace.SpanFromContext(ctx); span.IsRecording() {
		span.SetAttributes(attribute.String("radar.caller.kind", c.String()))
	}
	return context.WithValue(ctx, sourceCallerKey{}, c)
}

func sourceCallerFrom(ctx context.Context) sourceCaller {
	c, _ := ctx.Value(sourceCallerKey{}).(sourceCaller)
	return c
}

func sourceCache(ctx context.Context, result string) {
	if span := trace.SpanFromContext(ctx); span.IsRecording() {
		span.SetAttributes(attribute.String("radar.cache.result", result))
	}
}

func sourceRange(ctx context.Context, nm int) {
	if span := trace.SpanFromContext(ctx); span.IsRecording() {
		span.SetAttributes(attribute.Int("radar.range_nm", nm))
	}
}

// The holder is a snapshot taken before blocking, not a history of all owners
// during the wait. "none" includes unattributed snapshot reads by notices.
func (s *source) lock(ctx context.Context, caller sourceCaller, name string) {
	if s.telemetry == nil {
		s.mu.Lock()
		return
	}
	span := sourceWait(ctx, name)
	holder := sourceCaller(s.holder.Load())
	s.mu.Lock()
	s.holder.Store(uint32(caller))
	if span != nil {
		span.SetAttributes(attribute.String("radar.lock.holder", holder.String()))
		span.End()
	}
}

func (s *source) unlock() {
	if s.telemetry != nil {
		s.holder.Store(uint32(callerNone))
	}
	s.mu.Unlock()
}

// sourceWait leaves the context alone so the upstream call is a sibling span.
func sourceWait(ctx context.Context, name string) trace.Span {
	parent := trace.SpanFromContext(ctx)
	if !parent.IsRecording() {
		return nil
	}
	_, span := parent.TracerProvider().Tracer("own-traces").Start(ctx, name, trace.WithAttributes(attribute.String("radar.caller.kind", sourceCallerFrom(ctx).String())))
	return span
}

func endWait(span trace.Span) {
	if span != nil {
		span.End()
	}
}

// sourceHTTP measures the HTTP exchange through response headers. Never send
// tracing headers to external sources or attach a URL, headers or error text.
func sourceHTTP(client *http.Client, req *http.Request) (*http.Response, error) {
	parent := trace.SpanFromContext(req.Context())
	if !parent.IsRecording() {
		return client.Do(req)
	}
	ctx, span := parent.TracerProvider().Tracer("own-traces").Start(req.Context(), "GET "+req.URL.Hostname(),
		trace.WithSpanKind(trace.SpanKindClient),
		trace.WithAttributes(attribute.String("server.address", req.URL.Hostname())))
	defer span.End()
	res, err := client.Do(req.WithContext(ctx))
	if caller := sourceCallerFrom(ctx); caller != callerNone {
		span.SetAttributes(attribute.String("radar.caller.kind", caller.String()))
		if res != nil {
			span.SetAttributes(attribute.Int("http.response.status_code", res.StatusCode))
		}
	}
	if err != nil {
		span.SetStatus(codes.Error, "")
	} else if res.StatusCode >= 400 {
		span.SetStatus(codes.Error, "")
	}
	return res, err
}

// The asynchronous weather refresh keeps only trace context, not request
// cancellation or arbitrary values. Its own timeout still bounds the work.
func weatherTraceContext(ctx context.Context) context.Context {
	if span := trace.SpanFromContext(ctx); span.IsRecording() {
		return trace.ContextWithSpan(context.Background(), span)
	}
	return context.Background()
}
