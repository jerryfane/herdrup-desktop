// Shared interactive-page environment hardening script (SPEC-step3-4 §9.1).
// Embedded by Go (internal/pageguard) for desktop/Android and synced into
// sandbox/guard.js by scripts/syncSandbox.ts for the web sandbox.
//
// Strips WebRTC constructors and sendBeacon on the main window and guards
// HTMLIFrameElement.prototype.contentWindow, contentDocument, and window.frames
// against about:blank child-frame bypasses.
// Note: on engines without an engine-level WebRTC switch (macOS WKWebView,
// Android WebView, web browsers), an untrusted page can still reach a child
// frame's fresh Realm via window[0] indexed access after innerHTML="<iframe>".
// Therefore pages are strictly limited to web-type files inside their own
// folder (never dotfiles, secret names, or symlinks).
function __herdrupHardenEnvironment() {
  function hardenWindow(win) {
    if (!win) return;
    var rm = [
      "RTCPeerConnection",
      "webkitRTCPeerConnection",
      "mozRTCPeerConnection",
      "RTCDataChannel",
      "RTCSessionDescription",
      "RTCIceCandidate",
    ];
    for (var i = 0; i < rm.length; i++) {
      try {
        Object.defineProperty(win, rm[i], {
          value: undefined,
          writable: false,
          configurable: false,
        });
      } catch (_) {}
    }
    try {
      if (win.navigator) {
        Object.defineProperty(win.navigator, "sendBeacon", {
          value: undefined,
          writable: false,
          configurable: false,
        });
      }
    } catch (_) {}
  }
  hardenWindow(window);
  try {
    var cw = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow");
    if (cw && cw.get) {
      Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", {
        get: function () {
          var w = cw.get.call(this);
          hardenWindow(w);
          return w;
        },
        configurable: false,
      });
    }
  } catch (_) {}
  try {
    var cd = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentDocument");
    if (cd && cd.get) {
      Object.defineProperty(HTMLIFrameElement.prototype, "contentDocument", {
        get: function () {
          var d = cd.get.call(this);
          if (d && d.defaultView) hardenWindow(d.defaultView);
          return d;
        },
        configurable: false,
      });
    }
  } catch (_) {}
  try {
    Object.defineProperty(window, "frames", {
      get: function () {
        return undefined;
      },
      configurable: false,
    });
  } catch (_) {}
}
__herdrupHardenEnvironment();
// Tells the app which element of a page a comment points at, and when that
// element moved. Shared by the website preview (internal/siteproxy), pages of
// agents on desktop and Android (app/desk_page_server.go) and the web sandbox
// (sandbox/loader.js). The sandbox copies this one function into the page, so
// everything it needs stays inside it.
//
// Only the window that holds the page may ask, and only from appOrigin: "*" for
// pages of agents, which have no address of their own. The answer is page data:
// the app treats every field as untrusted.
function __herdrupInstallPicker(appOrigin) {
  var picked = null;
  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) return "#" + el.id.slice(0, 60);
    var parts = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 5) {
      var s = cur.tagName.toLowerCase();
      if (cur.classList && cur.classList.length) {
        s += "." + Array.from(cur.classList).slice(0, 2).join(".");
      }
      parts.unshift(s);
      cur = cur.parentElement;
    }
    return parts.join(" > ").slice(0, 200);
  }
  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent || (appOrigin !== "*" && ev.origin !== appOrigin)) return;
    var d = ev.data;
    if (!d || d.type !== "herdrup-pick-query" || typeof d.nonce !== "string") return;
    var el = document.elementFromPoint(Number(d.x) || 0, Number(d.y) || 0);
    picked = el;
    var r = el ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    var text = (el && el.textContent) || "";
    var role = (el && (el.getAttribute("role") || el.tagName.toLowerCase())) || "";
    var label = (el && (el.getAttribute("aria-label") || el.getAttribute("alt"))) || text;
    window.parent.postMessage(
      {
        type: "herdrup-pick-result",
        nonce: d.nonce,
        url_path: location.pathname + location.search,
        viewport: [window.innerWidth, window.innerHeight],
        selector: buildSelector(el),
        role: String(role).slice(0, 40),
        label: String(label).trim().slice(0, 80),
        text_excerpt: String(text).trim().slice(0, 120),
        rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
      },
      appOrigin
    );
  });
  // A part that scrolls beside the picked element (a live log, a ticker) moves
  // nothing the comment points at.
  var pending = false;
  window.addEventListener(
    "scroll",
    function (ev) {
      // Pages also send themselves "scroll" events on window, which holds no elements.
      var moved = ev.target;
      if (pending || (moved !== document && !(picked && moved.contains && moved.contains(picked)))) return;
      pending = true;
      requestAnimationFrame(function () {
        pending = false;
        window.parent.postMessage({ type: "herdrup-page-scrolled" }, appOrigin);
      });
    },
    { passive: true, capture: true }
  );
}
