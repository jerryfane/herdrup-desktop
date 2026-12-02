package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/egoist/mygo"
)

// Uses the stateful fakeherdr guest store, never a live relay or grant.
// Share with someone is an item of the agent page's native ••• menu, which a
// page script cannot click: the script asks for it (__herdrupSmokeShare) and
// this carries out the item the way the menu's click does (choosePaneAction).
func smokeGuestInvite(desk *Desk, win *mygo.Window, capture string) error {
	done := make(chan struct{})
	defer close(done)
	go func() {
		last := ""
		for {
			select {
			case <-done:
				return
			case <-time.After(50 * time.Millisecond):
			}
			// Expressions, not statements (a leading return): Eval compiles the code as an
			// expression first, and WebKit reports that failed compile to the page as an
			// uncaught "Script error.", once per poll.
			v, _ := win.Page().Eval(`window.__herdrupSmokeShare ?? ""`)
			req, _ := v.(string)
			if req == "" || req == last {
				continue
			}
			last = req
			desk.mu.Lock()
			l := desk.link
			desk.mu.Unlock()
			if l != nil {
				desk.choosePaneAction(l, PaneAction{PaneID: strings.SplitN(req, "#", 2)[0], Action: "share"})
			}
		}
	}()
	value, err := win.Page().Eval(`(async () => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (read, label) => {
    const end = performance.now() + 10000;
    while (performance.now() < end) { const value = read(); if (value) return value; await delay(25); }
    throw new Error("guest smoke: timed out waiting for " + label);
  };
  const clickText = (root, text) => {
    const button = Array.from(root.querySelectorAll("button")).find(node => node.textContent.trim() === text);
    if (!button) throw new Error("guest smoke: missing " + text);
    button.click();
  };
  let shares = 0;
  const open = async () => {
    const pane = document.querySelector(".row.selected")?.dataset.id;
    if (!pane) throw new Error("guest smoke: no agent open");
    window.__herdrupSmokeShare = pane + "#" + (++shares);
    return await until(() => document.querySelector("dialog.guest-share[open]"), "share dialog");
  };
  const fill = (input, value) => { input.value = value; input.dispatchEvent(new Event("input", {bubbles:true})); };
  // Visible: laid out with a size, not hidden by the dialog's own [hidden] parts.
  const shown = node => Boolean(node) && node.getClientRects().length > 0 && node.getBoundingClientRect().width > 0;
  const gramState = sheet => {
    const dt = Array.from(sheet.querySelectorAll(".guest-share-facts dt")).find(node => node.textContent === "Gram");
    return dt?.nextElementSibling?.textContent ?? "";
  };
  let sheet = await open();
  const owner = sheet.querySelector("#guest-invite-owner"), name = sheet.querySelector("#guest-invite-name"), create = sheet.querySelector(".guest-create");
  if (!shown(owner)) throw new Error("guest smoke: first share did not ask owner name");
  if (!shown(name) || !shown(create)) throw new Error("guest smoke: name field or Create invite not visible");
  fill(owner, "CI Owner");
  fill(name, "bad name");
  if (!create.disabled) throw new Error("guest smoke: invalid name enabled create");
  if (name.getAttribute("aria-invalid") !== "true") throw new Error("guest smoke: invalid name not marked");
  fill(name, "native-invite");
  if (sheet.querySelector("#guest-share-gram").checked) throw new Error("guest smoke: Gram consent defaulted on");
  await until(() => !create.disabled, "routed metadata");
  create.click();
  await until(() => sheet.querySelector("#guest-copy-invite"), "created invite");
  if (sheet.querySelector("form")) throw new Error("guest smoke: ready invite still inside a live form");
  if (!gramState(sheet).startsWith("Not shared")) throw new Error("guest smoke: unrequested Gram grant: " + gramState(sheet));
  const first = sheet.textContent;
  clickText(sheet, "Done");
  sheet = await open();
  if (sheet.querySelector("#guest-invite-owner") || localStorage.getItem("guest.ownerName") !== "CI Owner") throw new Error("guest smoke: owner name not retained");
  const gram = sheet.querySelector("#guest-share-gram");
  if (!shown(gram)) throw new Error("guest smoke: Share Gram switch not visible");
  if (gram.checked) throw new Error("guest smoke: consent leaked between invites");
  fill(sheet.querySelector("#guest-invite-name"), "native-gram"); gram.click();
  await until(() => !sheet.querySelector(".guest-create").disabled, "second routed metadata");
  sheet.querySelector(".guest-create").click();
  const copy = await until(() => sheet.querySelector("#guest-copy-invite"), "Gram invite");
  if (gramState(sheet) !== "Shared") throw new Error("guest smoke: requested Gram grant absent: " + gramState(sheet));
  const link = sheet.querySelector(".guest-share-link");
  if (!shown(link) || !link.value.startsWith("https://")) throw new Error("guest smoke: invite link missing");
  copy.click(); await until(() => copy.textContent === "Copied", "native clipboard write");
  // A usable QR: drawn on a visible, square canvas, at least 21 modules plus the quiet zone, with dark
  // and light modules, and big enough on screen to scan (a few px per module).
  const qr = sheet.querySelector("canvas.guest-invite-qr"), box = qr?.getBoundingClientRect();
  if (!shown(qr) || Math.abs(box.width - box.height) > 0.5 || qr.width !== qr.height || qr.width < 29 || box.width < 2 * qr.width) throw new Error("guest smoke: QR geometry " + JSON.stringify({width:box?.width,height:box?.height,modules:qr?.width}));
  const pixels = qr.getContext("2d").getImageData(0, 0, qr.width, qr.height).data;
  let dark = 0; for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 128) dark++;
  const ratio = dark / (qr.width * qr.height);
  if (ratio < 0.2 || ratio > 0.7) throw new Error("guest smoke: QR not drawn, dark ratio " + ratio);
  return {first, second:sheet.textContent, qrWidth:box.width, qrHeight:box.height, qrModules:qr.width - 8, qrDark:ratio};
})()`)
	if err != nil {
		return fmt.Errorf("guest smoke: %w", err)
	}
	proof, ok := value.(map[string]any)
	if !ok || proof["second"] == nil {
		return fmt.Errorf("guest smoke: unexpected result %v", value)
	}
	data, err := json.MarshalIndent(proof, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(capture+"-guest.json", data, 0o644); err != nil {
		return err
	}
	png, err := win.CapturePage()
	if err != nil {
		return err
	}
	if err := os.WriteFile(capture+"-guest.png", png, 0o644); err != nil {
		return err
	}
	_, err = win.Page().Eval(`document.querySelector("dialog.guest-share[open]")?.close()`)
	return err
}
