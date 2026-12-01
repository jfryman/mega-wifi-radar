package main

// Notices (lode/ui/notices.md): flights entering the owner's atc-mqtt geofence, the logbook's rare sightings, and
// anything published on radar/notice (radarnotice.go, docs/notices.md) become short three-line notices the cart
// can show. Every notice passes one delivery gate (offer): live-only (a cart polled in the last few seconds,
// the notice not past its expiry), deduplicated, and rate-limited. The relay keeps the newest few until they
// expire and nothing per cart; the cart asks for anything after the last id it saw. Nothing is queued for a cart
// that isn't there, so a cart switched on later never gets a backlog.

import (
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"log"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	noticePath    = "/v1/notice"
	noticeSize    = 84               // AR_NOTICE_SIZE
	noticeKeep    = 4                // notices kept
	noticeCols    = 24               // AR_NOTICE_COLS: characters per line (inside the cart's notice box)
	noticeTitle   = 22               // AR_NOTICE_TITLE: a published title's characters (the cart's icon goes in front)
	noticeSecs    = 15               // how long the cart shows one
	noticeMaxAge  = 90 * time.Second // flights reported longer ago than this are dropped (a backlog, a slow broker)
	matchMaxAge   = 15 * time.Second // the adsb.fi snapshot must be this fresh to match against
	matchMaxNM    = 1.5              // after projecting the FR24 position to the snapshot's time
	matchMaxFt    = 2000
	matchCSMaxNM  = 10 // a callsign match may be further off (FR24 positions lag up to a poll interval)
	nICAO         = 0x01
	nEmerg        = 0x02
	nkAircraft    = 0 // AR_NK_*: how the cart draws it
	nkInfo        = 1
	nkDoorbell    = 2
	nkAlert       = 3
	ncNone        = 0 // AR_NC_*: which chime the cart plays
	ncFlyover     = 1
	ncDoorbell    = 2
	ncSoft        = 3
	ncAlert       = 4
	seenUUIDsKeep = time.Hour
)

// atcFlight is one flight object from atc-mqtt (its INTERFACE.md). Missing strings arrive as "Unknown".
// flight_number is FR24's callsign, which is the ADS-B one (SWA1234); aircraft_type is FR24's aircraft code,
// normally an ICAO type designator (B738), sometimes a full name.
type atcFlight struct {
	UUID        string  `json:"flight_uuid"`
	Number      string  `json:"flight_number"`
	Airline     string  `json:"airline"`
	Type        string  `json:"aircraft_type"`
	Origin      string  `json:"origin"`
	Destination string  `json:"destination"`
	Heading     float64 `json:"heading"`
	AltFt       float64 `json:"altitude_feet"`
	Lat         float64 `json:"latitude"`
	Lon         float64 `json:"longitude"`
	GsKt        float64 `json:"ground_speed_knots"`
	Timestamp   string  `json:"timestamp"`
	Event       string  `json:"event_type"`
}

// parseATC returns the flights entering the geofence. It takes the consolidated atc/status message
// ({entering_flights: [...], ...}) or a single flight object (the legacy atc/incoming topic).
func parseATC(payload []byte) ([]atcFlight, error) {
	var msg struct {
		Entering *[]atcFlight `json:"entering_flights"`
		Error    string       `json:"error"`
		atcFlight
	}
	if err := json.Unmarshal(payload, &msg); err != nil {
		return nil, err
	}
	switch {
	case msg.Entering != nil:
		if msg.Error != "" {
			return nil, errors.New("atc-mqtt reports: " + msg.Error)
		}
		return *msg.Entering, nil
	case msg.UUID != "" && msg.Event != "exiting":
		return []atcFlight{msg.atcFlight}, nil
	}
	return nil, nil
}

type notice struct {
	id    uint16 // never 0: the cart's "none seen yet"
	at    time.Time
	exp   time.Time // gone after this; zero: at + the ring's TTL
	icao  uint32
	flags uint8 // nICAO, nEmerg
	secs  uint8
	kind  uint8 // nk*
	chime uint8 // nc*
	lines [3][noticeCols]byte
}

// encode writes struct ar_notice (src/arframe.h). The zero notice (id 0) means "none waiting".
func (n *notice) encode() []byte {
	b := make([]byte, noticeSize)
	b[0], b[1], b[2], b[3] = 'A', 'N', frameVer, n.flags
	binary.BigEndian.PutUint16(b[4:], n.id)
	b[6], b[7], b[8], b[9] = byte(n.icao>>16), byte(n.icao>>8), byte(n.icao), n.secs
	b[10], b[11] = n.kind, n.chime
	for i := range n.lines {
		if n.id == 0 {
			padASCII(b[12+i*noticeCols:12+(i+1)*noticeCols], "")
		} else {
			copy(b[12+i*noticeCols:], n.lines[i][:])
		}
	}
	return b
}

func (n *notice) text() string {
	return fmt.Sprintf("%s|%s|%s", n.lines[0][:], n.lines[1][:], n.lines[2][:])
}

// notices is the relay's notice ring and its delivery gate.
type notices struct {
	src    *source // for the ICAO match; nil in tests that don't need one
	ttl    time.Duration
	live   time.Duration // a cart counts as on if it polled a frame or track this recently
	minGap time.Duration // at most one notice into the ring per minGap; a newer one supersedes the one waiting
	now    func() time.Time

	mu       sync.Mutex
	ring     []notice
	next     uint16
	seen     map[string]time.Time // flight_uuid -> when (QoS 1 can redeliver; atc-mqtt repeats nothing else)
	lastPoll time.Time            // the last frame or track request from any cart
	lastOut  time.Time            // the last notice put in the ring
	pending  *notice              // waiting out minGap (newest wins)
	dedupe   map[string]time.Time // dedupe_key -> until
	served   uint16               // the last id a cart fetched (for the delivered count)
	stats    noticeStats
}

// noticeStats counts what the gate did (GET /v1/stats, and the log).
type noticeStats struct {
	Accepted       uint64 `json:"accepted"`        // put in the ring for carts to fetch
	Delivered      uint64 `json:"delivered"`       // fetched by a cart (first fetch of each id)
	DroppedStale   uint64 `json:"dropped_stale"`   // past ts + ttl_seconds, on arrival or while waiting out the gap
	DroppedNoCart  uint64 `json:"dropped_no_cart"` // no cart polling
	DroppedInvalid uint64 `json:"dropped_invalid"` // radar/notice JSON the relay couldn't use
	DroppedRetain  uint64 `json:"dropped_retained"`
	Deduped        uint64 `json:"deduped"`    // a dedupe_key seen within its ttl
	Superseded     uint64 `json:"superseded"` // replaced by a newer one while waiting out the gap
}

const (
	defaultCartLive = 10 * time.Second // the radar polls every sweep (4.3 s; 5.1 s PAL), cockpit every 2 s
	defaultMinGap   = 5 * time.Second
)

func newNotices(src *source, ttl time.Duration) *notices {
	var b [2]byte
	rand.Read(b[:]) // a restarted relay mustn't reuse the ids a cart remembers
	return &notices{src: src, ttl: ttl, live: defaultCartLive, minGap: defaultMinGap, now: time.Now,
		next: binary.BigEndian.Uint16(b[:]), seen: map[string]time.Time{}, dedupe: map[string]time.Time{}}
}

// handle is the MQTT callback.
func (ns *notices) handle(m mqttMessage) {
	flights, err := parseATC(m.payload)
	if err != nil {
		log.Printf("mqtt: %s: %v", m.topic, err)
		return
	}
	for _, f := range flights {
		n, res := ns.add(f)
		if n.lines[0][0] == 0 {
			continue // a QoS 1 redelivery, or a report too old to compose
		}
		icao := "no match"
		if n.flags&nICAO != 0 {
			icao = fmt.Sprintf("icao %06x", n.icao)
		}
		log.Printf("notice %d (%s, %v): %s", n.id, icao, res, n.text())
	}
}

// add turns one entering flight into a notice and offers it. A QoS 1 redelivery is offerDeduped, a report
// older than noticeMaxAge offerStale (both with the zero notice).
func (ns *notices) add(f atcFlight) (notice, offerResult) {
	now := ns.now()
	if t, err := time.Parse(time.RFC3339, f.Timestamp); err == nil && now.Sub(t) > noticeMaxAge {
		log.Printf("notice: %s reported %v ago: dropped", f.Number, now.Sub(t).Round(time.Second))
		ns.mu.Lock()
		ns.stats.DroppedStale++
		ns.mu.Unlock()
		return notice{}, offerStale
	}
	var ac *upstreamAC
	if ns.src != nil {
		ac = ns.src.match(f, now)
	}

	ns.mu.Lock()
	defer ns.mu.Unlock()
	for u, at := range ns.seen {
		if now.Sub(at) > seenUUIDsKeep {
			delete(ns.seen, u)
		}
	}
	if f.UUID != "" {
		if _, dup := ns.seen[f.UUID]; dup {
			return notice{}, offerDeduped
		}
		ns.seen[f.UUID] = now
	}
	return ns.offerLocked(composeNotice(f, ac), now.Add(ns.ttl), "", now)
}

// push offers a notice composed elsewhere (the logbook's rare sightings), live for the ring's TTL.
func (ns *notices) push(n notice) (notice, offerResult) {
	if ns == nil {
		return n, offerNoCart
	}
	ns.mu.Lock()
	defer ns.mu.Unlock()
	now := ns.now()
	return ns.offerLocked(n, now.Add(ns.ttl), "", now)
}

type offerResult int

const (
	offerAccepted offerResult = iota // in the ring
	offerPending                     // waiting out minGap
	offerStale
	offerNoCart
	offerDeduped
)

func (r offerResult) String() string {
	return [...]string{"accepted", "pending (rate limit)", "dropped: stale", "dropped: no cart polling", "deduped"}[r]
}

// offer is the delivery gate every notice passes: drop it if it has expired or no cart is polling, or if its
// dedupe key was seen within that notice's life; then put it in the ring, or, within minGap of the last one,
// hold it as the pending notice (replacing any older pending one) until the gap is over.
func (ns *notices) offer(n notice, exp time.Time, key string) (notice, offerResult) {
	ns.mu.Lock()
	defer ns.mu.Unlock()
	return ns.offerLocked(n, exp, key, ns.now())
}

func (ns *notices) offerLocked(n notice, exp time.Time, key string, now time.Time) (notice, offerResult) {
	ns.promoteLocked(now)
	if !now.Before(exp) {
		ns.stats.DroppedStale++
		return n, offerStale
	}
	if !ns.cartLiveLocked(now) {
		ns.stats.DroppedNoCart++
		return n, offerNoCart
	}
	for k, until := range ns.dedupe {
		if !now.Before(until) {
			delete(ns.dedupe, k)
		}
	}
	if key != "" {
		if _, dup := ns.dedupe[key]; dup {
			ns.stats.Deduped++
			return n, offerDeduped
		}
		ns.dedupe[key] = exp
	}
	n.exp = exp
	if ns.pending != nil || (!ns.lastOut.IsZero() && now.Sub(ns.lastOut) < ns.minGap) {
		if ns.pending != nil {
			ns.stats.Superseded++
			log.Printf("notice: %q superseded by a newer one", strings.TrimSpace(string(ns.pending.lines[0][:])))
		}
		ns.pending = &n
		return n, offerPending
	}
	return ns.pushLocked(n, now), offerAccepted
}

func (ns *notices) cartLiveLocked(now time.Time) bool {
	return !ns.lastPoll.IsZero() && now.Sub(ns.lastPoll) <= ns.live
}

// promoteLocked moves the pending notice into the ring once minGap is over, if it is still live and a cart
// still polls.
func (ns *notices) promoteLocked(now time.Time) {
	p := ns.pending
	if p == nil || now.Sub(ns.lastOut) < ns.minGap {
		return
	}
	ns.pending = nil
	switch {
	case !now.Before(p.exp):
		ns.stats.DroppedStale++
		log.Printf("notice: %q expired waiting out the rate limit", strings.TrimSpace(string(p.lines[0][:])))
	case !ns.cartLiveLocked(now):
		ns.stats.DroppedNoCart++
	default:
		n := ns.pushLocked(*p, now)
		log.Printf("notice %d (after the rate limit): %s", n.id, n.text())
	}
}

func (ns *notices) pushLocked(n notice, now time.Time) notice {
	ns.next++
	if ns.next == 0 {
		ns.next = 1
	}
	n.id, n.at = ns.next, now
	if n.exp.IsZero() {
		n.exp = now.Add(ns.ttl)
	}
	ns.ring = append(ns.ring, n)
	if len(ns.ring) > noticeKeep {
		ns.ring = ns.ring[len(ns.ring)-noticeKeep:]
	}
	ns.lastOut = now
	ns.stats.Accepted++
	return n
}

// polled records a cart's frame or track request: notices are only let in while one polls.
func (ns *notices) polled() {
	if ns == nil {
		return
	}
	ns.mu.Lock()
	defer ns.mu.Unlock()
	ns.lastPoll = ns.now()
	ns.promoteLocked(ns.lastPoll)
}

func (ns *notices) statsSnapshot() noticeStats {
	ns.mu.Lock()
	defer ns.mu.Unlock()
	return ns.stats
}

// waiting reports whether a notice newer than the request's n= is live (the AR_H_NOTICE / AR_K_NOTICE flag).
// Every frame and track request calls it. A request carrying n= is how the relay knows a cart is on: the cart
// always sends it, while other frame clients (the Pixoo's radar screen) leave it out and so never count.
// A nil ring (tests) or a missing n= never waits.
func (ns *notices) waiting(r *http.Request) bool {
	if ns == nil {
		return false
	}
	id, err := strconv.ParseUint(r.URL.Query().Get("n"), 10, 16)
	if err != nil {
		return false
	}
	ns.polled()
	_, ok := ns.after(uint16(id))
	return ok
}

// noticeHTTP serves GET /v1/notice?after=<id>&v=: the oldest live notice newer than id, or the zero notice.
func noticeHTTP(ns *notices) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !versionOK(w, r) {
			return
		}
		id, err := strconv.ParseUint(r.URL.Query().Get("after"), 10, 16)
		if err != nil {
			http.Error(w, "after must be a notice id (0-65535)", http.StatusBadRequest)
			return
		}
		n, _ := ns.after(uint16(id))
		if n.id != 0 {
			ns.mu.Lock()
			if ns.served == 0 || int16(n.id-ns.served) > 0 {
				ns.served = n.id
				ns.stats.Delivered++
			}
			ns.mu.Unlock()
		}
		writeBinary(w, n.encode())
		log.Printf("%s %s -> notice %d", r.RemoteAddr, r.URL.RequestURI(), n.id)
	}
}

// after returns the oldest live notice newer than id (0: none seen yet, so any live notice).
// Ids wrap, so "newer" is a signed 16-bit difference.
func (ns *notices) after(id uint16) (notice, bool) {
	if ns == nil {
		return notice{}, false
	}
	ns.mu.Lock()
	defer ns.mu.Unlock()
	now := ns.now()
	ns.promoteLocked(now)
	for _, n := range ns.ring {
		if now.Before(n.exp) && (id == 0 || int16(n.id-id) > 0) {
			return n, true
		}
	}
	return notice{}, false
}

// match finds the adsb.fi aircraft a notice is about: the same callsign within matchCSMaxNM, else the
// nearest within matchMaxNM / matchMaxFt, after moving the FR24 position along its heading to the
// snapshot's time. Nil if the snapshot is too old (no cart polling) or nothing fits.
func (s *source) match(f atcFlight, now time.Time) *upstreamAC {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.last == nil || now.Sub(s.lastAt) > matchMaxAge || (f.Lat == 0 && f.Lon == 0) {
		return nil
	}
	lat, lon := f.Lat, f.Lon
	if t, err := time.Parse(time.RFC3339, f.Timestamp); err == nil && s.last.Now > 0 {
		dt := time.UnixMilli(int64(s.last.Now)).Sub(t).Hours()
		if dt > 0 && dt < 0.05 { // at most 3 minutes of dead reckoning
			lat, lon = project(lat, lon, f.Heading, f.GsKt*dt)
		}
	}
	cs := strings.ToUpper(strings.TrimSpace(f.Number))
	var best *upstreamAC
	bestD := math.Inf(1)
	for i := range s.last.AC {
		a := &s.last.AC[i]
		if a.Lat == nil || a.Lon == nil {
			continue
		}
		d, _ := distBearingNM(lat, lon, *a.Lat, *a.Lon)
		if cs != "" && strings.ToUpper(strings.TrimSpace(a.Flight)) == cs && d <= matchCSMaxNM {
			c := *a
			return &c
		}
		if alt, ok := a.AltBaro.(float64); ok && f.AltFt > 0 && math.Abs(alt-f.AltFt) > matchMaxFt {
			continue
		}
		if d <= matchMaxNM && d < bestD {
			best, bestD = a, d
		}
	}
	if best == nil {
		return nil
	}
	c := *best
	return &c
}

// project moves a position distNM along a true heading (flat earth: a few nm at most).
func project(lat, lon, headingDeg, distNM float64) (float64, float64) {
	h := headingDeg * math.Pi / 180
	dlat := distNM * math.Cos(h) / 60
	dlon := distNM * math.Sin(h) / (60 * math.Cos(lat*math.Pi/180))
	return lat + dlat, lon + dlon
}

var noticeHeadlines = []string{"OVERHEAD!", "LOOK UP!", "INCOMING!", "FLYBY!"}

// composeNotice writes the three lines (upper-case ASCII, noticeCols each):
//
//	OVERHEAD!  SWA1234
//	SOUTHWEST   B738
//	BNA > MDW  1,800FT 160KT
func composeNotice(f atcFlight, ac *upstreamAC) notice {
	n := notice{secs: noticeSecs, kind: nkAircraft, chime: ncFlyover}
	cs := known(f.Number)
	if ac != nil {
		n.flags |= nICAO
		fmt.Sscanf(strings.TrimPrefix(ac.Hex, "~"), "%x", &n.icao)
		if r, ok := convert(ac, 0, 0, math.Inf(1)); ok && r.flags&fEmerg != 0 {
			n.flags |= nEmerg
		}
		if s := strings.TrimSpace(ac.Flight); s != "" {
			cs = s // what the radar's tag and traffic list show
		}
	}

	h := fnv.New32a()
	h.Write([]byte(f.UUID + cs))
	head := noticeHeadlines[h.Sum32()%uint32(len(noticeHeadlines))]
	if n.flags&nEmerg != 0 {
		head = "MAYDAY!"
	}
	if cs == "" {
		cs = "MYSTERY PLANE"
	}
	line := [3]string{fmt.Sprintf("%-10s %s", head, cs)}

	airline := shortAirline(f.Airline)
	if airline == "" {
		airline = airlineFromCallsign(cs)
	}
	typ := shortType(f.Type)
	if typ == "" && ac != nil {
		typ = strings.TrimSpace(ac.Type)
	}
	switch {
	case airline != "" && typ != "":
		line[1] = fmt.Sprintf("%-12s%s", airline, typ)
	default:
		line[1] = airline + typ
	}

	var route string
	o, d := shortAirport(f.Origin), shortAirport(f.Destination)
	switch {
	case o != "" && d != "":
		route = o + " > " + d
	case o != "":
		route = "FROM " + o
	case d != "":
		route = "TO " + d
	}
	var nums []string
	if f.AltFt > 0 {
		nums = append(nums, thousands(int(math.Round(f.AltFt)))+"FT")
	}
	if f.GsKt > 0 {
		nums = append(nums, fmt.Sprintf("%dKT", int(math.Round(f.GsKt))))
	}
	line[2] = strings.TrimSpace(fmt.Sprintf("%-9s %s", route, strings.Join(nums, " ")))
	for len(line[2]) > noticeCols && len(nums) > 0 { // drop the speed, then the altitude, to fit
		nums = nums[:len(nums)-1]
		line[2] = strings.TrimSpace(fmt.Sprintf("%-9s %s", route, strings.Join(nums, " ")))
	}

	for i := range line {
		padASCII(n.lines[i][:], strings.ToUpper(line[i]))
	}
	return n
}

// known blanks atc-mqtt's "Unknown" placeholder.
func known(s string) string {
	s = strings.TrimSpace(s)
	if strings.EqualFold(s, "unknown") || strings.EqualFold(s, "n/a") {
		return ""
	}
	return s
}

func shortAirport(s string) string {
	s = known(s)
	if len(s) > 4 { // a name, not a code: its first word
		s = strings.Fields(s)[0]
		if len(s) > 10 {
			s = s[:10]
		}
	}
	return strings.ToUpper(s)
}

// shortAirline drops the "Airlines"-type words: "Delta Air Lines" -> DELTA, "Air Canada" stays.
func shortAirline(s string) string {
	s = strings.ToUpper(known(s))
	var keep []string
	for _, w := range strings.Fields(s) {
		switch w {
		case "AIRLINES", "AIRLINE", "AIRWAYS", "LINES", "INC", "INC.", "CO", "CO.", "LLC", "CORP", "INTERNATIONAL":
			continue
		}
		keep = append(keep, w)
	}
	if len(keep) > 1 && keep[len(keep)-1] == "AIR" && keep[0] != "AIR" { // "Delta Air (Lines)"
		keep = keep[:len(keep)-1]
	}
	out := strings.Join(keep, " ")
	if len(out) > 11 && len(keep) > 0 {
		out = keep[0]
		if len(out) > 11 {
			out = out[:11]
		}
	}
	return out
}

// shortType keeps an ICAO type code as it is and shortens a full name: "Boeing 737-800" -> B737-800.
func shortType(s string) string {
	s = strings.ToUpper(known(s))
	f := strings.Fields(s)
	if len(f) < 2 {
		return s
	}
	rest := strings.Join(f[1:], " ")
	switch f[0] {
	case "BOEING", "CESSNA":
		if rest[0] >= '0' && rest[0] <= '9' {
			rest = f[0][:1] + rest
		}
	case "AIRBUS", "EMBRAER", "BOMBARDIER", "MITSUBISHI", "PIPER", "BEECHCRAFT", "DE", "MCDONNELL":
	default:
		rest = s
	}
	if len(rest) > 12 { // after a 12-column airline: 24 in all
		rest = rest[:12]
	}
	return rest
}

// airlineFromCallsign names the operator from an ICAO callsign prefix, for when atc-mqtt has no airline.
func airlineFromCallsign(cs string) string {
	if len(cs) < 4 {
		return ""
	}
	return callsignAirlines[cs[:3]]
}

var callsignAirlines = map[string]string{
	"AAL": "AMERICAN", "ASA": "ALASKA", "AAY": "ALLEGIANT", "DAL": "DELTA", "EDV": "ENDEAVOR", "ENY": "ENVOY",
	"FDX": "FEDEX", "FFT": "FRONTIER", "JBU": "JETBLUE", "JIA": "PSA", "MXY": "BREEZE", "NKS": "SPIRIT",
	"RPA": "REPUBLIC", "SKW": "SKYWEST", "SWA": "SOUTHWEST", "UAL": "UNITED", "UPS": "UPS", "GJS": "GOJET",
	"ASH": "MESA", "QXE": "HORIZON", "ACA": "AIR CANADA", "BAW": "BRITISH", "DLH": "LUFTHANSA", "AFR": "AIR FRANCE",
	"KLM": "KLM", "GTI": "ATLAS", "ABX": "ABX", "CPZ": "COMPASS", "SCX": "SUN COUNTRY", "VXP": "AVELO",
}

// thousands formats 12500 as "12,500".
func thousands(v int) string {
	s := fmt.Sprint(v)
	for i := len(s) - 3; i > 0 && s[i-1] != '-'; i -= 3 {
		s = s[:i] + "," + s[i:]
	}
	return s
}
