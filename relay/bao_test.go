package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeBao struct {
	mu      sync.Mutex
	n       int
	paths   []string
	revoked int
}

func (f *fakeBao) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paths = append(f.paths, r.Method+" "+r.URL.Path)
	switch {
	case r.URL.Path == "/v1/auth/jwt-k8s-ox/login":
		var body map[string]string
		json.NewDecoder(r.Body).Decode(&body)
		if body["role"] != "mqtt-mwradar-relay" || body["jwt"] != "sa-jwt" {
			http.Error(w, "denied", 403)
			return
		}
		fmt.Fprint(w, `{"auth":{"client_token":"s.login"}}`)
	case r.URL.Path == "/v1/identity/oidc/token/mqtt-mwradar-relay" && r.Header.Get("X-Vault-Token") == "s.login":
		f.n++
		fmt.Fprintf(w, `{"data":{"token":"jwt-%d"}}`, f.n)
	case r.URL.Path == "/v1/auth/token/revoke-self":
		f.revoked++
		w.WriteHeader(204)
	default:
		http.Error(w, "no", 403)
	}
}

func testBao(t *testing.T) (*baoMQTT, *fakeBao) {
	f := &fakeBao{}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	jwt := filepath.Join(t.TempDir(), "token")
	os.WriteFile(jwt, []byte("sa-jwt\n"), 0o600)
	env := map[string]string{"MQTT_BAO_ROLE": "mqtt-mwradar-relay", "MQTT_BAO_ADDR": srv.URL + "/", "MQTT_BAO_JWT_FILE": jwt}
	return baoFromEnv(func(k string) string { return env[k] }), f
}

func TestBaoFromEnv(t *testing.T) {
	if baoFromEnv(func(string) string { return "" }) != nil {
		t.Fatal("off without MQTT_BAO_ROLE")
	}
	b := baoFromEnv(func(k string) string { return map[string]string{"MQTT_BAO_ROLE": "mqtt-mwradar-relay"}[k] })
	if b.user != "mwradar-relay" || b.addr != "https://vault.svc.fryman.io:8200" || b.mount != "jwt-k8s-ox" ||
		b.jwtFile != "/var/run/secrets/openbao/token" {
		t.Fatalf("defaults %+v", b)
	}
}

func TestBaoPassword(t *testing.T) {
	b, f := testBao(t)
	p, err := b.password(context.Background())
	if err != nil || p != "jwt-1" {
		t.Fatalf("password %q %v", p, err)
	}
	if f.revoked != 1 || !strings.HasPrefix(f.paths[0], "POST /v1/auth/jwt-k8s-ox/login") {
		t.Fatalf("calls %v revoked %d", f.paths, f.revoked)
	}
	b.role = "mqtt-other"
	if _, err := b.password(context.Background()); err == nil {
		t.Fatal("a refused login must fail the session")
	}
}

// Every session connects with a fresh token as the password and the role's user name.
func TestMQTTSessionFetchesTokenPerSession(t *testing.T) {
	b, _ := testBao(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	cfg := mqttConfig{host: "127.0.0.1", port: port, user: "ignored", pass: "ignored", topic: "atc/status",
		clientID: "c", keepalive: 30 * time.Second, bao: b}
	for i := 1; i <= 2; i++ {
		done := make(chan error, 1)
		go func() { _, err := mqttSession(context.Background(), cfg, func(mqttMessage) {}); done <- err }()
		conn, err := ln.Accept()
		if err != nil {
			t.Fatal(err)
		}
		conn.SetDeadline(time.Now().Add(5 * time.Second))
		typ, body, err := mqttRead(bufio.NewReader(conn))
		if err != nil || typ != mqttConnect {
			t.Fatalf("CONNECT %#x %v", typ, err)
		}
		want := mqttString(mqttString(nil, "mwradar-relay"), fmt.Sprintf("jwt-%d", i))
		if !bytes.HasSuffix(body, want) {
			t.Fatalf("session %d CONNECT body %x does not end with user/pass %x", i, body, want)
		}
		conn.Close()
		<-done
	}
}
