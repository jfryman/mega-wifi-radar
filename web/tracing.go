package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// Traces of the requests that come in and of the ones passed on to the relay (OpenTelemetry), off unless
// OTEL_EXPORTER_OTLP_ENDPOINT is set. A request is traced only if its caller's traceparent asks for it, so health
// checks cost nothing. A span holds method, route pattern, status and the relay's host: never the path as asked, the
// query (it carries the home's position), a header or an error's text.
type tracing struct {
	tracer trace.Tracer
	prop   propagation.TraceContext
}

// newTracing returns nil when traces are off or can't be set up: the page works either way.
func newTracing(service string) *tracing {
	if os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT") == "" && os.Getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") == "" {
		return nil
	}
	exp, err := otlptracehttp.New(context.Background())
	if err != nil {
		log.Printf("traces stay off: %v", err)
		return nil
	}
	var last atomic.Int64 // a collector that is gone gets one line in ten minutes
	otel.SetErrorHandler(otel.ErrorHandlerFunc(func(err error) {
		if now, l := time.Now().Unix(), last.Load(); now-l >= 600 && last.CompareAndSwap(l, now) {
			log.Printf("traces: %v", err)
		}
	}))
	return tracingTo(service, sdktrace.WithBatcher(exp))
}

func tracingTo(service string, to sdktrace.TracerProviderOption) *tracing {
	if os.Getenv("OTEL_SERVICE_NAME") == "" {
		os.Setenv("OTEL_SERVICE_NAME", service)
	}
	opts := []sdktrace.TracerProviderOption{to, sdktrace.WithResource(resource.Environment())}
	if os.Getenv("OTEL_TRACES_SAMPLER") == "" {
		opts = append(opts, sdktrace.WithSampler(sdktrace.ParentBased(sdktrace.NeverSample())))
	}
	return &tracing{tracer: sdktrace.NewTracerProvider(opts...).Tracer("own-traces")}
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
		if parent == "" {
			mux.ServeHTTP(w, r)
			return
		}
		// only traceparent: tracestate and baggage are free text of the caller's
		ctx := t.prop.Extract(r.Context(), propagation.MapCarrier{"traceparent": parent})
		ctx, span := t.tracer.Start(ctx, method(r.Method), trace.WithSpanKind(trace.SpanKindServer))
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

// calls puts a span around every request to the relay that belongs to a traced one, and passes the trace on.
func (t *tracing) calls(next http.RoundTripper) http.RoundTripper {
	if t == nil {
		return next
	}
	return roundTripper(func(r *http.Request) (*http.Response, error) {
		if !trace.SpanFromContext(r.Context()).IsRecording() {
			return next.RoundTrip(r)
		}
		ctx, span := t.tracer.Start(r.Context(), method(r.Method)+" "+r.URL.Hostname(), trace.WithSpanKind(trace.SpanKindClient),
			trace.WithAttributes(attribute.String("server.address", r.URL.Hostname()), attribute.String("http.request.method", method(r.Method))))
		defer span.End()
		r = r.Clone(ctx)
		r.Header.Del("tracestate")
		r.Header.Del("baggage")
		t.prop.Inject(ctx, propagation.HeaderCarrier(r.Header))
		res, err := next.RoundTrip(r)
		if err != nil {
			span.SetStatus(codes.Error, "") // the text would name addresses and the query
			return res, err
		}
		span.SetAttributes(attribute.Int("http.response.status_code", res.StatusCode))
		if res.StatusCode >= 400 {
			span.SetStatus(codes.Error, "")
		}
		return res, nil
	})
}

type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
