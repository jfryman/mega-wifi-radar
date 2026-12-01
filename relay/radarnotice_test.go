package main

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

var t0 = time.Date(2026, 12, 1, 18, 0, 0, 0, time.UTC)

func mustParse(t *testing.T, js string) (notice, time.Time, string) {
	t.Helper()
	n, exp, key, err := parseRadarNotice([]byte(js), t0, nil)
	if err != nil {
		t.Fatalf("%s: %v", js, err)
	}
	return n, exp, key
}

func TestRadarNoticeParse(t *testing.T) {
	n, exp, key := mustParse(t, fmt.Sprintf(`{"v":1,"kind":"doorbell","title":"Ding dong!","lines":["Front door"],
		"ts":%d,"ttl_seconds":45,"dedupe_key":"door-1"}`, t0.Unix()-5))
	if n.kind != nkDoorbell || n.chime != ncDoorbell || n.secs != 20 || key != "door-1" {
		t.Errorf("kind %d chime %d secs %d key %q", n.kind, n.chime, n.secs, key)
	}
	if got := lines(n); got != [3]string{"DING DONG!", "FRONT DOOR", ""} {
		t.Errorf("lines %q", got)
	}
	if want := t0.Add(40 * time.Second); !exp.Equal(want) {
		t.Errorf("expiry %v, want ts + ttl %v", exp, want)
	}

	// Defaults per kind; an explicit chime wins; an unknown kind renders as info; an unknown chime is the kind's.
	for _, c := range []struct {
		js          string
		kind, chime uint8
		secs        uint8
	}{
		{`{"v":1,"kind":"info","title":"x"}`, nkInfo, ncNone, noticeSecs},
		{`{"v":1,"kind":"alert","title":"x"}`, nkAlert, ncAlert, 20},
		{`{"v":1,"kind":"aircraft","title":"x"}`, nkAircraft, ncFlyover, noticeSecs},
		{`{"v":1,"kind":"DoorBell","title":"x","chime":"soft"}`, nkDoorbell, ncSoft, 20},
		{`{"v":1,"kind":"doorbell","title":"x","chime":"none"}`, nkDoorbell, ncNone, 20},
		{`{"v":1,"kind":"washing-machine","title":"x"}`, nkInfo, ncNone, noticeSecs},
		{`{"v":1,"title":"x"}`, nkInfo, ncNone, noticeSecs},
		{`{"v":1,"kind":"alert","title":"x","chime":"klaxon"}`, nkAlert, ncAlert, 20},
		{`{"v":1,"kind":"info","title":"x","seconds":1}`, nkInfo, ncNone, noticeSecsMin},
		{`{"v":1,"kind":"info","title":"x","seconds":9000}`, nkInfo, ncNone, noticeSecsMax},
		{`{"v":1,"kind":"info","title":"x","seconds":12.4}`, nkInfo, ncNone, 12},
	} {
		n, _, _ := mustParse(t, c.js)
		if n.kind != c.kind || n.chime != c.chime || n.secs != c.secs {
			t.Errorf("%s: kind %d chime %d secs %d, want %d %d %d", c.js, n.kind, n.chime, n.secs, c.kind, c.chime, c.secs)
		}
	}

	// ts: missing = receive time; ttl: default 30 s, capped; a ts in the future (a wrong clock) = receive time.
	for _, c := range []struct {
		js   string
		want time.Time
	}{
		{`{"v":1,"title":"x"}`, t0.Add(30 * time.Second)},
		{`{"v":1,"title":"x","ttl_seconds":0}`, t0.Add(30 * time.Second)},
		{`{"v":1,"title":"x","ttl_seconds":-4}`, t0.Add(30 * time.Second)},
		{`{"v":1,"title":"x","ttl_seconds":86400}`, t0.Add(noticeTTLMax)},
		{fmt.Sprintf(`{"v":1,"title":"x","ts":%d}`, t0.Unix()+3600), t0.Add(30 * time.Second)},
		{fmt.Sprintf(`{"v":1,"title":"x","ts":%d.5,"ttl_seconds":10}`, t0.Unix()-2), t0.Add(8500 * time.Millisecond)},
	} {
		if _, exp, _ := mustParse(t, c.js); !exp.Equal(c.want) {
			t.Errorf("%s: expiry %v, want %v", c.js, exp, c.want)
		}
	}
}

func TestRadarNoticeInvalid(t *testing.T) {
	for _, js := range []string{
		``, `not json`, `[]`, `{"kind":"info","title":"no version"}`, `{"v":2,"title":"from the future"}`,
		`{"v":"1","title":"x"}`, `{"v":1,"kind":"doorbell"}`, `{"v":1,"title":"   ","lines":[]}`,
		`{"v":1,"kind":"aircraft"}`, `{"v":1,"title":42}`,
	} {
		if _, _, _, err := parseRadarNotice([]byte(js), t0, nil); err == nil {
			t.Errorf("%q: accepted", js)
		}
	}
}

func TestRadarNoticeSanitize(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"hello, world", "HELLO, WORLD"},
		{"  lots   of \t\n space  ", "LOTS OF SPACE"},
		{"Café “q” — dash…", `CAFE "Q" - DASH...`},
		{"ÉCOLE Über", "ECOLE UBER"},
		{"bell \x07 nul \x00 del \x7f", "BELL NUL DEL"},
		{"emoji 🔔 ok", "EMOJI ? OK"},
		{"{a|b~c`d}", "(A/B-C'D)"},
		{"[]^_@\\", "[]^_@\\"},
		{"a very long title that will not fit in the box", "A VERY LONG TITLE THAT"},
	} {
		if got := cleanNoticeText(c.in, noticeTitle); got != c.want {
			t.Errorf("%q: %q, want %q", c.in, got, c.want)
		}
		for _, ch := range []byte(cleanNoticeText(c.in, noticeTitle)) {
			if ch < 0x20 || ch > 0x5F {
				t.Errorf("%q: byte %#x outside the charset", c.in, ch)
			}
		}
	}
	n, _, _ := mustParse(t, `{"v":1,"title":"`+strings.Repeat("T", 40)+`","lines":["`+strings.Repeat("l", 40)+`","two","three","four"]}`)
	got := lines(n)
	if len(got[0]) != noticeTitle || len(got[1]) != noticeCols || got[2] != "TWO" {
		t.Errorf("limits: %q", got)
	}
	key := cleanKey(" k\x00" + strings.Repeat("y", 300))
	if len(key) != dedupeKeyMax || key[0] != 'k' || strings.ContainsRune(key, 0) {
		t.Errorf("dedupe key %q", key)
	}
}

// kind=aircraft with only the aircraft object is the flyover notice, line for line.
func TestRadarNoticeAircraft(t *testing.T) {
	n, _, _ := mustParse(t, `{"v":1,"kind":"aircraft","aircraft":{"callsign":"SWA1234","type":"B738",
		"airline":"Southwest Airlines","origin":"BNA","destination":"MDW","altitude_ft":1800,"ground_speed_kt":160,"track":90}}`)
	want := composeNotice(atcFlight{Number: "SWA1234", Airline: "Southwest Airlines", Type: "B738", Origin: "BNA",
		Destination: "MDW", AltFt: 1800, GsKt: 160}, nil)
	if n.lines != want.lines || n.kind != nkAircraft || n.chime != ncFlyover || n.secs != noticeSecs || n.flags != 0 {
		t.Errorf("got %q (kind %d chime %d flags %#x), want %q", lines(n), n.kind, n.chime, n.flags, lines(want))
	}

	// An explicit icao (and the publisher's own text) keeps C DETAILS working.
	n, _, _ = mustParse(t, `{"v":1,"kind":"aircraft","title":"Look up!","lines":["SWA1234"],"aircraft":{"icao":"A1B2C3"}}`)
	if n.flags&nICAO == 0 || n.icao != 0xa1b2c3 || lines(n)[0] != "LOOK UP!" {
		t.Errorf("icao %#x flags %#x %q", n.icao, n.flags, lines(n))
	}
	n, _, _ = mustParse(t, `{"v":1,"kind":"aircraft","title":"x","aircraft":{"icao":"zz"}}`)
	if n.flags&nICAO != 0 {
		t.Errorf("a bad icao set the flag")
	}

	// Matched against the scope by callsign: the snapshot's hex, and the emergency squawk turns it into MAYDAY.
	s := newSource("", time.Second)
	s.last = &upstreamResp{Now: float64(t0.UnixMilli()), AC: []upstreamAC{
		{Hex: "abcdef", Flight: "SWA1234", Squawk: "7700", Lat: ptr(36.2), Lon: ptr(-86.6), AltBaro: 1800.0}}}
	s.lastAt = t0
	n, _, _, err := parseRadarNotice([]byte(`{"v":1,"kind":"aircraft","aircraft":{"callsign":"SWA1234","lat":36.2,"lon":-86.6}}`), t0, s)
	if err != nil || n.icao != 0xabcdef || n.flags != nICAO|nEmerg || !strings.HasPrefix(lines(n)[0], "MAYDAY!") {
		t.Errorf("matched: %v icao %#x flags %#x %q", err, n.icao, n.flags, lines(n))
	}
}

// gateAt is a notices ring at a settable time, with a cart that last polled at poll.
func gateAt(now *time.Time) *notices {
	ns := newNotices(nil, 30*time.Second)
	ns.now = func() time.Time { return *now }
	return ns
}

func offerJSON(ns *notices, js string) (notice, offerResult) {
	n, exp, key, err := parseRadarNotice([]byte(js), ns.now(), nil)
	if err != nil {
		panic(err)
	}
	return ns.offer(n, exp, key)
}

func TestNoticeGateLiveOnly(t *testing.T) {
	now := t0
	ns := gateAt(&now)

	// No cart has ever polled: dropped, and never queued for one that comes later.
	if _, res := offerJSON(ns, `{"v":1,"kind":"doorbell","title":"ding"}`); res != offerNoCart {
		t.Fatalf("no cart: %v", res)
	}
	ns.polled()
	if _, ok := ns.after(0); ok {
		t.Fatal("a notice offered with no cart on was replayed when one appeared")
	}

	// A cart that polled recently gets it; one quiet for longer than live doesn't.
	n, res := offerJSON(ns, `{"v":1,"kind":"doorbell","title":"ding"}`)
	if got, _ := ns.after(0); res != offerAccepted || got.id != n.id {
		t.Fatalf("cart on: %v", res)
	}
	now = now.Add(ns.live + time.Second)
	if _, res := offerJSON(ns, `{"v":1,"kind":"info","title":"later"}`); res != offerNoCart {
		t.Fatalf("cart quiet for %v: %v", ns.live+time.Second, res)
	}

	// Stale: older than ts + ttl_seconds on arrival.
	ns.polled()
	if _, res := offerJSON(ns, fmt.Sprintf(`{"v":1,"title":"old","ts":%d,"ttl_seconds":30}`, now.Unix()-31)); res != offerStale {
		t.Fatalf("31 s old with a 30 s ttl: %v", res)
	}
	if _, res := offerJSON(ns, fmt.Sprintf(`{"v":1,"title":"fresh","ts":%d,"ttl_seconds":30}`, now.Unix()-29)); res != offerAccepted {
		t.Fatalf("29 s old with a 30 s ttl: %v", res)
	}
	// ... and it leaves the ring when it expires, 1 s later, even though the cart keeps polling.
	seen := ns.ring[len(ns.ring)-1].id - 1
	now = now.Add(1500 * time.Millisecond)
	ns.polled()
	if _, ok := ns.after(seen); ok {
		t.Fatal("served after ts + ttl")
	}
	st := ns.statsSnapshot()
	if st.DroppedNoCart != 2 || st.DroppedStale != 1 || st.Accepted != 2 {
		t.Errorf("stats %+v", st)
	}
}

func TestNoticeGateDedupe(t *testing.T) {
	now := t0
	ns := gateAt(&now)
	ns.minGap = 0
	ns.polled()
	js := `{"v":1,"kind":"doorbell","title":"ding","dedupe_key":"door","ttl_seconds":20}`
	if _, res := offerJSON(ns, js); res != offerAccepted {
		t.Fatal(res)
	}
	now = now.Add(10 * time.Second)
	ns.polled()
	if _, res := offerJSON(ns, js); res != offerDeduped {
		t.Fatalf("same key within its ttl: %v", res)
	}
	if _, res := offerJSON(ns, `{"v":1,"kind":"doorbell","title":"ding","dedupe_key":"back-door"}`); res != offerAccepted {
		t.Fatalf("another key: %v", res)
	}
	now = now.Add(11 * time.Second) // 21 s after the first: its key has expired
	ns.polled()
	if _, res := offerJSON(ns, js); res != offerAccepted {
		t.Fatalf("same key after its ttl: %v", res)
	}
	if st := ns.statsSnapshot(); st.Deduped != 1 || st.Accepted != 3 {
		t.Errorf("stats %+v", st)
	}
}

func TestNoticeGateRate(t *testing.T) {
	now := t0
	ns := gateAt(&now)
	ns.minGap = 5 * time.Second
	ns.polled()
	first, _ := offerJSON(ns, `{"v":1,"title":"one"}`)
	now = now.Add(time.Second)
	if _, res := offerJSON(ns, `{"v":1,"title":"two"}`); res != offerPending {
		t.Fatalf("within the gap: %v", res)
	}
	now = now.Add(time.Second)
	if _, res := offerJSON(ns, `{"v":1,"title":"three"}`); res != offerPending {
		t.Fatalf("within the gap: %v", res)
	}
	if _, ok := ns.after(first.id); ok {
		t.Fatal("a pending notice was served inside the gap")
	}
	now = t0.Add(5 * time.Second)
	ns.polled() // the next poll after the gap lets the newest pending one in
	n, ok := ns.after(first.id)
	if !ok || lines(n)[0] != "THREE" {
		t.Fatalf("after the gap: %v %q", ok, lines(n))
	}
	if _, ok := ns.after(n.id); ok {
		t.Fatal("the superseded notice was served too")
	}

	// A pending notice that expires while waiting is dropped as stale; one whose cart went away, as no cart.
	now = now.Add(time.Second)
	offerJSON(ns, `{"v":1,"title":"short","ttl_seconds":2}`)
	now = now.Add(5 * time.Second)
	ns.polled()
	if _, res := offerJSON(ns, `{"v":1,"title":"next"}`); res != offerAccepted {
		t.Fatalf("after the gap, nothing pending: %v", res)
	}
	now = now.Add(time.Second)
	offerJSON(ns, `{"v":1,"title":"later"}`)
	now = now.Add(15 * time.Second) // no poll since: the cart is off (the notice is still in its ttl)
	ns.after(0)
	st := ns.statsSnapshot()
	if st.Superseded != 1 || st.DroppedStale != 1 || st.DroppedNoCart != 1 || st.Accepted != 3 {
		t.Errorf("stats %+v", st)
	}
}

// The atc-mqtt flyovers and the logbook's rare sightings pass the same gate.
func TestNoticeGateFlyovers(t *testing.T) {
	now := t0
	ns := gateAt(&now)
	if _, res := ns.add(atcFlight{UUID: "a", Number: "SWA1"}); res != offerNoCart {
		t.Fatalf("flyover, no cart: %v", res)
	}
	if _, res := ns.push(notice{kind: nkAircraft, chime: ncFlyover}); res != offerNoCart {
		t.Fatalf("rare sighting, no cart: %v", res)
	}
	ns.polled()
	if n, res := ns.add(atcFlight{UUID: "b", Number: "SWA2"}); res != offerAccepted || n.kind != nkAircraft || n.chime != ncFlyover {
		t.Fatalf("flyover, cart on: %v kind %d chime %d", res, n.kind, n.chime)
	}
}

func TestRadarNoticeHandle(t *testing.T) {
	now := t0
	ns := gateAt(&now)
	ns.polled()
	ns.handleRadarNotice(mqttMessage{topic: "radar/notice", retained: true, payload: []byte(`{"v":1,"title":"stale"}`)})
	ns.handleRadarNotice(mqttMessage{topic: "radar/notice", payload: []byte(`{"v":9}`)})
	ns.handleRadarNotice(mqttMessage{topic: "radar/notice", payload: []byte(`{"v":1,"kind":"alert","title":"Smoke","lines":["Kitchen"]}`)})
	st := ns.statsSnapshot()
	if st.DroppedRetain != 1 || st.DroppedInvalid != 1 || st.Accepted != 1 || len(ns.ring) != 1 {
		t.Fatalf("stats %+v, ring %d", st, len(ns.ring))
	}

	// The cart's fetch: kind, chime and text on the wire, counted delivered once.
	for range 2 {
		rec := httptest.NewRecorder()
		noticeHTTP(ns).ServeHTTP(rec, httptest.NewRequest("GET", fmt.Sprintf("%s?after=0&v=%d", noticePath, frameVer), nil))
		b := rec.Body.Bytes()
		if len(b) != noticeSize || b[10] != nkAlert || b[11] != ncAlert || string(b[12:17]) != "SMOKE" ||
			string(b[12+noticeCols:12+noticeCols+7]) != "KITCHEN" || b[9] != 20 {
			t.Fatalf("% x", b)
		}
	}
	if st := ns.statsSnapshot(); st.Delivered != 1 {
		t.Errorf("delivered %d", st.Delivered)
	}
	rec := httptest.NewRecorder()
	statsHandler(ns).ServeHTTP(rec, httptest.NewRequest("GET", "/v1/stats", nil))
	var got struct{ Notices map[string]uint64 }
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || got.Notices["delivered"] != 1 || got.Notices["dropped_retained"] != 1 {
		t.Errorf("stats JSON %s: %v", rec.Body.String(), err)
	}
}

func TestTopicMatch(t *testing.T) {
	for _, c := range []struct {
		f, t string
		want bool
	}{
		{"radar/notice", "radar/notice", true}, {"radar/notice", "radar/notices", false}, {"radar/+", "radar/notice", true},
		{"radar/#", "radar/notice/x", true}, {"#", "atc/status", true}, {"atc/status", "radar/notice", false},
		{"radar/+", "radar/notice/x", false},
	} {
		if got := topicMatch(c.f, c.t); got != c.want {
			t.Errorf("%q vs %q: %v", c.f, c.t, got)
		}
	}
	// The router sends each topic to its handler; with atc off only radar/notice is read.
	now := t0
	ns := gateAt(&now)
	ns.minGap = 0
	ns.polled()
	route := mqttRouter(mqttConfig{topic: "atc/status", noticeTopic: "radar/notice"}, ns)
	route(mqttMessage{topic: "radar/notice", payload: []byte(`{"v":1,"title":"hi"}`)})
	route(mqttMessage{topic: "atc/status", payload: []byte(`{"entering_flights":[{"flight_uuid":"z","flight_number":"DAL1"}]}`)})
	route(mqttMessage{topic: "other", payload: []byte(`{"v":1,"title":"no"}`)})
	if len(ns.ring) != 2 {
		t.Fatalf("ring %d", len(ns.ring))
	}
	route = mqttRouter(mqttConfig{noticeTopic: "radar/notice"}, ns)
	route(mqttMessage{topic: "atc/status", payload: []byte(`{"entering_flights":[{"flight_uuid":"y","flight_number":"DAL2"}]}`)})
	if len(ns.ring) != 2 {
		t.Fatal("atc/status read with atc off")
	}
}

// Two topics in one SUBSCRIBE, each acknowledged. One refused (an ACL without radar/notice) leaves the other
// working; both refused ends the session.
func TestMQTTTwoTopics(t *testing.T) {
	for _, refuse := range []int{0, 1, 2} {
		cli, brk := net.Pipe()
		cfg := mqttConfig{host: "broker", port: 1883, topic: "atc/status", noticeTopic: "radar/notice", clientID: "c", keepalive: 30 * time.Second}
		got := make(chan mqttMessage, 1)
		done := make(chan error, 1)
		go func() {
			_, err := mqttServe(cli, cfg, func(m mqttMessage) { got <- m })
			done <- err
		}()
		r := bufio.NewReader(brk)
		brk.SetDeadline(time.Now().Add(5 * time.Second))
		mqttRead(r)
		brk.Write([]byte{mqttConnack, 2, 0, 0})
		typ, body, err := mqttRead(r)
		want := append(mqttString(append(mqttString([]byte{0, 1}, "atc/status"), 1), "radar/notice"), 1)
		if err != nil || typ != mqttSubscribe || !bytes.Equal(body, want) {
			t.Fatalf("SUBSCRIBE %#x %x %v", typ, body, err)
		}
		codes := [][]byte{{1, 1}, {1, 0x80}, {0x80, 0x80}}[refuse]
		brk.Write([]byte{mqttSuback, 4, 0, 1, codes[0], codes[1]})
		if refuse == 2 {
			if err := <-done; err == nil || !strings.Contains(err.Error(), "every subscription") {
				t.Fatalf("both refused: %v", err)
			}
			brk.Close()
			continue
		}
		topic := "radar/notice"
		if refuse == 1 {
			topic = "atc/status" // radar/notice refused: flyovers still come in
		}
		pub := binary.BigEndian.AppendUint16(mqttString(nil, topic), 7)
		brk.Write(mqttPacket(mqttPublish|0x02, append(pub, `{"v":1}`...)))
		mqttRead(r) // PUBACK
		if m := <-got; m.topic != topic || m.retained {
			t.Fatalf("refuse %d: message %+v", refuse, m)
		}
		brk.Close()
		<-done
	}
}
