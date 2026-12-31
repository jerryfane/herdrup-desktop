// Universal Comment Mode overlay for:
// - Live agent sites (iframe, kind: "page")
// - Step 3 interactive pages (iframe, kind: "page")
// - PDF pages (canvas/page container, kind: "pdf")
// - Images (<img>, kind: "image")
//
// Enforces SPEC-step3-4.md §4, §8.10, and §9.8:
// - Picks count ONLY as the answer to a click/drag on OUR overlay (one-time nonce).
// - Screenshot is ALWAYS cut at OUR coordinates (native CapturePage crop or safe
//   same-document canvas/image crop; never a page-supplied canvas).
// - Exact message preview is shown before sending; multiple comments batch into one message.

import {
  CommentPickGate,
  buildImageCommentTarget,
  buildPdfCommentTarget,
  formatCommentMessage,
  type CommentDraftItem,
  type CommentTarget,
  type CommentTargetKind,
  type PickReplyPayload,
  type RectTuple,
} from "./commentModeModel";

type CommentMedia = { readonly element: HTMLImageElement | HTMLCanvasElement | null; page?: number; viewport?: HTMLElement };

export interface CommentSurfaceDescriptor {
  kind: CommentTargetKind;
  /** The host container that holds the iframe, PDF canvas, or image. */
  container: HTMLElement;
  /** For kind === "page": the iframe being inspected and its expected origin. */
  getIframe?: () => HTMLIFrameElement | null;
  /** Inset browsers freeze the visible page while a region is selected. */
  getPageSnapshot?: () => HTMLImageElement | null;
  getPagePath?: () => string;
  getExpectedOrigin?: () => string;
  /** Resolve the actual file surface under the pointer, not the toolbar's current page. */
  filePath?: string;
  getMediaAt?: (clientX: number, clientY: number) => CommentMedia | null;
  /** Preferred native screenshot cropper (Desk.SiteCaptureCrop -> Page.CapturePage). */
  captureCrop?: (rect: { x: number; y: number; width: number; height: number }) => Promise<Blob | null>;
  /** Called when the user confirms sending the previewed comment batch. */
  onSend: (message: string, attachments: { name: string; blob: Blob }[]) => Promise<void> | void;
  /** Called whenever active state or draft count changes. */
  onStateChange?: () => void;
}

const DEFAULT_CLICK_BOX = { w: 148, h: 48 };
const MIN_DRAG_PX = 10;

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

/** An agent's page can follow a link to a file beside it: that comment is not about the opened file. */
function showsOpenedFile(iframe: HTMLIFrameElement, urlPath: unknown): boolean {
  return typeof urlPath === "string" && URL.canParse(iframe.src)
    && new URL(iframe.src).pathname === urlPath.split("?")[0];
}

export class CommentOverlay {
  private readonly desc: CommentSurfaceDescriptor;
  private readonly gate = new CommentPickGate();
  private readonly overlayEl = el("div", "lb-comment-overlay");
  private readonly highlightEl = el("div", "lb-comment-highlight");
  private readonly dragEl = el("div", "lb-comment-drag-box");
  private readonly popoverEl = el("div", "lb-comment-popover");
  private readonly batchBarEl = el("div", "lb-comment-batch");
  private readonly previewModalEl = el("div", "lb-comment-preview-backdrop");

  private drafts: CommentDraftItem[] = [];
  private nextId = 1;
  private activeTarget: CommentTarget | null = null;
  /** The opened file. For a page only once it answered that it still shows that file: a linked text or picture never answers. */
  private activeFilePath: string | undefined;
  private activeLocalRect: RectTuple | null = null;
  /** The media itself, not its element: a PDF's zoom replaces the canvas under an open comment. */
  private activePart: { media: CommentMedia; normalizedRect: RectTuple } | undefined;
  private captureSeq = 0;
  private activeBlob: Blob | null = null;
  private activeDataUrl: string | null = null;
  private activeCapturePromise: Promise<void> | null = null;
  private dragStart: { x: number; y: number; pointerId: number; media?: CommentMedia | null } | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private lastObservedSize: { w: number; h: number } | null = null;
  private trackedIframe: HTMLIFrameElement | null = null;
  private disposed = false;

  private readonly handleIframeLoad = () => {
    if (!this.disposed && (!this.popoverEl.hidden || !this.highlightEl.hidden)) {
      this.hidePopover();
    }
  };

  private readonly handleContainerScroll = () => {
    if (!this.disposed && (!this.popoverEl.hidden || !this.highlightEl.hidden)) {
      this.hidePopover();
    }
  };

  private readonly handleWindowMessage = (ev: MessageEvent) => {
    if (this.disposed || this.desc.kind !== "page") return;
    const iframe = this.desc.getIframe?.() ?? null;
    const expectedOrigin = this.desc.getExpectedOrigin?.() ?? "";
    const sourceMatches = Boolean(iframe && ev.source === iframe.contentWindow);

    // The outline is stale once the page scrolled. The comment stays: a page can
    // scroll by itself, and that must not take the words the person is typing.
    if (
      sourceMatches &&
      (expectedOrigin === "*" || ev.origin === expectedOrigin) &&
      ev.data &&
      typeof ev.data === "object" &&
      (ev.data as { type?: unknown }).type === "herdrup-page-scrolled"
    ) {
      this.highlightEl.hidden = true;
      return;
    }

    const overlayBounds = this.overlayEl.getBoundingClientRect();
    const iframeBounds = iframe?.getBoundingClientRect();
    const iframeOffset = iframeBounds
      ? { x: iframeBounds.left - overlayBounds.left, y: iframeBounds.top - overlayBounds.top }
      : { x: 0, y: 0 };

    const target = this.gate.acceptReply(ev.data as PickReplyPayload, {
      origin: ev.origin,
      expectedOrigin,
      sourceMatches,
      iframeOffset,
      containerBounds: {
        width: overlayBounds.width || this.desc.container.clientWidth || 640,
        height: overlayBounds.height || this.desc.container.clientHeight || 480,
      },
    });
    if (!target) return;
    this.activeTarget = target;
    this.activeFilePath = iframe && showsOpenedFile(iframe, (ev.data as PickReplyPayload).url_path)
      ? this.desc.filePath
      : undefined;
    this.updatePopoverSubtitle(target.uiSubtitle);

    // If the gate snapped to the clicked element's rect, align the highlight
    // box, popover position, and screenshot crop to the exact same region.
    const snapped: RectTuple = {
      x: target.rect[0],
      y: target.rect[1],
      w: target.rect[2],
      h: target.rect[3],
    };
    const prev = this.activeLocalRect;
    const changed =
      !prev ||
      Math.round(prev.x) !== snapped.x ||
      Math.round(prev.y) !== snapped.y ||
      Math.round(prev.w) !== snapped.w ||
      Math.round(prev.h) !== snapped.h;
    if (changed) {
      this.activeLocalRect = snapped;
      this.setBoxStyle(this.highlightEl, snapped);
      this.positionPopover(snapped);
      this.startCaptureForRect(snapped);
    }
  };

  private readonly handleKeyDown = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || ev.defaultPrevented || ev.isComposing || !this.gate.isActive()) return;
    if (ev.currentTarget !== this.desc.container && !this.overlayEl.getClientRects().length) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (!this.previewModalEl.hidden) {
      this.previewModalEl.hidden = true;
    } else if (!this.popoverEl.hidden) {
      this.hidePopover();
      this.overlayEl.focus({ preventScroll: true });
    } else {
      this.setActive(false);
    }
  };

  constructor(desc: CommentSurfaceDescriptor) {
    this.desc = desc;

    this.overlayEl.hidden = true;
    this.overlayEl.tabIndex = -1;
    this.overlayEl.setAttribute("role", "region");
    this.overlayEl.setAttribute("aria-label", "Comment mode overlay");

    this.highlightEl.hidden = true;
    this.dragEl.hidden = true;
    this.popoverEl.hidden = true;
    this.batchBarEl.hidden = true;
    this.previewModalEl.hidden = true;

    this.overlayEl.append(this.highlightEl, this.dragEl);
    this.desc.container.append(
      this.overlayEl,
      this.popoverEl,
      this.batchBarEl,
      this.previewModalEl,
    );

    // Keep image pan/zoom from capturing drags or clicks on the popover,
    // draft bar and preview controls as well as on the selection surface.
    if (this.desc.kind === "image") {
      const ownGesture = (ev: Event) => ev.stopPropagation();
      for (const layer of [this.overlayEl, this.popoverEl, this.batchBarEl, this.previewModalEl]) {
        layer.addEventListener("pointerdown", ownGesture);
        layer.addEventListener("dblclick", ownGesture);
        layer.addEventListener("wheel", ownGesture);
        layer.addEventListener("gesturestart", ownGesture);
        layer.addEventListener("gesturechange", ownGesture);
      }
    }
    this.overlayEl.addEventListener("pointerdown", this.onPointerDown);
    this.overlayEl.addEventListener("pointermove", this.onPointerMove);
    this.overlayEl.addEventListener("pointerup", this.onPointerUp);
    this.overlayEl.addEventListener("lostpointercapture", (ev) => {
      if (ev.pointerId === this.dragStart?.pointerId) this.cancelDrag();
    });

    if (typeof window !== "undefined") {
      window.addEventListener("message", this.handleWindowMessage);
      window.addEventListener("keydown", this.handleKeyDown);
    }
    // Consume Escape from the editor before it bubbles to the enclosing tools panel.
    this.desc.container.addEventListener("keydown", this.handleKeyDown);
    this.desc.container.addEventListener("scroll", this.handleContainerScroll, true);
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver((entries) => {
        if (this.disposed) return;
        const rect = entries[0]?.contentRect;
        const w = Math.round(rect ? rect.width : this.desc.container.clientWidth);
        const h = Math.round(rect ? rect.height : this.desc.container.clientHeight);
        if (!this.lastObservedSize) {
          this.lastObservedSize = { w, h };
          return;
        }
        const last = this.lastObservedSize;
        if (last.w === w && last.h === h) return;
        this.lastObservedSize = { w, h };
        if (this.popoverEl.hidden && this.highlightEl.hidden) return;
        // Android's keyboard makes the page lower while the comment is typed. A page
        // keeps its place then, unless a frozen picture is stretched over it; an image
        // moves and shrinks, so its marked part is found again.
        if (last.w === w && this.activeLocalRect && !this.desc.getPageSnapshot?.()) {
          this.followMedia();
        } else {
          this.hidePopover();
        }
      });
      this.resizeObserver.observe(this.desc.container);
    }
  }

  /** The marked part is found again after its image or PDF page moved, changed size or was drawn anew. */
  followMedia(): void {
    if (!this.activeLocalRect) return;
    const element = this.activePart?.media.element;
    if (this.activePart && element) {
      const { normalizedRect } = this.activePart;
      const bounds = this.overlayEl.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      this.activeLocalRect = {
        x: box.left - bounds.left + normalizedRect.x * box.width,
        y: box.top - bounds.top + normalizedRect.y * box.height,
        w: normalizedRect.w * box.width,
        h: normalizedRect.h * box.height,
      };
      this.setBoxStyle(this.highlightEl, this.activeLocalRect);
    }
    this.positionPopover(this.activeLocalRect);
  }

  private bindIframeLoad(): void {
    const iframe = this.desc.getIframe?.() ?? null;
    if (iframe === this.trackedIframe) return;
    if (this.trackedIframe) {
      this.trackedIframe.removeEventListener("load", this.handleIframeLoad);
    }
    this.trackedIframe = iframe;
    if (iframe) {
      iframe.addEventListener("load", this.handleIframeLoad);
    }
  }

  isActive(): boolean {
    return this.gate.isActive();
  }

  draftCount(): number {
    return this.drafts.length;
  }

  getDrafts(): readonly CommentDraftItem[] {
    return this.drafts;
  }

  setActive(on: boolean): void {
    if (this.disposed) return;
    this.gate.setActive(on);
    this.overlayEl.hidden = !on;
    this.desc.container.classList.toggle("lb-comment-active", on);
    if (!on) {
      this.cancelDrag();
      this.hidePopover();
      this.previewModalEl.hidden = true;
    }
    this.desc.onStateChange?.();
  }

  toggle(): boolean {
    const next = !this.gate.isActive();
    this.setActive(next);
    return next;
  }

  /** Re-appends overlay nodes after the host container calls replaceChildren(). */
  reattach(): void {
    if (this.disposed) return;
    if (this.overlayEl.parentElement !== this.desc.container) {
      // A detached layer can miss both pointerup and lostpointercapture.
      this.cancelDrag();
      this.desc.container.append(
        this.overlayEl,
        this.popoverEl,
        this.batchBarEl,
        this.previewModalEl,
      );
    }
  }

  /** Programmatic pick helper for tests and keyboard accessibility. */
  async pickAt(localRect: RectTuple, fallbackSubtitle?: string): Promise<void> {
    if (!this.gate.isActive()) return;
    const bounds = this.overlayEl.getBoundingClientRect();
    const maxW = bounds.width || this.desc.container.clientWidth || 640;
    const maxH = bounds.height || this.desc.container.clientHeight || 480;
    const x = Math.max(0, Math.min(maxW - 1, localRect.x));
    const y = Math.max(0, Math.min(maxH - 1, localRect.y));
    const w = Math.max(1, Math.min(maxW - x, localRect.w));
    const h = Math.max(1, Math.min(maxH - y, localRect.h));
    await this.commitSelectionRect({ x, y, w, h }, fallbackSubtitle);
  }

  private cancelDrag(): void {
    this.dragStart = null;
    this.dragEl.hidden = true;
  }

  private onPointerDown = (ev: PointerEvent) => {
    if (!this.gate.isActive() || ev.button !== 0) return;
    if (this.dragStart) return;
    const bounds = this.overlayEl.getBoundingClientRect();
    const x = Math.max(0, ev.clientX - bounds.left);
    const y = Math.max(0, ev.clientY - bounds.top);
    const media = this.desc.getMediaAt?.(ev.clientX, ev.clientY);
    this.dragStart = { x, y, pointerId: ev.pointerId, media };
    this.dragEl.hidden = false;
    this.setBoxStyle(this.dragEl, { x, y, w: 0, h: 0 });
    this.overlayEl.setPointerCapture?.(ev.pointerId);
  };

  private onPointerMove = (ev: PointerEvent) => {
    if (!this.dragStart || ev.pointerId !== this.dragStart.pointerId) return;
    const bounds = this.overlayEl.getBoundingClientRect();
    const curX = Math.max(0, Math.min(bounds.width, ev.clientX - bounds.left));
    const curY = Math.max(0, Math.min(bounds.height, ev.clientY - bounds.top));
    const rect: RectTuple = {
      x: Math.min(this.dragStart.x, curX),
      y: Math.min(this.dragStart.y, curY),
      w: Math.abs(curX - this.dragStart.x),
      h: Math.abs(curY - this.dragStart.y),
    };
    this.setBoxStyle(this.dragEl, rect);
  };

  private onPointerUp = (ev: PointerEvent) => {
    const start = this.dragStart;
    if (!start || ev.pointerId !== start.pointerId) return;
    this.cancelDrag();

    const bounds = this.overlayEl.getBoundingClientRect();
    const endX = Math.max(0, Math.min(bounds.width, ev.clientX - bounds.left));
    const endY = Math.max(0, Math.min(bounds.height, ev.clientY - bounds.top));
    const dx = Math.abs(endX - start.x);
    const dy = Math.abs(endY - start.y);

    let localRect: RectTuple;
    let clickPoint: { x: number; y: number } | undefined;
    let allowSnap = false;
    if (dx >= MIN_DRAG_PX && dy >= MIN_DRAG_PX) {
      localRect = {
        x: Math.min(start.x, endX),
        y: Math.min(start.y, endY),
        w: dx,
        h: dy,
      };
    } else {
      // Single click: create a fallback target box centered on OUR click
      // coordinates, and allow snapping to the clicked element's rect once
      // verified to contain (endX, endY).
      const w = Math.min(DEFAULT_CLICK_BOX.w, Math.max(40, bounds.width));
      const h = Math.min(DEFAULT_CLICK_BOX.h, Math.max(32, bounds.height));
      localRect = {
        x: Math.max(0, Math.min(bounds.width - w, endX - w / 2)),
        y: Math.max(0, Math.min(bounds.height - h, endY - h / 2)),
        w,
        h,
      };
      clickPoint = { x: endX, y: endY };
      allowSnap = true;
    }

    void this.commitSelectionRect(localRect, undefined, { clickPoint, allowSnap, media: start.media });
  };

  private startCaptureForRect(localRect: RectTuple, crop?: MediaCrop): void {
    this.activeBlob = null;
    this.activeDataUrl = null;
    const seq = ++this.captureSeq;
    const p = this.captureAtOurRect(localRect, crop).then(async (blob) => {
      if (!blob || this.disposed || this.captureSeq !== seq) return;
      const dataUrl = await blobToDataUrl(blob);
      if (!this.disposed && this.captureSeq === seq) {
        this.activeBlob = blob;
        this.activeDataUrl = dataUrl;
      }
    });
    this.activeCapturePromise = p;
  }

  private async commitSelectionRect(
    localRect: RectTuple,
    fallbackSubtitle?: string,
    snapOpts?: { clickPoint?: { x: number; y: number }; allowSnap?: boolean; media?: CommentMedia | null },
  ): Promise<void> {
    this.bindIframeLoad();
    const bounds = this.overlayEl.getBoundingClientRect();
    const clickX = snapOpts?.clickPoint?.x ?? localRect.x + localRect.w / 2;
    const clickY = snapOpts?.clickPoint?.y ?? localRect.y + localRect.h / 2;
    let crop: MediaCrop | undefined;
    let part: typeof this.activePart;
    if (this.desc.kind === "page") {
      const containerW = Math.max(1, bounds.width || 1);
      const containerH = Math.max(1, bounds.height || 1);
      const pending = this.gate.beginPick(localRect, {
        clickPoint: { x: clickX, y: clickY },
        allowSnap: Boolean(snapOpts?.allowSnap),
      });
      this.activeTarget = {
        kind: "page",
        url_path: this.desc.getPagePath?.() ?? "/",
        viewport: [Math.round(containerW), Math.round(containerH)],
        rect: [
          Math.round(localRect.x),
          Math.round(localRect.y),
          Math.round(localRect.w),
          Math.round(localRect.h),
        ],
        uiSubtitle: fallbackSubtitle || "Selected region",
      };

      const iframe = this.desc.getIframe?.() ?? null;
      const expectedOrigin = this.desc.getExpectedOrigin?.() ?? "";
      if (pending && iframe?.contentWindow && expectedOrigin) {
        const iframeBounds = iframe.getBoundingClientRect();
        const iframeClickX = Math.round(clickX - (iframeBounds.left - bounds.left));
        const iframeClickY = Math.round(clickY - (iframeBounds.top - bounds.top));
        try {
          iframe.contentWindow.postMessage(
            { type: "herdrup-pick-query", nonce: pending.nonce, x: iframeClickX, y: iframeClickY },
            expectedOrigin === "null" ? "*" : expectedOrigin,
          );
        } catch {
          // Cross-origin frame without picker helper still works with our coordinates.
        }
      }
    } else {
      // Keyboard picks have no pointer-down. A press in the gap between pages
      // explicitly has no target, even if the drag later crosses a page.
      const media = snapOpts?.media === undefined
        ? this.desc.getMediaAt?.(bounds.left + clickX, bounds.top + clickY)
        : snapOpts.media;
      const element = media?.element;
      if (!element) return this.hidePopover();
      const box = element.getBoundingClientRect();
      const left = box.left - bounds.left;
      const top = box.top - bounds.top;
      const viewport = media.viewport;
      const clip = viewport?.getBoundingClientRect();
      const clipX = viewport && clip ? clip.left + viewport.clientLeft - bounds.left : left;
      const clipY = viewport && clip ? clip.top + viewport.clientTop - bounds.top : top;
      const x = Math.max(localRect.x, left, clipX);
      const y = Math.max(localRect.y, top, clipY);
      const w = Math.min(localRect.x + localRect.w, left + box.width, clipX + (viewport?.clientWidth ?? box.width)) - x;
      const h = Math.min(localRect.y + localRect.h, top + box.height, clipY + (viewport?.clientHeight ?? box.height)) - y;
      if (w <= 0 || h <= 0) return this.hidePopover();
      localRect = { x, y, w, h };
      const normalizedRect = {
        x: (x - left) / box.width, y: (y - top) / box.height,
        w: w / box.width, h: h / box.height,
      };
      crop = { element, normalizedRect };
      part = { media, normalizedRect };
      if (this.desc.kind === "pdf") {
        if (!media.page) return this.hidePopover();
        this.activeTarget = buildPdfCommentTarget({ page: media.page, normalizedRect });
      } else {
        this.activeTarget = buildImageCommentTarget({ normalizedRect });
      }
    }
    this.activeFilePath = this.desc.kind === "page" ? undefined : this.desc.filePath;

    this.activeLocalRect = localRect;
    this.activePart = part;
    this.highlightEl.hidden = false;
    this.setBoxStyle(this.highlightEl, localRect);
    this.showPopover(localRect, this.activeTarget.uiSubtitle);
    this.startCaptureForRect(localRect, crop);
    if (this.activeCapturePromise) {
      await this.activeCapturePromise;
    }
  }

  private async captureAtOurRect(localRect: RectTuple, crop?: MediaCrop): Promise<Blob | null> {
    const bounds = this.overlayEl.getBoundingClientRect();
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;

    const snapshot = this.desc.getPageSnapshot?.();
    if (snapshot) {
      // Crop the frozen WebKit snapshot, not the live view behind it.
      return cropMediaElement({
        element: snapshot,
        normalizedRect: {
          x: localRect.x / bounds.width, y: localRect.y / bounds.height,
          w: localRect.w / bounds.width, h: localRect.h / bounds.height,
        },
      });
    }
    // 1. Prefer native Page.CapturePage() crop (desktop).
    if (this.desc.captureCrop) {
      try {
        const blob = await this.desc.captureCrop({
          x: Math.round((bounds.left + localRect.x) * dpr),
          y: Math.round((bounds.top + localRect.y) * dpr),
          width: Math.max(1, Math.round(localRect.w * dpr)),
          height: Math.max(1, Math.round(localRect.h * dpr)),
        });
        if (blob) return blob;
      } catch {
        // Fall through to safe local media crop for PDF/image.
      }
    }

    // 2. For PDF canvas or Image elements (our own trusted DOM), crop directly via offscreen canvas.
    return crop ? cropMediaElement(crop) : null;
  }

  private showPopover(localRect: RectTuple, subtitle: string): void {
    this.popoverEl.replaceChildren();
    this.popoverEl.hidden = false;

    const input = el("textarea", "lb-comment-input");
    input.rows = 2;
    input.placeholder = "Tell the agent what to change…";
    input.setAttribute("aria-label", "Comment for the agent");

    const footer = el("div", "lb-comment-popover-footer");
    const sub = el("span", "lb-comment-target-label", subtitle);

    const actions = el("div", "lb-comment-popover-actions");
    const addBtn = el("button", "lb-btn lb-btn-quiet", "Add");
    addBtn.type = "button";
    const sendBtn = el("button", "lb-btn lb-btn-primary", "Send");
    sendBtn.type = "button";

    const commitCurrentDraft = (): CommentDraftItem | null => {
      const text = input.value.trim();
      if (!text || !this.activeTarget) return null;
      const id = this.nextId++;
      const item: CommentDraftItem = {
        id,
        comment: text,
        target: { ...this.activeTarget, file_path: this.activeFilePath },
        attachmentName: `comment-${id}.png`,
        screenshotBlob: this.activeBlob ?? undefined,
        screenshotDataUrl: this.activeDataUrl ?? undefined,
      };
      this.drafts.push(item);
      this.renderBatchBar();
      this.desc.onStateChange?.();
      return item;
    };

    const finish = async (preview: boolean) => {
      // A late helper may refine this pick and start a new crop. A different
      // pick replaces the input and must never inherit the old comment.
      let capture;
      do {
        capture = this.activeCapturePromise;
        if (capture) await capture;
        if (this.disposed || this.popoverEl.hidden || input.parentElement !== this.popoverEl) return;
      } while (capture !== this.activeCapturePromise);
      if (this.desc.getPageSnapshot?.() && !this.activeBlob) {
        input.setCustomValidity("Couldn't capture this area. Select another area and try again.");
        input.reportValidity();
        return;
      }
      if (!commitCurrentDraft() && (!preview || this.drafts.length === 0)) {
        input.focus();
        return;
      }
      this.hidePopover();
      if (preview) this.openPreviewModal();
    };
    addBtn.onclick = () => finish(false);
    sendBtn.onclick = () => finish(true);

    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        sendBtn.click();
      }
    });

    actions.append(addBtn, sendBtn);
    footer.append(sub, actions);
    this.popoverEl.append(input, footer);
    this.positionPopover(localRect);
    input.focus();
  }

  private positionPopover(localRect: RectTuple): void {
    // Anchor cleanly beside the highlighted region if room on the right;
    // otherwise place below (or above if near bottom) so it doesn't cover the selection.
    // A zoom can carry the selection out of view: the box and its text always stay inside.
    const containerW = this.desc.container.clientWidth || 640;
    const containerH = this.desc.container.clientHeight || 480;
    const popW = 296;
    const popH = 128;
    const within = (value: number, size: number, room: number) => Math.max(12, Math.min(room - size - 12, value));
    const rightSpace = containerW - (localRect.x + localRect.w + 12);
    let left: number;
    let top: number;
    if (rightSpace >= popW + 12) {
      left = localRect.x + localRect.w + 12;
      top = localRect.y;
    } else {
      left = localRect.x;
      const belowTop = localRect.y + localRect.h + 10;
      top = belowTop + popH + 12 <= containerH ? belowTop : localRect.y - popH - 10;
    }
    this.popoverEl.style.left = `${Math.round(within(left, popW, containerW))}px`;
    this.popoverEl.style.top = `${Math.round(within(top, popH, containerH))}px`;
  }

  private async sendCurrentDrafts(): Promise<void> {
    if (this.drafts.length === 0) return;
    const msg = formatCommentMessage(this.drafts);
    const attachments = this.drafts
      .filter((d): d is CommentDraftItem & { screenshotBlob: Blob } => Boolean(d.screenshotBlob))
      .map((d) => ({ name: d.attachmentName, blob: d.screenshotBlob }));
    await this.desc.onSend(msg, attachments);
    this.drafts = [];
    this.renderBatchBar();
    this.previewModalEl.hidden = true;
    this.setActive(false);
  }

  private updatePopoverSubtitle(subtitle: string): void {
    const node = this.popoverEl.querySelector(".lb-comment-target-label");
    if (node) node.textContent = subtitle;
  }

  private hidePopover(): void {
    this.popoverEl.hidden = true;
    this.highlightEl.hidden = true;
    this.activeTarget = null;
    this.activeLocalRect = null;
    this.activePart = undefined;
    this.captureSeq++;
    this.activeBlob = null;
    this.activeDataUrl = null;
    this.activeCapturePromise = null;
  }

  private renderBatchBar(): void {
    this.batchBarEl.replaceChildren();
    if (this.drafts.length === 0) {
      this.batchBarEl.hidden = true;
      return;
    }
    this.batchBarEl.hidden = false;
    const countLabel = el(
      "span",
      "lb-batch-count",
      `${this.drafts.length} ${this.drafts.length === 1 ? "comment" : "comments"} ready`,
    );
    const reviewBtn = el("button", "lb-btn lb-btn-primary", "Review & send");
    reviewBtn.type = "button";
    reviewBtn.onclick = () => this.openPreviewModal();

    const clearBtn = el("button", "lb-btn lb-btn-quiet", "Clear");
    clearBtn.type = "button";
    clearBtn.onclick = () => {
      this.drafts = [];
      this.renderBatchBar();
      this.desc.onStateChange?.();
    };

    this.batchBarEl.append(countLabel, reviewBtn, clearBtn);
  }

  /** Shows collected comments with cropped thumbnails and a closed fold for the raw payload. */
  openPreviewModal(): void {
    if (this.drafts.length === 0) return;
    this.previewModalEl.replaceChildren();
    this.previewModalEl.hidden = false;

    const card = el("div", "lb-preview-card");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-label", "Review comments before sending");

    const title = el(
      "h3",
      "lb-preview-title",
      this.drafts.length === 1 ? "Review comment" : `Review ${this.drafts.length} comments`,
    );
    const list = el("ul", "lb-preview-items");
    this.drafts.forEach((d, idx) => {
      const li = el("li", "lb-preview-item");
      const main = el("div", "lb-preview-item-main");
      if (d.screenshotDataUrl) {
        const thumb = document.createElement("img");
        thumb.className = "lb-preview-thumb";
        thumb.src = d.screenshotDataUrl;
        thumb.alt = `Cropped preview for comment ${idx + 1}`;
        main.append(thumb);
      }
      const copy = el("div", "lb-preview-item-copy");
      copy.append(
        el("span", "lb-preview-item-text", `${idx + 1}. ${d.comment}`),
        el("span", "lb-preview-item-sub", d.target.uiSubtitle),
      );
      main.append(copy);

      const remove = el("button", "lb-btn lb-btn-quiet", "Remove");
      remove.type = "button";
      remove.onclick = () => {
        this.drafts = this.drafts.filter((x) => x.id !== d.id);
        this.renderBatchBar();
        this.desc.onStateChange?.();
        if (this.drafts.length === 0) {
          this.previewModalEl.hidden = true;
        } else {
          this.openPreviewModal();
        }
      };
      li.append(main, remove);
      list.append(li);
    });

    const formatted = formatCommentMessage(this.drafts);
    const details = document.createElement("details");
    details.className = "lb-preview-details";
    const summary = el("summary", "lb-preview-summary", "What the agent gets");
    const pre = el("pre", "lb-preview-payload", formatted);
    details.append(summary, pre);

    const actions = el("div", "lb-preview-actions");
    const cancelBtn = el("button", "lb-btn lb-btn-quiet", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.onclick = () => {
      this.previewModalEl.hidden = true;
    };

    const confirmBtn = el("button", "lb-btn lb-btn-primary", "Send to agent");
    confirmBtn.type = "button";
    confirmBtn.onclick = async () => {
      confirmBtn.disabled = true;
      try {
        await this.sendCurrentDrafts();
      } finally {
        confirmBtn.disabled = false;
      }
    };

    actions.append(cancelBtn, confirmBtn);
    card.append(title, list, details, actions);
    this.previewModalEl.append(card);
  }

  private setBoxStyle(node: HTMLElement, r: RectTuple): void {
    node.style.left = `${Math.round(r.x)}px`;
    node.style.top = `${Math.round(r.y)}px`;
    node.style.width = `${Math.max(1, Math.round(r.w))}px`;
    node.style.height = `${Math.max(1, Math.round(r.h))}px`;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.gate.setActive(false);
    if (typeof window !== "undefined") {
      window.removeEventListener("message", this.handleWindowMessage);
      window.removeEventListener("keydown", this.handleKeyDown);
    }
    this.desc.container.removeEventListener("keydown", this.handleKeyDown);
    this.desc.container.removeEventListener("scroll", this.handleContainerScroll, true);
    if (this.trackedIframe) {
      this.trackedIframe.removeEventListener("load", this.handleIframeLoad);
      this.trackedIframe = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.overlayEl.remove();
    this.popoverEl.remove();
    this.batchBarEl.remove();
    this.previewModalEl.remove();
  }
}

interface MediaCrop {
  element: HTMLImageElement | HTMLCanvasElement;
  normalizedRect: RectTuple;
}

function cropMediaElement({ element: media, normalizedRect: rect }: MediaCrop): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      const natW = media instanceof HTMLImageElement ? media.naturalWidth : media.width;
      const natH = media instanceof HTMLImageElement ? media.naturalHeight : media.height;
      if (!natW || !natH) {
        resolve(null);
        return;
      }
      const sx = Math.min(natW - 1, Math.round(rect.x * natW));
      const sy = Math.min(natH - 1, Math.round(rect.y * natH));
      const sw = Math.max(1, Math.min(natW - sx, Math.round(rect.w * natW)));
      const sh = Math.max(1, Math.min(natH - sy, Math.round(rect.h * natH)));

      const canvas = document.createElement("canvas");
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(null);
        return;
      }
      ctx.drawImage(media, sx, sy, sw, sh, 0, 0, sw, sh);
      canvas.toBlob((blob) => resolve(blob), "image/png");
    } catch {
      resolve(null);
    }
  });
}

function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}
