package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func serve(t *testing.T, relay http.Handler) *httptest.Server {
	t.Helper()
	up := httptest.NewServer(relay)
	t.Cleanup(up.Close)
	u, _ := url.Parse(up.URL)
	srv := httptest.NewServer(newHandler(u, config{Version: "1.2.3", ICAO: "KBNA", Lat: 36.1245, Lon: -86.6782, FixedHome: true}, embedded(), nil))
	t.Cleanup(srv.Close)
	return srv
}

func get(t *testing.T, u string, hdr ...string) (*http.Response, string) {
	t.Helper()
	req, _ := http.NewRequest("GET", u, nil)
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res, string(b)
}

// The relay sees the cart's own request: same path, same query, and its answer comes back byte for byte.
func TestRelayPassThrough(t *testing.T) {
	var gotPath, gotQuery string
	srv := serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotQuery = r.URL.Path, r.URL.RawQuery
		if r.URL.Query().Get("v") != "9" {
			http.Error(w, "relay speaks v9", http.StatusConflict)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Write([]byte("AR\x09\x00"))
	}))
	const q = "lat=36.1245&lon=-86.6782&range=25&max=96&n=0&w=0&v=9"
	res, body := get(t, srv.URL+"/v1/frame?"+q)
	if res.StatusCode != 200 || body != "AR\x09\x00" || res.Header.Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("frame: %d %q %q", res.StatusCode, body, res.Header.Get("Content-Type"))
	}
	if gotPath != "/v1/frame" || gotQuery != q {
		t.Fatalf("relay saw %s?%s", gotPath, gotQuery)
	}
	// A version mismatch reaches the browser as the relay's own 409, so the client can say RELAY VER?.
	if res, _ := get(t, srv.URL+"/v1/frame?lat=36.1245&lon=-86.6782&v=8"); res.StatusCode != http.StatusConflict {
		t.Fatalf("mismatch: %d", res.StatusCode)
	}
}

// Only the cart's read-only routes pass: nothing else on the relay, and no writes.
func TestRelayRoutesOnly(t *testing.T) {
	hit := false
	srv := serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hit = true }))
	for _, p := range relayPaths {
		hit = false
		if res, _ := get(t, srv.URL+p+"?lat=36.1245&lon=-86.6782&v=9"); res.StatusCode != 200 || !hit {
			t.Errorf("%s: %d, reached relay %v", p, res.StatusCode, hit)
		}
	}
	for _, p := range []string{"/v1/stats", "/v1/", "/v1/frame/x", "/healthz/x"} {
		hit = false
		if res, _ := get(t, srv.URL+p); hit || res.StatusCode == 200 {
			t.Errorf("%s reached the relay or was served: %d", p, res.StatusCode)
		}
	}
	res, err := http.Post(srv.URL+"/v1/frame", "text/plain", strings.NewReader("x"))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if hit || res.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST /v1/frame: %d, reached relay %v", res.StatusCode, hit)
	}
}

func TestRelayDown(t *testing.T) {
	u, _ := url.Parse("http://127.0.0.1:1")
	srv := httptest.NewServer(newHandler(u, config{Version: "dev"}, embedded(), nil))
	defer srv.Close()
	if res, _ := get(t, srv.URL+"/v1/frame?v=9"); res.StatusCode != http.StatusBadGateway {
		t.Fatalf("relay down: %d", res.StatusCode)
	}
	if res, body := get(t, srv.URL+"/healthz"); res.StatusCode != 200 || body != "ok\n" {
		t.Fatalf("healthz must not depend on the relay: %d %q", res.StatusCode, body)
	}
}

func TestConfigAndStatic(t *testing.T) {
	srv := serve(t, http.NotFoundHandler())
	res, body := get(t, srv.URL+"/config.json")
	var c config
	if err := json.Unmarshal([]byte(body), &c); err != nil || res.StatusCode != 200 {
		t.Fatalf("config: %d %v", res.StatusCode, err)
	}
	if c != (config{Version: "1.2.3", ICAO: "KBNA", Lat: 36.1245, Lon: -86.6782, FixedHome: true}) {
		t.Fatalf("config: %+v", c)
	}
	res, body = get(t, srv.URL+"/")
	if res.StatusCode != 200 || !strings.Contains(body, "js/main.js") {
		t.Fatalf("index: %d", res.StatusCode)
	}
	if res.Header.Get("ETag") != `"1.2.3"` || res.Header.Get("Cache-Control") != "no-cache" {
		t.Fatalf("index headers: %v", res.Header)
	}
	if res, _ := get(t, srv.URL+"/", "If-None-Match", `"1.2.3"`); res.StatusCode != http.StatusNotModified {
		t.Fatalf("revalidation: %d", res.StatusCode)
	}
	for _, p := range []string{"/js/main.js", "/js/proto.js", "/style.css", "/airports.json"} {
		res, _ := get(t, srv.URL+p)
		if res.StatusCode != 200 {
			t.Errorf("%s: %d", p, res.StatusCode)
		}
	}
	if res, _ := get(t, srv.URL+"/js/main.js"); !strings.Contains(res.Header.Get("Content-Type"), "javascript") {
		t.Errorf("main.js content type %q: modules need a JavaScript type", res.Header.Get("Content-Type"))
	}
}

// The relay keeps every home it is asked about (logbook polls, rare notices) for 30 days: by default a browser
// can only ask about the server's own.
func TestFixedHome(t *testing.T) {
	hits := 0
	relay := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits++ })
	srv := serve(t, relay)
	for _, p := range []string{"/v1/frame", "/v1/wx", "/v1/map", "/v1/log"} {
		for _, q := range []string{"lat=35.0424&lon=-89.9767", "lat=36.1245&lon=-89.9767", "lat=36.1245", "", "lat=x&lon=y"} {
			if res, _ := get(t, srv.URL+p+"?"+q+"&range=25&v=9"); res.StatusCode != http.StatusForbidden {
				t.Errorf("%s?%s: %d, want 403", p, q, res.StatusCode)
			}
		}
		if res, _ := get(t, srv.URL+p+"?lat=36.1245&lon=-86.6782&range=25&v=9"); res.StatusCode != 200 {
			t.Errorf("%s at home: %d", p, res.StatusCode)
		}
	}
	if hits != 4 {
		t.Errorf("the relay saw %d requests, want the 4 at home", hits)
	}
	// requests about an aircraft carry no home
	if res, _ := get(t, srv.URL+"/v1/detail?icao=a1b2c3&v=9"); res.StatusCode != 200 {
		t.Errorf("detail: %d", res.StatusCode)
	}

	up := httptest.NewServer(relay)
	defer up.Close()
	u, _ := url.Parse(up.URL)
	open := httptest.NewServer(newHandler(u, config{ICAO: "KBNA", Lat: 36.1245, Lon: -86.6782}, embedded(), nil))
	defer open.Close()
	if res, _ := get(t, open.URL+"/v1/frame?lat=35.0424&lon=-89.9767&v=9"); res.StatusCode != 200 {
		t.Errorf("-any-home: %d", res.StatusCode)
	}
}
