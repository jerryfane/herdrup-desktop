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
