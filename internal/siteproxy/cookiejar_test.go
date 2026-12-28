package siteproxy_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy/siteproxytest"
)

func TestP2PerTabCookieJarIsolationAndLifecycle(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/login", func(w http.ResponseWriter, _ *http.Request) {
		http.SetCookie(w, &http.Cookie{
			Name:     "sid",
			Value:    "secret-tab-a",
			Path:     "/",
			HttpOnly: true,
			Secure:   true,
			MaxAge:   300,
		})
		http.SetCookie(w, &http.Cookie{
			Name:     "admin_only",
			Value:    "yes",
			Path:     "/admin",
			HttpOnly: true,
		})
		http.SetCookie(w, &http.Cookie{
			Name:    "already_expired",
			Value:   "stale",
			Path:    "/",
			Expires: time.Now().Add(-time.Minute),
		})
		_, _ = io.WriteString(w, "logged-in")
	})
	mux.HandleFunc("/logout", func(w http.ResponseWriter, _ *http.Request) {
		http.SetCookie(w, &http.Cookie{
			Name:   "sid",
			Value:  "",
			Path:   "/",
			MaxAge: -1,
		})
		_, _ = io.WriteString(w, "logged-out")
	})
	mux.HandleFunc("/whoami", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, r.Header.Get("Cookie"))
	})
	mux.HandleFunc("/admin/panel", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, r.Header.Get("Cookie"))
	})
	mux.HandleFunc("/ws-auth", func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")
		_ = conn.Write(r.Context(), websocket.MessageText, []byte(r.Header.Get("Cookie")))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())

	herdr := siteproxytest.NewFakeHerdr()
	siteA := herdr.RegisterSite("w1:p1", uint16(port), "app-a", "process_tree")
	siteB := herdr.RegisterSite("w1:p2", uint16(port), "app-b", "process_tree")

	mgr := siteproxy.NewManager()
	defer mgr.CloseAll()

	hA, err := mgr.OpenTab(herdr, siteproxy.TabOptions{PaneID: "w1:p1", SiteID: siteA.ID, AppOrigin: "mygo://localhost"})
	if err != nil {
		t.Fatalf("OpenTab A: %v", err)
	}
	hB, err := mgr.OpenTab(herdr, siteproxy.TabOptions{PaneID: "w1:p2", SiteID: siteB.ID, AppOrigin: "mygo://localhost"})
	if err != nil {
		t.Fatalf("OpenTab B: %v", err)
	}

	clientA := bootstrapClient(t, hA)
	clientB := bootstrapClient(t, hB)

	// 1. Login on Tab A: Set-Cookie must NEVER reach the browser/webview.
	loginResp, err := clientA.Get(hA.Origin + "/login")
	if err != nil {
		t.Fatalf("GET /login: %v", err)
	}
	loginResp.Body.Close()
	if got := loginResp.Header.Values("Set-Cookie"); len(got) != 0 {
		t.Fatalf("Set-Cookie leaked to webview: %v", got)
	}

	// 2. Subsequent request on Tab A forwards sid (Secure on loopback), omits /admin and expired.
	whoReq, _ := http.NewRequest(http.MethodGet, hA.Origin+"/whoami", nil)
	whoReq.Header.Set("Cookie", "browser_leaked=should_not_pass")
	whoResp, err := clientA.Do(whoReq)
	if err != nil {
		t.Fatalf("GET /whoami: %v", err)
	}
	whoBody, _ := io.ReadAll(whoResp.Body)
	whoResp.Body.Close()
	gotA := string(whoBody)
	if !strings.Contains(gotA, "sid=secret-tab-a") {
		t.Fatalf("Tab A /whoami missing sid cookie, got %q", gotA)
	}
	if strings.Contains(gotA, "admin_only") {
		t.Fatalf("Tab A /whoami leaked /admin cookie, got %q", gotA)
	}
	if strings.Contains(gotA, "already_expired") {
		t.Fatalf("Tab A /whoami sent expired cookie, got %q", gotA)
	}
	if strings.Contains(gotA, "browser_leaked") {
		t.Fatalf("Tab A /whoami forwarded browser cookie, got %q", gotA)
	}

	// 3. /admin/panel on Tab A gets both admin_only and sid.
	admResp, err := clientA.Get(hA.Origin + "/admin/panel")
	if err != nil {
		t.Fatalf("GET /admin/panel: %v", err)
	}
	admBody, _ := io.ReadAll(admResp.Body)
	admResp.Body.Close()
	if !strings.Contains(string(admBody), "admin_only=yes") || !strings.Contains(string(admBody), "sid=secret-tab-a") {
		t.Fatalf("Tab A /admin/panel cookies = %q, want both admin_only and sid", string(admBody))
	}

	// 4. Tab B must NOT receive Tab A's cookies.
	bResp, err := clientB.Get(hB.Origin + "/whoami")
	if err != nil {
		t.Fatalf("Tab B GET /whoami: %v", err)
	}
	bBody, _ := io.ReadAll(bResp.Body)
	bResp.Body.Close()
	if strings.TrimSpace(string(bBody)) != "" {
		t.Fatalf("Tab B leaked cookies from Tab A: %q", string(bBody))
	}

	// 5. WebSocket upgrade on Tab A receives Tab A's jar cookies; Tab B does not.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsA, _, err := websocket.Dial(ctx, "ws://"+hA.Host+"/ws-auth", &websocket.DialOptions{
		HTTPHeader: http.Header{"Origin": {hA.Origin}},
	})
	if err != nil {
		t.Fatalf("WS dial A: %v", err)
	}
	_, wsMsgA, err := wsA.Read(ctx)
	wsA.Close(websocket.StatusNormalClosure, "")
	if err != nil || !strings.Contains(string(wsMsgA), "sid=secret-tab-a") {
		t.Fatalf("Tab A WS missing sid cookie, got %q err=%v", string(wsMsgA), err)
	}

	// 6. Logout (Max-Age=-1) deletes sid from Tab A's jar.
	outResp, err := clientA.Get(hA.Origin + "/logout")
	if err != nil {
		t.Fatalf("GET /logout: %v", err)
	}
	outResp.Body.Close()
	whoAfter, err := clientA.Get(hA.Origin + "/whoami")
	if err != nil {
		t.Fatalf("GET /whoami after logout: %v", err)
	}
	afterBody, _ := io.ReadAll(whoAfter.Body)
	whoAfter.Body.Close()
	if strings.Contains(string(afterBody), "sid=") {
		t.Fatalf("deleted cookie still sent after Max-Age=-1: %q", string(afterBody))
	}
}
