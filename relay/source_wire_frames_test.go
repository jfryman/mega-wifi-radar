package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type wireWrites struct {
	mu    sync.Mutex
	at    []time.Time
	first chan struct{}
}

type wireTestConn struct {
	net.Conn
	ready  atomic.Bool
	writes *wireWrites
	hold   *atomic.Bool
}

func (c *wireTestConn) Write(p []byte) (int, error) {
	// Each small, bodyless request fits in one socket write. Don't
	// mistake later TLS alerts (including close_notify) for requests.
	ready := c.ready.Swap(false)
	if ready && c.hold.CompareAndSwap(true, false) {
		time.Sleep(220 * time.Millisecond)
	}
	n, err := c.Conn.Write(p)
	if ready && err == nil {
		c.writes.mu.Lock()
		c.writes.at = append(c.writes.at, time.Now())
		if len(c.writes.at) == 1 && c.writes.first != nil {
			close(c.writes.first)
		}
		c.writes.mu.Unlock()
	}
	return n, err
}

// GotConn runs after TLS negotiation. It only arms the meter;
// observations are made after the socket Write returns.
func (w *wireWrites) context(ctx context.Context) context.Context {
	return httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) {
		conn := info.Conn
		if tc, ok := conn.(*tls.Conn); ok {
			conn = tc.NetConn()
		}
		conn.(*sourceWriteConn).Conn.(*wireTestConn).ready.Store(true)
	}})
}

func (w *wireWrites) gaps(t *testing.T, n int) []time.Duration {
	t.Helper()
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.at) != n {
		t.Fatalf("got %d request writes, want %d", len(w.at), n)
	}
	var gaps []time.Duration
	for i := 1; i < n; i++ {
		gap := w.at[i].Sub(w.at[i-1])
		gaps = append(gaps, gap)
		if gap < time.Second {
			t.Errorf("wire gap %d: %v < 1s", i, gap)
		}
	}
	t.Logf("wire gaps: %v", gaps)
	return gaps
}

func (w *wireWrites) watch(src *source, dialDelay time.Duration, holdFirstWrite bool) *atomic.Int32 {
	dials := new(atomic.Int32)
	tr := src.client.Transport.(*http.Transport)
	dial := tr.DialContext
	hold := new(atomic.Bool)
	hold.Store(holdFirstWrite)
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if dials.Add(1) == 1 && dialDelay > 0 {
			select {
			case <-time.After(dialDelay):
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		conn, err := dial(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		// Inject the delay and measure the Write underneath the production
		// stamp, so the test does not measure a TLS write or trace callback.
		wire := conn.(*sourceWriteConn)
		wire.Conn = &wireTestConn{Conn: wire.Conn, writes: w, hold: hold}
		return wire, nil
	}
	return dials
}

// trustWireServer preserves the TLS and ALPN configuration set by newSource.
func trustWireServer(src *source, up *httptest.Server) {
	roots := x509.NewCertPool()
	roots.AddCert(up.Certificate())
	src.client.Transport.(*http.Transport).TLSClientConfig.RootCAs = roots
}

func wireOK(w http.ResponseWriter, r *http.Request) {
	fmt.Fprint(w, `{"ac":[]}`)
}

func TestWireSpacingTwoFrames(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(wireOK))
	defer up.Close()
	src := newSource(up.URL, time.Second)
	var writes wireWrites
	dials := writes.watch(src, 200*time.Millisecond, false)
	ctx := writes.context(context.Background())
	for i := range 2 {
		if _, err := src.frame(ctx, query{lat: float64(i), rangeNM: 25}); err != nil {
			t.Fatal(err)
		}
	}
	writes.gaps(t, 2)
	if got := dials.Load(); got != 1 {
		t.Errorf("second request did not reuse first connection: %d dials", got)
	}
}

func TestWireSpacingHeldWrite(t *testing.T) {
	for _, mode := range []string{"plain", "TLS"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			up := httptest.NewUnstartedServer(http.HandlerFunc(wireOK))
			if mode == "TLS" {
				up.StartTLS()
			} else {
				up.Start()
			}
			defer up.Close()
			src := newSource(up.URL, time.Second)
			if mode == "TLS" {
				trustWireServer(src, up)
			}
			var writes wireWrites
			dials := writes.watch(src, 0, true)
			ctx := writes.context(context.Background())
			for i := range 2 {
				if _, err := src.frame(ctx, query{lat: float64(i), rangeNM: 25}); err != nil {
					t.Fatal(err)
				}
			}
			writes.gaps(t, 2)
			if got := dials.Load(); got != 1 {
				t.Errorf("wanted one warm connection, got %d dials", got)
			}
		})
	}
}
