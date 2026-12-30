package main

import (
	"context"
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
	mu sync.Mutex
	at []time.Time
}

func (w *wireWrites) context(ctx context.Context) context.Context {
	return httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{WroteRequest: func(info httptrace.WroteRequestInfo) {
		if info.Err == nil {
			w.mu.Lock()
			w.at = append(w.at, time.Now())
			w.mu.Unlock()
		}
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

func slowFirstDial(src *source) *atomic.Int32 {
	dials := new(atomic.Int32)
	tr, ok := src.client.Transport.(*http.Transport)
	if !ok { // Also run this witness unchanged against origin/main.
		tr = http.DefaultTransport.(*http.Transport)
	}
	tr = tr.Clone()
	dial := tr.DialContext
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if dials.Add(1) == 1 {
			select {
			case <-time.After(200 * time.Millisecond):
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return dial(ctx, network, addr)
	}
	src.client.Transport = tr
	return dials
}

func wireOK(w http.ResponseWriter, r *http.Request) {
	fmt.Fprint(w, `{"ac":[]}`)
}

func TestWireSpacingTwoFrames(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(wireOK))
	defer up.Close()
	src := newSource(up.URL, time.Second)
	dials := slowFirstDial(src)
	var writes wireWrites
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
