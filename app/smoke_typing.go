package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/egoist/mygo"
)

// readTerminalTextJS reads xterm's visible buffer via the canvas helper hook
// (required when WebGL renders onto <canvas> instead of DOM rows).
const readTerminalTextJS = `(document.querySelector(".terminal-canvas")?.__terminalText?.() ?? "")`

// Exercise the production xterm input/SSH/echo path in the native webview.
// Events are programmatically dispatched; this is not a physical keyboard test.
func smokeTyping(win *mygo.Window, capture string) error {
	// An expression, as smokeGuestInvite's: a statement is a "Script error." in WebKit's page.
	value, err := win.Page().Eval(`(async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (read, label) => {
    const end = performance.now() + 10000;
    while (performance.now() < end) { const result = read(); if (result) return result; await delay(25); }
    throw new Error("typing smoke: timed out waiting for " + label);
  };
  const clickText = (selector, text) => {
    const element = Array.from(document.querySelectorAll(selector)).find(node => node.textContent.trim() === text);
    if (!element) throw new Error("typing smoke: missing " + text);
    element.click();
  };
  // Instant typing is a combobox (selectPicker.ts): open it and choose the option, as a user does.
  const setMode = mode => {
    const choice = document.getElementById("settings-instant-typing");
    if (!choice) throw new Error("typing smoke: Instant typing missing");
    choice.click();
    const label = {auto:"Auto", always:"Always", off:"Off"}[mode];
    const option = Array.from(document.querySelectorAll(".ui-listbox [role=option]")).find(node => node.dataset.label === label);
    if (!option) throw new Error("typing smoke: Instant typing option missing " + label);
    option.click();
    if (localStorage.getItem("predictiveEcho") !== mode) throw new Error("typing smoke: mode did not persist");
  };
  clickText(".tab", "Settings"); setMode("always");
  clickText(".tab", "Agents");
  document.querySelector(".row").click();
  await until(() => Array.from(document.querySelectorAll("button")).some(node => node.textContent === "Terminal"), "agent controls");
  clickText("button", "Terminal");
  const text = () => ` + readTerminalTextJS + `;
  await until(() => text().includes("input is echoed"), "live SSH fixture");
  const input = document.querySelector(".xterm-helper-textarea"); input.focus();
  const key = char => {
    const code = char.toUpperCase().charCodeAt(0);
    input.dispatchEvent(new KeyboardEvent("keydown", {key:char,code:"Key"+char.toUpperCase(),keyCode:code,which:code,bubbles:true,cancelable:true}));
    input.dispatchEvent(new KeyboardEvent("keyup", {key:char,code:"Key"+char.toUpperCase(),keyCode:code,which:code,bubbles:true}));
  };
  // Types word and returns the latency report once it counted every key. The report leaves out a
  // key whose echo took over 2 s (typingLatency.ts, prune): a hang of the machine. Only when this
  // saw such a slow echo itself does it reset the report and type again; a key left out without
  // one is a fault.
  let expected = "";
  const measure = async (word, pressed) => {
    const counted = new RegExp("(^|\\D)" + word.length + " measured · \\d+ unattributed");
    for (let attempt = 1; ; attempt++) {
      let slowest = 0;
      for (const char of word) {
        const start = performance.now();
        key(char); pressed();
        expected += char;
        await until(() => text().includes("$ " + expected), "echo " + expected);
        slowest = Math.max(slowest, performance.now() - start);
        await delay(100);
      }
      await until(() => document.querySelector(".terminal-prediction").hidden, "confirmed overlay removal");
      clickText(".tab", "Settings");
      clickText("button", "Typing latency");
      let last = "";
      const report = await until(() => {
        last = document.querySelector(".settings-latency-report")?.textContent ?? "";
        return counted.test(last) || (slowest > 2000 && / [1-9]\d* unattributed/.test(last)) ? last : null;
      }, word.length + " measured SSH keys").catch(error => { throw new Error(error.message + "; slowest echo " + Math.round(slowest) + " ms; report: " + last); });
      clickText("button", "Reset");
      clickText(".tab", "Agents"); input.focus();
      if (["0 unattributed", "0 failed", "0 withdrawn"].every(part => report.includes(part))) return report;
      if (slowest <= 2000 || attempt === 3) throw new Error("typing smoke: invalid report " + report + "; slowest echo " + Math.round(slowest) + " ms");
    }
  };
  let visiblePredictions = 0;
  const report = await measure("prediction", () => { if (!document.querySelector(".terminal-prediction").hidden) visiblePredictions++; });
  if (!visiblePredictions) throw new Error("typing smoke: no overlay before server echo");
  clickText(".tab", "Settings"); setMode("off");
  clickText(".tab", "Agents"); input.focus();
  await measure("off", () => { if (!document.querySelector(".terminal-prediction").hidden) throw new Error("typing smoke: Off still predicted"); });
  clickText(".tab", "Settings");
  return {visiblePredictions,report,mode:localStorage.getItem("predictiveEcho")};
})()`)
	if err != nil {
		return fmt.Errorf("typing smoke: %w", err)
	}
	proof, ok := value.(map[string]any)
	if !ok || proof["mode"] != "off" {
		return fmt.Errorf("typing smoke: unexpected result %v", value)
	}
	data, err := json.MarshalIndent(proof, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(capture+"-typing.json", data, 0o644); err != nil {
		return err
	}
	png, err := win.CapturePage()
	if err != nil {
		return err
	}
	if err := os.WriteFile(capture+"-typing.png", png, 0o644); err != nil {
		return err
	}
	_, err = win.Page().Eval(`Array.from(document.querySelectorAll(".tab")).find(node => node.textContent.trim() === "Agents").click()`)
	return err
}
