(function () {
  "use strict";

  var DEFAULT_ALLOWED_ORIGINS = [
    "https://herdrup.app",
    "https://guest.herdrup.app",
  ];

  // Section 9.1: strip WebRTC constructors and sendBeacon on the main window and
  // guard HTMLIFrameElement.prototype.contentWindow, contentDocument, and window.frames.
  // Note: on web browsers without an engine-level WebRTC switch, an untrusted page can
  // still reach an about:blank child Realm via window[0] indexed access; therefore pages
  // only ever receive web-type files from their own directory (never dotfiles or secrets).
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

  function hardenEnvironment() {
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

  hardenEnvironment();

  function allowedParentOrigins() {
    var list = DEFAULT_ALLOWED_ORIGINS.slice();
    // Loopback test-only override: only honored when served from 127.0.0.1/localhost
    // and explicitly set by the local test harness via meta tag.
    var host = "";
    try {
      host = window.location.hostname;
    } catch (_) {}
    if (host === "127.0.0.1" || host === "localhost") {
      var meta = document.querySelector('meta[name="herdrup-test-parent-origin"]');
      var extra = meta && meta.getAttribute("content");
      if (extra && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(extra)) {
        list.push(extra);
      }
    }
    return list;
  }

  function safeRelKey(raw) {
    if (typeof raw !== "string" || !raw || raw.length > 512) return null;
    var s = raw.replace(/^\.\//, "").split("?")[0].split("#")[0];
    if (!s || s.startsWith("/") || s.includes("\\") || s.includes("://")) return null;
    var parts = s.split("/");
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p || p === "." || p === ".." || (p.length > 1 && p[0] === ".")) return null;
    }
    return parts.join("/");
  }

  function decodeBase64ToBytes(b64) {
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function rewriteCssUrls(cssText, blobMap) {
    return cssText.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, function (match, quote, ref) {
      var key = safeRelKey(ref.trim());
      if (!key || !blobMap[key]) return match;
      return "url(" + quote + blobMap[key] + quote + ")";
    });
  }

  function rewriteHtmlAssets(html, blobMap) {
    return html.replace(
      /\b(src|href|poster)\s*=\s*("([^"]*)"|'([^']*)')/gi,
      function (match, attr, quoted, dbl, sgl) {
        var val = dbl !== undefined ? dbl : sgl;
        var key = safeRelKey(val.trim());
        if (!key || !blobMap[key]) return match;
        var q = dbl !== undefined ? '"' : "'";
        return attr + "=" + q + blobMap[key] + q;
      }
    );
  }

  function buildTelemetryScript(portSenderKey) {
    var keyLit = JSON.stringify(portSenderKey);
    return (
      "<script>(function(){" +
      'var rm=["RTCPeerConnection","webkitRTCPeerConnection","mozRTCPeerConnection","RTCDataChannel","RTCSessionDescription","RTCIceCandidate"];' +
      "function strip(w){if(!w)return;for(var i=0;i<rm.length;i++){try{Object.defineProperty(w,rm[i],{value:undefined,writable:false,configurable:false});}catch(_){}}try{if(w.navigator){Object.defineProperty(w.navigator,'sendBeacon',{value:undefined,writable:false,configurable:false});}}catch(_){}}" +
      "strip(window);" +
      "try{var cw=Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,'contentWindow');if(cw&&cw.get){Object.defineProperty(HTMLIFrameElement.prototype,'contentWindow',{get:function(){var w=cw.get.call(this);strip(w);return w;},configurable:false});}}catch(_){}" +
      "try{var cd=Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,'contentDocument');if(cd&&cd.get){Object.defineProperty(HTMLIFrameElement.prototype,'contentDocument',{get:function(){var d=cd.get.call(this);if(d&&d.defaultView)strip(d.defaultView);return d;},configurable:false});}}catch(_){}" +
      "try{Object.defineProperty(window,'frames',{get:function(){return undefined;},configurable:false});}catch(_){}" +
      "var send=window[" + keyLit + "];try{delete window[" + keyLit + "];}catch(_){}" +
      "if(typeof send!=='function')send=function(){};" +
      "var lastH=0;" +
      "function reportH(){try{var d=document.documentElement;var b=document.body;var h=Math.max(d?d.scrollHeight:0,b?b.scrollHeight:0);if(h>0&&h!==lastH){lastH=h;send({__herdrupPage:1,type:'height',height:h});}}catch(_){}}" +
      "window.addEventListener('error',function(ev){send({__herdrupPage:1,type:'crashed',reason:String(ev&&ev.message||'script error').slice(0,160)});});" +
      "window.addEventListener('DOMContentLoaded',function(){send({__herdrupPage:1,type:'alive'});reportH();if(typeof ResizeObserver==='function'&&document.documentElement){try{new ResizeObserver(reportH).observe(document.documentElement);}catch(_){}}});" +
      "setInterval(function(){send({__herdrupPage:1,type:'alive'});},4000);" +
      "})();</" + "script>"
    );
  }

  function injectBeforeScripts(html, scriptTag) {
    var start = html.charCodeAt(0) === 0xfeff ? 1 : 0;
    var pos = start;
    while (pos < html.length && /[ \t\r\n\f]/.test(html.charAt(pos))) pos++;
    if (html.slice(pos, pos + 9).toLowerCase() === "<!doctype") {
      var gt = html.indexOf(">", pos);
      if (gt >= 0) {
        var ins = gt + 1;
        return html.slice(0, ins) + scriptTag + html.slice(ins);
      }
    }
    return html.slice(0, start) + scriptTag + html.slice(start);
  }

  var loaded = false;

  window.addEventListener("message", function (event) {
    if (loaded) return;
    if (event.source !== window.parent) return;
    var allowed = allowedParentOrigins();
    if (allowed.indexOf(event.origin) === -1) return;

    // Section 9.7: accept one dedicated MessagePort per frame, only from allowed app origins.
    if (!event.ports || event.ports.length !== 1) return;
    var port = event.ports[0];
    if (!port || typeof port.postMessage !== "function") return;

    var data = event.data;
    if (!data || typeof data !== "object" || data.__herdrupSandboxInit !== 1) return;
    if (typeof data.html !== "string") return;

    loaded = true;
    var rawAssets = data.assets && typeof data.assets === "object" ? data.assets : {};
    var blobMap = Object.create(null);

    // First pass: non-CSS assets.
    var cssKeys = [];
    var keys = Object.keys(rawAssets);
    for (var i = 0; i < keys.length; i++) {
      var k = safeRelKey(keys[i]);
      if (!k) continue;
      var entry = rawAssets[keys[i]];
      if (!entry || typeof entry.mime !== "string" || typeof entry.base64 !== "string") continue;
      if (entry.mime.toLowerCase().indexOf("text/css") === 0) {
        cssKeys.push({ key: k, origKey: keys[i], mime: entry.mime, base64: entry.base64 });
        continue;
      }
      try {
        var bytes = decodeBase64ToBytes(entry.base64);
        blobMap[k] = URL.createObjectURL(new Blob([bytes], { type: entry.mime }));
      } catch (_) {}
    }

    // Second pass: CSS assets (rewrite url(...) to sibling blob URLs).
    for (var j = 0; j < cssKeys.length; j++) {
      var c = cssKeys[j];
      try {
        var cssBytes = decodeBase64ToBytes(c.base64);
        var cssText = new TextDecoder("utf-8").decode(cssBytes);
        var rewrittenCss = rewriteCssUrls(cssText, blobMap);
        blobMap[c.key] = URL.createObjectURL(new Blob([rewrittenCss], { type: c.mime }));
      } catch (_) {}
    }

    // Hand the private MessagePort sender to the injected bootstrap script under an
    // unguessable one-shot key, which deletes it immediately before page scripts run.
    var senderKey = "__hp_" + Math.random().toString(36).slice(2) + "_" + Date.now().toString(36);
    window[senderKey] = function (msg) {
      try {
        port.postMessage(msg);
      } catch (_) {}
    };

    var rewrittenHtml = rewriteHtmlAssets(data.html, blobMap);
    var finalHtml = injectBeforeScripts(rewrittenHtml, buildTelemetryScript(senderKey));

    document.open();
    document.write(finalHtml);
    document.close();
  });
})();
