// What "/" in the chat offers (herdr#1321): when its list opens, which commands, models, levels or
// options it holds for the text in the message box, and what choosing one does. Pure: the page
// (slashCommands.ts) draws it.
import type { AgentCommand, AgentCommandOption, AgentModel, ResponseResultAgentCommands } from "./mygo";

export type CommandList = ResponseResultAgentCommands;

/** agent.commands.run's bound on a command. */
const MAX_COMMAND = 4000;

/** The useful commands, first when nothing is typed, with our own short texts. */
const USEFUL: readonly (readonly [name: string, text: string])[] = [
  ["model", "Change the model"],
  ["effort", "How long it thinks"],
  ["plan", "Plan first, then build"],
  ["compact", "Make room, keep a summary"],
  ["usage", "How much of your plan is used"],
  ["rename", "Rename this chat"],
  ["review", "Check the changes"],
];
const USEFUL_TEXT = new Map(USEFUL);
const USEFUL_RANK = new Map(USEFUL.map(([name], rank) => [name, rank]));

/** The message as a command in the writing: its name, and after a space what follows it (null
 *  while the name is still being typed). Null when it isn't one: no leading "/", a path (a second
 *  "/" in the first word), or more than one line. */
export function parseSlash(text: string): { name: string; rest: string | null } | null {
  const match = /^\/([^\s/]*)(?: (.*))?$/.exec(text);
  if (!match || (match[1] === "" && match[2] !== undefined)) return null;
  return { name: match[1]!, rest: match[2] ?? null };
}

export function commandText(command: AgentCommand): string {
  return USEFUL_TEXT.get(command.name) ?? command.description ?? "";
}

/** A thinking level as people read it. */
export function levelName(level: string): string {
  return level === "xhigh" ? "Extra high" : level.charAt(0).toUpperCase() + level.slice(1);
}

/** What a command changes, as it stands now: the model's name, the level; "" for the others. */
export function currentValue(command: AgentCommand, list: CommandList): string {
  const { model, thinking } = list.current;
  if (command.kind === "models" && model) return modelName(model, list);
  if (command.kind === "thinking" && thinking) return levelName(thinking);
  return "";
}

export function modelName(id: string, list: CommandList): string {
  return list.models.find(model => model.id === id)?.name ?? id.slice(id.indexOf("/") + 1);
}

/** The item typed out in full (one of its exact names), those whose first name starts with the
 *  typed text, then those that hold it anywhere. */
function search<T>(items: readonly T[], typed: string, names: (item: T) => string[], all: (item: T) => string): T[] {
  const query = typed.trim().toLowerCase();
  if (query === "") return [...items];
  const rank = (item: T) => {
    const [first, ...others] = names(item).map(name => name.toLowerCase());
    if (first === query || others.includes(query)) return 0;
    return first!.startsWith(query) ? 1 : all(item).toLowerCase().includes(query) ? 2 : 3;
  };
  const found: T[][] = [[], [], [], []];
  for (const item of items) found[rank(item)]!.push(item);
  return [...found[0]!, ...found[1]!, ...found[2]!];
}

/** The useful ones in their order, then the rest A to Z; filtered by the typed name. */
export function findCommands(list: CommandList, typed: string): AgentCommand[] {
  const rank = (command: AgentCommand) => USEFUL_RANK.get(command.name) ?? USEFUL.length;
  const ordered = [...list.commands].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return search(ordered, typed, command => [command.name], command => `${command.name} ${commandText(command)}`);
}

export function findModels(list: CommandList, typed: string): AgentModel[] {
  return search(list.models, typed, model => [model.name, model.id], model => `${model.name} ${model.provider_name} ${model.id}`);
}

/** The levels the current model takes, as /effort offers them, with its Off and Auto. Without a
 *  known model, all /effort offers. */
export function thinkingLevels(command: AgentCommand, list: CommandList): string[] {
  const model = list.models.find(model => model.id === list.current.model);
  const offered = command.options?.map(option => option.name) ?? [];
  if (!model) return offered;
  const takes = (level: string) => model.thinking.includes(level);
  return offered.length ? offered.filter(level => level === "off" || level === "auto" || takes(level)) : model.thinking;
}

/** Whether a command can't run by its name alone: its hint holds a `<…>` outside `[…]`. */
function needsMore(command: AgentCommand): boolean {
  return /<[^>]*>/.test((command.hint ?? "").replace(/\[[^\]]*\]/g, ""));
}

/** An option's choice; `name` "" is the command as it is, without one. */
export type SlashStep =
  | { kind: "commands"; commands: AgentCommand[] }
  | { kind: "models"; command: AgentCommand; models: AgentModel[] }
  | { kind: "levels"; command: AgentCommand; levels: string[] }
  | { kind: "options"; command: AgentCommand; options: AgentCommandOption[] };

/** What the list shows for the text in the box; null when it is closed: no command in the writing,
 *  nothing that matches, or free text that no option starts with. */
export function slashStep(text: string, list: CommandList): SlashStep | null {
  const typed = parseSlash(text);
  if (!typed) return null;
  if (typed.rest === null) {
    const commands = findCommands(list, typed.name);
    return commands.length ? { kind: "commands", commands } : null;
  }
  const command = list.commands.find(command => command.name === typed.name);
  if (!command) return null;
  const rest = typed.rest.trim().toLowerCase();
  if (command.kind === "models") return { kind: "models", command, models: findModels(list, rest) };
  const starts = (name: string) => name.toLowerCase().startsWith(rest);
  if (command.kind === "thinking") {
    const levels = thinkingLevels(command, list).filter(level => starts(level) || starts(levelName(level)));
    return levels.length ? { kind: "levels", command, levels } : null;
  }
  const options = (command.options ?? []).filter(option => starts(option.name));
  if (!options.length) return null;
  // `/compact` has options and runs without one too.
  if (rest === "" && !needsMore(command)) options.unshift({ name: "", description: commandText(command) });
  return { kind: "options", command, options };
}

/** Choosing a command: the line to run, or the text the box gets to ask for the rest. */
export function chooseCommand(command: AgentCommand): { run: string } | { fill: string } {
  const line = `/${command.name}`;
  const asks = command.kind === "models" || command.kind === "thinking" || !!command.options?.length || needsMore(command);
  return asks ? { fill: `${line} ` } : { run: line };
}

/** The command of the list a message is, or null: it then goes out as a normal message. */
export function knownCommand(text: string, list: CommandList): AgentCommand | null {
  const line = text.trim();
  const typed = line.length <= MAX_COMMAND ? parseSlash(line) : null;
  return typed && (list.commands.find(command => command.name === typed.name) ?? null);
}

/** Whether a command of the list has all it takes to run: a model the list holds, a level, the
 *  free text it can't go without. */
export function canRun(text: string, command: AgentCommand, list: CommandList): boolean {
  const rest = parseSlash(text.trim())?.rest?.trim() ?? "";
  if (command.kind === "models") return list.models.some(model => model.id === rest);
  return rest !== "" || (command.kind !== "thinking" && !needsMore(command));
}
