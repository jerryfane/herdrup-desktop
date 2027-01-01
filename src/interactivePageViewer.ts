import { isMyGo } from "mygo-runtime";
import { Desk } from "./mygo";
import { webGuest } from "./platform";
import type { ChatFile, ChatFileViewer, ViewerControl } from "./chatFiles";
import { captureNativeCommentCrop, getActiveCommentSender } from "./chatFiles";
import { saveChatFile } from "./chatFileReader";
import { buildStaticHtmlPreview } from "./chatFilePreview";
import { FILE_MISSING, fileAccessMessage, READ_ERRORS } from "./chatFilePolicy";
import { errorText } from "./errors";
import { CommentOverlay } from "./commentOverlay";
import {
  DEFAULT_WEB_SANDBOX_URL,
  loadWebSandboxBundle,
  mountWebSandboxFrame,
  parsePageHostMessage,
  sameSandboxBundle,
  type PageAssetFetcher,
  type PageHostMessage,
  type SandboxBundle,
} from "./web/pageSandbox";
import "./interactivePageViewer.css";

export interface InteractivePageHandle {
  token: string;
  url: string;
  origin: string;
  entryPath: string;
  version: string;
}

export interface DesktopPageBridge {
  /** `asked`: the user asked for it, which alone opens a page again that was stopped for holding the app. */
  openInteractivePage(viewToken: string, filePath: string, asked: boolean): Promise<InteractivePageHandle>;
  resumeInteractivePage(viewToken: string, filePath: string, pageToken: string): Promise<InteractivePageHandle>;
  closeInteractivePage(token: string): Promise<void>;
}

function defaultDesktopBridge(): DesktopPageBridge {
  return {
    openInteractivePage: (viewToken, filePath, asked) => Desk.openInteractivePage(viewToken, filePath, asked),
    resumeInteractivePage: (viewToken, filePath, pageToken) => Desk.resumeInteractivePage(viewToken, filePath, pageToken),
    closeInteractivePage: (token) => Desk.closeInteractivePage(token),
  };
}

export interface InteractivePageViewerOptions {
  /** Active desktop view token for Desk.OpenInteractivePage. */
  viewToken?: string;
  /** Override desktop Go bridge (for tests). */
  desktopBridge?: DesktopPageBridge;
  /** Reads a page's files as the browser build does, for the file the viewer shows now. */
  webFetcher?: (page: ChatFile) => PageAssetFetcher;
  /** Override web sandbox loader URL (defaults to https://sandbox.herdrup.app/). */
  sandboxUrl?: string;
  /** Render compact inline mode inside a chat reply with bounded auto-height. */
  inline?: boolean;
  /** Maximum height in pixels for inline mode (e.g. ~60% of the chat viewport height). */
  maxInlineHeight?: () => number;
  /** Called whenever inline mode updates its rendered height so the chat can keep scroll place. */
  onHeightChange?: (height: number) => void;
  /** Heartbeat silence threshold in ms before surfacing the unresponsive banner (0 disables). */
  runawayTimeoutMs?: number;
  /** Callback for validated page-to-app messages. */
  onPageMessage?: (msg: PageHostMessage) => void;
}

const DEFAULT_RUNAWAY_TIMEOUT_MS = 12_000;
/** Enough to see that a page is there when it has nothing to show. */
const INLINE_MIN_HEIGHT_PX = 40;
const INLINE_LEAST_MAX_HEIGHT_PX = 120;
/** How long a page must want to be smaller before it is: one that loads does not jump. Doubles with every time,
 *  so that a page that moves by itself (slides, an animation) does not move its frame forever. */
const INLINE_SHRINK_DELAY_MS = 200;
const INLINE_SHRINK_LONGEST_DELAY_MS = 60_000;
/** The same while the user is in the page: what gets smaller then is mostly a fold or a tab they closed. */
const INLINE_SHRINK_LONGEST_DELAY_IN_USE_MS = 2000;
/** The least time between two steps up, so that a page that opens slowly does not take one per frame. Doubles
 *  up to the second value while the page keeps growing. */
const INLINE_GROW_PAUSE_MS = 500;
const INLINE_GROW_LONGEST_PAUSE_MS = 4000;
/** What a page says this soon after a step is its answer to it, even where an older sandbox does not say so. */
const INLINE_ANSWER_MS = 250;
/** What it says this soon may be one: a page can follow its frame slowly (a script, a CSS transition). */
const INLINE_FOLLOW_MS = 1000;
/** A page that moved by the same share of this many steps in a row follows its frame. One step less is not enough:
 *  equal rows that load, and a fold that is opened and closed again, can look the same for a while. */
const INLINE_FOLLOWS_AFTER_STEPS = 4;
const INLINE_DEFAULT_HEIGHT_PX = 200;
const INLINE_FALLBACK_MAX_HEIGHT_PX = 540;

/**
 * Implements the ChatFileViewer seam (SPEC-step2 section 3) for interactive agent
 * HTML pages (`kind === "page"`). Static Gram HTML stays on src/chatFilePreview.ts.
 */
export function openInteractivePageViewer(
  file: ChatFile,
  options: InteractivePageViewerOptions = {}
): ChatFileViewer {
  const root = document.createElement("div");
  root.className = options.inline ? "ipv-root ipv-root--inline" : "ipv-root";

  const stage = document.createElement("div");
  stage.className = "ipv-stage";

  const viewport = document.createElement("div");
  viewport.className = "ipv-viewport";
  stage.append(viewport);

  const banner = document.createElement("div");
  banner.className = "ipv-banner";
  banner.setAttribute("role", "status");
  banner.hidden = true;

  const bannerText = document.createElement("span");
  bannerText.className = "ipv-banner-text";
  const bannerSave = document.createElement("button");
  bannerSave.type = "button";
  bannerSave.className = "ipv-banner-btn";
  bannerSave.textContent = "Save";
  bannerSave.hidden = true;
  const bannerReload = document.createElement("button");
  bannerReload.type = "button";
  bannerReload.className = "ipv-banner-btn";
  bannerReload.textContent = "Reload";
  banner.append(bannerText, bannerSave, bannerReload);

  root.append(banner, stage);

  const listeners = new Set<() => void>();
  const notifyControls = () => {
    for (const cb of listeners) cb();
  };

  let disposed = false;
  let phoneWidth = false;
  const PHONE_WIDTH_HIDE_PX = 430;
  const measureNarrowPanel = (): boolean => {
    const w = root.clientWidth || viewport.clientWidth;
    if (w > 0) return w <= PHONE_WIDTH_HIDE_PX;
    if (typeof window !== "undefined" && window.innerWidth > 0) {
      return window.innerWidth <= PHONE_WIDTH_HIDE_PX;
    }
    return false;
  };
  let narrowPanel = measureNarrowPanel();
  let stopped = false;
  let accessDenied = false;
  /** The last load found no file: only another try is offered. */
  let missing = false;
  let loading = false;
  let loadSeq = 0;
  let suspended = false;
  /** The page crashed or stopped answering, and has not answered since. */
  let failed = false;
  let viewToken = options.viewToken ?? file.paneId;
  let activeToken = "";
  let activeVersion = "";
  let activeFrame: HTMLIFrameElement | null = null;
  let staticFallbackEl: HTMLElement | null = null;
  let hasReportedAlive = false;
  /** The height last given to the inline frame, before and after the limits. */
  let inlineHeight = INLINE_DEFAULT_HEIGHT_PX;
  let appliedInlineHeight = 0;
  /** When the frame last got another height, and whether the page has yet to say that it fits. */
  let steppedAt = -Infinity;
  let awaitingFit = false;
  /** fitInline: the height before the last steps down. */
  let heightBeforeShrink = 0;
  /** fitInline: how tall the page was at the last step. The frame is taller when the page got its earlier height back. */
  let steppedFor = INLINE_DEFAULT_HEIGHT_PX;
  /** fitInline: the frame's last step in px (0 once the page has changed by itself), how far the page moved per px
   *  of the step before, and how many times in a row that was the same. */
  let lastStep = 0;
  let lastShare = 0;
  let sameShares = 0;
  let shrinkDelay = INLINE_SHRINK_DELAY_MS;
  let growPause = INLINE_GROW_PAUSE_MS;
  /** fitInline: the tallest the page has been while a step up waits. */
  let growTo = 0;
  let fitTimer: ReturnType<typeof setTimeout> | null = null;
  let lastBundle: SandboxBundle | null = null;
  let webDispose: (() => void) | null = null;
  let desktopMessageListener: ((ev: MessageEvent) => void) | null = null;
  let runawayTimer: ReturnType<typeof setTimeout> | null = null;

  const commentOverlay = new CommentOverlay({
    kind: "page",
    container: viewport,
    filePath: file.path,
    getIframe: () => activeFrame,
    getExpectedOrigin: () => "null",
    captureCrop: captureNativeCommentCrop,
    onSend: async (msg, attachments) => {
      await getActiveCommentSender()?.(msg, attachments);
    },
    onStateChange: notifyControls,
  });

  const useWebSandbox = Boolean(options.webFetcher) || (!options.desktopBridge && (webGuest || !isMyGo()));
  const bridge = options.desktopBridge ?? defaultDesktopBridge();
  const runawayTimeoutMs = options.runawayTimeoutMs ?? DEFAULT_RUNAWAY_TIMEOUT_MS;

  function resolveMaxInlineHeight(): number {
    const custom = options.maxInlineHeight?.();
    if (typeof custom === "number" && Number.isFinite(custom) && custom > 0) {
      return Math.max(INLINE_LEAST_MAX_HEIGHT_PX, Math.round(custom));
    }
    const winH = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 0;
    if (winH > 0) return Math.max(INLINE_LEAST_MAX_HEIGHT_PX, Math.round(winH * 0.6));
    return INLINE_FALLBACK_MAX_HEIGHT_PX;
  }

  function clampInline(rawHeight: number): number {
    return Math.max(INLINE_MIN_HEIGHT_PX, Math.min(resolveMaxInlineHeight(), Math.round(rawHeight)));
  }

  function applyInlineHeight(rawHeight: number) {
    if (!options.inline || !activeFrame) return;
    inlineHeight = rawHeight;
    const clamped = clampInline(rawHeight);
    const px = `${clamped}px`;
    if (clamped === appliedInlineHeight && activeFrame.style.height === px) return;
    if (appliedInlineHeight) {
      lastStep = clamped - appliedInlineHeight;
      steppedAt = performance.now();
      awaitingFit = true;
    }
    appliedInlineHeight = clamped;
    activeFrame.style.height = px;
    options.onHeightChange?.(clamped);
  }

  function resetFit() {
    if (fitTimer !== null) clearTimeout(fitTimer);
    fitTimer = null;
    steppedAt = -Infinity;
    awaitingFit = false;
    heightBeforeShrink = 0;
    lastStep = 0;
    lastShare = 0;
    sameShares = 0;
    shrinkDelay = INLINE_SHRINK_DELAY_MS;
    growPause = INLINE_GROW_PAUSE_MS;
    growTo = 0;
  }

  /** How many times in a row the page will have moved by the same share of its frame's last step, if it is this
   *  tall now. What loads, and what a user opens, does not do that; a page that follows its frame does nothing else. */
  function countSameShares(content: number): number {
    const moved = content - steppedFor;
    return moved && lastStep && Math.abs(moved - lastShare * lastStep) <= Math.max(2, Math.abs(moved) / 20) ? sameShares + 1 : 0;
  }

  function stepInline(content: number, height = content) {
    sameShares = countSameShares(content);
    // The first of a row is kept: the steps after it can be small, and their share is mostly rounding.
    if (!sameShares) lastShare = (content - steppedFor) / lastStep;
    steppedFor = content;
    applyInlineHeight(height);
  }

  /** Gives the frame the page's real height. A page may take its height from the frame (50vh, another
   *  layout in a low frame), so every step is a trial, and what the page says next is its answer: one that
   *  moves at once with a smaller frame, or by the same share of every step, follows its frame. It stays as
   *  tall as it was, or as it got. Until that is sure, a step is only put off: nothing else would bring the
   *  page's last change to the frame. */
  function fitInline(content: number, resized: boolean) {
    if (!options.inline || !activeFrame) return;
    const sinceStep = performance.now() - steppedAt;
    const answer = resized || (awaitingFit && sinceStep < INLINE_ANSWER_MS);
    const maybeAnswer = answer || sinceStep < INLINE_FOLLOW_MS;
    if (!maybeAnswer) {
      heightBeforeShrink = 0;
      lastStep = 0;
    }
    if (growTo) {
      // A step up is waiting already.
      growTo = Math.max(growTo, content);
      return;
    }
    if (fitTimer !== null) clearTimeout(fitTimer);
    fitTimer = null;
    const step = clampInline(heightBeforeShrink) - appliedInlineHeight;
    const restored = heightBeforeShrink > 0 && step <= 0;
    // Less than a twentieth of the step is rounding, or a margin in vh.
    const movedAlong = answer && Math.abs(content - inlineHeight) > Math.max(1, step / 20);
    const alike = countSameShares(content);
    if (step > 0 && (movedAlong || (content < inlineHeight && alike >= 2))) {
      heightBeforeShrink = Math.max(content, heightBeforeShrink);
      stepInline(content, heightBeforeShrink);
      if (!movedAlong) sameShares++; // moving back by that share as well is the proof
      return;
    }
    const change = clampInline(content) - appliedInlineHeight;
    if (!change) {
      awaitingFit = false;
    } else if (change > 0) {
      growTo = content;
      const grow = () => {
        const height = growTo;
        fitTimer = null;
        growTo = 0;
        // After a step down there is always one up: the page would stay cut off.
        const grownAlike = lastStep > 0 ? countSameShares(height) : 0;
        if (grownAlike >= INLINE_FOLLOWS_AFTER_STEPS) return;
        heightBeforeShrink = 0;
        // The last test is half a step: only a page that follows its frame grows by half as much too, rows do not.
        stepInline(height, grownAlike === INLINE_FOLLOWS_AFTER_STEPS - 1 ? (inlineHeight + height) / 2 : height);
      };
      const wait = growPause - sinceStep;
      growPause = maybeAnswer || wait > 0 ? Math.min(INLINE_GROW_LONGEST_PAUSE_MS, growPause * 2) : INLINE_GROW_PAUSE_MS;
      if (wait > 0) fitTimer = setTimeout(grow, wait);
      else grow();
    } else if (alike < (restored && answer ? 1 : INLINE_FOLLOWS_AFTER_STEPS)) {
      const longest = document.activeElement === activeFrame ? INLINE_SHRINK_LONGEST_DELAY_IN_USE_MS : INLINE_SHRINK_LONGEST_DELAY_MS;
      shrinkDelay = Math.min(longest, shrinkDelay);
      fitTimer = setTimeout(() => {
        fitTimer = null;
        shrinkDelay *= 2;
        heightBeforeShrink ||= inlineHeight;
        stepInline(content);
      }, restored || alike >= 2 ? Math.max(INLINE_FOLLOW_MS, shrinkDelay) : shrinkDelay);
    }
  }

  function clearRunawayTimer() {
    if (runawayTimer !== null) {
      clearTimeout(runawayTimer);
      runawayTimer = null;
    }
  }

  function armRunawayTimer() {
    clearRunawayTimer();
    if (disposed || stopped || suspended || runawayTimeoutMs <= 0) return;
    runawayTimer = setTimeout(() => {
      if (disposed || stopped) return;
      if (useWebSandbox && !hasReportedAlive) {
        showUnavailableFallback("This page could not load here.");
      } else {
        failed = true;
        showBanner(
          hasReportedAlive ? "This page stopped responding." : "This page could not load here.",
          { showSave: true },
        );
      }
    }, runawayTimeoutMs);
  }

  function showUnavailableFallback(message: string) {
    if (disposed || stopped || hasReportedAlive) return;
    teardownFrame();
    showBanner(message, { showSave: true });
    if (lastBundle) {
      try {
        staticFallbackEl = buildStaticHtmlPreview(lastBundle.html);
        viewport.append(staticFallbackEl);
      } catch {
        // Static preview is best-effort; Reload and Save remain visible in the banner.
      }
    }
  }

  function showBanner(message: string, opts?: { showSave?: boolean }) {
    bannerText.textContent = message;
    bannerSave.hidden = !opts?.showSave;
    banner.hidden = false;
  }

  function hideBanner() {
    banner.hidden = true;
    bannerSave.hidden = true;
    bannerText.textContent = "";
  }

  function teardownFrame() {
    clearRunawayTimer();
    resetFit();
    appliedInlineHeight = 0;
    if (webDispose) {
      webDispose();
      webDispose = null;
    }
    if (desktopMessageListener) {
      window.removeEventListener("message", desktopMessageListener);
      desktopMessageListener = null;
    }
    if (activeFrame) {
      activeFrame.src = "about:blank";
      activeFrame.remove();
      activeFrame = null;
    }
    if (staticFallbackEl) {
      staticFallbackEl.remove();
      staticFallbackEl = null;
    }
    if (activeToken) {
      const tok = activeToken;
      activeToken = "";
      void bridge.closeInteractivePage(tok).catch(() => {});
    }
  }

  function handlePageMessage(msg: PageHostMessage) {
    if (disposed || stopped) return;
    if (msg.type === "alive") {
      hasReportedAlive = true;
      failed = false;
      armRunawayTimer();
      hideBanner();
    } else if (msg.type === "height") {
      hasReportedAlive = true;
      armRunawayTimer();
      fitInline(msg.content ?? msg.height, msg.resized === true);
    } else if (msg.type === "crashed") {
      clearRunawayTimer();
      failed = true;
      showBanner("This page ran into a problem and stopped.", { showSave: true });
    }
    options.onPageMessage?.(msg);
  }

  async function loadPage(asked = false) {
    if (disposed || accessDenied) return;
    const seq = ++loadSeq;
    teardownFrame();
    hasReportedAlive = false;
    failed = false;
    missing = false;
    lastBundle = null;
    stopped = false;
    loading = true;
    hideBanner();
    notifyControls();

    try {
      if (useWebSandbox) {
        if (!options.webFetcher) {
          showBanner("This page could not be loaded in the browser.", { showSave: true });
          loading = false;
          notifyControls();
          return;
        }
        const bundle = await loadWebSandboxBundle(file.path, options.webFetcher(file));
        if (disposed || stopped || seq !== loadSeq) return;
        lastBundle = bundle;
        const mounted = mountWebSandboxFrame({
          sandboxUrl: options.sandboxUrl ?? DEFAULT_WEB_SANDBOX_URL,
          bundle,
          onMessage: handlePageMessage,
          onBlocked: () => showUnavailableFallback("This page could not load here."),
        });
        activeFrame = mounted.iframe;
        webDispose = mounted.dispose;
        applyInlineHeight(INLINE_DEFAULT_HEIGHT_PX);
        viewport.append(activeFrame);
        armRunawayTimer();
      } else {
        const handle = await bridge.openInteractivePage(viewToken, file.path, asked);
        if (disposed || stopped || seq !== loadSeq) {
          void bridge.closeInteractivePage(handle.token).catch(() => {});
          return;
        }
        activeToken = handle.token;
        activeVersion = handle.version;
        const iframe = document.createElement("iframe");
        iframe.className = "ipv-frame";
        iframe.title = file.title || "Interactive page";
        // Opaque origin: scripts only, no same-origin, no popups, no forms.
        iframe.setAttribute("sandbox", "allow-scripts");
        iframe.referrerPolicy = "no-referrer";

        desktopMessageListener = (event: MessageEvent) => {
          if (disposed || stopped) return;
          if (event.source !== iframe.contentWindow) return;
          if (event.origin !== "null") return;
          const parsed = parsePageHostMessage(event.data);
          if (parsed) handlePageMessage(parsed);
        };
        window.addEventListener("message", desktopMessageListener);

        iframe.src = handle.url;
        activeFrame = iframe;
        applyInlineHeight(INLINE_DEFAULT_HEIGHT_PX);
        viewport.append(iframe);
        armRunawayTimer();
      }
    } catch (err) {
      if (!disposed && seq === loadSeq) {
        const blocked = fileAccessMessage(errorText(err));
        if (blocked) {
          accessDenied = true;
          commentOverlay.setActive(false);
          bannerReload.hidden = true;
          showBanner(blocked);
          return;
        }
        if (errorText(err) === READ_ERRORS.notFound) {
          missing = true;
          commentOverlay.setActive(false);
          showBanner(FILE_MISSING);
          return;
        }
        const raw = err instanceof Error ? err.message.trim() : "";
        const msg = raw && raw.length <= 160 && !raw.includes("\n")
          ? raw
          : "This page could not be opened.";
        showBanner(msg, { showSave: true });
      }
    } finally {
      if (seq === loadSeq) {
        loading = false;
        if (!disposed) notifyControls();
      }
    }
  }

  /** Gives the page that ran on its file access back; loads it again if its file, or another file
   *  it was made from, has changed or its file can't be read (which then says why). */
  async function resumePage() {
    const seq = ++loadSeq;
    let same = false;
    try {
      if (useWebSandbox) {
        const running = lastBundle, next = options.webFetcher && await loadWebSandboxBundle(file.path, options.webFetcher(file));
        same = Boolean(running && next && sameSandboxBundle(running, next));
      } else {
        const token = activeToken;
        same = (await bridge.resumeInteractivePage(viewToken, file.path, token)).version === activeVersion;
        // The page ended meanwhile: its access was closed before this gave it back.
        if (activeToken !== token) void bridge.closeInteractivePage(token).catch(() => {});
      }
    } catch {
      // Loading it again says what is wrong.
    }
    if (disposed || stopped || suspended || seq !== loadSeq) return;
    if (same && !failed) armRunawayTimer();
    else void loadPage();
  }

  function stopPage() {
    if (disposed) return;
    ++loadSeq;
    stopped = true;
    loading = false;
    teardownFrame();
    showBanner("Page stopped.");
    notifyControls();
  }

  function toggleWidth() {
    if (disposed) return;
    phoneWidth = !phoneWidth;
    viewport.classList.toggle("ipv-viewport--phone", phoneWidth);
    notifyControls();
  }

  bannerSave.onclick = () => {
    void saveChatFile(file).catch(err => {
      if (!disposed) showBanner(`Save failed: ${errorText(err)}`, { showSave: true });
    });
  };

  bannerReload.onclick = () => {
    void loadPage(true);
  };

  const syncNarrowPanel = () => {
    if (disposed) return;
    if (options.inline && activeFrame) {
      applyInlineHeight(inlineHeight);
    }
    const next = measureNarrowPanel();
    if (next === narrowPanel) return;
    narrowPanel = next;
    if (narrowPanel && phoneWidth) {
      phoneWidth = false;
      viewport.classList.remove("ipv-viewport--phone");
    }
    notifyControls();
  };

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => syncNarrowPanel());
    resizeObserver.observe(root);
  }
  const onWindowResize = () => syncNarrowPanel();
  if (typeof window !== "undefined") {
    window.addEventListener("resize", onWindowResize);
  }

  void loadPage(Boolean(options.inline));

  return {
    element: root,
    controls(): ViewerControl[] {
      if (accessDenied || missing) return [];
      const list: ViewerControl[] = [];
      if (!narrowPanel) {
        list.push({
          id: "width",
          label: phoneWidth ? "Desktop width" : "Phone width",
          icon: phoneWidth ? "desktopcomputer" : "iphone",
          value: phoneWidth ? "phone" : "desktop",
          run: toggleWidth,
        });
      }
      list.push(
        {
          id: "reload",
          label: "Reload",
          icon: "arrow.clockwise",
          disabled: loading,
          run: () => {
            void loadPage(true);
          },
        },
        {
          id: "stop",
          label: "Stop",
          icon: "stop.circle",
          disabled: stopped,
          run: stopPage,
        },
        {
          id: "comment",
          label: "Comment",
          icon: "comment",
          value: commentOverlay.isActive() ? "on" : "off",
          run: () => {
            commentOverlay.toggle();
          },
        },
      );
      return list;
    },
    onControlsChanged(cb: () => void) {
      listeners.add(cb);
    },
    suspend() {
      if (disposed || stopped || loading || !activeFrame || failed) return false;
      suspended = true;
      ++loadSeq;
      clearRunawayTimer();
      commentOverlay.setActive(false);
      listeners.clear();
      return true;
    },
    resume(next: ChatFile) {
      if (disposed || !suspended) return;
      suspended = false;
      file = next;
      viewToken = next.viewToken || next.paneId;
      void resumePage();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      ++loadSeq;
      resizeObserver?.disconnect();
      resizeObserver = null;
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", onWindowResize);
      }
      commentOverlay.dispose();
      listeners.clear();
      teardownFrame();
      root.remove();
    },
  };
}
