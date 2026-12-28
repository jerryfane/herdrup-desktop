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
import type {
  AgentOpenedNotice,
  ChatFileViewer,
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
  /** When hosted inside ChatTools, let the host floatBar render viewer controls instead of duplicating the pill. */
  embedControlsInHost?: boolean;
  onSendComment?: (message: string, attachments: { name: string; blob: Blob }[]) => Promise<void> | void;
}

const LOCALHOST_PORT_RE = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1):(\d{1,5})(\/.*)?$/i;
const PUBLIC_URL_RE = /^https?:\/\/[^/\s]+/i;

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
  } else if (id === "reload") {
    add("path", { d: "M13 8a5 5 0 1 1-1.4-3.5" });
    add("path", { d: "M13 3.2v3.3H9.7" });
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
  const localMatch = trimmed.match(LOCALHOST_PORT_RE);
  if (localMatch) {
    const port = Number(localMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { kind: "invalid", reason: "Port must be between 1 and 65535." };
    }
    return { kind: "localhost_port", port, path: localMatch[2] || "/" };
  }
  if (trimmed.startsWith("/")) {
    return { kind: "relative", path: trimmed };
  }
  if (PUBLIC_URL_RE.test(trimmed)) {
    return { kind: "public", url: trimmed };
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(trimmed)) {
    return { kind: "public", url: `https://${trimmed}` };
  }
  return { kind: "invalid", reason: "Enter localhost:PORT, a /path, or an https:// address." };
}

function createDefaultBackend(): SiteBrowserBackend {
  const isNative = isMyGo();
  const platformKind: RuntimePlatformKind = !isNative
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
    async openTab(tokenOrPaneId: string, siteId: string, appOrigin: string) {
      if (isNative) {
        return (await Desk.siteOpenTab(tokenOrPaneId, siteId, appOrigin)) as unknown as SiteTabHandle;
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
      const b64 = await Desk.siteCaptureCrop(rect.x, rect.y, rect.width, rect.height);
      if (!b64) return null;
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: "image/png" });
    },
    onSiteListChanged(tokenOrPaneId: string, cb: () => void) {
      if (!isNative) return () => {};
      const off = events.siteListChanged.on((ev) => {
        if (ev.token === tokenOrPaneId || ev.paneId === tokenOrPaneId) {
          cb();
        }
      });
      void Desk.siteWatchList(tokenOrPaneId).catch(() => {});
      return () => {
        off();
        void Desk.siteUnwatchList(tokenOrPaneId).catch(() => {});
      };
    },
    onTabNavigated(tabId: string, cb: (path: string) => void) {
      if (!isNative) return () => {};
      return events.siteTabNavigated.on((ev) => {
        if (ev.tabId === tabId) {
          cb(ev.path);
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
  addrForm.append(addrInput);
  topBar.append(siteSelect, addrForm);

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
  // Single source of truth for visited history:
  // `historyStack` + `historyIndex` owned by this Live Browser tab.
  // - Document navigations (initial open, typed path, Reload, Back across documents)
  //   renew a one-time start URL on the same TabProxy (GET via location.replace),
  //   preserving cookies, site permissions, and typed owner ports, and never re-POSTing.
  // - Link clicks, form submissions, and redirects (including helper-less JSON, text,
  //   image, 404, 500 pages) are recorded from proxy-observed document loads
  //   (`onTabNavigated`) and/or top-frame helper `load` reports.
  // - Client-side SPA transitions (`pushState`, `replaceState`, `hashchange`) are
  //   reported by the non-nested helper; Back over a same-document SPA entry uses
  //   `history.back()` (with proxy-renew fallback), while Back across documents uses
  //   `navigateTab`. Back is disabled at index 0 and never leaves the site.
  type HistoryEntry = { path: string; kind: "doc" | "spa" };
  let historyStack: HistoryEntry[] = [];
  let historyIndex = -1;
  let helperAlive = false;
  let helperReportedLoad = false;
  let lastProxyNavPath: string | null = null;
  let awaitingProxyNavAfterLoad = false;
  let unsubTabNav: (() => void) | null = null;
  let navSeq = 0;
  let pendingNavFallback: { nonce: string; timer: ReturnType<typeof setTimeout> } | null = null;
  let disposed = false;
  const controlListeners = new Set<() => void>();

  const clearPendingNavFallback = () => {
    if (pendingNavFallback) {
      clearTimeout(pendingNavFallback.timer);
      pendingNavFallback = null;
    }
  };

  const normalizeSitePath = (relPath: string): string =>
    relPath.startsWith("/") && !relPath.startsWith("//") ? relPath : "/";

  const stripHash = (p: string): string => {
    const i = p.indexOf("#");
    return i >= 0 ? p.slice(0, i) || "/" : p;
  };

  const currentVisitedPath = (): string => {
    if (historyIndex >= 0 && historyIndex < historyStack.length) {
      return historyStack[historyIndex]!.path;
    }
    return "/";
  };

  const syncAddressBar = (relPath: string) => {
    const currentSite = sites.find((s) => s.id === selectedSiteId) ?? activeSite;
    if (currentSite && document.activeElement !== addrInput) {
      addrInput.value = `${currentSite.host_label}${relPath === "/" ? "" : relPath}`;
    }
  };

  const pushHistory = (relPath: string, kind: "doc" | "spa") => {
    const clean = normalizeSitePath(relPath);
    if (historyIndex >= 0 && historyStack[historyIndex]!.path === clean) {
      if (kind === "doc") historyStack[historyIndex] = { path: clean, kind: "doc" };
      return;
    }
    historyStack = historyStack.slice(0, historyIndex + 1);
    historyStack.push({ path: clean, kind });
    historyIndex = historyStack.length - 1;
  };

  const commitProxyNav = (rawPath: string) => {
    const clean = normalizeSitePath(rawPath);
    if (clean === stripHash(currentVisitedPath())) return;
    pushHistory(clean, "doc");
    syncAddressBar(clean);
    notifyControls();
  };

  const onIframeLoad = () => {
    syncPhoneScrollbar();
    if (disposed || !activeHandle) return;
    if (helperReportedLoad) {
      helperReportedLoad = false;
      lastProxyNavPath = null;
      awaitingProxyNavAfterLoad = false;
      return;
    }
    if (lastProxyNavPath !== null) {
      const p = lastProxyNavPath;
      lastProxyNavPath = null;
      awaitingProxyNavAfterLoad = false;
      commitProxyNav(p);
    } else {
      awaitingProxyNavAfterLoad = true;
    }
  };

  const notifyControls = () => {
    for (const cb of controlListeners) cb();
    renderFloatingPill();
  };

  // Comment overlay wired to the viewport frame.
  const commentOverlay = new CommentOverlay({
    kind: "page",
    container: viewportFrame,
    getIframe: () => iframe,
    getExpectedOrigin: () => activeHandle?.origin ?? "",
    captureCrop: backend.captureCrop ? (r) => backend.captureCrop!(r) : undefined,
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
    statusCard.replaceChildren();
    statusCard.hidden = false;
    if (iframe) iframe.hidden = true;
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
    helperAlive = false;
    helperReportedLoad = false;
    lastProxyNavPath = null;
    awaitingProxyNavAfterLoad = false;
    if (prev) {
      try {
        await backend.closeTab(prev.tabId);
      } catch {
        // Ignore close errors during switch/teardown.
      }
    }
  };

  const openLocalSite = async (
    targetSite: SiteInfo,
    initialPath = "/",
    openOpts?: { preserveHistory?: boolean },
  ) => {
    if (disposed) return;
    const cleanPath = normalizeSitePath(initialPath);
    selectedSiteId = targetSite.id;
    activeSite = targetSite;
    activeSiteStopped = false;
    if (!openOpts?.preserveHistory) {
      historyStack = [{ path: cleanPath, kind: "doc" }];
      historyIndex = 0;
    }
    addrInput.value = `${targetSite.host_label}${cleanPath === "/" ? "" : cleanPath}`;
    showStatus("Connecting…", `Opening ${targetSite.host_label}`);

    await closeActiveProxy();
    if (disposed) return;

    try {
      const handle = await backend.openTab(paneId, targetSite.id, appOrigin);
      if (disposed) {
        await backend.closeTab(handle.tabId);
        return;
      }
      activeHandle = handle;
      unsubTabNav =
        backend.onTabNavigated?.(handle.tabId, (navPath) => {
          if (disposed || activeHandle?.tabId !== handle.tabId) return;
          if (awaitingProxyNavAfterLoad && !helperReportedLoad) {
            awaitingProxyNavAfterLoad = false;
            lastProxyNavPath = null;
            commitProxyNav(navPath);
          } else {
            lastProxyNavPath = navPath;
          }
        }) ?? null;
      const startUrl =
        cleanPath !== "/"
          ? handle.startUrl.replace(/next=\/$/, `next=${encodeURIComponent(cleanPath)}`)
          : handle.startUrl;
      helperAlive = false;
      helperReportedLoad = false;
      lastProxyNavPath = null;
      awaitingProxyNavAfterLoad = false;
      mountIframe(startUrl);
      renderSiteSelect();
      notifyControls();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not open site.";
      showStatus("Couldn't open site", msg, {
        label: "Try again",
        run: () => void openLocalSite(targetSite, cleanPath, openOpts),
      });
    }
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
    helperAlive = false;
    helperReportedLoad = false;
    lastProxyNavPath = null;
    awaitingProxyNavAfterLoad = false;
    if (backend.navigateTab) {
      try {
        const freshUrl = await backend.navigateTab(handle.tabId, clean);
        if (disposed || activeHandle?.tabId !== handle.tabId || navSeq !== seq) return;
        mountIframe(freshUrl);
        return;
      } catch {
        // Fall through to helper goto if renew failed on a mock backend.
      }
    }
    postToSiteFrame({ type: "herdrup-nav-goto", path: clean });
  };

  const sendNavWithFallback = (msg: Record<string, unknown>, fallback: () => void) => {
    clearPendingNavFallback();
    if (!helperAlive) {
      fallback();
      return;
    }
    const seq = `nav_${++navSeq}`;
    pendingNavFallback = {
      nonce: seq,
      timer: setTimeout(() => {
        if (pendingNavFallback?.nonce === seq) {
          pendingNavFallback = null;
          helperAlive = false;
          fallback();
        }
      }, 200),
    };
    postToSiteFrame(msg);
  };

  const navigateRelative = (relPath: string) => {
    if (!activeHandle || !iframe) return;
    const clean = normalizeSitePath(relPath.startsWith("/") ? relPath : `/${relPath}`);
    pushHistory(clean, "doc");
    const currentSite = sites.find((s) => s.id === selectedSiteId);
    if (currentSite) {
      addrInput.value = `${currentSite.host_label}${clean === "/" ? "" : clean}`;
    }
    void navigateViaProxy(clean);
    notifyControls();
  };

  const goBack = () => {
    if (!activeHandle || !iframe || historyIndex <= 0) return;
    const leaving = historyStack[historyIndex]!;
    const target = historyStack[historyIndex - 1]!;
    historyIndex -= 1;
    const currentSite = sites.find((s) => s.id === selectedSiteId);
    if (currentSite) {
      addrInput.value = `${currentSite.host_label}${target.path === "/" ? "" : target.path}`;
    }
    notifyControls();
    if (leaving.kind === "spa" && helperAlive) {
      sendNavWithFallback({ type: "herdrup-nav-back" }, () => {
        void navigateViaProxy(target.path);
      });
      return;
    }
    void navigateViaProxy(target.path);
  };

  const reload = () => {
    if (activeHandle && iframe) {
      const target = currentVisitedPath();
      if (historyIndex >= 0 && historyIndex < historyStack.length) {
        historyStack[historyIndex] = { path: target, kind: "doc" };
      }
      // Always reload via a fresh one-time GET start URL on the same TabProxy:
      // works on helper-less pages (JSON/text/image/404/500/strict CSP), preserves
      // cookies and typed ports, and never resends a form POST.
      void navigateViaProxy(target);
      return;
    }
    void refreshSites();
  };

  const onFrameMessage = (ev: MessageEvent) => {
    if (disposed || !activeHandle || !iframe?.contentWindow) return;
    if (ev.source !== iframe.contentWindow) return;
    if (ev.origin !== activeHandle.origin) return;
    const d = ev.data as {
      type?: unknown;
      kind?: unknown;
      path?: unknown;
      canGoBack?: unknown;
      nonce?: unknown;
    } | null;
    if (!d) return;
    if (d.type === "herdrup-nav-ack") {
      clearPendingNavFallback();
      helperAlive = true;
      return;
    }
    if (d.type !== "herdrup-nav-state" || typeof d.path !== "string") return;
    if (!d.path.startsWith("/") || d.path.startsWith("//")) return;
    helperAlive = true;
    const kind = typeof d.kind === "string" ? d.kind : "load";
    if (kind === "replace") {
      if (historyIndex >= 0 && historyIndex < historyStack.length) {
        historyStack[historyIndex] = { path: d.path, kind: historyStack[historyIndex]!.kind };
      } else {
        pushHistory(d.path, "doc");
      }
    } else if (kind === "push" || kind === "hash") {
      pushHistory(d.path, "spa");
    } else if (kind === "pop") {
      if (d.path !== currentVisitedPath()) {
        if (historyIndex > 0 && historyStack[historyIndex - 1]!.path === d.path) {
          historyIndex -= 1;
        } else {
          pushHistory(d.path, "spa");
        }
      }
    } else {
      // Top-frame document load reported by the non-nested helper.
      helperReportedLoad = true;
      awaitingProxyNavAfterLoad = false;
      lastProxyNavPath = null;
      if (d.path !== currentVisitedPath()) {
        pushHistory(d.path, "doc");
      }
    }
    syncAddressBar(d.path);
    notifyControls();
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
    notifyControls();
  };

  const handlePublicUrl = async (url: string) => {
    addrInput.value = url;
    const plat = backend.platform();
    if (plat === "desktop") {
      try {
        await backend.openPublicSite(url);
        showStatus(
          "Opened in a clean window",
          `${url} opened in a separate window with no cookies or app access.`,
          {
            label: "Open again",
            run: () => void backend.openPublicSite(url),
          },
        );
        return;
      } catch {
        // Fall through to honest external browser fallback.
      }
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

  const submitAddress = async (raw: string) => {
    const parsed = parseAddressInput(raw);
    if (parsed.kind === "invalid") {
      showStatus("Invalid address", parsed.reason);
      return;
    }
    if (parsed.kind === "relative") {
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
    try {
      const opened = await backend.openPort(paneId, parsed.port);
      if (!sites.some((s) => s.id === opened.site.id)) {
        sites = [...sites, opened.site];
        renderSiteSelect();
      }
      await openLocalSite(opened.site, parsed.path);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Port could not be opened.";
      showStatus("Port unavailable", msg);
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
    if (displayed.length < 2) {
      siteSelect.hidden = true;
      siteSelect.disabled = true;
      return;
    }
    siteSelect.hidden = false;
    siteSelect.disabled = false;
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

  const retryStoppedSite = async () => {
    if (disposed || !activeSite) return;
    const target = activeSite;
    const targetPath = currentVisitedPath();
    try {
      const res = await backend.listSites(paneId);
      if (disposed) return;
      sites = res.sites ?? [];
      const exact = sites.find((s) => s.id === target.id);
      if (exact) {
        activeSite = exact;
        activeSiteStopped = false;
        renderSiteSelect();
        if (activeHandle && activeHandle.siteId === exact.id && iframe) {
          // Same site ID is back: keep the TabProxy (and its cookies/login) and reload.
          hideStatus();
          void navigateViaProxy(targetPath);
          return;
        }
        await openLocalSite(exact, targetPath, { preserveHistory: true });
        return;
      }
      const samePort = sites.find((s) => s.port === target.port);
      if (samePort) {
        await openLocalSite(samePort, targetPath, { preserveHistory: true });
        return;
      }
      renderSiteSelect();
      showStoppedSiteStatus(target);
    } catch {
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

  const showIdleOrOpenSite = async () => {
    if (activeSite) {
      const exact = sites.find((s) => s.id === activeSite!.id);
      if (exact) {
        activeSite = exact;
        if (activeSiteStopped) {
          activeSiteStopped = false;
          renderSiteSelect();
          if (activeHandle && activeHandle.siteId === exact.id && iframe) {
            hideStatus();
            void navigateViaProxy(currentVisitedPath());
            return;
          }
          await openLocalSite(exact, currentVisitedPath(), { preserveHistory: true });
          return;
        }
        if (!activeHandle || activeHandle.siteId !== exact.id) {
          await openLocalSite(exact);
        } else {
          hideStatus();
        }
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
    if (!activeHandle || activeHandle.siteId !== chosen.id) {
      await openLocalSite(chosen);
    } else {
      hideStatus();
    }
  };

  const refreshSites = async () => {
    if (disposed) return;
    try {
      const res = await backend.listSites(paneId);
      if (disposed) return;
      sites = res.sites ?? [];
      renderSiteSelect();
      if (pendingInitialUrl) {
        const reqUrl = pendingInitialUrl;
        pendingInitialUrl = "";
        if (opts.agentOpened) {
          const parsed = parseAddressInput(reqUrl);
          if (parsed.kind === "invalid") {
            showStatus("Invalid address", parsed.reason);
            return;
          }
          // Only a site already in the agent's own site list opens at once.
          const matched =
            (selectedSiteId ? sites.find((s) => s.id === selectedSiteId) : undefined) ??
            (parsed.kind === "localhost_port" ? sites.find((s) => s.port === parsed.port) : undefined);
          if (matched) {
            showAgentBanner(opts.agentOpened);
            await openLocalSite(matched, parsed.kind === "localhost_port" ? parsed.path : "/");
            return;
          }
          // Anything else requires explicit user consent via a quiet card (once).
          awaitingAgentConsent = true;
          agentBanner.hidden = true;
          addrInput.value = reqUrl;
          const agentName = opts.agentOpened.agentName || "Agent";
          const displayHost = formatHostForConsent(reqUrl, parsed);
          const detail =
            parsed.kind === "public"
              ? "Public websites open outside Herdrup in a separate window."
              : "This address is not in this agent's running sites. Allow it only if you expect it.";
          showStatus(
            `${agentName} wants to open ${displayHost}`,
            detail,
            {
              label: "Open",
              run: () => {
                awaitingAgentConsent = false;
                void submitAddress(reqUrl);
              },
            },
            {
              label: "Not now",
              run: () => {
                awaitingAgentConsent = false;
                void showIdleOrOpenSite();
              },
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
      await showIdleOrOpenSite();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not list sites.";
      showStatus("Sites unavailable", msg, {
        label: "Retry",
        run: () => void refreshSites(),
      });
    }
  };

  const getControls = (): ViewerControl[] => {
    const list: ViewerControl[] = [
      {
        id: "back",
        label: "Back",
        icon: "chevron-left",
        disabled: !activeHandle || historyIndex <= 0,
        run: goBack,
      },
      {
        id: "reload",
        label: "Reload",
        icon: "reload",
        run: reload,
      },
    ];
    if (!narrowPanel) {
      list.push({
        id: "width",
        label: phoneWidth ? "Desktop width" : "Phone width",
        icon: phoneWidth ? "desktop" : "phone",
        value: phoneWidth ? "phone" : "desktop",
        run: togglePhoneWidth,
      });
    }
    list.push({
      id: "comment",
      label: "Comment",
      icon: "comment",
      value: commentOverlay.isActive() ? "on" : "off",
      run: () => {
        commentOverlay.toggle();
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
    if (target) void openLocalSite(target);
  });

  addrForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    void submitAddress(addrInput.value);
  });

  viewportFrame.append(statusCard);
  if (opts.embedControlsInHost) {
    floatingPill.hidden = true;
    stage.append(viewportFrame);
  } else {
    stage.append(viewportFrame, floatingPill);
  }
  root.append(topBar, agentBanner, stage);

  if (opts.agentOpened && !opts.initialUrl) {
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
    resizeObserver = new ResizeObserver(() => syncNarrowPanel());
    resizeObserver.observe(root);
  }
  const onWindowResize = () => syncNarrowPanel();
  if (typeof window !== "undefined") {
    window.addEventListener("resize", onWindowResize);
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
      clearPendingNavFallback();
      resizeObserver?.disconnect();
      resizeObserver = null;
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", onWindowResize);
        window.removeEventListener("message", onFrameMessage);
      }
      unsubSites?.();
      commentOverlay.dispose();
      controlListeners.clear();
      void closeActiveProxy();
      root.replaceChildren();
    },
  };
}
