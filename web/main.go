// mwradar-web: MegaWiFi Radar in a browser. It serves the static client (embedded) and passes the client's
// /v1/ requests on to the relay, so the browser talks to one origin and the relay's contract stays exactly the
// cartridge's: no CORS, no second protocol. Go stdlib, plus OpenTelemetry for the traces (tracing.go). Lode: lode/web/web-client.md.
package main

import (
	"embed"
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"math"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

//go:embed static
var staticFS embed.FS

var version = "dev"

// config is what /config.json tells the client: the default home (a browser's own settings win) and the release.
type config struct {
	Version string  `json:"version"`
	ICAO    string  `json:"icao"`
	Lat     float64 `json:"lat"`
	Lon     float64 `json:"lon"`
	// FixedHome: the server passes only this home on to the relay (the default). The relay remembers every home
	// it is asked about for 30 days, logs the traffic around each every 10 s and raises its rare-aircraft notices
	// for all of them, so a page that anyone on the LAN can open must not be able to add homes.
	FixedHome bool `json:"fixedHome"`
}

// relayPaths are the relay routes a browser may reach through this server: the cart's own, read-only.
// homePaths are those that carry a home (lat, lon).
var (
	relayPaths = []string{"/v1/frame", "/v1/detail", "/v1/terrain", "/v1/track", "/v1/strip", "/v1/notice", "/v1/wx", "/v1/map", "/v1/log"}
	homePaths  = map[string]bool{"/v1/frame": true, "/v1/wx": true, "/v1/map": true, "/v1/log": true}
)

// homeOnly passes a request on only if it asks about the server's home (to the 4 decimals the cart sends).
func homeOnly(cfg config, next http.Handler) http.Handler {
	same := func(got string, want float64) bool {
		v, err := strconv.ParseFloat(got, 64)
		return err == nil && math.Abs(v-want) < 0.00006
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if !same(q.Get("lat"), cfg.Lat) || !same(q.Get("lon"), cfg.Lon) {
			http.Error(w, "this server shows one home: "+cfg.ICAO+" (start it with -any-home to allow others)", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func env(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func envFloat(name string, def float64) float64 {
	if v, err := strconv.ParseFloat(os.Getenv(name), 64); err == nil {
		return v
	}
	return def
}

// embedded is the client as built into the binary.
func embedded() fs.FS {
	sub, err := fs.Sub(staticFS, "static")
	if err != nil {
		log.Fatal(err)
	}
	return sub
}

// newHandler builds the whole server: static files, /config.json, /healthz and the relay pass-through.
func newHandler(relay *url.URL, cfg config, static fs.FS, tr *tracing) http.Handler {
	mux := http.NewServeMux()

	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(relay)
			r.Out.Host = relay.Host
			r.SetXForwarded()
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Printf("relay %s: %v", r.URL.Path, err)
			http.Error(w, "relay unreachable", http.StatusBadGateway)
		},
		Transport: tr.calls(&http.Transport{
			MaxIdleConnsPerHost:   8,
			IdleConnTimeout:       60 * time.Second,
			ResponseHeaderTimeout: 20 * time.Second,
		}),
	}
	for _, p := range relayPaths {
		if cfg.FixedHome && homePaths[p] {
			mux.Handle("GET "+p, homeOnly(cfg, proxy))
		} else {
			mux.Handle("GET "+p, proxy)
		}
	}

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprintln(w, "ok") })
	mux.HandleFunc("GET /config.json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(cfg)
	})

	files := http.FileServer(http.FS(static))
	etag := `"` + cfg.Version + `"`
	mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Embedded files have no modification time: the release is the validator, so a kiosk that reloads picks a
		// new build up at once and revalidates cheaply otherwise.
		h := w.Header()
		h.Set("Cache-Control", "no-cache")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		if cfg.Version != "dev" {
			h.Set("ETag", etag)
			if strings.Contains(r.Header.Get("If-None-Match"), etag) {
				w.WriteHeader(http.StatusNotModified)
				return
			}
		}
		files.ServeHTTP(w, r)
	}))
	return tr.requests(mux)
}

func main() {
	listen := flag.String("listen", env("WEB_LISTEN", ":8080"), "address to listen on (WEB_LISTEN)")
	relayURL := flag.String("relay", env("RELAY_URL", "http://localhost:8080"), "the relay's base URL (RELAY_URL)")
	icao := flag.String("icao", env("HOME_ICAO", "KBNA"), "default home airport's ICAO code (HOME_ICAO)")
	lat := flag.Float64("lat", envFloat("HOME_LAT", 36.1245), "default home latitude, degrees (HOME_LAT)")
	lon := flag.Float64("lon", envFloat("HOME_LON", -86.6782), "default home longitude, degrees (HOME_LON)")
	anyHome := flag.Bool("any-home", env("WEB_ANY_HOME", "") == "true", "let browsers pick other home airports; each one becomes a logbook home on the relay for 30 days (WEB_ANY_HOME=true)")
	dir := flag.String("static", env("WEB_STATIC", ""), "serve the client from this directory instead of the built-in copy: for development (WEB_STATIC)")
	flag.Parse()

	relay, err := url.Parse(*relayURL)
	if err != nil || relay.Host == "" {
		log.Fatalf("relay URL %q: want http://host:port", *relayURL)
	}
	cfg := config{Version: version, ICAO: strings.ToUpper(*icao), Lat: *lat, Lon: *lon, FixedHome: !*anyHome}
	log.Printf("mwradar-web %s on %s, relay %s, home %s (%.4f, %.4f), other homes allowed: %v", version, *listen, relay, cfg.ICAO, cfg.Lat, cfg.Lon, *anyHome)
	static := embedded()
	if *dir != "" {
		static = os.DirFS(*dir)
		cfg.Version = "dev"
	}
	srv := &http.Server{Addr: *listen, Handler: newHandler(relay, cfg, static, newTracing("mwradar-web")), ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(srv.ListenAndServe())
}
