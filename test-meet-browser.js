// Run with node test-meet-browser.js. Needs Chrome/Chromium and OpenSSL. Use Xvfb for the headed cases.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const extension = fileURLToPath(new URL(".", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "meet-chrome-"));
const profile = join(root, "profile");
const headed = process.env.MEET_HEADED === "1";
const restoreHelper = join(root, "restore-helper");
await mkdir(restoreHelper);
await writeFile(join(restoreHelper, "manifest.json"), JSON.stringify({
  manifest_version: 3, name: "Fixture tab restore", version: "1.0", permissions: ["sessions", "tabs"],
}));
await writeFile(join(restoreHelper, "restore.html"), "<!doctype html><title>Fixture tab restore</title>");
const recorderSource = await readFile(join(extension, "meet-recording.js"), "utf8");
const fixture = await readFile(join(extension, "test-meet-fixture.html"), "utf8");

function installFixture() {
  const sample = document.querySelector('[aria-label="Captions"]');
  const regionClass = sample.className;
  const main = document.querySelector("main");
  let controls;
  let captions;
  let cc;
  let menuShownAt;
  let enabledInMs;
  const el = (tag, aria) => {
    const item = document.createElement(tag);
    if (aria) item.setAttribute("aria-label", aria);
    return item;
  };
  function region() {
    const node = el("div", "Captions");
    node.className = regionClass;
    node.setAttribute("role", "region");
    return node;
  }
  function setCaptions(enabled, retain = false) {
    cc.setAttribute("aria-label", enabled ? "Turn off live captions" : "Turn on live captions");
    if (enabled && !captions?.isConnected) {
      if (menuShownAt !== undefined) enabledInMs = performance.now() - menuShownAt;
      main.append(captions = region());
    }
    if (!enabled && !retain) captions?.remove();
  }
  window.fixture = {
    join() {
      main.replaceChildren(controls = el("div"));
      const leave = el("button", "Leave call");
      leave.textContent = "Leave";
      controls.append(leave);
      leave.addEventListener("click", window.fixture.leave);
    },
    addControls() {
      cc = el("button", "Turn on live captions");
      cc.textContent = "CC";
      controls.append(cc);
      cc.addEventListener("click", () => setCaptions(cc.getAttribute("aria-label").startsWith("Turn on")));
    },
    addCaptionMenu() {
      const menu = el("button", "Captions and translation");
      menu.textContent = "Captions";
      controls.append(menu);
      menu.addEventListener("click", () => {
        menu.setAttribute("aria-expanded", "true");
        menuShownAt = performance.now();
        setTimeout(() => window.fixture.addControls(), 20);
      }, { once: true });
    },
    enabledInMs: () => enabledInMs,
    translation(label) {
      const status = el("button", label);
      status.setAttribute("aria-pressed", "true");
      controls.append(status);
      captions.lang = "es";
    },
    unknown(text) {
      const unsupported = el("article");
      unsupported.textContent = text;
      captions.append(unsupported);
    },
    unreadable() {
      const row = sample.firstElementChild.cloneNode(true);
      row.querySelector(".NWpY1d").textContent = "";
      captions.append(row);
    },
    setCaptions,
    sample() { captions.append(sample.firstElementChild.cloneNode(true)); },
    add(speaker, text, structural = false) {
      const row = sample.firstElementChild.cloneNode(true);
      row.querySelector(".NWpY1d").textContent = speaker;
      row.querySelector(".ygicle").textContent = text;
      if (structural) {
        for (const node of [row, ...row.querySelectorAll("*")]) node.removeAttribute("class");
        const image = el("img");
        image.setAttribute("data-iml", "1");
        row.firstElementChild.prepend(image);
      }
      captions.append(row);
    },
    correct(index, text) { captions.children[index].querySelector(".ygicle").textContent = text; },
    replace() { const clone = captions.cloneNode(true); captions.replaceWith(clone); captions = clone; },
    drop() { captions.firstElementChild.remove(); },
    leave() {
      main.replaceChildren(el("button", "Rejoin"));
      main.firstElementChild.textContent = "Rejoin";
    },
    lobby() {
      main.replaceChildren(el("button", "Join now"));
      main.firstElementChild.textContent = "Join now";
      main.append(sample.cloneNode(true)); // Even a stale caption region cannot prove admission.
    },
    state() {
      return document.querySelector("#anand-meet-recorder")?.shadowRoot?.querySelector(".bar")?.dataset.state || null;
    },
    panel() { return document.querySelector("#anand-meet-recorder")?.shadowRoot?.textContent || ""; },
    toggle() { document.querySelector("#anand-meet-recorder").shadowRoot.querySelector("button").click(); },
  };
  window.fixture.lobby();
}

const server = createServer({
  key: (execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(root, "key"), "-out", join(root, "cert"), "-days", "1", "-subj", "/CN=meet.google.com"], { stdio: "ignore" }), await readFile(join(root, "key"))),
  cert: await readFile(join(root, "cert")),
}, (_req, res) => {
  res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
  res.end(fixture.replace("</body>", `<script>(${installFixture})();</script></body>`));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "https://meet.google.com";
const firstURL = origin + "/abc-defg-hij";
const secondURL = origin + "/qrs-tuvw-xyz";

async function chrome() {
  const process = spawn(globalThis.process.env.CHROME || "google-chrome", [
    ...(headed ? ["--ozone-platform=x11"] : ["--headless=new"]), "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--no-proxy-server", "--ignore-certificate-errors", "--restore-last-session",
    "--enable-unsafe-extension-debugging", "--remote-debugging-pipe", `--user-data-dir=${profile}`,
    `--host-resolver-rules=MAP meet.google.com 127.0.0.1:${server.address().port}`,
  ], {
    env: { ...globalThis.process.env, XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache") },
    stdio: ["ignore", "ignore", globalThis.process.env.MEET_DEBUG ? "inherit" : "ignore", "pipe", "pipe"],
  });
  let next = 0;
  let buffer = "";
  const waiting = new Map();
  const listeners = new Set();
  process.stdio[4].setEncoding("utf8");
  process.stdio[4].on("data", (data) => {
    buffer += data;
    const messages = buffer.split("\0");
    buffer = messages.pop();
    for (const raw of messages) {
      if (!raw) continue;
      const packet = JSON.parse(raw);
      if (!packet.id) {
        for (const listener of listeners) listener(packet);
        continue;
      }
      const promise = waiting.get(packet.id);
      waiting.delete(packet.id);
      if (packet.error) promise.reject(Error(`${promise.method}: ${packet.error.message}`));
      else promise.resolve(packet.result);
    }
  });
  process.stdio[3].on("error", () => {});
  const exited = once(process, "exit");
  exited.then(() => {
    for (const entry of waiting.values()) entry.reject(Error("Chromium exited"));
    waiting.clear();
  });
  function cdp(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++next;
      waiting.set(id, { resolve, reject, method });
      process.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0",
        (error) => { if (error) { waiting.delete(id); reject(error); } });
    });
  }
  await cdp("Browser.getVersion");
  const loaded = (await cdp("Extensions.getExtensions")).extensions.find((item) => item.path === extension.replace(/\/$/, ""));
  const { id } = loaded || await cdp("Extensions.loadUnpacked", { path: extension });
  async function attach(targetId) {
    const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
    const command = (method, params) => cdp(method, params, sessionId);
    return {
      id: targetId, sessionId, command,
      async eval(expression) {
        const value = await command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        if (value.exceptionDetails) throw Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
        return value.result.value;
      },
      close: () => cdp("Target.closeTarget", { targetId }),
    };
  }
  return {
    id, cdp, attach, listeners,
    targets: async () => (await cdp("Target.getTargets")).targetInfos,
    async page(url) { return attach((await cdp("Target.createTarget", { url })).targetId); },
    async stop(crash = true) {
      if (crash) process.kill("SIGKILL");
      else await cdp("Browser.close").catch(() => {});
      await exited;
    },
  };
}

async function until(read, accept = Boolean, label = "condition", ms = 10_000) {
  const deadline = Date.now() + ms;
  let value;
  while (Date.now() < deadline) {
    try {
      value = await read();
      if (accept(value)) return value;
    } catch (error) {
      if (!/Inspected target navigated|Cannot find context with specified id|Cannot find default execution context|NotReadableError/.test(error.message)) throw error;
    }
    await sleep(80);
  }
  throw Error(`Timed out waiting for ${label}. Last value: ${JSON.stringify(value)}`);
}

const files = (page) => page.eval(`(async () => {
  const storage = await navigator.storage.getDirectory();
  const root = await storage.getDirectoryHandle("anand-chrome-tools", { create: true });
  const entries = [];
  try {
    const folder = await root.getDirectoryHandle("meetcaptions");
    for await (const [name, handle] of folder.entries()) {
      if (handle.kind === "file") entries.push({ name, text: await (await handle.getFile()).text() });
    }
  } catch (error) { if (error.name !== "NotFoundError") throw error; }
  return entries;
})()`);
const diagnosticFiles = (page) => until(() => page.eval(String.raw`(async () => {
  const storage = await navigator.storage.getDirectory();
  const root = await storage.getDirectoryHandle("anand-chrome-tools", { create: true });
  const entries = [];
  try {
    const captions = await root.getDirectoryHandle("meetcaptions");
    const logs = await captions.getDirectoryHandle("logs");
    for await (const [month, folder] of logs.entries()) {
      for await (const [name, handle] of folder.entries()) {
        const text = await (await handle.getFile()).text();
        entries.push({ month, name, events: text.trim().split("\n").map(JSON.parse) });
      }
    }
  } catch (error) { if (error.name !== "NotFoundError") throw error; }
  return entries;
})()`), Array.isArray, "read diagnostic file snapshot");
const db = (page) => page.eval(`(async () => {
  const database = await new Promise((resolve, reject) => {
    const req = indexedDB.open("anand-meet-captions");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = database.transaction(["sessions", "turns", "diagnostics"]);
  const all = (name) => new Promise((resolve, reject) => {
    const req = tx.objectStore(name).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const [sessions, turns, diagnostics] = await Promise.all([all("sessions"), all("turns"), all("diagnostics")]);
  database.close();
  return { sessions, turns, diagnostics };
})()`);
const waitPanel = (page, pattern) => until(() => page.eval("fixture.panel()"), (text) => pattern.test(text), String(pattern));
const waitFile = (settings, pattern) => until(() => files(settings), (entries) => entries.some(({ text }) => pattern.test(text)), String(pattern));
const waitTurn = (settings, text) => until(() => db(settings), (data) => data.turns.some((turn) => turn.text === text), text);
const settingsURL = (browser) => `chrome-extension://${browser.id}/settings.html`;
const settingsReady = (settings) => until(() => settings.eval("Boolean(document.querySelector('#meet-enable') && !document.querySelector('#meet-enable').disabled)"));
async function reconnect(settings) {
  await settings.eval(`(async () => {
    const fs = await import("./filesystem.js");
    const storage = await navigator.storage.getDirectory();
    await fs.setDataDirectory(await storage.getDirectoryHandle("anand-chrome-tools", { create: true }));
    return chrome.runtime.sendMessage({ type: "retry-meet-captions" });
  })()`);
}
async function fixturePage(browser, url) {
  const page = await browser.page(url);
  await until(() => page.eval("Boolean(window.fixture)"));
  return page;
}

async function breakWorker(browser, sourceLine) {
  const target = await until(async () => (await browser.targets()).find((item) =>
    item.type === "service_worker" && item.url === `chrome-extension://${browser.id}/service-worker.js`), Boolean, "extension worker");
  const worker = await browser.attach(target.targetId);
  await worker.command("Debugger.enable");
  const lineNumber = recorderSource.split("\n").findIndex((line) => line === sourceLine);
  assert.ok(lineNumber > 0, sourceLine);
  await worker.command("Debugger.setBreakpointByUrl", {
    url: `chrome-extension://${browser.id}/meet-recording.js`, lineNumber,
  });
  let paused = false;
  const listener = (packet) => {
    if (packet.sessionId === worker.sessionId && packet.method === "Debugger.paused") {
      paused = true;
      browser.listeners.delete(listener);
    }
  };
  browser.listeners.add(listener);
  return () => until(() => paused, Boolean, `worker paused before "${sourceLine.trim()}"`);
}

async function joinCall(page) {
  await page.eval("fixture.join()");
  await waitPanel(page, /Captions unavailable/);
  await page.eval("fixture.addControls()");
  await waitPanel(page, /Recording captions|Recording · file unavailable/);
}

async function checkPopup(browser, settings) {
  const { targetInfos } = await browser.cdp("Target.getTargets", { filter: [{ type: "tab" }] });
  const tab = targetInfos.find((target) => target.url === firstURL);
  assert.ok(tab, JSON.stringify(targetInfos));
  await browser.cdp("Extensions.triggerAction", { id: browser.id, targetId: tab.targetId });
  const popupInfo = await until(async () => (await browser.targets()).find((target) =>
    target.targetId !== settings.id && target.url === settingsURL(browser)), Boolean, "toolbar popup");
  const popup = await browser.attach(popupInfo.targetId);
  const geometry = await until(() => popup.eval(`(() => {
    const root = document.documentElement;
    if (!root.classList.contains("popup")) return null;
    const visible = [...document.querySelectorAll('.switch input, #open-settings')].every((e) => e.getClientRects().length);
    return [root.clientWidth, root.scrollWidth, root.scrollHeight, visible];
  })()`));
  assert.equal(geometry[0], geometry[1], "popup must not overflow horizontally");
  assert.ok(geometry[0] <= 380 && geometry[2] <= 420 && geometry[3], JSON.stringify(geometry));
  const axe = process.env.MEET_TEST_AXE;
  if (axe) await popup.eval(await readFile(axe, "utf8") + "\nvoid 0");
  for (const theme of ["light", "dark"]) {
    await popup.command("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    if (axe) {
      const violations = await popup.eval("axe.run().then(({ violations }) => violations.map(({ id, nodes }) => ({ id, selectors: nodes.map(({ target }) => target) })))");
      assert.deepEqual(violations, [], `${theme} toolbar popup accessibility`);
    }
    if (process.env.MEET_TEST_EXPORT) {
      const shot = await popup.command("Page.captureScreenshot", { format: "png" });
      await writeFile(join(process.env.MEET_TEST_EXPORT, `popup-${theme}.png`), Buffer.from(shot.data, "base64"));
    }
  }
  await popup.eval('document.querySelector("#open-settings").click()').catch(() => {});
  await until(() => settings.eval('document.visibilityState'), (state) => state === "visible", "Settings opened from toolbar popup");
  console.log(`Toolbar popup measured ${geometry[0]} by ${geometry[2]} CSS pixels.`);
}

let browser;
try {
  browser = await chrome();
  let settings = await browser.page(settingsURL(browser));
  await settingsReady(settings);
  await reconnect(settings);
  let meeting = await fixturePage(browser, firstURL);
  if (headed) await checkPopup(browser, settings);
  await meeting.eval("fixture.join(); fixture.addControls(); fixture.setCaptions(true); fixture.sample()");
  assert.equal(await meeting.eval("fixture.state()"), null, "opt-out starts no recorder");
  await meeting.eval("fixture.lobby()");
  await settings.eval('document.querySelector("#meet-enable").click()');
  await until(() => settings.eval('chrome.scripting.getRegisteredContentScripts()'), (scripts) => scripts.some((item) => item.id === "meet-caption-recorder" && item.runAt === "document_start"));
  assert.equal(await meeting.eval("fixture.state()"), null, "lobby starts no recorder");
  assert.equal((await db(settings)).sessions.length, 0);

  await meeting.eval("fixture.join(); fixture.addCaptionMenu()");
  await waitPanel(meeting, /Recording captions/);
  const activationMs = await meeting.eval("fixture.enabledInMs()");
  assert.ok(activationMs > 0 && activationMs < 750, `Menu to captions took ${activationMs} ms`);
  console.log(`Enabled captions ${Math.round(activationMs)} ms after opening Meet's menu.`);
  await meeting.eval('fixture.translation("Translating to Spanish")');
  const sampledAt = Date.now();
  await meeting.eval(`fixture.sample(); fixture.add("Avery Chen", "Review the dra"); fixture.add("Riley", "Identical"); fixture.add("Riley", "Identical")`);
  await waitTurn(settings, "Review the dra");
  const commitMs = Date.now() - sampledAt;
  assert.ok(commitMs <= 1200, `ordinary caption commit took ${commitMs} ms`);
  await meeting.eval(`fixture.correct(1, "Review the draft."); fixture.correct(0, "Kickoff is at 11 AM."); fixture.replace(); fixture.drop(); fixture.add("Riley", "Structural fallback", true)`);
  await waitFile(settings, /Review the draft\./);
  await waitTurn(settings, "Structural fallback");
  await meeting.eval('fixture.unknown("Unsupported fixture row text"); fixture.unreadable(); fixture.correct(0, "the draft.")');
  let stored = (await db(settings)).turns;
  assert.ok(stored.some((row) => row.text === "Structural fallback"));
  assert.equal(stored.filter((row) => row.text === "Identical").length, 2);
  assert.equal(stored.filter((row) => row.text === "Kickoff is at 11 AM.").length, 1);
  assert.ok(!stored.some((row) => row.text.includes("10 AM")));
  let rows = await files(settings);
  const filename = rows[0].name;
  const checkpointMs = Date.now() - sampledAt;
  assert.ok(checkpointMs <= 6500, `ordinary file checkpoint took ${checkpointMs} ms`);
  console.log(`Fixture sampled ${commitMs} ms to observe the browser commit and ${checkpointMs} ms to check the Markdown checkpoint.`);
  const started = rows[0].text.match(/\*\*Started\*\*: (.+)/)[1];
  const logs = await until(() => diagnosticFiles(settings), (entries) => entries.some(({ events }) =>
    events.some((event) => event.kind === "layout" && event.unknown > 0 && event.unreadable > 0)), "unsupported caption markup logged");
  assert.equal(logs.length, 1);
  const [{ month, events: firstEvents }] = logs;
  assert.equal(month, started.slice(0, 7));
  assert.deepEqual(firstEvents.filter((event) => event.kind === "activation").map(({ action }) => action), ["menu", "enable"]);
  assert.ok(firstEvents.some((event) => event.kind === "row" && event.change === "growth"));
  assert.ok(firstEvents.some((event) => event.kind === "row" && event.change === "edit"));
  assert.ok(firstEvents.some((event) => event.kind === "row" && event.change === "trim"));
  assert.ok(firstEvents.some((event) => event.kind === "region" && event.action === "replaced"));
  assert.ok(firstEvents.some((event) => event.kind === "state" && event.language === "es" &&
    event.controls.some(({ label, pressed }) => label === "Translating to Spanish" && pressed === "true")));
  assert.doesNotMatch(JSON.stringify(firstEvents), /Unsupported fixture row text|Review the draft|Avery Chen|Structural fallback/);

  await meeting.eval("fixture.toggle()");
  await waitPanel(meeting, /off the record/);
  await meeting.eval(`fixture.correct(0, "PRIVATE-IN-EXISTING-ROW"); fixture.add("Riley", "PRIVATE-OFF-RECORD"); fixture.translation("Translating to PRIVATE-LANGUAGE"); fixture.replace()`);
  await meeting.command("Page.reload");
  await until(() => meeting.eval("Boolean(window.fixture)"));
  await meeting.eval("fixture.join(); fixture.addControls(); fixture.setCaptions(true); fixture.add('Riley', 'the record with corrected PRIVATE-RELOAD')");
  await waitPanel(meeting, /off the record/);
  await meeting.eval("fixture.toggle()");
  await waitPanel(meeting, /Recording captions/);
  // Meet can keep the same live row for the rest of a call, including across Resume.
  await meeting.eval(`fixture.correct(0, "the record with corrected PRIVATE-RELOAD, Back on the record with provisional words")`);
  await waitTurn(settings, "Back on the record with provisional words");
  await meeting.eval(`fixture.correct(0, "the record with corrected private-reload. Back on the record with corrected words")`);
  await waitTurn(settings, "Back on the record with corrected words");
  await meeting.eval(`fixture.correct(0, "the record with corrected words and then more speech")`);
  await waitTurn(settings, "Back on the record with corrected words and then more speech");

  // An old window can reappear after a redraw. Do not interpret it as a new utterance.
  await meeting.eval(`fixture.correct(0, "the record with corrected PRIVATE-RELOAD extra private words replayed")`);
  await until(() => db(settings), ({ diagnostics }) => diagnostics.some(({ kind, reason, changed }) =>
    kind === "boundary" && reason === "matches-private-history" && changed), "changed caption withheld at private boundary");
  await meeting.eval("fixture.replace()");
  await sleep(250);
  await meeting.eval(`fixture.add("Avery", "Back on the record")`);
  await waitTurn(settings, "Back on the record");
  await waitFile(settings, /Back on the record/);
  assert.doesNotMatch(JSON.stringify(await db(settings)), /PRIVATE-RELOAD|PRIVATE-IN-EXISTING-ROW|PRIVATE-LANGUAGE|extra private words/i);
  assert.doesNotMatch(JSON.stringify(await files(settings)), /PRIVATE/i);
  assert.ok((await files(settings))[0].text.includes("Back on the record with corrected words and then more speech"));
  const [{ events: pauseLog }] = await until(() => diagnosticFiles(settings), (logs) =>
    logs.some(({ events }) => events.some(({ kind, reason }) => kind === "boundary" && reason === "matches-private-history")),
    "boundary diagnostics exported");
  const boundaries = pauseLog.filter(({ kind }) => kind === "boundary");
  const resumeBoundary = boundaries.find(({ source, reason }) => source === "resume" && reason === "baseline");
  assert.ok(resumeBoundary);
  const resumed = boundaries.filter(({ boundary }) => boundary === resumeBoundary.boundary);
  assert.ok(resumed.some(({ reason, method, capturedChars }) => reason === "continued" && method === "prefix" && capturedChars > 0));
  assert.ok(resumed.some(({ reason, method }) => reason === "continued" && method === "rolling"));
  assert.ok(resumed.some(({ reason, changed, capturedChars }) => reason === "matches-private-history" && changed && capturedChars === 0));
  assert.doesNotMatch(JSON.stringify(pauseLog), /PRIVATE-RELOAD|PRIVATE-IN-EXISTING-ROW|PRIVATE-LANGUAGE|extra private words/i);
  const duringPause = pauseLog.slice(pauseLog.findIndex(({ kind }) => kind === "pause") + 1, pauseLog.findIndex(({ kind }) => kind === "resume"));
  assert.deepEqual(duringPause.map(({ kind }) => kind), ["document"]);
  rows = await files(settings);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, filename);
  assert.match(rows[0].text, /Paused[\s\S]*Resumed/);
  assert.ok(rows[0].text.includes(started));

  // Manual Meet CC disablement must not be overridden.
  await meeting.eval("fixture.setCaptions(false, true)");
  await waitPanel(meeting, /Captions unavailable/);
  await sleep(3200);
  assert.equal(await meeting.eval("fixture.state()"), "waiting");
  await meeting.eval("fixture.setCaptions(true)");
  await waitPanel(meeting, /Recording captions/);
  await meeting.eval(`fixture.add("Riley", "After manual captions re-enable")`);
  await waitTurn(settings, "After manual captions re-enable");
  await meeting.command("Page.reload");
  await until(() => meeting.eval("Boolean(window.fixture)"));
  await joinCall(meeting);
  await meeting.eval(`fixture.add("Riley", "After recording reload")`);
  await waitTurn(settings, "After recording reload");
  assert.equal((await db(settings)).sessions.length, 1);

  let second = await fixturePage(browser, secondURL);
  await joinCall(second);
  await second.eval(`fixture.add("Avery", "Second meeting only")`);
  await waitTurn(settings, "Second meeting only");
  const duplicate = await fixturePage(browser, firstURL);
  const hint = await meeting.eval('sessionStorage.getItem("anand-meet-caption-session")');
  await duplicate.eval(`sessionStorage.setItem("anand-meet-caption-session", ${JSON.stringify(hint)})`);
  await joinCall(duplicate);
  await duplicate.eval(`fixture.add("Avery", "Concurrent same code only")`);
  await waitTurn(settings, "Concurrent same code only");
  await duplicate.close();
  await waitFile(settings, /Concurrent same code only/);
  assert.equal((await db(settings)).sessions.length, 3);

  // Stop the worker independently from tabs. Data already ACKed must survive.
  const versionReady = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { browser.listeners.delete(listener); reject(Error("Worker version unavailable")); }, 7000);
    const listener = (event) => {
      if (event.method !== "ServiceWorker.workerVersionUpdated") return;
      const worker = event.params.versions.find((version) => version.scriptURL === `chrome-extension://${browser.id}/service-worker.js` && version.runningStatus === "running");
      if (worker) { clearTimeout(timeout); browser.listeners.delete(listener); resolve(worker.versionId); }
    };
    browser.listeners.add(listener);
  });
  await settings.command("ServiceWorker.enable");
  await settings.command("ServiceWorker.stopWorker", { versionId: await versionReady });
  await meeting.eval(`fixture.add("Riley", "After worker was stopped")`);
  await waitTurn(settings, "After worker was stopped");

  // Keep the data directory deliberately disconnected across an abrupt restart.
  await settings.eval('(async () => (await import("./filesystem.js")).clearDataDirectory())()');
  await meeting.eval(`fixture.add("Riley", "Committed provisional before crash")`);
  await waitTurn(settings, "Committed provisional before crash");
  await waitPanel(meeting, /file unavailable/);
  await meeting.eval("fixture.toggle()");
  await waitPanel(meeting, /off the record/);
  await meeting.eval(`fixture.correct(document.querySelector('[aria-label="Captions"]').children.length - 1, "PRIVATE-CRASH");`);
  const afterCommit = await breakWorker(browser, '  if (message.kind === "observe") scheduleCheckpoint();');
  await second.eval(`fixture.add("Avery", "Committed right before process termination")`);
  await afterCommit();
  await waitTurn(settings, "Committed right before process termination");
  assert.ok(!JSON.stringify(await files(settings)).includes("Committed right before process termination"));
  const killedAt = Date.now();
  await browser.stop();
  browser = await chrome();
  settings = await browser.page(settingsURL(browser));
  await settingsReady(settings);
  stored = (await db(settings)).turns;
  assert.ok(stored.some(({ text }) => text === "Committed right before process termination"));
  assert.ok(stored.some(({ text }) => text === "Committed provisional before crash"));
  assert.ok(!JSON.stringify(stored).includes("PRIVATE"));
  assert.ok(!(await settings.eval('(async () => (await import("./filesystem.js")).getDataDirectory())()')));
  const restoredPage = async () => (await browser.targets()).find((target) => target.type === "page" && target.url === firstURL);
  let restored = await restoredPage();
  if (!restored) {
    // Chrome normally waits for the user to restore after a crash. This separate
    // test-only extension asks Chrome to reopen its persisted session.
    const helper = await browser.cdp("Extensions.loadUnpacked", { path: restoreHelper });
    const restore = await browser.page(`chrome-extension://${helper.id}/restore.html`);
    await until(() => restore.eval("typeof chrome?.sessions?.restore === 'function'"));
    const previous = await until(async () => (await restore.eval("chrome.sessions.getRecentlyClosed()")).find(({ window }) =>
      window?.tabs?.some((tab) => tab.url === firstURL) && window.tabs.some((tab) => tab.url === secondURL)),
    Boolean, "crashed window with both meeting tabs");
    await restore.eval(`chrome.sessions.restore(${JSON.stringify(previous.window.sessionId)})`);
    restored = await until(restoredPage, Boolean, "restored Meet tab");
    await restore.close();
  }
  meeting = await browser.attach(restored.targetId);
  await until(() => meeting.eval("Boolean(window.fixture)"));
  const restoredHint = await meeting.eval('JSON.parse(sessionStorage.getItem("anand-meet-caption-session")) || history.state?.["anand-meet-caption-session"]');
  assert.equal(restoredHint?.id, JSON.parse(hint).id, "restored tab retains its opaque recording identity");
  await meeting.eval("fixture.join(); fixture.addControls(); fixture.setCaptions(true); fixture.add('Riley', 'PRIVATE-RESTART')");
  await waitPanel(meeting, /off the record/);
  assert.equal((await db(settings)).sessions.length, 3);
  console.log("Browser restored the same paused recording after SIGKILL.");
  await reconnect(settings);
  rows = await waitFile(settings, /Committed right before process termination/);
  const original = rows.find((row) => row.name === filename);
  assert.ok(original.text.includes("Committed provisional before crash"));
  assert.ok(!original.text.includes("PRIVATE"));
  assert.ok(!original.text.includes("**Ended**"));
  assert.ok(Date.parse(original.text.match(/\*\*Last observed\*\*: (.+)/)[1]) <= killedAt);
  assert.equal(rows.length, 3);

  await meeting.eval("fixture.leave()");
  await until(() => meeting.eval("fixture.state()"), (state) => state === null);
  await waitFile(settings, /\*\*Ended\*\*/);
  await joinCall(meeting);
  await meeting.eval(`fixture.add("Avery", "Repeat call, separate transcript")`);
  rows = await waitFile(settings, /Repeat call, separate transcript/);
  assert.equal(rows.length, 4);
  for (const { text } of rows) assert.ok(!text.includes("PRIVATE"));

  const afterFile = await breakWorker(browser, "  await patchSession(current.id, async (saved, sessions, _turns, diagnosticStore) => {");
  await meeting.eval(`fixture.add("Avery", "File closed before checkpoint acknowledgement")`);
  await afterFile();
  await waitFile(settings, /File closed before checkpoint acknowledgement/);
  const unacknowledged = (await db(settings)).sessions.find(({ revision, exported, code, closedAt }) =>
    code === "abc-defg-hij" && !closedAt && revision > exported);
  assert.ok(unacknowledged, "file is present before the worker acknowledges the export revision");
  const logBeforeCrash = (await diagnosticFiles(settings)).find(({ events }) => events[0].recording === unacknowledged.id);
  assert.ok(logBeforeCrash.events.some((event) => event.kind === "row" && event.chars === "File closed before checkpoint acknowledgement".length));
  await meeting.eval(`fixture.add("Avery", "Waiting for the blocked worker")`);
  await browser.stop();
  browser = await chrome();
  settings = await browser.page(settingsURL(browser));
  await settingsReady(settings);
  const afterRestart = await until(() => db(settings), ({ sessions }) =>
    sessions.some((session) => session.id === unacknowledged.id && session.revision === session.exported),
    "checkpoint acknowledgement replay");
  assert.ok(!afterRestart.turns.some((turn) => turn.text === "Waiting for the blocked worker"));
  rows = await waitFile(settings, /File closed before checkpoint acknowledgement/);
  assert.equal(rows.length, 4, "replaying a committed replacement is idempotent");
  const logAfterCrash = (await diagnosticFiles(settings)).find(({ name }) => name === logBeforeCrash.name);
  assert.deepEqual(logAfterCrash.events, logBeforeCrash.events, "replaying diagnostic writes is idempotent");
  const spa = await fixturePage(browser, secondURL);
  await joinCall(spa);
  const activeCount = (await db(settings)).sessions.length;
  const spaCode = "stu-vwxy-zzz";
  await spa.eval(`history.pushState(null, "", "/${spaCode}"); fixture.add("Avery", "Stale previous-call caption")`);
  await until(() => spa.eval("fixture.state()"), (state) => state === null, "recorder stopped on SPA navigation");
  assert.equal((await db(settings)).sessions.length, activeCount, "stale call controls do not start a new transcript");
  await joinCall(spa);
  const newSession = (await db(settings)).sessions.find(({ code }) => code === spaCode);
  const stamp = new Date(newSession.startedAt).toISOString().slice(0, 19).replace(/[T:]/g, "-");
  const colliding = `gmeet-${spaCode}-${stamp}.md`;
  await settings.eval(`(async () => {
    const fs = await import("./filesystem.js");
    const directory = await fs.getDataDirectory();
    const folder = await directory.getDirectoryHandle("meetcaptions");
    await fs.writeText(folder, ${JSON.stringify(colliding)}, "Existing legacy transcript");
  })()`);
  await spa.eval(`fixture.add("Avery", "New call after SPA navigation")`);
  const collision = await waitFile(settings, /New call after SPA navigation/);
  assert.equal(collision.find(({ name }) => name === colliding).text, "Existing legacy transcript");
  assert.ok(collision.some(({ name, text }) => name !== colliding && text.includes("New call after SPA navigation")));
  assert.ok(!(await db(settings)).turns.some((turn) => turn.text === "Stale previous-call caption"));
  // Also resume in the same document, with an existing saved turn on the same DOM node.
  await spa.eval("fixture.toggle()");
  await waitPanel(spa, /off the record/);
  await spa.eval(`fixture.correct(0, "New call after SPA navigation PRIVATE-DIRECT not for the transcript")`);
  await spa.eval("fixture.toggle()");
  await waitPanel(spa, /Recording captions/);
  await spa.eval(`fixture.correct(0, "New call after SPA navigation PRIVATE-DIRECT not for")`);
  await until(() => db(settings), ({ diagnostics }) => diagnostics.some(({ kind, reason, changed }) =>
    kind === "boundary" && reason === "no-stable-anchor" && changed), "ambiguous caption edit logged");
  await spa.eval(`fixture.correct(0, "New call after SPA navigation PRIVATE-DIRECT not for the transcript Resumed within the same row")`);
  await waitTurn(settings, "Resumed within the same row");
  await spa.eval(`fixture.correct(0, "Updated call after SPA navigation PRIVATE-DIRECT not for the transcript Resumed within the same row after correction")`);
  await waitTurn(settings, "Resumed within the same row after correction");
  const direct = (await waitFile(settings, /Resumed within the same row after correction/)).find(({ text }) => text.includes("Resumed within the same row after correction"));
  assert.match(direct.text, /New call after SPA navigation[\s\S]*Paused[\s\S]*Resumed[\s\S]*Resumed within the same row/);
  assert.doesNotMatch(direct.text, /PRIVATE-DIRECT|not for the transcript/i);
  assert.doesNotMatch(JSON.stringify(await db(settings)), /PRIVATE-DIRECT|not for the transcript/i);
  await settings.eval(`(async () => {
    const { getDataDirectory } = await import("./filesystem.js");
    const { appendMeetDiagnostics } = await import("./meet-diagnostics.js");
    const folder = await (await getDataDirectory()).getDirectoryHandle("meetcaptions");
    const id = "12345678-1234-1234-1234-123456789abc";
    const profile = { id, filename: "gmeet-month-boundary-fixture.md" };
    const entries = ["2025-12-31T23:59:59Z", "2026-01-01T00:00:00Z"].map((stamp, index) => ({
      recording: id, index: index + 1, kind: "document", at: Date.parse(stamp), committedAt: Date.parse(stamp),
    }));
    await appendMeetDiagnostics(folder, profile, entries);
    await appendMeetDiagnostics(folder, profile, entries);
  })()`);
  const rollover = (await diagnosticFiles(settings)).filter(({ name }) => name.startsWith("gmeet-month-boundary-fixture"));
  assert.deepEqual(rollover.map(({ month, events }) => [month, events.map(({ index }) => index)]).sort(), [
    ["2025-12", [1]], ["2026-01", [2]],
  ]);
  assert.equal((await readdir(profile)).includes("Default"), true);
  if (process.env.MEET_TEST_EXPORT) {
    for (const row of rows) await writeFile(join(process.env.MEET_TEST_EXPORT, row.name), row.text);
    for (const { month, name, events } of await diagnosticFiles(settings)) {
      if (name.startsWith("gmeet-month-boundary-fixture")) continue;
      const folder = join(process.env.MEET_TEST_EXPORT, month);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, name), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    }
  }
  console.log("Chromium lifecycle, pause privacy, recovery and Markdown checks passed.");
} finally {
  if (browser) await browser.stop();
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
}
