// Manage terminal's steps without a DOM (terminalManageModel.ts): what each connection is offered,
// the confirm the destructive action asks, and Esc going back before it closes.
import { expect, test } from "bun:test";
import { actionAsk, confirmCopy, escapeStep, manageOffer } from "../src/terminalManageModel";

test("terminal access offers rename and close; without it offers nothing", () => {
  expect(manageOffer(true)).toEqual({ rename: true, actions: ["close"] });
  expect(manageOffer(false)).toEqual({ rename: false, actions: [] });
  expect(manageOffer(true).actions.map(actionAsk)).toEqual(["Close terminal…"]);
});

test("the confirm names the terminal, the machine, and the action on its button", () => {
  expect(confirmCopy("close", "deploy-shell", "devbox")).toEqual({ title: "Close deploy-shell?", message: "Ends its shell on devbox and any program running in it.", go: "Close terminal" });
});

test("Esc goes back from the confirm, closes the form, and waits while busy", () => {
  expect(escapeStep("confirm", false)).toBe("back");
  expect(escapeStep("form", false)).toBe("close");
  expect(escapeStep("confirm", true)).toBe("ignore");
  expect(escapeStep("form", true)).toBe("ignore");
});
