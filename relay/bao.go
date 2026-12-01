package main

// The house MQTT bus (EMQX, infra/argocd-ox lode cluster/mqtt-bus.md) takes a core OpenBao identity token as
// the MQTT password. It lives one hour and EMQX drops the session when it expires, so a fresh one is fetched
// at the start of every session (mqttSession), never cached:
//
//	POST <addr>/v1/auth/<mount>/login {"role": <role>, "jwt": <projected service-account token>} -> client token
//	GET  <addr>/v1/identity/oidc/token/<role> (X-Vault-Token) -> data.token = the MQTT password
//
// Off unless MQTT_BAO_ROLE is set (then -mqtt-user / MQTT_PASSWORD are not used). Same recipe as bao_mqtt.py in
// the house's Python services (frykin/homeatc).

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"
)

type baoMQTT struct {
	addr, mount, role, jwtFile, user string
	client                           *http.Client
}

// baoFromEnv returns nil when MQTT_BAO_ROLE is unset.
func baoFromEnv(getenv func(string) string) *baoMQTT {
	role := strings.TrimSpace(getenv("MQTT_BAO_ROLE"))
	if role == "" {
		return nil
	}
	or := func(k, d string) string {
		if v := strings.TrimSpace(getenv(k)); v != "" {
			return v
		}
		return d
	}
	return &baoMQTT{
		addr:    strings.TrimRight(or("MQTT_BAO_ADDR", "https://vault.svc.fryman.io:8200"), "/"),
		mount:   or("MQTT_BAO_AUTH_MOUNT", "jwt-k8s-ox"),
		role:    role,
		jwtFile: or("MQTT_BAO_JWT_FILE", "/var/run/secrets/openbao/token"),
		user:    or("MQTT_BAO_USERNAME", strings.TrimPrefix(role, "mqtt-")),
		client:  &http.Client{Timeout: 10 * time.Second},
	}
}

func (b *baoMQTT) call(ctx context.Context, method, path, token string, body any, out any) error {
	var rd *bytes.Reader
	if body != nil {
		buf, _ := json.Marshal(body)
		rd = bytes.NewReader(buf)
	} else {
		rd = bytes.NewReader(nil)
	}
	req, err := http.NewRequestWithContext(ctx, method, b.addr+"/v1/"+path, rd)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("X-Vault-Token", token)
	}
	resp, err := b.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("openbao %s %s: HTTP %d", method, path, resp.StatusCode)
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

// password logs in and reads a fresh identity token; the login token is revoked afterwards.
func (b *baoMQTT) password(ctx context.Context) (string, error) {
	sa, err := os.ReadFile(b.jwtFile)
	if err != nil {
		return "", err
	}
	var login struct {
		Auth struct {
			ClientToken string `json:"client_token"`
		} `json:"auth"`
	}
	if err := b.call(ctx, "POST", "auth/"+b.mount+"/login", "",
		map[string]string{"role": b.role, "jwt": strings.TrimSpace(string(sa))}, &login); err != nil {
		return "", err
	}
	tok := login.Auth.ClientToken
	if tok == "" {
		return "", fmt.Errorf("openbao login (role %s): no client token", b.role)
	}
	defer b.call(context.Background(), "POST", "auth/token/revoke-self", tok, map[string]string{}, nil)
	var id struct {
		Data struct {
			Token string `json:"token"`
		} `json:"data"`
	}
	if err := b.call(ctx, "GET", "identity/oidc/token/"+b.role, tok, nil, &id); err != nil {
		return "", err
	}
	if id.Data.Token == "" {
		return "", fmt.Errorf("openbao identity/oidc/token/%s: empty token", b.role)
	}
	return id.Data.Token, nil
}
