package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

type signinCallSeen struct{ method, target, provider, signinID, value string }

// signinDesk is a desk whose host answers agent.signin.* as the contract says:
// its own agent w1:p1 and a federated one both wait for a sign-in.
func signinDesk(t *testing.T, capable bool) (*Desk, chan signinCallSeen) {
	t.Helper()
	calls := make(chan signinCallSeen, 16)
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{"type": "pong", "version": "0.9.6", "protocol": 22, "capabilities": map[string]bool{
					"api_bridge_multi": true, "events_v2": true, "agent_transcript": true, "agent_signin": capable,
				}}, nil
			case "agent.list":
				need := map[string]any{"reason": "sign_in"}
				return map[string]any{"type": "agent_list", "agents": []any{
					map[string]any{"pane_id": "w1:p1", "agent": "omp", "agent_status": "blocked", "setup_required": need},
					map[string]any{"pane_id": piID + "/w1:p1", "agent": "omp", "agent_status": "blocked", "machine_id": piID, "setup_required": need},
				}}, nil
			}
			if !strings.HasPrefix(method, "agent.signin.") {
				return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
			}
			var p struct {
				Target, Provider, Value string
				SigninID                string `json:"signin_id"`
			}
			_ = json.Unmarshal(raw, &p)
			calls <- signinCallSeen{method, p.Target, p.Provider, p.SigninID, p.Value}
			signin := map[string]any{"id": "signin-1", "provider": "anthropic", "state": "waiting",
				"url": "https://claude.ai/oauth/authorize?state=x", "input": map[string]any{"kind": "code", "prompt": "Paste"},
				"callback": map[string]any{"port": 54545, "path": "/callback"}}
			switch method {
			case "agent.signin.options":
				return map[string]any{"type": "agent_signin_options", "providers": []any{
					map[string]any{"id": "anthropic", "name": "Anthropic", "kind": "browser", "suggested": true},
				}}, nil
			case "agent.signin.status":
				return map[string]any{"type": "agent_signin"}, nil
			case "agent.signin.submit":
				if p.SigninID != "signin-1" {
					return nil, &fakeherdr.APIError{Code: "signin_not_found", Message: "no such sign-in"}
				}
				signin["state"] = "working"
			case "agent.signin.cancel":
				signin["state"], signin["error"] = "failed", map[string]any{"code": "cancelled"}
			}
			return map[string]any{"type": "agent_signin", "signin": signin}, nil
		}
	})
	waitFor(t, "a listed board", func() bool { b := d.Board(); return b != nil && b.ListedAt != "" })
	return d, calls
}

func openSigninView(t *testing.T, d *Desk, pane string) AgentView {
	t.Helper()
	board := d.Board()
	view, err := d.OpenAgentView(AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: pane}, "signin-"+pane)
	if err != nil {
		t.Fatal(err)
	}
	return view
}

// Every call names the agent and keeps herdr's answer and its error's code.
func TestAgentSignin(t *testing.T) {
	d, calls := signinDesk(t, true)
	view := openSigninView(t, d, "w1:p1")
	if view.SetupRequired != "sign_in" || !view.AgentSignin {
		t.Fatalf("view = %q, %v", view.SetupRequired, view.AgentSignin)
	}
	ctx := context.Background()
	providers, err := d.AgentSigninOptions(ctx, view.Token)
	if err != nil || len(providers) != 1 || providers[0].ID != "anthropic" || !providers[0].Suggested {
		t.Fatalf("options = %+v, %v", providers, err)
	}
	signin, err := d.AgentSigninStart(ctx, view.Token, "anthropic")
	if err != nil || signin.ID != "signin-1" || signin.Input.Kind != "code" || signin.Callback.Port != 54545 {
		t.Fatalf("start = %+v, %v", signin, err)
	}
	if signin, err = d.AgentSigninSubmit(ctx, view.Token, "signin-1", "the-code"); err != nil || signin.State != "working" {
		t.Fatalf("submit = %+v, %v", signin, err)
	}
	if _, err = d.AgentSigninSubmit(ctx, view.Token, "other", "secret-code"); err == nil || !strings.Contains(err.Error(), "signin_not_found") || strings.Contains(err.Error(), "secret-code") {
		t.Fatalf("refused submit = %v", err)
	}
	if signin, err = d.AgentSigninStatus(ctx, view.Token); err != nil || signin != nil {
		t.Fatalf("status with none = %+v, %v", signin, err)
	}
	if err = d.AgentSigninCancel(ctx, view.Token, "signin-1"); err != nil {
		t.Fatal(err)
	}
	want := []signinCallSeen{
		{"agent.signin.options", "w1:p1", "", "", ""},
		{"agent.signin.start", "w1:p1", "anthropic", "", ""},
		{"agent.signin.submit", "w1:p1", "", "signin-1", "the-code"},
		{"agent.signin.submit", "w1:p1", "", "other", "secret-code"},
		{"agent.signin.status", "w1:p1", "", "", ""},
		{"agent.signin.cancel", "w1:p1", "", "signin-1", ""},
	}
	for _, w := range want {
		if got := <-calls; got != w {
			t.Fatalf("call = %+v, want %+v", got, w)
		}
	}
}

// A host without the capability, and another machine's agent, are never asked:
// the page still learns why the agent takes no message.
func TestAgentSigninRefused(t *testing.T) {
	for _, tc := range []struct {
		capable bool
		pane    string
	}{{false, "w1:p1"}, {true, piID + "/w1:p1"}} {
		d, calls := signinDesk(t, tc.capable)
		d.openBrowser = func(string) error { t.Error("opened a page"); return nil }
		view := openSigninView(t, d, tc.pane)
		if view.SetupRequired != "sign_in" || view.AgentSignin {
			t.Fatalf("%s: view = %q, %v", tc.pane, view.SetupRequired, view.AgentSignin)
		}
		ctx := context.Background()
		_, options := d.AgentSigninOptions(ctx, view.Token)
		_, start := d.AgentSigninStart(ctx, view.Token, "anthropic")
		_, submit := d.AgentSigninSubmit(ctx, view.Token, "signin-1", "x")
		_, status := d.AgentSigninStatus(ctx, view.Token)
		cancel := d.AgentSigninCancel(ctx, view.Token, "signin-1")
		open := d.OpenAgentSignin(view.Token, "signin-1", "https://claude.ai/", nil)
		for _, err := range []error{options, start, submit, status, cancel, open} {
			if err != errAgentSigninUnavailable {
				t.Errorf("%s: err = %v", tc.pane, err)
			}
		}
		if len(calls) != 0 {
			t.Errorf("%s: herdr was asked: %+v", tc.pane, <-calls)
		}
	}
}

// The page's return reaches herdr once, as the full localhost address. Only
// https opens.
func TestOpenAgentSigninTakesTheReturn(t *testing.T) {
	d, calls := signinDesk(t, true)
	view := openSigninView(t, d, "w1:p1")
	var opened []string
	d.openBrowser = func(u string) error { opened = append(opened, u); return nil }
	callback := &herdrapi.AgentSigninCallback{Port: freePort(t), Path: "/callback"}
	for _, address := range []string{"http://claude.ai/", "javascript:alert(1)", "file:///etc/passwd", "https:"} {
		if err := d.OpenAgentSignin(view.Token, "signin-1", address, callback); err != errAgentSigninAddress {
			t.Errorf("%s: %v", address, err)
		}
	}
	if err := d.OpenAgentSignin(view.Token, "signin-1", "https://claude.ai/oauth?state=x", callback); err != nil {
		t.Fatal(err)
	}
	if len(opened) != 1 || opened[0] != "https://claude.ai/oauth?state=x" {
		t.Fatalf("opened %q", opened)
	}
	// Another page knows the port, not the state.
	if status, _ := signinVisit(t, callback.Port, http.MethodGet, "/callback?code=evil&state=y", ""); status != 404 {
		t.Fatalf("a return without the state = %d", status)
	}
	base := "http://localhost:" + strconv.Itoa(callback.Port)
	status, page := signinVisit(t, callback.Port, http.MethodGet, "/callback?code=a%2Bb&state=x", "")
	if status != 200 || !strings.Contains(page, "You can close this page") {
		t.Fatalf("return = %d %q", status, page)
	}
	if got := <-calls; got != (signinCallSeen{"agent.signin.submit", "w1:p1", "", "signin-1", base + "/callback?code=a%2Bb&state=x"}) {
		t.Fatalf("call = %+v", got)
	}
	waitFor(t, "the listener to close", func() bool { return !signinListening(callback.Port) })
}

func signinVisit(t *testing.T, port int, method, path, host string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(method, "http://127.0.0.1:"+strconv.Itoa(port)+path, nil)
	req.Host = host
	if host == "" {
		req.Host = "localhost:" + strconv.Itoa(port)
	}
	res, err := (&http.Client{Transport: &http.Transport{DisableKeepAlives: true}}).Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(body)
}

func signinListening(port int) bool {
	c, err := net.DialTimeout("tcp4", "127.0.0.1:"+strconv.Itoa(port), time.Second)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

func TestSigninReturn(t *testing.T) {
	port := freePort(t)
	callback := herdrapi.AgentSigninCallback{Port: port, Path: "/auth/callback"}
	got := make(chan string, 4)
	take := func(_ context.Context, address string) { got <- address }
	var r signinReturn
	if err := r.await(context.Background(), signinOwner{target: "w1:p1", signinID: "s1"}, callback, take); err != nil {
		t.Fatal(err)
	}
	here := "localhost:" + strconv.Itoa(port)
	for _, no := range []struct{ method, path, host string }{
		{http.MethodGet, "/favicon.ico?x=1", here},
		{http.MethodGet, "/auth/callback/more?code=x", here},
		{http.MethodGet, "/auth/callback", here},
		{http.MethodPost, "/auth/callback?code=x", here},
		{http.MethodGet, "/auth/callback?code=x", "evil.example"},
		{http.MethodGet, "/auth/callback?code=x", "evil.example:" + strconv.Itoa(port)},
	} {
		if status, _ := signinVisit(t, port, no.method, no.path, no.host); status < 400 {
			t.Errorf("%+v answered %d", no, status)
		}
	}
	if len(got) != 0 {
		t.Fatalf("took %q", <-got)
	}

	// A second app, or omp itself, holds the port: no listener, no error shown.
	var other signinReturn
	if err := other.await(context.Background(), signinOwner{signinID: "s2"}, callback, take); err == nil {
		t.Fatal("listened on a taken port")
	}

	// A running sign-in keeps its listener, one that ended or was replaced, or
	// a lost connection, closes it at once.
	// Another agent without a sign-in leaves it alone.
	r.keepOnly("s1")
	r.ended("w2:p1")
	if !signinListening(port) {
		t.Fatal("closed while the sign-in runs")
	}
	r.ended("w1:p1")
	if signinListening(port) {
		t.Fatal("listens after the sign-in ended")
	}
	ctx, cancel := context.WithCancel(context.Background())
	if err := r.await(ctx, signinOwner{signinID: "s3"}, callback, take); err != nil {
		t.Fatal(err)
	}
	cancel()
	waitFor(t, "the listener to close", func() bool { return !signinListening(port) })
}
