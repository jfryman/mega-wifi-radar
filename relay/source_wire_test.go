package main

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestWireSpacingFrameThenLogbook(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(wireOK))
	defer up.Close()
	src := newSource(up.URL, time.Second)
	var writes wireWrites
	writes.watch(src, 200*time.Millisecond, false)
	ctx := writes.context(context.Background())
	if _, err := src.frame(ctx, query{rangeNM: 25}); err != nil {
		t.Fatal(err)
	}
	if _, err := src.logSnapshot(withSourceCaller(ctx, callerLogbook), query{lat: 1, rangeNM: 25}); err != nil {
		t.Fatal(err)
	}
	writes.gaps(t, 2)
}

func TestWireSpacingSaturated(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(130 * time.Millisecond)
		wireOK(w, r)
	}))
	defer up.Close()
	src := newSource(up.URL, time.Second)
	writes := wireWrites{first: make(chan struct{})}
	writes.watch(src, 0, false)
	var reused atomic.Int32
	ctx := httptrace.WithClientTrace(writes.context(context.Background()), &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			if info.Reused {
				reused.Add(1)
			}
		},
	})
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	// Put one frame in flight, then queue a frame, detail and three
	// non-overlapping logbook homes against the same source.
	errs := make(chan error, 6)
	go func() {
		_, err := src.frame(ctx, query{lat: 0, rangeNM: 25})
		errs <- err
	}()
	select {
	case <-writes.first:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	for i := 1; i < 6; i++ {
		go func() {
			q := query{lat: float64(i), rangeNM: 25}
			var err error
			switch i {
			case 1:
				_, err = src.frame(ctx, q)
			case 2:
				_, err = src.get(withSourceCaller(ctx, callerDetail), up.URL+"/api/v2/hex/abcdef")
			default:
				_, err = src.logSnapshot(withSourceCaller(ctx, callerLogbook), q)
			}
			errs <- err
		}()
	}
	for range 6 {
		if err := <-errs; err != nil {
			t.Error(err)
		}
	}
	gaps := writes.gaps(t, 6)
	if got := reused.Load(); got != 5 {
		t.Errorf("wanted five warm writes, reused %d connections", got)
	}
	slices.Sort(gaps)
	if median := gaps[len(gaps)/2]; median > 1020*time.Millisecond {
		t.Errorf("warm median gap %v exceeds 1.02s", median)
	}
}

func TestWireSpacingAfterFailure(t *testing.T) {
	for _, mode := range []string{"error", "429", "hangup", "timeout"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			started := make(chan struct{})
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/fail" {
					close(started)
					switch mode {
					case "error":
						w.WriteHeader(http.StatusBadGateway)
					case "429":
						w.WriteHeader(http.StatusTooManyRequests)
					default:
						<-r.Context().Done()
					}
					return
				}
				wireOK(w, r)
			}))
			defer up.Close()
			src := newSource(up.URL, time.Second)
			var writes wireWrites
			writes.watch(src, 0, false)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			wireCtx := writes.context(ctx)
			var ended time.Time
			if mode == "hangup" {
				// Cancel the downstream HTTP request while its upstream
				// call is in flight, as with a client disconnect.
				result := make(chan error, 1)
				relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					_, err := src.get(writes.context(r.Context()), up.URL+"/fail")
					ended = time.Now()
					result <- err
				}))
				defer relay.Close()
				clientCtx, hangup := context.WithCancel(ctx)
				defer hangup()
				req, err := http.NewRequestWithContext(clientCtx, http.MethodGet, relay.URL, nil)
				if err != nil {
					t.Fatal(err)
				}
				go func() {
					select {
					case <-started:
					case <-clientCtx.Done():
					}
					hangup()
				}()
				resp, err := relay.Client().Do(req)
				if resp != nil {
					resp.Body.Close()
				}
				if err == nil {
					t.Fatal("downstream request unexpectedly succeeded")
				}
				select {
				case err = <-result:
					if err == nil {
						t.Fatal("upstream call did not observe disconnect")
					}
				case <-ctx.Done():
					t.Fatal("upstream call not canceled")
				}
			} else {
				if mode == "timeout" {
					src.client.Timeout = 150 * time.Millisecond
				}
				_, err := src.get(wireCtx, up.URL+"/fail")
				ended = time.Now()
				if err == nil {
					t.Fatal("expected failed upstream call")
				}
			}
			if _, err := src.get(wireCtx, up.URL+"/ok"); err != nil {
				t.Fatal(err)
			}
			writes.gaps(t, 2)
			writes.mu.Lock()
			defer writes.mu.Unlock()
			// 'ended' is sampled just outside the call; the 1ms
			// guard should cover that handoff in ordinary scheduling.
			if d := writes.at[1].Sub(ended); d < 999*time.Millisecond {
				t.Errorf("gap from failure completion: %v", d)
			}
		})
	}
}

func TestWireSourceHTTP1ALPN(t *testing.T) {
	var hits atomic.Int32
	up := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.TLS.NegotiatedProtocol != "http/1.1" || r.ProtoMajor != 1 {
			t.Errorf("%s: negotiated ALPN %q, request protocol %s", r.URL.Path, r.TLS.NegotiatedProtocol, r.Proto)
		}
		switch r.URL.Path {
		case "/api/v3/lat/0.0000/lon/0.0000/dist/25":
			fmt.Fprint(w, `{"ac":[{"hex":"a00001","lat":0.1,"lon":0,"alt_baro":3000}]}`)
		case "/api/v2/hex/a00002":
			fmt.Fprint(w, `{"ac":[{"hex":"a00002","alt_baro":3000}]}`)
		case "/api/v2/hex/a00003":
			fmt.Fprint(w, `{"ac":[{"hex":"a00003","lat":0,"lon":0,"alt_baro":3000}]}`)
		case "/api/v3/lat/1.0000/lon/1.0000/dist/25":
			fmt.Fprint(w, `{"ac":[{"hex":"a00004","lat":1,"lon":1,"alt_baro":3000}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	up.EnableHTTP2 = true
	// EnableHTTP2 alone advertises only h2 in httptest.
	up.TLS = &tls.Config{
		NextProtos: []string{"h2", "http/1.1"},
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			if !slices.Equal(hello.SupportedProtos, []string{"http/1.1"}) {
				t.Errorf("ClientHello offered ALPN %q, want only http/1.1", hello.SupportedProtos)
			}
			return nil, nil
		},
	}
	up.StartTLS()
	defer up.Close()

	defaults := http.DefaultTransport.(*http.Transport)
	// Let net/http initialize its defaults before snapshotting them.
	defaults.Clone()
	protocols := func(tr *http.Transport) string {
		if tr.TLSClientConfig == nil {
			return fmt.Sprintf("%v (no TLS config)", tr.Protocols)
		}
		return fmt.Sprintf("%v ALPN=%q roots=%p", tr.Protocols, tr.TLSClientConfig.NextProtos, tr.TLSClientConfig.RootCAs)
	}
	before := protocols(defaults)
	src := newSource(up.URL, time.Second)
	defer src.client.CloseIdleConnections()
	trustWireServer(src, up)
	if before != protocols(defaults) {
		t.Fatal("building a source changed the default transport")
	}

	ctx := context.Background()
	f, err := src.frame(ctx, query{rangeNM: 25, max: maxRecs})
	if err != nil {
		t.Fatalf("frame: %v", err)
	}
	if len(f.recs) != 1 {
		t.Fatalf("frame: got %d records, want 1", len(f.recs))
	}

	version := "&v=" + strconv.Itoa(frameVer)
	check := func(name, url string, handler http.HandlerFunc, size int, found byte) {
		t.Helper()
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, url+version, nil))
		body := rec.Body.Bytes()
		if rec.Code != http.StatusOK || len(body) != size || body[3]&found == 0 {
			t.Fatalf("%s: expected a found-aircraft record, got status %d, body %q", name, rec.Code, body)
		}
	}
	check("detail", detailPath+"?icao=a00002", detailHandler(src), detailSize, dFound)
	g := geom{cellM: 60, levelCm: 375, baseM: 150, hiM: 300}
	check("track", trackPath+"?icao=a00003&p="+g.key(),
		trackHandler(src, flatDEM(150), newTurns(), nil), trackSize, kFound)

	lb, err := openLogbook("file:wire-alpn?mode=memory&cache=shared", src, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer lb.db.Close()
	// A different area from the frame: the poll must go to the wire.
	lb.poll(ctx, lb.seen(1, 1))
	summary, err := lb.summary(1, 1)
	if err != nil || summary.aircraft != 1 {
		t.Fatalf("logbook: got %d sightings, want 1 (err %v)", summary.aircraft, err)
	}
	if got := hits.Load(); got != 4 {
		t.Errorf("upstream got %d requests, want 4", got)
	}
}

func TestWireNoRedirectOrReplay(t *testing.T) {
	var replayHits atomic.Int32
	var badRequest atomic.Bool
	up := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 1 || r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
			badRequest.Store(true)
		}
		switch r.URL.Path {
		case "/redirect":
			http.Redirect(w, r, "/followed", http.StatusFound)
		case "/followed":
			badRequest.Store(true)
		case "/drop":
			replayHits.Add(1)
			c, _, err := http.NewResponseController(w).Hijack()
			if err == nil {
				c.Close()
			}
		default:
			wireOK(w, r)
		}
	}))
	up.EnableHTTP2 = true
	up.StartTLS()
	defer up.Close()
	src := newSource(up.URL, time.Second)
	trustWireServer(src, up)
	var writes wireWrites
	writes.watch(src, 0, false)
	var reused atomic.Bool
	ctx := writes.context(context.Background())
	if _, err := src.get(ctx, up.URL+"/warm"); err != nil {
		t.Fatal(err)
	}
	drop := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(i httptrace.GotConnInfo) {
			if i.Reused {
				reused.Store(true)
			}
		},
	})
	if _, err := src.get(drop, up.URL+"/drop"); err == nil {
		t.Fatal("expected closed connection error")
	}
	if !reused.Load() || replayHits.Load() != 1 {
		t.Errorf("expected one write on dead reused connection, reused=%t hits=%d", reused.Load(), replayHits.Load())
	}
	if _, err := src.get(ctx, up.URL+"/redirect"); err == nil {
		t.Fatal("expected redirect to return as an upstream error")
	}
	if badRequest.Load() {
		t.Error("request was redirected, not HTTP/1, or not bodyless")
	}
	writes.gaps(t, 3)
}

func TestWireLateWriteCannotUpdateClock(t *testing.T) {
	src := newSource("http://stub.invalid", 0)
	raw, peer := net.Pipe()
	defer raw.Close()
	defer peer.Close()
	wire := &sourceWriteConn{Conn: raw}

	release := make(chan struct{})
	defer close(release)
	stamped := make(chan error, 1)
	src.client.Transport = scheduleTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == "/first" {
			trace := httptrace.ContextClientTrace(r.Context())
			go func() {
				<-release
				trace.GotConn(httptrace.GotConnInfo{Conn: wire})
				_, err := wire.Write([]byte{0})
				stamped <- err
			}()
			return nil, fmt.Errorf("transport failure")
		}
		// Successful transports that don't use DialContext still advance
		// the clock at completion.
		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       io.NopCloser(strings.NewReader(`{"ac":[]}`)),
		}, nil
	})
	if _, err := src.get(context.Background(), src.baseURL+"/first"); err == nil {
		t.Fatal("expected a failed call")
	}
	before := time.Now()
	if _, err := src.get(context.Background(), src.baseURL+"/second"); err != nil {
		t.Fatal(err)
	}
	second := src.lastCall
	if second.Before(before) {
		t.Fatal("successful no-dial call did not advance the clock")
	}
	// Only now allow the older call's late trace and socket stamp to run.
	release <- struct{}{}
	if _, err := io.ReadFull(peer, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	if err := <-stamped; err != nil {
		t.Fatal(err)
	}
	if !second.Equal(src.lastCall) {
		t.Fatal("late write changed the shared clock")
	}
}
