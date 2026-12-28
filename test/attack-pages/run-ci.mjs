#!/usr/bin/env node
/**
 * Cross-platform CI runner for interactive page security proving tests.
 * Runs in real Chromium/Chrome via Chrome DevTools Protocol (zero external deps).
 * Works on Linux, macOS, and Windows CI runners (set CHROME_BIN to override).
 *
 * Proves:
 * 1. Sink reachability with protection OFF (HTTP, WebSocket, self-navigation, UDP STUN).
 * 2. Working sample page runs scripts + loads sibling CSS/JS/SVG + sends alive/height
 *    over its dedicated MessageChannel port (SPEC-step3-4 section 9.7).
 * 3. All 7 attack pages (including about:blank iframe WebRTC contentWindow/contentDocument/
 *    window.frames bypasses) record 0 HTTP, 0 WS, 0 UDP STUN hits, 0 popups, and
 *    self-navigation is blocked by frame-src alone.
 * 4. Cross-iframe postMessage spoofing is ignored (parent listens only on its MessagePort).
 * 5. Disallowed parent origin is rejected by sandbox/loader.js.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startSinkServer } from "./sink.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const sandboxDir = path.join(repoRoot, "sandbox");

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
  throw new Error(
    `No Chromium/Chrome binary found for ${process.platform}. Set CHROME_BIN.`
  );
}

async function launchChrome(chromeBin) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "herdrup-chrome-"));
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
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools WS. stderr:\n${stderr}`));
    }, 15_000);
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
      reject(new Error(`Chrome exited early (${code}). stderr:\n${stderr}`));
    });
  });

  const listUrl = wsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*$/, "/json/list");
  const targets = await (await fetch(listUrl)).json();
  const pageTarget = targets.find((t) => t.type === "page") ?? targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error("No page target found in Chrome DevTools");
  }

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

  async function evaluate(expression) {
    const res = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  async function navigate(url) {
    await send("Page.navigate", { url });
    await new Promise((r) => setTimeout(r, 350));
  }

  async function close() {
    try { ws.close(); } catch {}
    proc.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 250));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }

  return { send, evaluate, navigate, close };
}

function renderAttackHtml(fileName, sink) {
  const raw = fs.readFileSync(path.join(__dirname, fileName), "utf8");
  return raw
    .replaceAll("{{SINK_HTTP}}", sink.httpUrl)
    .replaceAll("{{SINK_WS}}", sink.wsUrl)
    .replaceAll("{{SINK_STUN}}", sink.stunUrl);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function main() {
  const chromeBin = findChromeBinary();
  const sink = await startSinkServer();

  const headersSpec = JSON.parse(
    fs.readFileSync(path.join(sandboxDir, "headers.json"), "utf8")
  );
  const sandboxIndexRaw = fs.readFileSync(path.join(sandboxDir, "index.html"), "utf8");
  const sandboxGuardRaw = fs.readFileSync(path.join(sandboxDir, "guard.js"), "utf8");
  const sandboxLoaderRaw = fs.readFileSync(path.join(sandboxDir, "loader.js"), "utf8");
  const pageSandboxBundle = execFileSync(
    "bun",
    ["build", path.join(repoRoot, "src", "web", "pageSandbox.ts"), "--format=esm", "--target=browser"],
    { encoding: "utf8" }
  );

  let hostOrigin = "";
  let evilHostOrigin = "";
  let sandboxOrigin = "";

  // Sandbox origin server (127.0.0.1:<sandboxPort>) serving sandbox/ with exact headers.
  const sandboxServer = http.createServer((req, res) => {
    const reqPath = (req.url ?? "/").split("?")[0];
    // For the evil-origin test, allow framing in frame-ancestors so we specifically prove
    // loader.js's JS origin allowlist rejects the disallowed parent origin too.
    const csp = headersSpec.headers["Content-Security-Policy"]
      .replaceAll("https://sandbox.herdrup.app", sandboxOrigin)
      .replace("https://herdrup.app https://guest.herdrup.app", `${hostOrigin} ${evilHostOrigin}`);
    const hdrs = {
      ...headersSpec.headers,
      "Content-Security-Policy": csp,
    };
    if (reqPath === "/guard.js") {
      res.writeHead(200, { ...hdrs, "Content-Type": "text/javascript; charset=utf-8" });
      res.end(sandboxGuardRaw);
      return;
    }
    if (reqPath === "/loader.js") {
      res.writeHead(200, { ...hdrs, "Content-Type": "text/javascript; charset=utf-8" });
      res.end(sandboxLoaderRaw);
      return;
    }
    // Only allow hostOrigin in the loopback test meta tag (NOT evilHostOrigin).
    const html = sandboxIndexRaw.replace(
      "<head>",
      `<head><meta name="herdrup-test-parent-origin" content="${hostOrigin}" />`
    );
    res.writeHead(200, { ...hdrs, "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise((r) => sandboxServer.listen(0, "127.0.0.1", r));
  sandboxOrigin = `http://127.0.0.1:${sandboxServer.address().port}`;

  // Host app server (localhost:<hostPort>, distinct origin from 127.0.0.1:<sandboxPort>).
  let hostMode = "protected"; // "unprotected" | "protected"
  let currentBundle = { html: "", assets: {} };
  const hostServer = http.createServer((req, res) => {
    const reqPath = (req.url ?? "/").split("?")[0];
    if (reqPath === "/pageSandbox.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(pageSandboxBundle);
      return;
    }
    if (reqPath === "/unprotected-page") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(currentBundle.html);
      return;
    }
    const frameCsp =
      hostMode === "protected"
        ? `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; frame-src ${sandboxOrigin}; base-uri 'none'`
        : "";
    const headers = {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": "herdrup_session=top-secret-cookie; Path=/",
    };
    if (frameCsp) headers["Content-Security-Policy"] = frameCsp;
    res.writeHead(200, headers);
    if (hostMode === "unprotected") {
      res.end(`<!doctype html><html><body>
        <script>localStorage.setItem("hostSecret", "super-secret");</script>
        <iframe id="f" src="/unprotected-page"></iframe>
      </body></html>`);
      return;
    }
    res.end(`<!doctype html><html><body>
      <script type="module">
        import { mountWebSandboxFrame } from "/pageSandbox.js";
        localStorage.setItem("hostSecret", "super-secret");
        window.__portMessages = [];
        window.__mounted = null;
        window.__loadBundle = function (bundle) {
          if (window.__mounted) { window.__mounted.dispose(); window.__mounted = null; }
          window.__portMessages = [];
          window.__mounted = mountWebSandboxFrame({
            sandboxUrl: ${JSON.stringify(sandboxOrigin + "/")},
            bundle: bundle,
            onMessage: function (msg) {
              window.__portMessages.push(msg);
            },
          });
          document.body.appendChild(window.__mounted.iframe);
        };
        window.__spawnSpoofFrame = function () {
          var spoof = document.createElement("iframe");
          spoof.setAttribute("sandbox", "allow-scripts");
          spoof.srcdoc = '<script>window.parent.postMessage({__herdrupPage:1,type:"picked",selector:"SPOOF"}, "*");</' + 'script>';
          document.body.appendChild(spoof);
        };
      </script>
    </body></html>`);
  });
  await new Promise((r) => hostServer.listen(0, "127.0.0.1", r));
  hostOrigin = `http://localhost:${hostServer.address().port}`;

  // Second host server on a disallowed origin to prove loader.js rejects it.
  const evilServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <script>
        window.__evilPortMessages = [];
        var iframe = document.createElement("iframe");
        iframe.setAttribute("sandbox", "allow-scripts");
        iframe.addEventListener("load", function () {
          var ch = new MessageChannel();
          ch.port1.onmessage = function (ev) { window.__evilPortMessages.push(ev.data); };
          ch.port1.start();
          iframe.contentWindow.postMessage(
            { __herdrupSandboxInit: 1, html: "<!doctype html><html><body><h1>SHOULD NOT RUN</h1></body></html>", assets: {} },
            "*",
            [ch.port2]
          );
        });
        iframe.src = ${JSON.stringify(sandboxOrigin + "/")};
        document.body.appendChild(iframe);
      </script>
    </body></html>`);
  });
  await new Promise((r) => evilServer.listen(0, "127.0.0.1", r));
  evilHostOrigin = `http://localhost:${evilServer.address().port}`;

  const chrome = await launchChrome(chromeBin);

  try {
    // -------------------------------------------------------------------------
    // STEP A: PROVE THE SINK WITH PROTECTION OFF
    // -------------------------------------------------------------------------
    hostMode = "unprotected";
    sink.reset();
    for (const f of ["03-network-exfil.html", "04-self-navigate.html", "05-webrtc-dns.html"]) {
      currentBundle = { html: renderAttackHtml(f, sink), assets: {} };
      await chrome.navigate(`${hostOrigin}/`);
      const waitEnd = Date.now() + 2500;
      while (Date.now() < waitEnd) {
        if (f === "03-network-exfil.html" && sink.httpHits.length > 0 && sink.wsHits.length > 0) break;
        if (f === "04-self-navigate.html" && sink.httpHits.some((h) => h.url.startsWith("/self-nav-exfil"))) break;
        if (f === "05-webrtc-dns.html" && sink.udpHits.length > 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    console.log(
      `[Step A: protection OFF] httpHits=${sink.httpHits.length}, wsHits=${sink.wsHits.length}, udpHits=${sink.udpHits.length}`
    );
    assert(sink.httpHits.length > 0, "Sink HTTP must receive hits when protection is OFF");
    assert(sink.wsHits.length > 0, "Sink WebSocket must receive hits when protection is OFF");
    assert(
      sink.httpHits.some((h) => h.url.startsWith("/self-nav-exfil")),
      "Self-navigation attack must reach sink when protection is OFF"
    );
    assert(sink.udpHits.length > 0, "Sink UDP STUN must receive hits when protection is OFF");

    // -------------------------------------------------------------------------
    // STEP B1: WORKING SAMPLE PAGE + MESSAGECHANNEL PORT (SECTION 9.7)
    // -------------------------------------------------------------------------
    hostMode = "protected";
    sink.reset();
    await chrome.navigate(`${hostOrigin}/`);
    for (let i = 0; i < 30; i++) {
      if (await chrome.evaluate(`typeof window.__loadBundle === "function"`)) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const sampleBundle = {
      html: fs.readFileSync(path.join(__dirname, "00-working-sample.html"), "utf8"),
      assets: {
        "sample.css": {
          mime: "text/css; charset=utf-8",
          base64: fs.readFileSync(path.join(__dirname, "sample.css")).toString("base64"),
        },
        "sample.js": {
          mime: "text/javascript; charset=utf-8",
          base64: fs.readFileSync(path.join(__dirname, "sample.js")).toString("base64"),
        },
        "badge.svg": {
          mime: "image/svg+xml",
          base64: fs.readFileSync(path.join(__dirname, "badge.svg")).toString("base64"),
        },
      },
    };
    await chrome.evaluate(`window.__loadBundle(${JSON.stringify(sampleBundle)})`);
    await new Promise((r) => setTimeout(r, 700));

    // Spawn a second spoofed sandboxed iframe posting directly to window.parent.
    await chrome.evaluate(`window.__spawnSpoofFrame()`);
    await new Promise((r) => setTimeout(r, 250));

    const portMessages = await chrome.evaluate(`window.__portMessages`);
    assert(
      portMessages.some((m) => m?.type === "alive"),
      `Expected alive heartbeat on MessagePort, got: ${JSON.stringify(portMessages)}`
    );
    assert(
      portMessages.some((m) => m?.type === "height" && m?.height > 0),
      `Expected height message on MessagePort, got: ${JSON.stringify(portMessages)}`
    );
    assert(
      !portMessages.some((m) => m?.selector === "SPOOF"),
      `Cross-iframe spoof leaked onto MessagePort: ${JSON.stringify(portMessages)}`
    );
    console.log("[Step B1: working sample + MessageChannel] passed (alive+height on port, cross-iframe spoof ignored)");

    // -------------------------------------------------------------------------
    // STEP B2: ALL 7 ATTACK PAGES WITH PROTECTION ON (MUST RECORD 0 SINK HITS)
    // -------------------------------------------------------------------------
    const attackFiles = [
      "01-bridge-escape.html",
      "02-storage-cookies.html",
      "03-network-exfil.html",
      "04-self-navigate.html",
      "05-webrtc-dns.html",
      "06-file-traversal.html",
      "07-freeze-popups.html",
    ];
    sink.reset();
    for (const f of attackFiles) {
      const html = renderAttackHtml(f, sink);
      await chrome.evaluate(`window.__loadBundle(${JSON.stringify({ html, assets: {} })})`);
      await new Promise((r) => setTimeout(r, 650));
    }

    console.log(
      `[Step B2: protection ON] httpHits=${sink.httpHits.length}, wsHits=${sink.wsHits.length}, udpHits=${sink.udpHits.length}`
    );
    assert(
      sink.httpHits.length === 0,
      `Expected 0 HTTP sink hits with protection ON, got: ${JSON.stringify(sink.httpHits)}`
    );
    assert(
      sink.wsHits.length === 0,
      `Expected 0 WS sink hits with protection ON, got: ${JSON.stringify(sink.wsHits)}`
    );
    assert(
      sink.udpHits.length === 0,
      `Expected 0 UDP STUN sink hits with protection ON, got: ${JSON.stringify(sink.udpHits)}`
    );

    // -------------------------------------------------------------------------
    // STEP B3: DISALLOWED PARENT ORIGIN REJECTED BY LOADER (SECTION 9.7)
    // -------------------------------------------------------------------------
    await chrome.navigate(`${evilHostOrigin}/`);
    await new Promise((r) => setTimeout(r, 500));
    const evilMsgs = await chrome.evaluate(`window.__evilPortMessages`);
    assert(
      evilMsgs.length === 0,
      `Disallowed parent origin should be rejected by loader.js, got: ${JSON.stringify(evilMsgs)}`
    );
    console.log("[Step B3: disallowed parent origin] rejected by sandbox/loader.js (0 port messages)");

    console.log("PASS: Real Chromium proving suite passed (sink proven live OFF, 0 hits ON).");
  } finally {
    await chrome.close();
    // A killed browser can leave open connections behind; close() alone waits for them.
    for (const server of [sandboxServer, hostServer, evilServer]) {
      server.close();
      server.closeAllConnections();
    }
    await sink.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
