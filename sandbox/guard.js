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
// Tells the app how tall a page is. Shared by pages of agents on desktop and
// Android (app/desk_page_server.go) and the web sandbox (sandbox/loader.js),
// which copies this one function into the page: everything it needs stays inside.
//
// `height` never drops below the frame, as apps up to 0.1.2-preview.115 expect.
// Once the page has loaded, `content` is its real height, also in a taller frame.
// Every new height of the frame is answered, also when the page stays as it is.
// `resized` marks such an answer, and what else changes right after it.
function __herdrupReportHeight(send) {
  var last = "";
  var frame = window.innerHeight;
  var resizedAt = -Infinity;

  // The lowest edge inside el, without what a closed fold holds. A fixed part
  // needs room for itself only, wherever it and what is in it stand.
  function lowest(el, low) {
    for (var c = el.firstElementChild; c; c = c.nextElementSibling) {
      var style = getComputedStyle(c);
      // What a closed fold holds still has a box.
      if (style.display === "none" || (style.display !== "contents" && c.checkVisibility && !c.checkVisibility())) continue;
      var box = c.getBoundingClientRect();
      var fixed = style.position === "fixed";
      low = Math.max(low, fixed ? box.height : box.bottom);
      if (!fixed && style.overflowY === "visible") low = lowest(c, low);
    }
    return low;
  }

  // What the body adds to its content on one side; the margin of its first or last child may fold into its own.
  function edge(body, side, child) {
    var style = getComputedStyle(body);
    return parseFloat(style["padding" + side]) + parseFloat(style["border" + side + "Width"]) +
      Math.max(parseFloat(style["margin" + side]), child ? parseFloat(getComputedStyle(child)["margin" + side]) : 0);
  }

  function contentHeight(root, body, full) {
    if (full > frame || !body) return full;
    var low = root.getBoundingClientRect().height;
    var above = 0;
    if (low >= frame) {
      // The body fills the frame (min-height: 100vh, or no doctype): what is in it
      // counts, without the room left above it where it is centred.
      var range = document.createRange();
      range.selectNodeContents(body);
      var inside = range.getBoundingClientRect();
      var top = edge(body, "Top", body.firstElementChild);
      low = top + inside.height + edge(body, "Bottom", body.lastElementChild);
      above = Math.max(0, inside.top - top);
    }
    if (low < frame) low = Math.max(low, lowest(body, 0) - above);
    return Math.min(frame, Math.ceil(low));
  }

  function report() {
    try {
      // Seen here, not at the `resize` event: a ResizeObserver can report before it.
      if (window.innerHeight !== frame) {
        frame = window.innerHeight;
        resizedAt = performance.now();
      }
      var root = document.documentElement;
      var body = document.body;
      var full = Math.max(root ? root.scrollHeight : 0, body ? body.scrollHeight : 0);
      if (!(full > 0)) return;
      var message = { __herdrupPage: 1, type: "height", height: full };
      if (document.readyState === "complete") {
        message.content = contentHeight(root, body, full);
        message.resized = performance.now() - resizedAt < 100;
      }
      var key = full + "/" + message.content + "/" + frame;
      if (key === last) return;
      last = key;
      send(message);
    } catch (_) {}
  }

  window.addEventListener("resize", report);
  window.addEventListener("load", report);
  window.addEventListener("DOMContentLoaded", function () {
    report();
    if (typeof ResizeObserver !== "function") return;
    try {
      var observer = new ResizeObserver(report);
      observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
    } catch (_) {}
  });
  // What changes neither box (a part placed outside them) is seen here.
  setInterval(report, 4000);
}
