package main

// Consumer gate (foxden/backlog#178): consumers.lock lists every consumer of the relay HTTP contract
// outside this repo and the AR_VER it accepts. When AR_VER moves, each one must be updated first
// ("accepts <new>", once its own change is merged) or explicitly broken on purpose ("refuses <new>"
// with a tracking link). The 2026-12-01 v8 -> v9 bump broke pixoo-cycler's radar screen with every
// pipeline green; this test is what turns that bump red.

import (
	"bufio"
	"os"
	"strconv"
	"strings"
	"testing"
)

const consumersPath = "consumers.lock"

type consumer struct {
	name, verb, where string
	ver               int64
	line              int
}

func readConsumers(t *testing.T) []consumer {
	t.Helper()
	f, err := os.Open(consumersPath)
	if err != nil {
		t.Fatalf("%s missing: list the relay's external consumers (or none)", consumersPath)
	}
	defer f.Close()
	var cs []consumer
	sc := bufio.NewScanner(f)
	for n := 1; sc.Scan(); n++ {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fs := strings.Fields(line)
		if len(fs) < 4 || (fs[1] != "accepts" && fs[1] != "refuses") {
			t.Fatalf("%s:%d: want `<consumer> accepts|refuses <AR_VER> <where|link>`, got %q", consumersPath, n, line)
		}
		v, err := strconv.ParseInt(fs[2], 10, 64)
		if err != nil {
			t.Fatalf("%s:%d: version %q: %v", consumersPath, n, fs[2], err)
		}
		cs = append(cs, consumer{fs[0], fs[1], strings.Join(fs[3:], " "), v, n})
	}
	return cs
}

func TestContractConsumers(t *testing.T) {
	h := loadHeader(t)
	ver := h.ints["AR_VER"]
	if ver != frameVer {
		t.Fatalf("AR_VER %d != frameVer %d", ver, frameVer)
	}
	seen := map[string]bool{}
	for _, c := range readConsumers(t) {
		if seen[c.name] {
			t.Errorf("%s:%d: %s listed twice", consumersPath, c.line, c.name)
		}
		seen[c.name] = true
		switch {
		case c.ver == ver:
			// accepts: ready for this version; refuses: broken on purpose, tracked at c.where.
		case c.verb == "refuses":
			t.Errorf("%s:%d: %s refuses v%d but the contract is v%d: drop the refusal or update it", consumersPath, c.line, c.name, c.ver, ver)
		default:
			t.Errorf("AR_VER is %d but %s accepts v%d (%s): merge the consumer's update first and set `accepts %d`, "+
				"or write `refuses %d <tracking link>` to break it on purpose (%s)", ver, c.name, c.ver, c.where, ver, ver, consumersPath)
		}
	}
}
