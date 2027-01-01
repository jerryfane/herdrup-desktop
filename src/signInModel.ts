// What the sign-in card of an omp agent shows (herdr#1320), without the page: which card, the AIs to
// choose from, one step of a sign-in, and every failure in plain words. A step is read from the
// fields herdr answers with, never from which AI it is. The card itself is signIn.ts.
import { herdrErrorCode } from "./errors";
import type { AgentSignin, AgentSigninProvider } from "./mygo";

/** none: the agent needs nothing, or this person can't give it. terminal: what it needs is only
 *  possible there. */
export type SignInCard = "none" | "signin" | "terminal";

/** The card for an agent's `setup_required` reason ("" without one). `allowed`: this person may type
 *  in its terminal. `served`: its host runs sign-ins for the app (capability `agent_signin`). */
export function signInCard(reason: string, allowed: boolean, served: boolean): SignInCard {
  if (!reason || !allowed) return "none";
  return reason === "sign_in" && served ? "signin" : "terminal";
}

interface KnownAI { name: string; /** The plan that signs in, on a tile. */ plan?: string; look?: string }
/** AIs people know by another name than omp's. */
const KNOWN: Record<string, KnownAI> = {
  anthropic: { name: "Claude", plan: "Pro or Max plan", look: "claude" },
  "openai-codex-device": { name: "ChatGPT", plan: "Plus or Pro plan", look: "codex" },
  "openai-codex": { name: "ChatGPT", plan: "Plus or Pro plan", look: "codex" },
  google: { name: "Google", look: "gemini" },
  openrouter: { name: "OpenRouter" },
  "github-copilot": { name: "GitHub Copilot" },
};
/** The AIs with a tile of their own, each by its first offered id. */
const TILES = [["anthropic"], ["openai-codex-device", "openai-codex"], ["google"]];
/** How else to sign in when one way fails. */
const INSTEAD: Record<string, string> = { "openai-codex-device": "openai-codex" };

export interface SignInTile { id: string; name: string; about: string; look: string }

export function providerName(id: string, options: readonly AgentSigninProvider[] | null): string {
  return KNOWN[id]?.name ?? options?.find(option => option.id === id)?.name ?? id;
}

/** The first choices, of what the host offers, and the small line of the tile that opens the whole
 *  list ("" when the tiles are all there is). */
export function signInTiles(options: readonly AgentSigninProvider[]): { tiles: SignInTile[]; others: string } {
  const offered = TILES.flatMap(ids => {
    const option = ids.map(id => options.find(option => option.id === id)).find(Boolean);
    return option ? [option] : [];
  });
  const first = suggestedFirst(offered, options);
  const rest = options.length > offered.length;
  return {
    tiles: first.map(option => {
      const known = KNOWN[option.id]!;
      return { id: option.id, name: known.name, look: known.look!, about: option.kind === "key" ? "With a key" : known.plan ?? "With your account" };
    }),
    others: !rest ? "" : options.some(option => option.id === "openrouter") ? "OpenRouter and others" : "Many others",
  };
}

function suggestedFirst(some: readonly AgentSigninProvider[], all: readonly AgentSigninProvider[]): AgentSigninProvider[] {
  return [...some].sort((a, b) => Number(!!b.suggested) - Number(!!a.suggested) || all.indexOf(a) - all.indexOf(b));
}

/** The whole list, narrowed to what every typed word is in; suggested ones first. */
export function signInList(options: readonly AgentSigninProvider[], search: string): SignInTile[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  return suggestedFirst(options, options).flatMap(option => {
    const name = providerName(option.id, options), text = `${name} ${option.name} ${option.id}`.toLowerCase();
    if (!words.every(word => text.includes(word))) return [];
    const about = option.kind === "key" ? "With a key" : option.kind === "code" ? "With a code" : "In the browser";
    return [{ id: option.id, name, look: KNOWN[option.id]?.look ?? "", about }];
  });
}

/** The other way to sign in to the same AI, when the host offers it. */
export function signInInstead(provider: string, options: readonly AgentSigninProvider[] | null): string {
  const other = INSTEAD[provider];
  return other && options?.some(option => option.id === other) ? other : "";
}

export interface SignInField {
  kind: string;
  label: string;
  placeholder: string;
  /** Its text is a secret and never shows. */
  secret: boolean;
  /** Only needed when the page doesn't come back by itself. */
  spare: boolean;
}
/** One moment of a sign-in, top to bottom; "" or null is not drawn. */
export interface SignInStep {
  title: string;
  /** The page to open, and the button that opens it. */
  address: string;
  open: string;
  code: string;
  /** The last value was refused. */
  refused: string;
  field: SignInField | null;
  /** What goes on while there is nothing to do. */
  busy: string;
  /** Why it ended. */
  problem: string;
}

/** `name`: the AI as people know it. `returns`: this app catches the sign-in page's last address
 *  itself (the desktop's loopback listener). `answered`: its usual answer was given already, so a
 *  question still open is the person's. */
export function signInStep(signin: AgentSignin, name: string, returns: boolean, answered = false): SignInStep {
  const { input, state } = signin;
  const key = input?.kind === "key";
  const step: SignInStep = { title: key ? `Use a ${name} key` : `Sign in to ${name}`, address: "", open: "", code: "", refused: "", field: null, busy: "", problem: "" };
  if (state === "failed") return { ...step, problem: endedText(signin.error?.code, name) };
  if (state === "done") return { ...step, title: `Signed in to ${name}`, busy: "omp is getting ready…" };
  if (signin.url && secure(signin.url)) { step.address = signin.url; step.open = key ? `Get a key from ${name}` : `Open the ${name} sign-in`; }
  step.code = signin.user_code ?? "";
  if (input && (answered || !answersItself(signin))) {
    step.field = { kind: input.kind, ...fieldText(signin, returns) };
    if (input.retry) step.refused = `${key ? `${name} did not take that key` : "That did not work"}. Check it and try again.`;
  }
  if (state === "working" || (!step.address && !step.field && !step.code)) step.busy = "One moment…";
  else if (!step.field) step.busy = `Waiting for ${name}…`;
  return step;
}

function fieldText(signin: AgentSignin, returns: boolean): Omit<SignInField, "kind"> {
  const { input, callback } = signin;
  if (input!.kind === "key") return { label: "", placeholder: "Paste your key", secret: true, spare: false };
  if (input!.kind !== "code") return { label: input!.prompt, placeholder: "", secret: false, spare: false };
  if (!callback) return { label: "Then copy the code it shows and paste it here", placeholder: "Code from the page", secret: false, spare: false };
  return {
    label: returns ? "If the last page does not load, copy its address and paste it here" : "The last page will not load. Copy its address and paste it here",
    placeholder: "Address or code", secret: false, spare: returns,
  };
}

/** GitHub Copilot's company domain question has a usual answer (github.com): the empty answer is
 *  given for the person, once. */
export function answersItself(signin: AgentSignin): boolean {
  return signin.provider === "github-copilot" && signin.state === "waiting" && signin.input?.kind === "text" && !signin.input.retry;
}

/** Only secure pages are opened. */
function secure(address: string): boolean {
  try { return new URL(address).protocol === "https:"; } catch { return false; }
}

function endedText(code: string | undefined, name: string): string {
  switch (code) {
    case "rejected": return `${name} did not accept it.`;
    case "cancelled": return "The sign-in was stopped. Another one may have been started on another device.";
    case "expired": return "The sign-in took too long.";
    default: return "The sign-in did not work.";
  }
}

/** Why a call about the sign-in failed. */
export function callFailure(error: unknown, name: string): string {
  switch (herdrErrorCode(error)) {
    case "signin_unsupported": return "This omp can only be signed in to in the terminal.";
    case "agent_not_running": case "agent_not_found": return "omp is not running any more.";
    case "signin_unavailable": case "server_unavailable": return "omp cannot sign in right now.";
    case "unknown_provider": return `omp does not offer ${name || "it"} any more.`;
    case "signin_not_found": return "This sign-in is over.";
    case "invalid_request": return "That could not be used. Check it and try again.";
    default: return "That did not go through. Check the connection and try again.";
  }
}
