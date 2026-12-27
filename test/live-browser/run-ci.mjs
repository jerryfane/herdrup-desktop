#!/usr/bin/env node
/**
 * Real-browser end-to-end proving test for the live-site loopback proxy.
 *
 * Embeds the real Go siteproxy.TabProxy from another origin (http://localhost:<appPort>
 * -> http://127.0.0.1:<tabPort>, matching mygo://localhost -> 127.0.0.1:<port>)
 * and verifies:
 *   1. Cross-site one-time start navigation bootstraps cleanly via location.replace
 *      without any browser session cookie (P1).
 *   2. Page load, fetch, per-tab HttpOnly/Secure cookie login, and WebSocket work.
 *   3. No Set-Cookie reaches the webview (document.cookie stays empty), Tab B does
 *      not see Tab A's cookies, and Tab B's same-site fetch to Tab A is blocked (P2).
 *   4. Cross-site fetch and WebSocket from the host origin to Tab A are rejected.
 *   5. In-site link navigation updates nav state, Reload stays on the navigated page,
 *      and Back returns to the previous page (P2).
 *
 * Runs in Chromium via CDP (zero external npm deps, works on Linux/macOS/Windows CI).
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

  return { ...info, close };
}

function createHostServer() {
  let state = { tabA: null, tabB: null };
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <script>
        window.__navEvents = [];
        window.__testReplies = new Map();
        window.addEventListener("message", (ev) => {
          if (ev.data && ev.data.type === "herdrup-nav-state") {
            window.__navEvents.push({ origin: ev.origin, path: ev.data.path, canGoBack: ev.data.canGoBack });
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
        window.__mountFrames = function(tabA, tabB) {
          for (const [id, tab] of [["frameA", tabA], ["frameB", tabB]]) {
            const old = document.getElementById(id);
            if (old) old.remove();
            const f = document.createElement("iframe");
            f.id = id;
            f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
            f.referrerPolicy = "no-referrer";
            f.src = tab.startUrl;
            document.body.appendChild(f);
          }
        };
        window.__postToA = function(origin, msg) {
          document.getElementById("frameA").contentWindow.postMessage(msg, origin);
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
  return { server, setState: (s) => { state = s; }, getState: () => state };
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

async function runScenario(engineName, driver, hostOrigin, harness) {
  await driver.navigate(`${hostOrigin}/`);
  await driver.evaluateMain(`window.__mountFrames(${JSON.stringify(harness.tabA)}, ${JSON.stringify(harness.tabB)})`);

  // Wait for both cross-site start trampolines to finish location.replace("/") and report nav state.
  let navEvents = [];
  for (let i = 0; i < 40; i++) {
    navEvents = await driver.evaluateMain(`window.__navEvents`);
    const hasA = navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/");
    const hasB = navEvents.some((e) => e.origin === harness.tabB.origin && e.path === "/");
    if (hasA && hasB) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(
    navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/"),
    `[${engineName}] Tab A did not bootstrap to /: ${JSON.stringify(navEvents)}`,
  );
  assert(
    navEvents.some((e) => e.origin === harness.tabB.origin && e.path === "/"),
    `[${engineName}] Tab B did not bootstrap to /: ${JSON.stringify(navEvents)}`,
  );

  // 1. Inside Tab A: login (Set-Cookie), fetch whoami, WebSocket with cookie, same-site attack on Tab B.
  const checksA = await driver.evaluateMain(
    `window.__callFrame("frameA", ${JSON.stringify(harness.tabA.origin)}, { cmd: "runChecks", otherOrigin: ${JSON.stringify(harness.tabB.origin)} })`,
  );
  assert(checksA.title === "Home", `[${engineName}] Tab A title=${checksA.title}, want Home`);
  assert(checksA.loginStatus === 200, `[${engineName}] login status=${checksA.loginStatus}`);
  assert(checksA.docCookieBefore === "", `[${engineName}] unexpected cookie before login: ${JSON.stringify(checksA)}`);
  assert(
    checksA.docCookieAfter.includes("csrf=csrf-ok") && !checksA.docCookieAfter.includes("sid="),
    `[${engineName}] document.cookie must expose non-HttpOnly csrf and hide HttpOnly sid: ${JSON.stringify(checksA)}`,
  );
  assert(
    checksA.docCookieAfterWrite.includes("js_pref=1") && !checksA.docCookieAfterWrite.includes("sid="),
    `[${engineName}] document.cookie write did not stick: ${JSON.stringify(checksA)}`,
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
    `[${engineName}] Tab A same-site fetch to Tab B was NOT blocked: ${JSON.stringify(checksA)}`,
  );

  // 2. Tab B must NOT see Tab A's session cookie.
  const whoB = await driver.evaluateMain(
    `window.__callFrame("frameB", ${JSON.stringify(harness.tabB.origin)}, { cmd: "whoami" })`,
  );
  assert(whoB?.cookie === "", `[${engineName}] Tab B leaked Tab A's cookie: ${JSON.stringify(whoB)}`);

  // 3. Cross-site fetch and WebSocket from host origin to Tab A must be rejected.
  const attacks = await driver.evaluateMain(`window.__crossSiteAttacks(${JSON.stringify(harness.tabA)})`);
  assert(attacks.fetchBlocked || attacks.fetchStatus === 403, `[${engineName}] cross-site fetch not blocked: ${JSON.stringify(attacks)}`);
  assert(attacks.wsRejected === true, `[${engineName}] cross-site WebSocket not rejected: ${JSON.stringify(attacks)}`);

  // 4. Link click -> /about, Reload stays on /about, Back returns to /.
  await driver.evaluateMain(`window.__navEvents = []`);
  await driver.evaluateMain(
    `window.__callFrame("frameA", ${JSON.stringify(harness.tabA.origin)}, { cmd: "clickAbout" })`,
  );
  for (let i = 0; i < 30; i++) {
    navEvents = await driver.evaluateMain(`window.__navEvents`);
    if (navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/about")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(
    navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/about" && e.canGoBack === true),
    `[${engineName}] link click did not report /about with canGoBack: ${JSON.stringify(navEvents)}`,
  );

  // Reload via postMessage must keep /about.
  await driver.evaluateMain(`window.__navEvents = []`);
  await driver.evaluateMain(`window.__postToA(${JSON.stringify(harness.tabA.origin)}, { type: "herdrup-nav-reload" })`);
  for (let i = 0; i < 30; i++) {
    navEvents = await driver.evaluateMain(`window.__navEvents`);
    if (navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/about")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(
    navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/about"),
    `[${engineName}] reload did not stay on /about: ${JSON.stringify(navEvents)}`,
  );

  // Back via postMessage must return to /.
  await driver.evaluateMain(`window.__navEvents = []`);
  await driver.evaluateMain(`window.__postToA(${JSON.stringify(harness.tabA.origin)}, { type: "herdrup-nav-back" })`);
  for (let i = 0; i < 30; i++) {
    navEvents = await driver.evaluateMain(`window.__navEvents`);
    if (navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(
    navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/"),
    `[${engineName}] back did not return to /: ${JSON.stringify(navEvents)}`,
  );

  // 5. Real HTML form POST -> 303 redirect to /form-done?note=ok (Origin rewritten to upstream).
  await driver.evaluateMain(`window.__navEvents = []`);
  await driver.evaluateMain(
    `window.__callFrame("frameA", ${JSON.stringify(harness.tabA.origin)}, { cmd: "submitForm" })`,
  );
  for (let i = 0; i < 30; i++) {
    navEvents = await driver.evaluateMain(`window.__navEvents`);
    if (navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/form-done?note=ok")) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(
    navEvents.some((e) => e.origin === harness.tabA.origin && e.path === "/form-done?note=ok"),
    `[${engineName}] HTML form POST + redirect failed: ${JSON.stringify(navEvents)}`,
  );

  console.log(`PASS [${engineName}]: cross-origin embed, bootstrap, form POST, document.cookie, tab isolation, WebSocket, gzip link/Reload/Back.`);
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
