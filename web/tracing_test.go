package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

const (
	traceID = "0af7651916cd43dd8448eb211c80319c"
	gateway = "b7ad6b7169203331"
	private = "nobody-may-see-this"
)

func traced(t *testing.T, tr *tracing, relay string) *httptest.Server {
	t.Helper()
	u, _ := url.Parse(relay)
	srv := httptest.NewServer(newHandler(u, config{Version: "1.2.3", ICAO: "KBNA", Lat: 36.1245, Lon: -86.6782, FixedHome: true}, embedded(), tr))
	t.Cleanup(srv.Close)
	return srv
}

func TestSpans(t *testing.T) {
	var asked http.Header
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { asked = r.Header; io.WriteString(w, "ok") }))
	gone := httptest.NewServer(nil)
	gone.Close()
	defer relay.Close()

	for _, c := range []struct {
		name, relay, path, flags string
		status                   int
		want                     []string // name, status and parent of each span, the innermost first
	}{
		{"passed on", relay.URL, "/v1/frame?lat=36.1245&lon=-86.6782&who=" + private, "01", 200, []string{"GET 127.0.0.1 Unset 200 < GET /v1/frame", "GET /v1/frame Unset 200 < gateway"}},
		{"another home", relay.URL, "/v1/frame?lat=1&lon=2", "01", 403, []string{"GET /v1/frame Unset 403 < gateway"}},
		{"relay gone", gone.URL, "/v1/terrain?who=" + private, "01", 502, []string{"GET 127.0.0.1 Error  < GET /v1/terrain", "GET /v1/terrain Error 502 < gateway"}},
		{"no such file", relay.URL, "/" + private, "01", 404, []string{"GET / Unset 404 < gateway"}},
		{"not chosen by the gateway", relay.URL, "/v1/terrain", "00", 200, nil},
		{"health check", relay.URL, "/healthz", "", 200, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			mem := tracetest.NewInMemoryExporter()
			srv := traced(t, tracingTo("mwradar-web", sdktrace.WithSyncer(mem)), c.relay)
			hdr := []string{"User-Agent", private, "Authorization", private, "tracestate", "who=" + private, "baggage", "who=" + private}
			if c.flags != "" {
				hdr = append(hdr, "traceparent", "00-"+traceID+"-"+gateway+"-"+c.flags)
			}
			if res, _ := get(t, srv.URL+c.path, hdr...); res.StatusCode != c.status {
				t.Fatalf("answer %d, want %d", res.StatusCode, c.status)
			}
			names := map[string]string{gateway: "gateway"}
			spans := mem.GetSpans()
			for _, s := range spans {
				names[s.SpanContext.SpanID().String()] = s.Name
				if s.SpanContext.TraceID().String() != traceID {
					t.Errorf("%s: the gateway's trace is not taken over", s.Name)
				}
			}
			var got []string
			for _, s := range spans {
				status := ""
				for _, a := range s.Attributes {
					switch a.Key {
					case "http.response.status_code":
						status = a.Value.Emit()
					case "http.route", "http.request.method", "server.address":
					default:
						t.Errorf("%s: %s does not belong in a span", s.Name, a.Key)
					}
				}
				if all := fmt.Sprintf("%+v", s); strings.Contains(all, private) || strings.Contains(all, "36.1245") || s.Status.Description != "" || len(s.Events) > 0 {
					t.Errorf("something private in %s", all)
				}
				if s.SpanKind == trace.SpanKindServer && (s.Status.Code == codes.Error) != (c.status >= 500) {
					t.Errorf("%s: status %v for a %d", s.Name, s.Status.Code, c.status)
				}
				got = append(got, fmt.Sprintf("%s %v %s < %s", s.Name, s.Status.Code, status, names[s.Parent.SpanID().String()]))
			}
			if strings.Join(got, "\n") != strings.Join(c.want, "\n") {
				t.Errorf("spans:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(c.want, "\n"))
			}
			if len(spans) == 2 && c.status == 200 {
				if want := "00-" + traceID + "-" + spans[0].SpanContext.SpanID().String() + "-01"; asked.Get("traceparent") != want || asked.Get("tracestate")+asked.Get("baggage") != "" {
					t.Errorf("the relay was handed %v", asked)
				}
			}
		})
	}
}

// Without the setting nothing is set up; with a collector that is gone the page answers as ever.
func TestCollectorGoneOrOff(t *testing.T) {
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
	t.Setenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "") // docker build sets it for its own steps
	if newTracing("mwradar-web") != nil {
		t.Fatal("traces are on without the setting")
	}
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:9")
	srv := traced(t, newTracing("mwradar-web"), "http://127.0.0.1:9")
	start := time.Now()
	for range 1000 {
		if res, _ := get(t, srv.URL+"/config.json", "traceparent", "00-"+traceID+"-"+gateway+"-01"); res.StatusCode != 200 {
			t.Fatalf("answer %d", res.StatusCode)
		}
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Errorf("1000 answers took %v", d)
	}
}
