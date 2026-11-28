// @ts-check

import { getDataDirectory, getDirectoryPermission, readText, writeText } from "./filesystem.js";
import { appendMeetDiagnostics, captionDiagnostic } from "./meet-diagnostics.js";

const MATCH = "https://meet.google.com/*";
const SCRIPTS = ["meet-provider.js", "meet-content.js"];
const SCRIPT_ID = "meet-caption-recorder";
export const MEET_ALARM = "checkpoint-meet-captions";
const CHECKPOINT_MS = 5000;
const DAY = 86_400_000;
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const STORES = ["sessions", "turns", "diagnostics"];

const clean = (value, max) => typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
const iso = (time) => new Date(time).toISOString();
const escape = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\\`*_\[\]]/g, "\\$&");
const duration = (ms) => {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

export function captionName({ code, startedAt }, suffix = "") {
  const safe = code.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "captions";
  const stamp = iso(startedAt).slice(0, 19).replace(/[T:]/g, "-");
  return `gmeet-${safe}-${stamp}${suffix}.md`;
}

export function renderCaptionMarkdown(session, turns) {
  const { id, revision, code, title, participants, startedAt, lastObservedAt, endedAt, markers } = session;
  const header = [
    `# ${escape(title || "Google Meet Captions")}`, "",
    `- **Meeting code**: ${escape(code)}`,
    `- **Started**: ${iso(startedAt)}`,
    ...(participants.length ? [`- **Participants**: ${participants.map(escape).join(", ")}`] : []),
    ...(lastObservedAt ? [`- **Last observed**: ${iso(lastObservedAt)}`] : []),
    ...(endedAt ? [`- **Ended**: ${iso(endedAt)}`] : []),
    `<!-- meet-recording: ${id} revision ${revision} -->`, "", "---",
  ];
  const body = [...turns, ...markers].sort((a, b) => (a.order ?? a.at) - (b.order ?? b.at)).map((entry) => {
    const elapsed = duration(entry.at - startedAt);
    if (entry.kind) {
      const action = entry.kind === "pause" ? "Paused" : "Resumed";
      return `*${action} [${elapsed}] · ${iso(entry.at)}*`;
    }
    return `## ${escape(entry.speaker)} [${elapsed}]\n\n${escape(entry.text)}`;
  });
  return `${[header.join("\n"), ...body].join("\n\n")}\n`;
}

const request = (operation) => new Promise((resolve, reject) => {
  operation.onsuccess = () => resolve(operation.result);
  operation.onerror = () => reject(operation.error);
});

let dbPromise;
function database() {
  if (!dbPromise) {
    const open = indexedDB.open("anand-meet-captions", 2);
    open.onupgradeneeded = ({ oldVersion }) => {
      if (!oldVersion) {
        open.result.createObjectStore("sessions", { keyPath: "id" });
        open.result.createObjectStore("turns", { keyPath: ["sessionId", "generation", "row"] });
      }
      open.result.createObjectStore("diagnostics", { keyPath: ["recording", "index"] });
    };
    dbPromise = request(open).catch((error) => { dbPromise = null; throw error; });
  }
  return dbPromise;
}

async function transact(mode, operation) {
  const db = await database();
  const tx = db.transaction(STORES, mode, { durability: mode === "readwrite" ? "strict" : "default" });
  const complete = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("Caption transaction aborted."));
  });
  // Observe the transaction rejection immediately, including when a request rejects first.
  void complete.catch(() => {});
  try {
    const result = await operation(tx.objectStore("sessions"), tx.objectStore("turns"), tx.objectStore("diagnostics"));
    await complete;
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* The failed request may already have aborted it. */ }
    throw error;
  }
}

const turnRange = (id) => IDBKeyRange.bound([id], [id, []], false, true);
const diagnosticRange = (id, through = Number.MAX_SAFE_INTEGER) => IDBKeyRange.bound([id, 1], [id, through]);

async function persistDiagnostic(store, session, event, at, committedAt) {
  session.diagnosticIndex = (session.diagnosticIndex ?? 0) + 1;
  await request(store.put({ ...event, recording: session.id, index: session.diagnosticIndex,
    generation: session.generation, sequence: session.sequence, at, committedAt }));
}
const getSessions = () => transact("readonly", (sessions) => request(sessions.getAll()));

let boot;
function browserBoot() {
  boot ??= (async () => {
    const { meetBoot } = await chrome.storage.session.get("meetBoot");
    if (meetBoot) return meetBoot;
    const id = crypto.randomUUID();
    await chrome.storage.session.set({ meetBoot: id });
    return id;
  })();
  return boot;
}

export async function configureMeetCapture({ enabled, inject = false } = {}) {
  if (enabled !== undefined) await chrome.storage.local.set({ meetCaptionsEnabled: enabled });
  else ({ meetCaptionsEnabled: enabled = false } = await chrome.storage.local.get("meetCaptionsEnabled"));
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
  if (enabled && !registered.length) {
    await chrome.scripting.registerContentScripts([{
      id: SCRIPT_ID, js: SCRIPTS, matches: [MATCH], world: "ISOLATED", runAt: "document_start",
      persistAcrossSessions: true,
    }]);
  } else if (enabled && registered[0]?.runAt !== "document_start") {
    await chrome.scripting.updateContentScripts([{ id: SCRIPT_ID, runAt: "document_start" }]);
  } else if (!enabled && registered.length) {
    await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
  }
  if (enabled && inject) {
    const tabs = await chrome.tabs.query({ url: MATCH });
    await Promise.allSettled(tabs.filter((tab) => !tab.discarded).map(
      (tab) => chrome.scripting.executeScript({ target: { tabId: tab.id }, files: SCRIPTS, world: "ISOLATED" }),
    ));
  }
  if (enabled || (await getSessions()).length) {
    if (!await chrome.alarms.get(MEET_ALARM)) await chrome.alarms.create(MEET_ALARM, { periodInMinutes: 0.5 });
  } else await chrome.alarms.clear(MEET_ALARM);
  return { enabled };
}

function publicState(session, extra = {}) {
  return {
    id: session.id, startedAt: session.startedAt, paused: session.paused, muted: session.muted, needsResume: Boolean(session.needsResume),
    savedAt: session.savedAt || null, dirty: session.revision > session.exported,
    fileError: session.fileError || "", ...extra,
  };
}

async function openSession(message, sender) {
  // The MessageSender URL can still describe the original document after a SPA navigation.
  const location = new URL((await chrome.tabs.get(sender.tab.id)).url || sender.url);
  const code = location.pathname.match(/^\/([a-z0-9][a-z0-9-]{0,79})\/?$/i)?.[1].toLowerCase();
  if (location.origin !== "https://meet.google.com" || !code || code !== message.code) throw new Error("Meeting changed.");
  if (!ID.test(message.id) || !ID.test(message.fresh) || !ID.test(message.lease)) throw new Error("Invalid recording identifier.");
  const epoch = await browserBoot();
  return transact("readwrite", async (sessions, _turns, diagnostics) => {
    let session;
    for (const id of new Set([message.id, message.fresh])) {
      const existing = await request(sessions.get(id));
      // SessionStorage provides a continuity hint. In this browser run a duplicated tab
      // cannot claim another tab's recording, even if it inherited the same hint.
      if (existing && existing.code === code && !existing.closedAt && !existing.tabClosedAt &&
          (existing.epoch !== epoch || existing.tabId === sender.tab.id)) {
        session = existing;
        break;
      }
    }
    const resumed = Boolean(session);
    const now = Date.now();
    if (!session) {
      const id = await request(sessions.get(message.id)) ? message.fresh : message.id;
      if (await request(sessions.get(id))) throw new Error("Recording identity conflict.");
      const uncertainPause = (await request(sessions.getAll())).some((other) => other.epoch !== epoch &&
        other.code === code && other.paused && !other.closedAt && !other.tabClosedAt && now - other.touchedAt < DAY);
      session = {
        id, code, startedAt: now, title: "", participants: [], paused: uncertainPause, muted: false,
        needsResume: uncertainPause, markers: uncertainPause ? [{ kind: "pause", at: now, order: 0 }] : [],
        revision: 1, exported: 0, nextOrder: Number(uncertainPause), generation: 0, touchedAt: now,
      };
    }
    if (session.lease !== message.lease || session.documentId !== sender.documentId || session.epoch !== epoch) {
      Object.assign(session, {
        epoch, tabId: sender.tab.id, documentId: sender.documentId, lease: message.lease, generation: session.generation + 1,
        sequence: 0, touchedAt: now,
      });
      const detectedAt = Number.isFinite(message.detectedAt) ? Math.min(now, Math.max(now - 60_000, message.detectedAt)) : now;
      await persistDiagnostic(diagnostics, session, { kind: "document", resumed, paused: session.paused }, detectedAt, now);
      if (resumed) session.revision++;
      await request(sessions.put(session));
    }
    return publicState(session, { resumed, sequence: session.sequence, generation: session.generation });
  });
}

async function applyPacket(message, sender, enabled) {
  const { id, sequence, kind, changes = [], diagnostics = [], meta, muted } = message;
  if (!Number.isSafeInteger(sequence) || !["observe", "pause", "resume", "end"].includes(kind) ||
      !Array.isArray(changes) || changes.length > 512 || !Array.isArray(diagnostics) || diagnostics.length > 128) throw new Error("Invalid caption update.");
  const epoch = await browserBoot();
  return transact("readwrite", async (sessions, turns, diagnosticStore) => {
    const session = await request(sessions.get(id));
    if (!session || session.epoch !== epoch || session.tabId !== sender.tab.id || session.documentId !== sender.documentId ||
        message.generation !== session.generation) throw new Error("Recording no longer belongs to this page.");
    if (sequence <= session.sequence) return publicState(session);
    if (sequence !== session.sequence + 1 || session.closedAt) throw new Error("Out-of-order caption update.");
    if ((!enabled && kind !== "end") || (session.paused && (changes.length || diagnostics.length))) throw new Error("Caption capture is disabled or paused.");
    const now = Date.now();
    const time = (at) => Math.max(session.startedAt, Math.min(now, Number.isFinite(at) ? at : now));
    if (meta) {
      const title = clean(meta.title, 300);
      if (title) session.title = title;
      const names = Array.isArray(meta.participants) ? meta.participants.slice(0, 256).map((name) => clean(name, 160)).filter(Boolean) : [];
      session.participants = [...new Set([...session.participants, ...names])].slice(0, 256);
    }
    for (const { row, at, speaker: rawSpeaker, text: rawText } of changes) {
      const speaker = clean(rawSpeaker, 160);
      const text = clean(rawText, 16_000);
      if (!speaker || !text || !Number.isSafeInteger(row) || row < 1) throw new Error("Invalid caption turn.");
      const key = [id, session.generation, row];
      const previous = await request(turns.get(key));
      if (previous?.text === text && previous.speaker === speaker) continue;
      const observedAt = time(at);
      session.lastObservedAt = Math.max(session.lastObservedAt || 0, observedAt);
      await request(turns.put({
        sessionId: id, generation: session.generation, row, at: previous?.at ?? observedAt,
        order: previous?.order ?? session.nextOrder++, speaker, text,
      }));
    }
    session.sequence = sequence;
    for (const entry of diagnostics) {
      const event = captionDiagnostic(entry);
      if (event) await persistDiagnostic(diagnosticStore, session, event, time(entry.at), now);
    }
    if (kind !== "observe") {
      const event = kind === "end" ? { kind, confirmed: message.confirmed === true } : { kind };
      await persistDiagnostic(diagnosticStore, session, event, time(message.at), now);
    }
    if ((kind === "pause" && !session.paused) || (kind === "resume" && session.paused)) {
      session.paused = kind === "pause";
      if (!session.paused) session.needsResume = false;
      session.markers.push({ kind, at: time(message.at), order: session.nextOrder++ });
    }
    if (typeof muted === "boolean") session.muted = muted;
    if (kind === "end") {
      session.closedAt = now;
      if (message.confirmed) session.endedAt = time(message.at);
    }
    session.touchedAt = now;
    session.revision++;
    await request(sessions.put(session));
    return publicState(session);
  });
}

export async function receiveMeetCapture(message, sender) {
  const { meetCaptionsEnabled: enabled = false } = await chrome.storage.local.get("meetCaptionsEnabled");
  if (message.type === "meet-open") {
    if (!enabled) throw new Error("Caption capture is disabled.");
    const result = await openSession(message, sender);
    scheduleCheckpoint();
    return result;
  }
  if (!ID.test(message.id)) throw new Error("Invalid recording identifier.");
  if (message.type === "meet-status") {
    const session = await transact("readonly", (sessions) => request(sessions.get(message.id)));
    if (!session || session.tabId !== sender.tab.id || session.documentId !== sender.documentId) return {};
    if (session.revision > session.exported && !session.fileError) scheduleCheckpoint();
    return publicState(session);
  }
  const result = await applyPacket(message, sender, enabled);
  if (message.kind === "observe") scheduleCheckpoint();
  else void checkpointMeetCaptions().catch(() => {});
  return result;
}

let timer;
function scheduleCheckpoint() {
  timer ??= setTimeout(() => void checkpointMeetCaptions().catch(() => {}), CHECKPOINT_MS);
}

async function patchSession(id, update) {
  return transact("readwrite", async (sessions, turns, diagnostics) => {
    const session = await request(sessions.get(id));
    if (session) await update(session, sessions, turns, diagnostics);
  });
}

async function filenameFor(folder, session) {
  if (session.filename) return session.filename;
  const name = captionName(session);
  let filename = name;
  for (let count = 0; ; count++) {
    try {
      await folder.getFileHandle(filename);
      filename = captionName(session, `-${session.id}${count ? `-${count}` : ""}`);
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
      return filename;
    }
  }
}

async function exportSession(session, folder) {
  if (!folder) throw new Error("Data folder needs access.");
  const snapshot = await transact("readonly", async (sessions, turns, diagnostics) => ({
    session: await request(sessions.get(session.id)),
    turns: await request(turns.getAll(turnRange(session.id))),
    diagnostics: await request(diagnostics.getAll(diagnosticRange(session.id))),
  }));
  const current = snapshot.session;
  const filename = await filenameFor(folder, current);
  if (!current.filename) await patchSession(current.id, async (saved, sessions) => {
    saved.filename = filename;
    await request(sessions.put(saved));
  });
  const text = renderCaptionMarkdown(current, snapshot.turns);
  const previous = await readText(folder, filename);
  if (previous && previous !== text) {
    const owner = previous.match(/^<!-- meet-recording: ([a-f0-9-]+) revision (\d+) -->$/m);
    if (owner?.[1] !== current.id || Number(owner[2]) > current.revision) {
      throw new Error("Caption file conflicts with the saved recording.");
    }
  }
  if (previous !== text) await writeText(folder, filename, text);
  await appendMeetDiagnostics(folder, { ...current, filename }, snapshot.diagnostics);
  await patchSession(current.id, async (saved, sessions, _turns, diagnosticStore) => {
    saved.exported = current.revision;
    saved.savedAt = Date.now();
    saved.fileError = "";
    if (snapshot.diagnostics.length) {
      await request(diagnosticStore.delete(diagnosticRange(saved.id, snapshot.diagnostics.at(-1).index)));
    }
    await request(sessions.put(saved));
  });
}

// A single exporter owns the filenames. Caption commits can continue during a file
// write, but only the revision that actually closed on disk is acknowledged.
let exportsQueue = Promise.resolve();
export function checkpointMeetCaptions() {
  clearTimeout(timer);
  timer = undefined;
  const run = exportsQueue.then(flush);
  exportsQueue = run.catch(() => {});
  return run;
}

async function flush() {
  const sessions = await getSessions();
  const dirty = sessions.filter((session) => session.revision > session.exported);
  let folder;
  let folderError;
  if (dirty.length) {
    try {
      const directory = await getDataDirectory();
      if (directory && await getDirectoryPermission(directory) === "granted") {
        folder = await directory.getDirectoryHandle("meetcaptions", { create: true });
      }
    } catch (error) {
      folderError = error;
    }
  }
  for (const session of dirty) {
    try {
      if (folderError) throw folderError;
      await exportSession(session, folder);
    } catch (error) {
      await patchSession(session.id, async (saved, store) => {
        saved.fileError = error instanceof Error ? error.message : "Could not save captions.";
        await request(store.put(saved));
      });
    }
  }
  for (const session of sessions) {
    const closedAt = session.closedAt || session.tabClosedAt;
    if (session.revision !== session.exported || !closedAt || Date.now() - closedAt < DAY) continue;
    await patchSession(session.id, async (saved, store, turns) => {
      if (saved.revision !== saved.exported) return;
      await request(turns.delete(turnRange(saved.id)));
      await request(store.delete(saved.id));
    });
  }
  return meetCaptionStatus();
}

export async function meetCaptionStatus() {
  const sessions = await getSessions();
  const pending = sessions.filter((session) => session.revision > session.exported);
  return {
    pending: pending.length, savedAt: sessions.reduce((latest, session) => Math.max(latest, session.savedAt || 0), 0),
    fileError: pending.find((session) => session.fileError)?.fileError || "",
  };
}

export async function meetTabClosed(tabId, { isWindowClosing }) {
  if (!(await chrome.storage.local.get("meetCaptionsEnabled")).meetCaptionsEnabled) return;
  const epoch = await browserBoot();
  const sessions = (await getSessions()).filter((session) => session.epoch === epoch && session.tabId === tabId && !session.closedAt && !session.tabClosedAt);
  if (!sessions.length) return;
  if (!isWindowClosing) {
    for (const session of sessions) await patchSession(session.id, async (saved, store, _turns, diagnostics) => {
      if (saved.closedAt || saved.tabClosedAt) return;
      // A closed tab is evidence about the recorder, not the end of the call.
      const now = Date.now();
      saved.tabClosedAt = now;
      saved.revision++;
      await persistDiagnostic(diagnostics, saved, { kind: "tab-close" }, now, now);
      await request(store.put(saved));
    });
  }
  await checkpointMeetCaptions();
}
