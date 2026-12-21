// Manage terminal's steps without a DOM (terminalManageModel.ts): the confirm the destructive
// close action asks, and Esc going back before it closes.
import { expect, test } from "bun:test";
import { confirmCopy, escapeStep } from "../src/terminalManageModel";

test("the confirm names the terminal, the machine, and the action on its button", () => {
  expect(confirmCopy("deploy-shell", "devbox")).toEqual({ title: "Close deploy-shell?", message: "Ends its shell on devbox and any program running in it.", go: "Close terminal" });
});

test("Esc goes back from the confirm, closes the form, and waits while busy", () => {
  expect(escapeStep("confirm", false)).toBe("back");
  expect(escapeStep("form", false)).toBe("close");
  expect(escapeStep("confirm", true)).toBe("ignore");
  expect(escapeStep("form", true)).toBe("ignore");
});
