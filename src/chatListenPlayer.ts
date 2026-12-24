// Layout D composer swap player for Listen-to-replies (ported from iOS ChatListenComposerSwap,
// ChatListenPlayerBar and ListenProgressBars in App/ChatView.swift).
//
// While a reply is preparing, playing, paused or failed, the composer card takes `.is-listening`:
// its normal children stay mounted underneath (hidden via CSS) so the user's draft is preserved,
// and the player fills the exact same card. Clicking × stops playback and brings the composer back.

import {
  formatListenSpeed,
  formatListenTime,
  listenProgressBarLevels,
  type ReplyListener,
  type ReplyListenerSnapshot,
} from "./replyListener";

const SVG_NS = "http://www.w3.org/2000/svg";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function createSvgEl(tag: string): SVGElement {
  return typeof document.createElementNS === "function"
    ? document.createElementNS(SVG_NS, tag)
    : (document.createElement(tag) as unknown as SVGElement);
}

function svgIcon(paths: string[], viewBox = "0 0 16 16", size = 14): SVGSVGElement {
  const svg = createSvgEl("svg") as SVGSVGElement;
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "currentColor");
  for (const d of paths) {
    const path = createSvgEl("path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

function strokeIcon(paths: string[], viewBox = "0 0 16 16", size = 14): SVGSVGElement {
  const svg = createSvgEl("svg") as SVGSVGElement;
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const d of paths) {
    const path = createSvgEl("path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

const SPEAKER_PATHS = [
  "M2.5 6.2h2.4l3.1-2.7v9L4.9 9.8H2.5a.5.5 0 0 1-.5-.5V6.7a.5.5 0 0 1 .5-.5Z",
  "M10.5 5.4a3.6 3.6 0 0 1 0 5.2",
  "M12.4 3.6a6 6 0 0 1 0 8.8",
];
const PLAY_PATHS = ["M4.5 3.2 13 8l-8.5 4.8V3.2Z"];
const PAUSE_PATHS = ["M4.2 3.2h2.6v9.6H4.2V3.2Z", "M9.2 3.2h2.6v9.6H9.2V3.2Z"];
const STOP_PATHS = ["M4 4l8 8", "M12 4l-8 8"];

/** Creates the compact "Listen" button shown under agent replies in Chat. */
export function createListenButton(onClick: () => void): HTMLButtonElement {
  // Ghost (no fill or edge until hovered), like iOS's plain dim "Listen": the agent pane
  // otherwise turns every button into a raised secondary pill.
  const btn = el("button", "chat-listen-btn button-plain button-compact");
  btn.type = "button";
  btn.dataset.testid = "chat-listen";
  btn.setAttribute("aria-label", "Listen to reply");
  btn.append(strokeIcon(SPEAKER_PATHS, "0 0 16 16", 13), el("span", "", "Listen"));
  btn.onclick = event => {
    event.stopPropagation();
    onClick();
  };
  return btn;
}

export class ChatListenPlayer {
  readonly root = el("div", "chat-listen-player");
  private readonly draftNotice = el("div", "chat-listen-draft-kept", "Draft kept \u00b7 click \u00d7 to keep typing");
  private readonly body = el("div", "chat-listen-body");

  // Preparing row
  private readonly preparingRow = el("div", "chat-listen-row");
  private readonly preparingStatus = el("span", "chat-listen-status", "Preparing audio\u2026");

  // Playing / Paused row
  private readonly playbackRow = el("div", "chat-listen-row");
  private readonly playPauseBtn = el("button", "icon-button icon-button-round chat-listen-play-pause");
  private readonly playbackStatus = el("span", "chat-listen-status");
  private readonly timeLabel = el("span", "chat-listen-time");
  private readonly barsCanvas = el("canvas", "chat-listen-bars");
  private readonly speedBtn = el("button", "button-plain button-compact chat-listen-speed");

  // Failed block
  private readonly failedWrap = el("div", "chat-listen-failed");
  private readonly failedStatus = el("span", "chat-listen-error-text");
  private readonly openVoiceSettingsBtn = el("button", "button-text button-compact chat-listen-action-primary", "Open Voice settings");
  private readonly retryBtn = el("button", "button-text button-compact chat-listen-action-primary", "Retry");
  private readonly deviceVoiceBtn = el("button", "button-plain button-compact chat-listen-action-secondary", "Use device voice");

  private readonly unsubscribe: () => void;
  private lastActive = false;
  private lastPhase: string = "";

  constructor(
    private readonly composerCard: HTMLElement,
    private readonly listener: ReplyListener,
    private readonly hasDraft: () => boolean,
    private readonly onLayoutChange: () => void,
    private readonly onOpenVoiceSettings?: () => void,
  ) {
    this.root.dataset.testid = "listen-player";
    this.root.hidden = true;

    this.draftNotice.dataset.testid = "listen-draft-kept";
    this.draftNotice.hidden = true;

    // Preparing UI
    const spinner = el("span", "chat-listen-spinner");
    spinner.setAttribute("aria-hidden", "true");
    this.preparingRow.append(spinner, this.preparingStatus, this.makeStopButton());

    // Playback UI
    this.playPauseBtn.type = "button";
    this.playPauseBtn.dataset.testid = "listen-play-pause";
    this.playPauseBtn.onclick = () => this.listener.togglePlayPause();

    const middle = el("div", "chat-listen-middle");
    const topLine = el("div", "chat-listen-topline");
    this.timeLabel.dataset.testid = "listen-time";
    topLine.append(this.playbackStatus, this.timeLabel);
    this.barsCanvas.setAttribute("aria-hidden", "true");
    middle.append(topLine, this.barsCanvas);

    this.speedBtn.type = "button";
    this.speedBtn.dataset.testid = "listen-speed";
    this.speedBtn.onclick = () => this.listener.cycleSpeed();

    this.playbackRow.append(this.playPauseBtn, middle, this.speedBtn, this.makeStopButton());

    // Failed UI
    const failedTop = el("div", "chat-listen-failed-top");
    const dot = el("span", "chat-listen-error-dot");
    dot.setAttribute("aria-hidden", "true");
    failedTop.append(dot, this.failedStatus, this.makeStopButton());

    const failedActions = el("div", "chat-listen-failed-actions");
    this.openVoiceSettingsBtn.type = "button";
    this.openVoiceSettingsBtn.dataset.testid = "listen-open-voice-settings";
    this.openVoiceSettingsBtn.hidden = true;
    this.openVoiceSettingsBtn.onclick = () => this.onOpenVoiceSettings?.();
    this.retryBtn.type = "button";
    this.retryBtn.dataset.testid = "listen-retry";
    this.retryBtn.onclick = () => this.listener.retry();
    this.deviceVoiceBtn.type = "button";
    this.deviceVoiceBtn.dataset.testid = "listen-device-voice";
    this.deviceVoiceBtn.onclick = () => this.listener.useDeviceVoice();
    failedActions.append(this.openVoiceSettingsBtn, this.retryBtn, this.deviceVoiceBtn);
    this.failedWrap.append(failedTop, failedActions);

    this.body.append(this.preparingRow, this.playbackRow, this.failedWrap);
    this.root.append(this.draftNotice, this.body);
    this.composerCard.append(this.root);

    this.unsubscribe = this.listener.subscribe(snap => this.render(snap));
    this.render(this.listener.snapshot());
  }

  private makeStopButton(): HTMLButtonElement {
    const btn = el("button", "icon-button chat-listen-stop");
    btn.type = "button";
    btn.dataset.testid = "listen-stop";
    btn.setAttribute("aria-label", "Stop listening");
    btn.append(strokeIcon(STOP_PATHS, "0 0 16 16", 13));
    btn.onclick = () => this.listener.stop();
    return btn;
  }

  render(snap: ReplyListenerSnapshot) {
    const active = snap.active;
    this.root.hidden = !active;
    this.composerCard.classList.toggle("is-listening", active);
    this.composerCard.dataset.listening = active ? "true" : "false";

    if (!active) {
      if (this.lastActive) {
        this.lastActive = false;
        this.lastPhase = snap.phase;
        this.onLayoutChange();
      }
      return;
    }

    const phaseKey = snap.phase === "failed" && snap.needsOpenRouterSetup ? "failed:setup" : snap.phase;
    const layoutChanged = !this.lastActive || this.lastPhase !== phaseKey;
    this.lastActive = true;
    this.lastPhase = phaseKey;

    this.draftNotice.hidden = !this.hasDraft();

    this.preparingRow.hidden = snap.phase !== "preparing";
    this.playbackRow.hidden = snap.phase !== "playing" && snap.phase !== "paused";
    this.failedWrap.hidden = snap.phase !== "failed";

    // Only the active view carries data-testid="listen-status".
    delete this.preparingStatus.dataset.testid;
    delete this.playbackStatus.dataset.testid;
    delete this.failedStatus.dataset.testid;

    if (snap.phase === "preparing") {
      this.preparingStatus.dataset.testid = "listen-status";
    } else if (snap.phase === "playing" || snap.phase === "paused") {
      const playing = snap.phase === "playing";
      const base = playing ? "Playing" : "Paused";
      this.playbackStatus.textContent = snap.usingDeviceVoice ? `${base} \u00b7 Device voice` : base;
      this.playbackStatus.dataset.testid = "listen-status";

      this.playPauseBtn.setAttribute("aria-label", playing ? "Pause" : "Play");
      this.playPauseBtn.replaceChildren(svgIcon(playing ? PAUSE_PATHS : PLAY_PATHS, "0 0 16 16", 13));

      if (snap.durationSeconds > 0) {
        this.timeLabel.textContent = `${formatListenTime(snap.elapsedSeconds)} / ${formatListenTime(snap.durationSeconds)}`;
        this.timeLabel.hidden = false;
      } else {
        this.timeLabel.textContent = "";
        this.timeLabel.hidden = true;
      }

      const speedText = formatListenSpeed(snap.speed);
      this.speedBtn.textContent = speedText;
      this.speedBtn.setAttribute("aria-label", `Playback speed ${speedText}`);

      this.drawBars(snap.progress, snap.activeMessageId ?? "");
    } else if (snap.phase === "failed") {
      this.failedStatus.textContent = snap.error || "Couldn't prepare audio.";
      this.failedStatus.dataset.testid = "listen-status";
      this.openVoiceSettingsBtn.hidden = !snap.needsOpenRouterSetup;
      this.retryBtn.hidden = snap.needsOpenRouterSetup;
    }

    if (layoutChanged) this.onLayoutChange();
  }

  private drawBars(progress: number, seed: string) {
    const canvas = this.barsCanvas;
    const ctx = canvas.getContext?.("2d");
    if (!ctx) return;
    const width = Math.max(120, Math.round(canvas.clientWidth || 240));
    const height = 16;
    const dpr = typeof window !== "undefined" ? Math.min(3, Math.max(1, window.devicePixelRatio || 1)) : 1;
    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
      canvas.width = width * dpr;
      canvas.height = height * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const barWidth = 2;
    const gap = 2;
    const count = Math.max(1, Math.floor((width + gap) / (barWidth + gap)));
    const played = Math.floor(count * Math.min(1, Math.max(0, progress)));
    const levels = listenProgressBarLevels(seed, count);

    const style = typeof getComputedStyle === "function" ? getComputedStyle(canvas) : null;
    const playedColor = style?.getPropertyValue("--color-text").trim() || "#111";
    const unplayedColor = style?.getPropertyValue("--color-text-faint").trim() || "#888";

    for (let i = 0; i < count; i++) {
      const level = levels[i] ?? 0.5;
      const barHeight = Math.max(3, height * level);
      const x = i * (barWidth + gap);
      const y = (height - barHeight) / 2;
      ctx.globalAlpha = i < played ? 1 : 0.6;
      ctx.fillStyle = i < played ? playedColor : unplayedColor;
      ctx.fillRect(x, y, barWidth, barHeight);
    }
    ctx.globalAlpha = 1;
  }

  dispose() {
    this.unsubscribe();
    this.composerCard.classList.remove("is-listening");
    delete this.composerCard.dataset.listening;
    this.root.remove();
  }
}
