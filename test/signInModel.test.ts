// What the sign-in card of an omp agent shows (signInModel.ts, herdr#1320).
import { expect, test } from "bun:test";
import type { AgentSignin, AgentSigninProvider } from "../src/mygo";
import { answersItself, callFailure, signInCard, signInInstead, signInList, signInStep, signInTiles } from "../src/signInModel";

const OPTIONS: AgentSigninProvider[] = [
 { id: "anthropic", name: "Anthropic (Claude Pro/Max)", kind: "browser", suggested: true },
 { id: "openai-codex-device", name: "ChatGPT Plus/Pro (Codex, headless/device flow)", kind: "code", suggested: true },
 { id: "openai-codex", name: "ChatGPT Plus/Pro (Codex Subscription)", kind: "browser", suggested: true },
 { id: "google", name: "Gemini", kind: "key", suggested: true },
 { id: "openrouter", name: "OpenRouter", kind: "browser", suggested: true },
 { id: "cerebras", name: "Cerebras", kind: "key" },
 { id: "google-ai-ultra", name: "Google AI Ultra", kind: "browser" },
];
const signin = (over: Partial<AgentSignin>): AgentSignin => ({ id: "s1", provider: "any", state: "waiting", ...over });
const CALLBACK = { port: 54545, path: "/callback" };

test("the card signs in only what the host can sign in, for who may type in the terminal", () => {
 expect(signInCard("sign_in", true, true)).toBe("signin");
 expect(signInCard("sign_in", true, false)).toBe("terminal");
 expect(signInCard("setup", true, true)).toBe("terminal");
 expect(signInCard("something new", true, true)).toBe("terminal");
 expect(signInCard("", true, true)).toBe("none");
 expect(signInCard("sign_in", false, true)).toBe("none");
});

test("the first choices are the offered ones, and each says how it signs in", () => {
 const { tiles, others } = signInTiles(OPTIONS);
 expect(tiles.map(t => [t.id, t.name, t.about])).toEqual([
  ["anthropic", "Claude", "Pro or Max plan"],
  ["openai-codex-device", "ChatGPT", "Plus or Pro plan"],
  ["google", "Google", "With a key"],
 ]);
 expect(others).toBe("OpenRouter and others");
 const few = signInTiles([OPTIONS[2]!, OPTIONS[5]!]);
 expect(few.tiles.map(t => t.id)).toEqual(["openai-codex"]);
 expect(few.others).toBe("Many others");
 expect(signInTiles([OPTIONS[0]!]).others).toBe("");
});

test("the whole list has the suggested ones first and is searched by name", () => {
 expect(signInList([OPTIONS[5]!, ...OPTIONS.slice(0, 5)], "").map(t => t.id)).toEqual(["anthropic", "openai-codex-device", "openai-codex", "google", "openrouter", "cerebras"]);
 expect(signInList(OPTIONS, "claude").map(t => t.id)).toEqual(["anthropic"]);
 expect(signInList(OPTIONS, "Ultra GOOGLE").map(t => t.id)).toEqual(["google-ai-ultra"]);
 expect(signInList(OPTIONS, "nothing")).toEqual([]);
});

test("a failed code for ChatGPT offers its browser sign-in, when the host has it", () => {
 expect(signInInstead("openai-codex-device", OPTIONS)).toBe("openai-codex");
 expect(signInInstead("openai-codex-device", OPTIONS.slice(0, 2))).toBe("");
 expect(signInInstead("anthropic", OPTIONS)).toBe("");
});

test("a step is drawn from its fields, whichever AI it is", () => {
 const page = signin({ url: "https://ai.example/authorize", input: { kind: "code", prompt: "Paste" }, callback: CALLBACK });
 const byHand = signInStep(page, "Claude", false), returns = signInStep(page, "Claude", true);
 expect(byHand).toMatchObject({ title: "Sign in to Claude", address: "https://ai.example/authorize", open: "Open the Claude sign-in", busy: "" });
 expect(byHand.field).toMatchObject({ label: "The last page will not load. Copy its address and paste it here", spare: false, secret: false });
 expect(returns.field!.spare).toBe(true);

 const code = signInStep(signin({ url: "https://ai.example/device", user_code: "ABCD-1234" }), "ChatGPT", true);
 expect(code).toMatchObject({ code: "ABCD-1234", field: null, busy: "Waiting for ChatGPT…" });

 const key = signInStep(signin({ url: "https://ai.example/keys", input: { kind: "key", prompt: "Key" } }), "Google", true);
 expect(key).toMatchObject({ title: "Use a Google key", open: "Get a key from Google" });
 expect(key.field!.secret).toBe(true);

 const again = signInStep(signin({ input: { kind: "key", prompt: "Key", retry: true } }), "Cerebras", true);
 expect(again.refused).toContain("Cerebras did not take that key");

 expect(signInStep(signin({ state: "working" }), "Claude", true)).toMatchObject({ field: null, busy: "One moment…" });
});

test("only a secure page is offered to open", () => {
 for (const url of ["http://ai.example/authorize", "file:///etc/passwd", "javascript:alert(1)", "not an address"]) {
  expect(signInStep(signin({ url, input: { kind: "code", prompt: "" } }), "Claude", true)).toMatchObject({ address: "", open: "" });
 }
});

test("only GitHub Copilot's company question is answered once, then it is the person's", () => {
 const question = signin({ provider: "github-copilot", input: { kind: "text", prompt: "GitHub Enterprise domain" } });
 expect(answersItself(question)).toBe(true);
 expect(signInStep(question, "GitHub Copilot", true).field).toBeNull();
 expect(signInStep(question, "GitHub Copilot", true, true).field).toMatchObject({ label: "GitHub Enterprise domain", secret: false });
 const retry = signin({ provider: "github-copilot", input: { kind: "text", prompt: "GitHub Enterprise domain", retry: true } });
 expect(answersItself(retry)).toBe(false);
 expect(signInStep(retry, "GitHub Copilot", true).field).toMatchObject({ label: "GitHub Enterprise domain", secret: false });
 expect(answersItself(signin({ provider: "github-copilot", input: { kind: "key", prompt: "" } }))).toBe(false);

 const other = signin({ provider: "other-ai", input: { kind: "text", prompt: "Account ID" } });
 expect(answersItself(other)).toBe(false);
 expect(signInStep(other, "Other AI", true)).toMatchObject({ field: { kind: "text", label: "Account ID", secret: false }, busy: "" });
});

test("failures read as plain words, never the server's own", () => {
 const ended = (code: string) => signInStep(signin({ state: "failed", error: { code, detail: "HTTP 400 invalid_grant" } }), "Claude", true).problem;
 expect(ended("rejected")).toBe("Claude did not accept it.");
 expect(ended("expired")).toBe("The sign-in took too long.");
 expect(ended("brand_new")).toBe("The sign-in did not work.");
 for (const code of ["signin_unsupported", "agent_not_running", "signin_unavailable", "unknown_provider", "signin_not_found", "invalid_request", "brand_new"]) {
  const text = callFailure(new Error(`herdr: ${code}: raw detail`), "Claude");
  expect(text).not.toContain("raw detail");
  expect(text).not.toContain("_");
 }
});
