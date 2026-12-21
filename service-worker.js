// @ts-check

import "./palette-core.js";
import {
  appendText,
  getDataDirectory,
  getDirectoryPermission,
  readText,
  replayTitleEvents,
  writeText,
} from "./filesystem.js";
import {
  checkpointMeetCaptions, configureMeetCapture, MEET_ALARM, meetCaptionStatus, meetTabClosed, receiveMeetCapture,
} from "./meet-recording.js";

const {
  aiChatTarget, bookmarkletCode, findBookmarklets, githubTarget, migrateBookmarkletUsage,
  parseCommandInput, recentUsageCounts, usageKey,
  applyDotsMessage, applyDuetMessage, chatgptPromotion, chatgptSnapshot, claudeSnapshot, geminiSnapshot,
  dotsRoomInfo, dotsSnapshot, entityPromotion, entitySnapshot, recognizableAccount,
} = globalThis.AnandPaletteCore;

const LOG_SYNC_ALARM = "sync-action-logs";
const RECENT_LOG_MS = 90 * 24 * 60 * 60 * 1000;
const TITLE_MARKER = "🔸";

const command = (
  id,
  label,
  detail,
  { keywords = [], repeatable = true, prefill, typedCommand, commandMode } = {},
) => ({
  id: `command:${id}`,
  type: "command",
  prefix: ">",
  label,
  detail,
  ...(keywords.length ? { texts: [label, ...keywords] } : {}),
  ...(repeatable ? {} : { repeatable: false }),
  ...(prefill ? { prefill } : {}),
  ...(typedCommand ? { typedCommand } : {}),
  ...(commandMode ? { commandMode } : {}),
});

const COMMANDS = [
  command("copy-current-page", "Copy current page", "Copy [title](URL) to clipboard"),
  command(
    "toggle-github",
    "Toggle Github",
    "Switch between a GitHub repository and its GitHub Pages site",
    { keywords: ["GitHub Pages repository repo"] },
  ),
  command(
    "toggle-ai-chat",
    "Toggle AI Chat",
    "Switch this ChatGPT or Claude conversation to or from Plutonium",
    { keywords: ["ChatGPT Claude Plutonium"] },
  ),
  command("title", "Title", "Set a persistent prefix for this page title", {
    commandMode: "title",
    prefill: "Title: ",
    repeatable: false,
  }),
  command("title-clear", "Title clear", "Remove this page's saved title prefix", {
    commandMode: "title",
    typedCommand: "Title clear",
    repeatable: false,
  }),
  command("repeat-last", "Repeat last command", "Run the last successful repeatable palette item again", {
    repeatable: false,
  }),
  command("settings", "Settings", "Choose local data folder and sync local data", {
    repeatable: false,
  }),
  command("export-logs", "Export command logs", "Download the local command log as TSV", {
    keywords: ["Download logs history"],
    repeatable: false,
  }),
];
const COMMAND_BY_ID = new Map(COMMANDS.map((item) => [item.id, item]));
const TYPED_COMMANDS = {
  title: { run: runTitleCommand },
};

chrome.commands.onCommand.addListener(async (name, tab) => {
  if (!["open-command-palette", "new-tab-right"].includes(name)) return;
  const current =
    tab?.id ? tab : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (!current?.id) return;

  if (name === "new-tab-right") {
    await chrome.tabs.create({
      windowId: current.windowId,
      index: current.index + 1,
      active: true,
    });
    return;
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: current.id },
      files: ["palette-core.js", "content-script.js"],
    });
  } catch (error) {
    console.warn("Command Palette could not open on this page.", error);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url && !changeInfo.title && changeInfo.status !== "complete") return;
  void serialTitleUpdate(() => applyStoredTitlePrefix(tabId, tab)).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId, info) => {
  void meetTabClosed(tabId, info).catch(() => {});
  void chrome.storage.session.remove(`aiChatSite:${tabId}`).catch(() => {});
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === MEET_ALARM) return checkpointMeetCaptions().catch(() => {});
  if (alarm.name !== LOG_SYNC_ALARM) return;
  try {
    await syncActionLogs();
  } catch (error) {
    console.warn("Could not sync action logs.", error);
  }
});

chrome.runtime.onStartup.addListener(() => {
  void configureMeetCapture().then(checkpointMeetCaptions).catch(() => {});
  void ensureLogSyncAlarm();
  for (const site of ["chatgpt", "claude", "gemini"]) {
    void configureChatgptCapture(site).catch((error) => backupError(error, {}, site));
    void serialBackup(() => flushChatgptCaptures(true, site)).catch((error) => backupError(error, {}, site));
  }
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await ensureLogSyncAlarm();
  void configureMeetCapture({ inject: true }).then(checkpointMeetCaptions).catch(() => {});
  for (const site of ["chatgpt", "claude", "gemini"]) await configureChatgptCapture(site).catch((error) => backupError(error, {}, site));
  if (reason !== "install") return;
  const missing = (await chrome.commands.getAll()).filter(({ shortcut }) => !shortcut);
  if (missing.length) {
    console.warn("Some shortcuts are unavailable. Set them at edge://extensions/shortcuts.", missing);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message?.type;
  if (typeof type !== "string") return false;
  if (["meet-open", "meet-packet", "meet-status"].includes(type)) {
    if (!sender.tab?.id || sender.frameId !== 0 || !sender.documentId ||
        sender.documentLifecycle !== "active" || !sender.url?.startsWith("https://meet.google.com/")) return false;
    return reply(receiveMeetCapture(message, sender), sendResponse);
  }
  if (["configure-meet-capture", "retry-meet-captions", "get-meet-caption-status"].includes(type)) {
    if (sender.url !== chrome.runtime.getURL("settings.html")) return false;
    const operation = type === "configure-meet-capture" ? configureMeetCapture({ enabled: message.enabled === true, inject: true })
      : type === "retry-meet-captions" ? checkpointMeetCaptions() : meetCaptionStatus();
    return reply(operation, sendResponse);
  }
  const site = type.startsWith("claude-") || type.includes("-claude-") ? "claude"
    : type.startsWith("gemini-") || type.includes("-gemini-") ? "gemini"
    : "chatgpt";
  if (message?.type === `${site}-capture` || message?.type === `${site}-capture-error`) {
    if (!sender.tab?.id || sender.frameId !== 0 || !BACKUP_SITES[site].origins.some((origin) => sender.url?.startsWith(`${origin}/`))) return false;
    return reply(message.type === `${site}-capture`
      ? receiveChatgptCapture(message.record, sender, site)
      : backupError(String(message.error).slice(0, 300), { requiresReload: true, tabId: sender.tab.id }, site), sendResponse);
  }
  if ([`configure-${site}-backup`, `sync-${site}-backup`].includes(message?.type)) {
    if (sender.tab && sender.url !== chrome.runtime.getURL("settings.html")) return false;
    return reply(message.type === `configure-${site}-backup`
      ? setChatgptBackup(message.enabled === true, site)
      : serialBackup(() => flushChatgptCaptures(true, site)).catch(async (error) => { await backupError(error, {}, site); throw error; }), sendResponse);
  }
  if (message?.type === "palette-data") return reply(getPaletteData(), sendResponse);
  if (message?.type === "sync-action-logs") return reply(syncActionLogs(), sendResponse);
  if (message?.type === "reload-local-data") return reply(reloadLocalData(), sendResponse);

  if (message?.type === "execute-typed-command") {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "No active web page for this command." });
      return false;
    }
    return reply(
      executeTypedCommand(String(message.text), tabId, String(message.id || "")),
      sendResponse,
    );
  }

  if (message?.type === "execute-item") {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "No active web page for this command." });
      return false;
    }
    return reply(executeItem(String(message.id), tabId), sendResponse);
  }

  return false;
});

function reply(promise, sendResponse) {
  promise
    .then((data) => sendResponse({ ok: true, ...data }))
    .catch((error) => sendResponse({ ok: false, error: errorMessage(error) }));
  return true;
}

async function getPaletteData() {
  const [tabs, groups, [bookmarkRoot], { usage, logs }] = await Promise.all([
    chrome.tabs.query({}),
    chrome.tabGroups.query({}),
    chrome.bookmarks.getTree(),
    serialLogState(async () => {
      const { usage = {}, logs = [] } = await chrome.storage.local.get(["usage", "logs"]);
      const migratedUsage = migrateBookmarkletUsage(usage, logs);
      if (migratedUsage !== usage) await chrome.storage.local.set({ usage: migratedUsage });
      return { usage: migratedUsage, logs };
    }),
  ]);

  const groupById = new Map(groups.map((group) => [group.id, group]));
  const tabItems = tabs.map((tab) => {
    const groupTitle = groupById.get(tab.groupId)?.title?.trim() || "";
    const url = tab.url || tab.pendingUrl || "";
    return {
      id: `tab:${tab.id}`,
      type: "tab",
      prefix: "@",
      label: tab.title || url || "Untitled tab",
      detail: [groupTitle && `Group: ${groupTitle}`, safeHost(url), `Window ${tab.windowId}`]
        .filter(Boolean)
        .join(" · "),
      texts: [tab.title, groupTitle, url].filter(Boolean),
    };
  });

  const bookmarkItems = findBookmarklets(bookmarkRoot).map((node) => ({
    id: `bookmarklet:${node.id}`,
    type: "bookmarklet",
    prefix: "!",
    label: node.title || "Untitled bookmarklet",
    detail: "Bookmarklet",
  }));

  const recentUses = recentUsageCounts(logs);
  const items = [...COMMANDS, ...bookmarkItems, ...tabItems].map((item) => ({
    ...item,
    recentUses: recentUses[usageKey(item)] || 0,
  }));
  return { items, typedCommandNames: Object.keys(TYPED_COMMANDS), usage };
}

async function executeItem(id, tabId, { repeated = false, preserveLast = false } = {}) {
  const item = await resolveItem(id);
  if (!item) throw new Error("That palette item no longer exists.");
  const fields = await actionContextFields(tabId);

  if (id === "command:repeat-last") return repeatLast(item, tabId, fields);
  if (id === "command:export-logs") {
    await recordRun(item, { status: "success", saveLast: false }, fields);
    return exportLogs();
  }

  try {
    const result = await runItem(item, tabId);
    await recordRun(
      item,
      {
        status: "success",
        repeated,
        saveLast: !preserveLast && item.repeatable !== false,
      },
      fields,
    );
    return result ?? {};
  } catch (error) {
    await recordRun(
      item,
      {
        status: "error",
        repeated,
        error: errorMessage(error),
        saveLast: false,
      },
      fields,
    );
    throw error;
  }
}

async function executeTypedCommand(text, tabId, itemId = "") {
  const parsed = parseCommandInput(text, Object.keys(TYPED_COMMANDS));
  const command = parsed && TYPED_COMMANDS[parsed.name];
  if (!parsed || !command) throw new Error("Unknown command.");

  const item = COMMAND_BY_ID.get(itemId) || {
    id: `command:${parsed.name}`,
    type: "command",
    label: text.trim(),
    repeatable: false,
  };
  const fields = await actionContextFields(tabId);

  try {
    const result = await command.run(parsed, tabId);
    await recordRun(item, { status: "success", saveLast: false }, fields);
    return result ?? {};
  } catch (error) {
    await recordRun(
      item,
      {
        status: "error",
        error: errorMessage(error),
        saveLast: false,
      },
      fields,
    );
    throw error;
  }
}

async function actionContextFields(tabId) {
  const tab = await chrome.tabs.get(tabId);
  return {
    url: tab.url || tab.pendingUrl || "",
    title: stripTitleMarker(tab.title || ""),
  };
}

function stripTitleMarker(title) {
  return title.startsWith(TITLE_MARKER) ? title.slice(TITLE_MARKER.length) : title;
}

let titleUpdates = Promise.resolve();
function serialTitleUpdate(operation) {
  const run = titleUpdates.then(operation);
  titleUpdates = run.catch(() => {});
  return run;
}

async function runTitleCommand({ argument, separator }, tabId) {
  if (!argument) throw new Error("Enter a title prefix.");
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || "";
  if (!/^https?:/i.test(url)) throw new Error("Title works only on ordinary web pages.");

  const clear = separator === " " && argument.toLowerCase() === "clear";
  const prefix = clear ? "" : argument;

  return serialTitleUpdate(async () => {
    const { titlePrefixes = {} } = await chrome.storage.local.get(["titlePrefixes"]);
    const previous = titlePrefixes[url] || "";
    if (clear && !previous) return;
    if (prefix !== previous) {
      const event = {
        eventId: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        url,
        prefix: prefix || null,
      };
      await appendText(await connectedDirectory(), "titles.jsonl", `${JSON.stringify(event)}\n`);
      if (prefix) titlePrefixes[url] = prefix;
      else delete titlePrefixes[url];
      await chrome.storage.local.set({ titlePrefixes });
    }
    await updateTabTitle(tabId, url, previous, prefix);
  });
}

async function repeatLast(item, tabId, fields) {
  const { lastRun } = await chrome.storage.local.get(["lastRun"]);
  if (!lastRun?.id) {
    await recordRun(
      item,
      { status: "error", error: "No previous command.", saveLast: false },
      fields,
    );
    throw new Error("No previous command to repeat.");
  }

  try {
    const result = await executeItem(lastRun.id, tabId, { repeated: true, preserveLast: true });
    await recordRun(item, { status: "success", saveLast: false }, fields);
    return result;
  } catch (error) {
    await recordRun(
      item,
      {
        status: "error",
        error: errorMessage(error),
        saveLast: false,
      },
      fields,
    );
    throw error;
  }
}

async function resolveItem(id) {
  if (id.startsWith("command:")) return COMMAND_BY_ID.get(id) ?? null;

  if (id.startsWith("tab:")) {
    const tab = await chrome.tabs.get(Number(id.slice(4)));
    return {
      id,
      type: "tab",
      label: tab.title || tab.url || "Untitled tab",
      tabId: tab.id,
      windowId: tab.windowId,
    };
  }

  if (id.startsWith("bookmarklet:")) {
    const [bookmark] = await chrome.bookmarks.get(id.slice("bookmarklet:".length));
    if (!bookmark?.url?.trim().toLowerCase().startsWith("javascript:")) return null;
    return {
      id,
      type: "bookmarklet",
      label: bookmark.title || "Untitled bookmarklet",
      code: bookmarkletCode(bookmark.url),
    };
  }

  return null;
}

async function runItem(item, tabId) {
  if (item.type === "tab") {
    await chrome.tabs.update(item.tabId, { active: true });
    await chrome.windows.update(item.windowId, { focused: true });
    return;
  }
  if (item.type === "bookmarklet") return runBookmarklet(item, tabId);
  if (item.id === "command:copy-current-page") return copyCurrentPage(tabId);
  if (item.id === "command:toggle-github") return toggleGithub(tabId);
  if (item.id === "command:toggle-ai-chat") return toggleAIChat(tabId);
  if (item.id === "command:settings") return chrome.runtime.openOptionsPage();
  throw new Error(`Unknown command: ${item.label}`);
}

async function runBookmarklet(item, tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:/i.test(tab.url || "")) {
    throw new Error("Bookmarklets can run only on ordinary http/https pages.");
  }
  if (!chrome.userScripts?.execute) {
    throw new Error(
      "Enable “Allow User Scripts” in this extension’s Details page, then reload the extension.",
    );
  }

  const results = await chrome.userScripts.execute({
    target: { tabId },
    world: "MAIN",
    injectImmediately: true,
    js: [{ code: item.code }],
  });
  const errors = results.map(({ error }) => error).filter(Boolean);
  if (errors.length) throw new Error(errors.join("; "));
}

async function copyCurrentPage(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const title = tab.title || tab.url || "Untitled page";
  return { effect: { type: "clipboard", text: `[${title}](${tab.url || ""})` } };
}

async function toggleGithub(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const target = githubTarget(tab.url || "");
  if (!target) throw new Error("This is not a GitHub repository or a standard GitHub Pages URL.");

  if (target.verify) {
    const response = await fetch(target.url, {
      method: "HEAD",
      redirect: "follow",
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`No GitHub Pages site found at ${target.url}`);
  }

  await chrome.tabs.update(tabId, { url: target.url });
}

async function toggleAIChat(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const key = `aiChatSite:${tabId}`;
  const { [key]: returnSite } = await chrome.storage.session.get(key);
  const target = aiChatTarget(tab.url || "", returnSite);
  if (!target) {
    throw new Error("Open a ChatGPT or Claude conversation, or its matching Plutonium chat.");
  }

  if (target.site) await chrome.storage.session.set({ [key]: target.site });
  else await chrome.storage.session.remove(key);
  await chrome.tabs.update(tabId, { url: target.url });
}

async function applyStoredTitlePrefix(tabId, tab) {
  const url = tab.url || tab.pendingUrl || "";
  if (!/^https?:/i.test(url)) return;

  const { titlePrefixes = {} } = await chrome.storage.local.get(["titlePrefixes"]);
  const prefix = titlePrefixes[url];
  const decorated = `${TITLE_MARKER}${prefix}`;
  const title = tab.title || "";
  if (prefix ? title.startsWith(`${decorated}${TITLE_MARKER}`) : !title.startsWith(TITLE_MARKER)) return;
  await updateTabTitle(tabId, url, "", prefix || "");
}

async function updateTabTitle(tabId, url, previousPrefix, prefix) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: (expectedUrl, savedPrevious, next, marker) => {
      if (location.href !== expectedUrl) return;
      let title = document.title;
      const applied = globalThis.AnandAppliedTitlePrefix;
      // A same-document navigation can carry the previous URL's title into the new page.
      const previous = applied || savedPrevious;
      const decoratedPrevious = previous && `${marker}${previous}${marker} `;
      if (decoratedPrevious && title.startsWith(decoratedPrevious)) title = title.slice(decoratedPrevious.length);

      // The old format had only a leading marker. An unmarked title belongs to the site.
      const legacyPrefix = !applied && (savedPrevious || next);
      const legacy = legacyPrefix && `${marker}${legacyPrefix} `;
      if (legacy && title.startsWith(legacy)) title = title.slice(legacy.length);

      const decoratedNext = next && `${marker}${next}${marker} `;
      if (decoratedNext && !title.startsWith(decoratedNext)) {
        title = decoratedNext + title;
      }
      globalThis.AnandAppliedTitlePrefix = next || undefined;
      if (title !== document.title) document.title = title;
    },
    args: [url, previousPrefix, prefix, TITLE_MARKER],
  });
}

function reloadLocalData() {
  return serialTitleUpdate(async () => {
    const directory = await connectedDirectory();
    const titlePrefixes = replayTitleEvents(await readText(directory, "titles.jsonl"));
    await chrome.storage.local.set({ titlePrefixes });
    return { loaded: Object.keys(titlePrefixes).length };
  });
}

async function connectedDirectory() {
  const directory = await getDataDirectory();
  if (!directory || (await getDirectoryPermission(directory)) !== "granted") {
    throw new Error("Connect the local data folder in Settings first.");
  }
  return directory;
}

async function exportLogs() {
  const { logs = [] } = await chrome.storage.local.get(["logs"]);
  const coreFields = [
    "eventId",
    "timestamp",
    "type",
    "name",
    "id",
    "url",
    "title",
    "status",
    "repeated",
    "error",
  ];
  const extras = [
    ...new Set(logs.flatMap((entry) => Object.keys(entry)).filter((field) => !coreFields.includes(field))),
  ].sort();
  const fields = [...coreFields, ...extras];
  const rows = logs.map((entry) => fields.map((field) => tsvCell(entry[field])).join("\t"));
  return {
    effect: {
      type: "download",
      filename: `anand-chrome-tools-command-log-${new Date().toISOString().slice(0, 10)}.tsv`,
      text: `${[fields.join("\t"), ...rows].join("\n")}\n`,
    },
  };
}

// Serialize storage updates without holding the queue open during filesystem writes.
let logState = Promise.resolve();
function serialLogState(operation) {
  const run = logState.then(operation);
  logState = run.catch(() => {});
  return run;
}

function recordRun(
  item,
  { status, repeated = false, error = "", saveLast = status === "success" && item.repeatable !== false },
  fields = {},
) {
  const now = Date.now();
  const entry = {
    ...fields,
    eventId: crypto.randomUUID(),
    timestamp: new Date(now).toISOString(),
    type: item.type,
    name: item.label,
    id: item.id,
    status,
    repeated: Boolean(repeated),
    error,
  };
  return serialLogState(async () => {
    const { logs = [], usage = {}, pendingLogs = [] } = await chrome.storage.local.get([
      "logs",
      "usage",
      "pendingLogs",
    ]);
    const recentLogs = logs.filter(({ timestamp }) => Date.parse(timestamp) >= now - RECENT_LOG_MS);
    recentLogs.push(entry);
    pendingLogs.push(entry);

    const update = { logs: recentLogs, pendingLogs };
    if (status === "success") {
      const key = usageKey(item);
      const previous = usage[key] || {};
      usage[key] = { count: (Number(previous.count) || 0) + 1, lastUsed: now };
      update.usage = usage;
      if (saveLast) update.lastRun = { id: item.id };
    }
    await chrome.storage.local.set(update);
    await updateLogSyncAlarm(pendingLogs.length).catch(warnLogSyncAlarm);
  });
}

function warnLogSyncAlarm(error) {
  console.warn("Could not update the action log alarm.", error);
}

function ensureLogSyncAlarm() {
  return serialLogState(async () => {
    const { pendingLogs = [] } = await chrome.storage.local.get(["pendingLogs"]);
    await updateLogSyncAlarm(pendingLogs.length);
  }).catch(warnLogSyncAlarm);
}

async function updateLogSyncAlarm(pendingCount) {
  if (!pendingCount) await chrome.alarms.clear(LOG_SYNC_ALARM);
  else if (!await chrome.alarms.get(LOG_SYNC_ALARM)) {
    await chrome.alarms.create(LOG_SYNC_ALARM, { when: nextUtcMidnight() });
  }
}

let activeLogSync = null;
function syncActionLogs() {
  activeLogSync ??= flushActionLogs().finally(async () => {
    await ensureLogSyncAlarm();
    activeLogSync = null;
  });
  return activeLogSync;
}

async function flushActionLogs() {
  const { pendingLogs = [] } = await chrome.storage.local.get(["pendingLogs"]);
  if (!pendingLogs.length) return { synced: 0 };

  const directory = await getDataDirectory();
  if (!directory) return { synced: 0, reason: "no-directory" };
  if ((await getDirectoryPermission(directory)) !== "granted") {
    return { synced: 0, reason: "permission-required" };
  }

  const byMonth = Map.groupBy(pendingLogs, ({ timestamp }) => timestamp.slice(0, 7));
  let synced = 0;

  for (const [month, entries] of byMonth) {
    const text = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    await appendText(directory, `actions-${month}.jsonl`, text);
    synced += entries.length;

    // Acknowledge only the entries in this append under the same lock used to add new entries.
    const written = new Set(entries.map(({ eventId }) => eventId));
    await serialLogState(async () => {
      const { pendingLogs: current = [] } = await chrome.storage.local.get(["pendingLogs"]);
      await chrome.storage.local.set({
        pendingLogs: current.filter(({ eventId }) => !written.has(eventId)),
        lastLogSyncAt: new Date().toISOString(),
      });
    });
  }

  return { synced };
}

function nextUtcMidnight(now = Date.now()) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

function safeHost(rawUrl) {
  try {
    return new URL(rawUrl).host;
  } catch {
    return "";
  }
}

function tsvCell(value) {
  return String(value ?? "").replaceAll("\t", "\\t").replaceAll("\r", "").replaceAll("\n", "\\n");
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

// Passive conversation backups. Queue records have independent keys, so concurrent tabs cannot
// overwrite each other's pending work. Only disk commits are serialized; no timers/alarms.
const SAFE_ENTITY_ID = /^[A-Za-z0-9_~.-]{1,160}$/;
const CHATGPT_ACCOUNT_PATH = /^\/(?:local\/chatgpt-account|backend-api\/(?:me|(?:wham\/)?profiles\/me|wham\/usage|(?:wham\/)?accounts\/check(?:\/v[0-9a-z-]+)?))$/i;
const CLAUDE_ACCOUNT_PATH = /^\/(?:local\/claude-account|edge-api\/bootstrap\/[0-9a-f-]{36}\/app_start|api\/bootstrap|api\/auth\/current_account)$/i;
const DOTS_ROOM_PATH = /^\/backend-api\/messaging\/rooms\/([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})(?:\/(messages|live|live\/ws|ws|journal\/catch-up|activity\/topics(?:\/([A-Za-z0-9_~.-]{1,160}))?\/messages))?$/i;
const DOTS_DM_PATH = /^\/backend-api\/messaging\/dots\/([A-Za-z0-9_~.-]{1,160})\/dm$/i;
const DOTS_TBO_PATH = /^\/backend-api\/tbo(?:\/(?:primary|by-thread\/([0-9a-f-]{36})|([A-Za-z0-9_~.-]{6,160})(?:\/(threads|root-thread|messaging-room|activity\/header|activity\/topics(?:\/([A-Za-z0-9_~.-]{1,160})(?:\/(items(?:\/[A-Za-z0-9_~.-]{1,160}\/set-status)?|feedback|set-status))?)?|automations(?:\/(set_status|remove|[A-Za-z0-9_-]{4,128}))?))?))?$/i;
const AUTOMATIONS_PATH = /^\/backend-api\/automations(?:\/(query|save|set_status|remove|([A-Za-z0-9_-]{4,128})(\/ws)?))?$/i;
const CLAUDE_DUET_PATH = /^\/v1\/code\/(?:aibo\/(?:(project)|(request-cards:list)|channels\/(chan_[A-Za-z0-9_-]{8,96})\/(tasks|new-project-card:answer))|channels(?:\/(chan_[A-Za-z0-9_-]{8,96})(?:\/(timeline|artifacts|threads(?:\/(cmsg_[A-Za-z0-9_-]{8,96}))?|messages(?:\/(stream)|\/(cmsg_[A-Za-z0-9_-]{8,96})(?:\/actions\/[A-Za-z0-9_-]{1,96}\/press)?)?))?)?|sessions(?::(resolve)|\/(watch)|\/((?:cse|session)_[A-Za-z0-9_-]{8,96})(?:\/(events(?:\/stream)?))?)?|triggers(?:\/(trig_[A-Za-z0-9_-]{8,96})(?:\/(run))?)?)$/;
const GEMINI_CONV_ID = /^c_[0-9a-f]{8,32}$/i;
const GEMINI_BATCH_PATH = /^(?:\/u\/\d+)?\/_\/BardChatUi\/data\/batchexecute$/;
const GEMINI_STREAM_PATH = /^(?:\/u\/\d+)?\/_\/BardChatUi\/data\/assistant\.lamda\.BardFrontendService\/StreamGenerate$/;
const BACKUP_SITES = {
  chatgpt: {
    origins: ["https://chatgpt.com"],
    snapshot: chatgptSnapshot,
    route: /^\/(?:local\/chatgpt-account|backend-api\/(?:me|(?:wham\/)?profiles\/me|wham\/usage|(?:wham\/)?accounts\/check(?:\/v[0-9a-z-]+)?|conversation\/id\/[0-9a-f-]{36}\/rename|(?:f\/)?conversations?(?:\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\/[a-z_-]+)?)?|messaging\/dots\/[A-Za-z0-9_~.-]{1,160}\/dm|tbo(?:\/(?:primary|by-thread\/[0-9a-f-]{36}|[A-Za-z0-9_~.-]{6,160}(?:\/(?:threads|root-thread|messaging-room|activity\/header|activity\/topics(?:\/[A-Za-z0-9_~.-]{1,160}(?:\/(?:items(?:\/[A-Za-z0-9_~.-]{1,160}\/set-status)?|feedback|set-status))?)?|automations(?:\/(?:set_status|remove|[A-Za-z0-9_-]{4,128}))?))?))?|automations(?:\/(?:query|save|set_status|remove|[A-Za-z0-9_-]{4,128}(?:\/ws)?))?))$/i,
  },
  claude: {
    origins: ["https://claude.ai", "https://claude.com"],
    snapshot: claudeSnapshot,
    route: new RegExp(`^(?:${[
      "\\/(?:api\\/organizations\\/[0-9a-f-]{36}\\/(?:chat_conversations_v2|chat_conversations\\/[0-9a-f-]{36}(?:\\/[a-z_-]+)?)|local\\/claude-conversation-store\\/trees\\/[0-9a-f-]{36}\\/[0-9a-f-]{36}|claudeai-rpc\\/anthropic\\.bard\\.api\\.v1alpha\\.ConversationService\\/(?:StreamTimeline|PerformAction))",
      CLAUDE_ACCOUNT_PATH.source.slice(1, -1),
      CLAUDE_DUET_PATH.source.slice(1, -1),
    ].join("|")})$`, "i"),
  },
  gemini: {
    origins: ["https://gemini.google.com"],
    snapshot: geminiSnapshot,
    route: /^(?:\/local\/gemini-account|(?:\/u\/\d+)?\/_\/BardChatUi\/data\/(?:batchexecute|assistant\.lamda\.BardFrontendService\/StreamGenerate)|\/v1\/processSession)$/,
  },
};
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
let backupQueue = Promise.resolve();
function serialBackup(operation) {
  const run = backupQueue.then(operation);
  backupQueue = run.catch(() => {});
  return run;
}

async function backupError(error, context = {}, site = "chatgpt") {
  const { [`${site}BackupError`]: previous } = await chrome.storage.local.get(`${site}BackupError`);
  const message = errorMessage(error);
  const repeated = previous?.message === message && Boolean(previous.requiresReload) === Boolean(context.requiresReload) && previous.tabId === context.tabId;
  const diagnostic = repeated ? { ...previous, lastAt: Date.now(), count: (previous.count || 1) + 1 } : { id: crypto.randomUUID(), at: Date.now(), message, name: error?.name || "CaptureError", version: chrome.runtime.getManifest().version, format: 1, ...context };
  await chrome.storage.local.set({ [`${site}BackupError`]: diagnostic, [`${site}-diagnostic:${diagnostic.id}`]: diagnostic });
  return {};
}

async function setChatgptBackup(enabled, site = "chatgpt") {
  await chrome.storage.local.set({ [`${site}BackupEnabled`]: enabled });
  if (enabled) await chrome.storage.local.set({ [`${site}BackupError`]: null });
  await configureChatgptCapture(site);
  if (enabled) await injectBackupIntoOpenTabs(site);
  return { enabled };
}

async function injectBackupIntoOpenTabs(site) {
  for (const tab of await chrome.tabs.query({ url: BACKUP_SITES[site].origins.map((origin) => `${origin}/*`) })) {
    if (!tab.id || tab.discarded || tab.status === "unloaded") continue;
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["chatgpt-capture.js"], world: "MAIN" });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["chatgpt-bridge.js"], world: "ISOLATED" });
    } catch (error) {
      await backupError(error, { requiresReload: true, tabId: tab.id }, site);
    }
  }
}

async function configureChatgptCapture(site = "chatgpt") {
  const CAPTURE_SCRIPTS = [`${site}-backup-main`, `${site}-backup-bridge`];
  const { [`${site}BackupEnabled`]: chatgptBackupEnabled = false } = await chrome.storage.local.get(`${site}BackupEnabled`);
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: CAPTURE_SCRIPTS });
  if (!chatgptBackupEnabled) {
    if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: registered.map(({ id }) => id) });
    return;
  }
  const existing = new Set(registered.map(({ id }) => id));
  const scripts = [
    { id: CAPTURE_SCRIPTS[0], js: ["chatgpt-capture.js"], world: "MAIN" },
    { id: CAPTURE_SCRIPTS[1], js: ["chatgpt-bridge.js"], world: "ISOLATED" },
  ].filter(({ id }) => !existing.has(id)).map((script) => ({
    ...script, matches: BACKUP_SITES[site].origins.map((origin) => `${origin}/*`), runAt: "document_start", persistAcrossSessions: true,
  }));
  if (scripts.length) await chrome.scripting.registerContentScripts(scripts);
}

function hexToUuid(raw) {
  const m = typeof raw === "string" && raw.replaceAll("-", "").toLowerCase().match(/^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/);
  return m ? m.slice(1, 6).join("-") : null;
}

function isAccountCapture(record, site) {
  if (site === "gemini") return record.path === "/local/gemini-account" || (GEMINI_BATCH_PATH.test(record.path) && record.query?.rpcids === "o30O0e");
  return site === "claude" ? CLAUDE_ACCOUNT_PATH.test(record.path) : CHATGPT_ACCOUNT_PATH.test(record.path);
}

function isConversationCatalog(record, site) {
  if (site === "gemini") return record.method === "POST" && GEMINI_BATCH_PATH.test(record.path) && record.query?.rpcids === "MaZiqc";
  return record.method === "GET" && (site === "claude"
    ? /^\/api\/organizations\/[0-9a-f-]{36}\/chat_conversations_v2$/i.test(record.path)
    : record.path === "/backend-api/conversations");
}

function isRenameRoute(record, site) {
  if (site === "gemini") return false;
  return site === "claude"
    ? record.method === "PUT" && /\/chat_conversations\/[0-9a-f-]{36}$/i.test(record.path)
    : record.method === "POST" && /\/conversation\/id\/[0-9a-f-]{36}\/rename$/i.test(record.path);
}

function isRenameRequest(record, site) {
  const keys = Object.keys(record.request || {});
  return isRenameRoute(record, site) && keys.length === 1 && keys[0] === (site === "claude" ? "name" : "title");
}

function isStreamCapture(record, site = "chatgpt") {
  if (site === "gemini") return GEMINI_STREAM_PATH.test(record.path) || record.path === "/v1/processSession";
  if (site === "chatgpt") {
    return /^\/backend-api\/(?:(?:f\/)?conversation|messaging\/rooms\/[0-9a-f]{32}\/live)$/i.test(record.path);
  }
  return /^\/(?:claudeai-rpc\/|api\/organizations\/[0-9a-f-]{36}\/chat_conversations\/[0-9a-f-]{36}\/completion$|v1\/code\/(?:channels\/chan_[A-Za-z0-9_-]{8,96}\/messages\/stream|sessions\/watch|sessions\/(?:cse|session)_[A-Za-z0-9_-]{8,96}\/events\/stream)$)/i.test(record.path);
}

function isSnapshotRequest(record, site = "chatgpt") {
  if (isConversationCatalog(record, site) || isAccountCapture(record, site)) return true;
  if (site === "gemini") {
    return record.method === "POST" && GEMINI_BATCH_PATH.test(record.path) &&
      String(record.query?.rpcids || "").split(",").includes("hNvQHb");
  }
  if (site === "claude") {
    if (record.method === "CACHE" || (record.method === "GET" && /\/chat_conversations\/[0-9a-f-]{36}$/i.test(record.path))) return true;
    return CLAUDE_DUET_PATH.test(record.path) && !isStreamCapture(record, site);
  }
  if (record.method === "WS") return true;
  if (DOTS_ROOM_PATH.test(record.path)) return !isStreamCapture(record, site);
  if (DOTS_DM_PATH.test(record.path) || DOTS_TBO_PATH.test(record.path) || AUTOMATIONS_PATH.test(record.path)) return true;
  return record.method === "GET" && /^\/backend-api\/conversations?\/[0-9a-f-]{36}(?:\/messages)?$/i.test(record.path);
}

function validDotsRecord(dots, record) {
  const sub = dots[6] || "";
  if (record.dotsPage !== undefined && (typeof record.dotsPage !== "string" || !record.dotsPage.startsWith("/") || record.dotsPage.length > 256)) return false;
  if (!sub) return record.method === "GET";
  if (sub === "messages") return ["GET", "POST"].includes(record.method);
  if (sub === "live" || sub === "journal/catch-up") return record.method === "POST";
  if (sub.startsWith("activity/topics")) return ["GET", "POST"].includes(record.method);
  if (sub === "ws" || sub === "live/ws") return record.method === "WS";
  return false;
}

function resolveAccountFromStore(site, record, store) {
  const raw = record?.account && typeof record.account === "object" ? record.account : {};
  if (site === "gemini") {
    const gaiaId = typeof raw.gaiaId === "string" && /^\d{10,30}$/.test(raw.gaiaId) ? raw.gaiaId : null;
    const pathAuth = typeof record?.path === "string" ? record.path.match(/^\/u\/(\d{1,2})\//)?.[1] : null;
    const authUser = (typeof raw.authUser === "string" && /^\d{1,2}$/.test(raw.authUser) ? raw.authUser : null) ?? pathAuth;
    const known = (gaiaId && store?.byScope?.[gaiaId]) ||
      (authUser !== null && store?.byScope?.[`u/${authUser}`]) ||
      (gaiaId || authUser !== null ? {} : (store?.default || {}));
    return recognizableAccount("gemini", { ...raw, ...(authUser !== null ? { authUser } : {}) }, known);
  }
  const scopeId = site === "claude" ? (record?.organizationId || raw.organizationId) : raw.workspaceId;
  const known = (scopeId && store?.byScope?.[scopeId]) || store?.default || {};
  return recognizableAccount(site, raw, known);
}

async function mergeAccountStore(root, site, payload) {
  const key = `${site}Accounts`;
  const { [key]: existing } = await chrome.storage.local.get(key);
  const store = existing && typeof existing === "object"
    ? { default: existing.default || null, byScope: { ...(existing.byScope || {}) }, byAccount: { ...(existing.byAccount || {}) } }
    : { default: null, byScope: {}, byAccount: {} };
  const before = JSON.stringify(store);
  const rawAcct = payload?.account && typeof payload.account === "object" ? payload.account : {};
  const scopes = Array.isArray(payload?.scopes) ? payload.scopes : [];
  const now = Date.now();

  if (site === "gemini") {
    const gaiaId = typeof rawAcct.gaiaId === "string" && /^\d{10,30}$/.test(rawAcct.gaiaId) ? rawAcct.gaiaId : null;
    const authUser = typeof rawAcct.authUser === "string" && /^\d{1,2}$/.test(rawAcct.authUser) ? rawAcct.authUser : null;
    const known = (gaiaId && store.byScope[gaiaId]) || (authUser !== null && store.byScope[`u/${authUser}`]) || {};
    const primary = recognizableAccount("gemini", rawAcct, known);
    if (primary) {
      if (!store.default || store.default.authUser === primary.authUser || store.default.gaiaId === primary.gaiaId) {
        store.default = primary;
      }
      if (primary.gaiaId) store.byScope[primary.gaiaId] = primary;
      if (primary.authUser !== undefined) store.byScope[`u/${primary.authUser}`] = primary;
      store.byAccount[primary.id] = { ...primary, updatedAt: now };
    }
    if (JSON.stringify(store) !== before) {
      await chrome.storage.local.set({ [key]: store });
      if (root && Object.keys(store.byAccount).length > 0) {
        await writeText(root, "accounts.json", JSON.stringify({ format: 1, site, accounts: store.byAccount, updatedAt: now }));
      }
    }
    return store;
  }

  for (const scope of scopes) {
    if (!scope || typeof scope !== "object") continue;
    const scopeId = site === "claude" ? scope.organizationId : scope.workspaceId;
    if (typeof scopeId !== "string" || !UUID.test(scopeId)) continue;
    const merged = recognizableAccount(site, { ...rawAcct, ...scope }, store.byScope[scopeId] || store.default || {});
    if (merged) {
      store.byScope[scopeId] = merged;
      store.byAccount[merged.id] = { ...merged, updatedAt: store.byAccount[merged.id]?.updatedAt ?? now };
    } else {
      store.byScope[scopeId] = { ...(store.byScope[scopeId] || {}), ...scope };
    }
  }
  const primaryScope = site === "claude" ? rawAcct.organizationId : rawAcct.workspaceId;
  const primary = recognizableAccount(site, rawAcct, (primaryScope && store.byScope[primaryScope]) || store.default || {});
  if (primary) {
    store.default = primary;
    if (primaryScope && UUID.test(primaryScope)) store.byScope[primaryScope] = primary;
    store.byAccount[primary.id] = { ...primary, updatedAt: now };
    for (const [scopeId, item] of Object.entries(store.byScope)) {
      const enriched = recognizableAccount(site, { ...primary, ...item }, item);
      if (enriched) {
        store.byScope[scopeId] = enriched;
        store.byAccount[enriched.id] = { ...enriched, updatedAt: store.byAccount[enriched.id]?.updatedAt ?? now };
      }
    }
  }
  if (JSON.stringify(store) !== before) {
    await chrome.storage.local.set({ [key]: store });
    if (root && Object.keys(store.byAccount).length > 0) {
      await writeText(root, "accounts.json", JSON.stringify({ format: 1, site, accounts: store.byAccount, updatedAt: now }));
    }
  }
  return store;
}

async function receiveChatgptCapture(record, sender, site = "chatgpt") {
  const { [`${site}BackupEnabled`]: chatgptBackupEnabled, [`${site}Accounts`]: accountStore } = await chrome.storage.local.get([
    `${site}BackupEnabled`,
    `${site}Accounts`,
  ]);
  if (!chatgptBackupEnabled) throw new Error(`${site} backup is disabled.`);
  // The MAIN world and its messages can be forged by the host page. Constrain paths,
  // filenames, sizes and native IDs here; no page message ever grants a new capability.
  const dots = site === "chatgpt" && typeof record?.path === "string" && DOTS_ROOM_PATH.exec(record.path);
  const allowedMethods = ["GET", "POST", "PATCH", "DELETE", "PUT", "ACCOUNT", ...(site === "claude" ? ["CACHE"] : ["WS"])];
  const validMethodRoute = record && typeof record.path === "string" && allowedMethods.includes(record.method) && (
    record.method === "ACCOUNT" ? record.path === `/local/${site}-account` :
    record.method === "WS" ? site === "chatgpt" && /\/ws$/i.test(record.path) && (Boolean(dots) || AUTOMATIONS_PATH.test(record.path)) :
    dots ? validDotsRecord(dots, record) :
    BACKUP_SITES[site].route.test(record.path)
  );
  if (!record || typeof record.captureId !== "string" || !UUID.test(record.captureId) ||
    !Number.isInteger(record.index) || record.index < 0 || record.index > 4096 ||
    !["start", "headers", "chunk", "diagnostic", "end"].includes(record.kind) || !Number.isFinite(record.startedAt) ||
    !validMethodRoute ||
    JSON.stringify(record).length > 256 * 1024 || (record.kind === "chunk" && (typeof record.text !== "string" || record.text.length > 128 * 1024))) {
    throw new Error(`Invalid ${site} capture record.`);
  }
  if (site === "claude") {
    const org = record.path.match(/^\/(?:api\/organizations|local\/claude-conversation-store\/trees|edge-api\/bootstrap)\/([0-9a-f-]{36})\//i)?.[1];
    if (org && !UUID.test(org)) throw new Error("Invalid Claude organization ID.");
    if (record.method === "CACHE" && (!org || !record.path.startsWith("/local/claude-conversation-store/trees/"))) throw new Error("Invalid Claude cache capture.");
    record = { ...record, organizationId: org || (UUID.test(record.organizationId || "") ? record.organizationId : null) };
  }
  const resolvedAccount = resolveAccountFromStore(site, record, accountStore);
  if (resolvedAccount) {
    record = { ...record, accountId: resolvedAccount.id, account: resolvedAccount };
  }
  // Incorporate the tab into the queue identity so a page cannot collide across tabs.
  // Order account metadata ("00:") and room/profile speaker metadata ("0:") ahead of messages and tasks.
  const priority = isAccountCapture(record, site)
    ? "00:"
    : (dots && !dots[6]) || DOTS_DM_PATH.test(record.path) || (site === "chatgpt" && record.method === "GET" && /^\/backend-api\/tbo(?:\/[^/]+)?$/i.test(record.path))
      ? "0:"
      : "";
  const key = `${site}-pending:${priority}${sender.tab.id}:${record.captureId}:${String(record.index).padStart(5, "0")}`;
  try {
    await chrome.storage.local.set({ [key]: { ...record, tabId: sender.tab.id, receivedAt: Date.now() }, [`${site}LastObservedAt`]: Date.now() });
    if (record.kind === "start") {
      const { [`${site}BackupError`]: error } = await chrome.storage.local.get(`${site}BackupError`);
      if (error?.requiresReload && error.tabId === sender.tab.id && record.startedAt > error.at) await chrome.storage.local.set({ [`${site}BackupError`]: null });
    }
  } catch (error) {
    await backupError(error, {}, site).catch(() => {});
    throw error;
  }
  // Acknowledge durable browser storage first; disk availability never backpressures ChatGPT.
  void serialBackup(() => flushChatgptCaptures(false, site)).catch((error) => backupError(error, {}, site));
  return {};
}

function parseSseJsonBlocks(text) {
  const out = [];
  for (const block of String(text || "").split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, ""));
    if (!lines.length) continue;
    const body = lines.join("\n").trim();
    if (!body || body === "[DONE]") continue;
    try { out.push(JSON.parse(body)); } catch { /* Ignore non-JSON frames. */ }
  }
  return out;
}

async function updateAdditiveCatalog(dir, entries, accountId = null) {
  if (!entries.length) return;
  let catalog = {};
  try {
    const raw = await readText(dir, "catalog.json");
    if (raw) catalog = JSON.parse(raw);
  } catch { catalog = {}; }
  let changed = false;
  for (const item of entries) {
    const { id, updateTime, title, ...rest } = item || {};
    if (typeof id !== "string" || !SAFE_ENTITY_ID.test(id)) continue;
    const old = catalog[id] && typeof catalog[id] === "object" ? catalog[id] : {};
    const oldTime = Number.isFinite(old.updateTime) ? old.updateTime : -Infinity;
    const hasTime = Number.isFinite(updateTime);
    if (hasTime && updateTime < oldTime) continue;
    const next = {
      ...old,
      ...(hasTime ? { updateTime } : {}),
      title: typeof title === "string" && title.trim() ? title : (old.title ?? null),
      ...rest,
      ...((accountId || old.accountId) ? { accountId: accountId || old.accountId } : {}),
    };
    if (JSON.stringify(next) !== JSON.stringify(old)) {
      catalog[id] = next;
      changed = true;
    }
  }
  if (changed) await writeText(dir, "catalog.json", JSON.stringify(catalog));
}

async function saveEntity(dir, kind, value, expectedId, capture, site, { statePrefix = "", stateKind = "aux", rawOverride = null, extraMeta = null } = {}) {
  const info = entitySnapshot(kind, value, expectedId, capture.query);
  if (!info) return false;
  const raw = rawOverride ?? JSON.stringify(value);
  await saveChatgptSnapshot(dir, raw, info, capture, site, {
    classify: (cur, id, meta) => entitySnapshot(kind, cur, id, meta?.query),
    promote: entityPromotion,
    statePrefix,
    stateKind,
    extraMeta,
  });
  return true;
}

async function saveDotsRoomInfo(roomUuid, rawValue, extraFields = {}) {
  const key = `chatgpt-dots-room:${roomUuid}`;
  const { [key]: existing } = await chrome.storage.local.get(key);
  const next = dotsRoomInfo(rawValue, roomUuid, existing);
  if (next) {
    const merged = { ...(existing || {}), ...next, ...extraFields };
    await chrome.storage.local.set({ [key]: merged });
    return merged;
  }
  if (existing && Object.keys(extraFields).length) {
    const merged = { ...existing, ...extraFields };
    await chrome.storage.local.set({ [key]: merged });
    return merged;
  }
  return existing || null;
}

async function applyLiveDotsRoomMessage(root, roomUuid, rawEvent, capture, accountId) {
  const key = `chatgpt-dots-room:${roomUuid}`;
  const { [key]: room } = await chrome.storage.local.get(key);
  if (!room) return false;
  let current = null;
  try {
    const currentText = await readText(root, `${roomUuid}.json`);
    if (currentText) current = JSON.parse(currentText);
  } catch { return false; }
  const updated = applyDotsMessage(current, rawEvent, room, roomUuid, capture.dotsPage, accountId);
  if (!updated) return false;
  const raw = JSON.stringify(updated);
  const info = chatgptSnapshot(updated, roomUuid, false);
  if (!info) return false;
  await saveChatgptSnapshot(root, raw, info, capture, "chatgpt");
  return true;
}

async function applyLiveDuetChannelMessages(duetRoot, chanId, candidates, capture, orgPrefix) {
  const channelsDir = await duetRoot.getDirectoryHandle("channels", { create: true });
  let current = null;
  try {
    const currentText = await readText(channelsDir, `${chanId}.json`);
    if (currentText) current = JSON.parse(currentText);
  } catch { return false; }
  let updated = current;
  let applied = false;
  for (const msg of candidates) {
    const next = applyDuetMessage(updated, msg, chanId);
    if (next) {
      updated = next;
      applied = true;
    }
  }
  if (!applied || !updated) return false;
  return saveEntity(channelsDir, "duet-channel", updated, chanId, { ...capture, query: {} }, "claude", {
    statePrefix: `${orgPrefix}duet-channel:`,
    stateKind: "conversation",
  });
}

async function handleDotsAndTasksCapture(root, value, raw, capture, accountId) {
  const dots = DOTS_ROOM_PATH.exec(capture.path);
  if (dots) {
    const roomUuid = dots.slice(1, 6).join("-").toLowerCase();
    const sub = dots[6] || "";
    if (!sub && capture.method === "GET") {
      const room = await saveDotsRoomInfo(roomUuid, value);
      if (!room) return { handled: true, archiveEvent: false };
      return { handled: true, archiveEvent: false };
    }
    if (sub === "messages" && capture.method === "POST") {
      await applyLiveDotsRoomMessage(root, roomUuid, value, capture, accountId);
      return { handled: true, archiveEvent: true };
    }
    if (sub === "ws" && capture.method === "WS") {
      const evType = value?.type;
      if (evType === "calpico-room-update" && value.payload?.room) {
        await saveDotsRoomInfo(roomUuid, value.payload.room);
      } else if (["calpico-message-add", "calpico-message-update", "calpico-message-activity-topics-updated"].includes(evType)) {
        await applyLiveDotsRoomMessage(root, roomUuid, value, capture, accountId);
      }
      return { handled: true, archiveEvent: true };
    }
    if (sub === "live/ws" && capture.method === "WS") {
      const dotsDir = await root.getDirectoryHandle("dots", { create: true });
      const roomsDir = await dotsDir.getDirectoryHandle("rooms", { create: true });
      await saveEntity(roomsDir, "dot-room-live", value, `${roomUuid}-live`, capture, "chatgpt", { statePrefix: "dots-live:", stateKind: "aux", rawOverride: raw });
      return { handled: true, archiveEvent: true };
    }
    if (sub.startsWith("activity/topics") && capture.method === "GET") {
      const topicId = dots[7] || capture.query?.topic_id || "all";
      const dotsDir = await root.getDirectoryHandle("dots", { create: true });
      const topicsDir = await dotsDir.getDirectoryHandle("topics", { create: true });
      const ok = await saveEntity(topicsDir, "dot-topic-messages", value, `${topicId}-messages`, capture, "chatgpt", { statePrefix: "dot-topic-msg:", stateKind: "aux", rawOverride: raw });
      return { handled: ok, archiveEvent: !ok };
    }
    return { handled: true, archiveEvent: true };
  }

  if (DOTS_DM_PATH.test(capture.path)) {
    const roomObj = value?.room ?? value;
    const roomUuid = hexToUuid(roomObj?.id);
    if (roomUuid) await saveDotsRoomInfo(roomUuid, roomObj);
    return { handled: true, archiveEvent: true };
  }

  const tbo = DOTS_TBO_PATH.exec(capture.path);
  if (tbo) {
    const dotsDir = await root.getDirectoryHandle("dots", { create: true });
    const tboId = tbo[2];
    const sub = tbo[3] || "";
    const syncDotProfile = async (dot, rawProfile = null) => {
      if (!dot || typeof dot?.id !== "string" || !SAFE_ENTITY_ID.test(dot.id)) return false;
      const roomUuid = hexToUuid(dot.messaging_room_id);
      if (roomUuid) {
        await saveDotsRoomInfo(roomUuid, null, {
          ...(typeof dot.display_name === "string" && dot.display_name.trim() ? { assistant_name: dot.display_name.trim() } : {}),
          aeon_id: dot.id,
        });
      }
      const snap = entitySnapshot("dot-profile", dot, dot.id);
      if (snap) {
        await updateAdditiveCatalog(dotsDir, [{
          id: dot.id,
          title: dot.display_name ?? dot.name ?? null,
          updateTime: snap.updateTime,
          ...(roomUuid ? { roomId: roomUuid } : {}),
        }], accountId);
      }
      return saveEntity(dotsDir, "dot-profile", dot, dot.id, capture, "chatgpt", { statePrefix: "dot:", stateKind: "aux", rawOverride: rawProfile });
    };

    if (!sub && capture.method === "GET") {
      if (Array.isArray(value?.items)) {
        for (const dot of value.items) await syncDotProfile(dot);
        return { handled: true, archiveEvent: false };
      }
      if (typeof value?.id === "string") {
        const ok = await syncDotProfile(value, raw);
        return { handled: ok, archiveEvent: !ok };
      }
    }
    if (sub === "threads" && tboId && capture.method === "GET") {
      const ok = await saveEntity(dotsDir, "dot-threads", value, `${tboId}-threads`, capture, "chatgpt", { statePrefix: "dot-threads:", stateKind: "aux", rawOverride: raw });
      return { handled: ok, archiveEvent: !ok };
    }
    if (sub === "activity/header" && tboId && capture.method === "GET") {
      const topicsDir = await dotsDir.getDirectoryHandle("topics", { create: true });
      const ok = await saveEntity(topicsDir, "dot-activity-header", value, `${tboId}-header`, capture, "chatgpt", { statePrefix: "dot-header:", stateKind: "aux", rawOverride: raw });
      return { handled: ok, archiveEvent: !ok };
    }
    if (sub.startsWith("activity/topics") && tboId) {
      const topicsDir = await dotsDir.getDirectoryHandle("topics", { create: true });
      const topicId = tbo[4];
      const topicLeaf = tbo[5] || "";
      if (!topicId && capture.method === "GET") {
        const list = value?.data ?? value?.items;
        if (!Array.isArray(list)) return { handled: false, archiveEvent: true };
        const entries = [];
        for (const topic of list) {
          if (typeof topic?.id !== "string" || !SAFE_ENTITY_ID.test(topic.id)) continue;
          const snap = entitySnapshot("dot-topic", { ...topic, _listSummary: true }, topic.id);
          if (snap) {
            entries.push({
              id: topic.id,
              title: topic.title ?? null,
              status: topic.status ?? null,
              dotId: tboId,
              ...(topic.automation_id ? { automationId: topic.automation_id } : {}),
              updateTime: snap.updateTime,
            });
          }
          await saveEntity(topicsDir, "dot-topic", { ...topic, _listSummary: true }, topic.id, capture, "chatgpt", { statePrefix: "dot-topic:", stateKind: "task" });
        }
        await updateAdditiveCatalog(topicsDir, entries, accountId);
        return { handled: true, archiveEvent: false };
      }
      if (topicId && !topicLeaf && capture.method === "GET") {
        const snap = entitySnapshot("dot-topic", value, topicId, capture.query);
        if (snap) {
          await updateAdditiveCatalog(topicsDir, [{
            id: topicId, title: value.title ?? null, status: value.status ?? null, dotId: tboId,
            ...(value.automation_id ? { automationId: value.automation_id } : {}), updateTime: snap.updateTime,
          }], accountId);
        }
        const ok = await saveEntity(topicsDir, "dot-topic", value, topicId, capture, "chatgpt", { statePrefix: "dot-topic:", stateKind: "task", rawOverride: raw });
        return { handled: ok, archiveEvent: !ok };
      }
      if (topicId && topicLeaf === "items" && capture.method === "GET") {
        if (value?.topic?.id === topicId) {
          const topicPayload = !value.next_cursor && value.refreshFailed !== true ? value.topic : { ...value.topic, _listSummary: true };
          const tSnap = entitySnapshot("dot-topic", topicPayload, topicId, capture.query);
          if (tSnap) {
            await updateAdditiveCatalog(topicsDir, [{
              id: topicId, title: value.topic.title ?? null, status: value.topic.status ?? null, dotId: tboId,
              ...(value.topic.automation_id ? { automationId: value.topic.automation_id } : {}), updateTime: tSnap.updateTime,
            }], accountId);
          }
          await saveEntity(topicsDir, "dot-topic", topicPayload, topicId, capture, "chatgpt", { statePrefix: "dot-topic:", stateKind: "task" });
        }
        const ok = await saveEntity(topicsDir, "dot-topic-items", value, `${topicId}-items`, capture, "chatgpt", { statePrefix: "dot-topic-items:", stateKind: "aux", rawOverride: raw });
        return { handled: ok, archiveEvent: !ok };
      }
      return { handled: true, archiveEvent: true };
    }
    if (sub.startsWith("automations")) {
      return handleAutomationsValue(root, value, raw, capture, accountId);
    }
    if (capture.method !== "GET" && typeof value?.id === "string") await syncDotProfile(value);
    return { handled: true, archiveEvent: capture.method !== "GET" };
  }

  if (AUTOMATIONS_PATH.test(capture.path)) {
    return handleAutomationsValue(root, value, raw, capture, accountId);
  }
  return { handled: false, archiveEvent: false };
}

async function handleAutomationsValue(root, value, raw, capture, accountId) {
  if (capture.method === "WS") return { handled: true, archiveEvent: true };
  const tasksDir = await root.getDirectoryHandle("tasks", { create: true });
  const list = value?.items ?? value?.automations ?? value?.data ?? (Array.isArray(value) ? value : null);
  const saveOne = async (item, rawItem = null) => {
    const task = item?.automation && typeof item.automation === "object" ? item.automation : item;
    if (typeof task?.id !== "string" || !SAFE_ENTITY_ID.test(task.id)) return false;
    const snap = entitySnapshot("chatgpt-task", item, task.id, capture.query);
    if (!snap) return false;
    await updateAdditiveCatalog(tasksDir, [{
      id: task.id,
      title: task.title ?? task.name ?? null,
      enabled: task.is_enabled ?? task.enabled ?? null,
      updateTime: snap.updateTime,
    }], accountId);
    return saveEntity(tasksDir, "chatgpt-task", item, task.id, capture, "chatgpt", { statePrefix: "task:", stateKind: "task", rawOverride: rawItem });
  };
  if (Array.isArray(list)) {
    for (const item of list) await saveOne(item);
    return { handled: true, archiveEvent: capture.method !== "GET" && !capture.path.endsWith("/query") };
  }
  const ok = await saveOne(value, raw);
  return { handled: ok || capture.method !== "GET", archiveEvent: capture.method !== "GET" || !ok };
}

async function handleClaudeDuetCapture(getScopedRoot, value, raw, capture, accountId, orgPrefix) {
  const m = CLAUDE_DUET_PATH.exec(capture.path);
  if (!m) return { handled: false, archiveEvent: false };

  // request-cards:list — suppress empty idle polls without creating directories, persist non-empty pending cards
  if (m[2] === "request-cards:list") {
    if (!Array.isArray(value?.entries)) return { handled: false, archiveEvent: true };
    if (value.entries.length === 0) return { handled: true, archiveEvent: false };
    const duetRoot = await (await getScopedRoot()).getDirectoryHandle("duet", { create: true });
    const tasksDir = await duetRoot.getDirectoryHandle("tasks", { create: true });
    const ok = await saveEntity(tasksDir, "duet-request-cards", value, "request-cards", capture, "claude", {
      statePrefix: `${orgPrefix}duet-cards:`, stateKind: "aux", rawOverride: raw,
    });
    return { handled: ok, archiveEvent: !ok };
  }

  const duetRoot = await (await getScopedRoot()).getDirectoryHandle("duet", { create: true });

  // aibo/project -> channel metadata + optional initial timeline
  if (m[1] === "project") {
    const channelsDir = await duetRoot.getDirectoryHandle("channels", { create: true });
    let ok = false;
    if (typeof value?.channel?.id === "string" && SAFE_ENTITY_ID.test(value.channel.id)) {
      const ch = value.channel;
      const mSnap = entitySnapshot("duet-channel-meta", ch, `${ch.id}-meta`);
      if (mSnap) {
        await updateAdditiveCatalog(channelsDir, [{ id: ch.id, title: ch.name ?? ch.title ?? null, updateTime: mSnap.updateTime }], accountId);
        ok = await saveEntity(channelsDir, "duet-channel-meta", ch, `${ch.id}-meta`, capture, "claude", { statePrefix: `${orgPrefix}duet-chan-meta:`, stateKind: "aux" });
      }
      if (value.timeline && Array.isArray(value.timeline.data)) {
        ok = (await saveEntity(channelsDir, "duet-channel", value.timeline, ch.id, capture, "claude", {
          statePrefix: `${orgPrefix}duet-channel:`, stateKind: "conversation",
        })) || ok;
      }
    }
    return { handled: ok, archiveEvent: !ok };
  }

  // aibo/channels/<chan>/tasks or new-project-card:answer
  if (m[3]) {
    const chanId = m[3];
    if (m[4] === "tasks" && capture.method === "GET") {
      if (!Array.isArray(value?.tasks)) return { handled: false, archiveEvent: true };
      const tasksDir = await duetRoot.getDirectoryHandle("tasks", { create: true });
      await saveEntity(tasksDir, "duet-tasks-board", value, `${chanId}-tasks`, capture, "claude", {
        statePrefix: `${orgPrefix}duet-board:`, stateKind: "aux", rawOverride: raw,
      });
      const entries = [];
      for (const task of value.tasks) {
        if (typeof task?.id !== "string" || !SAFE_ENTITY_ID.test(task.id)) continue;
        const snap = entitySnapshot("duet-task", task, task.id, capture.query);
        if (snap) {
          entries.push({
            id: task.id,
            title: task.data?.title ?? task.card?.title ?? null,
            section: task.data?.section ?? null,
            done: Boolean(task.data?.done),
            channelId: chanId,
            ...(task.data?.threadRootId ? { threadRootId: task.data.threadRootId } : {}),
            ...(task.thread_own_session_id || task.data?.threadOwnSessionId ? { sessionId: task.thread_own_session_id || task.data.threadOwnSessionId } : {}),
            updateTime: snap.updateTime,
          });
        }
        await saveEntity(tasksDir, "duet-task", task, task.id, capture, "claude", {
          statePrefix: `${orgPrefix}duet-task:`, stateKind: "task", extraMeta: { channelId: chanId },
        });
      }
      await updateAdditiveCatalog(tasksDir, entries, accountId);
      return { handled: true, archiveEvent: false };
    }
    return { handled: true, archiveEvent: true };
  }

  // /v1/code/channels*
  if (capture.path === "/v1/code/channels" && capture.method === "GET") {
    const list = value?.data ?? (Array.isArray(value) ? value : null);
    if (!Array.isArray(list)) return { handled: false, archiveEvent: true };
    const channelsDir = await duetRoot.getDirectoryHandle("channels", { create: true });
    const entries = [];
    for (const ch of list) {
      if (typeof ch?.id !== "string" || !SAFE_ENTITY_ID.test(ch.id)) continue;
      const snap = entitySnapshot("duet-channel-meta", { ...ch, _listSummary: true }, `${ch.id}-meta`);
      if (snap) entries.push({ id: ch.id, title: ch.name ?? ch.title ?? null, updateTime: snap.updateTime });
      await saveEntity(channelsDir, "duet-channel-meta", { ...ch, _listSummary: true }, `${ch.id}-meta`, capture, "claude", { statePrefix: `${orgPrefix}duet-chan-meta:`, stateKind: "aux" });
    }
    await updateAdditiveCatalog(channelsDir, entries, accountId);
    return { handled: true, archiveEvent: false };
  }
  if (m[5]) {
    const chanId = m[5];
    const sub = m[6] || "";
    const channelsDir = await duetRoot.getDirectoryHandle("channels", { create: true });
    if (!sub && capture.method === "GET") {
      const ch = value?.channel ?? value;
      const snap = entitySnapshot("duet-channel-meta", value, `${chanId}-meta`);
      if (snap) await updateAdditiveCatalog(channelsDir, [{ id: chanId, title: ch?.name ?? ch?.title ?? null, updateTime: snap.updateTime }], accountId);
      const ok = await saveEntity(channelsDir, "duet-channel-meta", value, `${chanId}-meta`, capture, "claude", { statePrefix: `${orgPrefix}duet-chan-meta:`, stateKind: "aux", rawOverride: raw });
      return { handled: ok, archiveEvent: !ok };
    }
    if (sub === "timeline" && capture.method === "GET") {
      const ok = await saveEntity(channelsDir, "duet-channel", value, chanId, capture, "claude", {
        statePrefix: `${orgPrefix}duet-channel:`, stateKind: "conversation", rawOverride: raw,
      });
      return { handled: ok, archiveEvent: !ok };
    }
    if (sub === "artifacts" && capture.method === "GET") {
      const ok = await saveEntity(channelsDir, "duet-channel-artifacts", value, `${chanId}-artifacts`, capture, "claude", {
        statePrefix: `${orgPrefix}duet-artifacts:`, stateKind: "aux", rawOverride: raw,
      });
      return { handled: ok, archiveEvent: !ok };
    }
    if (sub.startsWith("threads") && capture.method === "GET" && m[7]) {
      const threadId = m[7];
      const threadsDir = await duetRoot.getDirectoryHandle("threads", { create: true });
      let taskId = null;
      const rootBody = value?.data?.[0]?.body;
      if (typeof rootBody === "string" && rootBody.startsWith("{")) {
        try {
          const parsed = JSON.parse(rootBody);
          if (typeof parsed?.task_id === "string" && SAFE_ENTITY_ID.test(parsed.task_id)) taskId = parsed.task_id;
        } catch { /* Thread root may be plain JSON text. */ }
      }
      const ok = await saveEntity(threadsDir, "duet-thread", value, threadId, capture, "claude", {
        statePrefix: `${orgPrefix}duet-thread:`,
        stateKind: taskId ? "aux" : "conversation",
        rawOverride: raw,
        extraMeta: { channelId: chanId, ...(taskId ? { taskId } : {}) },
      });
      return { handled: ok, archiveEvent: !ok };
    }
    if (sub.startsWith("messages")) {
      const candidate = value?.message ?? value;
      if (candidate && typeof candidate.id === "string") {
        await applyLiveDuetChannelMessages(duetRoot, chanId, [candidate], capture, orgPrefix);
      }
      return { handled: true, archiveEvent: true };
    }
    return { handled: true, archiveEvent: true };
  }

  // /v1/code/sessions*
  if (capture.path.startsWith("/v1/code/sessions")) {
    const sessionsDir = await duetRoot.getDirectoryHandle("sessions", { create: true });
    const sessionId = m[12];
    const sub = m[13] || "";
    const saveSessionItem = async (item, summary = false, rawItem = null) => {
      const shape = item?.response_shape && typeof item.response_shape === "object" ? item.response_shape : item;
      const id = shape?.id;
      if (typeof id !== "string" || !SAFE_ENTITY_ID.test(id)) return false;
      const payload = summary ? { ...shape, _listSummary: true } : item;
      const snap = entitySnapshot("duet-session", payload, id, capture.query);
      if (snap) {
        await updateAdditiveCatalog(sessionsDir, [{
          id,
          title: shape.title ?? null,
          status: shape.status ?? null,
          updateTime: snap.updateTime,
        }], accountId);
      }
      return saveEntity(sessionsDir, "duet-session", payload, id, capture, "claude", {
        statePrefix: `${orgPrefix}duet-session:`, stateKind: "aux", rawOverride: summary ? null : rawItem,
      });
    };
    if (!sessionId) {
      const list = value?.data ?? value?.sessions ?? (Array.isArray(value) ? value : null);
      if (Array.isArray(list)) {
        for (const s of list) await saveSessionItem(s, true);
        return { handled: true, archiveEvent: false };
      }
      const ok = await saveSessionItem(value, false, raw);
      return { handled: ok, archiveEvent: !ok };
    }
    if (!sub && capture.method === "GET") {
      const ok = await saveSessionItem(value, false, raw);
      return { handled: ok, archiveEvent: !ok };
    }
    if (sub === "events" && capture.method === "GET") {
      const ok = await saveEntity(sessionsDir, "duet-session-events", value, `${sessionId}-events`, capture, "claude", {
        statePrefix: `${orgPrefix}duet-session-events:`, stateKind: "aux", rawOverride: raw,
      });
      return { handled: ok, archiveEvent: !ok };
    }
    return { handled: true, archiveEvent: true };
  }

  // /v1/code/triggers*
  if (capture.path.startsWith("/v1/code/triggers")) {
    const triggersDir = await duetRoot.getDirectoryHandle("triggers", { create: true });
    const saveTriggerItem = async (trig, rawItem = null) => {
      if (typeof trig?.id !== "string" || !SAFE_ENTITY_ID.test(trig.id)) return false;
      const snap = entitySnapshot("duet-trigger", trig, trig.id, capture.query);
      if (snap) {
        await updateAdditiveCatalog(triggersDir, [{
          id: trig.id,
          title: trig.name ?? trig.title ?? null,
          enabled: trig.enabled ?? null,
          lastRunStatus: trig.last_run?.status ?? trig.last_run?.state ?? null,
          updateTime: snap.updateTime,
        }], accountId);
      }
      return saveEntity(triggersDir, "duet-trigger", trig, trig.id, capture, "claude", {
        statePrefix: `${orgPrefix}duet-trigger:`, stateKind: "task", rawOverride: rawItem,
      });
    };
    const list = value?.data ?? value?.triggers ?? (Array.isArray(value) ? value : null);
    if (Array.isArray(list)) {
      for (const trig of list) await saveTriggerItem(trig);
      return { handled: true, archiveEvent: capture.method !== "GET" };
    }
    const ok = await saveTriggerItem(value?.trigger ?? value, raw);
    return { handled: ok || capture.method !== "GET", archiveEvent: capture.method !== "GET" || !ok };
  }

  return { handled: false, archiveEvent: true };
}

async function flushChatgptCaptures(includeUnfinished = false, site = "chatgpt") {
  const allKeys = await chrome.storage.local.getKeys();
  const keys = allKeys.filter((key) => key.startsWith(`${site}-pending:`));
  const diagnostics = allKeys.filter((key) => key.startsWith(`${site}-diagnostic:`));
  if (!keys.length && !diagnostics.length) return { pending: 0 };
  const directory = await connectedDirectory();
  const root = await directory.getDirectoryHandle(`${site}-raw`, { create: true });
  if (diagnostics.length) {
    const folder = await root.getDirectoryHandle("diagnostics", { create: true });
    const records = await chrome.storage.local.get(diagnostics);
    for (const key of diagnostics) {
      await writeText(folder, `${key.slice(`${site}-diagnostic:`.length)}.json`, JSON.stringify(records[key]));
      await chrome.storage.local.remove(key);
    }
  }
  let { [`${site}Accounts`]: accountStore } = await chrome.storage.local.get(`${site}Accounts`);
  const groups = Map.groupBy(keys.sort(), (key) => key.slice(0, key.lastIndexOf(":")));
  for (const group of groups.values()) {
    // Do not re-read a growing JSON snapshot for every fragment (quadratic copying).
    const lastKey = group.at(-1);
    const { [lastKey]: tail } = await chrome.storage.local.get(lastKey);
    if ((isSnapshotRequest(tail, site) || isRenameRoute(tail, site)) && tail.kind !== "end" && !includeUnfinished) continue;
    const stored = await chrome.storage.local.get(group);
    const records = group.map((key) => stored[key]);
    const first = records[0];
    const end = records.find((r) => r.kind === "end");
    const contiguous = records[0].index === 0 && records.every((r, index) => r.index === index);
    if ((isSnapshotRequest(first, site) || isRenameRoute(first, site)) && (!end || !contiguous) && !includeUnfinished) continue;

    if (first.account && typeof first.account === "object") {
      accountStore = await mergeAccountStore(root, site, { account: first.account });
    }
    if (isAccountCapture(first, site)) {
      if (end?.complete && contiguous && records.some((r) => r.kind === "headers" && r.status === 200)) {
        try {
          const payload = JSON.parse(records.filter((r) => r.kind === "chunk").map((r) => r.text).join(""));
          accountStore = await mergeAccountStore(root, site, payload);
        } catch { /* Ignore malformed account metadata projection. */ }
      }
      await chrome.storage.local.remove(group);
      continue;
    }

    const accountInfo = resolveAccountFromStore(site, first, accountStore);
    const accountId = accountInfo?.id ?? first.accountId ?? null;
    const effectiveOrgId = site === "claude"
      ? (first.organizationId || (CLAUDE_DUET_PATH.test(first.path) ? accountInfo?.organizationId || null : null))
      : null;
    const getScopedRoot = () => site === "claude" && effectiveOrgId
      ? root.getDirectoryHandle(effectiveOrgId, { create: true })
      : Promise.resolve(root);
    const captureMeta = {
      ...first,
      ...(effectiveOrgId ? { organizationId: effectiveOrgId } : {}),
      ...(accountId ? { accountId } : {}),
      ...(accountInfo ? { account: accountInfo } : {}),
      ...(end?.finishedAt !== undefined ? { finishedAt: end.finishedAt } : { finishedAt: Date.now() }),
    };

    if (isConversationCatalog(first, site)) {
      if (end?.complete && contiguous && records.some((r) => r.kind === "headers" && r.status === 200)) {
        let entries;
        try { entries = JSON.parse(records.filter((r) => r.kind === "chunk").map((r) => r.text).join("")); }
        catch { entries = []; }
        const targetRoot = await getScopedRoot();
        const previous = await readText(targetRoot, "catalog.json");
        const catalog = previous ? JSON.parse(previous) : {};
        let changed = false;
        for (const entry of Array.isArray(entries) ? entries : []) {
          const { id, updateTime, title, authUser, lastResponseId } = entry || {};
          const validId = site === "gemini" ? GEMINI_CONV_ID.test(id || "") : UUID.test(id || "");
          if (typeof id !== "string" || !validId || !Number.isFinite(updateTime)) continue;
          const old = catalog[id];
          const oldTime = typeof old === "number" ? old : old?.updateTime ?? -Infinity;
          if (site === "claude" && (typeof title !== "string" || !title.trim())) continue;
          const nextTitle = typeof title === "string" ? title : old?.title ?? null;
          const nextAccount = accountId || (typeof old === "object" ? old?.accountId : null) || null;
          const nextAuthUser = site === "gemini" ? (authUser ?? (typeof old === "object" ? old?.authUser : null) ?? null) : null;
          const nextLastResp = site === "gemini" ? (lastResponseId ?? (typeof old === "object" ? old?.lastResponseId : null) ?? null) : null;
          const nextEntry = {
            updateTime,
            title: nextTitle,
            ...(nextAccount ? { accountId: nextAccount } : {}),
            ...(nextAuthUser !== null ? { authUser: nextAuthUser } : {}),
            ...(nextLastResp ? { lastResponseId: nextLastResp } : {}),
          };
          if (updateTime < oldTime || JSON.stringify(nextEntry) === JSON.stringify(old)) continue;
          catalog[id] = nextEntry;
          changed = true;
        }
        if (changed) await writeText(targetRoot, "catalog.json", JSON.stringify(catalog));
      }
      await chrome.storage.local.remove(group);
      continue;
    }

    // Extract live SSE updates on long-lived Duet channel streams and Dot live room streams immediately.
    if (isStreamCapture(first, site)) {
      const chunkText = records.filter((r) => r.kind === "chunk" && !r.encoding).map((r) => r.text).join("");
      if (chunkText) {
        if (site === "claude") {
          const chanId = first.path.match(/^\/v1\/code\/channels\/(chan_[A-Za-z0-9_-]{8,96})\/messages\/stream$/)?.[1];
          if (chanId) {
            const blocks = parseSseJsonBlocks(chunkText);
            const msgs = blocks.map((b) => b?.message ?? (typeof b?.id === "string" && b.id.startsWith("cmsg_") ? b : b?.data)).filter((m) => typeof m?.id === "string" && m.id.startsWith("cmsg_"));
            if (msgs.length) {
              const duetRoot = await (await getScopedRoot()).getDirectoryHandle("duet", { create: true });
              await applyLiveDuetChannelMessages(duetRoot, chanId, msgs, captureMeta, effectiveOrgId ? `${effectiveOrgId}:` : "");
            }
          }
        } else {
          const dotsLive = DOTS_ROOM_PATH.exec(first.path);
          if (dotsLive && dotsLive[6] === "live") {
            const roomUuid = dotsLive.slice(1, 6).join("-").toLowerCase();
            const livePayload = parseSseJsonBlocks(chunkText).filter((b) => typeof b?.room_id === "string").at(-1);
            if (livePayload) {
              const dotsDir = await root.getDirectoryHandle("dots", { create: true });
              const roomsDir = await dotsDir.getDirectoryHandle("rooms", { create: true });
              await saveEntity(roomsDir, "dot-room-live", livePayload, `${roomUuid}-live`, captureMeta, "chatgpt", { statePrefix: "dots-live:", stateKind: "aux" });
            }
          }
        }
      }
    }

    let snapshot = false;
    let snapshotIssue = "";
    const dots = site === "chatgpt" && DOTS_ROOM_PATH.exec(first.path);
    const isDotsRoomHistory = Boolean(dots && (!dots[6] || (dots[6] === "messages" && first.method === "GET")));
    const isCustomEntity = (site === "chatgpt" && !isDotsRoomHistory && (Boolean(dots) || DOTS_DM_PATH.test(first.path) || DOTS_TBO_PATH.test(first.path) || AUTOMATIONS_PATH.test(first.path))) ||
      (site === "claude" && CLAUDE_DUET_PATH.test(first.path) && !isStreamCapture(first, site));

    if (isCustomEntity && end?.complete && contiguous) {
      const status = records.find((r) => r.kind === "headers")?.status ?? 0;
      if (status >= 200 && status < 300) {
        const raw = records.filter((r) => r.kind === "chunk").map((r) => r.text).join("");
        let value = null;
        if (raw.trim()) {
          try { value = JSON.parse(raw); } catch { snapshotIssue = "Malformed JSON response"; }
        } else value = {};
        if (!snapshotIssue) {
          const res = site === "chatgpt"
            ? await handleDotsAndTasksCapture(root, value, raw, captureMeta, accountId)
            : await handleClaudeDuetCapture(getScopedRoot, value, raw, captureMeta, accountId, effectiveOrgId ? `${effectiveOrgId}:` : "");
          if (res.handled && !res.archiveEvent) snapshot = true;
          else if (!res.handled) snapshotIssue = "Unrecognized entity payload shape";
        }
      }
    } else if (!isCustomEntity && isSnapshotRequest(first, site) && end?.complete && contiguous && records.some((r) => r.kind === "headers" && r.status === 200)) {
      let raw = records.filter((r) => r.kind === "chunk").map((r) => r.text).join("");
      let value;
      try { value = JSON.parse(raw); } catch { snapshotIssue = "Malformed JSON response"; }
      const id = dots ? dots.slice(1, 6).join("-").toLowerCase() :
        site === "gemini" ? (first.request?.conversationId || first.pageConversationId) :
        site === "claude" ? first.path.split("/").at(-1) : first.path.match(/\/([0-9a-f-]{36})(?:\/|$)/i)?.[1];
      if (dots) {
        if (!dots[6]) {
          await saveDotsRoomInfo(id, value);
          await chrome.storage.local.remove(group);
          continue;
        }
        const key = `chatgpt-dots-room:${id}`;
        const { [key]: room } = await chrome.storage.local.get(key);
        if (!room && !includeUnfinished) continue;
        value = room ? dotsSnapshot(value, room, id, first.dotsPage, accountId) : null;
        if (value) raw = JSON.stringify(value);
        else snapshotIssue ||= room ? "Unrecognized Dots message history" : "Dots speaker metadata missing; reload the Dot";
      }
      const paginated = site === "gemini" ? Boolean(first.request?.hasCursor) : (!dots && first.path.endsWith("/messages"));
      const info = BACKUP_SITES[site].snapshot(value, id, paginated, first.cache);
      if (info) {
        const geminiAuth = site === "gemini" ? (accountInfo?.authUser ?? first.path.match(/^\/u\/(\d{1,2})\//)?.[1] ?? "0") : null;
        const geminiUrl = site === "gemini" && typeof id === "string"
          ? `https://gemini.google.com/${geminiAuth && geminiAuth !== "0" ? `u/${geminiAuth}/` : ""}app/${id.replace(/^c_/i, "")}`
          : null;
        await saveChatgptSnapshot(await getScopedRoot(), raw, info, captureMeta, site, site === "gemini" ? {
          extraMeta: {
            ...(geminiAuth !== null ? { authUser: geminiAuth } : {}),
            ...(geminiUrl ? { url: geminiUrl } : {}),
            ...(first.request ? { request: first.request } : {}),
          },
        } : {});
        snapshot = true;
      } else snapshotIssue ||= "Unrecognized snapshot shape, temporary chat or mismatched native ID";
    }
    if (!snapshot) {
      const events = await root.getDirectoryHandle("events", { create: true });
      const capture = await events.getDirectoryHandle(`${first.tabId}-${first.captureId}`, { create: true });
      const status = records.find((r) => r.kind === "headers")?.status ?? null;
      const failedSnapshot = isSnapshotRequest(first, site) && (!end?.complete || !contiguous || Boolean(snapshotIssue) || status === null || status >= 400);
      if (failedSnapshot) {
        await writeText(capture, "diagnostic.json", JSON.stringify({
          format: 1,
          issue: snapshotIssue || end?.reason || (end?.complete ? "Response is not an accepted 200 JSON snapshot" : "Snapshot fragments incomplete or missing"),
          httpStatus: status,
          receivedAt: Date.now(),
          hasEnd: Boolean(end),
          contiguous,
          ...(accountId ? { accountId } : {}),
        }));
      }
      for (const record of records) {
        const filename = `${String(record.index).padStart(5, "0")}.json`;
        const text = `${JSON.stringify(record)}\n`;
        const existing = await readText(capture, filename);
        if (existing && existing !== text) throw new Error("Conflicting raw capture record; preserved pending data.");
        if (!existing) await writeText(capture, filename, text);
      }
      if (!isCustomEntity || failedSnapshot) {
        const duetChan = site === "claude" ? first.path.match(/\/channels\/(chan_[A-Za-z0-9_-]{8,96})/)?.[1] : null;
        const id = duetChan || (site === "gemini"
          ? (first.request?.conversationId || end?.streamConversationId || first.pageConversationId)
          : site === "claude"
            ? first.path.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi)?.at(-1) || first.pageConversationId
            : (dots ? dots.slice(1, 6).join("-").toLowerCase() : first.path.match(/\/([0-9a-f-]{36})(?:\/|$)/i)?.[1]) || first.pageConversationId);
        const validStateId = site === "gemini" ? GEMINI_CONV_ID.test(id || "") : UUID.test(id || "");
        if (duetChan) {
          const stateKey = `claude-state:${effectiveOrgId ? `${effectiveOrgId}:` : ""}duet-channel:${duetChan}`;
          const { [stateKey]: state = {} } = await chrome.storage.local.get(stateKey);
          await chrome.storage.local.set({ [stateKey]: { ...state, lastEventAt: first.receivedAt, provisional: failedSnapshot || !state.hash || Boolean(state.provisional) } });
        } else if (validStateId && (site !== "claude" || effectiveOrgId) && !isRenameRequest(first, site) && !(dots && (dots[6] === "ws" || dots[6] === "messages" && first.method === "POST"))) {
          const stateKey = `${site}-state:${effectiveOrgId ? `${effectiveOrgId}:` : ""}${id}`;
          const { [stateKey]: state = {} } = await chrome.storage.local.get(stateKey);
          await chrome.storage.local.set({ [stateKey]: { ...state, lastEventAt: first.receivedAt, provisional: true } });
        }
      }
    }
    // The filesystem write commits before acknowledgement. A crash can replay an identical
    // immutable part/version, but cannot delete the only copy of a queued capture.
    await chrome.storage.local.remove(group);
    const { [`${site}BackupError`]: error } = await chrome.storage.local.get(`${site}BackupError`);
    await chrome.storage.local.set({ [`${site}LastSavedAt`]: Date.now(), ...(!error?.requiresReload ? { [`${site}BackupError`]: null } : {}) });
  }
  return { pending: (await chrome.storage.local.getKeys()).filter((key) => key.startsWith(`${site}-pending:`)).length };
}

async function snapshotHash(raw) {
  // Hash original text, not a parsed/re-serialized object: JSON can carry integers
  // beyond JavaScript's exact range. Unknown numeric fields must survive unchanged.
  const bytes = new TextEncoder().encode(raw);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function saveChatgptSnapshot(root, raw, info, capture, site = "chatgpt", options = {}) {
  const classify = options.classify || ((current, expectedId, meta) => BACKUP_SITES[site].snapshot(
    current, expectedId, site === "gemini" ? Boolean(meta?.request?.hasCursor) : (meta?.path?.endsWith("/messages") && !DOTS_ROOM_PATH.test(meta.path)), meta?.cache,
  ));
  const promote = options.promote || chatgptPromotion;
  const hash = await snapshotHash(raw);
  const versions = await root.getDirectoryHandle("versions", { create: true });
  const history = await versions.getDirectoryHandle(info.id, { create: true });
  const versionName = `${hash}.json`;
  const existing = await readText(history, versionName);
  if (existing) {
    if (await snapshotHash(existing) !== hash) throw new Error("Backup version is corrupt; nothing replaced.");
  } else await writeText(history, versionName, raw);

  const filename = `${info.id}.json`;
  const metaName = `${info.id}.backup.json`;
  const currentText = await readText(root, filename);
  const metaText = await readText(root, metaName);
  let previous;
  let meta;
  let reason;
  try {
    meta = metaText ? JSON.parse(metaText) : null;
    if (currentText) {
      const current = JSON.parse(currentText);
      const previousInfo = classify(current, info.id, meta);
      const currentHash = await snapshotHash(currentText);
      // Save even a manually replaced current file before considering any overwrite.
      const retained = await readText(history, `${currentHash}.json`);
      if (!retained) await writeText(history, `${currentHash}.json`, currentText);
      if (retained && await snapshotHash(retained) !== currentHash) reason = "corrupt-previous-version";
      else if (currentHash === hash) {
        // Recover a crash between the native file commit and its metadata commit.
        reason = "unchanged";
      } else if (!previousInfo || !meta || meta.hash !== currentHash) reason = "current-metadata-mismatch";
      else previous = { ...previousInfo, ...meta };
    }
  } catch {
    reason = "unreadable-current-or-metadata";
  }
  const next = { ...info, startedAt: capture.startedAt, finishedAt: capture.finishedAt };
  reason ??= promote(previous, next);
  const provenance = {
    hash, coverage: info.coverage, startedAt: capture.startedAt, finishedAt: capture.finishedAt,
    updateTime: info.updateTime, path: capture.path, captureId: capture.captureId, tabId: capture.tabId,
    query: capture.query || {}, queryKeys: capture.queryKeys || [], format: 1,
    ...(capture.organizationId ? { organizationId: capture.organizationId } : {}),
    ...(capture.accountId ? { accountId: capture.accountId } : {}),
    ...(capture.account ? { account: capture.account } : {}),
    ...(options.extraMeta ? options.extraMeta : {}),
    ...(capture.cache ? { cache: capture.cache, source: "indexeddb" } : {}),
  };
  // One tiny observation record per request, including duplicate observations and holds.
  const observations = await root.getDirectoryHandle("observations", { create: true });
  await writeText(observations, `${capture.tabId}-${capture.captureId}.json`, JSON.stringify({ ...provenance, id: info.id, decision: reason }));
  const promotes = reason === "promote" || reason === "promote-provisional";
  if (promotes) {
    await writeText(root, filename, raw);
    await writeText(root, metaName, JSON.stringify(provenance));
  } else if (reason === "unchanged" && (!meta || meta.hash !== hash || capture.startedAt > meta.finishedAt || (capture.accountId && !meta.accountId))) {
    await writeText(root, metaName, JSON.stringify(provenance));
  }
  const stateScope = options.statePrefix ?? (capture.organizationId ? `${capture.organizationId}:` : "");
  const stateKind = options.stateKind || "conversation";
  const stateKey = `${site}-state:${stateScope}${info.id}`;
  const { [stateKey]: state = {} } = await chrome.storage.local.get(stateKey);
  const accepted = promotes || reason === "unchanged";
  const integrityError = ["unreadable-current-or-metadata", "corrupt-previous-version", "current-metadata-mismatch"].includes(reason) ? reason : null;
  await chrome.storage.local.set({ [stateKey]: {
    ...(stateKind !== "conversation" ? { kind: stateKind } : {}),
    ...(capture.accountId || state.accountId ? { accountId: capture.accountId || state.accountId } : {}),
    lastEventAt: state.lastEventAt, lastSnapshotAt: Date.now(), coverage: accepted ? info.coverage : state.coverage,
    provisional: info.coverage === "partial" || (!accepted && Boolean(state.provisional)), integrityError,
    hash: accepted ? hash : state.hash, lastAcceptedAt: accepted ? Date.now() : state.lastAcceptedAt,
  } });
}
