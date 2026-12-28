#!/usr/bin/env node
/**
 * Real-browser end-to-end proving test for the production Live Browser tab
 * (src/liveBrowser.ts openSiteTab) and local proxy (internal/siteproxy/listener.go).
 *
 * Bundles the production src/liveBrowser.ts, mounts openSiteTab with a small
 * opts.backend wired to the real Go siteproxy.TabProxy, and drives the real
 * Back button, Reload button, and address bar in Chromium AND WebKit.
 *
 * Pass --webkit (or PLAYWRIGHT_CORE=<path>) to also run against WebKit via playwright-core.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

function findChromeBinary() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : process.platform === "win32"
        ? [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
          ];
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error(`No Chromium/Chrome binary found for ${process.platform}. Set CHROME_BIN.`);
}

function bundleLiveBrowser() {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdrup-lb-bundle-"));
  const res = spawnSync(
    "bun",
    [
      "build",
      path.join(repoRoot, "src", "liveBrowser.ts"),
      "--target=browser",
      "--format=esm",
      `--define`,
      `import.meta.env.MODE="production"`,
      `--define`,
      `import.meta.env.DEV=false`,
      `--define`,
      `import.meta.env.PROD=true`,
      `--outdir=${outDir}`,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  if (res.status !== 0) {
    fs.rmSync(outDir, { recursive: true, force: true });
    throw new Error(`Failed to bundle src/liveBrowser.ts:\n${res.stderr || res.stdout}`);
  }
  const js = fs.readFileSync(path.join(outDir, "liveBrowser.js"), "utf8");
  const cssPath = path.join(outDir, "liveBrowser.css");
  const css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  fs.rmSync(outDir, { recursive: true, force: true });
  return { js, css };
}

async function startProxyHarness(appOrigin) {
  const proc = spawn(
    "go",
    ["run", path.join(__dirname, "proxy_harness.go"), "-app-origin", appOrigin],
    { cwd: repoRoot, stdio: ["pipe", "pipe", "pipe"] },
  );

  const info = await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out starting proxy_harness.go.\nstderr:\n${stderr}`));
    }, 30_000);
    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      const nl = stdout.indexOf("\n");
      if (nl >= 0) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(stdout.slice(0, nl)));
        } catch (err) {
          reject(err);
        }
      }
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`proxy_harness exited early (${code}). stderr:\n${stderr}`));
    });
  });

  async function setBackRedirect(on) {
    const r = await fetch(`${info.ctlUrl}/set-back-redirect?on=${on ? "1" : "0"}`);
    if (!r.ok) throw new Error(`set-back-redirect failed: ${r.status}`);
  }

  async function getState() {
    const r = await fetch(`${info.ctlUrl}/state`);
    return await r.json();
  }

  async function close() {
    try { proc.stdin.end(); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        proc.kill("SIGKILL");
        resolve();
      }, 2000);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  return { ...info, setBackRedirect, getState, close };
}

function createHostServer(bundle) {
  let ctlUrl = "";
  const server = http.createServer((req, res) => {
    const url = req.url || "/";
    if (url === "/liveBrowser.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(bundle.js);
      return;
    }
    if (url === "/liveBrowser.css") {
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      res.end(bundle.css);
      return;
    }
    if (url.startsWith("/ctl/")) {
      if (!ctlUrl) {
        res.writeHead(503);
        res.end("no ctl");
        return;
      }
      const target = ctlUrl + url.slice("/ctl".length);
      const upstreamReq = http.request(target, { method: req.method }, (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      });
      upstreamReq.on("error", (err) => {
        if (!res.headersSent) res.writeHead(502);
        res.end(String(err));
      });
      req.pipe(upstreamReq);
      res.on("close", () => {
        if (!res.writableEnded) upstreamReq.destroy();
      });
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head>
      <meta charset="utf-8">
      <link rel="stylesheet" href="/liveBrowser.css">
      <style>html,body{margin:0;padding:0;width:100%;height:100%;}.slot{width:800px;height:500px;position:relative;}</style>
    </head><body>
      <div id="mount" class="slot"></div>
      <div id="extra"></div>
      <script type="module">
        import { openSiteTab } from "/liveBrowser.js";

        window.__testReplies = new Map();
        window.__viewers = new Map();
        window.__usedInitialStart = new Set();
        window.__eventSources = new Map();

        window.addEventListener("message", (ev) => {
          if (ev.data && typeof ev.data.testReqId === "string") {
            const resolve = window.__testReplies.get(ev.data.testReqId);
            if (resolve) {
              window.__testReplies.delete(ev.data.testReqId);
              resolve(ev.data);
            }
          }
        });

        window.__callTabFrame = function(slotId, origin, payload) {
          const slot = document.getElementById(slotId);
          const iframe = slot ? slot.querySelector("iframe") : null;
          if (!iframe || !iframe.contentWindow) {
            return Promise.reject(new Error("no iframe in slot " + slotId));
          }
          const reqId = "r_" + Math.random().toString(36).slice(2);
          return new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error("frame call timeout: " + payload.cmd)), payload.timeoutMs || 1500);
            window.__testReplies.set(reqId, (reply) => {
              clearTimeout(t);
              if (!reply.ok) reject(new Error(reply.error || "frame call failed"));
              else resolve(reply.res);
            });
            iframe.contentWindow.postMessage({ ...payload, testReqId: reqId }, origin);
          });
        };

        window.__mountViewer = function(slotId, site, tabHandle) {
          const prev = window.__viewers.get(slotId);
          if (prev) {
            prev.dispose();
            window.__viewers.delete(slotId);
          }
          const mount = document.getElementById(slotId);
          mount.replaceChildren();
          let firstOpen = true;
          const backend = {
            platform: () => "desktop",
            async listSites() {
              return { type: "sites", sites: [site], revision: 1 };
            },
            async openPort() {
              return { type: "site_opened", site, revision: 1 };
            },
            async openTab() {
              const r = await fetch("/ctl/renew?tabId=" + encodeURIComponent(tabHandle.tabId) + "&next=%2F");
              const j = await r.json();
              return { ...tabHandle, startUrl: j.startUrl };
            },
            async navigateTab(tabId, nextPath) {
              const r = await fetch("/ctl/renew?tabId=" + encodeURIComponent(tabId) + "&next=" + encodeURIComponent(nextPath));
              if (!r.ok) throw new Error("renew failed: " + r.status);
              const j = await r.json();
              return j.startUrl;
            },
            async closeTab() {},
            async openPublicSite() {},
            openExternalBrowser() {},
            onTabNavigated(tabId, cb) {
              const es = new EventSource("/ctl/events?tabId=" + encodeURIComponent(tabId));
              es.onmessage = (ev) => {
                try {
                  const rec = JSON.parse(ev.data);
                  if (rec && rec.tabId === tabId && typeof rec.path === "string") {
                    cb(rec.path, rec.loadId || 0);
                  }
                } catch {}
              };
              window.__eventSources.set(slotId, es);
              return () => {
                es.close();
                window.__eventSources.delete(slotId);
              };
            },
          };
          const viewer = openSiteTab(site.pane_id, "host-test", site.id, { backend });
          mount.append(viewer.element);
          window.__viewers.set(slotId, viewer);
        };

        window.__mountRawFrame = function(id, url) {
          const old = document.getElementById(id);
          if (old) old.remove();
          const f = document.createElement("iframe");
          f.id = id;
          f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
          f.referrerPolicy = "no-referrer";
          f.src = url;
          document.getElementById("extra").appendChild(f);
        };

        window.__callRawFrame = function(frameId, origin, payload) {
          const f = document.getElementById(frameId);
          const reqId = "r_" + Math.random().toString(36).slice(2);
          return new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error("raw frame timeout: " + payload.cmd)), payload.timeoutMs || 1500);
            window.__testReplies.set(reqId, (reply) => {
              clearTimeout(t);
              if (!reply.ok) reject(new Error(reply.error || "raw frame failed"));
              else resolve(reply.res);
            });
            f.contentWindow.postMessage({ ...payload, testReqId: reqId }, origin);
          });
        };

        window.__getUIState = function(slotId) {
          const slot = document.getElementById(slotId);
          const addr = slot.querySelector(".lb-addr-input");
          const backBtn = slot.querySelector('button[aria-label="Back"]');
          const reloadBtn = slot.querySelector('button[aria-label="Reload"]');
          return {
            address: addr ? addr.value : "",
            backDisabled: backBtn ? backBtn.disabled : true,
            reloadDisabled: reloadBtn ? reloadBtn.disabled : true,
          };
        };

        window.__clickBack = function(slotId) {
          const btn = document.getElementById(slotId).querySelector('button[aria-label="Back"]');
          if (!btn) throw new Error("Back button missing");
          if (btn.disabled) throw new Error("Back button is disabled");
          btn.click();
        };

        window.__clickReload = function(slotId) {
          const btn = document.getElementById(slotId).querySelector('button[aria-label="Reload"]');
          if (!btn) throw new Error("Reload button missing");
          btn.click();
        };

        window.__typeAddress = function(slotId, value) {
          const slot = document.getElementById(slotId);
          const input = slot.querySelector(".lb-addr-input");
          const form = slot.querySelector(".lb-addr-form");
          input.focus();
          input.value = value;
          input.blur();
          form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
        };

        window.__crossSiteAttacks = async function(tabA) {
          const out = {};
          try {
            const r = await fetch(tabA.origin + "/api/whoami");
            out.fetchStatus = r.status;
          } catch {
            out.fetchBlocked = true;
          }
          out.wsRejected = await new Promise((resolve) => {
            const ws = new WebSocket("ws://" + tabA.host + "/ws");
            const t = setTimeout(() => resolve(true), 2000);
            ws.onopen = () => { clearTimeout(t); ws.close(); resolve(false); };
            ws.onerror = () => { clearTimeout(t); resolve(true); };
            ws.onclose = () => { clearTimeout(t); resolve(true); };
          });
          return out;
        };
      </script>
    </body></html>`);
  });
  return {
    server,
    setCtlUrl(u) { ctlUrl = u; },
  };
}

async function launchChromeCDP(chromeBin) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdrup-live-chrome-"));
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`Chrome CDP timeout:\n${stderr}`)), 15_000);
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}):\n${stderr}`));
    });
  });

  const listUrl = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "/json/list");
  const targets = await (await fetch(listUrl)).json();
  const pageTarget = targets.find((t) => t.type === "page") ?? targets[0];
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  await send("Page.enable");
  await send("Runtime.enable");

  async function evaluateMain(expression) {
    const res = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) throw new Error(`Main eval error: ${JSON.stringify(res.exceptionDetails)}`);
    return res.result?.value;
  }

  async function navigate(url) {
    await send("Page.navigate", { url });
    await new Promise((r) => setTimeout(r, 350));
  }

  async function close() {
    try { ws.close(); } catch {}
    proc.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  return { navigate, evaluateMain, close };
}

async function waitForCondition(fn, timeoutMs = 4500, desc = "condition") {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    try {
      lastVal = await fn();
      if (lastVal) return lastVal;
    } catch (err) {
      lastVal = String(err);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${desc} (last=${JSON.stringify(lastVal)})`);
}

async function runViewerMatrix(engineName, driver, harness, slotId, site, tab, label, continueOnError) {
  const failures = [];
  const hostLabel = site.host_label;
  const expectAddr = (p) => `${hostLabel}${p === "/" ? "" : p}`;

  async function ui() {
    return await driver.evaluateMain(`window.__getUIState(${JSON.stringify(slotId)})`);
  }

  async function navCount() {
    const st = await harness.getState();
    return (st.navEvents[tab.tabId] || []).length;
  }

  async function waitForAddr(expectedPath, desc, { backDisabled } = {}) {
    const want = expectAddr(expectedPath);
    await waitForCondition(async () => {
      const s = await ui();
      if (s.address !== want) return false;
      if (backDisabled !== undefined && s.backDisabled !== backDisabled) return false;
      return true;
    }, 4500, `[${engineName}/${label}] ${desc}: want addr=${want} backDisabled=${backDisabled}`);
  }

  async function waitForProxyNav(prevCount, expectedPath, desc) {
    await waitForCondition(async () => {
      const st = await harness.getState();
      const evs = st.navEvents[tab.tabId] || [];
      return evs.length > prevCount && evs[evs.length - 1] === expectedPath;
    }, 4500, `[${engineName}/${label}] ${desc}: proxy nav ${expectedPath}`);
  }

  async function waitForFrameInfo(expectedPath, desc) {
    return await waitForCondition(async () => {
      try {
        const info = await driver.evaluateMain(
          `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "info", timeoutMs: 250 })`,
        );
        return info && info.path === expectedPath ? info : false;
      } catch {
        return false;
      }
    }, 4500, `[${engineName}/${label}] ${desc}: frame info ${expectedPath}`);
  }

  async function verifyLoggedInOnHome() {
    const who = await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "whoami" })`,
    );
    assert(
      who?.cookie?.includes("sid=session-ok"),
      `[${engineName}/${label}] lost login cookie! whoami=${JSON.stringify(who)}`,
    );
  }

  async function runCase(name, fn) {
    try {
      await fn();
    } catch (err) {
      if (!continueOnError) throw err;
      console.log(`RED [${engineName}/${label}] ${name}: ${err.message}`);
      failures.push(`[${engineName}/${label}] ${name}: ${err.message}`);
      // Reset viewer back to "/" so subsequent cases can still run cleanly.
      await driver.evaluateMain(
        `window.__mountViewer(${JSON.stringify(slotId)}, ${JSON.stringify(site)}, ${JSON.stringify(tab)})`,
      );
      await waitForFrameInfo("/", "reset after failure");
    }
  }

  // Case 1: data.json (cached like python3 -m http.server) -> click, Reload, Back, click again, Reload, Back
  await runCase("data.json click/Reload/Back/click-again/Reload", async () => {
    const beforeReqs = (await harness.getState()).dataJSONRequests;
    const c1 = await navCount();
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-json" })`,
    );
    await waitForProxyNav(c1, "/data.json", "click data.json #1");
    await waitForAddr("/data.json", "addr after click data.json #1", { backDisabled: false });

    // Reload stays on /data.json (does not open "/")
    const c2 = await navCount();
    await driver.evaluateMain(`window.__clickReload(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c2, "/data.json", "reload data.json #1");
    await waitForAddr("/data.json", "addr after reload data.json #1", { backDisabled: false });

    // Back returns to "/"
    const c3 = await navCount();
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c3, "/", "back from data.json #1");
    await waitForFrameInfo("/", "frame / after back from data.json #1");
    await waitForAddr("/", "addr after back from data.json #1", { backDisabled: true });
    await verifyLoggedInOnHome();

    // Click data.json AGAIN (must NOT be served from browser cache!)
    const c4 = await navCount();
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-json" })`,
    );
    await waitForProxyNav(c4, "/data.json", "click data.json #2 (no-store)");
    await waitForAddr("/data.json", "addr after click data.json #2", { backDisabled: false });

    // Reload again stays on /data.json
    const c5 = await navCount();
    await driver.evaluateMain(`window.__clickReload(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c5, "/data.json", "reload data.json #2");
    await waitForAddr("/data.json", "addr after reload data.json #2", { backDisabled: false });

    const afterReqs = (await harness.getState()).dataJSONRequests;
    assert(afterReqs >= beforeReqs + 4, `expected >=4 upstream /data.json hits, got ${afterReqs - beforeReqs}`);

    // Back to "/"
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "frame / after data.json #2");
    await waitForAddr("/", "back to / after data.json #2", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 2: plain.txt (cached, no helper) -> click, Reload, Back
  await runCase("plain.txt click/Reload/Back", async () => {
    const c1 = await navCount();
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-plain" })`,
    );
    await waitForProxyNav(c1, "/plain.txt", "click plain.txt");
    await waitForAddr("/plain.txt", "addr plain.txt", { backDisabled: false });
    const c2 = await navCount();
    await driver.evaluateMain(`window.__clickReload(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c2, "/plain.txt", "reload plain.txt");
    await waitForAddr("/plain.txt", "addr after reload plain.txt", { backDisabled: false });
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "frame / after plain.txt");
    await waitForAddr("/", "back from plain.txt", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 3: image (/pixel.png, no helper) -> typed, Reload, Back
  await runCase("pixel.png typed/Reload/Back", async () => {
    const c1 = await navCount();
    await driver.evaluateMain(`window.__typeAddress(${JSON.stringify(slotId)}, "/pixel.png")`);
    await waitForProxyNav(c1, "/pixel.png", "typed pixel.png");
    await waitForAddr("/pixel.png", "addr pixel.png", { backDisabled: false });
    const c2 = await navCount();
    await driver.evaluateMain(`window.__clickReload(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c2, "/pixel.png", "reload pixel.png");
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "frame / after pixel.png");
    await waitForAddr("/", "back from pixel.png", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 4: Redirect chain /admin -> /admin/ -> /admin/login/?next=/admin/ typed, then Back
  await runCase("redirect chain /admin typed then Back", async () => {
    await driver.evaluateMain(`window.__typeAddress(${JSON.stringify(slotId)}, "/admin")`);
    await waitForFrameInfo("/admin/login/?next=/admin/", "redirect chain landed");
    await waitForAddr("/admin/login/?next=/admin/", "addr shows final redirect", { backDisabled: false });

    // One Back must leave /admin/login/?next=/admin/ and return to "/"!
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "back after redirect chain");
    await waitForAddr("/", "addr back at / after redirect chain", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 5: Back itself redirected to login (must NOT loop; second Back reaches "/")
  await runCase("Back redirected to login (no loop)", async () => {
    await harness.setBackRedirect(false);
    // "/" -> "/protected" -> "/about"
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-protected" })`,
    );
    await waitForFrameInfo("/protected", "clicked /protected");
    await waitForAddr("/protected", "addr /protected", { backDisabled: false });

    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-about" })`,
    );
    await waitForFrameInfo("/about", "clicked /about from /protected");
    await waitForAddr("/about", "addr /about", { backDisabled: false });

    // Now /protected redirects to /admin/login/?next=/protected
    await harness.setBackRedirect(true);
    try {
      await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
      await waitForFrameInfo("/admin/login/?next=/protected", "back redirected to login");
      await waitForAddr("/admin/login/?next=/protected", "addr replaced with login", { backDisabled: false });

      // Second Back must reach "/" (NOT loop back to /admin/login/?next=/protected)!
      await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
      await waitForFrameInfo("/", "second back reaches /");
      await waitForAddr("/", "addr back at /", { backDisabled: true });
    } finally {
      await harness.setBackRedirect(false);
    }
    await verifyLoggedInOnHome();
  });

  // Case 6: Typed path with a space -> /hello%20world, then one Back to "/"
  await runCase("typed path with space then Back", async () => {
    await driver.evaluateMain(`window.__typeAddress(${JSON.stringify(slotId)}, "/hello world")`);
    await waitForFrameInfo("/hello%20world", "typed /hello world");
    await waitForAddr("/hello%20world", "addr /hello%20world", { backDisabled: false });

    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "back from /hello%20world");
    await waitForAddr("/", "addr back at / from space path", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 7: pydoc-like #anchor page then other page then Back twice
  await runCase("pydoc #anchor -> /scanner.html -> Back twice", async () => {
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-pydoc" })`,
    );
    await waitForFrameInfo("/pydoc.html", "opened /pydoc.html");
    await waitForAddr("/pydoc.html", "addr /pydoc.html", { backDisabled: false });

    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-anchor" })`,
    );
    await waitForAddr("/pydoc.html#JSONDecoder", "addr /pydoc.html#JSONDecoder", { backDisabled: false });

    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-scanner" })`,
    );
    await waitForFrameInfo("/scanner.html", "clicked /scanner.html");
    await waitForAddr("/scanner.html", "addr /scanner.html", { backDisabled: false });

    // 1st Back -> /pydoc.html#JSONDecoder (loaded via proxy, now kind=doc)
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/pydoc.html#JSONDecoder", "1st back to /pydoc.html#JSONDecoder");
    await waitForAddr("/pydoc.html#JSONDecoder", "addr /pydoc.html#JSONDecoder", { backDisabled: false });

    // 2nd Back -> /pydoc.html (MUST NOT bounce back to /scanner.html!)
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/pydoc.html", "2nd back to /pydoc.html");
    await waitForAddr("/pydoc.html", "addr /pydoc.html after 2nd back", { backDisabled: false });

    // 3rd Back -> /
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "3rd back to /");
    await waitForAddr("/", "addr / after 3rd back", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 8: pushState page (same-doc Back + cross-doc Back twice)
  await runCase("pushState SPA page", async () => {
    const cSpa = await navCount();
    await driver.evaluateMain(`window.__typeAddress(${JSON.stringify(slotId)}, "/spa")`);
    await waitForProxyNav(cSpa, "/spa", "typed /spa");
    await waitForAddr("/spa", "addr /spa", { backDisabled: false });
    await waitForCondition(async () => {
      try {
        const r = await driver.evaluateMain(
          `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "getRoute", timeoutMs: 250 })`,
        );
        return r?.route === "/spa";
      } catch {
        return false;
      }
    }, 4500, `[${engineName}/${label}] /spa frame ready`);

    const pushed = await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "pushStep", step: 2 })`,
    );
    assert(pushed.route === "/spa/step2", `pushState route=${pushed.route}`);
    await waitForAddr("/spa/step2", "addr /spa/step2", { backDisabled: false });

    // Back within same document -> uses helper history.back() (no proxy nav!)
    const navBefore = await navCount();
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForCondition(async () => {
      const r = await driver.evaluateMain(
        `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "getRoute" })`,
      );
      return r?.route === "/spa";
    }, 4000, `[${engineName}/${label}] SPA same-doc back to /spa`);
    await waitForAddr("/spa", "addr /spa after SPA back", { backDisabled: false });
    assert((await navCount()) === navBefore, `SPA back should not reload via proxy`);

    // Push again, then navigate to /about (new doc), then Back -> /spa/step2 -> Back -> /spa (NOT /about!)
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "pushStep", step: 2 })`,
    );
    await waitForAddr("/spa/step2", "addr /spa/step2 #2", { backDisabled: false });
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-about" })`,
    );
    await waitForFrameInfo("/about", "clicked /about from /spa/step2");
    await waitForAddr("/about", "addr /about from /spa/step2", { backDisabled: false });

    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForAddr("/spa/step2", "1st back to /spa/step2", { backDisabled: false });
    await waitForCondition(async () => {
      try {
        const r = await driver.evaluateMain(
          `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "getRoute", timeoutMs: 250 })`,
        );
        return r?.route === "/spa/step2";
      } catch {
        return false;
      }
    }, 4500, `[${engineName}/${label}] /spa/step2 frame ready after 1st back`);
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForCondition(async () => {
      try {
        const r = await driver.evaluateMain(
          `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "getRoute", timeoutMs: 250 })`,
        );
        return r?.route === "/spa";
      } catch {
        return false;
      }
    }, 4500, `[${engineName}/${label}] 2nd back reaches /spa not /about`);
    await waitForAddr("/spa", "2nd back addr /spa", { backDisabled: false });

    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "3rd back to /");
    await waitForAddr("/", "3rd back to /", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 9: htmx fragment page
  await runCase("htmx fragment page", async () => {
    const cFrag = await navCount();
    await driver.evaluateMain(`window.__typeAddress(${JSON.stringify(slotId)}, "/fragments")`);
    await waitForProxyNav(cFrag, "/fragments", "typed /fragments");
    await waitForAddr("/fragments", "addr /fragments", { backDisabled: false });
    const fragRes = await waitForCondition(async () => {
      try {
        return await driver.evaluateMain(
          `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "loadFragment", timeoutMs: 400 })`,
        );
      } catch {
        return false;
      }
    }, 4500, `[${engineName}/${label}] loadFragment`);
    assert(fragRes.raw === "<tr><td>Row 2</td></tr><tr><td>Row 3</td></tr>", `fragment altered: ${JSON.stringify(fragRes)}`);
    assert(fragRes.rowCount === 3, `fragment rows=${fragRes.rowCount}`);
    assert(fragRes.cacheControl === "public, max-age=120" && fragRes.etag === '"frag-v1"', `fragment cache headers altered`);
    const cRel = await navCount();
    await driver.evaluateMain(`window.__clickReload(${JSON.stringify(slotId)})`);
    await waitForProxyNav(cRel, "/fragments", "reload /fragments");
    await waitForAddr("/fragments", "reload /fragments", { backDisabled: false });
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "back from /fragments");
    await waitForAddr("/", "back from /fragments", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 10: Page with nested iframe (/with-iframe -> <iframe src="/nested-child">)
  await runCase("page with nested iframe", async () => {
    await driver.evaluateMain(`window.__typeAddress(${JSON.stringify(slotId)}, "/with-iframe")`);
    await waitForAddr("/with-iframe", "addr /with-iframe", { backDisabled: false });
    // Give nested iframe time to load and ensure it does not hijack address or history.
    await new Promise((r) => setTimeout(r, 350));
    await waitForAddr("/with-iframe", "addr stays /with-iframe after nested child load", { backDisabled: false });

    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "back from /with-iframe reaches / in 1 click");
    await waitForAddr("/", "addr / after 1 back from /with-iframe", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 10b: the page behind a link can answer long before its text comes, name a section, hold a
  // frame that the helper cannot enter, or be a page that the proxy writes itself.
  for (const [name, linkId, path] of [
    ["slow page", "to-slow", "/slow.html"],
    ["slow JSON", "to-slow-json", "/slow.json"],
    ["link to a section", "to-section", "/scanner.html#part"],
    ["redirect to another site", "to-elsewhere", "/elsewhere"],
    ["page with a JSON frame", "to-json-iframe", "/with-json-iframe"],
  ]) {
    await runCase(name, async () => {
      const click = (id) => driver.evaluateMain(
        `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: ${JSON.stringify(id)} })`,
      );
      await click(linkId);
      await waitForAddr(path, `click ${path}`, { backDisabled: false });
      await new Promise((r) => setTimeout(r, 350));
      await waitForAddr(path, `${path} stays`, { backDisabled: false });
      const c = await navCount();
      await driver.evaluateMain(`window.__clickReload(${JSON.stringify(slotId)})`);
      await waitForProxyNav(c, path.replace(/#.*/, ""), `reload ${path}`).catch((err) => {
        // The JSON frame reports after its page.
        if (path !== "/with-json-iframe") throw err;
      });
      await waitForAddr(path, `${path} after reload`, { backDisabled: false });
      if (path === "/with-json-iframe") {
        await waitForFrameInfo(path, "JSON frame page after reload");
        await new Promise((r) => setTimeout(r, 350));
        await click("to-slow-json");
        await waitForAddr("/slow.json", "from the JSON frame page to slow JSON", { backDisabled: false });
        await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
        await waitForFrameInfo(path, "back to the JSON frame page");
        await waitForAddr(path, "back to the JSON frame page", { backDisabled: false });
      }
      await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
      await waitForFrameInfo("/", `back from ${path} in 1 click`);
      await waitForAddr("/", `back from ${path}`, { backDisabled: true });
      await verifyLoggedInOnHome();
    });
  }

  // Case 11: Download link (must NOT record in history or change address)
  await runCase("download link does not change history", async () => {
    const cBefore = await navCount();
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-download" })`,
    );
    await new Promise((r) => setTimeout(r, 300));
    assert((await navCount()) === cBefore, `download link should not emit OnNavigate`);
    await waitForAddr("/", "addr unchanged after download", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 12: 204 / 404 / 500
  await runCase("204 / 404 / 500", async () => {
    const c204 = await navCount();
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-204" })`,
    );
    await new Promise((r) => setTimeout(r, 250));
    assert((await navCount()) === c204, `204 should not record nav`);
    await waitForAddr("/", "addr unchanged after 204", { backDisabled: true });

    const c404 = await navCount();
    await driver.evaluateMain(`window.__typeAddress(${JSON.stringify(slotId)}, "/status-404")`);
    await waitForProxyNav(c404, "/status-404", "typed 404");
    await waitForAddr("/status-404", "addr 404", { backDisabled: false });
    const c404r = await navCount();
    await driver.evaluateMain(`window.__clickReload(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c404r, "/status-404", "reload 404");
    await waitForAddr("/status-404", "reload 404", { backDisabled: false });
    const c404b = await navCount();
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c404b, "/", "back from 404");
    await waitForAddr("/", "back from 404", { backDisabled: true });

    const c500 = await navCount();
    await driver.evaluateMain(`window.__typeAddress(${JSON.stringify(slotId)}, "/status-500")`);
    await waitForProxyNav(c500, "/status-500", "typed 500");
    await waitForAddr("/status-500", "addr 500", { backDisabled: false });
    const c500r = await navCount();
    await driver.evaluateMain(`window.__clickReload(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c500r, "/status-500", "reload 500");
    await waitForAddr("/status-500", "reload 500", { backDisabled: false });
    const c500b = await navCount();
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c500b, "/", "back from 500");
    await waitForFrameInfo("/", "back from 500 frame");
    await waitForAddr("/", "back from 500", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 13: Strict CSP page without helper (CSP: sandbox) + normal strict CSP
  await runCase("strict CSP without helper", async () => {
    const c1 = await navCount();
    await driver.evaluateMain(`window.__typeAddress(${JSON.stringify(slotId)}, "/strict-csp-no-helper")`);
    await waitForProxyNav(c1, "/strict-csp-no-helper", "typed strict-csp-no-helper");
    await waitForAddr("/strict-csp-no-helper", "addr strict-csp-no-helper", { backDisabled: false });
    const c2 = await navCount();
    await driver.evaluateMain(`window.__clickReload(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c2, "/strict-csp-no-helper", "reload strict-csp-no-helper");
    await waitForAddr("/strict-csp-no-helper", "addr after reload strict-csp-no-helper", { backDisabled: false });
    const c3 = await navCount();
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c3, "/", "back from strict-csp-no-helper");
    await waitForFrameInfo("/", "back from strict-csp-no-helper frame");
    await waitForAddr("/", "back from strict-csp-no-helper", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 14: Same path twice (/about -> click /about again -> 1 Back returns to "/")
  await runCase("same path twice", async () => {
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-about" })`,
    );
    await waitForFrameInfo("/about", "clicked /about #1");
    await waitForAddr("/about", "addr /about #1", { backDisabled: false });

    const cSelf = await navCount();
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-self" })`,
    );
    await waitForProxyNav(cSelf, "/about", "clicked /about #2");
    await waitForAddr("/about", "addr /about #2", { backDisabled: false });

    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "1 back returns to /");
    await waitForAddr("/", "addr / after same-path-twice", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 15: Typed localhost:PORT on same site keeps login & zero site.close
  await runCase("typed localhost:PORT keeps login", async () => {
    await driver.evaluateMain(`window.__typeAddress(${JSON.stringify(slotId)}, ${JSON.stringify(`${hostLabel}/about`)})`);
    await waitForFrameInfo("/about", "typed localhost:PORT/about");
    await waitForAddr("/about", "addr after typed localhost:PORT/about", { backDisabled: false });
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "back after typed localhost:PORT/about");
    await waitForAddr("/", "addr / after typed localhost:PORT/about", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Case 16: Form POST -> 303 redirect, and 200 form POST -> Reload sends GET (never re-POSTs)
  await runCase("form POST 303 and POST->GET reload", async () => {
    const c1 = await navCount();
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "submitForm" })`,
    );
    await waitForProxyNav(c1, "/form-done?note=ok", "form POST 303");
    await waitForAddr("/form-done?note=ok", "addr after form POST 303", { backDisabled: false });
    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "back from /form-done");
    await waitForAddr("/", "addr / after form POST 303", { backDisabled: true });

    const beforeStay = await harness.getState();
    const c2 = await navCount();
    await driver.evaluateMain(
      `window.__callTabFrame(${JSON.stringify(slotId)}, ${JSON.stringify(tab.origin)}, { cmd: "submitStayForm" })`,
    );
    await waitForProxyNav(c2, "/form-post-stay", "form POST stay");
    await waitForAddr("/form-post-stay", "addr /form-post-stay", { backDisabled: false });
    const afterPost = await harness.getState();
    assert(afterPost.postStayCount === beforeStay.postStayCount + 1, "postStayCount should increment");

    const c3 = await navCount();
    await driver.evaluateMain(`window.__clickReload(${JSON.stringify(slotId)})`);
    await waitForProxyNav(c3, "/form-post-stay", "reload after form POST stay");
    const afterReload = await harness.getState();
    assert(
      afterReload.postStayCount === afterPost.postStayCount &&
        afterReload.getStayCount === afterPost.getStayCount + 1,
      `Reload after form POST re-POSTed! before=${JSON.stringify(afterPost)} after=${JSON.stringify(afterReload)}`,
    );

    await driver.evaluateMain(`window.__clickBack(${JSON.stringify(slotId)})`);
    await waitForFrameInfo("/", "back from /form-post-stay");
    await waitForAddr("/", "addr / after form POST stay", { backDisabled: true });
    await verifyLoggedInOnHome();
  });

  // Verify ZERO site.close calls throughout the entire matrix!
  const finalState = await harness.getState();
  assert(
    finalState.closeCountA === 0 && finalState.closeCountB === 0 && finalState.closeCountPort === 0,
    `[${engineName}/${label}] unexpected site.close! state=${JSON.stringify(finalState)}`,
  );

  return failures;
}

async function runScenario(engineName, driver, hostOrigin, harness, continueOnError) {
  await driver.navigate(`${hostOrigin}/`);
  await waitForCondition(
    () => driver.evaluateMain(`typeof window.__mountViewer === "function"`),
    5000,
    `[${engineName}] host module script ready`,
  );

  // Mount Tab A in real openSiteTab, and raw Tab B for cross-tab cookie isolation check.
  await driver.evaluateMain(
    `window.__mountViewer("mount", ${JSON.stringify(harness.siteA)}, ${JSON.stringify(harness.tabA)})`,
  );
  await driver.evaluateMain(
    `window.__mountRawFrame("rawB", ${JSON.stringify(harness.tabB.startUrl)})`,
  );

  // Wait for both Tab A and Tab B to load "/".
  await waitForCondition(async () => {
    const a = await driver
      .evaluateMain(`window.__callTabFrame("mount", ${JSON.stringify(harness.tabA.origin)}, { cmd: "info", timeoutMs: 250 })`)
      .catch(() => null);
    const b = await driver
      .evaluateMain(`window.__callRawFrame("rawB", ${JSON.stringify(harness.tabB.origin)}, { cmd: "info", timeoutMs: 250 })`)
      .catch(() => null);
    return a?.path === "/" && b?.path === "/";
  }, 6000, `[${engineName}] initial openSiteTab A and raw B`);

  // 1. Login, cookies, document.cookie, WS, same-site attack on Tab B.
  const checksA = await driver.evaluateMain(
    `window.__callTabFrame("mount", ${JSON.stringify(harness.tabA.origin)}, { cmd: "runChecks", otherOrigin: ${JSON.stringify(harness.tabB.origin)} })`,
  );
  assert(checksA.title === "Home", `[${engineName}] Tab A title=${checksA.title}`);
  assert(checksA.loginStatus === 200, `[${engineName}] login status=${checksA.loginStatus}`);
  assert(checksA.docCookieBefore === "", `[${engineName}] unexpected cookie before login`);
  assert(
    checksA.docCookieAfter.includes("csrf=csrf-ok") && !checksA.docCookieAfter.includes("sid="),
    `[${engineName}] document.cookie must expose csrf and hide HttpOnly sid`,
  );
  assert(
    checksA.docCookieAfterWrite.includes("js_pref=1") && !checksA.docCookieAfterWrite.includes("sid="),
    `[${engineName}] document.cookie write did not stick`,
  );
  assert(
    checksA.whoami?.cookie.includes("sid=session-ok") &&
      checksA.whoami?.cookie.includes("csrf=csrf-ok") &&
      checksA.whoami?.cookie.includes("js_pref=1"),
    `[${engineName}] Tab A whoami cookie=${JSON.stringify(checksA.whoami)}`,
  );
  assert(
    checksA.ws?.ok &&
      checksA.ws.msgs[0].includes("ws-connected:") &&
      checksA.ws.msgs[0].includes("sid=session-ok") &&
      checksA.ws.msgs[1] === "echo:ping-1",
    `[${engineName}] Tab A WebSocket failed: ${JSON.stringify(checksA.ws)}`,
  );
  assert(
    checksA.otherTabFetchBlocked || checksA.otherTabFetchStatus === 403,
    `[${engineName}] Tab A same-site fetch to Tab B was NOT blocked`,
  );

  // 2. Tab B must NOT see Tab A's session cookie.
  const whoB = await driver.evaluateMain(
    `window.__callRawFrame("rawB", ${JSON.stringify(harness.tabB.origin)}, { cmd: "whoami" })`,
  );
  assert(whoB?.cookie === "", `[${engineName}] Tab B leaked Tab A's cookie`);

  // 3. Cross-site fetch and WebSocket from host origin to Tab A must be rejected.
  const attacks = await driver.evaluateMain(`window.__crossSiteAttacks(${JSON.stringify(harness.tabA)})`);
  assert(attacks.fetchBlocked || attacks.fetchStatus === 403, `[${engineName}] cross-site fetch not blocked`);
  assert(attacks.wsRejected === true, `[${engineName}] cross-site WebSocket not rejected`);

  // 4. Full production openSiteTab matrix on Tab A (cookie + process_tree).
  const failuresA = await runViewerMatrix(
    engineName,
    driver,
    harness,
    "mount",
    harness.siteA,
    harness.tabA,
    "cookie+process_tree",
    continueOnError,
  );

  // 5. Mount Tab Port (owner_port) in production openSiteTab, log in, and run full matrix!
  await driver.evaluateMain(
    `window.__mountViewer("mount", ${JSON.stringify(harness.sitePort)}, ${JSON.stringify(harness.tabPort)})`,
  );
  await waitForCondition(async () => {
    try {
      const p = await driver.evaluateMain(
        `window.__callTabFrame("mount", ${JSON.stringify(harness.tabPort.origin)}, { cmd: "info", timeoutMs: 250 })`,
      );
      return p?.path === "/";
    } catch {
      return false;
    }
  }, 6000, `[${engineName}] initial openSiteTab Port`);

  const checksPort = await driver.evaluateMain(
    `window.__callTabFrame("mount", ${JSON.stringify(harness.tabPort.origin)}, { cmd: "runChecks", otherOrigin: ${JSON.stringify(harness.tabB.origin)} })`,
  );
  assert(
    checksPort.loginStatus === 200 && checksPort.whoami?.cookie.includes("sid=session-ok"),
    `[${engineName}] Tab Port login failed`,
  );

  const failuresPort = await runViewerMatrix(
    engineName,
    driver,
    harness,
    "mount",
    harness.sitePort,
    harness.tabPort,
    "cookie+owner_port",
    continueOnError,
  );

  const allFailures = [...failuresA, ...failuresPort];
  if (allFailures.length > 0) {
    throw new Error(`Failures in ${engineName}:\n  - ${allFailures.join("\n  - ")}`);
  }

  console.log(
    `PASS [${engineName}]: production openSiteTab full matrix (16 cases x [process_tree,owner_port]), isolation, WS, form POST->GET.`,
  );
}

async function runPlaywrightWebKit(hostOrigin, harness, continueOnError) {
  const require = createRequire(import.meta.url);
  const pwPath = process.env.PLAYWRIGHT_CORE || "playwright-core";
  const { webkit } = require(pwPath);
  const launchOpts = {};
  if (process.env.WEBKIT_BIN && fs.existsSync(process.env.WEBKIT_BIN)) {
    launchOpts.executablePath = process.env.WEBKIT_BIN;
  }
  const browser = await webkit.launch(launchOpts);
  const page = await browser.newPage();
  const driver = {
    async navigate(url) {
      await page.goto(url);
    },
    async evaluateMain(expr) {
      return await page.evaluate(expr);
    },
  };
  try {
    await runScenario("WebKit", driver, hostOrigin, harness, continueOnError);
  } finally {
    await browser.close();
  }
}

async function main() {
  const continueOnError = process.argv.includes("--continue-on-error");
  const bundle = bundleLiveBrowser();
  const host = createHostServer(bundle);
  await new Promise((r) => host.server.listen(0, "127.0.0.1", r));
  const hostOrigin = `http://localhost:${host.server.address().port}`;
  let failed = false;

  // Run Chromium (CDP, zero external deps).
  const chromeBin = findChromeBinary();
  const harnessChrome = await startProxyHarness(hostOrigin);
  host.setCtlUrl(harnessChrome.ctlUrl);
  const chrome = await launchChromeCDP(chromeBin);
  try {
    await runScenario("Chromium", chrome, hostOrigin, harnessChrome, continueOnError);
  } catch (err) {
    failed = true;
    console.error(err.message);
    if (!continueOnError) throw err;
  } finally {
    await chrome.close();
    await harnessChrome.close();
  }

  // Optionally run WebKit when requested via --webkit or PLAYWRIGHT_CORE.
  if (process.argv.includes("--webkit") || process.env.PLAYWRIGHT_CORE) {
    const harnessWK = await startProxyHarness(hostOrigin);
    host.setCtlUrl(harnessWK.ctlUrl);
    try {
      await runPlaywrightWebKit(hostOrigin, harnessWK, continueOnError);
    } catch (err) {
      failed = true;
      console.error(err.message);
      if (!continueOnError) throw err;
    } finally {
      await harnessWK.close();
    }
  }

  await new Promise((r) => host.server.close(r));
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
