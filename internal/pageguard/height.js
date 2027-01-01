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
