package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

const testTrace = "0123456789abcdef0123456789abcdef"

func TestRelayTracing(t *testing.T) {
	t.Setenv("OTEL_TRACES_SAMPLER", "")
	exp := tracetest.NewInMemoryExporter()
	tr := tracingTo(sdktrace.WithSyncer(exp))
	entered := make(chan struct{}, 2)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("traceparent") != "" {
			t.Error("trace context sent to external source")
		}
		entered <- struct{}{}
		time.Sleep(180 * time.Millisecond)
		fmt.Fprint(w, `{"ac":[]}`)
	}))
	defer upstream.Close()
	src := newSource(upstream.URL, 400*time.Millisecond)
	mux := http.NewServeMux()
	mux.Handle("GET "+framePath, frameHandler(src, nil, nil, nil))
	h := tr.requests(mux)
	call := func(lat int, id string) {
		r := httptest.NewRequest("GET", fmt.Sprintf("/v1/frame?v=%d&lat=%d&lon=83.1234&p=private-key", frameVer, lat), nil)
		r.Header.Set("traceparent", "00-"+id+"-0123456789abcdef-01")
		r.Header.Set("tracestate", "example=private-state")
		r.Header.Set("baggage", "example=private-baggage")
		r.Header.Set("X-Private", "private-header")
		r.RemoteAddr = "192.0.2.37:54321"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusOK {
			t.Errorf("unexpected response %d", w.Code)
		}
	}
	done := make(chan struct{})
	go func() { defer close(done); call(41, testTrace) }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("first request did not reach upstream")
	}
	second := "1123456789abcdef0123456789abcdef"
	call(42, second)
	<-done
	spans := exp.GetSpans()
	if len(spans) != 6 {
		t.Fatalf("got %d spans, want 6", len(spans))
	}
	servers := map[string]trace.SpanID{}
	for _, s := range spans {
		if s.SpanKind == trace.SpanKindServer && s.Name == "GET /v1/frame" {
			servers[s.SpanContext.TraceID().String()] = s.SpanContext.SpanID()
			if s.Parent.SpanID().String() != "0123456789abcdef" {
				t.Error("server did not continue the incoming parent")
			}
		}
	}
	for _, id := range []string{testTrace, second} {
		if !servers[id].IsValid() {
			t.Fatalf("no route span for trace %s", id)
		}
		var wait, httpCall time.Duration
		for _, s := range spans {
			if s.SpanContext.TraceID().String() != id {
				continue
			}
			for _, secret := range []string{"83.1234", "private-", "192.0.2.37", "lat=", "lon=", "p=", "http://", "/api/", "traceparent", "tracestate", "baggage"} {
				if strings.Contains(fmt.Sprintf("%+v", s), secret) {
					t.Errorf("span contains forbidden value %q", secret)
				}
			}
			if s.SpanKind == trace.SpanKindServer {
				continue
			}
			if s.Parent.SpanID() != servers[id] {
				t.Error("upstream span is not a child of the server span")
			}
			switch {
			case s.Name == "source.wait":
				wait = s.EndTime.Sub(s.StartTime)
			case s.SpanKind == trace.SpanKindClient:
				httpCall = s.EndTime.Sub(s.StartTime)
				if len(s.Attributes) != 1 || s.Attributes[0].Key != "server.address" || s.Attributes[0].Value.AsString() != "127.0.0.1" {
					t.Error("expected only the hostname on the client span")
				}
			}
		}
		t.Logf("trace %s: source.wait=%v upstream HTTP=%v", id, wait, httpCall)
		if httpCall < 150*time.Millisecond || id == second && wait < 300*time.Millisecond {
			t.Error("expected a slow source and a long second wait")
		}
	}
}

func TestTracingOffAndCollectorDown(t *testing.T) {
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
	t.Setenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/frame", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "unchanged") })
	if tr := newTracing(); tr != nil || tr.requests(mux) != mux {
		t.Fatal("disabled tracing should return the existing handler directly")
	}
	collector := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	collector.Close()
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", collector.URL)
	t.Setenv("OTEL_BSP_SCHEDULE_DELAY", "1")
	tr := newTracing()
	if tr == nil {
		t.Fatal("collector need not be up to initialize tracing")
	}
	srv := httptest.NewServer(tr.requests(mux))
	defer srv.Close()
	client := &http.Client{Timeout: time.Second}
	for range 4 {
		r, _ := http.NewRequest("GET", srv.URL+"/v1/frame", nil)
		r.Header.Set("traceparent", "00-"+testTrace+"-0123456789abcdef-01")
		res, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("collector outage affected response: %d", res.StatusCode)
		}
		time.Sleep(15 * time.Millisecond)
	}
}

func TestOtherSourceSpans(t *testing.T) {
	exp := tracetest.NewInMemoryExporter()
	tr := tracingTo(sdktrace.WithSyncer(exp))
	upstream := httptest.NewServer(http.NotFoundHandler())
	defer upstream.Close()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/frame", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		_, _ = newWx(upstream.URL).get(ctx, upstream.URL+"/sensitive?key=private")
		_, _ = newDEM(upstream.URL).tile(ctx, tileKey{z: 4, x: 3, y: 2})
		_, _ = newLights(upstream.URL).tile(ctx, tileKey{z: 4, x: 2, y: 3})
	})
	r := httptest.NewRequest("GET", "/v1/frame", nil)
	r.Header.Set("traceparent", "00-"+testTrace+"-0123456789abcdef-01")
	tr.requests(mux).ServeHTTP(httptest.NewRecorder(), r)
	spans := exp.GetSpans()
	if len(spans) != 4 {
		t.Fatalf("got %d spans, want three upstream spans and one server span", len(spans))
	}
	for _, s := range spans[:3] {
		if s.SpanKind != trace.SpanKindClient || s.Name != "GET 127.0.0.1" || len(s.Attributes) != 1 ||
			s.Attributes[0].Key != "server.address" || s.Attributes[0].Value.AsString() != "127.0.0.1" {
			t.Error("expected only source host on weather and tile spans")
		}
	}
}
