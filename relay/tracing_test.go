package main

import (
	"context"
	"fmt"
	"go.opentelemetry.io/otel/codes"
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
	src.telemetry = tr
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
	if len(spans) != 8 {
		t.Fatalf("got %d spans, want 8", len(spans))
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
		var lock, interval, httpCall time.Duration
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
			case s.Name == "source.lock_wait":
				lock = s.EndTime.Sub(s.StartTime)
			case s.Name == "source.interval_wait":
				interval = s.EndTime.Sub(s.StartTime)
			case s.SpanKind == trace.SpanKindClient:
				httpCall = s.EndTime.Sub(s.StartTime)
				if len(s.Attributes) != 3 || spanAttrs(s)["server.address"] != "127.0.0.1" {
					t.Error("expected only the hostname on the client span")
				}
			}
		}
		t.Logf("trace %s: lock=%v interval=%v upstream HTTP=%v", id, lock, interval, httpCall)
		if httpCall < 150*time.Millisecond || id == second && (lock < 100*time.Millisecond || interval < 100*time.Millisecond || lock+interval < 300*time.Millisecond) {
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

func spanAttrs(s tracetest.SpanStub) map[string]string {
	m := map[string]string{}
	for _, a := range s.Attributes {
		m[string(a.Key)] = a.Value.Emit()
	}
	return m
}

func TestMeasurementSampling(t *testing.T) {
	t.Setenv("OTEL_TRACES_SAMPLER", "always_on")
	exp := tracetest.NewInMemoryExporter()
	tr := tracingTo(sdktrace.WithSyncer(exp))
	h := tr.requests(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
	for _, tc := range []struct {
		path, parent string
		want         int
	}{
		{"/v1/frame", "", 1},
		{"/v1/frame", "00-" + testTrace + "-0123456789abcdef-00", 1},
		{"/healthz", "00-" + testTrace + "-0123456789abcdef-01", 0},
	} {
		exp.Reset()
		r := httptest.NewRequest("GET", tc.path, nil)
		r.Header.Set("traceparent", tc.parent)
		h.ServeHTTP(httptest.NewRecorder(), r)
		spans := exp.GetSpans()
		if len(spans) != tc.want {
			t.Fatalf("%s parent=%q: got %d spans", tc.path, tc.parent, len(spans))
		}
		if tc.want == 1 && tc.parent != "" && (spans[0].SpanContext.TraceID().String() != testTrace || spans[0].Parent.SpanID().String() != "0123456789abcdef") {
			t.Fatal("always_on did not continue the unsampled trace")
		}
	}
}

func TestLogbookHoldsSourceLock(t *testing.T) {
	t.Setenv("OTEL_TRACES_SAMPLER", "always_on")
	exp := tracetest.NewInMemoryExporter()
	tr := tracingTo(sdktrace.WithSyncer(exp))
	entered := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/lat/12.3456/") {
			entered <- struct{}{}
			time.Sleep(180 * time.Millisecond)
		}
		fmt.Fprint(w, `{"ac":[]}`)
	}))
	defer upstream.Close()
	src := newSource(upstream.URL, 300*time.Millisecond)
	src.telemetry = tr
	lb, err := openLogbook("file:tracepoll?mode=memory&cache=shared", src, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer lb.db.Close()
	home := &logHome{key: "private-home", lat: 12.3456, lon: 45.6789, loc: time.UTC}
	done := make(chan struct{})
	go func() { defer close(done); lb.poll(context.Background(), home) }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("poll did not reach upstream")
	}
	mux := http.NewServeMux()
	mux.Handle("GET "+framePath, frameHandler(src, nil, nil, nil))
	r := httptest.NewRequest("GET", fmt.Sprintf("/v1/frame?v=%d&lat=40&lon=80", frameVer), nil)
	w := httptest.NewRecorder()
	tr.requests(mux).ServeHTTP(w, r)
	<-done
	if w.Code != 200 {
		t.Fatalf("frame status %d", w.Code)
	}
	var root, holder, child bool
	var pollID trace.SpanContext
	spans := exp.GetSpans()
	for _, s := range spans {
		a := spanAttrs(s)
		if s.Name == "logbook.poll" {
			root = !s.Parent.IsValid() && a["radar.caller.kind"] == "logbook"
			pollID = s.SpanContext
		}
		if s.Name == "source.lock_wait" && a["radar.caller.kind"] == "frame" {
			holder = a["radar.lock.holder"] == "logbook" && s.EndTime.Sub(s.StartTime) > 100*time.Millisecond
			t.Logf("frame holder=%s lock wait=%v", a["radar.lock.holder"], s.EndTime.Sub(s.StartTime))
		}
		if strings.Contains(fmt.Sprintf("%+v", s), "private-home") || strings.Contains(fmt.Sprintf("%+v", s), "12.3456") {
			t.Error("poll span exposes home identity or coordinates")
		}
	}
	for _, s := range spans {
		if s.SpanKind == trace.SpanKindClient && s.Parent.SpanID() == pollID.SpanID() && s.SpanContext.TraceID() == pollID.TraceID() {
			child = true
		}
	}
	if !root || !holder || !child {
		t.Fatalf("root=%v lock attribution=%v related client=%v", root, holder, child)
	}
}

func TestSourceErrorTracePrivacy(t *testing.T) {
	t.Setenv("OTEL_TRACES_SAMPLER", "always_on")
	exp := tracetest.NewInMemoryExporter()
	tr := tracingTo(sdktrace.WithSyncer(exp))
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(429) }))
	defer upstream.Close()
	src := newSource(upstream.URL, 0)
	src.telemetry = tr
	ctx, root := tr.tracer.Start(context.Background(), "test")
	q := query{lat: 12.3456, lon: 45.6789, rangeNM: 25}
	_, err := src.frame(ctx, q)
	if err == nil || !strings.Contains(err.Error(), upstream.URL+"/api/v3/lat/12.3456/lon/45.6789") {
		t.Fatal("test did not exercise the coordinate-bearing source.do error")
	}
	root.End()
	seen := false
	for _, s := range exp.GetSpans() {
		for _, secret := range []string{"12.3456", "45.6789", "http://", "/api/", "Too Many Requests"} {
			if strings.Contains(fmt.Sprintf("%+v", s), secret) {
				t.Errorf("span contains forbidden value %q", secret)
			}
		}
		if s.SpanKind == trace.SpanKindClient {
			seen = spanAttrs(s)["http.response.status_code"] == "429" && s.Status.Code == codes.Error
		}
	}
	if !seen {
		t.Fatal("missing sanitized upstream 429 status")
	}
}
