/** Viewers and miniature thumbnails for every ChatFileKind.
 *  All file content is treated as untrusted: no scripts, no external network loads,
 *  strict bounds, and a plain error message with available recovery actions. */

import { isMyGo } from "mygo-runtime";
import { Desk } from "./mygo";
import type { ChatFile, ChatFileKind, ChatFileViewer, ViewerControl } from "./chatFiles";
import { captureNativeCommentCrop, chatFileFromPath, getActiveCommentSender, isSecretFilePath, locateChatFile } from "./chatFiles";
import { CommentOverlay } from "./commentOverlay";
import {
  FileSizeLimitError,
  findChatFile,
  formatFileSize,
  getActiveChatFileToken,
  getCachedFileBytes,
  getChatFileSource,
  isRangeUnsupportedError,
  loadFileBytes,
  loadMediaResource,
  RANGE_CHUNK_BYTES,
  readFullViaRanges,
  readRangePrefix,
  SAVE_SIZE_LIMIT,
  saveChatFile,
  shareChatFile,
  thisFile,
  toBlobPart,
} from "./chatFileReader";
import { FILE_MISSING, fileAccessMessage, isOverPreviewLimit, READ_ERRORS } from "./chatFilePolicy";
import { openInteractivePageViewer, type InteractivePageViewerOptions } from "./interactivePageViewer";
import type { PageAssetFetcher } from "./web/pageSandbox";
import { attachImageZoom } from "./imageZoom";
import { accessibilityLabel, sanitizeSVG, svgVariables } from "./svgDiagram";
import { createPdfViewer, renderPdfThumbnail } from "./chatFilePdf";
import { parseCsv, type ParsedSheet } from "./chatFileCsv";
import { openXlsxWorkbook, parseDocx, parsePptx, parseXlsx, type DocRun, type LazyXlsxWorkbook } from "./chatFileOffice";
import { openZip } from "./chatFileZip";
import { ChatFilePreview, decodeTextBytes, mediaErrorMessage } from "./chatFilePreview";
import { errorText } from "./errors";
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
  onRetry?: () => void,
): void {
  const wrap = el("div", "cf-state");
  if (title) wrap.append(el("p", "cf-state-title", title));
  wrap.append(el("p", "cf-state-msg", message));
  const note = el("p", "cf-state-note");
  note.hidden = true;
  wrap.append(note);
  if (onRetry || onSave || onShare) {
    const actions = el("div", "cf-state-actions");
    if (onRetry) {
      const retryBtn = el("button", "cf-btn cf-btn--primary", "Try again");
      retryBtn.type = "button";
      retryBtn.onclick = onRetry;
      actions.append(retryBtn);
    }
    if (onSave) {
      const saveBtn = el("button", onRetry ? "cf-btn" : "cf-btn cf-btn--primary", "Save");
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

const TECHNICAL_ERROR_RE = /Archive entry\s+"|xl\/|word\/|ppt\/|herdr\s+api-bridge|ssh:\s*rejected|open failed|no more sessions|CallError:|TypeError:|RangeError:|SyntaxError:|DOMException|AbortError|fs_read_range_unsupported|ENOENT|EACCES|0x[0-9a-f]{4,}/i;

function formatErrorReason(fallback: string, err: unknown): string {
  if (!err) return fallback;
  console.warn("[chat-viewer]", err);
  const raw = errorText(err).replace(/\s+/g, " ").trim();
  if (!raw || raw === "undefined" || raw === "null") return fallback;
  if (TECHNICAL_ERROR_RE.test(raw)) return fallback;
  const clean = raw.length > 240 ? `${raw.slice(0, 237)}…` : raw;
  return clean.includes(fallback) ? clean : `${fallback} (${clean})`;
}

function showStateNote(container: HTMLElement, message: string): void {
  const note = container.querySelector<HTMLElement>(".cf-state-note");
  if (note) {
    note.textContent = message;
    note.hidden = false;
  } else {
    const p = el("p", "cf-state-note", message);
    container.append(p);
  }
}

function makeFileActions(
  container: HTMLElement,
  file: ChatFile,
  getData: () => Uint8Array | Blob | undefined,
): { onSave: () => Promise<void>; onShare: () => Promise<void> } {
  let running = false;
  const run = async (action: typeof saveChatFile, failed: string) => {
    if (running) return;
    running = true;
    // A large file takes a while to arrive; only an error view has a place to say so. Its own line, as
    // Try again can open the file meanwhile: nothing about the way there belongs under it.
    const note = container.querySelector<HTMLElement>(".cf-state-note");
    if (note) note.hidden = true;
    try {
      await action(file, getData(), (loaded, total) => {
        if (!note || total <= 0) return;
        note.textContent = `Getting the file: ${Math.floor(loaded / total * 100)}%`;
        note.hidden = false;
      });
      if (note) note.hidden = true;
    } catch (err) {
      showStateNote(container, `${failed}: ${errorText(err)}`);
    } finally {
      running = false;
    }
  };
  return {
    onSave: () => run(saveChatFile, "Save failed"),
    onShare: () => run(shareChatFile, "Share failed"),
  };
}

export function renderViewerError(
  container: HTMLElement,
  fallbackMessage: string,
  err: unknown,
  actions: { onRetry?: () => void; onSave?: () => void; onShare?: () => void },
): void {
  const reason = errorText(err);
  const blocked = fileAccessMessage(reason);
  if (blocked) {
    renderMessageState(container, "", blocked);
    return;
  }
  if (reason === READ_ERRORS.notFound) {
    renderMessageState(container, "", FILE_MISSING, undefined, undefined, actions.onRetry);
    return;
  }
  // Trying again cannot help here, and Save and Share are offered only where they work.
  if (err instanceof FileSizeLimitError) {
    if (err.size !== undefined && err.size > SAVE_SIZE_LIMIT) {
      renderMessageState(container, "", `${thisFile(err.size)} is too large to show or save here. The limit for saving is ${formatFileSize(SAVE_SIZE_LIMIT)}.`);
      return;
    }
    const shown = `${thisFile(err.size)} is too large to show here. The limit is ${formatFileSize(err.limit)}.`;
    if (err.size === undefined) renderMessageState(container, "", shown);
    else renderMessageState(container, "", `${shown} You can still save it.`, actions.onSave, actions.onShare);
    return;
  }
  if (isOverPreviewLimit(reason)) {
    renderMessageState(container, "", `${reason} It can’t be saved from here either.`);
    return;
  }
  renderMessageState(
    container,
    "",
    formatErrorReason(fallbackMessage, err),
    actions.onSave,
    actions.onShare,
    actions.onRetry,
  );
}

function baseSaveControl(onSave: () => Promise<void>): ViewerControl[] {
  return [
    { id: "save", label: "Save", icon: "arrow.down.circle", run: onSave },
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
  let abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadSeq = 0;
  let loadedBytes: Uint8Array | undefined;
  let blobUrl: string | null = null;
  let zoomHandle: { zoomed(): boolean; toggle(): boolean; reset(): void } | null = null;
  let showingSource = false;
  let rawSvgText = "";

  const { onSave, onShare } = makeFileActions(root, file, () => loadedBytes);

  renderMessageState(root, "", "Loading image…");

  const stage = el("div", "cf-image-stage");
  let sourcePre: HTMLElement | null = null;
  let currentImg: HTMLImageElement | null = null;

  const commentOverlay = new CommentOverlay({
    kind: "image",
    container: stage,
    filePath: file.path,
    getMediaAt: (x, y) => currentImg && document.elementsFromPoint(x, y).includes(currentImg)
      ? { element: currentImg } : null,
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
    list.push(...baseSaveControl(onSave));
    return list;
  };

  const loadImage = async () => {
    if (disposed) return;
    const seq = ++loadSeq;
    abort.abort();
    abort = new AbortController();
    if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
    broken = false;
    zoomHandle = null;
    currentImg = null;
    showingSource = false;
    sourcePre = null;
    renderMessageState(root, "", "Loading image…");
    notify();

    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed || seq !== loadSeq) return;
      loadedBytes = loaded.bytes;

      const img = el("img", "cf-image-img");
      img.alt = file.title || file.path;

      if (isSvgFile(file)) {
        rawSvgText = decodeTextBytes(loaded.bytes);
        const vars = typeof document !== "undefined" && typeof getComputedStyle === "function"
          ? svgVariables(getComputedStyle(document.documentElement))
          : {};
        const cleaned = sanitizeSVG(rawSvgText, vars);
        if (!cleaned) {
          broken = true;
          renderViewerError(root, "This SVG could not be drawn safely. You can still save it.", null, { onRetry: () => { void loadImage(); }, onSave, onShare });
          notify();
          return;
        }
        img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(cleaned.svg);
        img.alt = accessibilityLabel(rawSvgText);
      } else {
        const blob = new Blob([toBlobPart(loaded.bytes)], { type: loaded.mime || file.mime || "image/png" });
        blobUrl = URL.createObjectURL(blob);
        img.src = blobUrl;
      }

      img.onerror = () => {
        if (!disposed && seq === loadSeq) {
          broken = true;
          renderViewerError(root, "This image could not be opened. You can still save it.", new Error("The browser could not decode this image format."), { onRetry: () => { void loadImage(); }, onSave, onShare });
          notify();
        }
      };

      currentImg = img;
      stage.replaceChildren(img);
      commentOverlay.reattach();
      root.replaceChildren(stage);
      zoomHandle = attachImageZoom(stage, img, () => notify());
      notify();
    } catch (err) {
      if (disposed || seq !== loadSeq) return;
      broken = true;
      renderViewerError(root, "This image could not be opened. You can still save it.", err, { onRetry: () => { void loadImage(); }, onSave, onShare });
      notify();
    }
  };

  void loadImage();

  return {
    element: root,
    controls,
    onControlsChanged(cb) { listeners.add(cb); },
    getData: () => loadedBytes,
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
  let abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadSeq = 0;
  let loadedBytes: Uint8Array | undefined;
  let sheets: ParsedSheet[] = [];
  let activeIndex = 0;

  const { onSave, onShare } = makeFileActions(root, file, () => loadedBytes);

  renderMessageState(root, "", "Opening table…");

  const tabsBar = el("div", "cf-sheet-tabs");
  tabsBar.setAttribute("role", "tablist");
  const wrap = el("div", "cf-sheet-wrap");
  const statusBar = el("div", "cf-sheet-status");

  let scrollCleanup: (() => void) | null = null;

  const CSV_PREVIEW_BYTES = 256 * 1024;
  const CSV_MAX_VIEW_BYTES = 8 * 1024 * 1024; // 8 MiB prefix for oversized CSV/TSV files
  let lazyWorkbook: LazyXlsxWorkbook | null = null;
  let loadingProgressSuffix = "";

  const updateStatusBar = (sheet: ParsedSheet, colCount: number, dataRowCount: number) => {
    const colLabel = `${colCount} column${colCount === 1 ? "" : "s"}`;
    if (loadingProgressSuffix) {
      const rowLabel = `${dataRowCount.toLocaleString()} row${dataRowCount === 1 ? "" : "s"}`;
      statusBar.textContent = `${rowLabel} · ${colLabel}${loadingProgressSuffix}`;
    } else if (sheet.truncated) {
      statusBar.textContent = `Showing first ${dataRowCount.toLocaleString()} row${dataRowCount === 1 ? "" : "s"} · ${colLabel}`;
    } else {
      const rowLabel = `${dataRowCount.toLocaleString()} row${dataRowCount === 1 ? "" : "s"}`;
      statusBar.textContent = `${rowLabel} · ${colLabel}`;
    }
  };

  const renderSheetNow = (sheet: ParsedSheet, preserveScroll = false) => {
    const prevScrollTop = preserveScroll ? wrap.scrollTop : 0;
    scrollCleanup?.();
    scrollCleanup = null;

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
    wrap.scrollTop = prevScrollTop;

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

    updateStatusBar(sheet, colCount, dataRows.length);
  };

  const renderActiveSheet = () => {
    const sheet = sheets[activeIndex];
    if (!sheet) return;
    renderSheetNow(sheet, false);
  };

  const loadSheet = async () => {
    if (disposed) return;
    const seq = ++loadSeq;
    abort.abort();
    abort = new AbortController();
    broken = false;
    activeIndex = 0;
    lazyWorkbook = null;
    loadingProgressSuffix = "";
    renderMessageState(root, "", "Opening table…");
    const updateLoadingProgress = (loadedCount: number, total: number) => {
      if (disposed || seq !== loadSeq) return;
      const msgEl = root.querySelector<HTMLElement>(".cf-state-msg");
      if (!msgEl) return;
      if (total > 0) {
        const pct = Math.min(100, Math.round((loadedCount / total) * 100));
        msgEl.textContent = `Opening table… (${formatFileSize(loadedCount)} / ${formatFileSize(total)}, ${pct}%)`;
      } else {
        msgEl.textContent = `Opening table… (${formatFileSize(loadedCount)})`;
      }
    };
    notify();

    try {
      const lower = file.path.toLowerCase();
      const isXlsx = lower.endsWith(".xlsx") || file.mime.includes("spreadsheetml");

      // Fast first-rows streaming & bounded range reading for large CSV/TSV files:
      // renders first 256 KiB immediately and stops at CSV_MAX_VIEW_BYTES so files > 25 MB
      // show their beginning cleanly instead of failing.
      if (!isXlsx) {
        const source = getChatFileSource();
        const { signal } = abort;
        const loadCsvSnapshot = async (): Promise<boolean> => {
          const st = await source.stat(file, signal);
          if (signal.aborted) return true;
          if (st.size <= CSV_PREVIEW_BYTES) return false;

          const firstChunk = await source.readRange(file, 0, CSV_PREVIEW_BYTES, st.version, signal);
          if (signal.aborted) return true;

          const previewText = decodeTextBytes(firstChunk.bytes);
          const previewSheet = parseCsv(previewText, file.title || "Table", file.mime, {
            dropPartialFinalRecord: !firstChunk.eof,
          });
          sheets = [previewSheet];
          const targetSize = Math.min(st.size, CSV_MAX_VIEW_BYTES);
          const pct0 = targetSize > 0 ? Math.min(99, Math.round((firstChunk.bytes.length / targetSize) * 100)) : 0;
          loadingProgressSuffix = ` · loading (${pct0}%)…`;
          root.replaceChildren(wrap, statusBar);
          renderSheetNow(previewSheet, false);
          notify();

          // Read remaining ranges up to CSV_MAX_VIEW_BYTES with live progress, then swap seamlessly.
          const prefix = await readRangePrefix(
            source,
            file,
            CSV_MAX_VIEW_BYTES,
            firstChunk.version || st.version,
            st.size,
            firstChunk.bytes,
            signal,
            (done, total) => {
              if (signal.aborted) return;
              const pct = total > 0 ? Math.min(99, Math.round((done / total) * 100)) : 0;
              loadingProgressSuffix = ` · loading (${pct}%)…`;
              const rowCount = Math.max(0, previewSheet.rows.length - 1);
              const colCount = Math.max(1, previewSheet.rows[0]?.length ?? 1);
              updateStatusBar(previewSheet, colCount, rowCount);
            },
          );
          if (signal.aborted) return true;
          loadedBytes = prefix.truncated ? undefined : prefix.bytes;
          loadingProgressSuffix = "";
          const fullText = decodeTextBytes(prefix.bytes);
          const parsed = parseCsv(fullText, file.title || "Table", file.mime, {
            dropPartialFinalRecord: prefix.truncated,
          });
          if (prefix.truncated) parsed.truncated = true;
          sheets = [parsed];
          renderSheetNow(parsed, true);
          notify();
          return true;
        };
        // Retry the whole snapshot once, never join ranges from different versions.
        for (let attempt = 0; ; attempt++) {
          try {
            if (await loadCsvSnapshot()) return;
            break;
          } catch (err) {
            if (signal.aborted) return;
            loadingProgressSuffix = "";
            if (isRangeUnsupportedError(err)) break;
            if (attempt > 0 || !(err instanceof Error) || err.message !== "file_changed") throw err;
          }
        }
        if (signal.aborted) return;
      }

      const loaded = await loadFileBytes(file, abort.signal, updateLoadingProgress);
      if (disposed || seq !== loadSeq) return;
      loadedBytes = loaded.bytes;

      if (isXlsx) {
        lazyWorkbook = await openXlsxWorkbook(loaded.bytes);
        if (disposed || seq !== loadSeq) return;
        const firstSheet = await lazyWorkbook.loadSheet(0);
        if (disposed || seq !== loadSeq) return;
        sheets = lazyWorkbook.sheetNames.map((n, i) => (i === 0 ? firstSheet : { name: n, rows: [], truncated: false }));
      } else {
        const text = decodeTextBytes(loaded.bytes);
        sheets = [parseCsv(text, file.title || "Table", file.mime)];
      }
      if (disposed || seq !== loadSeq) return;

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
            if (lazyWorkbook && sheets[i]!.rows.length === 0) {
              const targetIdx = i;
              const loadLazySheet = () => {
                statusBar.textContent = "";
                wrap.replaceChildren(el("p", "cf-state-msg", "Opening sheet…"));
                void lazyWorkbook!.loadSheet(targetIdx).then(loadedSheet => {
                  if (disposed || seq !== loadSeq) return;
                  sheets[targetIdx] = loadedSheet;
                  if (activeIndex === targetIdx) renderActiveSheet();
                }).catch(err => {
                  if (disposed || seq !== loadSeq || activeIndex !== targetIdx) return;
                  statusBar.textContent = "";
                  renderViewerError(
                    wrap,
                    "This sheet could not be opened. You can still save the file.",
                    err,
                    { onRetry: loadLazySheet, onSave, onShare },
                  );
                });
              };
              loadLazySheet();
              return;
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
    } catch (err) {
      if (disposed || seq !== loadSeq) return;
      broken = true;
      renderViewerError(root, "This table could not be opened. You can still save it.", err, { onRetry: () => { void loadSheet(); }, onSave, onShare });
      notify();
    }
  };

  void loadSheet();

  return {
    element: root,
    controls: () => (broken ? [] : baseSaveControl(onSave)),
    onControlsChanged(cb) { listeners.add(cb); },
    getData: () => loadedBytes,
    dispose() {
      disposed = true;
      abort.abort();
      scrollCleanup?.();
      listeners.clear();
      root.replaceChildren();
    },
  };
}

// ---- Audio & Video viewer (seeking media URL on desktop, single Blob URL on web) ----

function createMediaViewer(file: ChatFile, isVideo: boolean): ChatFileViewer {
  const root = el("div", `cf-viewer cf-viewer--${isVideo ? "video" : "audio"}`);
  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };
  let abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadSeq = 0;
  let mediaBlob: Blob | undefined;
  let blobUrl: string | null = null;
  let deskMediaUrl: string | null = null;
  let releaseDeskMedia = false;
  let mediaEl: HTMLMediaElement | null = null;

  const { onSave, onShare } = makeFileActions(root, file, () => mediaBlob);

  renderMessageState(root, "", isVideo ? "Loading video…" : "Loading audio…");

  const controls = (): ViewerControl[] => (broken ? [] : baseSaveControl(onSave));

  const cleanupMedia = () => {
    if (mediaEl) {
      mediaEl.pause?.();
      mediaEl.removeAttribute("src");
      mediaEl.load?.();
      mediaEl = null;
    }
    if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
    if (deskMediaUrl && releaseDeskMedia) {
      void Desk.releaseChatMedia([deskMediaUrl]).catch(() => {});
    }
    deskMediaUrl = null;
    releaseDeskMedia = false;
    mediaBlob = undefined;
  };

  const loadMedia = async () => {
    if (disposed) return;
    const seq = ++loadSeq;
    abort.abort();
    abort = new AbortController();
    cleanupMedia();
    broken = false;
    if (isVideo && Boolean((globalThis as { herdrupInlineVideoUnsafe?: unknown }).herdrupInlineVideoUnsafe)) {
      broken = true;
      renderMessageState(root, "", "Loading video…");
      notify();
      let reason: unknown = null;
      try {
        const { size } = await getChatFileSource().stat(file, abort.signal);
        if (size > SAVE_SIZE_LIMIT) reason = new FileSizeLimitError(SAVE_SIZE_LIMIT, size);
      } catch (err) {
        if (!isRangeUnsupportedError(err)) reason = err;
      }
      if (disposed || seq !== loadSeq) return;
      const onRetry = reason ? () => { void loadMedia(); } : undefined;
      renderViewerError(root, "This video cannot be played in this window. You can still save it.", reason, { onRetry, onSave, onShare });
      notify();
      return;
    }
    renderMessageState(root, "", isVideo ? "Loading video…" : "Loading audio…");
    notify();

    try {
      const resource = await loadMediaResource(file, abort.signal);
      if (disposed || seq !== loadSeq) {
        if (resource.kind === "url" && resource.releaseOnDispose) {
          void Desk.releaseChatMedia([resource.url]).catch(() => {});
        }
        return;
      }

      const stage = el("div", "cf-media-stage");
      const media = document.createElement(isVideo ? "video" : "audio");
      media.className = isVideo ? "cf-video-el" : "cf-audio-el";
      media.controls = true;
      media.autoplay = false;
      media.preload = "metadata";
      media.setAttribute("aria-label", file.title || file.path);
      if (isVideo) {
        (media as HTMLVideoElement).playsInline = true;
      }
      media.addEventListener("error", () => {
        if (!disposed && seq === loadSeq) {
          broken = true;
          renderViewerError(root, `${mediaErrorMessage(media.error?.code)} You can still save it.`, null, { onRetry: () => { void loadMedia(); }, onSave, onShare });
          notify();
        }
      });

      if (resource.kind === "url") {
        deskMediaUrl = resource.url;
        releaseDeskMedia = resource.releaseOnDispose;
        media.src = resource.url;
      } else {
        mediaBlob = resource.blob;
        blobUrl = URL.createObjectURL(resource.blob);
        media.src = blobUrl;
      }

      mediaEl = media;
      if (isVideo) {
        stage.append(media);
      } else {
        const card = el("div", "cf-audio-card");
        card.append(el("p", "cf-audio-title", file.title || file.path));
        const sizeText = formatFileSize(resource.size || file.size);
        if (sizeText) card.append(el("span", "cf-audio-meta", sizeText));
        card.append(media);
        stage.append(card);
      }
      root.replaceChildren(stage);
      notify();
    } catch (err) {
      if (disposed || seq !== loadSeq) return;
      broken = true;
      renderViewerError(root, `This ${isVideo ? "video" : "audio"} file could not be opened. You can still save it.`, err, { onRetry: () => { void loadMedia(); }, onSave, onShare });
      notify();
    }
  };

  void loadMedia();

  return {
    element: root,
    controls,
    onControlsChanged(cb) { listeners.add(cb); },
    getData: () => mediaBlob,
    dispose() {
      disposed = true;
      abort.abort();
      cleanupMedia();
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
  let abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadSeq = 0;
  let loadedBytes: Uint8Array | undefined;
  let fontSize = 14;
  let pageEl: HTMLElement | null = null;
  const imageUrls: string[] = [];

  const revokeImages = () => {
    for (const u of imageUrls) URL.revokeObjectURL(u);
    imageUrls.length = 0;
  };

  const { onSave, onShare } = makeFileActions(root, file, () => loadedBytes);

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
    ...baseSaveControl(onSave),
  ]);

  const loadDocx = async () => {
    if (disposed) return;
    const seq = ++loadSeq;
    abort.abort();
    abort = new AbortController();
    revokeImages();
    broken = false;
    pageEl = null;
    renderMessageState(root, "", "Opening document…");
    notify();

    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed || seq !== loadSeq) return;
      loadedBytes = loaded.bytes;
      const parsed = await parseDocx(loaded.bytes);
      if (disposed || seq !== loadSeq) return;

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
        } else if (block.kind === "image") {
          flushList();
          const url = URL.createObjectURL(new Blob([toBlobPart(block.bytes)], { type: block.mime }));
          imageUrls.push(url);
          const img = el("img", "cf-doc-img");
          img.src = url;
          img.alt = block.alt || "Embedded image";
          img.style.maxWidth = "100%";
          img.style.height = "auto";
          page.append(img);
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
    } catch (err) {
      if (disposed || seq !== loadSeq) return;
      broken = true;
      renderViewerError(root, "This Word document could not be opened. You can still save it.", err, { onRetry: () => { void loadDocx(); }, onSave, onShare });
      notify();
    }
  };

  void loadDocx();

  return {
    element: root,
    controls,
    onControlsChanged(cb) { listeners.add(cb); },
    getData: () => loadedBytes,
    dispose() {
      disposed = true;
      abort.abort();
      revokeImages();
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
  let abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadSeq = 0;
  let loadedBytes: Uint8Array | undefined;
  let slides: Awaited<ReturnType<typeof parsePptx>>["slides"] = [];
  let currentIndex = 0;
  let showNotes = false;

  const { onSave, onShare } = makeFileActions(root, file, () => loadedBytes);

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
    list.push(...baseSaveControl(onSave));
    return list;
  };

  const loadSlides = async () => {
    if (disposed) return;
    const seq = ++loadSeq;
    abort.abort();
    abort = new AbortController();
    broken = false;
    currentIndex = 0;
    renderMessageState(root, "", "Opening slides…");
    notify();

    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed || seq !== loadSeq) return;
      loadedBytes = loaded.bytes;
      const parsed = await parsePptx(loaded.bytes);
      if (disposed || seq !== loadSeq) return;
      slides = parsed.slides;
      root.replaceChildren(scroller);
      renderSlide();
      notify();
    } catch (err) {
      if (disposed || seq !== loadSeq) return;
      broken = true;
      renderViewerError(root, "These slides could not be opened. You can still save them.", err, { onRetry: () => { void loadSlides(); }, onSave, onShare });
      notify();
    }
  };

  void loadSlides();

  return {
    element: root,
    controls,
    onControlsChanged(cb) { listeners.add(cb); },
    getData: () => loadedBytes,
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

function createTextViewer(file: ChatFile): ChatFileViewer {
  const root = el("div", "cf-viewer cf-viewer--text");
  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };
  let abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadSeq = 0;
  let loadedBytes: Uint8Array | undefined;
  const preview = new ChatFilePreview();

  const { onSave, onShare } = makeFileActions(root, file, () => loadedBytes);

  const loadText = async () => {
    if (disposed) return;
    const seq = ++loadSeq;
    abort.abort();
    abort = new AbortController();
    broken = false;
    renderMessageState(root, "", "Loading file…");
    notify();

    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed || seq !== loadSeq) return;
      loadedBytes = loaded.bytes;
      preview.show(file.path, {
        name: file.title || file.path.slice(file.path.lastIndexOf("/") + 1),
        mime: loaded.mime || file.mime || "text/plain",
        size: loaded.size,
        dataBase64: toBase64(loaded.bytes),
      });
      root.replaceChildren(preview.controls, preview.element);
      notify();
    } catch (err) {
      if (disposed || seq !== loadSeq) return;
      broken = true;
      renderViewerError(root, "This file could not be opened. You can still save it.", err, { onRetry: () => { void loadText(); }, onSave, onShare });
      notify();
    }
  };

  void loadText();

  return {
    element: root,
    controls: () => (broken ? [] : baseSaveControl(onSave)),
    onControlsChanged(cb) { listeners.add(cb); },
    getData: () => loadedBytes,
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

/** For a file that can only be saved: whether it is there, and can be saved, is asked before anything is offered. */
function createSaveOnlyViewer(file: ChatFile, cls: string, title: string, message: (size: number) => string): ChatFileViewer {
  const root = el("div", `cf-viewer ${cls}`);
  const abort = new AbortController();
  let loadSeq = 0;
  // Nothing of the file is shown, so each Save reads what is there now: the agent may have written it anew.
  const { onSave, onShare } = makeFileActions(root, file, () => undefined);

  const load = async () => {
    const seq = ++loadSeq;
    renderMessageState(root, "", "Opening file…");
    try {
      const found = await findChatFile(file, abort.signal);
      if (abort.signal.aborted || seq !== loadSeq) return;
      if (found.size > SAVE_SIZE_LIMIT) throw new FileSizeLimitError(SAVE_SIZE_LIMIT, found.size);
      renderMessageState(root, title, message(found.size), onSave, onShare);
    } catch (err) {
      if (abort.signal.aborted || seq !== loadSeq) return;
      renderViewerError(root, "This file could not be opened. You can still save it.", err, { onRetry: () => { void load(); }, onSave, onShare });
    }
  };
  void load();

  return {
    element: root,
    controls: () => [],
    onControlsChanged() {},
    dispose() { abort.abort(); root.replaceChildren(); },
  };
}

function createArchiveViewer(file: ChatFile): ChatFileViewer {
  if (!file.path.toLowerCase().endsWith(".zip") && file.mime !== "application/zip") {
    return createSaveOnlyViewer(file, "cf-viewer--archive", file.title || "Archive",
      () => "This archive cannot be previewed here. Save it to open it on your device.");
  }

  const root = el("div", "cf-viewer cf-viewer--archive");
  const listeners = new Set<() => void>();
  const notify = () => { for (const cb of listeners) cb(); };
  let abort = new AbortController();
  let disposed = false;
  let broken = false;
  let loadSeq = 0;
  let loadedBytes: Uint8Array | undefined;

  const { onSave, onShare } = makeFileActions(root, file, () => loadedBytes);

  const loadArchive = async () => {
    if (disposed) return;
    const seq = ++loadSeq;
    abort.abort();
    abort = new AbortController();
    broken = false;
    renderMessageState(root, "", "Reading archive…");
    notify();

    try {
      const loaded = await loadFileBytes(file, abort.signal);
      if (disposed || seq !== loadSeq) return;
      loadedBytes = loaded.bytes;
      const zip = openZip(loaded.bytes, { maxEntries: 2000, truncateEntries: true });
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
        if (zip.truncated) {
          const note = el("div", "cf-archive-row cf-archive-note");
          note.append(el("span", "cf-archive-name", `Showing first ${zip.entries.length.toLocaleString()} of ${zip.totalEntries.toLocaleString()} entries. Save to view all.`));
          list.append(note);
        }
        root.replaceChildren(list);
      }
      notify();
    } catch (err) {
      if (disposed || seq !== loadSeq) return;
      broken = true;
      renderViewerError(root, "This archive could not be opened. You can still save it.", err, { onRetry: () => { void loadArchive(); }, onSave, onShare });
      notify();
    }
  };

  void loadArchive();

  return {
    element: root,
    controls: () => (broken ? [] : baseSaveControl(onSave)),
    onControlsChanged(cb) { listeners.add(cb); },
    getData: () => loadedBytes,
    dispose() {
      disposed = true;
      abort.abort();
      listeners.clear();
      root.replaceChildren();
    },
  };
}

function createFallbackViewer(file: ChatFile): ChatFileViewer {
  return createSaveOnlyViewer(file, "cf-viewer--other", file.title || "File",
    size => `${thisFile(size)} can't be viewed here. Save or share it to open it in another app.`);
}

function webPageFetcher(page: ChatFile): PageAssetFetcher {
  return {
    async readFile(fullPath, maxBytes) {
      if (fullPath === page.path) return loadFileBytes(page);
      const target = chatFileFromPath(fullPath, {
        hostId: page.hostId, paneId: page.paneId, viewToken: page.viewToken,
      });
      const source = getChatFileSource();
      return source.readAll
        ? source.readAll(target, maxBytes)
        : readFullViaRanges(source, target, maxBytes);
    },
  };
}

const openPageViewer = (file: ChatFile, options: InteractivePageViewerOptions): ChatFileViewer =>
  openInteractivePageViewer(file, {
    ...options,
    viewToken: options.viewToken || file.viewToken || getActiveChatFileToken() || file.paneId,
    webFetcher: options.webFetcher ?? (isMyGo() ? undefined : webPageFetcher),
  });

/** Says that the file opens until the agent's machine has told at which of its two paths it is, then
 *  gives it to `onFound`, unless it was closed meanwhile. */
export function locatingViewer(
  file: ChatFile,
  resolveFile: (path: string) => ChatFile | undefined,
  onFound: (file: ChatFile) => void,
): ChatFileViewer {
  const element = el("div");
  const closed = new AbortController();
  const failed = (err: unknown) => {
    if (closed.signal.aborted) return;
    element.className = "cf-viewer";
    renderViewerError(element, "This file could not be opened.", err, { onRetry: locate });
  };
  const locate = () => {
    element.className = "tool-empty";
    element.setAttribute("role", "status");
    element.replaceChildren(el("span", "", `Opening ${file.path.split("/").pop() || file.path}…`));
    void locateChatFile(file, resolveFile).then(found => {
      if (!found) failed(new Error(READ_ERRORS.notFound));
      else if (!closed.signal.aborted) onFound(found);
    }, failed);
  };
  locate();
  return { element, controls: () => [], onControlsChanged() {}, dispose: () => closed.abort() };
}

/** Runs a page inside a reply. With two possible paths it first asks where the file is, as the side panel does. */
export function openInlinePageViewer(
  file: ChatFile,
  options: Omit<InteractivePageViewerOptions, "inline"> & { resolveFile?: (path: string) => ChatFile | undefined } = {},
): ChatFileViewer {
  if (isSecretFilePath(file.path)) {
    const root = el("div", "cf-viewer cf-viewer--missing");
    renderMessageState(root, file.title || "File", "This file cannot be opened here.");
    return {
      element: root,
      controls: () => [],
      onControlsChanged() {},
      dispose() { root.replaceChildren(); },
    };
  }
  const { resolveFile, ...pageOptions } = options;
  if (!file.otherPath) return openPageViewer(file, { ...pageOptions, inline: true });
  let shown = locatingViewer(file, path => resolveFile?.(path), found => {
    const status = shown.element;
    shown = openInlinePageViewer(found, options);
    status.replaceWith(shown.element);
  });
  return {
    get element() { return shown.element; },
    controls: () => shown.controls(),
    onControlsChanged: cb => shown.onControlsChanged(cb),
    dispose: () => shown.dispose(),
  };
}

// ---- Public seam entry points ----

export function openViewer(file: ChatFile): ChatFileViewer {
  if (isSecretFilePath(file.path)) {
    const root = el("div", "cf-viewer cf-viewer--missing");
    renderMessageState(root, file.title || "File", "This file cannot be opened here.");
    return {
      element: root,
      controls: () => [],
      onControlsChanged() {},
      dispose() { root.replaceChildren(); },
    };
  }
  // `exists` is what the server last saw: the agent may have written the file since, so each viewer asks.
  switch (file.kind) {
    case "image": return createImageViewer(file);
    case "pdf": return createPdfViewer(file, renderViewerError, makeFileActions);
    case "sheet": return createSheetViewer(file);
    case "audio": return createMediaViewer(file, false);
    case "video": return createMediaViewer(file, true);
    case "document": return createDocxViewer(file);
    case "slides": return createSlidesViewer(file);
    case "page": return openPageViewer(file, {});
    case "text": return createTextViewer(file);
    case "archive": return createArchiveViewer(file);
    default: return createFallbackViewer(file);
  }
}

const THUMB_CSV_MAX_BYTES = 8 * 1024;
const THUMB_OFFICE_MAX_BYTES = 2 * 1024 * 1024;
const THUMB_CACHE_MAX = 64;
const THUMB_TABLE_MAX_ROWS = 5;
const THUMB_TABLE_MAX_COLS = 4;

export type ThumbPreviewData =
  | { kind: "sheet"; headers: string[]; rows: string[][] }
  | { kind: "doc"; heading: string; lines: string[] };

const thumbPreviewCache = new Map<string, ThumbPreviewData | null>();
const thumbCallbacks = new WeakMap<Element, () => void>();
let thumbObserver: IntersectionObserver | null = null;
let thumbQueue: Promise<void> = Promise.resolve();

export function clearThumbPreviewCache(): void {
  thumbPreviewCache.clear();
}

function putThumbCache(key: string, value: ThumbPreviewData | null): void {
  if (thumbPreviewCache.has(key)) thumbPreviewCache.delete(key);
  while (thumbPreviewCache.size >= THUMB_CACHE_MAX) {
    const oldest = thumbPreviewCache.keys().next().value;
    if (oldest === undefined) break;
    thumbPreviewCache.delete(oldest);
  }
  thumbPreviewCache.set(key, value);
}

function enqueueThumbWork(task: () => Promise<void>): void {
  thumbQueue = thumbQueue.then(task, task);
}

export function observeThumbVisible(target: HTMLElement, onVisible: () => void): void {
  if (typeof IntersectionObserver !== "function") return;
  if (!thumbObserver) {
    thumbObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const cb = thumbCallbacks.get(entry.target);
        if (cb) {
          thumbCallbacks.delete(entry.target);
          thumbObserver?.unobserve(entry.target);
          cb();
        }
      }
    }, { rootMargin: "100px" });
  }
  thumbCallbacks.set(target, onVisible);
  thumbObserver.observe(target);
}

async function readBoundedRanges(
  file: ChatFile,
  maxBytes: number,
  version: string,
  expectedSize: number,
): Promise<Uint8Array | null> {
  if (expectedSize <= 0 || expectedSize > maxBytes) return null;
  const cached = getCachedFileBytes(file);
  if (cached && cached.version && version && cached.version === version && cached.bytes.length <= maxBytes) return cached.bytes;
  const source = getChatFileSource();
  const parts: Uint8Array[] = [];
  let offset = 0;
  let ver = version;
  while (offset < expectedSize) {
    const want = Math.min(RANGE_CHUNK_BYTES, expectedSize - offset);
    const chunk = await source.readRange(file, offset, want, ver);
    if (chunk.size !== expectedSize || (ver && chunk.version && chunk.version !== ver)) throw new Error("file_changed");
    if (chunk.version) ver = chunk.version;
    if (!chunk.bytes.length || chunk.bytes.length > want) throw new Error("Incomplete file preview.");
    parts.push(chunk.bytes);
    offset += chunk.bytes.length;
    if (chunk.eof && offset < expectedSize) throw new Error("Incomplete file preview.");
  }
  if (parts.length === 1) return parts[0]!;
  const merged = new Uint8Array(offset);
  let pos = 0;
  for (const p of parts) {
    merged.set(p, pos);
    pos += p.length;
  }
  return merged;
}

/** Read errors reject for retry. A format we cannot preview stays cached until the file changes. */
export async function loadThumbPreview(file: ChatFile): Promise<ThumbPreviewData | null> {
  if (!file.exists) return null;
  if (file.kind !== "sheet" && file.kind !== "document" && file.kind !== "slides") return null;

  const source = getChatFileSource();
  const st = await source.stat(file);
  const version = st.version || `${st.size}:${file.namedAt}`;
  const key = `${file.hostId}\0${file.paneId}\0${file.path}\0${version}`;
  if (thumbPreviewCache.has(key)) return thumbPreviewCache.get(key) ?? null;

  const lower = file.path.toLowerCase();
  const mime = (st.mime || file.mime || "").toLowerCase();
  const office = file.kind === "sheet" ? lower.endsWith(".xlsx") || mime.includes("spreadsheetml")
    : file.kind === "document" ? lower.endsWith(".docx") || mime.includes("wordprocessingml")
    : lower.endsWith(".pptx") || mime.includes("presentationml");
  const bytes = office ? await readBoundedRanges(file, THUMB_OFFICE_MAX_BYTES, st.version, st.size) : null;
  const csv = !office && file.kind === "sheet" ? await source.readRange(file, 0, THUMB_CSV_MAX_BYTES, st.version) : null;

  let result: ThumbPreviewData | null = null;
  try {
    if (file.kind === "sheet") {
      let sheet: ParsedSheet | undefined;
      if (bytes) {
        [sheet] = await parseXlsx(bytes, { maxSheets: 1, maxRows: THUMB_TABLE_MAX_ROWS + 1, maxCols: THUMB_TABLE_MAX_COLS });
      } else if (csv?.bytes.length) {
        let text = new TextDecoder("utf-8").decode(csv.bytes);
        if (!csv.eof) {
          const lastNl = text.lastIndexOf("\n");
          if (lastNl > 0) text = text.slice(0, lastNl);
        }
        sheet = parseCsv(text, file.title || "Table", mime);
      }
      if (sheet && sheet.rows.length > 0) {
        const headers = (sheet.rows[0] ?? []).slice(0, THUMB_TABLE_MAX_COLS);
        const rows = sheet.rows.slice(1, 1 + THUMB_TABLE_MAX_ROWS).map(r => r.slice(0, THUMB_TABLE_MAX_COLS));
        if (headers.some(c => c.trim()) || rows.some(r => r.some(c => c.trim()))) {
          result = { kind: "sheet", headers, rows };
        }
      }
    } else if (bytes && file.kind === "document") {
      const parsed = await parseDocx(bytes, { maxBlocks: 8, includeImages: false });
      let heading = "";
      const lines: string[] = [];
      for (const block of parsed.blocks) {
        if (block.kind === "heading" || block.kind === "paragraph") {
          const text = block.runs.map(r => r.text).join("").trim();
          if (!text) continue;
          if (!heading) heading = text;
          else if (lines.length < 3) lines.push(text);
        } else if (block.kind === "table" && block.rows.length > 0 && lines.length < 3) {
          const first = block.rows[0]!.filter(Boolean).join(" · ");
          if (first) lines.push(first);
        }
      }
      if (heading || lines.length > 0) result = { kind: "doc", heading: heading || file.title, lines };
    } else if (bytes && file.kind === "slides") {
      const parsed = await parsePptx(bytes, { maxSlides: 1 });
      const slide = parsed.slides[0];
      if (slide) {
        const lines = slide.paragraphs.slice(0, 3);
        if (lines.length === 0 && slide.tables[0]?.[0]) {
          lines.push(slide.tables[0][0].filter(Boolean).join(" · "));
        }
        if (slide.title || lines.length > 0) {
          result = { kind: "doc", heading: slide.title || file.title, lines };
        }
      }
    }
  } catch {
    // Invalid or password-protected Office container: keep the generic tile.
  }

  putThumbCache(key, result);
  return result;
}

function renderThumbPreviewDom(data: ThumbPreviewData): HTMLElement {
  if (data.kind === "sheet") {
    const wrap = el("div", "cf-thumb-table-preview");
    const tbl = document.createElement("table");
    tbl.className = "cf-thumb-mini-table";
    const colCount = Math.max(data.headers.length, ...data.rows.map(r => r.length), 1);
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    for (let c = 0; c < colCount; c++) {
      htr.append(el("th", undefined, data.headers[c]?.trim() || colLetter(c)));
    }
    thead.append(htr);
    const tbody = document.createElement("tbody");
    for (const r of data.rows) {
      const tr = document.createElement("tr");
      for (let c = 0; c < colCount; c++) {
        tr.append(el("td", undefined, r[c] ?? ""));
      }
      tbody.append(tr);
    }
    tbl.append(thead, tbody);
    wrap.append(tbl);
    return wrap;
  }

  const wrap = el("div", "cf-thumb-doc-preview");
  if (data.heading) wrap.append(el("div", "cf-thumb-doc-heading", data.heading));
  for (const line of data.lines) {
    wrap.append(el("p", "cf-thumb-doc-text", line));
  }
  return wrap;
}

function thumbIconClass(kind: ChatFileKind): string {
  switch (kind) {
    case "page": return "ti-page";
    case "audio": return "ti-media";
    case "video": return "ti-video";
    case "image": return "ti-preview";
    case "archive": return "ti-archive";
    case "pdf": return "ti-pdf";
    case "sheet": return "ti-sheet";
    default: return "ti-document";
  }
}

function makeIconThumbGlyph(kind: ChatFileKind): HTMLElement {
  const icon = el("span", `tool-icon cf-thumb-icon ${thumbIconClass(kind)}`);
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

const failedPreviews = new WeakSet<Element>();

export function thumbnailFailed(box: Element | null): boolean {
  return box !== null && failedPreviews.has(box);
}

function markReadFailure(box: HTMLElement, error: unknown) {
  if (!(error instanceof FileSizeLimitError) && !fileAccessMessage(errorText(error))) failedPreviews.add(box);
}

function previewOfficeFile(box: HTMLElement, file: ChatFile) {
  observeThumbVisible(box, () => {
    enqueueThumbWork(async () => {
      if (!box.isConnected) return;
      const data = await loadThumbPreview(file).catch(err => markReadFailure(box, err));
      if (data && box.isConnected) box.replaceChildren(renderThumbPreviewDom(data));
    });
  });
}

const waitingPreviews = new WeakSet<Element>();

/** Whether this miniature will be read from the file once it is known at which of its two paths that is. */
export function thumbnailWaits(box: Element | null): boolean {
  return box !== null && waitingPreviews.has(box);
}

/** Build a lightweight miniature preview for a file (used in reply cards and the start page). */
export function thumbnail(file: ChatFile): HTMLElement {
  const box = el("div", `cf-thumb cf-thumb--${file.kind}`);
  const read = (start: () => void) => {
    if (file.otherPath) waitingPreviews.add(box);
    else if (file.exists) start();
  };

  if (file.kind === "pdf" || file.kind === "document" || file.kind === "slides") {
    box.className = `cf-thumb cf-thumb--${file.kind} cf-thumb--paper`;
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

    read(() => {
      if (file.kind !== "pdf") {
        previewOfficeFile(box, file);
        return;
      }
      const canvas = el("canvas", "cf-thumb-canvas");
      void renderPdfThumbnail(file, canvas).then(ok => {
        if (ok && box.isConnected) box.replaceChildren(canvas);
      }, err => markReadFailure(box, err));
    });
    return box;
  }

  if (file.kind === "sheet") {
    box.className = `cf-thumb cf-thumb--${file.kind} cf-thumb--paper`;
    const grid = el("div", "cf-thumb-sheet");
    for (let i = 0; i < 12; i++) {
      grid.append(el("span", i < 3 ? "cf-thumb-sheet-cell cf-thumb-sheet-cell--head" : "cf-thumb-sheet-cell"));
    }
    box.append(grid);
    read(() => previewOfficeFile(box, file));
    return box;
  }

  if (file.kind === "image") {
    box.className = `cf-thumb cf-thumb--${file.kind} cf-thumb--icon`;
    box.append(makeIconThumbGlyph("image"));
    read(() => {
      void loadFileBytes(file).then(loaded => {
        const img = el("img", "cf-thumb-img");
        img.alt = "";
        const fallbackClass = box.className;
        let url: string | undefined;
        img.onerror = () => {
          if (url) URL.revokeObjectURL(url);
          box.className = fallbackClass;
          box.replaceChildren(makeIconThumbGlyph("image"));
        };
        if (isSvgFile(file)) {
          const text = new TextDecoder("utf-8").decode(loaded.bytes);
          const vars = typeof document !== "undefined" && typeof getComputedStyle === "function"
            ? svgVariables(getComputedStyle(document.documentElement))
            : {};
          const cleaned = sanitizeSVG(text, vars);
          if (!cleaned) return;
          img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(cleaned.svg);
        } else {
          url = URL.createObjectURL(new Blob([toBlobPart(loaded.bytes)], { type: loaded.mime || file.mime || "image/png" }));
          img.onload = () => URL.revokeObjectURL(img.src);
          img.src = url;
        }
        box.className = `cf-thumb cf-thumb--${file.kind}`;
        box.replaceChildren(img);
      }, err => markReadFailure(box, err));
    });
    return box;
  }

  box.className = `cf-thumb cf-thumb--${file.kind} cf-thumb--icon`;
  box.append(makeIconThumbGlyph(file.kind));
  return box;
}
