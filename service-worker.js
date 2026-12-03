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
  chatgptPromotion, chatgptSnapshot, claudeSnapshot,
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
  for (const site of ["chatgpt", "claude"]) {
    void configureChatgptCapture(site).catch((error) => backupError(error, {}, site));
    void serialBackup(() => flushChatgptCaptures(true, site)).catch((error) => backupError(error, {}, site));
  }
});

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  await ensureLogSyncAlarm();
  void configureMeetCapture({ inject: true }).then(checkpointMeetCaptions).catch(() => {});
  for (const site of ["chatgpt", "claude"]) await configureChatgptCapture(site).catch((error) => backupError(error, {}, site));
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
  const site = type.startsWith("claude-") || type.includes("-claude-") ? "claude" : "chatgpt";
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
const DOTS_ROOM_PATH = /^\/backend-api\/messaging\/rooms\/([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})(\/messages)?$/i;
const BACKUP_SITES = {
  chatgpt: { origins: ["https://chatgpt.com"], snapshot: chatgptSnapshot,
    route: /^\/backend-api\/(?:conversation\/id\/[0-9a-f-]{36}\/rename|(?:f\/)?conversations?(?:\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\/[a-z_-]+)?)?)$/i },
  claude: { origins: ["https://claude.ai", "https://claude.com"], snapshot: claudeSnapshot,
    route: /^\/(?:api\/organizations\/[0-9a-f-]{36}\/(?:chat_conversations_v2|chat_conversations\/[0-9a-f-]{36}(?:\/[a-z_-]+)?)|local\/claude-conversation-store\/trees\/[0-9a-f-]{36}\/[0-9a-f-]{36}|claudeai-rpc\/anthropic\.bard\.api\.v1alpha\.ConversationService\/(?:StreamTimeline|PerformAction))$/i },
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

function isConversationCatalog(record, site) {
  return record.method === "GET" && (site === "claude"
    ? /^\/api\/organizations\/[0-9a-f-]{36}\/chat_conversations_v2$/i.test(record.path)
    : record.path === "/backend-api/conversations");
}

function isRenameRoute(record, site) {
  return site === "claude"
    ? record.method === "PUT" && /\/chat_conversations\/[0-9a-f-]{36}$/i.test(record.path)
    : record.method === "POST" && /\/conversation\/id\/[0-9a-f-]{36}\/rename$/i.test(record.path);
}

function isRenameRequest(record, site) {
  const keys = Object.keys(record.request || {});
  return isRenameRoute(record, site) && keys.length === 1 && keys[0] === (site === "claude" ? "name" : "title");
}

function isSnapshotRequest(record, site = "chatgpt") {
  if (isConversationCatalog(record, site)) return true;
  if (site === "claude") return record.method === "CACHE" || (record.method === "GET" && /\/chat_conversations\/[0-9a-f-]{36}$/i.test(record.path));
  return record.method === "GET" && (DOTS_ROOM_PATH.test(record.path) || /^\/backend-api\/conversations?\/[0-9a-f-]{36}(?:\/messages)?$/i.test(record.path));
}

async function receiveChatgptCapture(record, sender, site = "chatgpt") {
  const { [`${site}BackupEnabled`]: chatgptBackupEnabled } = await chrome.storage.local.get(`${site}BackupEnabled`);
  if (!chatgptBackupEnabled) throw new Error(`${site} backup is disabled.`);
  // The MAIN world and its messages can be forged by the host page. Constrain paths,
  // filenames, sizes and native IDs here; no page message ever grants a new capability.
  const dots = site === "chatgpt" && typeof record?.path === "string" && DOTS_ROOM_PATH.exec(record.path);
  if (!record || typeof record.captureId !== "string" || !UUID.test(record.captureId) ||
    !Number.isInteger(record.index) || record.index < 0 || record.index > 4096 ||
    !["start", "headers", "chunk", "diagnostic", "end"].includes(record.kind) || !Number.isFinite(record.startedAt) ||
    !["GET", "POST", "PATCH", "DELETE", "PUT", ...(site === "claude" ? ["CACHE"] : [])].includes(record.method) ||
    typeof record.path !== "string" || (dots ? record.method !== "GET" ||
      (record.kind === "start" && (typeof record.dotsPage !== "string" || !/^\/dots(?:\/[0-9a-f]{64}~[0-9a-f]{32})?\/?$/i.test(record.dotsPage)))
      : !BACKUP_SITES[site].route.test(record.path)) ||
    JSON.stringify(record).length > 256 * 1024 || (record.kind === "chunk" && (typeof record.text !== "string" || record.text.length > 128 * 1024))) {
    throw new Error(`Invalid ${site} capture record.`);
  }
  if (site === "claude") {
    const org = record.path.match(/\/(?:organizations|trees)\/([0-9a-f-]{36})\//i)?.[1];
    if (org && !UUID.test(org)) throw new Error("Invalid Claude organization ID.");
    if (record.method === "CACHE" && (!org || !record.path.startsWith("/local/claude-conversation-store/trees/"))) throw new Error("Invalid Claude cache capture.");
    record = { ...record, organizationId: org || (UUID.test(record.organizationId || "") ? record.organizationId : null) };
  }
  // Incorporate the tab into the queue identity so a page cannot collide across tabs.
  // When both responses are queued, process the room's speaker metadata before its messages.
  const key = `${site}-pending:${dots && !dots[6] ? "0:" : ""}${sender.tab.id}:${record.captureId}:${String(record.index).padStart(5, "0")}`;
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

function dotsSnapshot(value, room, id, page) {
  if (!Array.isArray(value?.items) || ![value.prev_cursor, value.next_cursor].every((cursor) => cursor === null || typeof cursor === "string")) return null;
  const messages = [];
  let updateTime = 0;
  const ids = new Set();
  for (const item of value.items) {
    const created = Date.parse(item?.created_at);
    if (!Number.isFinite(created) || typeof item.id !== "string" || !item.id || ids.has(item.id) || !room.members.includes(item.account_user_id)) return null;
    ids.add(item.id);
    updateTime = Math.max(updateTime, created, Date.parse(item.updated_at) || 0, Date.parse(item.deleted_at) || 0);
    if (item.deleted_at) continue;
    const attachments = Array.isArray(item.attachments) ? item.attachments.map((a) => ({
      id: a?.attachment_id, name: a?.name || a?.type || "File", mime_type: a?.mime_type,
    })) : [];
    messages.push({
      id: item.id, create_time: created / 1000, status: "finished_successfully",
      author: { role: item.account_user_id === room.creator_account_user_id ? "user" : "assistant" },
      content: { content_type: "text", parts: typeof item.text === "string" ? [item.text] : [] },
      ...(attachments.length && { metadata: { attachments } }),
    });
  }
  if (!messages.length) return null;
  messages.sort((a, b) => a.create_time - b.create_time);
  return {
    conversation_id: id, title: room.assistant_name?.trim() ? `Dots — ${room.assistant_name.trim()}` : "Dots",
    dots_url: `https://chatgpt.com${page}`, update_time: updateTime / 1000,
    messages, current_node: messages.at(-1).id,
    page_info: { has_previous_page: value.prev_cursor !== null, has_next_page: value.next_cursor !== null,
      start_cursor: value.prev_cursor, end_cursor: value.next_cursor },
  };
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
  const groups = Map.groupBy(keys.sort(), (key) => key.slice(0, key.lastIndexOf(":")));
  for (const group of groups.values()) {
    // Do not re-read a growing JSON snapshot for every fragment (quadratic copying).
    const lastKey = group.at(-1);
    const { [lastKey]: tail } = await chrome.storage.local.get(lastKey);
    if ((isSnapshotRequest(tail, site) || isRenameRoute(tail, site)) && tail.kind !== "end" && !includeUnfinished) continue;
    const stored = await chrome.storage.local.get(group);
    const records = group.map((key) => stored[key]);
    const first = records[0];
    const scopedRoot = site === "claude" && first.organizationId ? await root.getDirectoryHandle(first.organizationId, { create: true }) : root;
    const end = records.find((r) => r.kind === "end");
    const contiguous = records[0].index === 0 && records.every((r, index) => r.index === index);
    if ((isSnapshotRequest(first, site) || isRenameRoute(first, site)) && (!end || !contiguous) && !includeUnfinished) continue;
    if (isConversationCatalog(first, site)) {
      if (end?.complete && contiguous && records.some((r) => r.kind === "headers" && r.status === 200)) {
        let entries;
        try { entries = JSON.parse(records.filter((r) => r.kind === "chunk").map((r) => r.text).join("")); }
        catch { entries = []; }
        const previous = await readText(scopedRoot, "catalog.json");
        const catalog = previous ? JSON.parse(previous) : {};
        let changed = false;
        for (const entry of Array.isArray(entries) ? entries : []) {
          const { id, updateTime, title } = entry || {};
          if (typeof id !== "string" || !UUID.test(id) || !Number.isFinite(updateTime)) continue;
          const old = catalog[id];
          const oldTime = typeof old === "number" ? old : old?.updateTime ?? -Infinity;
          if (site === "claude" && (typeof title !== "string" || !title.trim())) continue;
          const nextTitle = typeof title === "string" ? title : old?.title ?? null;
          if (updateTime < oldTime || (updateTime === old?.updateTime && nextTitle === old.title)) continue;
          catalog[id] = { updateTime, title: nextTitle };
          changed = true;
        }
        if (changed) await writeText(scopedRoot, "catalog.json", JSON.stringify(catalog));
      }
      await chrome.storage.local.remove(group);
      continue;
    }
    let snapshot = false;
    let snapshotIssue = "";
    const dots = site === "chatgpt" && DOTS_ROOM_PATH.exec(first.path);
    if (isSnapshotRequest(first, site) && end?.complete && contiguous && records.some((r) => r.kind === "headers" && r.status === 200)) {
      let raw = records.filter((r) => r.kind === "chunk").map((r) => r.text).join("");
      let value;
      try { value = JSON.parse(raw); } catch { snapshotIssue = "Malformed JSON response"; }
      const id = dots ? dots.slice(1, 6).join("-").toLowerCase() :
        site === "claude" ? first.path.split("/").at(-1) : first.path.match(/\/([0-9a-f-]{36})(?:\/|$)/i)?.[1];
      if (dots) {
        const key = `chatgpt-dots-room:${id}`;
        if (!dots[6]) {
          if (value?.id === id.replaceAll("-", "") && value.type === "DM" && typeof value.creator_account_user_id === "string" &&
            Array.isArray(value.members) && value.members.length === 2 && value.members.every((member) => typeof member === "string" && member) &&
            value.members[0] !== value.members[1] && value.members.includes(value.creator_account_user_id)) {
            const { members, creator_account_user_id, assistant_name } = value;
            await chrome.storage.local.set({ [key]: { members, creator_account_user_id, assistant_name: typeof assistant_name === "string" ? assistant_name : "" } });
          }
          await chrome.storage.local.remove(group);
          continue;
        }
        const { [key]: room } = await chrome.storage.local.get(key);
        if (!room && !includeUnfinished) continue;
        value = room ? dotsSnapshot(value, room, id, first.dotsPage) : null;
        if (value) raw = JSON.stringify(value);
        else snapshotIssue ||= room ? "Unrecognized Dots message history" : "Dots speaker metadata missing; reload the Dot";
      }
      const info = BACKUP_SITES[site].snapshot(value, id, !dots && first.path.endsWith("/messages"), first.cache);
      if (info) {
        await saveChatgptSnapshot(scopedRoot, raw, info, { ...first, finishedAt: end.finishedAt }, site);
        snapshot = true;
      } else snapshotIssue ||= "Unrecognized snapshot shape, temporary chat or mismatched native ID";
    }
    if (!snapshot) {
      const events = await root.getDirectoryHandle("events", { create: true });
      const capture = await events.getDirectoryHandle(`${first.tabId}-${first.captureId}`, { create: true });
      if (isSnapshotRequest(first, site)) {
        await writeText(capture, "diagnostic.json", JSON.stringify({ format: 1, issue: snapshotIssue || end?.reason || (end?.complete ? "Response is not an accepted 200 JSON snapshot" : "Snapshot fragments incomplete or missing"), httpStatus: records.find((r) => r.kind === "headers")?.status ?? null, receivedAt: Date.now(), hasEnd: Boolean(end), contiguous }));
      }
      for (const record of records) {
        const filename = `${String(record.index).padStart(5, "0")}.json`;
        const text = `${JSON.stringify(record)}\n`;
        const existing = await readText(capture, filename);
        if (existing && existing !== text) throw new Error("Conflicting raw capture record; preserved pending data.");
        if (!existing) await writeText(capture, filename, text);
      }
      const id = site === "claude"
        ? first.path.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi)?.at(-1) || first.pageConversationId
        : first.path.match(/\/([0-9a-f-]{36})(?:\/|$)/i)?.[1] || first.pageConversationId;
      if (UUID.test(id || "") && (site !== "claude" || first.organizationId) && !isRenameRequest(first, site)) {
        const stateKey = `${site}-state:${first.organizationId ? `${first.organizationId}:` : ""}${id}`;
        const { [stateKey]: state = {} } = await chrome.storage.local.get(stateKey);
        await chrome.storage.local.set({ [stateKey]: { ...state, lastEventAt: first.receivedAt, provisional: true } });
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

async function saveChatgptSnapshot(root, raw, info, capture, site = "chatgpt") {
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
      const previousInfo = BACKUP_SITES[site].snapshot(current, info.id, meta?.path?.endsWith("/messages") && !DOTS_ROOM_PATH.test(meta.path), meta?.cache);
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
  reason ??= chatgptPromotion(previous, next);
  const provenance = {
    hash, coverage: info.coverage, startedAt: capture.startedAt, finishedAt: capture.finishedAt,
    updateTime: info.updateTime, path: capture.path, captureId: capture.captureId, tabId: capture.tabId,
    query: capture.query || {}, queryKeys: capture.queryKeys || [], format: 1,
    ...(capture.organizationId ? { organizationId: capture.organizationId } : {}),
    ...(capture.cache ? { cache: capture.cache, source: "indexeddb" } : {}),
  };
  // One tiny observation record per request, including duplicate observations and holds.
  const observations = await root.getDirectoryHandle("observations", { create: true });
  await writeText(observations, `${capture.tabId}-${capture.captureId}.json`, JSON.stringify({ ...provenance, id: info.id, decision: reason }));
  const promotes = reason === "promote" || reason === "promote-provisional";
  if (promotes) {
    await writeText(root, filename, raw);
    await writeText(root, metaName, JSON.stringify(provenance));
  } else if (reason === "unchanged" && (!meta || meta.hash !== hash || capture.startedAt > meta.finishedAt)) {
    await writeText(root, metaName, JSON.stringify(provenance));
  }
  const stateKey = `${site}-state:${capture.organizationId ? `${capture.organizationId}:` : ""}${info.id}`;
  const { [stateKey]: state = {} } = await chrome.storage.local.get(stateKey);
  const accepted = promotes || reason === "unchanged";
  const integrityError = ["unreadable-current-or-metadata", "current-metadata-mismatch", "corrupt-previous-version"].includes(reason) ? reason : null;
  await chrome.storage.local.set({ [stateKey]: {
    lastEventAt: state.lastEventAt, lastSnapshotAt: Date.now(), coverage: accepted ? info.coverage : state.coverage,
    provisional: info.coverage === "partial" || (!accepted && Boolean(state.provisional)), integrityError,
    hash: accepted ? hash : state.hash, lastAcceptedAt: accepted ? Date.now() : state.lastAcceptedAt,
  } });
}
