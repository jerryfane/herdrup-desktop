/** PDF viewer and page-1 thumbnail renderer built on pdfjs-dist.
 *  Untrusted-file guardrails: CSP script-src 'self' (no unsafe-eval), no external network loads,
 *  no embedded JS execution, bounded page count, bounded canvas dimensions, and range-based loading. */

import type { ChatFile, ChatFileViewer, ViewerControl } from "./chatFiles";
import { captureNativeCommentCrop, getActiveCommentSender } from "./chatFiles";
import { CommentOverlay } from "./commentOverlay";
import {
  FILE_SIZE_LIMITS,
  formatFileSize,
  getChatFileSource,
  isRangeUnsupportedError,
  loadFileBytes,
  saveChatFile,
  shareChatFile,
  type ChatFileByteSource,
} from "./chatFileReader";

export const MAX_PDF_PAGES = 500;
export const MAX_PDF_CANVAS_SIDE = 4096;
export const MAX_PDF_CANVAS_PIXELS = MAX_PDF_CANVAS_SIDE * MAX_PDF_CANVAS_SIDE;
const MAX_PDF_RANGE_CHUNK_BYTES = 1024 * 1024; // 1 MiB server cap per fs.read_range call
const PDF_RANGE_CHUNK_SIZE = 256 * 1024; // 256 KiB pdf.js chunk granularity for fast header/xref reads
const PDF_RANGE_CONCURRENCY = 4;
const MAX_PDF_SINGLE_RANGE_BYTES = 50 * 1024 * 1024; // Matches FILE_SIZE_LIMITS.pdf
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

/** Resolve local pdf.js asset base URLs (no network) across desktop (mygo://), Android, web (/web/), and Vite dev. */
export function pdfjsAssetUrls(): {
  wasmUrl: string;
  cMapUrl: string;
  cMapPacked: boolean;
  standardFontDataUrl: string;
  useWasm: boolean;
  isEvalSupported: boolean;
} {
  const basePath = (typeof import.meta !== "undefined" && import.meta.env?.BASE_URL) || "/";
  let base: URL;
  try {
    const originHref = typeof location !== "undefined" && location.href ? location.href : import.meta.url;
    base = new URL(basePath, originHref);
  } catch {
    base = new URL("http://localhost/");
  }
  return {
    wasmUrl: new URL("pdfjs/wasm/", base).toString(),
    cMapUrl: new URL("pdfjs/cmaps/", base).toString(),
    cMapPacked: true,
    standardFontDataUrl: new URL("pdfjs/standard_fonts/", base).toString(),
    // Pure-JS fallbacks (jbig2_nowasm_fallback.js, openjpeg_nowasm_fallback.js) run under
    // script-src 'self' without adding 'wasm-unsafe-eval' to desktop, Android, or web CSP.
    useWasm: false,
    isEvalSupported: false,
  };
}

/**
 * Wire a pdf.js PDFDataRangeTransport to ChatFileByteSource.
 * pdf.js accepts exactly one onDataRange(begin, chunk) call per requestDataRange(begin, end):
 * when a coalesced request exceeds the 1 MiB server cap, read <= 1 MiB pieces in a loop,
 * join them into one bounded buffer, and deliver once.
 */
export function attachPdfRangeTransport(
  transport: PdfRangeTransportLike,
  source: ChatFileByteSource,
  file: ChatFile,
  totalSize: number,
  initialVersion: string,
  signal: AbortSignal,
  onError: (err: unknown) => void,
  onProgress?: (loadedBytes: number, totalSize: number) => void,
): void {
  let version = initialVersion;
  let failed = false;
  let cumulativeRead = 0;
  const onAbort = () => {
    try { transport.abort?.(); } catch {}
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  transport.requestDataRange = (begin: number, end: number) => {
    if (signal.aborted || failed) return;
    const start = Math.max(0, begin);
    const targetEnd = Math.min(totalSize, Math.max(start, end));
    const expectedLen = targetEnd - start;
    if (expectedLen === 0) {
      transport.onDataRange(start, new Uint8Array(0));
      return;
    }
    return (async () => {
      if (expectedLen > MAX_PDF_SINGLE_RANGE_BYTES) {
        throw new Error(`Requested PDF range (${expectedLen} bytes) exceeds the viewer limit.`);
      }
      const numSub = Math.ceil(expectedLen / MAX_PDF_RANGE_CHUNK_BYTES);
      const pieces = new Array<Uint8Array>(numSub);
      let totalRead = 0;

      if (numSub === 1) {
        const res = await source.readRange(file, start, expectedLen, version, signal);
        if (signal.aborted || failed) return;
        if (res.version) version = res.version;
        if (res.bytes.length < expectedLen) {
          throw new Error(`Short PDF range read at offset ${start}: got ${res.bytes.length} of ${expectedLen} bytes.`);
        }
        pieces[0] = res.bytes.length === expectedLen ? res.bytes : res.bytes.subarray(0, expectedLen);
        totalRead = expectedLen;
        cumulativeRead += expectedLen;
        onProgress?.(cumulativeRead, totalSize);
      } else {
        let nextIdx = 0;
        const worker = async () => {
          while (true) {
            if (signal.aborted || failed) return;
            const idx = nextIdx++;
            if (idx >= numSub) return;
            const subStart = start + idx * MAX_PDF_RANGE_CHUNK_BYTES;
            const want = Math.min(MAX_PDF_RANGE_CHUNK_BYTES, targetEnd - subStart);
            const res = await source.readRange(file, subStart, want, version, signal);
            if (signal.aborted || failed) return;
            if (res.version) version = res.version;
            if (res.bytes.length < want) {
              throw new Error(`Short PDF range read at offset ${subStart}: got ${res.bytes.length} of ${want} bytes.`);
            }
            pieces[idx] = res.bytes.length === want ? res.bytes : res.bytes.subarray(0, want);
            totalRead += want;
            cumulativeRead += want;
            onProgress?.(cumulativeRead, totalSize);
          }
        };
        await Promise.all(Array.from({ length: Math.min(PDF_RANGE_CONCURRENCY, numSub) }, () => worker()));
        if (signal.aborted || failed) return;
      }

      if (totalRead === 0) {
        throw new Error("Unexpected empty range read.");
      }
      let joined: Uint8Array;
      if (pieces.length === 1 && pieces[0]) {
        joined = pieces[0];
      } else {
        joined = new Uint8Array(totalRead);
        let pos = 0;
        for (const p of pieces) {
          if (!p) continue;
          joined.set(p, pos);
          pos += p.length;
        }
      }
      transport.onDataRange(start, joined);
    })().catch(err => {
      if (signal.aborted || failed) return;
      failed = true;
      try { transport.abort?.(); } catch {}
      onError(err);
    });
  };
}

async function awaitPdfTask(
  task: PdfTask,
  signal: AbortSignal,
  raceError?: Promise<never>,
): Promise<PdfDoc> {
  let destroyed = false;
  const destroyTask = () => {
    if (destroyed) return;
    destroyed = true;
    void task.destroy();
  };
  if (signal.aborted) {
    destroyTask();
    throw new DOMException("Aborted", "AbortError");
  }
  signal.addEventListener("abort", destroyTask, { once: true });
  try {
    const doc = raceError ? await Promise.race([task.promise, raceError]) : await task.promise;
    if (signal.aborted) {
      destroyTask();
      throw new DOMException("Aborted", "AbortError");
    }
    return doc;
  } catch (err) {
    destroyTask();
    throw err;
  } finally {
    signal.removeEventListener("abort", destroyTask);
  }
}

export async function openPdfDocument(
  pdfjs: PdfJsModule,
  file: ChatFile,
  signal: AbortSignal,
  onRangeError?: (err: unknown) => void,
  onProgress?: (loadedBytes: number, totalSize: number) => void,
): Promise<{ doc: PdfDoc; task: PdfTask; cachedBytes?: Uint8Array }> {
  const source = getChatFileSource();
  const assetOpts = pdfjsAssetUrls();
  const maxBytes = FILE_SIZE_LIMITS.pdf;
  // Try stat first so large PDFs can use PDFDataRangeTransport without downloading the whole file.
  let statSize = file.size ?? 0;
  let version = "";
  let canRange = true;
  try {
    const st = await source.stat(file, signal);
    statSize = st.size;
    version = st.version;
  } catch (err) {
    if (signal.aborted) throw err;
    if (isRangeUnsupportedError(err)) {
      canRange = false;
    } else {
      throw err;
    }
  }

  if (statSize > maxBytes) {
    throw new Error(`This file (${formatFileSize(statSize)}) is larger than the ${formatFileSize(maxBytes)} viewer limit.`);
  }

  if (canRange && statSize > 1024 * 1024 && typeof pdfjs.PDFDataRangeTransport === "function") {
    // Prefetch first chunk so pdf.js skips the initial header round-trip.
    let initialData: Uint8Array | null = null;
    const wantFirst = Math.min(PDF_RANGE_CHUNK_SIZE, statSize);
    try {
      const first = await source.readRange(file, 0, wantFirst, version, signal);
      if (first.size > maxBytes) {
        throw new Error(`This file (${formatFileSize(first.size)}) is larger than the ${formatFileSize(maxBytes)} viewer limit.`);
      }
      if (first.bytes.length < wantFirst) {
        throw new Error(`Short PDF range read at offset 0: got ${first.bytes.length} of ${wantFirst} bytes.`);
      }
      if (first.version) version = first.version;
      initialData = first.bytes.length === wantFirst ? first.bytes : first.bytes.subarray(0, wantFirst);
      onProgress?.(initialData.length, statSize);
    } catch (err) {
      if (signal.aborted) throw err;
      if (isRangeUnsupportedError(err)) {
        canRange = false;
      } else {
        throw err;
      }
    }

    if (canRange) {
      const rangeTransport = new pdfjs.PDFDataRangeTransport(statSize, initialData);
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
      }, onProgress);
      task = pdfjs.getDocument({
        range: rangeTransport,
        rangeChunkSize: PDF_RANGE_CHUNK_SIZE,
        useSystemFonts: true,
        disableAutoFetch: true,
        disableStream: true,
        ...assetOpts,
      });
      const doc = await awaitPdfTask(task, signal, rangeErrorPromise);
      return { doc, task };
    }
  }

  const loaded = await loadFileBytes(file, signal, onProgress);
  const copy = new Uint8Array(loaded.bytes.length);
  copy.set(loaded.bytes);
  const task = pdfjs.getDocument({
    data: copy,
    useSystemFonts: true,
    ...assetOpts,
  });
  const doc = await awaitPdfTask(task, signal);
  return { doc, task, cachedBytes: loaded.bytes };
}

export interface PdfErrorActions {
  onRetry: () => void;
  onSave: () => void;
  onShare: () => void;
}

export type PdfErrorRenderer = (
  container: HTMLElement,
  fallbackMessage: string,
  err: unknown,
  actions: PdfErrorActions,
) => void;

function describePdfError(err: unknown): unknown {
  if (err && typeof err === "object" && (err as { name?: string }).name === "PasswordException") {
    return new Error("This PDF is password-protected and cannot be opened here.");
  }
  return err;
}

export type PdfFileActionsFactory = (
  container: HTMLElement,
  file: ChatFile,
  getData: () => Uint8Array | Blob | undefined,
) => { onSave: () => void; onShare: () => void };

export function createPdfViewer(
  file: ChatFile,
  renderError: PdfErrorRenderer,
  createFileActions: PdfFileActionsFactory,
  pdfjsLoader: () => Promise<PdfJsModule> = loadPdfJs,
): ChatFileViewer {
  const root = document.createElement("div");
  root.className = "cf-viewer cf-viewer--pdf";

  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };

  let abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadSeq = 0;
  let pdfDoc: PdfDoc | null = null;
  let pdfTask: PdfTask | null = null;
  let loadedBytes: Uint8Array | undefined;
  let totalPages = 0;
  let currentPage = 1;
  let zoomIndex = 1; // 1.0x
  let searchOpen = false;
  let searchSeq = 0;
  let matchPages: number[] = [];
  let matchCursor = -1;
  const pageTextCache = new Map<number, string>();
  const renderedScale = new Map<number, number>();
  const pageNodes: HTMLElement[] = [];
  let io: IntersectionObserver | null = null;

  let loadingMsgEl: HTMLParagraphElement | null = null;
  const showLoading = (msg = "Opening PDF…") => {
    const loading = document.createElement("div");
    loading.className = "cf-state";
    const loadingMsg = document.createElement("p");
    loadingMsg.className = "cf-state-msg";
    loadingMsg.textContent = msg;
    loadingMsgEl = loadingMsg;
    loading.append(loadingMsg);
    root.replaceChildren(loading);
  };
  showLoading();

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

  const { onSave, onShare } = createFileActions(root, file, () => loadedBytes);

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
    const mySearchSeq = ++searchSeq;
    const docSeq = loadSeq;
    const doc = pdfDoc;
    const q = query.trim().toLowerCase();
    matchPages = [];
    matchCursor = -1;
    for (const node of pageNodes) {
      node.querySelector(".cf-pdf-match-badge")?.remove();
    }
    if (!q || !doc) {
      searchCount.textContent = "";
      return;
    }
    for (let p = 1; p <= totalPages; p++) {
      if (disposed || mySearchSeq !== searchSeq || docSeq !== loadSeq) return;
      let text = pageTextCache.get(p);
      if (text === undefined) {
        try {
          const page = await doc.getPage(p);
          if (disposed || mySearchSeq !== searchSeq || docSeq !== loadSeq) return;
          const content = await page.getTextContent();
          if (disposed || mySearchSeq !== searchSeq || docSeq !== loadSeq) return;
          text = content.items.map(it => ("str" in it ? it.str : "")).join(" ").toLowerCase();
          pageTextCache.set(p, text);
        } catch {
          if (disposed || mySearchSeq !== searchSeq || docSeq !== loadSeq) return;
          text = "";
        }
      }
      if (text.includes(q)) {
        matchPages.push(p);
        const badge = document.createElement("span");
        badge.className = "cf-pdf-match-badge";
        badge.textContent = "Match";
        pageNodes[p - 1]?.append(badge);
      }
    }
    if (disposed || mySearchSeq !== searchSeq || docSeq !== loadSeq) return;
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
    searchSeq++;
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

  const showBroken = (err?: unknown) => {
    if (disposed || broken) return;
    broken = true;
    searchSeq++;
    abort.abort();
    if (pdfTask) {
      void pdfTask.destroy();
      pdfTask = null;
    }
    pdfDoc = null;
    renderError(
      root,
      "This PDF could not be opened. You can still save it.",
      describePdfError(err),
      { onRetry: () => { void loadPdf(); }, onSave, onShare },
    );
    notify();
  };

  const loadPdf = async () => {
    if (disposed) return;
    const seq = ++loadSeq;
    searchSeq++;
    abort.abort();
    abort = new AbortController();
    io?.disconnect();
    io = null;
    if (pdfTask) {
      void pdfTask.destroy();
      pdfTask = null;
    }
    pdfDoc = null;
    broken = false;
    totalPages = 0;
    currentPage = 1;
    pageTextCache.clear();
    renderedScale.clear();
    pageNodes.length = 0;
    scroller.replaceChildren();
    showLoading();
    notify();

    try {
      const pdfjs = await pdfjsLoader();
      if (disposed || seq !== loadSeq) return;
      const opened = await openPdfDocument(
        pdfjs,
        file,
        abort.signal,
        err => {
          if (seq === loadSeq) showBroken(err);
        },
        (loadedCount, total) => {
          if (disposed || seq !== loadSeq || !loadingMsgEl) return;
          const kb = loadedCount >= 1024 * 1024
            ? `${(loadedCount / (1024 * 1024)).toFixed(1)} MB`
            : `${Math.max(1, Math.round(loadedCount / 1024))} KB`;
          const totalMb = total >= 1024 * 1024 ? ` of ${(total / (1024 * 1024)).toFixed(1)} MB` : "";
          loadingMsgEl.textContent = `Opening PDF… (${kb}${totalMb} read)`;
        },
      );
      if (disposed || seq !== loadSeq) {
        void opened.task.destroy();
        return;
      }
      pdfDoc = opened.doc;
      pdfTask = opened.task;
      loadedBytes = opened.cachedBytes;
      totalPages = Math.min(pdfDoc.numPages, MAX_PDF_PAGES);
      if (totalPages === 0) {
        showBroken(new Error("This PDF has no pages."));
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
      }
      // Render page 1 first before observing subsequent pages so page 1 never competes with page 2.
      await renderPage(1);
      if (disposed || seq !== loadSeq) return;
      for (const pageHost of pageNodes) io?.observe(pageHost);
      if (totalPages > 1) void renderPage(2);
      notify();
    } catch (err) {
      if (seq === loadSeq) showBroken(err);
    }
  };

  void loadPdf();

  return {
    element: root,
    controls,
    onControlsChanged(cb) { listeners.add(cb); },
    dispose() {
      disposed = true;
      searchSeq++;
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
