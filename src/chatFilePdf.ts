/** PDF viewer and page-1 thumbnail renderer built on pdfjs-dist.
 *  Untrusted-file guardrails: CSP script-src 'self' (no unsafe-eval), no external network loads,
 *  no embedded JS execution, bounded page count, bounded canvas dimensions, and range-based loading. */

import type { ChatFile, ChatFileViewer, ViewerControl } from "./chatFiles";
import { captureNativeCommentCrop, getActiveCommentSender } from "./chatFiles";
import { CommentOverlay } from "./commentOverlay";
import { getChatFileSource, loadFileBytes, saveChatFile, shareChatFile, type ChatFileByteSource } from "./chatFileReader";

export const MAX_PDF_PAGES = 500;
export const MAX_PDF_CANVAS_SIDE = 4096;
export const MAX_PDF_CANVAS_PIXELS = MAX_PDF_CANVAS_SIDE * MAX_PDF_CANVAS_SIDE;
const MAX_PDF_RANGE_CHUNK_BYTES = 1024 * 1024; // 1 MiB server cap per fs.read_range call
const ZOOM_STEPS = [0.75, 1, 1.25, 1.5, 2, 2.5];

export interface PdfCanvasMetrics {
  cssScale: number;
  cssWidth: number;
  cssHeight: number;
  canvasWidth: number;
  canvasHeight: number;
  effectiveDpr: number;
}

/**
 * Computes bounded PDF canvas dimensions so extreme MediaBox sizes (e.g. 10×1,000,000)
 * cannot trigger multi-million-pixel canvas allocation or GPU OOM.
 */
export function computePdfCanvasMetrics(
  baseWidth: number,
  baseHeight: number,
  availW: number,
  zoom: number,
  dpr: number,
): PdfCanvasMetrics {
  const safeBaseW = Number.isFinite(baseWidth) && baseWidth > 0 ? baseWidth : 1;
  const safeBaseH = Number.isFinite(baseHeight) && baseHeight > 0 ? baseHeight : 1;
  const safeAvailW = Math.max(1, Number.isFinite(availW) ? availW : 600);
  const safeZoom = Math.max(0.1, Number.isFinite(zoom) ? zoom : 1);
  const safeDpr = Math.max(1, Math.min(2, Number.isFinite(dpr) ? dpr : 1));

  const fitScale = Math.min(1.5, safeAvailW / safeBaseW);
  let cssScale = fitScale * safeZoom;
  let pxW = safeBaseW * cssScale * safeDpr;
  let pxH = safeBaseH * cssScale * safeDpr;

  const maxSide = Math.max(pxW, pxH);
  if (maxSide > MAX_PDF_CANVAS_SIDE) {
    cssScale *= MAX_PDF_CANVAS_SIDE / maxSide;
    pxW = safeBaseW * cssScale * safeDpr;
    pxH = safeBaseH * cssScale * safeDpr;
  }
  const area = pxW * pxH;
  if (area > MAX_PDF_CANVAS_PIXELS) {
    cssScale *= Math.sqrt(MAX_PDF_CANVAS_PIXELS / area);
    pxW = safeBaseW * cssScale * safeDpr;
    pxH = safeBaseH * cssScale * safeDpr;
  }

  const canvasWidth = Math.max(1, Math.min(MAX_PDF_CANVAS_SIDE, Math.floor(pxW)));
  const canvasHeight = Math.max(1, Math.min(MAX_PDF_CANVAS_SIDE, Math.floor(pxH)));
  const cssWidth = Math.max(1, Math.floor(safeBaseW * cssScale));
  const cssHeight = Math.max(1, Math.floor(safeBaseH * cssScale));
  return {
    cssScale,
    cssWidth,
    cssHeight,
    canvasWidth,
    canvasHeight,
    effectiveDpr: safeDpr,
  };
}

type PdfJsModule = typeof import("pdfjs-dist");
type PdfDoc = import("pdfjs-dist").PDFDocumentProxy;
type PdfTask = import("pdfjs-dist").PDFDocumentLoadingTask;

let pdfjsPromise: Promise<PdfJsModule> | null = null;
let workerConfigured = false;

async function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = import("pdfjs-dist").then(mod => {
      if (!workerConfigured && mod.GlobalWorkerOptions) {
        workerConfigured = true;
        try {
          mod.GlobalWorkerOptions.workerSrc = new URL(
            "pdfjs-dist/build/pdf.worker.min.mjs",
            import.meta.url,
          ).toString();
        } catch {
          // Environments without import.meta.url resolution fall back to fake worker.
        }
      }
      return mod;
    });
  }
  return pdfjsPromise;
}

export interface PdfRangeTransportLike {
  requestDataRange(begin: number, end: number): void | Promise<void>;
  onDataRange(begin: number, chunk: Uint8Array): void;
  abort?: () => void;
}

/**
 * Wire a pdf.js PDFDataRangeTransport to ChatFileByteSource, looping over <= 1 MiB
 * reads until the requested end is reached and forwarding range failures to onError.
 */
export function attachPdfRangeTransport(
  transport: PdfRangeTransportLike,
  source: ChatFileByteSource,
  file: ChatFile,
  totalSize: number,
  initialVersion: string,
  signal: AbortSignal,
  onError: (err: unknown) => void,
): void {
  let version = initialVersion;
  let failed = false;
  transport.requestDataRange = (begin: number, end: number) => {
    const start = Math.max(0, begin);
    const targetEnd = Math.min(totalSize, Math.max(start, end));
    return (async () => {
      let cursor = start;
      while (cursor < targetEnd) {
        if (signal.aborted || failed) return;
        const want = Math.min(MAX_PDF_RANGE_CHUNK_BYTES, targetEnd - cursor);
        const res = await source.readRange(file, cursor, want, version, signal);
        if (signal.aborted || failed) return;
        if (res.version) version = res.version;
        if (res.bytes.length > 0) {
          transport.onDataRange(cursor, res.bytes);
          cursor += res.bytes.length;
        }
        if (res.eof || cursor >= targetEnd) break;
        if (res.bytes.length === 0) {
          throw new Error("Unexpected empty range read.");
        }
      }
    })().catch(err => {
      if (signal.aborted || failed) return;
      failed = true;
      try { transport.abort?.(); } catch {}
      onError(err);
    });
  };
}

async function openPdfDocument(
  pdfjs: PdfJsModule,
  file: ChatFile,
  signal: AbortSignal,
  onRangeError?: (err: unknown) => void,
): Promise<{ doc: PdfDoc; task: PdfTask; cachedBytes?: Uint8Array }> {
  const source = getChatFileSource();
  // Try stat first so large PDFs can use PDFDataRangeTransport without downloading the whole file.
  let statSize = file.size ?? 0;
  let version = "";
  try {
    const st = await source.stat(file, signal);
    statSize = st.size;
    version = st.version;
  } catch {
    // Fall back to full load below.
  }

  if (statSize > 1024 * 1024 && typeof pdfjs.PDFDataRangeTransport === "function") {
    const rangeTransport = new pdfjs.PDFDataRangeTransport(statSize, null);
    let task: PdfTask | null = null;
    let rejectOpen: ((err: unknown) => void) | null = null;
    const rangeErrorPromise = new Promise<never>((_resolve, reject) => {
      rejectOpen = reject;
    });
    // Prevent unhandled rejection if the error fires after openPdfDocument resolves.
    rangeErrorPromise.catch(() => {});

    attachPdfRangeTransport(rangeTransport, source, file, statSize, version, signal, err => {
      if (task) void task.destroy();
      rejectOpen?.(err);
      onRangeError?.(err);
    });
    task = pdfjs.getDocument({
      range: rangeTransport,
      useSystemFonts: true,
      disableAutoFetch: true,
      disableStream: true,
    });
    const doc = await Promise.race([task.promise, rangeErrorPromise]);
    return { doc, task };
  }

  const loaded = await loadFileBytes(file, signal);
  const copy = new Uint8Array(loaded.bytes.length);
  copy.set(loaded.bytes);
  const task = pdfjs.getDocument({
    data: copy,
    useSystemFonts: true,
  });
  const doc = await task.promise;
  return { doc, task, cachedBytes: loaded.bytes };
}

export function createPdfViewer(
  file: ChatFile,
  renderError: (container: HTMLElement, message: string, onSave: () => void, onShare: () => void) => void,
): ChatFileViewer {
  const root = document.createElement("div");
  root.className = "cf-viewer cf-viewer--pdf";

  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };

  const abort = new AbortController();
  let disposed = false;
  let broken = false;
  let pdfDoc: PdfDoc | null = null;
  let pdfTask: PdfTask | null = null;
  let loadedBytes: Uint8Array | undefined;
  let totalPages = 0;
  let currentPage = 1;
  let zoomIndex = 1; // 1.0x
  let searchOpen = false;
  let searchQuery = "";
  let matchPages: number[] = [];
  let matchCursor = -1;
  const pageTextCache = new Map<number, string>();
  const renderedScale = new Map<number, number>();
  const pageNodes: HTMLElement[] = [];
  let io: IntersectionObserver | null = null;

  const loading = document.createElement("div");
  loading.className = "cf-state";
  const loadingMsg = document.createElement("p");
  loadingMsg.className = "cf-state-msg";
  loadingMsg.textContent = "Opening PDF…";
  loading.append(loadingMsg);
  root.append(loading);

  // Search bar (hidden until Search control is toggled)
  const searchBar = document.createElement("div");
  searchBar.className = "cf-pdf-search";
  searchBar.hidden = true;
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "cf-pdf-search-input";
  searchInput.placeholder = "Find in document…";
  searchInput.setAttribute("aria-label", "Find in PDF");
  const searchCount = document.createElement("span");
  searchCount.className = "cf-pdf-search-count";
  const searchPrevBtn = document.createElement("button");
  searchPrevBtn.type = "button";
  searchPrevBtn.className = "cf-btn";
  searchPrevBtn.textContent = "Prev";
  const searchNextBtn = document.createElement("button");
  searchNextBtn.type = "button";
  searchNextBtn.className = "cf-btn";
  searchNextBtn.textContent = "Next";
  searchBar.append(searchInput, searchCount, searchPrevBtn, searchNextBtn);

  const scroller = document.createElement("div");
  scroller.className = "cf-pdf-scroller";

  const commentOverlay = new CommentOverlay({
    kind: "pdf",
    container: root,
    getPdfPage: () => currentPage,
    getPdfSelectedText: () =>
      typeof window !== "undefined" ? window.getSelection?.()?.toString().trim() ?? "" : "",
    getMediaElement: () => {
      const host = pageNodes[currentPage - 1];
      return host?.querySelector<HTMLCanvasElement>("canvas") ?? null;
    },
    captureCrop: captureNativeCommentCrop,
    onSend: async (msg, attachments) => {
      await getActiveCommentSender()?.(msg, attachments);
    },
    onStateChange: notify,
  });

  const onSave = () => { void saveChatFile(file, loadedBytes).catch(() => {}); };
  const onShare = () => { void shareChatFile(file, loadedBytes).catch(() => {}); };

  const scrollToPage = (pageNum: number) => {
    const clamped = Math.max(1, Math.min(totalPages, pageNum));
    currentPage = clamped;
    const node = pageNodes[clamped - 1];
    if (node) {
      node.scrollIntoView({ behavior: "smooth", block: "start" });
      void renderPage(clamped);
    }
    notify();
  };

  const renderPage = async (pageNum: number) => {
    if (disposed || !pdfDoc) return;
    const zoom = ZOOM_STEPS[zoomIndex]!;
    if (renderedScale.get(pageNum) === zoom) return;
    renderedScale.set(pageNum, zoom);

    const host = pageNodes[pageNum - 1];
    if (!host) return;
    try {
      const page = await pdfDoc.getPage(pageNum);
      if (disposed) return;
      const baseViewport = page.getViewport({ scale: 1 });
      const availW = Math.max(260, (scroller.clientWidth || 600) - 40);
      const dpr = Math.min(2, typeof window !== "undefined" ? (window.devicePixelRatio || 1) : 1);
      const metrics = computePdfCanvasMetrics(baseViewport.width, baseViewport.height, availW, zoom, dpr);
      const viewport = page.getViewport({ scale: metrics.cssScale });

      const canvas = document.createElement("canvas");
      canvas.className = "cf-pdf-canvas";
      canvas.width = metrics.canvasWidth;
      canvas.height = metrics.canvasHeight;
      canvas.style.width = `${metrics.cssWidth}px`;
      canvas.style.height = `${metrics.cssHeight}px`;

      host.style.width = `${metrics.cssWidth}px`;
      host.style.height = `${metrics.cssHeight}px`;

      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(metrics.effectiveDpr, 0, 0, metrics.effectiveDpr, 0, 0);
      await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      if (disposed) return;

      const existingBadge = host.querySelector(".cf-pdf-match-badge");
      host.replaceChildren(canvas);
      if (existingBadge) host.append(existingBadge);
    } catch {
      renderedScale.delete(pageNum);
    }
  };

  const rerenderVisible = () => {
    renderedScale.clear();
    void renderPage(currentPage);
    if (currentPage > 1) void renderPage(currentPage - 1);
    if (currentPage < totalPages) void renderPage(currentPage + 1);
  };

  const runSearch = async (query: string) => {
    searchQuery = query.trim().toLowerCase();
    matchPages = [];
    matchCursor = -1;
    for (const node of pageNodes) {
      node.querySelector(".cf-pdf-match-badge")?.remove();
    }
    if (!searchQuery || !pdfDoc) {
      searchCount.textContent = "";
      return;
    }
    for (let p = 1; p <= totalPages; p++) {
      if (disposed) return;
      let text = pageTextCache.get(p);
      if (text === undefined) {
        try {
          const page = await pdfDoc.getPage(p);
          const content = await page.getTextContent();
          text = content.items.map(it => ("str" in it ? it.str : "")).join(" ").toLowerCase();
          pageTextCache.set(p, text);
        } catch {
          text = "";
        }
      }
      if (text.includes(searchQuery)) {
        matchPages.push(p);
        const badge = document.createElement("span");
        badge.className = "cf-pdf-match-badge";
        badge.textContent = "Match";
        pageNodes[p - 1]?.append(badge);
      }
    }
    if (matchPages.length > 0) {
      matchCursor = 0;
      searchCount.textContent = `1 of ${matchPages.length}`;
      scrollToPage(matchPages[0]!);
    } else {
      searchCount.textContent = "No matches";
    }
  };

  const jumpMatch = (delta: 1 | -1) => {
    if (matchPages.length === 0) return;
    matchCursor = (matchCursor + delta + matchPages.length) % matchPages.length;
    searchCount.textContent = `${matchCursor + 1} of ${matchPages.length}`;
    scrollToPage(matchPages[matchCursor]!);
  };

  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  searchInput.addEventListener("input", () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { void runSearch(searchInput.value); }, 180);
  });
  searchInput.addEventListener("keydown", e => {
    if (e.key === "Enter") {
      e.preventDefault();
      jumpMatch(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      searchOpen = false;
      searchBar.hidden = true;
      notify();
    }
  });
  searchPrevBtn.addEventListener("click", () => jumpMatch(-1));
  searchNextBtn.addEventListener("click", () => jumpMatch(1));

  const controls = (): ViewerControl[] => {
    if (broken) return [];
    const list: ViewerControl[] = [];
    if (totalPages > 0) {
      list.push(
        { id: "prev", label: "Previous page", icon: "chevron.left", disabled: currentPage <= 1, run: () => scrollToPage(currentPage - 1) },
        { id: "page", label: `Page ${currentPage} of ${totalPages}`, icon: "", value: `${currentPage} of ${totalPages}`, disabled: true, run: () => {} },
        { id: "next", label: "Next page", icon: "chevron.right", disabled: currentPage >= totalPages, run: () => scrollToPage(currentPage + 1) },
        {
          id: "zoom-out", label: "Zoom out", icon: "minus", disabled: zoomIndex <= 0,
          run: () => { if (zoomIndex > 0) { zoomIndex--; rerenderVisible(); notify(); } },
        },
        {
          id: "zoom-in", label: "Zoom in", icon: "plus", disabled: zoomIndex >= ZOOM_STEPS.length - 1,
          run: () => { if (zoomIndex < ZOOM_STEPS.length - 1) { zoomIndex++; rerenderVisible(); notify(); } },
        },
        {
          id: "search", label: "Search", icon: "magnifyingglass",
          run: () => {
            searchOpen = !searchOpen;
            searchBar.hidden = !searchOpen;
            if (searchOpen) searchInput.focus();
            notify();
          },
        },
      );
    }
    list.push(
      {
        id: "comment",
        label: "Comment",
        icon: "comment",
        value: commentOverlay.isActive() ? "on" : "off",
        run: () => { commentOverlay.toggle(); },
      },
      { id: "save", label: "Save", icon: "arrow.down.circle", run: onSave },
    );
    return list;
  };

  const showBroken = () => {
    if (disposed || broken) return;
    broken = true;
    abort.abort();
    if (pdfTask) {
      void pdfTask.destroy();
      pdfTask = null;
    }
    pdfDoc = null;
    renderError(root, "This PDF could not be opened. You can still save it.", onSave, onShare);
    notify();
  };

  void (async () => {
    try {
      const pdfjs = await loadPdfJs();
      if (disposed) return;
      const opened = await openPdfDocument(pdfjs, file, abort.signal, showBroken);
      if (disposed) {
        void opened.task.destroy();
        return;
      }
      pdfDoc = opened.doc;
      pdfTask = opened.task;
      loadedBytes = opened.cachedBytes;
      totalPages = Math.min(pdfDoc.numPages, MAX_PDF_PAGES);
      if (totalPages === 0) {
        renderError(root, "This PDF has no pages.", onSave, onShare);
        notify();
        return;
      }

      root.replaceChildren(searchBar, scroller);
      commentOverlay.reattach?.();

      const ratios = new Map<number, number>();
      if (typeof IntersectionObserver === "function") {
        io = new IntersectionObserver(entries => {
          for (const entry of entries) {
            const p = Number((entry.target as HTMLElement).dataset.page);
            if (p < 1) continue;
            ratios.set(p, entry.isIntersecting ? entry.intersectionRatio : 0);
            if (entry.isIntersecting) void renderPage(p);
          }
          let bestPage = currentPage;
          let bestRatio = 0;
          for (const [p, r] of ratios) {
            if (r > bestRatio || (r === bestRatio && r > 0 && p < bestPage)) {
              bestRatio = r;
              bestPage = p;
            }
          }
          if (bestRatio > 0 && bestPage !== currentPage) {
            currentPage = bestPage;
            notify();
          }
        }, { root: scroller, rootMargin: "240px 0px", threshold: [0.01, 0.25, 0.5, 0.75] });
      }

      for (let p = 1; p <= totalPages; p++) {
        const pageHost = document.createElement("div");
        pageHost.className = "cf-pdf-page";
        pageHost.dataset.page = String(p);
        pageHost.style.width = "540px";
        pageHost.style.height = "700px";
        pageNodes.push(pageHost);
        scroller.append(pageHost);
        io?.observe(pageHost);
      }

      await renderPage(1);
      if (totalPages > 1) void renderPage(2);
      notify();
    } catch {
      showBroken();
    }
  })();

  return {
    element: root,
    controls,
    onControlsChanged(cb) { listeners.add(cb); },
    dispose() {
      disposed = true;
      abort.abort();
      commentOverlay.dispose();
      if (searchTimer) clearTimeout(searchTimer);
      io?.disconnect();
      io = null;
      if (pdfTask) {
        void pdfTask.destroy();
        pdfTask = null;
      }
      pdfDoc = null;
      listeners.clear();
      root.replaceChildren();
    },
  };
}

/** Render page 1 of a PDF onto a miniature canvas for thumbnails. Returns true on success. */
export async function renderPdfThumbnail(file: ChatFile, targetCanvas: HTMLCanvasElement): Promise<boolean> {
  try {
    const pdfjs = await loadPdfJs();
    const ctrl = new AbortController();
    const { doc, task } = await openPdfDocument(pdfjs, file, ctrl.signal);
    try {
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(480 / base.width, 640 / base.height);
      const viewport = page.getViewport({ scale });
      targetCanvas.width = Math.max(1, Math.floor(viewport.width));
      targetCanvas.height = Math.max(1, Math.floor(viewport.height));
      const ctx = targetCanvas.getContext("2d");
      if (!ctx) return false;
      await page.render({ canvasContext: ctx, viewport, canvas: targetCanvas }).promise;
      return true;
    } finally {
      void task.destroy();
    }
  } catch {
    return false;
  }
}
