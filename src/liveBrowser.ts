// Step 4 Live Browser tab (herdrup-desktop#1403) + Comment Mode (#1404).
//
// Narrow seam to the side panel (SPEC-step2.md):
//   openSiteTab(paneId, hostId, siteId?) -> ChatFileViewer
//
// Visual reference: v2-W.png. Tokens only (src/tokens.css).

import { isMyGo } from "mygo-runtime";
import { CommentOverlay } from "./commentOverlay";
import { Desk, events } from "./mygo";
import { isAndroidApp } from "./platform";
import { SiteHistory, normalizeSitePath } from "./siteHistory";
import { subscribeSiteList } from "./siteWatch";
import type {
  AgentOpenedNotice,
  ChatFileViewer,
  NativeBrowserHandle,
  NativeBrowserRect,
  NativeBrowserState,
  RuntimePlatformKind,
  SiteBrowserBackend,
  SiteInfo,
  SiteTabHandle,
  ViewerControl,
} from "./siteApiTypes";
import "./liveBrowser.css";

export type { ChatFileViewer, ViewerControl, SiteInfo, SiteBrowserBackend };

export interface OpenSiteTabOptions {
  backend?: SiteBrowserBackend;
  agentOpened?: AgentOpenedNotice;
  initialUrl?: string;
  /** The user answered the agent's request for `initialUrl`, or it needed no answer. */
  onAgentAnswered?: (open: boolean) => void;
  /** The site now shown: a public one's host, or null and the local one's port and id. */
  onSiteChanged?: (host: string | null, port?: number, siteId?: string) => void;
  /** When hosted inside ChatTools, let the host floatBar render viewer controls instead of duplicating the pill. */
  embedControlsInHost?: boolean;
  onSendComment?: (message: string, attachments: { name: string; blob: Blob }[]) => Promise<void> | void;
}

const WEB_URL_RE = /^https?:\/\/[^/\s]/i;
/** An address typed without http://: a host, and maybe a port and a path. */
const BARE_ADDRESS_RE = /^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d+)?(?:[/?#].*)?$/i;
/** The computer an address is opened on, as URL writes its host. The one list of its names. */
const LOOPBACK_HOST_RE = /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)\])\.?$/;
/** A named site on that computer. Sites are opened by port alone, so its name would get lost. */
const NAMED_LOCAL_HOST_RE = /\.localhost\.?$/;

/** The web app cannot reach the agent's computer, so a site there needs the desktop or mobile app. */
export const sitesNeedApp = (): boolean => !isMyGo();

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function buildToolbarIcon(id: string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "lb-glyph");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const add = (tag: string, attrs: Record<string, string>) => {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    svg.append(n);
  };

  if (id === "back") {
    add("path", { d: "M10 3.5 L5.5 8 L10 12.5" });
  } else if (id === "forward") {
    add("path", { d: "M6 3.5 L10.5 8 L6 12.5" });
  } else if (id === "reload") {
    add("path", { d: "M13 8a5 5 0 1 1-1.4-3.5" });
    add("path", { d: "M13 3.2v3.3H9.7" });
  } else if (id === "outside") {
    add("path", { d: "M4 12L12 4M5 4h7v7" });
  } else if (id === "width") {
    add("rect", { x: "4.5", y: "2", width: "7", height: "12", rx: "1.5" });
    add("line", { x1: "7.2", y1: "11.8", x2: "8.8", y2: "11.8" });
  } else {
    add("path", { d: "M3 4.2A1.7 1.7 0 0 1 4.7 2.5h6.6A1.7 1.7 0 0 1 13 4.2v4.6a1.7 1.7 0 0 1-1.7 1.7H7l-3 2.5v-2.5H4.7A1.7 1.7 0 0 1 3 8.8Z" });
    add("circle", { cx: "6", cy: "6.5", r: "0.6", fill: "currentColor", stroke: "none" });
    add("circle", { cx: "8", cy: "6.5", r: "0.6", fill: "currentColor", stroke: "none" });
    add("circle", { cx: "10", cy: "6.5", r: "0.6", fill: "currentColor", stroke: "none" });
  }
  return svg;
}

/** Parses user address input into a safe navigation intent. */
export function parseAddressInput(
  raw: string,
):
  | { kind: "localhost_port"; port: number; path: string }
  | { kind: "relative"; path: string }
  | { kind: "public"; url: string }
  | { kind: "invalid"; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "invalid", reason: "Enter a localhost port or website address." };
  if (/^(?:javascript|file|data|vbscript):/i.test(trimmed)) {
    return { kind: "invalid", reason: "Only http and https addresses are allowed." };
  }
  if (trimmed.startsWith("/")) {
    return { kind: "relative", path: trimmed };
  }
  const typedScheme = WEB_URL_RE.test(trimmed);
  if (typedScheme || BARE_ADDRESS_RE.test(trimmed)) {
    const address = typedScheme ? trimmed : `http://${trimmed}`;
    const url = URL.canParse(address) ? new URL(address) : undefined;
    if (!url || url.port === "0") {
      return { kind: "invalid", reason: "This address is not valid. A port must be between 1 and 65535." };
    }
    const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    if (NAMED_LOCAL_HOST_RE.test(url.hostname)) {
      return { kind: "invalid", reason: `Sites with their own name, like ${url.hostname}, can’t be shown here. localhost:${port} opens the main site on that port.` };
    }
    if (LOOPBACK_HOST_RE.test(url.hostname)) {
      return { kind: "localhost_port", port, path: url.pathname + url.search + url.hash };
    }
    if (typedScheme) return { kind: "public", url: trimmed };
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(trimmed)) {
    return { kind: "public", url: `https://${trimmed}` };
  }
  return { kind: "invalid", reason: "Enter localhost:PORT, a /path, or an https:// address." };
}

function decodeBase64Png(b64: string): Blob | null {
  if (!b64) return null;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: "image/png" });
}

function createDefaultBackend(): SiteBrowserBackend {
  const isNative = isMyGo();
  const platformKind: RuntimePlatformKind = sitesNeedApp()
    ? "web"
    : isAndroidApp()
      ? "android"
      : "desktop";

  return {
    platform: () => platformKind,
    async listSites(tokenOrPaneId: string) {
      if (isNative) {
        return (await Desk.siteList(tokenOrPaneId)) as unknown as Awaited<ReturnType<SiteBrowserBackend["listSites"]>>;
      }
      return { type: "sites", sites: [], revision: 0 };
    },
    async openPort(tokenOrPaneId: string, port: number) {
      if (isNative) {
        return (await Desk.siteOpenPort(tokenOrPaneId, port)) as unknown as Awaited<ReturnType<SiteBrowserBackend["openPort"]>>;
      }
      throw new Error("Local port access requires the Herdrup desktop or mobile app.");
    },
    async openTab(tokenOrPaneId: string, siteId: string, port: number, appOrigin: string, asked: boolean) {
      if (isNative) {
        return (await Desk.siteOpenTab(tokenOrPaneId, siteId, port, appOrigin, asked)) as unknown as SiteTabHandle;
      }
      throw new Error("Live local sites require the Herdrup desktop or mobile app.");
    },
    async navigateTab(tabId: string, path: string) {
      if (isNative) {
        return await Desk.siteNavigateTab(tabId, path);
      }
      throw new Error("Live local sites require the Herdrup desktop or mobile app.");
    },
    async closeTab(tabId: string) {
      if (isNative) {
        await Desk.siteCloseTab(tabId);
      }
    },
    async openPublicTab(token: string, origin: string, appOrigin: string) {
      return await Desk.siteOpenPublicTab(token, origin, appOrigin);
    },
    async nativeBrowserSupported() {
      if (!isNative || platformKind !== "desktop") return false;
      return await Desk.siteBrowserSupported();
    },
    async openNativeTab(token: string, url: string, rect: NativeBrowserRect): Promise<NativeBrowserHandle> {
      return await Desk.siteBrowserOpen(token, url, rect);
    },
    async navigateNativeTab(tabId: string, url: string) {
      await Desk.siteBrowserNavigate(tabId, url);
    },
    async setNativeTabRect(tabId: string, rect: NativeBrowserRect) {
      await Desk.siteBrowserSetRect(tabId, rect);
    },
    async backNativeTab(tabId: string) {
      await Desk.siteBrowserBack(tabId);
    },
    async forwardNativeTab(tabId: string) {
      await Desk.siteBrowserForward(tabId);
    },
    async reloadNativeTab(tabId: string) {
      await Desk.siteBrowserReload(tabId);
    },
    async closeNativeTab(tabId: string) {
      await Desk.siteBrowserClose(tabId);
    },
    async captureNativeTab(tabId: string) {
      if (!isNative) return null;
      return decodeBase64Png(await Desk.siteBrowserCapture(tabId));
    },
    onNativeTabState(tabId: string, cb: (state: NativeBrowserState) => void) {
      if (!isNative) return () => {};
      return events.siteBrowserState.on((ev) => {
        if (ev.tabId === tabId) cb(ev);
      });
    },
    async openPublicSite(url: string) {
      if (isNative && platformKind === "desktop") {
        await Desk.siteOpenPublic(url);
        return;
      }
      throw new Error("Public sites open in your browser on this platform.");
    },
    openExternalBrowser(url: string) {
      if (typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    },
    async captureCrop(rect) {
      if (!isNative) return null;
      return decodeBase64Png(await Desk.siteCaptureCrop(rect.x, rect.y, rect.width, rect.height));
    },
    onSiteListChanged(tokenOrPaneId: string, cb: () => void) {
      if (!isNative) return () => {};
      return subscribeSiteList(tokenOrPaneId, "", cb);
    },
    onTabNavigated(tabId: string, cb: (path: string, loadId: number) => void) {
      if (!isNative) return () => {};
      return events.siteTabNavigated.on((ev) => {
        if (ev.tabId === tabId) {
          cb(ev.path, ev.loadId ?? 0);
        }
      });
    },
  };
}

/**
 * Narrow panel seam (SPEC-step2.md ChatFileViewer shape).
 * Opens a live browser tab for an agent pane's local sites and public URLs.
 */
export function openSiteTab(
  paneId: string,
  _hostId: string,
  siteId?: string,
  opts: OpenSiteTabOptions = {},
): ChatFileViewer {
  const backend = opts.backend ?? createDefaultBackend();
  const needsApp = backend.platform() === "web";
  const appOrigin =
    typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
      ? window.location.origin
      : "mygo://app";

  const root = el("div", "lb-root");

  // Top compact bar: site switcher + address input.
  const topBar = el("div", "lb-topbar");
  const siteSelect = el("select", "lb-site-select");
  siteSelect.setAttribute("aria-label", "Agent sites");
  const addrForm = el("form", "lb-addr-form");
  const addrInput = el("input", "lb-addr-input");
  addrInput.type = "text";
  addrInput.placeholder = "localhost:5173 or https://…";
  addrInput.setAttribute("aria-label", "Website address");
  // One address field: the list of running sites is the arrow at its end.
  addrForm.append(addrInput, siteSelect);
  const loadingLabel = el("span", "lb-loading", "Loading…");
  loadingLabel.setAttribute("role", "status");
  loadingLabel.hidden = true;
  topBar.append(addrForm, loadingLabel);
  const nativeHint = el("button", "lb-native-hint");
  nativeHint.type = "button";
  nativeHint.hidden = true;
  nativeHint.onclick = () => outsideAction().run();

  // Visible banner when an agent requested opening a URL (SPEC §3.3).
  const agentBanner = el("div", "lb-agent-banner");
  agentBanner.hidden = true;

  // Stage containing viewport frame + comment overlay + floating bottom capsule.
  const stage = el("div", "lb-stage");
  const viewportFrame = el("div", "lb-viewport");
  const statusCard = el("div", "lb-status-card");
  statusCard.hidden = true;

  let iframe: HTMLIFrameElement | null = null;
  let activeHandle: SiteTabHandle | null = null;
  let activeSite: SiteInfo | null = null;
  let publicOrigin = "";
  let nativeTab: {
    tabId: string;
    url: string;
    canGoBack: boolean;
    canGoForward: boolean;
    loading: boolean;
  } | null = null;
  let unsubNativeState: (() => void) | null = null;
  let nativeSupportCache: boolean | null = null;
  let lastSyncedRect: NativeBrowserRect | null = null;
  let nativeSnapshotImg: HTMLImageElement | null = null;
  let nativeSnapshotObjectUrl: string | null = null;
  let nativeRequest: URL | null = null;
  let nativeFailed = false;
  let captureSeq = 0;
  let capturing = false;
  let activeSiteStopped = false;
  let sites: SiteInfo[] = [];
  let selectedSiteId = siteId ?? "";
  let phoneWidth = false;
  const PHONE_WIDTH_HIDE_PX = 430;
  const measureNarrowPanel = (): boolean => {
    const w = root.clientWidth || stage.clientWidth;
    if (w > 0) return w <= PHONE_WIDTH_HIDE_PX;
    if (typeof window !== "undefined" && window.innerWidth > 0) {
      return window.innerWidth <= PHONE_WIDTH_HIDE_PX;
    }
    return false;
  };
  let narrowPanel = measureNarrowPanel();
  // Single source of truth for visited history: SiteHistory (src/siteHistory.ts).
  // - Document loads come ONLY from the proxy's committing document report
  //   (`onTabNavigated(path, loadId)`). Helper `load` messages confirm them.
  // - SPA transitions (`push`, `replace`, `hash`, `pop`) come only from the top-frame
  //   helper and carry `loadId` so stale messages from previous documents are ignored.
  // - Every proxy-loaded entry becomes kind "doc"; Back uses `history.back()` only when
  //   the previous entry belongs to the same loaded document, otherwise loads via proxy.
  const siteHistory = new SiteHistory();
  let unsubTabNav: (() => void) | null = null;
  let openSeq = 0;
  let pendingPort: number | null = null;
  let listSeq = 0;
  let openingSite: { siteId: string; promise: Promise<void> } | null = null;
  let navSeq = 0;
  let renewing = 0;
  let pendingNavFallback: { nonce: string; timer: ReturnType<typeof setTimeout> } | null = null;
  let disposed = false;
  const controlListeners = new Set<() => void>();

  const clearPendingNavFallback = () => {
    if (pendingNavFallback) {
      clearTimeout(pendingNavFallback.timer);
      pendingNavFallback = null;
    }
  };

  const currentVisitedPath = (): string => siteHistory.currentPath();

  const displayAddress = (path: string) =>
    (publicOrigin || activeSite?.host_label || "") + (path === "/" ? "" : path);

  const syncAddressBar = (relPath: string) => {
    if ((publicOrigin || activeSite) && document.activeElement !== addrInput) {
      addrInput.value = displayAddress(relPath);
    }
  };

  const onIframeLoad = () => {
    siteHistory.onFrameLoad();
    syncPhoneScrollbar();
  };

  const currentPublicUrl = (): string =>
    nativeRequest?.href || nativeTab?.url || displayAddress(currentVisitedPath());

  const clearNativeSnapshot = () => {
    nativeSnapshotImg?.remove();
    nativeSnapshotImg = null;
    if (nativeSnapshotObjectUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(nativeSnapshotObjectUrl);
    }
    nativeSnapshotObjectUrl = null;
  };

  const hasOpenOverlayModal = (): boolean => {
    return Boolean(
      document.querySelector(
        'dialog[open], .lb-comment-preview-backdrop:not([hidden])',
      ),
    );
  };

  const isElementHiddenInTree = (node: HTMLElement | null): boolean => {
    let cur: HTMLElement | null = node;
    while (cur) {
      if (cur.hidden) return true;
      const style = window.getComputedStyle?.(cur);
      if (style?.display === "none" || style?.visibility === "hidden") return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const measureNativeRect = (): NativeBrowserRect => {
    const hiddenRect: NativeBrowserRect = { x: 0, y: 0, width: 0, height: 0, visible: false };
    if (disposed || !statusCard.hidden || commentOverlay.isActive() || hasOpenOverlayModal()) {
      return hiddenRect;
    }
    if ("isConnected" in root && root.isConnected === false) {
      return hiddenRect;
    }
    if (isElementHiddenInTree(viewportFrame)) {
      return hiddenRect;
    }
    const r = viewportFrame.getBoundingClientRect();
    const width = Math.round(r.width);
    const height = Math.round(r.height);
    if (width < 2 || height < 2) return hiddenRect;
    return { x: Math.round(r.left), y: Math.round(r.top), width, height, visible: true };
  };

  const syncNativeRect = (force = false) => {
    if (!nativeTab || !backend.setNativeTabRect) return;
    const next = measureNativeRect();
    if (
      !force &&
      lastSyncedRect &&
      lastSyncedRect.visible === next.visible &&
      lastSyncedRect.x === next.x &&
      lastSyncedRect.y === next.y &&
      lastSyncedRect.width === next.width &&
      lastSyncedRect.height === next.height
    ) {
      return;
    }
    lastSyncedRect = next;
    void backend.setNativeTabRect(nativeTab.tabId, next).catch(() => {});
  };

  const stopNativeComment = () => {
    captureSeq++;
    capturing = false;
    if (commentOverlay.isActive()) commentOverlay.setActive(false);
    clearNativeSnapshot();
  };

  const startNativeComment = async () => {
    if (!nativeTab || capturing || nativeTab.loading || !statusCard.hidden) return;
    const seq = ++captureSeq;
    capturing = true;
    notifyControls();
    try {
      const blob = await backend.captureNativeTab?.(nativeTab.tabId);
      if (seq !== captureSeq) return;
      if (!blob) throw new Error("No snapshot");
      const img = document.createElement("img");
      img.className = "lb-native-snapshot";
      img.alt = "Website snapshot for commenting";
      nativeSnapshotObjectUrl = URL.createObjectURL(blob);
      img.src = nativeSnapshotObjectUrl;
      await img.decode();
      if (seq !== captureSeq) return;
      capturing = false;
      nativeSnapshotImg = img;
      viewportFrame.prepend(img);
      commentOverlay.setActive(true);
    } catch {
      if (seq !== captureSeq) return;
      stopNativeComment();
      showStatus("Couldn't capture this page", "Return to the page and try commenting again.", {
        label: "Return to page",
        run: () => { hideStatus(); notifyControls(); },
      });
      notifyControls();
    }
  };

  const notifyControls = () => {
    if (!commentOverlay.isActive() && nativeSnapshotImg) clearNativeSnapshot();
    if (nativeTab && !disposed) {
      loadingLabel.textContent = capturing ? "Capturing…" : "Loading…";
      loadingLabel.hidden = !statusCard.hidden || (!nativeTab.loading && !capturing);
      nativeHint.hidden = !statusCard.hidden;
      nativeHint.textContent = commentOverlay.isActive()
        ? "Video and 3D content may be missing from snapshots."
        : "For uploads, downloads and dialogs, open in a separate window ↗";
      nativeHint.disabled = commentOverlay.isActive();
      syncNativeRect();
    }
    for (const cb of controlListeners) cb();
    renderFloatingPill();
  };

  // Comment overlay wired to the viewport frame.
  const commentOverlay = new CommentOverlay({
    kind: "page",
    container: viewportFrame,
    getIframe: () => iframe,
    getExpectedOrigin: () => activeHandle?.origin ?? "",
    getPageSnapshot: () => nativeSnapshotImg,
    getPagePath: () => nativeTab ? new URL(nativeTab.url).pathname : "/",
    captureCrop: (rect) => nativeTab || !backend.captureCrop ? Promise.resolve(null) : backend.captureCrop(rect),
    onSend: async (msg, attachments) => {
      if (opts.onSendComment) {
        await opts.onSendComment(msg, attachments);
      }
    },
    onStateChange: notifyControls,
  });

  // Floating bottom capsule toolbar (matches v2-W.png).
  const floatingPill = el("div", "lb-floating-pill");
  floatingPill.setAttribute("role", "toolbar");
  floatingPill.setAttribute("aria-label", "Browser controls");

  const showAgentBanner = (notice: AgentOpenedNotice) => {
    agentBanner.replaceChildren();
    agentBanner.hidden = false;
    const text = el("span", "lb-agent-banner-text", `Opened by ${notice.agentName}`);
    const dismiss = el("button", "lb-btn lb-btn-quiet", "Dismiss");
    dismiss.type = "button";
    dismiss.onclick = () => {
      agentBanner.hidden = true;
    };
    agentBanner.append(text, dismiss);
  };

  const showStatus = (
    title: string,
    detail: string,
    action?: { label: string; run: () => void },
    secondaryAction?: { label: string; run: () => void },
  ) => {
    loadingLabel.hidden = true;
    nativeHint.hidden = true;
    statusCard.replaceChildren();
    statusCard.hidden = false;
    if (iframe) iframe.hidden = true;
    syncNativeRect();
    statusCard.append(el("div", "lb-status-title", title), el("p", "lb-status-detail", detail));
    if (action || secondaryAction) {
      const actions = el("div", "lb-status-actions");
      if (action) {
        const btn = el("button", "lb-btn lb-btn-primary", action.label);
        btn.type = "button";
        btn.onclick = action.run;
        actions.append(btn);
      }
      if (secondaryAction) {
        const btn = el("button", "lb-btn lb-btn-quiet", secondaryAction.label);
        btn.type = "button";
        btn.onclick = secondaryAction.run;
        actions.append(btn);
      }
      statusCard.append(actions);
    }
  };

  const hideStatus = () => {
    statusCard.hidden = true;
    if (iframe) iframe.hidden = false;
    syncNativeRect();
  };

  const mountIframe = (url: string) => {
    if (!iframe) {
      iframe = document.createElement("iframe");
      iframe.className = "lb-iframe";
      // Per SPEC-step3-4 §8.9: agent's live site gets allow-same-origin on its
      // own isolated per-tab token origin (gone when tab closes; never app origin).
      iframe.setAttribute(
        "sandbox",
        "allow-scripts allow-same-origin allow-forms allow-downloads",
      );
      iframe.setAttribute("referrerpolicy", "no-referrer");
      iframe.setAttribute("title", "Live website preview");
      iframe.addEventListener("load", onIframeLoad);
      viewportFrame.prepend(iframe);
    }
    hideStatus();
    iframe.src = url;
  };

  const closeActiveProxy = async () => {
    clearPendingNavFallback();
    unsubTabNav?.();
    unsubTabNav = null;
    const prev = activeHandle;
    activeHandle = null;
    renewing = 0;
    iframe?.removeEventListener("load", onIframeLoad);
    iframe?.remove();
    iframe = null;
    if (prev) {
      try {
        await backend.closeTab(prev.tabId);
      } catch {
        // Ignore close errors during switch/teardown.
      }
    }
  };

  const closeActiveNativeTab = async () => {
    if (nativeTab) stopNativeComment();
    addrInput.title = "";
    nativeRequest = null;
    nativeFailed = false;
    loadingLabel.hidden = true;
    nativeHint.hidden = true;
    ancestorObserver?.disconnect();
    ancestorObserver = null;
    unsubNativeState?.();
    unsubNativeState = null;
    lastSyncedRect = null;
    root.classList.remove("lb-native-inset");
    const prev = nativeTab;
    nativeTab = null;
    if (prev && backend.closeNativeTab) {
      try {
        await backend.closeNativeTab(prev.tabId);
      } catch {
        // Ignore close errors during switch/teardown.
      }
    }
  };

  const isNativeBrowserSupported = async (): Promise<boolean> => {
    if (backend.platform() !== "desktop" || !backend.nativeBrowserSupported || !backend.openNativeTab) {
      return false;
    }
    if (nativeSupportCache !== null) return nativeSupportCache;
    try {
      nativeSupportCache = Boolean(await backend.nativeBrowserSupported());
    } catch {
      nativeSupportCache = false;
    }
    return nativeSupportCache;
  };

  let ancestorObserver: MutationObserver | null = null;
  const watchVisibilityAncestors = () => {
    ancestorObserver?.disconnect();
    ancestorObserver = null;
    if (typeof MutationObserver === "undefined") return;
    ancestorObserver = new MutationObserver(() => syncNativeRect());
    let cur: HTMLElement | null = viewportFrame;
    while (cur) {
      ancestorObserver.observe(cur, { attributes: true, attributeFilter: ["hidden", "style", "class"] });
      cur = cur.parentElement;
    }
    if (typeof document !== "undefined" && document.body) {
      ancestorObserver.observe(document.body, {
        childList: true,
        subtree: false,
        attributes: true,
        attributeFilter: ["class"],
      });
      for (const dialog of document.querySelectorAll("dialog")) {
        ancestorObserver.observe(dialog, { attributes: true, attributeFilter: ["open"] });
      }
    }
  };

  const openNativePublicUrl = async (target: URL) => {
    if (disposed) return;
    const seq = ++openSeq;
    const targetUrl = target.toString();
    stopNativeComment();
    nativeRequest = target;
    nativeFailed = false;

    // If an embedded native browser tab is already open, navigate in place
    // so its isolated ephemeral session and back/forward history stay intact.
    if (nativeTab && backend.navigateNativeTab) {
      publicOrigin = target.origin;
      nativeTab.url = targetUrl;
      nativeTab.loading = true;
      addrInput.value = targetUrl;
      opts.onSiteChanged?.(target.host);
      hideStatus();
      renderSiteSelect();
      syncNativeRect(true);
      notifyControls();
      try {
        await backend.navigateNativeTab(nativeTab.tabId, targetUrl);
      } catch (err) {
        if (disposed || openSeq !== seq) return;
        const msg = err instanceof Error ? err.message : "Could not open site.";
        showStatus("Couldn't open site", msg, {
          label: "Try again",
          run: () => void openNativePublicUrl(target),
        }, outsideAction());
      }
      return;
    }

    activeSite = null;
    publicOrigin = target.origin;
    selectedSiteId = "";
    activeSiteStopped = false;
    opts.onSiteChanged?.(target.host);
    addrInput.value = targetUrl;
    root.classList.add("lb-native-inset");
    renderSiteSelect();
    showStatus("Connecting…", `Opening ${target.host}`);

    await closeActiveProxy();
    if (disposed || openSeq !== seq) return;

    try {
      statusCard.hidden = true;
      loadingLabel.hidden = false;
      const initialRect = measureNativeRect();
      const handle = await backend.openNativeTab!(paneId, targetUrl, initialRect);
      if (disposed || openSeq !== seq) {
        try {
          await backend.closeNativeTab?.(handle.tabId);
        } catch {
          // Ignore close errors for superseded/disposed open.
        }
        return;
      }
      nativeTab = {
        tabId: handle.tabId,
        url: handle.url || targetUrl,
        canGoBack: false,
        canGoForward: false,
        loading: true,
      };
      lastSyncedRect = initialRect;
      watchVisibilityAncestors();
      unsubNativeState =
        backend.onNativeTabState?.(handle.tabId, (st) => {
          if (disposed || !nativeTab || nativeTab.tabId !== handle.tabId) return;
          if (nativeFailed) return;
          if (st.loading || st.error || (st.url && st.url !== nativeTab.url)) stopNativeComment();
          addrInput.title = st.title || "";
          nativeTab.canGoBack = st.canGoBack;
          nativeTab.canGoForward = st.canGoForward;
          nativeTab.loading = st.loading;
          if (st.error) {
            nativeFailed = true;
            if (st.url && URL.canParse(st.url)) nativeRequest ??= new URL(st.url);
            addrInput.value = currentPublicUrl();
          } else if (st.url) {
            if (!st.loading) nativeRequest = null;
            nativeTab.url = st.url;
            if (URL.canParse(st.url)) {
              const parsed = new URL(st.url);
              if (parsed.protocol === "http:" || parsed.protocol === "https:") {
                publicOrigin = parsed.origin;
                opts.onSiteChanged?.(parsed.host);
              }
            }
            if (document.activeElement !== addrInput) {
              addrInput.value = st.url;
            }
          }
          if (st.error) {
            showStatus(
              "Couldn't open site",
              st.error,
              { label: "Try again", run: reload },
              outsideAction(),
            );
          } else if (!statusCard.hidden) {
            hideStatus();
          }
          notifyControls();
        }) ?? null;
      hideStatus();
      syncNativeRect(true);
      renderSiteSelect();
      notifyControls();
    } catch (err) {
      if (disposed || openSeq !== seq) return;
      nativeFailed = true;
      root.classList.remove("lb-native-inset");
      const msg = err instanceof Error ? err.message : "Could not open site.";
      showStatus(
        "Couldn't open site",
        msg,
        { label: "Try again", run: () => void openNativePublicUrl(target) },
        outsideAction(),
      );
    }
  };

  const openSite = async (
    targetSite: SiteInfo | URL,
    initialPath = "/",
    // asked: a press or an address of the user, not a site list or the agent.
    openOpts?: { preserveHistory?: boolean; asked?: boolean },
  ) => {
    if (disposed) return;
    const seq = ++openSeq;
    const run = async () => {
      await closeActiveNativeTab();
      if (disposed || openSeq !== seq) return;
      const cleanPath = normalizeSitePath(initialPath);
      activeSite = targetSite instanceof URL ? null : targetSite;
      publicOrigin = targetSite instanceof URL ? targetSite.origin : "";
      selectedSiteId = activeSite?.id ?? "";
      activeSiteStopped = false;
      if (targetSite instanceof URL) opts.onSiteChanged?.(targetSite.host);
      else opts.onSiteChanged?.(null, targetSite.port, targetSite.id);
      const openAct = openOpts?.preserveHistory
        ? siteHistory.resetForNewProxy()
        : siteHistory.open(cleanPath);
      const targetPath = openAct.action === "proxy" ? openAct.path : cleanPath;
      addrInput.value = displayAddress(targetPath);
      showStatus("Connecting…", `Opening ${publicOrigin || activeSite?.host_label}`);
      renderSiteSelect();

      await closeActiveProxy();
      if (disposed || openSeq !== seq) return;

      try {
        const handle = targetSite instanceof URL
          ? await backend.openPublicTab(paneId, targetSite.origin, appOrigin)
          : await backend.openTab(paneId, targetSite.id, targetSite.port, appOrigin, openOpts?.asked ?? false);
        if (disposed || openSeq !== seq || activeSiteStopped) {
          if (openSeq === seq) openingSite = null;
          try {
            await backend.closeTab(handle.tabId);
          } catch {
            // Ignore close errors for superseded/disposed open.
          }
          return;
        }
        activeHandle = handle;
        unsubTabNav =
          backend.onTabNavigated?.(handle.tabId, (navPath, loadId) => {
            if (disposed || activeHandle?.tabId !== handle.tabId) return;
            if (renewing) return;
            if (siteHistory.onDocLoad(navPath, loadId)) historyChanged();
          }) ?? null;
        const startUrl =
          targetPath !== "/"
            ? handle.startUrl.replace(/next=\/$/, `next=${encodeURIComponent(targetPath)}`)
            : handle.startUrl;
        mountIframe(startUrl);
        renderSiteSelect();
        notifyControls();
      } catch (err) {
        if (disposed || openSeq !== seq || activeSiteStopped) return;
        const msg = err instanceof Error ? err.message : "Could not open site.";
        showStatus("Couldn't open site", msg, {
          label: "Try again",
          run: () => void openSite(targetSite, cleanPath, { ...openOpts, asked: true }),
        }, targetSite instanceof URL ? outsideAction() : undefined);
      }
    };
    const promise = run().finally(() => {
      if (openingSite?.promise === promise) openingSite = null;
    });
    openingSite = targetSite instanceof URL ? null : { siteId: targetSite.id, promise };
    await promise;
  };

  const postToSiteFrame = (msg: Record<string, unknown>) => {
    if (!iframe?.contentWindow || !activeHandle) return;
    try {
      iframe.contentWindow.postMessage(
        msg,
        activeHandle.origin === "null" ? "*" : activeHandle.origin,
      );
    } catch {
      // Ignore postMessage errors before iframe load.
    }
  };

  // Renew a one-time start address on the SAME TabProxy (GET via location.replace).
  // Never closes the tab, never calls site.close, preserves cookies and typed ports.
  const navigateViaProxy = async (targetPath: string) => {
    const handle = activeHandle;
    if (disposed || !handle || !iframe) return;
    clearPendingNavFallback();
    const clean = normalizeSitePath(targetPath);
    const seq = ++navSeq;
    const current = () => !disposed && activeHandle?.tabId === handle.tabId && navSeq === seq;
    renewing = seq;
    try {
      const freshUrl = await backend.navigateTab(handle.tabId, clean);
      if (!current()) return;
      const gen = Number(new URL(freshUrl).searchParams.get("gen") || 0);
      if (gen > 0) siteHistory.setMinValidLoadId(gen);
      mountIframe(freshUrl);
    } catch (err) {
      if (!current()) return;
      showStatus("Couldn't open page", err instanceof Error ? err.message : "The site did not answer.", {
        label: "Try again",
        run: reload,
      });
    } finally {
      if (renewing === seq) renewing = 0;
    }
  };

  const sendNavWithFallback = (msg: Record<string, unknown>, fallback: () => void) => {
    clearPendingNavFallback();
    const seq = `nav_${++navSeq}`;
    pendingNavFallback = {
      nonce: seq,
      timer: setTimeout(() => {
        if (pendingNavFallback?.nonce === seq) {
          pendingNavFallback = null;
          fallback();
        }
      }, 200),
    };
    postToSiteFrame(msg);
  };

  const navigateRelative = (relPath: string) => {
    if (!activeHandle || !iframe) return;
    const raw = relPath.startsWith("/") ? relPath : `/${relPath}`;
    const act = siteHistory.navigateTyped(raw);
    if (act.action !== "proxy") return;
    addrInput.value = displayAddress(act.path);
    void navigateViaProxy(act.path);
    notifyControls();
  };

  const goBack = () => {
    if (nativeTab && backend.backNativeTab) {
      if (!nativeTab.canGoBack) return;
      stopNativeComment();
      nativeFailed = false;
      nativeRequest = null;
      void backend.backNativeTab(nativeTab.tabId).catch(() => {});
      return;
    }
    if (!activeHandle || !iframe) return;
    const act = siteHistory.back();
    if (act.action === "none") return;
    addrInput.value = displayAddress(act.path);
    notifyControls();
    if (act.action === "helper_back") {
      sendNavWithFallback({ type: "herdrup-nav-back" }, () => {
        const fb = siteHistory.reload();
        if (fb.action === "proxy") {
          void navigateViaProxy(fb.path);
        }
      });
      return;
    }
    void navigateViaProxy(act.path);
  };

  const goForward = () => {
    if (!nativeTab || !backend.forwardNativeTab || !nativeTab.canGoForward) return;
    stopNativeComment();
    nativeFailed = false;
    nativeRequest = null;
    void backend.forwardNativeTab(nativeTab.tabId).catch(() => {});
  };

  const reload = () => {
    if (nativeFailed && nativeRequest) {
      void openNativePublicUrl(nativeRequest);
      return;
    }
    if (nativeTab && backend.reloadNativeTab) {
      stopNativeComment();
      nativeFailed = false;
      hideStatus();
      syncNativeRect(true);
      void backend.reloadNativeTab(nativeTab.tabId).catch(() => {});
      return;
    }
    if (activeHandle && iframe) {
      const act = siteHistory.reload();
      if (act.action === "proxy") {
        // Always reload via a fresh one-time GET start URL on the same TabProxy:
        // works on helper-less pages (JSON/text/image/404/500/strict CSP), preserves
        // cookies and typed ports, and never resends a form POST.
        void navigateViaProxy(act.path);
      }
      return;
    }
    if (publicOrigin) {
      void openSite(new URL(publicOrigin), currentVisitedPath());
      return;
    }
    void refreshSites(true);
  };

  const historyChanged = () => {
    syncAddressBar(siteHistory.currentPath());
    notifyControls();
  };

  const onFrameMessage = (ev: MessageEvent) => {
    if (disposed || !activeHandle || !iframe?.contentWindow) return;
    if (ev.origin !== activeHandle.origin) return;
    const d = ev.data as {
      type?: unknown;
      kind?: unknown;
      path?: unknown;
      loadId?: unknown;
    } | null;
    if (!d) return;
    const loadId = typeof d.loadId === "number" ? d.loadId : 0;
    if (d.type === "herdrup-nested-path" && typeof d.path === "string") {
      if (siteHistory.onNestedPath(d.path)) historyChanged();
      return;
    }
    if (d.type === "herdrup-nested-load" && ev.source !== iframe.contentWindow) {
      if (siteHistory.onNestedLoad(loadId)) historyChanged();
      return;
    }
    // The browser may have dropped the sender of a page that is gone by the time this arrives.
    if (d.type === "herdrup-leaving" && (ev.source === null || ev.source === iframe.contentWindow)) {
      if (siteHistory.onLeaving(loadId)) historyChanged();
      return;
    }
    if (ev.source !== iframe.contentWindow) return;
    if (d.type === "herdrup-nav-ack") {
      clearPendingNavFallback();
      siteHistory.onHelperAlive(loadId);
      return;
    }
    if (d.type !== "herdrup-nav-state" || typeof d.path !== "string") return;
    if (!d.path.startsWith("/") || d.path.startsWith("//")) return;
    const kind = typeof d.kind === "string" ? d.kind : "load";
    if (kind === "push" || kind === "replace" || kind === "hash" || kind === "pop") {
      if (siteHistory.onSpaEvent(kind, d.path, loadId)) historyChanged();
      return;
    }
    if (siteHistory.onHelperAlive(loadId, d.path)) historyChanged();
  };

  const syncPhoneScrollbar = () => {
    if (!iframe?.contentWindow || !activeHandle) return;
    try {
      iframe.contentWindow.postMessage(
        { type: "herdrup-phone-width", enabled: phoneWidth },
        activeHandle.origin === "null" ? "*" : activeHandle.origin,
      );
    } catch {
      // Ignore cross-origin postMessage errors before iframe load.
    }
  };

  const togglePhoneWidth = () => {
    phoneWidth = !phoneWidth;
    viewportFrame.classList.toggle("lb-viewport-phone", phoneWidth);
    syncPhoneScrollbar();
    syncNativeRect(true);
    notifyControls();
  };

  const outsideAction = () => ({
    label: "Open in separate window",
    run: () => {
      const url = currentPublicUrl();
      void backend.openPublicSite(url).catch(() => {
        if (!disposed && currentPublicUrl() === url) {
          showStatus("Couldn't open window", "Try loading the site again.", { label: "Reload", run: reload });
        }
      });
    },
  });

  const handlePublicUrl = async (url: string) => {
    addrInput.value = url;
    if (backend.platform() === "desktop") {
      if (!URL.canParse(url)) {
        showStatus("Invalid address", "Enter an http or https website address.");
        return;
      }
      const target = new URL(url);
      if (target.username || target.password) {
        showStatus("Invalid address", "Enter a website address without a username or password.");
        return;
      }
      if (target.protocol === "https:" && await isNativeBrowserSupported()) {
        await openNativePublicUrl(target);
        return;
      }
      const path = target.pathname + target.search + target.hash;
      if (target.origin === publicOrigin && activeHandle) navigateRelative(path);
      else await openSite(target, path);
      return;
    }
    showStatus(
      "This site can't open inside the page",
      "Public websites open in your normal browser so they stay separate from Herdrup.",
      {
        label: "Open outside",
        run: () => backend.openExternalBrowser(url),
      },
    );
  };

  const submitAddress = async (raw: string, asked = false) => {
    const parsed = parseAddressInput(raw);
    if (parsed.kind === "invalid") {
      showStatus("Invalid address", parsed.reason);
      return;
    }
    if (parsed.kind === "relative") {
      if (nativeTab && URL.canParse(parsed.path, nativeTab.url)) {
        await openNativePublicUrl(new URL(parsed.path, nativeTab.url));
        return;
      }
      if (activeHandle) {
        navigateRelative(parsed.path);
      } else {
        showStatus("No local site open", "Start a dev server or enter localhost:PORT first.");
      }
      return;
    }
    if (parsed.kind === "public") {
      await handlePublicUrl(parsed.url);
      return;
    }
    // localhost:PORT -> if already viewing this port, navigate on the same TabProxy
    // without closing the tab or dropping cookies; otherwise owner-only site.open_port.
    const currentSite = activeHandle ? sites.find((s) => s.id === activeHandle?.siteId) : undefined;
    if (currentSite && currentSite.port === parsed.port) {
      navigateRelative(parsed.path);
      return;
    }
    if (needsApp) {
      showSiteNeedsApp(`localhost:${parsed.port} can’t open in the web app`);
      return;
    }
    const seq = ++openSeq;
    pendingPort = seq;
    try {
      const opened = await backend.openPort(paneId, parsed.port);
      if (disposed || seq !== openSeq) return;
      if (!sites.some((s) => s.id === opened.site.id)) {
        sites = [...sites, opened.site];
        renderSiteSelect();
      }
      await openSite(opened.site, parsed.path, { asked });
    } catch (err) {
      if (disposed || seq !== openSeq) return;
      const msg = err instanceof Error ? err.message : "Port could not be opened.";
      showStatus("Port unavailable", msg);
    } finally {
      if (pendingPort === seq) pendingPort = null;
    }
  };

  const renderSiteSelect = () => {
    siteSelect.replaceChildren();
    const displayed: Array<{ site: SiteInfo; stopped: boolean }> = sites.map((s) => ({
      site: s,
      stopped: false,
    }));
    if (activeSite && !sites.some((s) => s.id === activeSite!.id)) {
      displayed.unshift({ site: activeSite, stopped: true });
    }
    // With 0 or 1 site, hide the site picker so the address bar is not duplicated.
    if (displayed.length < (publicOrigin ? 1 : 2)) {
      siteSelect.hidden = true;
      siteSelect.disabled = true;
      return;
    }
    siteSelect.hidden = false;
    siteSelect.disabled = false;
    if (publicOrigin) {
      const current = el("option", "", "Running locally");
      current.value = "";
      current.disabled = true;
      current.selected = true;
      siteSelect.append(current);
    }
    const hostCounts = new Map<string, number>();
    for (const { site: s } of displayed) {
      hostCounts.set(s.host_label, (hostCounts.get(s.host_label) ?? 0) + 1);
    }
    for (const { site: s, stopped } of displayed) {
      const needsDisambig = (hostCounts.get(s.host_label) ?? 0) > 1;
      let label = needsDisambig && s.process ? `${s.host_label} (${s.process})` : s.host_label;
      if (stopped) label = `${s.host_label} (not running)`;
      const opt = el("option", "", label);
      opt.value = s.id;
      if (s.id === selectedSiteId) opt.selected = true;
      siteSelect.append(opt);
    }
  };

  const resumeOrOpenSite = async (
    exact: SiteInfo,
    preserveHistory: boolean,
    targetPath: string,
    asked: boolean,
  ) => {
    activeSite = exact;
    const wasStopped = activeSiteStopped;
    if (wasStopped) {
      activeSiteStopped = false;
      renderSiteSelect();
    }
    if (openingSite?.siteId === exact.id) {
      if (wasStopped) showStatus("Connecting…", `Opening ${exact.host_label}`);
      await openingSite.promise;
      return;
    }
    if (activeHandle && activeHandle.siteId === exact.id) {
      hideStatus();
      if (wasStopped && iframe) {
        // Same site ID is back: keep the TabProxy (and its cookies/login) and reload.
        void navigateViaProxy(targetPath);
      }
      return;
    }
    await openSite(
      exact,
      preserveHistory ? targetPath : "/",
      { preserveHistory, asked },
    );
  };

  const retryStoppedSite = async () => {
    if (disposed || !activeSite) return;
    const target = activeSite;
    const targetPath = currentVisitedPath();
    const seq = ++listSeq;
    try {
      const res = await backend.listSites(paneId);
      if (disposed || listSeq !== seq) return;
      sites = res.sites ?? [];
      if (activeSite?.id !== target.id) {
        renderSiteSelect();
        return;
      }
      const exact = sites.find((s) => s.id === target.id);
      if (exact) {
        await resumeOrOpenSite(exact, true, targetPath, true);
        return;
      }
      const samePort = sites.find((s) => s.port === target.port);
      if (samePort) {
        await openSite(samePort, targetPath, { preserveHistory: true, asked: true });
        return;
      }
      renderSiteSelect();
      showStoppedSiteStatus(target);
    } catch {
      if (disposed || listSeq !== seq || activeSite?.id !== target.id) return;
      showStoppedSiteStatus(target);
    }
  };

  const showStoppedSiteStatus = (stoppedSite: SiteInfo) => {
    activeSiteStopped = true;
    const path = currentVisitedPath();
    addrInput.value = `${stoppedSite.host_label}${path === "/" ? "" : path}`;
    renderSiteSelect();
    showStatus(
      `${stoppedSite.host_label} is not running`,
      "Start the server again, then try again.",
      {
        label: "Try again",
        run: () => void retryStoppedSite(),
      },
    );
  };

  let pendingInitialUrl = opts.initialUrl ? opts.initialUrl.trim() : "";
  let awaitingAgentConsent = false;
  const answerAgent = (open: boolean) => {
    awaitingAgentConsent = false;
    opts.onAgentAnswered?.(open);
  };
  const refuseAgent = () => {
    addrInput.value = "";
    answerAgent(false);
    if (!disposed) void showIdleOrOpenSite();
  };

  const formatHostForConsent = (
    rawUrl: string,
    parsed: ReturnType<typeof parseAddressInput>,
  ): string => {
    if (parsed.kind === "localhost_port") {
      const isLoopbackIP = /^(?:https?:\/\/)?127\.0\.0\.1:/i.test(rawUrl.trim());
      return `${isLoopbackIP ? "127.0.0.1" : "localhost"}:${parsed.port}`;
    }
    if (parsed.kind === "public") {
      try {
        return new URL(parsed.url).host || parsed.url;
      } catch {
        return parsed.url;
      }
    }
    return rawUrl.trim();
  };

  // Reopening a site or typing its port ends here on the web, which has no way to the agent's computer.
  const showSiteNeedsApp = (title: string) => {
    showStatus(title, "It runs on the agent’s computer, which a web browser can’t reach. The Herdrup desktop or mobile app can show it.");
  };

  const showIdleOrOpenSite = async (asked = false) => {
    // A site announcement must not replace an address the user just approved.
    if (publicOrigin || pendingPort === openSeq) return;
    if (needsApp) {
      if (opts.agentOpened && !opts.initialUrl) {
        showStatus(`${opts.agentOpened.agentName} wants to show a page`, "Its address isn’t shared with you. Ask for the link in the chat.");
      } else {
        showSiteNeedsApp("This site can’t open in the web app");
      }
      return;
    }
    if (activeSite) {
      const exact = sites.find((s) => s.id === activeSite!.id);
      if (exact) {
        await resumeOrOpenSite(exact, activeSiteStopped, currentVisitedPath(), asked);
        return;
      }
      // The currently open site stopped (even if other sites still run):
      // never silently jump to another site; keep its address and show "not running".
      showStoppedSiteStatus(activeSite);
      return;
    }
    if (sites.length === 0) {
      showStatus(
        "No local site running yet",
        "Start a dev server in this agent, or type localhost:PORT above.",
      );
      return;
    }
    const chosen = sites.find((s) => s.id === selectedSiteId) ?? sites[0]!;
    await openSite(chosen, "/", { asked });
  };

  const refreshSites = async (asked = false) => {
    if (disposed) return;
    const seq = ++listSeq;
    try {
      const res = await backend.listSites(paneId);
      if (disposed || listSeq !== seq) return;
      sites = res.sites ?? [];
      renderSiteSelect();
      if (pendingInitialUrl) {
        const reqUrl = pendingInitialUrl;
        pendingInitialUrl = "";
        if (opts.agentOpened) {
          const parsed = parseAddressInput(reqUrl);
          if (parsed.kind === "invalid") {
            // The page this request hides comes back when the user has read why.
            awaitingAgentConsent = true;
            showStatus("Invalid address", parsed.reason, undefined, { label: "OK", run: refuseAgent });
            return;
          }
          // Only a site already in the agent's own site list opens at once.
          const matched =
            (parsed.kind !== "public" && selectedSiteId ? sites.find((s) => s.id === selectedSiteId) : undefined) ??
            (parsed.kind === "localhost_port" ? sites.find((s) => s.port === parsed.port) : undefined);
          if (matched) {
            answerAgent(true);
            showAgentBanner(opts.agentOpened);
            await openSite(matched, parsed.kind === "localhost_port" ? parsed.path : "/");
            return;
          }
          // Anything else requires explicit user consent via a quiet card (once).
          awaitingAgentConsent = true;
          agentBanner.hidden = true;
          addrInput.value = reqUrl;
          const agentName = opts.agentOpened.agentName || "Agent";
          const displayHost = formatHostForConsent(reqUrl, parsed);
          if (needsApp) {
            if (parsed.kind !== "public") {
              showSiteNeedsApp(`${agentName} wants to show ${displayHost}`);
              return;
            }
            showStatus(`${agentName} wants to open ${displayHost}`, "This website opens in your browser.", {
              label: "Open outside",
              run: () => backend.openExternalBrowser(parsed.url),
            });
            return;
          }
          const detail =
            parsed.kind === "public"
              ? backend.platform() === "desktop"
                ? "This website will open in the side panel and receive a request from your computer."
                : "This website opens in your browser."
              : "This address is not in this agent's running sites. Allow it only if you expect it.";
          showStatus(
            `${agentName} wants to open ${displayHost}`,
            detail,
            {
              label: "Open",
              run: () => {
                answerAgent(true);
                void submitAddress(reqUrl, true);
              },
            },
            {
              label: "Not now",
              run: refuseAgent,
            },
          );
          return;
        }
        await submitAddress(reqUrl);
        return;
      }
      if (awaitingAgentConsent) {
        return;
      }
      await showIdleOrOpenSite(asked);
    } catch (err) {
      if (disposed || listSeq !== seq || publicOrigin || pendingPort === openSeq) return;
      const msg = err instanceof Error ? err.message : "Could not list sites.";
      showStatus("Sites unavailable", msg, {
        label: "Retry",
        run: () => void refreshSites(true),
      });
    }
  };

  const getControls = (): ViewerControl[] => {
    // No site ever loads on the web, so there is nothing to go back in, reload, resize or comment on.
    if (needsApp) return [];
    const list: ViewerControl[] = [
      {
        id: "back",
        label: "Back",
        icon: "chevron-left",
        disabled: nativeTab ? !nativeTab.canGoBack : !activeHandle || !siteHistory.canGoBack(),
        run: goBack,
      },
    ];
    if (nativeTab) {
      list.push({
        id: "forward",
        label: "Forward",
        icon: "chevron.right",
        disabled: !nativeTab.canGoForward,
        run: goForward,
      });
    }
    list.push({
      id: "reload",
      label: "Reload",
      icon: "reload",
      run: reload,
    });
    if (!narrowPanel) {
      list.push({
        id: "width",
        label: phoneWidth ? "Desktop width" : "Phone width",
        icon: phoneWidth ? "desktop" : "phone",
        value: phoneWidth ? "phone" : "desktop",
        run: togglePhoneWidth,
      });
    }
    if (publicOrigin) {
      list.push({ id: "outside", icon: "arrow.up.right", ...outsideAction() });
    }
    list.push({
      id: "comment",
      label: "Comment",
      icon: "comment",
      value: commentOverlay.isActive() ? "on" : "off",
      disabled: capturing || !!nativeTab?.loading || (!!nativeRequest && !nativeTab) || !statusCard.hidden,
      run: () => {
        if (nativeTab && !commentOverlay.isActive()) void startNativeComment();
        else commentOverlay.toggle();
      },
    });
    return list;
  };

  const renderFloatingPill = () => {
    floatingPill.replaceChildren();
    for (const ctrl of getControls()) {
      const isComment = ctrl.id === "comment";
      const isActive =
        (isComment && ctrl.value === "on") ||
        (ctrl.id === "width" && phoneWidth);
      const btn = el(
        "button",
        `lb-pill-btn${isComment ? " lb-pill-comment" : ""}${isActive ? " is-active" : ""}`,
      );
      btn.type = "button";
      btn.disabled = Boolean(ctrl.disabled);
      btn.title = ctrl.label;
      btn.setAttribute("aria-label", ctrl.label);
      if (isComment || ctrl.id === "width") {
        btn.setAttribute("aria-pressed", String(isActive));
      }

      const glyph = buildToolbarIcon(ctrl.id);
      btn.append(glyph);

      if (isComment) {
        btn.append(el("span", "lb-pill-label", "Comment"));
      }
      btn.onclick = () => ctrl.run();
      floatingPill.append(btn);
    }
  };

  siteSelect.addEventListener("change", () => {
    const target = sites.find((s) => s.id === siteSelect.value);
    if (!target) return;
    answerAgent(true);
    void openSite(target, "/", { asked: true });
  });

  addrForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    addrInput.blur();
    pendingInitialUrl = "";
    answerAgent(true);
    void submitAddress(addrInput.value, true);
  });

  viewportFrame.append(statusCard);
  if (opts.embedControlsInHost) {
    floatingPill.hidden = true;
    stage.append(viewportFrame);
  } else {
    stage.append(viewportFrame, floatingPill);
  }
  root.append(topBar, agentBanner, nativeHint, stage);

  if (opts.agentOpened && !opts.initialUrl && !needsApp) {
    showAgentBanner(opts.agentOpened);
  }

  const syncNarrowPanel = () => {
    if (disposed) return;
    const next = measureNarrowPanel();
    if (next === narrowPanel) return;
    narrowPanel = next;
    if (narrowPanel && phoneWidth) {
      phoneWidth = false;
      viewportFrame.classList.remove("lb-viewport-phone");
      syncPhoneScrollbar();
    }
    notifyControls();
  };

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      syncNarrowPanel();
      syncNativeRect();
    });
    resizeObserver.observe(root);
    resizeObserver.observe(viewportFrame);
  }
  const onWindowResize = () => {
    syncNarrowPanel();
    syncNativeRect();
  };
  const onWindowScroll = () => syncNativeRect();
  // A sliding panel moves the viewport without resizing it.
  const onTransition = (event: TransitionEvent) => {
    if (nativeTab && event.target instanceof Element && event.target.contains(viewportFrame)) syncNativeRect();
  };
  if (typeof window !== "undefined") {
    window.addEventListener("resize", onWindowResize);
    window.addEventListener("transitionend", onTransition, true);
    window.addEventListener("transitioncancel", onTransition, true);
    window.addEventListener("scroll", onWindowScroll, true);
    window.addEventListener("message", onFrameMessage);
  }

  renderFloatingPill();
  const unsubSites = backend.onSiteListChanged?.(paneId, () => {
    void refreshSites();
  });
  void refreshSites();

  return {
    element: root,
    controls: getControls,
    onControlsChanged(cb: () => void) {
      controlListeners.add(cb);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      openSeq++;
      listSeq++;
      openingSite = null;
      clearPendingNavFallback();
      resizeObserver?.disconnect();
      resizeObserver = null;
      ancestorObserver?.disconnect();
      ancestorObserver = null;
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", onWindowResize);
        window.removeEventListener("transitionend", onTransition, true);
        window.removeEventListener("transitioncancel", onTransition, true);
        window.removeEventListener("scroll", onWindowScroll, true);
        window.removeEventListener("message", onFrameMessage);
      }
      unsubSites?.();
      commentOverlay.dispose();
      controlListeners.clear();
      void closeActiveNativeTab();
      void closeActiveProxy();
      root.replaceChildren();
    },
  };
}
