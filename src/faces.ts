// The roster's faces, shared by the owner's roster (main.ts) and the guest home in both builds
// (guestHome.ts deps, web/main.ts): an agent row's avatar with its status badge, the initial tile
// and its placement.

import type { Row } from "./mygo";
import { avatarFace, needsPhotoRetry, retryPhoto } from "./avatars";
import { continuousPath } from "./continuous";
import { rowStatus } from "./rowStatus";
import { symbol } from "./symbol";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const px = (name: string) => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name).trim());

/** The badge's shape as herdrup draws it (AgentAvatar.glyph): a continuous
 * RoundedRectangle (continuous.ts) filled, then stroked in ground colour
 * centred on the same path, half of it outside. Stopped and offline badges
 * use the square badge radius; all other states use half the badge size.
 *
 * The SVG overhangs the badge box by BADGE_PAD (whole points, more than half
 * the stroke) on every side, so its origin stays on a device pixel: WebKit
 * snaps an SVG's origin to the pixel grid, and an overhang of exactly half the
 * 2.5 pt stroke put it on a half pixel and moved the whole badge 0.5 px. */
const BADGE_PAD = 2;
function badgeShape(square: boolean): HTMLElement {
  const size = px("--size-status-badge");
  const stroke = px("--size-status-badge-stroke");
  const radius = square ? px("--radius-badge-square") : size / 2;
  const box = size + 2 * BADGE_PAD;
  const d = continuousPath(size, size, radius, BADGE_PAD, BADGE_PAD);
  const shape = el("span", "shape");
  shape.style.inset = `${-BADGE_PAD}px`;
  shape.innerHTML = `<svg width="${box}" height="${box}" viewBox="0 0 ${box} ${box}"><path class="fill" d="${d}"/><path class="edge" d="${d}" stroke-width="${stroke}"/></svg>`;
  return shape;
}

/** The status badge on an avatar's bottom trailing corner (AgentAvatar.glyph): "!" for Needs you,
 * "?" unrecognised, × stopped, offline, and the turning ring while working; none when idle. Drawn
 * at once, its glyph filling in when the symbol arrives. The row doesn't say its status in words,
 * so the badge names it (an image labelled "Needs you", "Working", …). */
export function badge(kind: string): HTMLElement | null {
  const name = kind === "waiting" ? "exclamationmark" : kind === "unrecognised" ? "questionmark" : kind === "stopped" ? "xmark" : kind === "offline" ? "wifi.slash" : null;
  if (!name && kind !== "working") return null;
  const b = el("div", "badge " + kind);
  b.setAttribute("role", "img");
  b.setAttribute("aria-label", rowStatus(kind));
  b.append(badgeShape(kind === "stopped" || kind === "offline"));
  if (name) {
    // The glyph's own layer over the shape (style.css .badge-glyph), filled in when it arrives.
    const glyph = el("span", "badge-glyph");
    void symbol(name, 10, "heavy").then(s => glyph.append(s));
    b.append(glyph);
    return b;
  }
  // TurningRing(diameter: 12, lineWidth: 2) at rest (herdrup
  // App/DesignSystem.swift): Circle().trim(0, 0.72) in a 12 pt frame, so
  // the path's radius is 6 and the 2 pt round-capped stroke reaches 7,
  // past the frame (overflow: visible); from 3 o'clock clockwise, over
  // the ground-filled circle the other badges also have. style.css turns it.
  const r = 6;
  const len = 2 * Math.PI * r;
  b.insertAdjacentHTML(
    "beforeend",
    `<svg width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="${r}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-dasharray="${len * 0.72} ${len}"/></svg>`,
  );
  return b;
}

// Made on first use: modules importing faces load before a page (or a test's fake one) has a canvas.
let measure: CanvasRenderingContext2D | null = null;

/** A tile with the agent's initial. placeInitials positions the letter once
 * the tile is in the document. */
export function initialTile(r: Pick<Row, "tint" | "initial">): HTMLElement {
  const tile = el("div", `tile tint-${r.tint}`);
  const glyph = el("span", "initial", r.initial);
  tile.append(glyph);
  return tile;
}

/** Puts each tile's initial where SwiftUI puts a centred Text: the run's
 * origin rounded to the nearest device pixel. Left to flex centring, WebKit
 * rounded fractions above a half down, which drew M and W 1 device pixel left
 * of herdrup's. The advance is measured in the letter's computed font, which
 * is loaded first: canvas text falls back to another face while a web font is
 * still loading, and `document.fonts.ready` does not wait for a face nothing
 * had asked for yet (the system font's narrower A put it 1 pixel right). */
export async function placeInitials(root: ParentNode) {
  const tiles = [...root.querySelectorAll<HTMLElement>(".tile")].flatMap((tile) => {
    const glyph = tile.querySelector<HTMLElement>(".initial");
    // A tile not in the document (a menu still being built) has no computed font and no box to
    // place its letter in: it is skipped (document.fonts.load would reject its empty font).
    if (!glyph?.isConnected) return [];
    const s = getComputedStyle(glyph);
    return [{ tile, glyph, font: `${s.fontWeight} ${s.fontSize} ${s.fontFamily}` }];
  });
  await Promise.all([...new Set(tiles.map((t) => t.font))].map((f) => document.fonts.load(f)));
  for (const { tile, glyph, font } of tiles) {
    measure ??= document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
    measure.font = font;
    const advance = measure.measureText(glyph.textContent ?? "").width;
    const box = tile.getBoundingClientRect().width;
    if (box <= 0) continue; // A hidden page is positioned when its layout becomes visible.
    glyph.style.left = `${Math.round(((box - advance) / 2) * devicePixelRatio) / devicePixelRatio}px`;
  }
}

function avatarFaceKey(r: Row): string {
  return JSON.stringify([r.avatar ?? null, r.tint, r.initial]);
}

/** An agent row's avatar: its face with its status badge (herdrup AgentAvatarView), in the
 *  owner's roster and the guest's list alike. */
export function rowAvatar(r: Row): HTMLElement {
  const a = el("div", "avatar");
  a.dataset.avatarKey = avatarFaceKey(r);
  a.dataset.badge = r.badge;
  a.append(avatarFace(r.avatar, () => initialTile(r)));
  const b = badge(r.badge);
  if (b) a.append(b);
  return a;
}

/** Updates an existing `.avatar` node in place without recreating an unchanged status badge (so a
 *  working ring's CSS rotation phase survives polls). Returns true when the badge kind changed. */
export function updateRowAvatar(avatar: HTMLElement, r: Row): boolean {
  const nextFaceKey = avatarFaceKey(r);
  const existingBadge = avatar.querySelector<HTMLElement>(":scope > .badge");
  const first = avatar.firstElementChild;
  const currentFace = first && first !== existingBadge ? first : null;
  const sameFace = avatar.dataset.avatarKey === nextFaceKey;
  if (sameFace && currentFace) {
    if (needsPhotoRetry(r.avatar, currentFace)) retryPhoto(r.avatar!, currentFace, () => avatarFace(r.avatar, () => initialTile(r)));
  } else if (!sameFace || needsPhotoRetry(r.avatar, currentFace)) {
    const face = avatarFace(r.avatar, () => initialTile(r));
    if (currentFace) currentFace.replaceWith(face);
    else avatar.prepend(face);
    avatar.dataset.avatarKey = nextFaceKey;
  }
  if (avatar.dataset.badge === r.badge) return false;
  existingBadge?.remove();
  avatar.dataset.badge = r.badge;
  const nextBadge = badge(r.badge);
  if (nextBadge) avatar.append(nextBadge);
  return true;
}
