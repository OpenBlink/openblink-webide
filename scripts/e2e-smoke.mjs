// SPDX-FileCopyrightText: Copyright (c) 2025-2026 OpenBlink All Rights Reserved.
// SPDX-License-Identifier: BSD-3-Clause

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = new URL("../public_html/", import.meta.url);
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
};

async function waitFor(label, read, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(30);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function launchChrome(profile) {
  const flags = [
    "--headless=new", "--remote-debugging-port=0", "--no-first-run",
    "--disable-dev-shm-usage", "--disable-background-networking", "--lang=en-US",
    `--user-data-dir=${profile}`, "about:blank",
  ];
  for (const binary of ["google-chrome", "chromium", "chromium-browser"]) {
    const chrome = spawn(binary, flags, { stdio: ["ignore", "ignore", "pipe"] });
    try {
      await once(chrome, "spawn");
      return chrome;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  throw new Error("Install google-chrome, chromium, or chromium-browser to run browser smoke tests.");
}

async function connect(url, exceptions) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let id = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === "Runtime.exceptionThrown") {
      const details = message.params.exceptionDetails;
      exceptions.push(details.exception?.description ?? details.text);
    }
    for (const [command, finish] of pending) {
      if (command !== message.id) continue;
      finish(message.error, message.result);
      break;
    }
  });
  socket.addEventListener("close", () => {
    for (const finish of pending.values()) finish({ message: "CDP connection closed" });
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Could not connect to Chrome CDP")), { once: true });
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const command = ++id;
      const timer = setTimeout(() => finish({ message: "timed out" }), 20_000);
      function finish(error, result) {
        clearTimeout(timer);
        pending.delete(command);
        if (error) reject(new Error(`${method}: ${error.message}`));
        else resolve(result);
      }
      pending.set(command, finish);
      socket.send(JSON.stringify({ id: command, method, params }));
    });
  }
  return { send, close: () => socket.close() };
}

function fakeBluetooth() {
  const state = globalThis.fakeBLE = { packets: [], chooserCalls: 0, reads: 0, notifications: 0 };
  const device = Object.assign(new EventTarget(), { id: "mock-device-1", name: "OpenBlink-Mock" });
  const consoleChar = Object.assign(new EventTarget(), {
    properties: { notify: true },
    async startNotifications() { state.notifications++; return this; },
  });
  state.notify = (message) => {
    consoleChar.value = new DataView(new TextEncoder().encode(message).buffer);
    consoleChar.dispatchEvent(new Event("characteristicvaluechanged"));
  };
  async function write(value) {
    const packet = Array.from(new Uint8Array(value));
    state.packets.push(packet);
    if (state.failReset && packet[1] === 82) throw new DOMException("mock reset failure", "NetworkError");
    if (state.holdTransfer && packet[1] === 68) {
      await new Promise((resolve) => { state.finishWrite = resolve; });
    }
  }
  const characteristics = new Map([
    ["ad9fdd56-1135-4a84-923c-ce5a244385e7", {
      properties: { write: true, writeWithoutResponse: true },
      writeValueWithoutResponse: write,
      writeValueWithResponse: write,
    }],
    ["a015b3de-185a-4252-aa04-7a87d38ce148", consoleChar],
    ["ca141151-3113-448b-b21a-6a6203d253ff", {
      properties: { read: true },
      async readValue() { state.reads++; return new DataView(Uint8Array.of(247, 0).buffer); },
    }],
  ]);
  device.gatt = {
    connected: false,
    async connect() { this.connected = true; return this; },
    disconnect() {
      this.connected = false;
      device.dispatchEvent(new Event("gattserverdisconnected"));
    },
    async getPrimaryService(uuid) {
      if (uuid !== "227da52c-e13a-412b-befb-ba2256bb7fbe") throw new Error("Unexpected service UUID");
      return { async getCharacteristic(id) { return characteristics.get(id); } };
    },
  };
  Object.defineProperty(navigator, "bluetooth", {
    value: Object.assign(new EventTarget(), {
      async getAvailability() { return true; },
      async getDevices() { return [device]; },
      async requestDevice() { state.chooserCalls++; return device; },
    }),
  });
}

async function checkCompileIsolation(evaluate) {
  const results = await evaluate(`(async () => {
    const sources = ["puts 1", "def broken", "puts 3"];
    const concurrent = await Promise.all(sources.map((source) => Compiler.compile(source)));
    const serial = [];
    for (const source of sources) serial.push(await Compiler.compile(source));
    const summarize = ({ success, error, bytecode }) => ({ success, error, bytes: bytecode && Array.from(bytecode) });
    return { concurrent: concurrent.map(summarize), serial: serial.map(summarize) };
  })()`);
  assert.deepEqual(results.concurrent, results.serial);
  const [first, broken, last] = results.concurrent;
  assert.deepEqual(results.concurrent.map(({ success }) => success), [true, false, true]);
  assert.match(broken.error, /temp\.rb:1:.*syntax error/);
  assert.equal(broken.bytes, undefined);
  for (const result of [first, last]) {
    assert.equal(result.error, undefined);
    assert.equal(Buffer.from(result.bytes).subarray(0, 8).toString(), "RITE0400");
  }
  assert.notDeepEqual(first.bytes, last.bytes);
}

async function checkFakeBLE({ evaluate, wait, click }) {
  const connect = "document.querySelector('.known-device-connect')";
  const badge = "document.querySelector('#connectionStatus')";
  const logs = "document.querySelector('#consoleOutput').textContent";
  const history = "JSON.parse(sessionStorage.getItem('openblink_history')).items";
  const enabled = "['run-main','soft-reset','ble-disconnect'].every(id => !document.getElementById(id).disabled)";
  const connectKnown = async () => {
    await wait("known device Connect", `document.querySelector('.known-device-name')?.textContent === 'OpenBlink-Mock' && !${connect}.disabled`);
    await evaluate(`${connect}.click()`);
    await wait("connected BLE controls", `${badge}.classList.contains('connected') && ${enabled}`);
    assert.equal(await evaluate(`${badge}.textContent.trim()`), "接続済み");
  };
  const disconnect = async () => {
    await click("ble-disconnect");
    await wait("disconnected BLE controls", `${badge}.classList.contains('disconnected') && !${connect}.disabled`);
    assert.equal(await evaluate(`${badge}.textContent.trim()`), "未接続");
    assert.ok(await evaluate("['run-main','soft-reset','ble-disconnect'].every(id => document.getElementById(id).disabled)"));
  };

  await connectKnown();
  const deviceLine = "  DEVICE: raw 🌍 <ok>  ";
  await evaluate(`fakeBLE.notify(${JSON.stringify(deviceLine)})`);
  assert.equal(await evaluate("document.querySelector('#consoleOutput').lastElementChild.textContent"), deviceLine);
  await click("run-main");
  await wait("Build & Blink checkpoint", "document.querySelector('.history-item') && !document.getElementById('run-main').disabled");
  const { packets, source, slot, items, log, reads, notifications, chooserCalls } = await evaluate(`({
    ...fakeBLE, source: editorView.state.doc.toString(),
    slot: Number(document.getElementById('slot-selector').value),
    items: ${history}, log: ${logs},
  })`);
  assert.ok(reads >= 1);
  assert.equal(notifications, 1);
  assert.equal(chooserCalls, 0);
  assert.equal(items.length, 1);
  assert.equal(items[0].code, source);
  assert.equal(items[0].metadata.slot, slot);
  assert.ok(packets.length > 3);
  assert.ok(packets.every((packet) => packet[0] === 1));
  const bytes = [];
  for (const chunk of packets.slice(0, -2)) {
    assert.equal(chunk[1], 68);
    assert.ok(chunk.length > 6 && chunk.length <= 244);
    assert.equal(chunk[2] + 256 * chunk[3], bytes.length);
    assert.equal(chunk[4] + 256 * chunk[5], chunk.length - 6);
    bytes.push(...chunk.slice(6));
  }
  assert.equal(Buffer.from(bytes).subarray(0, 8).toString(), "RITE0400");
  const program = packets.at(-2);
  assert.equal(program.length, 8);
  assert.equal(program[1], 80);
  assert.equal(program[2] + 256 * program[3], bytes.length);
  assert.equal(program[6], slot);
  assert.deepEqual(packets.at(-1), [1, 76]);
  for (const line of [
    "接続中...", "デバイスに接続しました：OpenBlink-Mock", "DEVICE: raw 🌍 <ok>",
    "バイトコードの転送を開始します…", `転送の進捗：100%（${bytes.length}/${bytes.length}）`,
    "バイトコードの転送が完了しました！",
  ]) assert.ok(log.includes(line), line);

  await click("soft-reset");
  await wait("successful soft reset", `${logs}.includes('ソフトリセットコマンドを送信しました。') && !document.getElementById('soft-reset').disabled`);
  assert.deepEqual(await evaluate("fakeBLE.packets.at(-1)"), [1, 82]);
  await evaluate("fakeBLE.failReset = true");
  await click("soft-reset");
  await wait("failed soft reset", `${logs}.includes('ソフトリセットに失敗しました：')`);
  await disconnect();
  assert.match(await evaluate(logs), /デバイスとの接続を解除しました。/);

  await connectKnown();
  await click("clear-console");
  await evaluate("fakeBLE.holdTransfer = true");
  await click("run-main");
  await wait("in-flight BLE write", "Boolean(fakeBLE.finishWrite)");
  const before = await evaluate("fakeBLE.packets.length");
  await disconnect();
  await evaluate("fakeBLE.finishWrite()");
  await wait("aborted build result", `${logs}.includes('エラー：')`);
  assert.equal(await evaluate("fakeBLE.packets.length"), before);
  assert.equal(await evaluate(`${history}.length`), 1);
  assert.doesNotMatch(await evaluate(logs), /バイトコードの転送が完了しました|バイトコード送信完了/);
}

async function smoke(send, base, references, exceptions) {
  const evaluate = async (expression) => {
    const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    assert.equal(reply.exceptionDetails, undefined, JSON.stringify(reply.exceptionDetails));
    return reply.result.value;
  };
  const wait = (label, expression) => waitFor(label, () => evaluate(expression));
  const click = (id) => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
  const output = "document.querySelector('#simulator-output')";
  const status = "document.querySelector('#simulator-status-text')?.textContent";
  const reference = "document.querySelector('#reference-content')";
  let navigation = 0;

  async function boot(bluetooth = false) {
    const url = `${base}/?smoke=${++navigation}`;
    const result = await send("Page.navigate", { url });
    assert.equal(result.errorText, undefined);
    await wait("XIAO editor and simulator", `
      location.href === ${JSON.stringify(url)} &&
      document.querySelector('#loading-overlay')?.classList.contains('hidden') &&
      window.editorView?.state.doc.length > 0 &&
      window.BoardManager?.getCurrentBoard()?.name === 'xiao-nrf54l15' &&
      !document.querySelector('#run-simulator').disabled
    `);
    assert.equal(await evaluate("'bluetooth' in navigator"), bluetooth);
  }

  async function run(source) {
    if (await evaluate("document.querySelector('#simulator-panel')?.open")) await click("simulator-close");
    if (await evaluate(`Boolean(${output})`)) await click("simulator-clear");
    await evaluate(`editorView.dispatch({ changes: {
      from: 0, to: editorView.state.doc.length, insert: ${JSON.stringify(source)}
    } })`);
    await click("run-simulator");
  }

  function report(message) {
    assert.deepEqual(exceptions, []);
    console.log(`PASS: ${message}`);
  }

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      for (let object = navigator; object; object = Object.getPrototypeOf(object)) {
        if (Object.hasOwn(object, 'bluetooth')) delete object.bluetooth;
      }
      Object.defineProperty(navigator, 'languages', { value: ['en-US'] });
      Object.defineProperty(navigator, 'language', { value: 'en-US' });
    `,
  });
  await boot();
  await wait("English reference", `${reference}.querySelector('h2')?.textContent.includes('Function Reference')`);
  assert.equal(await evaluate("document.querySelector('#storage-notice').hidden"), true);
  report("XIAO boots without Web Bluetooth");

  await checkCompileIsolation(evaluate);
  report("Concurrent compiler requests preserve bytecode and diagnostics independently");

  await evaluate(`
    sessionStorage.setItem('openblink_history', '{bad json');
    localStorage.setItem('openblink_language', 'not-a-locale');
  `);
  await boot();
  assert.equal(await evaluate("document.documentElement.lang"), "en");
  assert.equal(await evaluate("document.querySelector('.history-empty').textContent.trim()"), "No build history yet");
  report("Corrupt history and invalid locale recover on reload");

  const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      for (const key of ['localStorage', 'sessionStorage']) {
        Object.defineProperty(window, key, { get() { throw new DOMException('blocked', 'SecurityError'); } });
      }
    `,
  });
  await boot();
  assert.match(await evaluate("document.querySelector('#storage-notice').innerText"),
    /Build history will not survive a reload\.\s+Preferences will not survive a reload\.\s+Editing and simulation are still available\./);
  assert.equal(await evaluate("document.querySelector('#compatibility-warning').getClientRects().length"), 0);
  await run('puts "blocked storage OK"');
  await wait("execution with blocked storage", `${output}?.textContent.includes('Execution End (return: 0)')`);
  assert.match(await evaluate(`${output}.textContent`), /blocked storage OK/);
  report("Blocked storage shows an accurate notice and does not prevent execution");
  await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  await boot();

  await run('puts "こんにちは世界 🚀"\r\nputs "CRLF_OK"\r\n');
  await wait("Unicode/CRLF execution", `${output}?.textContent.includes('Execution End (return: 0)')`);
  assert.match(await evaluate(`${output}.textContent`), /こんにちは世界 🚀\s+CRLF_OK/);
  report("Unicode and CRLF source executes correctly");

  await run("550.times { |i| puts i }");
  await wait("burst completion", `${output}?.textContent.includes('Execution End (return: 0)')`);
  assert.equal(await evaluate("document.querySelector('#simulator-truncated').hidden"), false);
  assert.ok(await evaluate(`${output}.childElementCount <= 500`));
  report("550-line burst reports truncation");

  for (let cycle = 1; cycle <= 3; cycle++) {
    await run("loop { 1 + 1 }");
    await wait("infinite loop start", `${status} === 'Running bytecode...'`);
    await click("simulator-stop");
    await wait("infinite loop stop", `${status} === 'Stopped'`);
    await run("loop { 1 + 1 }");
    await wait("second infinite loop start", `${status} === 'Running bytecode...'`);
    await click("simulator-close");
    assert.equal(await evaluate("document.querySelector('#simulator-panel').open"), false);
    await run('puts "RECOVERED"');
    await wait("recovery run", `${output}?.textContent.includes('Execution End (return: 0)')`);
    assert.equal(await evaluate(`${output}.textContent.split('RECOVERED').length - 1`), 1);
  }
  report("Three simulator Stop / restart / Close / reopen cycles recover without duplicate output");

  await evaluate("localStorage.setItem('openblink_language', 'ja')");
  references.mode = "fallback";
  await boot();
  try {
    await waitFor("English fallback request", () => references.requests.includes("reference.md"));
    assert.equal(await evaluate(`${reference}.textContent.trim()`), "リファレンスを読み込み中…");
    assert.deepEqual(references.requests, ["reference.ja.md", "reference.md"]);
  } finally {
    references.release();
  }
  await wait("English fallback", `${reference}.querySelector('[lang=en] h2')?.textContent.includes('Function Reference')`);
  assert.match(await evaluate(`${reference}.textContent`), /英語版のリファレンスを表示しています。/);
  report("Localized 404 is not retried and English fallback does not delay boot");

  references.mode = "missing";
  references.requests.length = 0;
  await boot();
  await wait("unavailable reference", `${reference}.textContent.trim() === 'このボードのリファレンスドキュメントはありません。'`);
  assert.deepEqual(references.requests, ["reference.ja.md", "reference.md"]);
  report("Two 404s render the localized unavailable message");

  references.mode = "";
  await evaluate("sessionStorage.removeItem('openblink_history')");
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(${fakeBluetooth.toString()})();`,
  });
  await boot(true);
  await checkFakeBLE({ evaluate, wait, click });
  report("Fake BLE connects, transfers, saves history, resets, and disconnects with localized logs");
}

const profile = await mkdtemp(join(tmpdir(), "openblink-e2e-"));
const references = { mode: "", requests: [], release: null };
const englishResponse = new Promise((resolve) => { references.release = resolve; });
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, "http://localhost").pathname;
    const match = path.match(/^\/boards\/xiao-nrf54l15\/(reference(?:\.ja)?\.md)$/);
    if (references.mode && match) {
      references.requests.push(match[1]);
      if (references.mode === "missing" || match[1] === "reference.ja.md") {
        res.writeHead(404).end();
        return;
      }
      await englishResponse;
    }
    const file = path === "/" ? "/index.html" : path;
    const content = await readFile(new URL(`.${file}`, root));
    res.writeHead(200, { "Content-Type": types[extname(file)] ?? "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end(content);
  } catch (error) {
    res.writeHead(error.code === "ENOENT" ? 404 : 500).end();
  }
});

let chrome, cdp, chromeExit;
let stderr = "";
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  chrome = await launchChrome(profile);
  chromeExit = once(chrome, "exit");
  chrome.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const [port] = await waitFor("Chrome debugging port", async () => {
    if (chrome.exitCode !== null) throw new Error(`Chrome exited with status ${chrome.exitCode}`);
    try {
      return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split("\n");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  });
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
  const page = pages.find(({ type }) => type === "page");
  assert.ok(page, "Chrome must expose a page target");
  const exceptions = [];
  cdp = await connect(page.webSocketDebuggerUrl, exceptions);
  await smoke(cdp.send, `http://127.0.0.1:${server.address().port}`, references, exceptions);
} catch (error) {
  console.error(error);
  if (!cdp && stderr) console.error(stderr);
  process.exitCode = 1;
} finally {
  references.release();
  cdp?.close();
  server.close();
  server.closeAllConnections();
  if (chrome) {
    chrome.kill();
    if (!await Promise.race([chromeExit.then(() => true), delay(2000, false, { ref: false })])) {
      chrome.kill("SIGKILL");
      await chromeExit;
    }
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
