//go:build ignore

// Spins up an invented upstream site covering the full Live Browser test matrix
// (normal HTML, strict CSP with/without helper, cached JSON/text/image, 204/404/500,
// redirect chain, Back-redirected-to-login, path with space, pydoc-like #anchor,
// download link, same path twice, HTML with fetched table-row fragments, SPA with
// pushState, page with nested iframe, form POST, cookie login, WebSocket) behind
// real siteproxy.TabProxy listeners for Chromium and WebKit end-to-end verification.
package main

import (
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy/siteproxytest"
)

// 1x1 transparent PNG.
var tinyPNG, _ = base64.StdEncoding.DecodeString(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
)

type countingBackend struct {
	*siteproxytest.FakeHerdr
	mu          sync.Mutex
	closeCounts map[string]int
}

func (c *countingBackend) CloseSite(ctx context.Context, paneID, siteID string) (siteproxy.CloseResult, error) {
	c.mu.Lock()
	if c.closeCounts == nil {
		c.closeCounts = make(map[string]int)
	}
	c.closeCounts[siteID]++
	c.mu.Unlock()
	return c.FakeHerdr.CloseSite(ctx, paneID, siteID)
}

func (c *countingBackend) closeCount(siteID string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closeCounts[siteID]
}

type navRecord struct {
	TabID  string `json:"tabId"`
	Path   string `json:"path"`
	LoadID uint64 `json:"loadId"`
}

func main() {
	appOrigin := flag.String("app-origin", "http://localhost:3000", "hosting app origin")
	flag.Parse()

	var formPostStayCount atomic.Int64
	var formPostStayGetCount atomic.Int64
	var protectedRedirects atomic.Bool
	var dataJSONRequests atomic.Int64

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/hello world" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">HelloSpace</h1>
<script>
window.addEventListener("message", (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  if (d.cmd === "info") {
    window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { path: location.pathname + location.search + location.hash, title: document.getElementById("title")?.textContent || "" } }, "*");
  }
});
</script></body></html>`)
			return
		}
		if r.URL.Path != "/" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">NotFound404</h1><a id="to-home" href="/">Home</a></body></html>`)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("X-Frame-Options", "DENY")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body>
<h1 id="title">Home</h1>
<a id="to-about" href="/about">About</a>
<a id="to-json" href="/data.json">JSON</a>
<a id="to-plain" href="/plain.txt">Plain</a>
<a id="to-image" href="/pixel.png">Image</a>
<a id="to-204" href="/status-204">204</a>
<a id="to-404" href="/status-404">404</a>
<a id="to-500" href="/status-500">500</a>
<a id="to-csp" href="/strict-csp">StrictCSP</a>
<a id="to-csp-no-helper" href="/strict-csp-no-helper">StrictCSPNoHelper</a>
<a id="to-frag" href="/fragments">Fragments</a>
<a id="to-spa" href="/spa">SPA</a>
<a id="to-iframe" href="/with-iframe">Iframe</a>
<a id="to-json-iframe" href="/with-json-iframe">JSON iframe</a>
<a id="to-slow" href="/slow.html">Slow</a>
<a id="to-slow-json" href="/slow.json">Slow JSON</a>
<a id="to-section" href="/scanner.html#part">Section</a>
<a id="to-elsewhere" href="/elsewhere">Elsewhere</a>
<a id="to-pydoc" href="/pydoc.html">Pydoc</a>
<a id="to-protected" href="/protected">Protected</a>
<a id="to-download" href="/download.txt">Download</a>
<form id="post-form" method="POST" action="/form-submit"><input name="note" value="ok" /><button type="submit">Send</button></form>
<form id="post-stay-form" method="POST" action="/form-post-stay"><input name="item" value="mug" /><button type="submit">PostStay</button></form>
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
    } else if (d.cmd === "clickLink") {
      document.getElementById(d.linkId).click();
      window.parent.postMessage({ testReqId: d.testReqId, ok: true }, "*");
    } else if (d.cmd === "submitForm") {
      document.getElementById("post-form").submit();
      window.parent.postMessage({ testReqId: d.testReqId, ok: true }, "*");
    } else if (d.cmd === "submitStayForm") {
      document.getElementById("post-stay-form").submit();
      window.parent.postMessage({ testReqId: d.testReqId, ok: true }, "*");
    } else if (d.cmd === "info") {
      window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { path: location.pathname + location.search + location.hash, title: document.getElementById("title")?.textContent || document.body.textContent.slice(0, 80) } }, "*");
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
		_, _ = io.WriteString(gz, `<!doctype html><html><head></head><body>
<h1 id="title">About</h1>
<a id="to-home" href="/">Home</a>
<a id="to-self" href="/about">Self</a>
<script>
window.addEventListener("message", (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  if (d.cmd === "clickLink") {
    document.getElementById(d.linkId).click();
    window.parent.postMessage({ testReqId: d.testReqId, ok: true }, "*");
  } else if (d.cmd === "info") {
    window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { path: location.pathname + location.search + location.hash, title: document.getElementById("title")?.textContent || "" } }, "*");
  }
});
</script>
</body></html>`)
		_ = gz.Close()
	})

	// Redirect chain: /admin -> 301 /admin/ -> 302 /admin/login/?next=/admin/
	mux.HandleFunc("/admin", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/admin/", http.StatusMovedPermanently)
	})
	mux.HandleFunc("/admin/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/admin/" {
			http.Redirect(w, r, "/admin/login/?next=/admin/", http.StatusFound)
			return
		}
		http.NotFound(w, r)
	})
	mux.HandleFunc("/admin/login/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">AdminLogin</h1><p id="next">`+r.URL.Query().Get("next")+`</p>
<script>
window.addEventListener("message", (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  if (d.cmd === "info") {
    window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { path: location.pathname + location.search + location.hash, title: document.getElementById("title")?.textContent || "" } }, "*");
  }
});
</script></body></html>`)
	})

	// Protected page that can be toggled to redirect to login on Back.
	mux.HandleFunc("/protected", func(w http.ResponseWriter, r *http.Request) {
		if protectedRedirects.Load() {
			http.Redirect(w, r, "/admin/login/?next=/protected", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">Protected</h1><a id="to-about" href="/about">About</a>
<script>
window.addEventListener("message", (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  if (d.cmd === "clickLink") {
    document.getElementById(d.linkId).click();
    window.parent.postMessage({ testReqId: d.testReqId, ok: true }, "*");
  } else if (d.cmd === "info") {
    window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { path: location.pathname + location.search + location.hash, title: document.getElementById("title")?.textContent || "" } }, "*");
  }
});
</script></body></html>`)
	})

	// Path with a space (/hello world) is handled in the "/" handler above.

	// pydoc-like page with #anchor link and link to another document.
	mux.HandleFunc("/pydoc.html", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body>
<h1 id="title">Pydoc</h1>
<a id="to-anchor" href="#JSONDecoder">JSONDecoder</a>
<a id="to-scanner" href="/scanner.html">scanner</a>
<div id="JSONDecoder">Decoder section</div>
<script>
window.addEventListener("message", (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  if (d.cmd === "clickLink") {
    document.getElementById(d.linkId).click();
    window.parent.postMessage({ testReqId: d.testReqId, ok: true }, "*");
  } else if (d.cmd === "info") {
    window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { path: location.pathname + location.search + location.hash, title: document.getElementById("title")?.textContent || "" } }, "*");
  }
});
</script>
</body></html>`)
	})
	mux.HandleFunc("/scanner.html", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">Scanner</h1>
<script>
window.addEventListener("message", (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  if (d.cmd === "info") {
    window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { path: location.pathname + location.search + location.hash, title: document.getElementById("title")?.textContent || "" } }, "*");
  }
});
</script></body></html>`)
	})

	// Download link (Content-Disposition: attachment).
	mux.HandleFunc("/download.txt", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="report.txt"`)
		_, _ = io.WriteString(w, "download-body-ok")
	})

	mux.HandleFunc("/strict-csp", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">StrictCSP</h1><p id="cookie">`+r.Header.Get("Cookie")+`</p><a id="to-home" href="/">Home</a></body></html>`)
	})

	// Strict CSP sandbox page where NO script (not even nonced helper) can run.
	mux.HandleFunc("/strict-csp-no-helper", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "sandbox")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">StrictCSPNoHelper</h1><p id="cookie">`+r.Header.Get("Cookie")+`</p></body></html>`)
	})

	// JSON page with cache headers (like python3 -m http.server / static server).
	mux.HandleFunc("/data.json", func(w http.ResponseWriter, r *http.Request) {
		n := dataJSONRequests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "public, max-age=600")
		w.Header().Set("ETag", `"data-v1"`)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"page":   "json",
			"req":    n,
			"cookie": r.Header.Get("Cookie"),
		})
	})

	mux.HandleFunc("/plain.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=600")
		w.Header().Set("ETag", `"plain-v1"`)
		_, _ = io.WriteString(w, "plain-text-ok cookie="+r.Header.Get("Cookie"))
	})

	mux.HandleFunc("/pixel.png", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Cache-Control", "public, max-age=600")
		w.Header().Set("X-Cookie-Present", strconv.FormatBool(r.Header.Get("Cookie") != ""))
		_, _ = w.Write(tinyPNG)
	})

	mux.HandleFunc("/status-204", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})

	mux.HandleFunc("/status-404", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">Page404</h1><p id="cookie">`+r.Header.Get("Cookie")+`</p></body></html>`)
	})

	mux.HandleFunc("/status-500", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">Page500</h1><p id="cookie">`+r.Header.Get("Cookie")+`</p></body></html>`)
	})

	mux.HandleFunc("/fragments", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body>
<h1 id="title">Fragments</h1>
<p id="cookie">`+r.Header.Get("Cookie")+`</p>
<table><tbody id="rows"><tr><td>Row 1</td></tr></tbody></table>
<script>
window.addEventListener("message", async (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  if (d.cmd === "loadFragment") {
    const resp = await fetch("/fragment-rows", { headers: { "HX-Request": "true" } });
    const html = await resp.text();
    const tbody = document.getElementById("rows");
    tbody.insertAdjacentHTML("beforeend", html);
    window.parent.postMessage({
      testReqId: d.testReqId,
      ok: true,
      res: {
        raw: html,
        cacheControl: resp.headers.get("cache-control"),
        etag: resp.headers.get("etag"),
        rowCount: tbody.querySelectorAll("tr").length,
      }
    }, "*");
  }
});
</script>
</body></html>`)
	})

	mux.HandleFunc("/fragment-rows", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=120")
		w.Header().Set("ETag", `"frag-v1"`)
		_, _ = io.WriteString(w, `<tr><td>Row 2</td></tr><tr><td>Row 3</td></tr>`)
	})

	mux.HandleFunc("/spa", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body>
<h1 id="title">SPA</h1>
<p id="spa-route"></p>
<a id="to-about" href="/about">About</a>
<p id="cookie">`+r.Header.Get("Cookie")+`</p>
<script>
function syncRoute(){ document.getElementById("spa-route").textContent = location.pathname; }
syncRoute();
window.addEventListener("popstate", syncRoute);
window.addEventListener("message", (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  if (d.cmd === "pushStep") {
    history.pushState({ step: d.step }, "", "/spa/step" + d.step);
    syncRoute();
    window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { route: location.pathname } }, "*");
  } else if (d.cmd === "clickLink") {
    document.getElementById(d.linkId).click();
    window.parent.postMessage({ testReqId: d.testReqId, ok: true }, "*");
  } else if (d.cmd === "getRoute") {
    window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { route: location.pathname } }, "*");
  }
});
</script>
</body></html>`)
	})
	mux.HandleFunc("/spa/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">SPA</h1><p id="spa-route">`+r.URL.Path+`</p><p id="cookie">`+r.Header.Get("Cookie")+`</p>
<script>
window.addEventListener("message", (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  if (d.cmd === "getRoute") {
    window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { route: location.pathname } }, "*");
  }
});
</script></body></html>`)
	})

	// Pages that send their headers long before their body, like python's pydoc.
	slow := func(contentType, body string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", contentType)
			w.(http.Flusher).Flush()
			select {
			case <-time.After(400 * time.Millisecond):
			case <-r.Context().Done():
				return
			}
			_, _ = io.WriteString(w, body)
		}
	}
	mux.HandleFunc("/slow.html", slow("text/html; charset=utf-8", `<!doctype html><html><head></head><body><h1 id="title">Slow</h1></body></html>`))
	mux.HandleFunc("/slow.json", slow("application/json", `{"page":"slow"}`))
	mux.HandleFunc("/elsewhere", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://accounts.example.com/", http.StatusFound)
	})
	mux.HandleFunc("/with-json-iframe", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><h1 id="title">WithJSONFrame</h1><a id="to-slow-json" href="/slow.json">Slow JSON</a><iframe src="/data.json"></iframe>
<script>
window.addEventListener("message", (ev) => {
  const d = ev.data;
  if (!d || typeof d.testReqId !== "string") return;
  if (d.cmd === "clickLink") document.getElementById(d.linkId).click();
  window.parent.postMessage({ testReqId: d.testReqId, ok: true, res: { path: location.pathname, title: "WithJSONFrame" } }, "*");
});
</script></body></html>`)
	})
	mux.HandleFunc("/with-iframe", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body>
<h1 id="title">WithIframe</h1>
<p id="cookie">`+r.Header.Get("Cookie")+`</p>
<iframe id="nested" src="/nested-child"></iframe>
</body></html>`)
	})
	mux.HandleFunc("/nested-child", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head></head><body><p id="nested-ok">NestedChild</p></body></html>`)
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

	mux.HandleFunc("/form-post-stay", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if r.Method == http.MethodPost {
			n := formPostStayCount.Add(1)
			_, _ = io.WriteString(w, fmt.Sprintf(`<!doctype html><html><head></head><body><h1 id="title">PostStay:%d</h1></body></html>`, n))
			return
		}
		g := formPostStayGetCount.Add(1)
		_, _ = io.WriteString(w, fmt.Sprintf(`<!doctype html><html><head></head><body><h1 id="title">GetStay:%d</h1></body></html>`, g))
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

	herdr := &countingBackend{FakeHerdr: siteproxytest.NewFakeHerdr()}
	siteA := herdr.RegisterSite("w1:p1", uint16(port), "site-a", "process_tree")
	siteB := herdr.RegisterSite("w1:p2", uint16(port), "site-b", "process_tree")
	openedPort, err := herdr.OpenPort(context.Background(), "w1:p3", uint16(port))
	if err != nil {
		fmt.Fprintf(os.Stderr, "OpenPort: %v\n", err)
		os.Exit(1)
	}
	sitePort := openedPort.Site

	var navMu sync.Mutex
	navEvents := map[string][]string{}
	navRecords := map[string][]navRecord{}
	sseSubs := map[chan navRecord]string{}
	recordNav := func(tabID, p string, loadID uint64) {
		rec := navRecord{TabID: tabID, Path: p, LoadID: loadID}
		navMu.Lock()
		navEvents[tabID] = append(navEvents[tabID], p)
		navRecords[tabID] = append(navRecords[tabID], rec)
		for ch, wantTab := range sseSubs {
			if wantTab == "" || wantTab == tabID {
				select {
				case ch <- rec:
				default:
				}
			}
		}
		navMu.Unlock()
	}

	mgr := siteproxy.NewManager()
	defer mgr.CloseAll()

	tabA, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p1",
		SiteID:       siteA.ID,
		AppOrigin:    *appOrigin,
		InjectPicker: true,
		OnNavigate:   recordNav,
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
		OnNavigate:   recordNav,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "OpenTab B: %v\n", err)
		os.Exit(1)
	}
	tabPort, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p3",
		SiteID:       sitePort.ID,
		AppOrigin:    *appOrigin,
		InjectPicker: true,
		OnNavigate:   recordNav,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "OpenTab Port: %v\n", err)
		os.Exit(1)
	}

	// Small localhost control API for run-ci.mjs.
	ctlMux := http.NewServeMux()
	ctlMux.HandleFunc("/renew", func(w http.ResponseWriter, r *http.Request) {
		tabID := r.URL.Query().Get("tabId")
		nextPath := r.URL.Query().Get("next")
		fresh, err := mgr.RenewStartURL(tabID, nextPath)
		if err != nil {
			http.Error(w, err.Error(), http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"startUrl": fresh})
	})
	ctlMux.HandleFunc("/events", func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flusher", http.StatusInternalServerError)
			return
		}
		wantTab := r.URL.Query().Get("tabId")
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, ": ok\n\n")
		flusher.Flush()

		ch := make(chan navRecord, 64)
		navMu.Lock()
		var backlog []navRecord
		if wantTab != "" {
			backlog = append(backlog, navRecords[wantTab]...)
		}
		sseSubs[ch] = wantTab
		navMu.Unlock()
		defer func() {
			navMu.Lock()
			delete(sseSubs, ch)
			navMu.Unlock()
		}()
		for _, rec := range backlog {
			b, _ := json.Marshal(rec)
			_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
			flusher.Flush()
		}
		for {
			select {
			case <-r.Context().Done():
				return
			case rec := <-ch:
				b, _ := json.Marshal(rec)
				_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
				flusher.Flush()
			}
		}
	})
	ctlMux.HandleFunc("/set-back-redirect", func(w http.ResponseWriter, r *http.Request) {
		protectedRedirects.Store(r.URL.Query().Get("on") == "1")
		w.WriteHeader(http.StatusNoContent)
	})
	ctlMux.HandleFunc("/state", func(w http.ResponseWriter, r *http.Request) {
		navMu.Lock()
		navCopy := make(map[string][]string, len(navEvents))
		for k, v := range navEvents {
			navCopy[k] = append([]string(nil), v...)
		}
		navMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"closeCountA":      herdr.closeCount(siteA.ID),
			"closeCountB":      herdr.closeCount(siteB.ID),
			"closeCountPort":   herdr.closeCount(sitePort.ID),
			"navEvents":        navCopy,
			"postStayCount":    formPostStayCount.Load(),
			"getStayCount":     formPostStayGetCount.Load(),
			"dataJSONRequests": dataJSONRequests.Load(),
		})
	})
	ctlLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintf(os.Stderr, "ctl listen: %v\n", err)
		os.Exit(1)
	}
	defer ctlLn.Close()
	go http.Serve(ctlLn, ctlMux)

	out, _ := json.Marshal(map[string]any{
		"upstreamPort": port,
		"siteA":        siteA,
		"siteB":        siteB,
		"sitePort":     sitePort,
		"tabA":         tabA,
		"tabB":         tabB,
		"tabPort":      tabPort,
		"ctlUrl":       "http://" + ctlLn.Addr().String(),
	})
	fmt.Println(string(out))

	// Wait until stdin closes so parent controls lifetime cleanly.
	_, _ = io.ReadAll(os.Stdin)
}
