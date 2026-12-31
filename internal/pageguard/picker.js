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
