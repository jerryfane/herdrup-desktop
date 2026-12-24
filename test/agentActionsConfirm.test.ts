import { expect, test } from "bun:test";
import { initAgentActions } from "../src/agentActions";
import type { AgentAction } from "../src/mygo";
import { FakeDocument } from "./fakeDom";

test("Stop confirmation names agent A and does not dispatch to machine B", async () => {
  const previousDocument = globalThis.document;
  const globals = globalThis as typeof globalThis & { mygo?: unknown };
  const previousMygo = globals.mygo;
  const doc = new FakeDocument();
  const listeners = new Map<string, (action: AgentAction) => void>();
  let activeMachine = "machine-a";
  const sent: string[] = [];
  const origins: string[] = [];
  globals.document = doc as unknown as Document;
  globals.mygo = {
    callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
    on: (name: string, listener: (action: AgentAction) => void) => {
      listeners.set(name, listener);
      return () => listeners.delete(name);
    },
    call: async (method: string, ...args: unknown[]) => {
      if (method === "Desk.RunAgentAction") {
        const origin = args[1];
        if (!origin || typeof origin !== "object" || !("machineID" in origin) || typeof origin.machineID !== "string") {
          throw new Error("no originating machine");
        }
        origins.push(origin.machineID);
        if (origin.machineID !== activeMachine) throw new Error("agent's connection or session changed; reopen its menu");
        sent.push(activeMachine);
      } else if (method === "Desk.StopAgent") {
        // The pre-fix page sent only the pane ID; Go would resolve B's link.
        sent.push(activeMachine);
      }
    },
  };
  try {
    initAgentActions({ row: () => undefined, tile: () => { throw new Error("unused"); }, badge: async () => null, placeInitials: async () => {}, symbol: async () => doc.createElement("span") as unknown as HTMLElement });
    listeners.get("agentActionRequested")!({
      kind: "stop", paneID: "w1:p1", title: "Planner A", name: "planner", agent: "claude", terminalID: "t1",
      origin: { machineID: "machine-a", session: "main", linkID: 1, sessionGen: 0 },
    });
    const dialog = doc.body.all().find(node => node.tagName === "dialog" && node.open);
    expect(dialog?.text()).toContain("Planner A");
    activeMachine = "machine-b";
    dialog!.all().find(node => node.tagName === "button" && node.textContent === "Stop agent")!.click();
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(origins).toEqual(["machine-a"]);
    expect(sent).toEqual([]);
  } finally {
    globals.document = previousDocument;
    globals.mygo = previousMygo;
  }
});
