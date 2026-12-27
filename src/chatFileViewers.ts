/** Viewers and miniature thumbnails for every ChatFileKind.
 *  All file content is treated as untrusted: no scripts, no external network loads,
 *  strict bounds, and a plain error message with Save/Share on any failure. */

import { isMyGo } from "mygo-runtime";
import { webGuest } from "./platform";
import type { ChatFile, ChatFileKind, ChatFileViewer, ViewerControl } from "./chatFiles";
import { captureNativeCommentCrop, getActiveCommentSender } from "./chatFiles";
import { CommentOverlay } from "./commentOverlay";
import {
  formatFileSize,
  getActiveChatFileToken,
  getCachedFileBytes,
  getChatFileSource,
  loadFileBytes,
  RANGE_CHUNK_BYTES,
  saveChatFile,
  shareChatFile,
} from "./chatFileReader";
import { openInteractivePageViewer } from "./interactivePageViewer";
import type { PageAssetFetcher } from "./web/pageSandbox";
import { attachImageZoom } from "./imageZoom";
import { accessibilityLabel, sanitizeSVG, svgVariables } from "./svgDiagram";
import { createPdfViewer, renderPdfThumbnail } from "./chatFilePdf";
import { parseCsv, type ParsedSheet } from "./chatFileCsv";
import { parseDocx, parsePptx, parseXlsx, type DocRun } from "./chatFileOffice";
import { openZip } from "./chatFileZip";
import { ChatFilePreview } from "./chatFilePreview";
import { highlighted } from "./codeBlock";
import { codeLanguage } from "./codeHighlighter";
import "./chatFileViewers.css";

const VIRTUAL_ROW_THRESHOLD = 120;
const VIRTUAL_ROW_HEIGHT = 31;
const VIRTUAL_OVERSCAN = 15;
const NUMERIC_CELL_RE = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$|^[€$£¥][+-]?\d[\d,]*(?:\.\d+)?$/;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderMessageState(
  container: HTMLElement,
  title: string,
  message: string,
  onSave?: () => void,
  onShare?: () => void,
): void {
  const wrap = el("div", "cf-state");
  if (title) wrap.append(el("p", "cf-state-title", title));
  wrap.append(el("p", "cf-state-msg", message));
  if (onSave || onShare) {
    const actions = el("div", "cf-state-actions");
    if (onSave) {
      const saveBtn = el("button", "cf-btn cf-btn--primary", "Save");
      saveBtn.type = "button";
      saveBtn.onclick = onSave;
      actions.append(saveBtn);
    }
    if (onShare) {
      const shareBtn = el("button", "cf-btn", "Share");
      shareBtn.type = "button";
      shareBtn.onclick = onShare;
      actions.append(shareBtn);
    }
    wrap.append(actions);
  }
  container.replaceChildren(wrap);
}

function renderBrokenState(
  container: HTMLElement,
  message: string,
  onSave: () => void,
  onShare: () => void,
): void {
  renderMessageState(container, "", message, onSave, onShare);
}

function baseSaveShareControls(onSave: () => void, onShare: () => void): ViewerControl[] {
  return [
    { id: "save", label: "Save", icon: "arrow.down.circle", run: onSave },
    { id: "share", label: "Share", icon: "square.and.arrow.up", run: onShare },
  ];
}

function isSvgFile(file: ChatFile): boolean {
  return file.mime === "image/svg+xml" || file.path.toLowerCase().endsWith(".svg");
}

// ---- Image & SVG viewer ----

function createImageViewer(file: ChatFile): ChatFileViewer {
  const root = el("div", "cf-viewer cf-viewer--image");
  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };
  const abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadedBytes: Uint8Array | undefined;
  let blobUrl: string | null = null;
  let zoomHandle: { zoomed(): boolean; toggle(): boolean; reset(): void } | null = null;
  let showingSource = false;
  let rawSvgText = "";

  const onSave = () => { void saveChatFile(file, loadedBytes).catch(() => {}); };
  const onShare = () => { void shareChatFile(file, loadedBytes).catch(() => {}); };

  renderMessageState(root, "", "Loading image…");

  const stage = el("div", "cf-image-stage");
  let sourcePre: HTMLElement | null = null;
  let currentImg: HTMLImageElement | null = null;

  const commentOverlay = new CommentOverlay({
    kind: "image",
    container: stage,
    getMediaElement: () => currentImg,
    captureCrop: captureNativeCommentCrop,
    onSend: async (msg, attachments) => {
      await getActiveCommentSender()?.(msg, attachments);
    },
    onStateChange: notify,
  });

  const controls = (): ViewerControl[] => {
    if (broken) return [];
    const list: ViewerControl[] = [];
    if (zoomHandle && !showingSource) {
      list.push({
        id: "zoom",
        label: zoomHandle.zoomed() ? "Fit to view" : "Zoom in",
        icon: zoomHandle.zoomed() ? "minus.magnifyingglass" : "plus.magnifyingglass",
        run: () => { zoomHandle?.toggle(); notify(); },
      });
    }
    if (isSvgFile(file) && rawSvgText) {
      list.push({
        id: "source",
        label: showingSource ? "Image" : "Source",
        icon: "chevron.left.forwardslash.chevron.right",
        run: () => {
          showingSource = !showingSource;
          if (showingSource) {
            if (!sourcePre) {
              sourcePre = el("pre", "cfp-source");
              const lang = codeLanguage("xml");
              if (lang) sourcePre.append(highlighted(rawSvgText, lang));
              else sourcePre.textContent = rawSvgText;
            }
            root.replaceChildren(sourcePre);
          } else {
            root.replaceChildren(stage);
          }
          notify();
        },
      });
    }
    if (!showingSource && currentImg) {
      list.push({
        id: "comment",
        label: "Comment",
        icon: "comment",
        value: commentOverlay.isActive() ? "on" : "off",
        run: () => { commentOverlay.toggle(); },
      });
    }
    list.push(...baseSaveShareControls(onSave, onShare));
    return list;
  };

  void (async () => {
    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed) return;
      loadedBytes = loaded.bytes;

      const img = el("img", "cf-image-img");
      img.alt = file.title || file.path;

      if (isSvgFile(file)) {
        rawSvgText = new TextDecoder("utf-8").decode(loaded.bytes);
        const vars = typeof document !== "undefined" && typeof getComputedStyle === "function"
          ? svgVariables(getComputedStyle(document.documentElement))
          : {};
        const cleaned = sanitizeSVG(rawSvgText, vars);
        if (!cleaned) {
          broken = true;
          renderBrokenState(root, "This SVG could not be drawn safely. You can still save it.", onSave, onShare);
          notify();
          return;
        }
        img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(cleaned.svg);
        img.alt = accessibilityLabel(rawSvgText);
      } else {
        const copy = new Uint8Array(loaded.bytes.length);
        copy.set(loaded.bytes);
        const blob = new Blob([copy], { type: loaded.mime || file.mime || "image/png" });
        blobUrl = URL.createObjectURL(blob);
        img.src = blobUrl;
      }

      img.onerror = () => {
        if (!disposed) {
          broken = true;
          renderBrokenState(root, "This image could not be opened. You can still save it.", onSave, onShare);
          notify();
        }
      };

      currentImg = img;
      stage.replaceChildren(img);
      commentOverlay.reattach();
      root.replaceChildren(stage);
      zoomHandle = attachImageZoom(stage, img, () => notify());
      notify();
    } catch {
      if (disposed) return;
      broken = true;
      renderBrokenState(root, "This image could not be opened. You can still save it.", onSave, onShare);
      notify();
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
      if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
      listeners.clear();
      root.replaceChildren();
    },
  };
}

// ---- Sheets & CSV viewer (virtual scrolling for large sheets) ----

function colLetter(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function createSheetViewer(file: ChatFile): ChatFileViewer {
  const root = el("div", "cf-viewer cf-viewer--sheet");
  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };
  const abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadedBytes: Uint8Array | undefined;
  let sheets: ParsedSheet[] = [];
  let activeIndex = 0;

  const onSave = () => { void saveChatFile(file, loadedBytes).catch(() => {}); };
  const onShare = () => { void shareChatFile(file, loadedBytes).catch(() => {}); };

  renderMessageState(root, "", "Opening table…");

  const tabsBar = el("div", "cf-sheet-tabs");
  tabsBar.setAttribute("role", "tablist");
  const wrap = el("div", "cf-sheet-wrap");
  const statusBar = el("div", "cf-sheet-status");

  let scrollCleanup: (() => void) | null = null;

  const renderActiveSheet = () => {
    scrollCleanup?.();
    scrollCleanup = null;
    const sheet = sheets[activeIndex];
    if (!sheet) return;

    const headerRow = sheet.rows[0] ?? [];
    const dataRows = sheet.rows.slice(1);
    const colCount = Math.max(
      headerRow.length,
      dataRows.reduce((m, r) => Math.max(m, r.length), 0),
      1,
    );

    const numericCols: boolean[] = Array.from({ length: colCount }, () => false);
    const sampleLimit = Math.min(dataRows.length, 50);
    for (let c = 0; c < colCount; c++) {
      let nonEmpty = 0;
      let numCount = 0;
      for (let r = 0; r < sampleLimit; r++) {
        const val = (dataRows[r]?.[c] ?? "").trim();
        if (!val) continue;
        nonEmpty++;
        if (NUMERIC_CELL_RE.test(val)) numCount++;
      }
      if (nonEmpty > 0 && numCount / nonEmpty >= 0.7) numericCols[c] = true;
    }

    const table = el("table", "cf-sheet-table");
    const thead = document.createElement("thead");
    const headTr = document.createElement("tr");
    const cornerTh = el("th", "cf-sheet-rownum", "#");
    headTr.append(cornerTh);
    for (let c = 0; c < colCount; c++) {
      const th = document.createElement("th");
      th.textContent = headerRow[c]?.trim() || colLetter(c);
      if (numericCols[c]) th.className = "cf-sheet-num";
      headTr.append(th);
    }
    thead.append(headTr);

    const tbody = document.createElement("tbody");
    table.append(thead, tbody);
    wrap.replaceChildren(table);
    wrap.scrollTop = 0;

    const makeRow = (rowIndex: number, cells: readonly string[]): HTMLTableRowElement => {
      const tr = document.createElement("tr");
      tr.append(el("td", "cf-sheet-rownum", String(rowIndex + 1)));
      for (let c = 0; c < colCount; c++) {
        const val = cells[c] ?? "";
        const td = document.createElement("td");
        td.textContent = val;
        if (val && NUMERIC_CELL_RE.test(val.trim())) td.className = "cf-sheet-num";
        tr.append(td);
      }
      return tr;
    };

    if (dataRows.length <= VIRTUAL_ROW_THRESHOLD) {
      const frag = document.createDocumentFragment();
      for (let r = 0; r < dataRows.length; r++) {
        frag.append(makeRow(r, dataRows[r]!));
      }
      tbody.append(frag);
    } else {
      let lastStart = -1;
      let lastEnd = -1;
      const renderWindow = () => {
        const viewH = wrap.clientHeight || 600;
        const start = Math.max(0, Math.floor(wrap.scrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
        const visibleCount = Math.ceil(viewH / VIRTUAL_ROW_HEIGHT) + VIRTUAL_OVERSCAN * 2;
        const end = Math.min(dataRows.length, start + visibleCount);
        if (start === lastStart && end === lastEnd) return;
        lastStart = start;
        lastEnd = end;

        const frag = document.createDocumentFragment();
        if (start > 0) {
          const topSpacer = el("tr", "cf-sheet-spacer");
          const td = document.createElement("td");
          td.colSpan = colCount + 1;
          td.style.height = `${start * VIRTUAL_ROW_HEIGHT}px`;
          topSpacer.append(td);
          frag.append(topSpacer);
        }
        for (let r = start; r < end; r++) {
          frag.append(makeRow(r, dataRows[r]!));
        }
        if (end < dataRows.length) {
          const botSpacer = el("tr", "cf-sheet-spacer");
          const td = document.createElement("td");
          td.colSpan = colCount + 1;
          td.style.height = `${(dataRows.length - end) * VIRTUAL_ROW_HEIGHT}px`;
          botSpacer.append(td);
          frag.append(botSpacer);
        }
        tbody.replaceChildren(frag);
      };
      const onScroll = () => renderWindow();
      wrap.addEventListener("scroll", onScroll, { passive: true });
      scrollCleanup = () => wrap.removeEventListener("scroll", onScroll);
      renderWindow();
    }

    const rowLabel = `${dataRows.length.toLocaleString()} row${dataRows.length === 1 ? "" : "s"}`;
    const colLabel = `${colCount} column${colCount === 1 ? "" : "s"}`;
    const suffix = sheet.truncated ? " · showing first rows" : "";
    statusBar.textContent = `${rowLabel} · ${colLabel}${suffix}`;
  };

  void (async () => {
    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed) return;
      loadedBytes = loaded.bytes;

      const lower = file.path.toLowerCase();
      if (lower.endsWith(".xlsx") || file.mime.includes("spreadsheetml")) {
        sheets = await parseXlsx(loaded.bytes);
      } else {
        const text = new TextDecoder("utf-8").decode(loaded.bytes);
        sheets = [parseCsv(text, file.title || "Table", file.mime)];
      }
      if (disposed) return;

      tabsBar.replaceChildren();
      if (sheets.length > 1) {
        for (let i = 0; i < sheets.length; i++) {
          const btn = el("button", "cf-sheet-tab", sheets[i]!.name);
          btn.type = "button";
          btn.setAttribute("role", "tab");
          btn.setAttribute("aria-selected", String(i === activeIndex));
          btn.onclick = () => {
            if (activeIndex === i) return;
            activeIndex = i;
            for (const [j, child] of Array.from(tabsBar.children).entries()) {
              child.setAttribute("aria-selected", String(j === i));
            }
            renderActiveSheet();
          };
          tabsBar.append(btn);
        }
        root.replaceChildren(tabsBar, wrap, statusBar);
      } else {
        root.replaceChildren(wrap, statusBar);
      }

      renderActiveSheet();
      notify();
    } catch {
      if (disposed) return;
      broken = true;
      renderBrokenState(root, "This table could not be opened. You can still save it.", onSave, onShare);
      notify();
    }
  })();

  return {
    element: root,
    controls: () => (broken ? [] : baseSaveShareControls(onSave, onShare)),
    onControlsChanged(cb) { listeners.add(cb); },
    dispose() {
      disposed = true;
      abort.abort();
      scrollCleanup?.();
      listeners.clear();
      root.replaceChildren();
    },
  };
}

// ---- Audio & Video viewer (range-based streaming when supported) ----

function createMediaViewer(file: ChatFile, isVideo: boolean): ChatFileViewer {
  const root = el("div", `cf-viewer cf-viewer--${isVideo ? "video" : "audio"}`);
  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };
  const abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadedBytes: Uint8Array | undefined;
  let blobUrl: string | null = null;
  let mediaEl: HTMLMediaElement | null = null;

  const onSave = () => { void saveChatFile(file, loadedBytes).catch(() => {}); };
  const onShare = () => { void shareChatFile(file, loadedBytes).catch(() => {}); };

  renderMessageState(root, "", isVideo ? "Loading video…" : "Loading audio…");

  const controls = (): ViewerControl[] => {
    if (broken) return [];
    const list: ViewerControl[] = [];
    if (mediaEl) {
      list.push(
        {
          id: "play",
          label: mediaEl.paused ? "Play" : "Pause",
          icon: mediaEl.paused ? "play.fill" : "pause.fill",
          run: () => {
            if (!mediaEl) return;
            if (mediaEl.paused) void mediaEl.play().catch(() => {});
            else mediaEl.pause();
            notify();
          },
        },
        {
          id: "mute",
          label: mediaEl.muted ? "Unmute" : "Mute",
          icon: mediaEl.muted ? "speaker.slash.fill" : "speaker.wave.2.fill",
          run: () => {
            if (!mediaEl) return;
            mediaEl.muted = !mediaEl.muted;
            notify();
          },
        },
      );
    }
    list.push(...baseSaveShareControls(onSave, onShare));
    return list;
  };

  void (async () => {
    try {
      const source = getChatFileSource();
      const stage = el("div", "cf-media-stage");
      const media = document.createElement(isVideo ? "video" : "audio");
      media.className = isVideo ? "cf-video-el" : "cf-audio-el";
      media.controls = true;
      media.autoplay = false;
      media.preload = "metadata";
      media.setAttribute("aria-label", file.title || file.path);
      if (isVideo && media instanceof HTMLVideoElement) {
        media.playsInline = true;
      }
      media.addEventListener("play", notify);
      media.addEventListener("pause", notify);
      media.addEventListener("volumechange", notify);
      media.addEventListener("error", () => {
        if (!disposed) {
          broken = true;
          renderBrokenState(root, `This ${isVideo ? "video" : "audio"} file could not be played. You can still save it.`, onSave, onShare);
          notify();
        }
      });

      // Check stat first: for large MSE-compatible streams, fetch only the needed ranges on demand.
      const st = await source.stat(file, abort.signal).catch(() => null);
      if (disposed) return;

      const mime = st?.mime || file.mime || (isVideo ? "video/mp4" : "audio/mpeg");
      const mseMime = mime === "video/webm" ? 'video/webm; codecs="vp8, vorbis"' : mime;
      const canStreamRanges = Boolean(
        st &&
        st.size > RANGE_CHUNK_BYTES * 2 &&
        typeof MediaSource !== "undefined" &&
        MediaSource.isTypeSupported(mseMime),
      );

      if (canStreamRanges && st) {
        const ms = new MediaSource();
        blobUrl = URL.createObjectURL(ms);
        media.src = blobUrl;
        let offset = 0;
        let version = st.version;
        let fetching = false;
        ms.addEventListener("sourceopen", () => {
          if (disposed) return;
          let sb: SourceBuffer;
          try {
            sb = ms.addSourceBuffer(mseMime);
          } catch {
            return;
          }
          const pump = async () => {
            if (disposed || fetching || offset >= st.size || sb.updating) return;
            // Only fetch ahead of playback position (keep at most ~2 chunks buffered ahead).
            const bufferedEnd = media.buffered.length > 0 ? media.buffered.end(media.buffered.length - 1) : 0;
            if (offset > 0 && bufferedEnd - media.currentTime > 15) return;
            fetching = true;
            try {
              const chunk = await source.readRange(file, offset, RANGE_CHUNK_BYTES, version, abort.signal);
              if (disposed) return;
              if (chunk.version) version = chunk.version;
              offset += chunk.bytes.length;
              if (chunk.bytes.length > 0 && ms.readyState === "open") {
                const copy = new Uint8Array(chunk.bytes.length);
                copy.set(chunk.bytes);
                sb.appendBuffer(copy);
              }
              if ((chunk.eof || offset >= st.size) && ms.readyState === "open") {
                sb.addEventListener("updateend", () => {
                  if (ms.readyState === "open") ms.endOfStream();
                }, { once: true });
              }
            } catch {
              // Ignore abort/stream errors after disposal.
            } finally {
              fetching = false;
            }
          };
          sb.addEventListener("updateend", () => { void pump(); });
          media.addEventListener("timeupdate", () => { void pump(); });
          void pump();
        }, { once: true });
      } else {
        const loaded = await loadFileBytes(file, abort.signal);
        if (disposed) return;
        loadedBytes = loaded.bytes;
        if (loaded.mediaUrl) {
          media.src = loaded.mediaUrl;
        } else {
          const copy = new Uint8Array(loaded.bytes.length);
          copy.set(loaded.bytes);
          blobUrl = URL.createObjectURL(new Blob([copy], { type: loaded.mime || mime }));
          media.src = blobUrl;
        }
      }

      mediaEl = media;
      if (isVideo) {
        stage.append(media);
      } else {
        const card = el("div", "cf-audio-card");
        card.append(el("p", "cf-audio-title", file.title || file.path));
        const sizeText = formatFileSize(st?.size ?? file.size);
        if (sizeText) card.append(el("span", "cf-audio-meta", sizeText));
        card.append(media);
        stage.append(card);
      }
      root.replaceChildren(stage);
      notify();
    } catch {
      if (disposed) return;
      broken = true;
      renderBrokenState(root, `This ${isVideo ? "video" : "audio"} file could not be opened. You can still save it.`, onSave, onShare);
      notify();
    }
  })();

  return {
    element: root,
    controls,
    onControlsChanged(cb) { listeners.add(cb); },
    dispose() {
      disposed = true;
      abort.abort();
      if (mediaEl) {
        mediaEl.pause();
        mediaEl.removeAttribute("src");
        mediaEl.load();
        mediaEl = null;
      }
      if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
      listeners.clear();
      root.replaceChildren();
    },
  };
}

// ---- Word (DOCX) viewer ----

function appendRuns(parent: HTMLElement, runs: readonly DocRun[]): void {
  for (const run of runs) {
    let node: Node = document.createTextNode(run.text);
    if (run.underline) { const u = document.createElement("u"); u.append(node); node = u; }
    if (run.italic) { const em = document.createElement("em"); em.append(node); node = em; }
    if (run.bold) { const s = document.createElement("strong"); s.append(node); node = s; }
    parent.append(node);
  }
}

function createDocxViewer(file: ChatFile): ChatFileViewer {
  const root = el("div", "cf-viewer cf-viewer--document");
  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };
  const abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadedBytes: Uint8Array | undefined;
  let fontSize = 14;
  let pageEl: HTMLElement | null = null;

  const onSave = () => { void saveChatFile(file, loadedBytes).catch(() => {}); };
  const onShare = () => { void shareChatFile(file, loadedBytes).catch(() => {}); };

  renderMessageState(root, "", "Opening document…");

  const controls = (): ViewerControl[] => (broken ? [] : [
    {
      id: "zoom-out", label: "Smaller text", icon: "minus", disabled: fontSize <= 11,
      run: () => { if (fontSize > 11 && pageEl) { fontSize -= 2; pageEl.style.fontSize = `${fontSize}px`; notify(); } },
    },
    {
      id: "zoom-in", label: "Larger text", icon: "plus", disabled: fontSize >= 22,
      run: () => { if (fontSize < 22 && pageEl) { fontSize += 2; pageEl.style.fontSize = `${fontSize}px`; notify(); } },
    },
    ...baseSaveShareControls(onSave, onShare),
  ]);

  void (async () => {
    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed) return;
      loadedBytes = loaded.bytes;
      const parsed = await parseDocx(loaded.bytes);
      if (disposed) return;

      const scroller = el("div", "cf-doc-scroller");
      const page = el("article", "cf-doc-page");
      pageEl = page;

      let activeList: HTMLUListElement | null = null;
      const flushList = () => {
        if (activeList) { page.append(activeList); activeList = null; }
      };

      for (const block of parsed.blocks) {
        if (block.kind === "heading") {
          flushList();
          const h = document.createElement(`h${block.level}` as "h1" | "h2" | "h3");
          appendRuns(h, block.runs);
          page.append(h);
        } else if (block.kind === "paragraph") {
          if (block.listItem) {
            activeList ??= document.createElement("ul");
            const li = document.createElement("li");
            appendRuns(li, block.runs);
            activeList.append(li);
          } else {
            flushList();
            const p = document.createElement("p");
            appendRuns(p, block.runs);
            page.append(p);
          }
        } else if (block.kind === "table") {
          flushList();
          const tbl = document.createElement("table");
          block.rows.forEach((row, rIdx) => {
            const tr = document.createElement("tr");
            for (const cell of row) {
              const td = document.createElement(rIdx === 0 ? "th" : "td");
              td.textContent = cell;
              tr.append(td);
            }
            tbl.append(tr);
          });
          page.append(tbl);
        }
      }
      flushList();

      if (page.childNodes.length === 0) {
        page.append(el("p", undefined, "This document is empty."));
      }
      scroller.append(page);
      root.replaceChildren(scroller);
      notify();
    } catch {
      if (disposed) return;
      broken = true;
      renderBrokenState(root, "This Word document could not be opened. You can still save it.", onSave, onShare);
      notify();
    }
  })();

  return {
    element: root,
    controls,
    onControlsChanged(cb) { listeners.add(cb); },
    dispose() {
      disposed = true;
      abort.abort();
      listeners.clear();
      root.replaceChildren();
    },
  };
}

// ---- Slides (PPTX) viewer ----

function createSlidesViewer(file: ChatFile): ChatFileViewer {
  const root = el("div", "cf-viewer cf-viewer--slides");
  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };
  const abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadedBytes: Uint8Array | undefined;
  let slides: Awaited<ReturnType<typeof parsePptx>>["slides"] = [];
  let currentIndex = 0;
  let showNotes = false;

  const onSave = () => { void saveChatFile(file, loadedBytes).catch(() => {}); };
  const onShare = () => { void shareChatFile(file, loadedBytes).catch(() => {}); };

  renderMessageState(root, "", "Opening slides…");

  const scroller = el("div", "cf-slides-scroller");

  const renderSlide = () => {
    const slide = slides[currentIndex];
    if (!slide) return;
    const card = el("section", "cf-slide-card");
    card.setAttribute("aria-label", `Slide ${slide.index} of ${slides.length}`);
    card.append(el("h1", "cf-slide-title", slide.title));

    const body = el("div", "cf-slide-body");
    if (slide.paragraphs.length > 1) {
      const ul = document.createElement("ul");
      for (const line of slide.paragraphs) ul.append(el("li", undefined, line));
      body.append(ul);
    } else if (slide.paragraphs.length === 1) {
      body.append(el("p", undefined, slide.paragraphs[0]));
    }
    for (const tableRows of slide.tables) {
      const tbl = el("table", "cf-slide-table");
      tableRows.forEach((row, rIdx) => {
        const tr = document.createElement("tr");
        for (const cell of row) {
          tr.append(el(rIdx === 0 ? "th" : "td", undefined, cell));
        }
        tbl.append(tr);
      });
      body.append(tbl);
    }
    card.append(body, el("span", "cf-slide-num", `${slide.index} / ${slides.length}`));

    if (showNotes && slide.notes) {
      const notes = el("aside", "cf-slide-notes", slide.notes);
      scroller.replaceChildren(card, notes);
    } else {
      scroller.replaceChildren(card);
    }
  };

  const controls = (): ViewerControl[] => {
    if (broken) return [];
    const list: ViewerControl[] = [];
    if (slides.length > 0) {
      const cur = slides[currentIndex];
      list.push(
        {
          id: "prev", label: "Previous slide", icon: "chevron.left", disabled: currentIndex <= 0,
          run: () => { if (currentIndex > 0) { currentIndex--; renderSlide(); notify(); } },
        },
        {
          id: "slide", label: `Slide ${currentIndex + 1} of ${slides.length}`, icon: "",
          value: `${currentIndex + 1} of ${slides.length}`, disabled: true, run: () => {},
        },
        {
          id: "next", label: "Next slide", icon: "chevron.right", disabled: currentIndex >= slides.length - 1,
          run: () => { if (currentIndex < slides.length - 1) { currentIndex++; renderSlide(); notify(); } },
        },
      );
      if (cur?.notes) {
        list.push({
          id: "notes", label: showNotes ? "Hide notes" : "Speaker notes", icon: "text.alignleft",
          run: () => { showNotes = !showNotes; renderSlide(); notify(); },
        });
      }
    }
    list.push(...baseSaveShareControls(onSave, onShare));
    return list;
  };

  void (async () => {
    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed) return;
      loadedBytes = loaded.bytes;
      const parsed = await parsePptx(loaded.bytes);
      if (disposed) return;
      slides = parsed.slides;
      root.replaceChildren(scroller);
      renderSlide();
      notify();
    } catch {
      if (disposed) return;
      broken = true;
      renderBrokenState(root, "These slides could not be opened. You can still save them.", onSave, onShare);
      notify();
    }
  })();

  return {
    element: root,
    controls,
    onControlsChanged(cb) { listeners.add(cb); },
    dispose() {
      disposed = true;
      abort.abort();
      listeners.clear();
      root.replaceChildren();
    },
  };
}

// ---- Text / Code / Markdown / HTML viewer (wraps existing ChatFilePreview) ----

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function createTextOrPageViewer(file: ChatFile): ChatFileViewer {
  const root = el("div", "cf-viewer cf-viewer--text");
  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };
  const abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadedBytes: Uint8Array | undefined;
  const preview = new ChatFilePreview();

  const onSave = () => { void saveChatFile(file, loadedBytes).catch(() => {}); };
  const onShare = () => { void shareChatFile(file, loadedBytes).catch(() => {}); };

  renderMessageState(root, "", "Loading file…");

  void (async () => {
    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed) return;
      loadedBytes = loaded.bytes;
      preview.show(file.path, {
        name: file.title || file.path.slice(file.path.lastIndexOf("/") + 1),
        mime: loaded.mime || file.mime || "text/plain",
        size: loaded.size,
        dataBase64: toBase64(loaded.bytes),
      });
      root.replaceChildren(preview.element);
      notify();
    } catch {
      if (disposed) return;
      broken = true;
      renderBrokenState(root, "This file could not be opened. You can still save it.", onSave, onShare);
      notify();
    }
  })();

  return {
    element: root,
    controls: () => (broken ? [] : baseSaveShareControls(onSave, onShare)),
    onControlsChanged(cb) { listeners.add(cb); },
    dispose() {
      disposed = true;
      abort.abort();
      preview.dispose();
      listeners.clear();
      root.replaceChildren();
    },
  };
}

// ---- Archive & Unsupported fallback viewer ----

function createArchiveViewer(file: ChatFile): ChatFileViewer {
  const root = el("div", "cf-viewer cf-viewer--archive");
  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };
  const abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadedBytes: Uint8Array | undefined;

  const onSave = () => { void saveChatFile(file, loadedBytes).catch(() => {}); };
  const onShare = () => { void shareChatFile(file, loadedBytes).catch(() => {}); };

  if (!file.path.toLowerCase().endsWith(".zip") && file.mime !== "application/zip") {
    renderMessageState(
      root,
      file.title || "Archive",
      "This archive cannot be previewed here. Save it to open it on your device.",
      onSave,
      onShare,
    );
    return {
      element: root,
      controls: () => [],
      onControlsChanged(cb) { listeners.add(cb); },
      dispose() { listeners.clear(); root.replaceChildren(); },
    };
  }

  renderMessageState(root, "", "Reading archive…");

  void (async () => {
    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed) return;
      loadedBytes = loaded.bytes;
      const zip = openZip(loaded.bytes);
      const list = el("div", "cf-archive-list");
      const filesOnly = zip.entries.filter(e => !e.isDir);
      if (filesOnly.length === 0) {
        broken = true;
        renderMessageState(root, file.title || "Archive", "This archive is empty.", onSave, onShare);
      } else {
        for (const entry of filesOnly) {
          const row = el("div", "cf-archive-row");
          row.append(el("span", "cf-archive-name", entry.name), el("span", "cf-archive-size", formatFileSize(entry.uncompressedSize)));
          list.append(row);
        }
        root.replaceChildren(list);
      }
      notify();
    } catch {
      if (disposed) return;
      broken = true;
      renderBrokenState(root, "This archive could not be opened. You can still save it.", onSave, onShare);
      notify();
    }
  })();

  return {
    element: root,
    controls: () => (broken ? [] : baseSaveShareControls(onSave, onShare)),
    onControlsChanged(cb) { listeners.add(cb); },
    dispose() {
      disposed = true;
      abort.abort();
      listeners.clear();
      root.replaceChildren();
    },
  };
}

function createFallbackViewer(file: ChatFile): ChatFileViewer {
  const root = el("div", "cf-viewer cf-viewer--other");
  const listeners = new Set<() => void>();
  const onSave = () => { void saveChatFile(file).catch(() => {}); };
  const onShare = () => { void shareChatFile(file).catch(() => {}); };

  const sizeStr = formatFileSize(file.size);
  const msg = sizeStr
    ? `This file (${sizeStr}) can't be viewed here. Save or share it to open it in another app.`
    : "This file can't be viewed here. Save or share it to open it in another app.";
  renderMessageState(root, file.title || "File", msg, onSave, onShare);

  return {
    element: root,
    controls: () => [],
    onControlsChanged(cb) { listeners.add(cb); },
    dispose() { listeners.clear(); root.replaceChildren(); },
  };
}

// ---- Public seam entry points ----

export function openViewer(file: ChatFile): ChatFileViewer {
  if (!file.exists) {
    const root = el("div", "cf-viewer cf-viewer--missing");
    renderMessageState(root, file.title || "File", "This file is no longer on the machine.");
    return {
      element: root,
      controls: () => [],
      onControlsChanged() {},
      dispose() { root.replaceChildren(); },
    };
  }

  switch (file.kind) {
    case "image": return createImageViewer(file);
    case "pdf": return createPdfViewer(file, renderBrokenState);
    case "sheet": return createSheetViewer(file);
    case "audio": return createMediaViewer(file, false);
    case "video": return createMediaViewer(file, true);
    case "document": return createDocxViewer(file);
    case "slides": return createSlidesViewer(file);
    case "page": {
      const useWeb = webGuest || !isMyGo();
      const webFetcher: PageAssetFetcher | undefined = useWeb
        ? {
            async readFile(fullPath: string) {
              const target: ChatFile = fullPath === file.path
                ? file
                : { ...file, id: `${file.id}:${fullPath}`, path: fullPath, title: fullPath.slice(fullPath.lastIndexOf("/") + 1) || fullPath };
              const loaded = await loadFileBytes(target);
              return { bytes: loaded.bytes, mime: loaded.mime };
            },
          }
        : undefined;
      return openInteractivePageViewer(file, {
        viewToken: getActiveChatFileToken() || file.paneId,
        webFetcher,
      });
    }
    case "text": return createTextOrPageViewer(file);
    case "archive": return createArchiveViewer(file);
    default: return createFallbackViewer(file);
  }
}

function shortKindBadge(kind: ChatFileKind, _path: string): string {
  switch (kind) {
    case "image": return "Image";
    case "pdf": return "PDF";
    case "sheet": return "Table";
    case "document": return "Document";
    case "slides": return "Slides";
    case "audio": return "Audio";
    case "video": return "Video";
    case "page": return "Web page";
    case "text": return "Text";
    case "archive": return "Archive";
    default: return "File";
  }
}

/** Build a lightweight miniature preview for a file (used in reply cards and the start page). */
export function thumbnail(file: ChatFile): HTMLElement {
  const box = el("div", `cf-thumb cf-thumb--${file.kind}`);

  if (file.kind === "pdf" || file.kind === "document" || file.kind === "slides") {
    box.classList.add("cf-thumb--paper");
    const doc = el("div", "cf-thumb-doc");
    doc.append(
      el("div", "cf-thumb-doc-title", file.title || "Document"),
      el("div", "cf-thumb-doc-line"),
      el("div", "cf-thumb-doc-line cf-thumb-doc-line--short"),
    );
    if (file.kind === "pdf") {
      const bars = el("div", "cf-thumb-doc-bar");
      for (const h of [45, 60, 52, 74, 68, 95]) {
        const b = document.createElement("span");
        b.style.height = `${h}%`;
        bars.append(b);
      }
      doc.append(bars);
    } else {
      doc.append(el("div", "cf-thumb-doc-line"), el("div", "cf-thumb-doc-line cf-thumb-doc-line--short"));
    }
    box.append(doc);

    if (file.kind === "pdf" && file.exists) {
      const canvas = el("canvas", "cf-thumb-canvas");
      void renderPdfThumbnail(file, canvas).then(ok => {
        if (ok && box.isConnected) box.replaceChildren(canvas);
      });
    }
    return box;
  }

  if (file.kind === "sheet") {
    box.classList.add("cf-thumb--paper");
    const grid = el("div", "cf-thumb-sheet");
    for (let i = 0; i < 12; i++) {
      grid.append(el("span", i < 3 ? "cf-thumb-sheet-cell cf-thumb-sheet-cell--head" : "cf-thumb-sheet-cell"));
    }
    box.append(grid);
    return box;
  }

  if (file.kind === "image") {
    const badge = el("span", "cf-thumb-badge", shortKindBadge(file.kind, file.path));
    box.append(badge);
    if (file.exists) {
      const cached = getCachedFileBytes(file);
      const load = cached ? Promise.resolve(cached) : loadFileBytes(file);
      void load.then(loaded => {
        const img = el("img", "cf-thumb-img");
        img.alt = "";
        if (isSvgFile(file)) {
          const text = new TextDecoder("utf-8").decode(loaded.bytes);
          const vars = typeof document !== "undefined" && typeof getComputedStyle === "function"
            ? svgVariables(getComputedStyle(document.documentElement))
            : {};
          const cleaned = sanitizeSVG(text, vars);
          if (!cleaned) return;
          img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(cleaned.svg);
        } else {
          const copy = new Uint8Array(loaded.bytes.length);
          copy.set(loaded.bytes);
          img.src = URL.createObjectURL(new Blob([copy], { type: loaded.mime || file.mime || "image/png" }));
        }
        box.replaceChildren(img);
      }).catch(() => {});
    }
    return box;
  }

  if (file.kind === "video") {
    const play = el("span", "cf-thumb-play");
    play.innerHTML = '<svg width="10" height="12" viewBox="0 0 10 12" fill="currentColor" aria-hidden="true"><path d="M1 1.2v9.6L9.2 6 1 1.2z"/></svg>';
    box.append(play);
    return box;
  }

  box.append(el("span", "cf-thumb-badge", shortKindBadge(file.kind, file.path)));
  return box;
}
