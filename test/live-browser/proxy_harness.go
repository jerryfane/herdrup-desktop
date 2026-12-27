//go:build ignore

// Spins up an invented upstream site (page, link, fetch, cookie login, WebSocket)
// behind two real siteproxy.TabProxy listeners (tabA and tabB) for real-browser
// Chromium and WebKit end-to-end verification.
package main

import (
	"compress/gzip"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"

	"github.com/coder/websocket"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy/siteproxytest"
)

func main() {
	appOrigin := flag.String("app-origin", "http://localhost:3000", "hosting app origin")
	flag.Parse()

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("X-Frame-Options", "DENY")
		_, _ = io.WriteString(w, `<!doctype html><html><body>
<h1 id="title">Home</h1>
<a id="to-about" href="/about">About</a>
<form id="post-form" method="POST" action="/form-submit"><input name="note" value="ok" /><button type="submit">Send</button></form>
<pre id="out"></pre>
<script>
window.__runChecks = async function(otherOrigin) {
  const res = { docCookieBefore: document.cookie };
  const loginResp = await fetch("/api/login", { method: "POST" });
  res.loginStatus = loginResp.status;
  res.docCookieAfter = document.cookie;
  document.cookie = "js_pref=1; path=/";
  res.docCookieAfterWrite = document.cookie;
  const whoResp = await fetch("/api/whoami");
  res.whoami = await whoResp.json();
  res.ws = await new Promise((resolve) => {
    const ws = new WebSocket("ws://" + location.host + "/ws");
    const msgs = [];
    const timer = setTimeout(() => resolve({ ok: false, msgs, err: "timeout" }), 4000);
    ws.onopen = () => ws.send("ping-1");
    ws.onmessage = (ev) => {
      msgs.push(String(ev.data));
      if (msgs.length >= 2) {
        clearTimeout(timer);
        ws.close();
        resolve({ ok: true, msgs });
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      resolve({ ok: false, msgs, err: "error" });
    };
  });
  if (otherOrigin) {
    try {
      const crossResp = await fetch(otherOrigin + "/api/whoami");
      res.otherTabFetchStatus = crossResp.status;
    } catch (e) {
      res.otherTabFetchBlocked = true;
    }
  }
  return res;
};
window.__checkWhoami = async function() {
  const r = await fetch("/api/whoami");
  return await r.json();
};
window.addEventListener("message", async (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  try {
    if (d.cmd === "runChecks") {
      const res = await window.__runChecks(d.otherOrigin);
      res.title = document.getElementById("title")?.textContent || "";
      window.parent.postMessage({ testReqId: d.testReqId, ok: true, res }, "*");
    } else if (d.cmd === "whoami") {
      const res = await window.__checkWhoami();
      window.parent.postMessage({ testReqId: d.testReqId, ok: true, res }, "*");
    } else if (d.cmd === "clickAbout") {
      document.getElementById("to-about").click();
      window.parent.postMessage({ testReqId: d.testReqId, ok: true }, "*");
    } else if (d.cmd === "submitForm") {
      document.getElementById("post-form").submit();
      window.parent.postMessage({ testReqId: d.testReqId, ok: true }, "*");
    }
  } catch (err) {
    window.parent.postMessage({ testReqId: d.testReqId, ok: false, error: String(err) }, "*");
  }
});
</script>
</body></html>`)
	})
	mux.HandleFunc("/about", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		_, _ = io.WriteString(gz, `<!doctype html><html><head></head><body><h1 id="title">About</h1><a id="to-home" href="/">Home</a></body></html>`)
		_ = gz.Close()
	})
	mux.HandleFunc("/form-submit", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		_ = r.ParseForm()
		wantOrigin := "http://" + r.Host
		if got := r.Header.Get("Origin"); got != wantOrigin {
			http.Error(w, "bad origin: "+got, http.StatusForbidden)
			return
		}
		http.Redirect(w, r, "/form-done?note="+r.FormValue("note"), http.StatusSeeOther)
	})
	mux.HandleFunc("/form-done", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="done">DONE:`+r.URL.Query().Get("note")+`</h1></body></html>`)
	})
	mux.HandleFunc("/api/login", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		http.SetCookie(w, &http.Cookie{
			Name:     "sid",
			Value:    "session-ok",
			Path:     "/",
			HttpOnly: true,
			Secure:   true,
			MaxAge:   300,
		})
		http.SetCookie(w, &http.Cookie{
			Name:     "csrf",
			Value:    "csrf-ok",
			Path:     "/",
			HttpOnly: false,
			MaxAge:   300,
		})
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	})
	mux.HandleFunc("/api/whoami", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"cookie": r.Header.Get("Cookie"),
		})
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			InsecureSkipVerify: true,
		})
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")
		ctx := r.Context()
		_ = conn.Write(ctx, websocket.MessageText, []byte("ws-connected:"+r.Header.Get("Cookie")))
		typ, data, err := conn.Read(ctx)
		if err == nil {
			_ = conn.Write(ctx, typ, append([]byte("echo:"), data...))
		}
	})

	upstream := httptest.NewServer(mux)
	defer upstream.Close()
	u, _ := url.Parse(upstream.URL)
	port, _ := strconv.Atoi(u.Port())

	herdr := siteproxytest.NewFakeHerdr()
	siteA := herdr.RegisterSite("w1:p1", uint16(port), "site-a", "process_tree")
	siteB := herdr.RegisterSite("w1:p2", uint16(port), "site-b", "process_tree")

	mgr := siteproxy.NewManager()
	defer mgr.CloseAll()

	tabA, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p1",
		SiteID:       siteA.ID,
		AppOrigin:    *appOrigin,
		InjectPicker: true,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "OpenTab A: %v\n", err)
		os.Exit(1)
	}
	tabB, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p2",
		SiteID:       siteB.ID,
		AppOrigin:    *appOrigin,
		InjectPicker: true,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "OpenTab B: %v\n", err)
		os.Exit(1)
	}

	out, _ := json.Marshal(map[string]any{
		"tabA": tabA,
		"tabB": tabB,
	})
	fmt.Println(string(out))

	// Wait until stdin closes so parent controls lifetime cleanly.
	_, _ = io.ReadAll(os.Stdin)
}
