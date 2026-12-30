package main

import (
	"context"
	"strconv"
	"sync"
	"time"

	"go.opentelemetry.io/otel/attribute"
)

// sourceTurns schedules only upstream contenders (including cache lookups that
// may fetch). A queued poll yields to one client, then gets the next turn even
// when more clients are waiting. The logbook asks again for each home.
type sourceTurns struct {
	mu             sync.Mutex
	busy, yielded  bool
	clients, polls int
	changed        chan struct{}
}

func (g *sourceTurns) signal() {
	if g.changed != nil {
		close(g.changed)
		g.changed = nil
	}
}

func (g *sourceTurns) acquire(ctx context.Context, poll bool) error {
	g.mu.Lock()
	waiting := &g.clients
	if poll {
		waiting = &g.polls
	}
	*waiting++
	for {
		if err := ctx.Err(); err != nil {
			*waiting--
			if g.polls == 0 {
				g.yielded = false
			}
			g.signal()
			g.mu.Unlock()
			return err
		}
		if !g.busy && ((poll && (g.clients == 0 || g.yielded)) || (!poll && !g.yielded)) {
			*waiting--
			g.busy = true
			g.yielded = !poll && g.polls > 0
			g.mu.Unlock()
			return nil
		}
		if g.changed == nil {
			g.changed = make(chan struct{})
		}
		wake := g.changed
		g.mu.Unlock()
		select {
		case <-wake:
		case <-ctx.Done():
		}
		g.mu.Lock()
	}
}

func (g *sourceTurns) release() {
	g.mu.Lock()
	g.busy = false
	g.signal()
	g.mu.Unlock()
}

func (s *source) lockUpstream(ctx context.Context) error {
	caller := sourceCallerFrom(ctx)
	span := sourceWait(ctx, "source.lock_wait")
	defer endWait(span)
	if span != nil {
		span.SetAttributes(attribute.String("radar.lock.holder", sourceCaller(s.holder.Load()).String()))
	}
	if err := s.turns.acquire(ctx, caller == callerLogbook); err != nil {
		return err
	}
	s.mu.Lock()
	if s.telemetry != nil {
		s.holder.Store(uint32(caller))
	}
	return nil
}

func (s *source) unlockUpstream() {
	s.unlock()
	s.turns.release()
}

const logSnapshotMaxAge = 10 * time.Second

type sourceArea struct {
	lat, lon float64
	rangeNM  int
}

type areaSnapshot struct {
	up *upstreamResp
	at time.Time
}

// Use the same rounding as fetch's URL, not the input coordinates.
func wireCoordinate(v float64) float64 {
	n, _ := strconv.ParseFloat(strconv.FormatFloat(v, 'f', 4, 64), 64)
	return n
}

func areaOf(q query) sourceArea {
	return sourceArea{wireCoordinate(q.lat), wireCoordinate(q.lon), q.rangeNM}
}

// Client area responses are immutable; do not use last (detail can replace
// it with a single aircraft), and do not evict a useful wider area just
// because a client requested a narrower one more recently.
func (s *source) rememberArea(q query, up *upstreamResp, now time.Time) {
	s.areaMu.Lock()
	defer s.areaMu.Unlock()
	if s.areas == nil {
		s.areas = make(map[sourceArea]areaSnapshot)
	}
	for area, snap := range s.areas {
		if now.Sub(snap.at) >= logSnapshotMaxAge {
			delete(s.areas, area)
		}
	}
	s.areas[areaOf(q)] = areaSnapshot{up, now}
}

func (s *source) coveringArea(q query) *upstreamResp {
	home := areaOf(q)
	s.areaMu.Lock()
	now := time.Now()
	var best areaSnapshot
	for area, snap := range s.areas {
		if now.Sub(snap.at) >= logSnapshotMaxAge || !snap.at.After(best.at) {
			continue
		}
		room := float64(area.rangeNM - home.rangeNM)
		actual, _ := distBearingNM(area.lat, area.lon, q.lat, q.lon)
		rounded, _ := distBearingNM(area.lat, area.lon, home.lat, home.lon)
		if actual <= room && rounded <= room {
			best = snap
		}
	}
	s.areaMu.Unlock()
	if best.up == nil {
		return nil
	}
	// Narrow the result to the circle an own request would have retrieved.
	// record already clips sightings, but announce can also inspect aircraft
	// previously seen today; don't let it see outside the original API circle.
	up := *best.up
	up.AC = nil
	for _, a := range best.up.AC {
		if a.Lat == nil || a.Lon == nil {
			continue
		}
		if d, _ := distBearingNM(home.lat, home.lon, *a.Lat, *a.Lon); d <= float64(home.rangeNM) {
			up.AC = append(up.AC, a)
		}
	}
	return &up
}

// logSnapshot checks again after admission: the priority client may have
// just fetched a suitable area while this home was waiting for its turn.
func (s *source) logSnapshot(ctx context.Context, q query) (*upstreamResp, error) {
	if up := s.coveringArea(q); up != nil {
		sourceCache(ctx, "snapshot")
		return up, nil
	}
	if err := s.lockUpstream(ctx); err != nil {
		return nil, err
	}
	defer s.unlockUpstream()
	if up := s.coveringArea(q); up != nil {
		sourceCache(ctx, "snapshot")
		return up, nil
	}
	sourceCache(ctx, "miss")
	if err := s.waitInterval(ctx); err != nil {
		return nil, err
	}
	s.lastCall = time.Now()
	return s.fetch(ctx, q)
}
