package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

func TestCoveringArea(t *testing.T) {
	src := newSource("", time.Second)
	ctx := context.Background()
	home := query{rangeNM: logRangeNM}
	up := &upstreamResp{Now: 1}
	now := time.Now()
	src.last, src.lastAt = up, now
	if src.coveringArea(home) != nil {
		t.Fatal("detail snapshot treated as an area")
	}
	src.rememberArea(query{lat: .5, rangeNM: 50}, up, now)
	src.rememberArea(query{rangeNM: 10}, up, now)
	src.rememberArea(query{rangeNM: 50}, up, now.Add(-logSnapshotMaxAge))
	if src.coveringArea(home) != nil {
		t.Fatal("stale, narrow or partially overlapping circle accepted")
	}
	wide := query{lon: .1, rangeNM: 50}
	src.rememberArea(wide, up, now)
	if got := src.coveringArea(home); got == nil || got.Now != up.Now {
		t.Fatal("missed a fresh covering circle after a narrower client request")
	}
	src.rememberArea(home, &upstreamResp{Now: 2}, now.Add(time.Millisecond))
	if got := src.coveringArea(home); got == nil || got.Now != 2 {
		t.Fatal("missed the newest covering area exactly at the home")
	}
	if _, err := src.logSnapshot(ctx, home); err != nil {
		t.Fatalf("reuse required upstream: %v", err)
	}
}

func TestLogbookReuseMatchesOwnFetch(t *testing.T) {
	t.Setenv("OTEL_TRACES_SAMPLER", "always_on")
	exp := tracetest.NewInMemoryExporter()
	const in = `{"hex":"abcdef","lat":0,"lon":0,"alt_baro":5000,"gs":210,"dbFlags":1,"flight":"TEST01","t":"TEST"}`
	const out = `{"hex":"fedcba","lat":0.6,"lon":0,"alt_baro":9000,"dbFlags":1}`
	const private = `{"hex":"123456","lat":0,"lon":0,"dbFlags":8}`
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if strings.HasSuffix(r.URL.Path, "/50") {
			fmt.Fprintf(w, `{"ac":[%s,%s,%s]}`, in, private, out)
			return
		}
		fmt.Fprintf(w, `{"ac":[%s,%s]}`, in, private)
	}))
	defer server.Close()

	now := time.Date(2026, 1, 1, 13, 0, 0, 0, time.UTC)
	run := func(reuse bool) (logSummary, notice) {
		ns := newNotices(nil, time.Minute)
		ns.now = func() time.Time { return now }
		ns.next = 1
		ns.polled()
		src := newSource(server.URL, 0)
		lb, err := openLogbook("", src, ns)
		if err != nil {
			t.Fatal(err)
		}
		defer lb.db.Close()
		lb.now = func() time.Time { return now }
		h := lb.seen(0, 0)
		if reuse {
			src.telemetry = tracingTo(sdktrace.WithSyncer(exp))
			if _, err := src.frame(context.Background(), query{lat: .0001, rangeNM: 50, max: maxRecs}); err != nil {
				t.Fatal(err)
			}
		}
		lb.poll(context.Background(), h)
		s, err := lb.summary(h.lat, h.lon)
		n, ok := ns.after(0)
		if err != nil || !ok || s.aircraft != 1 || len(s.rares) != 1 || len(ns.ring) != 1 {
			t.Fatalf("reuse=%v: summary=%+v notice=%v err=%v", reuse, s, ok, err)
		}
		return s, n
	}

	own, ownNotice := run(false)
	reused, reusedNotice := run(true)
	if calls.Load() != 2 || !reflect.DeepEqual(own, reused) || !reflect.DeepEqual(ownNotice, reusedNotice) {
		t.Fatalf("own fetch and reuse differ (calls=%d, want 2)", calls.Load())
	}
	reuseSpan := false
	for _, s := range exp.GetSpans() {
		if s.Name == "logbook.poll" {
			reuseSpan = spanAttrs(s)["radar.cache.result"] == "snapshot"
		}
		if strings.Contains(fmt.Sprintf("%+v", s), "0.0001") {
			t.Fatal("span exposed a coordinate")
		}
	}
	if !reuseSpan {
		t.Fatal("missing reuse trace attribute")
	}
}

type scheduleTransport func(*http.Request) (*http.Response, error)

func (f scheduleTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestLogbookTurnsAndSharedSourceLimit(t *testing.T) {
	// A 130ms transport observes actual dispatch (server receipt has scheduler jitter).
	// Three homes must finish inside 10s with the production 1s interval even
	// with saturated frame and detail callers: at most two client slots per home
	// (one active and one priority bypass) ahead of its own slot.
	src := newSource("http://stub.invalid", time.Second)
	var starts []time.Time
	var kinds []sourceCaller
	frameStarted := make(chan struct{})
	releaseFrame := make(chan struct{})
	src.client.Transport = scheduleTransport(func(r *http.Request) (*http.Response, error) {
		starts = append(starts, time.Now())
		kinds = append(kinds, sourceCallerFrom(r.Context()))
		if len(starts) == 1 {
			close(frameStarted)
			<-releaseFrame
		}
		select {
		case <-time.After(130 * time.Millisecond):
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
		lat := "0"
		if kinds[len(kinds)-1] == callerLogbook {
			lat = strings.Split(r.URL.Path, "/")[4]
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(fmt.Sprintf(`{"ac":[{"hex":"abcdef","lat":%s,"lon":0}]}`, lat)))}, nil
	})
	lb, err := openLogbook("", src, newNotices(nil, time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	defer lb.db.Close()
	var homes []*logHome
	for i := range 3 {
		homes = append(homes, lb.seen(float64(i), 0))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	defer wg.Wait()
	defer cancel()
	worker := func(fn func(context.Context)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ctx.Err() == nil {
				fn(ctx)
			}
		}()
	}
	var counter atomic.Int32
	worker(func(ctx context.Context) {
		q := query{lat: float64(counter.Add(1)) / 10000, rangeNM: 10, max: maxRecs}
		_, _ = src.frame(ctx, q)
	})
	select {
	case <-frameStarted:
	case <-ctx.Done():
		t.Fatal("frame never reached source")
	}
	defer func() {
		select {
		case <-releaseFrame:
		default:
			close(releaseFrame)
		}
	}()
	pollDone := make(chan struct{})
	go func() {
		defer close(pollDone)
		for _, h := range homes {
			lb.poll(ctx, h)
		}
	}()
	worker(func(ctx context.Context) {
		_, _ = src.get(withSourceCaller(ctx, callerDetail), src.baseURL+"/api/v2/hex/abcdef")
	})
	for {
		src.turns.mu.Lock()
		bothWaiting := src.turns.clients > 0 && src.turns.polls > 0
		src.turns.mu.Unlock()
		if bothWaiting {
			close(releaseFrame)
			break
		}
		if ctx.Err() != nil {
			close(releaseFrame)
			<-pollDone
			t.Fatal("failed to establish simultaneous waiters")
		}
		time.Sleep(time.Millisecond)
	}
	<-pollDone
	if ctx.Err() != nil {
		t.Error("three homes did not finish within 10s")
	}
	cancel()
	wg.Wait()
	for i := 1; i < len(starts); i++ {
		if d := starts[i].Sub(starts[i-1]); d < time.Second {
			t.Errorf("upstream dispatch gap %v is below 1s", d)
		}
	}
	if len(kinds) < 3 || kinds[1] == callerLogbook || kinds[2] != callerLogbook {
		t.Errorf("waiting client should go first, then waiting logbook: %v", kinds)
	}
	for _, h := range homes {
		s, err := lb.summary(h.lat, h.lon)
		if err != nil || s.aircraft != 1 {
			t.Errorf("home not logged under continuous client load: %d, %v", s.aircraft, err)
		}
	}
}

func TestLogbookAllHomesWithClientsOnAndOff(t *testing.T) {
	for _, clients := range []bool{false, true} {
		t.Run(fmt.Sprintf("clients=%t", clients), func(t *testing.T) {
			var areas []string
			src := newSource("http://stub.invalid", 0)
			src.client.Transport = scheduleTransport(func(r *http.Request) (*http.Response, error) {
				parts := strings.Split(r.URL.Path, "/")
				areas = append(areas, parts[8])
				body := fmt.Sprintf(`{"ac":[{"hex":"abcdef","lat":%s,"lon":0}]}`, parts[4])
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
			})
			lb, err := openLogbook("", src, newNotices(nil, time.Minute))
			if err != nil {
				t.Fatal(err)
			}
			defer lb.db.Close()
			ctx := context.Background()
			if clients {
				if _, err := src.frame(ctx, query{rangeNM: 50, max: maxRecs}); err != nil {
					t.Fatal(err)
				}
			}
			for i := range 3 {
				h := lb.seen(float64(i), 0)
				lb.poll(ctx, h)
				s, err := lb.summary(h.lat, h.lon)
				if err != nil || s.aircraft != 1 {
					t.Fatalf("home %d not logged: count=%d, err=%v", i, s.aircraft, err)
				}
			}
			want := []string{"25", "25", "25"}
			if clients {
				want[0] = "50" // first home reused the client area, other two fetched
			}
			if !reflect.DeepEqual(areas, want) {
				t.Errorf("upstream ranges %v, want %v", areas, want)
			}
		})
	}
}
