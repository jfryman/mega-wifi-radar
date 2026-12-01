package main

// radar/notice: the generic notice topic, JSON v1 (docs/notices.md, lode/ui/notices.md). Anything (Home
// Assistant, a flight feed, a script) can pop a notice on the cart: a doorbell, an info line, an alert, or an
// aircraft drawn exactly like a flyover. The relay trusts nothing in it: every string is cleaned and cut to
// the box, numbers are clamped, and a message it can't use is dropped and counted. Delivery is live-only
// (notices.offer): no cart polling, or older than ts + ttl_seconds, and it's gone.

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"strconv"
	"strings"
	"time"
)

const (
	radarNoticeVersion = 1
	noticeLines        = 2  // body lines under the title
	noticeSecsMin      = 3  // seconds on screen, clamped
	noticeSecsMax      = 60 //
	noticeTTLMax       = 300 * time.Second
	noticeFuture       = 5 * time.Second // a ts further ahead than this (a wrong clock) counts as now
	dedupeKeyMax       = 128
)

// radarNotice is one radar/notice message. Unknown fields are ignored, so v1 publishers may add their own.
type radarNotice struct {
	V        int            `json:"v"`
	Kind     string         `json:"kind"`
	Title    string         `json:"title"`
	Lines    []string       `json:"lines"`
	Chime    *string        `json:"chime"`
	Seconds  float64        `json:"seconds"`
	TS       float64        `json:"ts"`
	TTL      float64        `json:"ttl_seconds"`
	Dedupe   string         `json:"dedupe_key"`
	Aircraft *radarAircraft `json:"aircraft"`
}

// radarAircraft is kind=aircraft's optional detail: with no title the relay composes the flyover's three lines
// from it (composeNotice), and it finds the aircraft on the scope (icao, else callsign/position) for C DETAILS.
type radarAircraft struct {
	Callsign    string  `json:"callsign"`
	ICAO        string  `json:"icao"` // 6 hex digits
	Type        string  `json:"type"`
	Airline     string  `json:"airline"`
	Origin      string  `json:"origin"`
	Destination string  `json:"destination"`
	AltFt       float64 `json:"altitude_ft"`
	GsKt        float64 `json:"ground_speed_kt"`
	Track       float64 `json:"track"`
	Lat         float64 `json:"lat"`
	Lon         float64 `json:"lon"`
}

var noticeKinds = map[string]uint8{"aircraft": nkAircraft, "info": nkInfo, "doorbell": nkDoorbell, "alert": nkAlert}
var noticeChimes = map[string]uint8{"none": ncNone, "flyover": ncFlyover, "doorbell": ncDoorbell, "soft": ncSoft, "alert": ncAlert}

// kindDefaults: the chime and seconds a kind gets when the message doesn't say.
var kindDefaults = map[uint8]struct {
	chime uint8
	secs  uint8
}{
	nkAircraft: {ncFlyover, noticeSecs}, nkInfo: {ncNone, noticeSecs}, nkDoorbell: {ncDoorbell, 20}, nkAlert: {ncAlert, 20},
}

var errNoText = errors.New("no title, no lines and no aircraft to compose them from")

// parseRadarNotice turns a radar/notice payload into a notice, its expiry and its dedupe key. recv is when
// the relay got it (a missing ts). src (may be nil) finds a kind=aircraft notice's aircraft.
func parseRadarNotice(payload []byte, recv time.Time, src *source) (notice, time.Time, string, error) {
	var m radarNotice
	if err := json.Unmarshal(payload, &m); err != nil {
		return notice{}, time.Time{}, "", fmt.Errorf("not JSON v1: %w", err)
	}
	if m.V != radarNoticeVersion {
		return notice{}, time.Time{}, "", fmt.Errorf("v=%d: this relay reads v=%d", m.V, radarNoticeVersion)
	}

	kind, ok := noticeKinds[strings.ToLower(strings.TrimSpace(m.Kind))]
	if !ok {
		kind = nkInfo // unknown kinds render as info
	}
	def := kindDefaults[kind]
	n := notice{kind: kind, chime: def.chime, secs: def.secs}
	if m.Chime != nil {
		if c, ok := noticeChimes[strings.ToLower(strings.TrimSpace(*m.Chime))]; ok {
			n.chime = c
		}
	}
	if s := m.Seconds; s > 0 && !math.IsNaN(s) {
		n.secs = uint8(math.Max(noticeSecsMin, math.Min(noticeSecsMax, math.Round(s))))
	}

	ttl := 30 * time.Second
	if v := m.TTL; v > 0 && !math.IsNaN(v) && !math.IsInf(v, 0) {
		ttl = min(time.Duration(v*float64(time.Second)), noticeTTLMax)
	}
	ts := recv
	if v := m.TS; v > 0 && !math.IsNaN(v) && !math.IsInf(v, 0) && v < 1<<40 {
		ts = time.Unix(0, int64(v*1e9))
		if ts.After(recv.Add(noticeFuture)) {
			ts = recv
		}
	}
	exp := ts.Add(ttl)

	title := cleanNoticeText(m.Title, noticeTitle)
	var body []string
	for _, l := range m.Lines {
		if len(body) == noticeLines {
			break
		}
		body = append(body, cleanNoticeText(l, noticeCols))
	}

	if kind == nkAircraft && m.Aircraft != nil {
		a := m.Aircraft
		f := atcFlight{Number: cleanNoticeText(a.Callsign, 8), Airline: a.Airline, Type: a.Type, Origin: a.Origin,
			Destination: a.Destination, AltFt: clampF(a.AltFt, 0, 60000), GsKt: clampF(a.GsKt, 0, 2000),
			Heading: clampF(a.Track, 0, 360), Lat: clampF(a.Lat, -90, 90), Lon: clampF(a.Lon, -180, 180),
			Timestamp: ts.UTC().Format(time.RFC3339)}
		var ac *upstreamAC
		if src != nil {
			ac = src.match(f, recv)
		}
		if title == "" && len(body) == 0 {
			c := composeNotice(f, ac) // the flyover's own three lines, no loss
			c.chime, c.secs = n.chime, n.secs
			n = c
		} else if ac != nil {
			n.flags |= nICAO
			fmt.Sscanf(strings.TrimPrefix(ac.Hex, "~"), "%x", &n.icao)
		}
		if v, err := strconv.ParseUint(strings.TrimSpace(a.ICAO), 16, 24); err == nil && len(strings.TrimSpace(a.ICAO)) == 6 {
			n.flags |= nICAO
			n.icao = uint32(v)
		}
	}
	if n.lines[0][0] == 0 { // not composed above: the publisher's text
		if title == "" && len(body) == 0 {
			return notice{}, time.Time{}, "", errNoText
		}
		padASCII(n.lines[0][:], title)
		for i := range noticeLines {
			l := ""
			if i < len(body) {
				l = body[i]
			}
			padASCII(n.lines[1+i][:], l)
		}
	}
	key := cleanKey(m.Dedupe)
	return n, exp, key, nil
}

func clampF(v, lo, hi float64) float64 {
	if math.IsNaN(v) {
		return 0
	}
	return math.Max(lo, math.Min(hi, v))
}

// noticeFold maps common typography onto the box's charset.
var noticeFold = map[rune]string{
	'‘': "'", '’': "'", '‚': "'", '“': `"`, '”': `"`, '„': `"`, '–': "-", '—': "-", '‐': "-", '−': "-",
	'…': "...", '•': "*", '·': ".", '°': "", '×': "X", ' ': " ",
	'à': "A", 'á': "A", 'â': "A", 'ã': "A", 'ä': "A", 'å': "A", 'æ': "AE", 'ç': "C", 'è': "E", 'é': "E", 'ê': "E",
	'ë': "E", 'ì': "I", 'í': "I", 'î': "I", 'ï': "I", 'ñ': "N", 'ò': "O", 'ó': "O", 'ô': "O", 'õ': "O", 'ö': "O",
	'ø': "O", 'ù': "U", 'ú': "U", 'û': "U", 'ü': "U", 'ý': "Y", 'ÿ': "Y", 'ß': "SS",
}

// cleanNoticeText makes s safe for the box: upper case, the charset (0x20..0x5F: space, A-Z, 0-9 and
// !"#$%&'()*+,-./:;<=>?@[\]^_), whitespace runs as one space, anything else '?', cut to max characters.
func cleanNoticeText(s string, max int) string {
	var b strings.Builder
	space := true // drop leading spaces
	for _, r := range s {
		var out string
		switch {
		case r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == ' ':
			if !space {
				out = " "
			}
		case r >= 'a' && r <= 'z':
			out = string(r - 'a' + 'A')
		case r >= 0x20 && r <= 0x5F:
			out = string(r)
		case r == '{':
			out = "("
		case r == '}':
			out = ")"
		case r == '`':
			out = "'"
		case r == '|':
			out = "/"
		case r == '~':
			out = "-"
		default:
			if f, ok := noticeFold[r]; ok {
				out = f
			} else if f, ok := noticeFold[[]rune(strings.ToLower(string(r)))[0]]; ok {
				out = f
			} else if r >= 0x20 && r != 0x7F && !(r >= 0x80 && r < 0xA0) {
				out = "?"
			}
		}
		if out == "" {
			continue
		}
		space = out == " "
		b.WriteString(out)
		if b.Len() >= max {
			break
		}
	}
	t := b.String()
	if len(t) > max {
		t = t[:max]
	}
	return strings.TrimRight(t, " ")
}

// cleanKey keeps a dedupe key printable and bounded.
func cleanKey(s string) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7F {
			return -1
		}
		return r
	}, strings.TrimSpace(s))
	if len(s) > dedupeKeyMax {
		s = s[:dedupeKeyMax]
	}
	return s
}

// handleRadarNotice is the MQTT callback for radar/notice.
func (ns *notices) handleRadarNotice(m mqttMessage) {
	if m.retained { // an old message the broker kept: never timely
		ns.mu.Lock()
		ns.stats.DroppedRetain++
		ns.mu.Unlock()
		log.Printf("radar notice: %s: retained message dropped (publish with retain off)", m.topic)
		return
	}
	n, exp, key, err := parseRadarNotice(m.payload, ns.now(), ns.src)
	if err != nil {
		ns.mu.Lock()
		ns.stats.DroppedInvalid++
		ns.mu.Unlock()
		log.Printf("radar notice: %s: dropped: %v", m.topic, err)
		return
	}
	got, res := ns.offer(n, exp, key)
	log.Printf("radar notice %d (kind %d, chime %d, %v): %s", got.id, n.kind, n.chime, res, n.text())
}
