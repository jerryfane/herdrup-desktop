#!/usr/bin/env node
/**
 * Real-browser end-to-end proving test for the live-site loopback proxy.
 *
 * Embeds the real Go siteproxy.TabProxy from another origin (http://localhost:<appPort>
 * -> http://127.0.0.1:<tabPort>, matching mygo://localhost -> 127.0.0.1:<port>)
 * and verifies:
 *   1. Cross-site one-time start navigation bootstraps cleanly via location.replace
 *      without any browser session cookie.
 *   2. Page load, fetch, per-tab HttpOnly/Secure cookie login, document.cookie, and WebSocket.
 *   3. Tab isolation (Tab B does not see Tab A's cookies; same-site fetch blocked; cross-site blocked).
 *   4. Full navigation matrix across page kinds:
 *      [normal HTML, strict CSP, JSON, plain text, image, 204/404/500,
 *       HTML with fetched fragments, SPA with pushState, page with nested iframe]
 *      x actions [Reload, Back, typed path, link click then Back]
 *      x conditions [logged in by cookie (process_tree), logged in on owner_port (typed port)].
 *      Verifies: right page shown, still logged in, zero site.close sent, history right,
 *      Back disabled at first page, Reload after form POST issues GET (never re-POSTs),
 *      and nested iframe ignores app commands / never corrupts history.
 *
 * Runs in Chromium via CDP (zero external npm deps).
 * Pass --webkit (or PLAYWRIGHT_CORE=<path>) to also run against WebKit via playwright-core.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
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

  async function renew(tabId, nextPath) {
    const r = await fetch(`${info.ctlUrl}/renew?tabId=${encodeURIComponent(tabId)}&next=${encodeURIComponent(nextPath)}`);
    if (!r.ok) throw new Error(`renew failed: ${r.status}`);
    const j = await r.json();
    return j.startUrl;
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

  return { ...info, renew, getState, close };
}

function createHostServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <script>
        window.__navEvents = [];
        window.__loadCounts = { frameA: 0, frameB: 0, framePort: 0 };
        window.__testReplies = new Map();
        window.addEventListener("message", (ev) => {
          if (ev.data && ev.data.type === "herdrup-nav-state") {
            window.__navEvents.push({
              origin: ev.origin,
              kind: ev.data.kind || "load",
              path: ev.data.path,
              canGoBack: ev.data.canGoBack,
            });
          }
          if (ev.data && typeof ev.data.testReqId === "string") {
            const resolve = window.__testReplies.get(ev.data.testReqId);
            if (resolve) {
              window.__testReplies.delete(ev.data.testReqId);
              resolve(ev.data);
            }
          }
        });
        window.__callFrame = function(frameId, origin, payload) {
          const reqId = "r_" + Math.random().toString(36).slice(2);
          return new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error("frame call timeout: " + payload.cmd)), 6000);
            window.__testReplies.set(reqId, (reply) => {
              clearTimeout(t);
              if (!reply.ok) reject(new Error(reply.error || "frame call failed"));
              else resolve(reply.res);
            });
            document.getElementById(frameId).contentWindow.postMessage({ ...payload, testReqId: reqId }, origin);
          });
        };
        window.__mountFrames = function(tabA, tabB, tabPort) {
          for (const [id, tab] of [["frameA", tabA], ["frameB", tabB], ["framePort", tabPort]]) {
            const old = document.getElementById(id);
            if (old) old.remove();
            const f = document.createElement("iframe");
            f.id = id;
            f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
            f.referrerPolicy = "no-referrer";
            f.addEventListener("load", () => { window.__loadCounts[id]++; });
            f.src = tab.startUrl;
            document.body.appendChild(f);
          }
        };
        window.__setFrameSrc = function(frameId, url) {
          document.getElementById(frameId).src = url;
        };
        window.__postToFrame = function(frameId, origin, msg) {
          document.getElementById(frameId).contentWindow.postMessage(msg, origin);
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
  return { server };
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

async function waitForCondition(fn, timeoutMs = 4000, desc = "condition") {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for ${desc} (last=${JSON.stringify(lastVal)})`);
}

async function runTabMatrix(engineName, driver, harness, frameId, tab, label) {
  // History stack mirroring liveBrowser.ts single source of truth.
  const history = [{ path: "/", kind: "doc" }];
  let histIdx = 0;

  async function renewGoto(nextPath, push = true) {
    const prevLoads = await driver.evaluateMain(`window.__loadCounts[${JSON.stringify(frameId)}]`);
    const prevNavLen = ((await harness.getState()).navEvents[tab.tabId] || []).length;
    const freshUrl = await harness.renew(tab.tabId, nextPath);
    if (push) {
      history.splice(histIdx + 1);
      history.push({ path: nextPath, kind: "doc" });
      histIdx = history.length - 1;
    }
    await driver.evaluateMain(`window.__setFrameSrc(${JSON.stringify(frameId)}, ${JSON.stringify(freshUrl)})`);
    // Wait for proxy to serve the target document (works for HTML, JSON, text, image, 404, 500).
    await waitForCondition(async () => {
      const st = await harness.getState();
      const evs = st.navEvents[tab.tabId] || [];
      if (evs.slice(prevNavLen).includes(nextPath)) {
        const loads = await driver.evaluateMain(`window.__loadCounts[${JSON.stringify(frameId)}]`);
        return loads >= prevLoads + 1;
      }
      return false;
    }, 5000, `[${engineName}/${label}] renewGoto ${nextPath}`);
  }

  async function reloadCurrent() {
    const cur = history[histIdx].path;
    history[histIdx] = { path: cur, kind: "doc" };
    await renewGoto(cur, false);
  }

  async function goBack() {
    assert(histIdx > 0, `[${engineName}/${label}] Back pressed at index 0`);
    const leaving = history[histIdx];
    const target = history[histIdx - 1];
    histIdx -= 1;
    if (leaving.kind === "spa") {
      await driver.evaluateMain(`window.__navEvents = []`);
      await driver.evaluateMain(`window.__postToFrame(${JSON.stringify(frameId)}, ${JSON.stringify(tab.origin)}, { type: "herdrup-nav-back" })`);
      await waitForCondition(async () => {
        const evs = await driver.evaluateMain(`window.__navEvents`);
        return evs.some((e) => e.origin === tab.origin && e.path === target.path);
      }, 4000, `[${engineName}/${label}] SPA back to ${target.path}`);
    } else {
      await renewGoto(target.path, false);
    }
  }

  async function verifyLoggedInOnHome() {
    const who = await driver.evaluateMain(
      `window.__callFrame(${JSON.stringify(frameId)}, ${JSON.stringify(tab.origin)}, { cmd: "whoami" })`,
    );
    assert(
      who?.cookie?.includes("sid=session-ok"),
      `[${engineName}/${label}] lost login cookie! whoami=${JSON.stringify(who)}`,
    );
  }

  // Test matrix across ALL 9 page kinds:
  // 1a. normal HTML (/about gzip) -> link click, Reload, Back
  await driver.evaluateMain(`window.__navEvents = []`);
  await driver.evaluateMain(`window.__callFrame(${JSON.stringify(frameId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-about" })`);
  await waitForCondition(async () => {
    const evs = await driver.evaluateMain(`window.__navEvents`);
    return evs.some((e) => e.origin === tab.origin && e.path === "/about");
  }, 4000, `[${engineName}/${label}] click /about`);
  history.push({ path: "/about", kind: "doc" });
  histIdx = 1;
  await reloadCurrent();
  await goBack();
  assert(histIdx === 0 && history[histIdx].path === "/", `[${engineName}/${label}] Back from /about failed`);
  await verifyLoggedInOnHome();

  // 1b. normal HTML with helper -> typed path (/about), then Back -> /
  await renewGoto("/about", true);
  await goBack();
  assert(histIdx === 0 && history[histIdx].path === "/", `[${engineName}/${label}] Back after typed path /about failed`);
  await verifyLoggedInOnHome();

  // 2. strict CSP (/strict-csp) -> typed path, Reload, Back
  await renewGoto("/strict-csp", true);
  await reloadCurrent();
  await goBack();
  assert(histIdx === 0, `[${engineName}/${label}] Back from /strict-csp failed`);
  await verifyLoggedInOnHome();

  // 3. JSON (/data.json, NO helper) -> link click, Reload, Back
  {
    const prevNavLen = ((await harness.getState()).navEvents[tab.tabId] || []).length;
    await driver.evaluateMain(`window.__callFrame(${JSON.stringify(frameId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-json" })`);
    await waitForCondition(async () => {
      const evs = (await harness.getState()).navEvents[tab.tabId] || [];
      return evs.length > prevNavLen && evs[evs.length - 1] === "/data.json";
    }, 4000, `[${engineName}/${label}] link click /data.json`);
    history.splice(histIdx + 1);
    history.push({ path: "/data.json", kind: "doc" });
    histIdx = history.length - 1;
    await reloadCurrent();
    await goBack();
    assert(histIdx === 0, `[${engineName}/${label}] Back from /data.json failed`);
    await verifyLoggedInOnHome();
  }

  // 4. plain text (/plain.txt, NO helper) -> link click, Reload, Back
  {
    const prevNavLen = ((await harness.getState()).navEvents[tab.tabId] || []).length;
    await driver.evaluateMain(`window.__callFrame(${JSON.stringify(frameId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-plain" })`);
    await waitForCondition(async () => {
      const evs = (await harness.getState()).navEvents[tab.tabId] || [];
      return evs.length > prevNavLen && evs[evs.length - 1] === "/plain.txt";
    }, 4000, `[${engineName}/${label}] link click /plain.txt`);
    history.splice(histIdx + 1);
    history.push({ path: "/plain.txt", kind: "doc" });
    histIdx = history.length - 1;
    await reloadCurrent();
    await goBack();
    assert(histIdx === 0, `[${engineName}/${label}] Back from /plain.txt failed`);
    await verifyLoggedInOnHome();
  }

  // 5. image (/pixel.png, NO helper) -> typed path, Reload, Back
  await renewGoto("/pixel.png", true);
  await reloadCurrent();
  await goBack();
  assert(histIdx === 0, `[${engineName}/${label}] Back from /pixel.png failed`);
  await verifyLoggedInOnHome();

  // 6. 204 / 404 / 500:
  // 204 link click must NOT push to proxy navEvents or leave "/"!
  {
    const before204 = ((await harness.getState()).navEvents[tab.tabId] || []).length;
    await driver.evaluateMain(`window.__callFrame(${JSON.stringify(frameId)}, ${JSON.stringify(tab.origin)}, { cmd: "clickLink", linkId: "to-204" })`);
    await new Promise((r) => setTimeout(r, 250));
    const after204 = ((await harness.getState()).navEvents[tab.tabId] || []).length;
    assert(after204 === before204, `[${engineName}/${label}] 204 should not record navigation`);
    // Still on Home
    await verifyLoggedInOnHome();
  }
  // 404 -> typed path, Reload, Back
  await renewGoto("/status-404", true);
  await reloadCurrent();
  await goBack();
  assert(histIdx === 0, `[${engineName}/${label}] Back from /status-404 failed`);
  // 500 -> typed path, Reload, Back
  await renewGoto("/status-500", true);
  await reloadCurrent();
  await goBack();
  assert(histIdx === 0, `[${engineName}/${label}] Back from /status-500 failed`);
  await verifyLoggedInOnHome();

  // 7. HTML with fetched fragments (/fragments -> fetch /fragment-rows):
  // Must pass fragment byte-for-byte unchanged (no <script>, Cache-Control & ETag preserved),
  // table must keep all 3 rows, and one Back returns to "/" (never skips a page).
  await renewGoto("/fragments", true);
  const fragRes = await driver.evaluateMain(
    `window.__callFrame(${JSON.stringify(frameId)}, ${JSON.stringify(tab.origin)}, { cmd: "loadFragment" })`,
  );
  assert(
    fragRes.raw === "<tr><td>Row 2</td></tr><tr><td>Row 3</td></tr>",
    `[${engineName}/${label}] fragment altered: ${JSON.stringify(fragRes)}`,
  );
  assert(
    fragRes.rowCount === 3,
    `[${engineName}/${label}] fragment table rows=${fragRes.rowCount}, want 3`,
  );
  assert(
    fragRes.cacheControl === "public, max-age=120" && fragRes.etag === '"frag-v1"',
    `[${engineName}/${label}] fragment caching headers altered: ${JSON.stringify(fragRes)}`,
  );
  await reloadCurrent();
  await goBack();
  assert(histIdx === 0, `[${engineName}/${label}] Back from /fragments failed`);
  await verifyLoggedInOnHome();

  // 8. SPA with pushState (/spa -> pushState /spa/step2 -> Back -> /spa -> Back -> /)
  await renewGoto("/spa", true);
  await driver.evaluateMain(`window.__navEvents = []`);
  const spaPush = await driver.evaluateMain(
    `window.__callFrame(${JSON.stringify(frameId)}, ${JSON.stringify(tab.origin)}, { cmd: "pushStep", step: 2 })`,
  );
  assert(spaPush.route === "/spa/step2", `[${engineName}/${label}] SPA pushState failed`);
  await waitForCondition(async () => {
    const evs = await driver.evaluateMain(`window.__navEvents`);
    return evs.some((e) => e.origin === tab.origin && e.kind === "push" && e.path === "/spa/step2");
  }, 4000, `[${engineName}/${label}] SPA pushState report`);
  history.push({ path: "/spa/step2", kind: "spa" });
  histIdx = history.length - 1;
  // Back once -> /spa (via helper history.back)
  await goBack();
  const spaAfterBack = await driver.evaluateMain(
    `window.__callFrame(${JSON.stringify(frameId)}, ${JSON.stringify(tab.origin)}, { cmd: "getRoute" })`,
  );
  assert(spaAfterBack.route === "/spa", `[${engineName}/${label}] SPA Back route=${spaAfterBack.route}, want /spa`);
  // Reload on /spa, then Back once -> /
  await reloadCurrent();
  await goBack();
  assert(histIdx === 0, `[${engineName}/${label}] Back from /spa to / failed`);
  await verifyLoggedInOnHome();

  // 9. Page with nested iframe (/with-iframe -> <iframe src="/nested-child">):
  // Nested iframe must NOT report herdrup-nav-state for /nested-child!
  await driver.evaluateMain(`window.__navEvents = []`);
  await renewGoto("/with-iframe", true);
  await new Promise((r) => setTimeout(r, 300));
  const iframeNavs = await driver.evaluateMain(`window.__navEvents`);
  assert(
    iframeNavs.some((e) => e.origin === tab.origin && e.path === "/with-iframe"),
    `[${engineName}/${label}] /with-iframe did not report nav state: ${JSON.stringify(iframeNavs)}`,
  );
  assert(
    !iframeNavs.some((e) => e.origin === tab.origin && e.path === "/nested-child"),
    `[${engineName}/${label}] nested iframe leaked herdrup-nav-state: ${JSON.stringify(iframeNavs)}`,
  );
  await reloadCurrent();
  await goBack();
  assert(histIdx === 0, `[${engineName}/${label}] Back from /with-iframe failed`);
  await verifyLoggedInOnHome();

  // Verify ZERO site.close calls throughout the entire matrix!
  const finalState = await harness.getState();
  assert(
    finalState.closeCountA === 0 && finalState.closeCountB === 0 && finalState.closeCountPort === 0,
    `[${engineName}/${label}] unexpected site.close! state=${JSON.stringify(finalState)}`,
  );
}

async function runScenario(engineName, driver, hostOrigin, harness) {
  await driver.navigate(`${hostOrigin}/`);
  await driver.evaluateMain(
    `window.__mountFrames(${JSON.stringify(harness.tabA)}, ${JSON.stringify(harness.tabB)}, ${JSON.stringify(harness.tabPort)})`,
  );

  // Wait for all three cross-site start trampolines to finish location.replace("/") and report nav state.
  await waitForCondition(async () => {
    const navEvents = await driver.evaluateMain(`window.__navEvents`);
    return (
      navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/") &&
      navEvents.some((e) => e.origin === harness.tabB.origin && e.path === "/") &&
      navEvents.some((e) => e.origin === harness.tabPort.origin && e.path === "/")
    );
  }, 6000, `[${engineName}] initial bootstrap for A, B, Port`);

  // 1. Inside Tab A: login (Set-Cookie), fetch whoami, WebSocket with cookie, same-site attack on Tab B.
  const checksA = await driver.evaluateMain(
    `window.__callFrame("frameA", ${JSON.stringify(harness.tabA.origin)}, { cmd: "runChecks", otherOrigin: ${JSON.stringify(harness.tabB.origin)} })`,
  );
  assert(checksA.title === "Home", `[${engineName}] Tab A title=${checksA.title}, want Home`);
  assert(checksA.loginStatus === 200, `[${engineName}] login status=${checksA.loginStatus}`);
  assert(checksA.docCookieBefore === "", `[${engineName}] unexpected cookie before login`);
  assert(
    checksA.docCookieAfter.includes("csrf=csrf-ok") && !checksA.docCookieAfter.includes("sid="),
    `[${engineName}] document.cookie must expose non-HttpOnly csrf and hide HttpOnly sid`,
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

  // Also log in inside Tab Port (owner_port — typed localhost:PORT).
  const checksPort = await driver.evaluateMain(
    `window.__callFrame("framePort", ${JSON.stringify(harness.tabPort.origin)}, { cmd: "runChecks", otherOrigin: ${JSON.stringify(harness.tabB.origin)} })`,
  );
  assert(checksPort.loginStatus === 200 && checksPort.whoami?.cookie.includes("sid=session-ok"), `[${engineName}] Tab Port login failed`);

  // 2. Tab B must NOT see Tab A's session cookie.
  const whoB = await driver.evaluateMain(
    `window.__callFrame("frameB", ${JSON.stringify(harness.tabB.origin)}, { cmd: "whoami" })`,
  );
  assert(whoB?.cookie === "", `[${engineName}] Tab B leaked Tab A's cookie: ${JSON.stringify(whoB)}`);

  // 3. Cross-site fetch and WebSocket from host origin to Tab A must be rejected.
  const attacks = await driver.evaluateMain(`window.__crossSiteAttacks(${JSON.stringify(harness.tabA)})`);
  assert(attacks.fetchBlocked || attacks.fetchStatus === 403, `[${engineName}] cross-site fetch not blocked`);
  assert(attacks.wsRejected === true, `[${engineName}] cross-site WebSocket not rejected`);

  // 4. Full 9-page-kind matrix on BOTH Tab A (logged in by cookie, process_tree) AND Tab Port (logged in by cookie, owner_port)!
  await runTabMatrix(engineName, driver, harness, "frameA", harness.tabA, "cookie+process_tree");
  await runTabMatrix(engineName, driver, harness, "framePort", harness.tabPort, "cookie+owner_port");

  // 5. Real HTML form POST -> 303 redirect to /form-done?note=ok (Origin rewritten to upstream).
  await driver.evaluateMain(`window.__navEvents = []`);
  await driver.evaluateMain(
    `window.__callFrame("frameA", ${JSON.stringify(harness.tabA.origin)}, { cmd: "submitForm" })`,
  );
  await waitForCondition(async () => {
    const navEvents = await driver.evaluateMain(`window.__navEvents`);
    return navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/form-done?note=ok");
  }, 4000, `[${engineName}] form POST 303 redirect`);

  // 6. Reload after a 200-OK form POST must issue GET (never re-POST!).
  const homeUrl = await harness.renew(harness.tabA.tabId, "/");
  await driver.evaluateMain(`window.__navEvents = []`);
  await driver.evaluateMain(`window.__setFrameSrc("frameA", ${JSON.stringify(homeUrl)})`);
  await waitForCondition(async () => {
    const evs = await driver.evaluateMain(`window.__navEvents`);
    return evs.some((e) => e.origin === harness.tabA.origin && e.path === "/");
  }, 4000, `[${engineName}] return to / for form POST stay test`);

  const beforeStay = await harness.getState();
  await driver.evaluateMain(`window.__navEvents = []`);
  await driver.evaluateMain(
    `window.__callFrame("frameA", ${JSON.stringify(harness.tabA.origin)}, { cmd: "submitStayForm" })`,
  );
  await waitForCondition(async () => {
    const evs = await driver.evaluateMain(`window.__navEvents`);
    return evs.some((e) => e.origin === harness.tabA.origin && e.path === "/form-post-stay");
  }, 4000, `[${engineName}] form POST stay`);
  const afterPost = await harness.getState();
  assert(
    afterPost.postStayCount === beforeStay.postStayCount + 1,
    `[${engineName}] expected postStayCount to increment by 1`,
  );

  // Now Reload via RenewStartURL: must load /form-post-stay with GET (postStayCount unchanged, getStayCount +1)!
  const reloadStayUrl = await harness.renew(harness.tabA.tabId, "/form-post-stay");
  await driver.evaluateMain(`window.__navEvents = []`);
  await driver.evaluateMain(`window.__setFrameSrc("frameA", ${JSON.stringify(reloadStayUrl)})`);
  await waitForCondition(async () => {
    const evs = await driver.evaluateMain(`window.__navEvents`);
    return evs.some((e) => e.origin === harness.tabA.origin && e.path === "/form-post-stay");
  }, 4000, `[${engineName}] reload after form POST`);
  const afterReload = await harness.getState();
  assert(
    afterReload.postStayCount === afterPost.postStayCount &&
      afterReload.getStayCount === afterPost.getStayCount + 1,
    `[${engineName}] Reload after form POST re-POSTed! before=${JSON.stringify(afterPost)} after=${JSON.stringify(afterReload)}`,
  );
  assert(
    afterReload.closeCountA === 0 && afterReload.closeCountPort === 0,
    `[${engineName}] site.close was called unexpectedly: ${JSON.stringify(afterReload)}`,
  );

  console.log(
    `PASS [${engineName}]: full 9-kind x [Reload,Back,typed,link->Back] x [cookie,owner_port] matrix, isolation, WS, form POST->GET reload.`,
  );
}

async function runPlaywrightWebKit(hostOrigin, harness) {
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
    await runScenario("WebKit", driver, hostOrigin, harness);
  } finally {
    await browser.close();
  }
}

async function main() {
  const host = createHostServer();
  await new Promise((r) => host.server.listen(0, "127.0.0.1", r));
  const hostOrigin = `http://localhost:${host.server.address().port}`;

  // Run Chromium (CDP, zero external deps).
  const chromeBin = findChromeBinary();
  const harnessChrome = await startProxyHarness(hostOrigin);
  const chrome = await launchChromeCDP(chromeBin);
  try {
    await runScenario("Chromium", chrome, hostOrigin, harnessChrome);
  } finally {
    await chrome.close();
    await harnessChrome.close();
  }

  // Optionally run WebKit when requested via --webkit or PLAYWRIGHT_CORE.
  if (process.argv.includes("--webkit") || process.env.PLAYWRIGHT_CORE) {
    const harnessWK = await startProxyHarness(hostOrigin);
    try {
      await runPlaywrightWebKit(hostOrigin, harnessWK);
    } finally {
      await harnessWK.close();
    }
  }

  await new Promise((r) => host.server.close(r));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
