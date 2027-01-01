// "/" in the chat (src/slashModel.ts, herdr#1321): when the list opens, its order and filter, and
// the steps that ask for a model, a level or an option.
import { expect, test } from "bun:test";
import { canRun, chooseCommand, currentValue, findCommands, findModels, knownCommand, parseSlash, slashStep, thinkingLevels, type CommandList } from "../src/slashModel";

const list: CommandList = {
  type: "agent_commands",
  signed_in: true,
  commands: [
    { name: "usage", description: "Show usage", kind: "run", options: [{ name: "reset" }] },
    { name: "add-dir", description: "Add a directory", hint: "<path>", kind: "run" },
    { name: "effort", hint: "[level]", kind: "thinking", options: ["off", "minimal", "low", "high", "xhigh", "persistent", "auto"].map(name => ({ name })) },
    { name: "context", description: "Show the context window", kind: "window" },
    { name: "compact", description: "Compact the conversation", hint: "[remote|snapcompact] [focus]", kind: "run", interrupts: true, options: [{ name: "remote", description: "On the provider" }, { name: "snapcompact" }] },
    { name: "commit", description: "Commit the work", kind: "run" },
    { name: "memory", hint: "<subcommand>", kind: "run", options: [{ name: "view" }, { name: "clear" }] },
    { name: "move", hint: "[<path>]", kind: "run" },
    { name: "model", description: "Switch", kind: "models" },
  ],
  models: [
    { id: "anthropic/claude-opus-5-6", name: "Opus 5.6", provider: "anthropic", provider_name: "Claude", thinking: ["low", "high", "xhigh"] },
    { id: "openai-codex/gpt-6-sol", name: "GPT 6", provider: "openai", provider_name: "ChatGPT", thinking: ["low"] },
    { id: "anthropic/claude-sonnet-5-5", name: "Sonnet 5.5", provider: "anthropic", provider_name: "Claude", thinking: [] },
  ],
  current: { model: "anthropic/claude-opus-5-6", thinking: "xhigh" },
};
const names = (items: { name: string }[]) => items.map(item => item.name);
const command = (name: string) => list.commands.find(c => c.name === name)!;

test("a path, prose and several lines are not a command in the writing", () => {
  for (const text of ["", "hello", " /model", "/src/app.ts", "/src/app.ts is broken", "/ hello", "/plan\nand more"]) expect(parseSlash(text)).toBeNull();
  expect(parseSlash("/")).toEqual({ name: "", rest: null });
  expect(parseSlash("/mod")).toEqual({ name: "mod", rest: null });
  expect(parseSlash("/move ~/work/app")).toEqual({ name: "move", rest: "~/work/app" });
});

test("nothing typed: the useful ones in their order, then A to Z", () => {
  expect(names(findCommands(list, ""))).toEqual(["model", "effort", "compact", "usage", "add-dir", "commit", "context", "memory", "move"]);
});

test("typing: names that start with it first, then names and shown texts that hold it", () => {
  expect(names(findCommands(list, "co"))).toEqual(["compact", "commit", "context"]);
  expect(names(findCommands(list, "mo"))).toEqual(["model", "move", "memory"]);
  // "Make room, keep a summary" and "Commit the work": the text shown, not omp's for a useful one.
  expect(names(findCommands(list, "summary"))).toEqual(["compact"]);
  expect(names(findCommands(list, "conversation"))).toEqual([]);
  expect(slashStep("/zzz", list)).toBeNull();
});

test("models filter by name, provider and id, in omp's order", () => {
  expect(names(findModels(list, ""))).toEqual(["Opus 5.6", "GPT 6", "Sonnet 5.5"]);
  expect(names(findModels(list, "claude"))).toEqual(["Opus 5.6", "Sonnet 5.5"]);
  expect(slashStep("/model sonnet 5", list)).toMatchObject({ kind: "models", models: [{ id: "anthropic/claude-sonnet-5-5" }] });
  // No match stays open, to say so.
  expect(slashStep("/model zzz", list)).toMatchObject({ kind: "models", models: [] });
});

test("a name or id typed out in full comes before those it starts", () => {
  const model = (id: string, name: string) => ({ id, name, provider: "anthropic", provider_name: "Claude", thinking: [] });
  const more = { ...list, models: [model("anthropic/claude-opus-5-6", "Opus 5.6"), model("anthropic/claude-opus-5", "Opus 5")], commands: [...list.commands, { name: "mode", kind: "run" }] };
  expect(names(findModels(more, "anthropic/claude-opus-5"))).toEqual(["Opus 5", "Opus 5.6"]);
  expect(names(findModels(more, "opus 5"))).toEqual(["Opus 5", "Opus 5.6"]);
  expect(names(findCommands(more, "mode"))).toEqual(["mode", "model"]);
});

test("a command waits for what it can't go without", () => {
  for (const text of ["/model", "/model zzz", "/model claude-sonnet-5-5"]) expect(canRun(text, command("model"), list)).toBe(false);
  expect(canRun("/model anthropic/claude-sonnet-5-5 ", command("model"), list)).toBe(true);
  expect(canRun("/effort", command("effort"), list)).toBe(false);
  expect(canRun("/add-dir ", command("add-dir"), list)).toBe(false);
  expect(canRun("/add-dir ~/work", command("add-dir"), list)).toBe(true);
  expect(canRun("/compact", command("compact"), list)).toBe(true);
});

test("levels are the ones the current model takes, with off and auto", () => {
  expect(thinkingLevels(command("effort"), list)).toEqual(["off", "low", "high", "xhigh", "auto"]);
  expect(thinkingLevels(command("effort"), { ...list, current: {} })).toContain("persistent");
  expect(slashStep("/effort ex", list)).toMatchObject({ kind: "levels", levels: ["xhigh"] });
});

test("options: the plain command first when it runs without one; free text closes the list", () => {
  expect(slashStep("/compact ", list)).toMatchObject({ kind: "options", options: [{ name: "" }, { name: "remote" }, { name: "snapcompact" }] });
  expect(slashStep("/compact rem", list)).toMatchObject({ options: [{ name: "remote" }] });
  expect(slashStep("/compact keep the prices", list)).toBeNull();
  expect(slashStep("/memory ", list)).toMatchObject({ options: [{ name: "view" }, { name: "clear" }] });
});

test("choosing asks for the rest or runs", () => {
  expect(chooseCommand(command("model"))).toEqual({ fill: "/model " });
  expect(chooseCommand(command("effort"))).toEqual({ fill: "/effort " });
  expect(chooseCommand(command("usage"))).toEqual({ fill: "/usage " });
  expect(chooseCommand(command("add-dir"))).toEqual({ fill: "/add-dir " });
  expect(chooseCommand(command("move"))).toEqual({ run: "/move" });
  expect(chooseCommand(command("context"))).toEqual({ run: "/context" });
});

test("only one line of the list runs; the rest is a message", () => {
  expect(knownCommand("/compact keep the prices ", list)?.name).toBe("compact");
  for (const text of ["/tmp", "/src/app.ts", "/comp", "/compact a\nb", `/compact ${"x".repeat(4000)}`, "compact"]) expect(knownCommand(text, list)).toBeNull();
});

test("model and effort show what is on now", () => {
  expect(currentValue(command("model"), list)).toBe("Opus 5.6");
  expect(currentValue(command("effort"), list)).toBe("Extra high");
  expect(currentValue(command("model"), { ...list, current: { model: "x/other" } })).toBe("other");
  expect(currentValue(command("usage"), list)).toBe("");
});
