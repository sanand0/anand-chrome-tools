// @ts-check

import {
  clearDataDirectory,
  getDataDirectory,
  getDirectoryPermission,
  setDataDirectory,
} from "./filesystem.js";

const inPopup = chrome.extension.getViews({ type: "popup" }).includes(window);
document.documentElement.classList.toggle("popup", inPopup);

const directoryName = document.querySelector("#directory-name");
const permissionLabel = document.querySelector("#permission");
const detail = document.querySelector("#detail");
const status = document.querySelector("#status");
const chooseButton = document.querySelector("#choose");
const syncButton = document.querySelector("#sync");
const disconnectButton = document.querySelector("#disconnect");
const openSettingsButton = document.querySelector("#open-settings");
const meetEnable = document.querySelector("#meet-enable");
const meetRetry = document.querySelector("#meet-retry");
const meetLastSaved = document.querySelector("#meet-last-saved");
const meetNotice = document.querySelector("#meet-notice");
const theme = document.querySelector("#theme");
const darkMode = matchMedia("(prefers-color-scheme: dark)");
function renderTheme() {
  const choice = localStorage.getItem("settings-theme");
  document.documentElement.dataset.theme = choice || "";
  theme.setAttribute("aria-pressed", String(choice ? choice === "dark" : darkMode.matches));
}
theme.addEventListener("click", () => {
  localStorage.setItem("settings-theme", theme.getAttribute("aria-pressed") === "true" ? "light" : "dark");
  renderTheme();
});
darkMode.addEventListener("change", renderTheme);
renderTheme();

const backups = Object.entries({ chatgpt: "ChatGPT", claude: "Claude", gemini: "Gemini" }).map(([site, label]) => ({
  site, label,
  enable: document.querySelector(`#${site}-enable`),
  sync: document.querySelector(`#${site}-sync`),
  detail: document.querySelector(`#${site}-detail`),
  lastSaved: document.querySelector(`#${site}-last-saved`),
  notice: document.querySelector(`#${site}-notice`),
  pending: null,
  configuring: false,
  saving: false,
}));

let directory = null;
let permission = "checking";
let pendingActions = 0;
let lastLogSyncAt;
let folderBusy = false;
const number = new Intl.NumberFormat();

openSettingsButton.hidden = !inPopup;
disconnectButton.hidden = inPopup;
openSettingsButton.addEventListener("click", openSettings);

let meetBusy = false;
let meetPending = null;
meetEnable.addEventListener("change", async () => {
  meetBusy = true;
  meetEnable.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: "configure-meet-capture", enabled: meetEnable.checked });
    if (!response?.ok) throw new Error(response?.error || "Could not configure Meet recording.");
    setStatus(response.enabled ? "Meet recording enabled." : "Meet recording disabled.");
  } catch (error) {
    setStatus(errorMessage(error), true);
  } finally {
    meetBusy = false;
    void refreshStatus();
    void refreshMeetStatus();
  }
});

meetRetry.addEventListener("click", async () => {
  if (inPopup && permission !== "granted") return openSettings();
  await updateFolder(async () => {
    const folder = await getDataDirectory();
    if (!folder || await getDirectoryPermission(folder, true) !== "granted") throw new Error("Connect the data folder first.");
    const response = await chrome.runtime.sendMessage({ type: "retry-meet-captions" });
    if (!response?.ok || response.fileError) throw new Error(response?.fileError || response?.error || "Could not save captions.");
    setStatus(response.pending ? "New captions are pending." : "Pending Meet captions saved.");
  });
});

async function refreshMeetStatus() {
  try {
    const response = await chrome.runtime.sendMessage({ type: "get-meet-caption-status" });
    if (!response?.ok) throw new Error(response?.error || "Could not read Meet caption status.");
    meetPending = response.pending;
    meetRetry.hidden = inPopup && !meetPending;
    meetRetry.disabled = folderBusy || !meetPending;
    meetRetry.textContent = meetPending ? `Retry ${meetPending} pending` : "Retry saves";
    meetLastSaved.hidden = !response.savedAt;
    meetLastSaved.textContent = response.savedAt ? `Last saved ${formatTime(response.savedAt)}` : "";
    const message = response.fileError || "";
    if (meetNotice.textContent !== message) meetNotice.textContent = message;
    meetNotice.hidden = !message;
    meetNotice.classList.toggle("error", Boolean(message));
  } catch (error) {
    meetNotice.hidden = false;
    meetNotice.textContent = errorMessage(error);
    meetNotice.classList.add("error");
  }
}

function retryMeetAfterConnect() {
  void chrome.runtime.sendMessage({ type: "retry-meet-captions" }).then(refreshMeetStatus, refreshMeetStatus);
}

for (const backup of backups) {
  const { site, label, enable, sync } = backup;
  enable.addEventListener("change", async () => {
    backup.configuring = true;
    enable.disabled = true;
    try {
      const response = await chrome.runtime.sendMessage({ type: `configure-${site}-backup`, enabled: enable.checked });
      if (!response?.ok) throw new Error(response?.error || "Could not configure backup capture.");
      setStatus(response.enabled ? `${label} capture enabled. Reload any open conversation tabs.` : `${label} capture disabled. Existing backups are retained.`);
    } catch (error) {
      setStatus(errorMessage(error), true);
    } finally {
      backup.configuring = false;
      void refreshStatus();
    }
  });

  sync.addEventListener("click", async () => {
    backup.saving = true;
    renderBackupButton(backup);
    try {
      const folder = await getDataDirectory();
      if (!folder || await getDirectoryPermission(folder, !inPopup) !== "granted") {
        throw new Error("Reconnect the data folder in a Settings tab.");
      }
      const response = await chrome.runtime.sendMessage({ type: `sync-${site}-backup` });
      if (!response?.ok) throw new Error(response?.error || "Could not save backups.");
      setStatus(response.pending ? `${number.format(response.pending)} ${label} fragments still pending.` : `${label} pending fragments saved.`);
    } catch (error) {
      setStatus(errorMessage(error), true);
    } finally {
      await refreshStatus();
      backup.saving = false;
      renderBackupButton(backup);
    }
  });
}

chooseButton.addEventListener("click", async () => {
  if (inPopup) return openSettings();
  if (!window.showDirectoryPicker) {
    setStatus("This browser does not support choosing a local folder.", true);
    return;
  }

  await updateFolder(async () => {
    try {
      const folder = await window.showDirectoryPicker({ id: "anand-chrome-tools-data", mode: "readwrite" });
      await setDataDirectory(folder);
      retryMeetAfterConnect();
      await reloadTitlePreferences();
      await syncNow("Folder connected.");
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
    }
  });
});

syncButton.addEventListener("click", async () => {
  if (inPopup && permission !== "granted") return openSettings();
  await updateFolder(async () => {
    const folder = await getDataDirectory();
    if (!folder) throw new Error("Choose a data folder first.");
    const reconnect = await getDirectoryPermission(folder) !== "granted";
    if (reconnect) {
      if (await getDirectoryPermission(folder, !inPopup) !== "granted") {
        throw new Error("Choose the folder again to restore write access.");
      }
      retryMeetAfterConnect();
      await reloadTitlePreferences();
    }
    await syncNow(reconnect ? "Folder reconnected." : "Nothing to sync.");
  });
});

disconnectButton.addEventListener("click", () => updateFolder(async () => {
  await clearDataDirectory();
  setStatus("Folder disconnected. Pending data remains in browser storage.");
}));

async function openSettings() {
  try {
    await chrome.runtime.openOptionsPage();
  } catch (error) {
    setStatus(errorMessage(error), true);
  }
}

async function updateFolder(operation) {
  folderBusy = true;
  renderFolder();
  try {
    await operation();
  } catch (error) {
    setStatus(errorMessage(error), true);
  } finally {
    folderBusy = false;
    void refreshDirectory();
    void refreshStatus();
  }
}

async function refreshDirectory() {
  try {
    directory = await getDataDirectory();
    permission = directory ? "checking" : "missing";
    renderFolder();
    if (directory) permission = await getDirectoryPermission(directory);
    renderFolder();
  } catch (error) {
    setStatus(errorMessage(error), true);
  }
}

function renderFolder() {
  const connected = permission === "granted";
  directoryName.textContent = directory?.name ?? (permission === "checking" ? "Checking folder…" : "No folder selected");
  permissionLabel.textContent = directory ? (connected ? "Connected" : permission === "checking" ? "Checking access…" : "Reconnect required") : "";
  permissionLabel.dataset.connected = String(connected);
  const actions = `${number.format(pendingActions)} pending action${pendingActions === 1 ? "" : "s"}`;
  detail.textContent = lastLogSyncAt ? `${actions} · Last synced ${formatTime(lastLogSyncAt)}` : actions;
  chooseButton.textContent = directory ? (inPopup ? "Manage folder" : "Change folder") : "Choose folder";
  chooseButton.disabled = folderBusy;
  disconnectButton.disabled = folderBusy || !directory;
  syncButton.textContent = directory && permission !== "checking" && !connected ? "Reconnect folder" : "Sync action logs";
  syncButton.disabled = folderBusy || !directory || permission === "checking" || (connected && !pendingActions);
  meetRetry.disabled = folderBusy || !meetPending;
  for (const backup of backups) renderBackupButton(backup);
}

function renderBackupButton(backup) {
  const { pending, saving, sync } = backup;
  const count = pending === null ? "" : `${number.format(pending)} `;
  sync.textContent = saving ? "Saving…" : `Save ${count}pending fragment${pending === 1 ? "" : "s"}`;
  sync.disabled = saving || folderBusy || !pending || permission !== "granted";
  sync.hidden = inPopup && pending === 0;
}

// Count queue keys without loading fragment payloads. A slow folder permission check
// should not delay the counters and capture controls.
let refreshVersion = 0;
async function refreshStatus() {
  const version = ++refreshVersion;
  try {
    const names = backups.flatMap(({ site }) => [`${site}BackupEnabled`, `${site}LastObservedAt`, `${site}LastSavedAt`, `${site}BackupError`]);
    const [keys, values] = await Promise.all([
      chrome.storage.local.getKeys(),
      chrome.storage.local.get(["pendingLogs", "lastLogSyncAt", "meetCaptionsEnabled", ...names]),
    ]);
    if (version !== refreshVersion) return;
    pendingActions = values.pendingLogs?.length ?? 0;
    lastLogSyncAt = values.lastLogSyncAt;
    if (!meetBusy) {
      meetEnable.checked = values.meetCaptionsEnabled === true;
      meetEnable.disabled = false;
    }
    for (const backup of backups) {
      const { site, enable, configuring } = backup;
      backup.pending = keys.filter((key) => key.startsWith(`${site}-pending:`)).length;
      if (!configuring) {
        enable.checked = Boolean(values[`${site}BackupEnabled`]);
        enable.disabled = false;
      }
    }
    renderFolder();
    await Promise.all(backups.map(async (backup) => {
      const states = Object.values(await chrome.storage.local.get(keys.filter((key) => key.startsWith(`${backup.site}-state:`))));
      if (version === refreshVersion) renderBackupStatus(backup, values, states);
    }));
  } catch (error) {
    if (version === refreshVersion) setStatus(errorMessage(error), true);
  }
}

function renderBackupStatus(backup, values, states) {
  const { site, detail, lastSaved, notice } = backup;
  const enabled = values[`${site}BackupEnabled`];
  const observedAt = values[`${site}LastObservedAt`];
  const savedAt = values[`${site}LastSavedAt`];
  const error = values[`${site}BackupError`];
  const conversations = states.filter((state) => !state.kind || state.kind === "conversation").length;
  const tasks = states.filter((state) => state.kind === "task").length;
  const integrityErrors = states.filter((state) => state.integrityError).length;
  const provisional = states.filter((state) => state.provisional).length;
  const nativeAt = states.reduce((max, state) => Math.max(max, state.lastAcceptedAt || 0), 0);
  const staleAfter = 6 * 60 * 60 * 1000;

  lastSaved.hidden = !savedAt;
  lastSaved.textContent = savedAt ? `Last saved ${formatTime(savedAt)}` : "";
  const countSummary = tasks
    ? `${number.format(conversations)} observed conversation${conversations === 1 ? "" : "s"}, ${number.format(tasks)} task${tasks === 1 ? "" : "s"}.`
    : `${number.format(conversations)} observed conversation${conversations === 1 ? "" : "s"}.`;
  const lines = [countSummary];
  if (observedAt) lines.push(`Last observed ${formatTime(observedAt)}.`);
  if (nativeAt) lines.push(`Latest accepted snapshot ${formatTime(nativeAt)}.`);
  if (provisional) lines.push(`${number.format(provisional)} with provisional data.`);
  detail.textContent = lines.join(" ");

  const warnings = [];
  if (error) warnings.push(`${error.message}${error.requiresReload ? " Reload the affected tab." : ""}`);
  if (integrityErrors) warnings.push(`Backup integrity errors in ${number.format(integrityErrors)} conversation${integrityErrors === 1 ? "" : "s"}. See README for recovery.`);
  if (enabled && (!observedAt || Date.now() - observedAt > staleAfter)) {
    warnings.push("No recent captures. Browse or reload a conversation.");
  } else if (enabled && (!nativeAt || observedAt - nativeAt > staleAfter)) {
    warnings.push("Recent captures have no recent native snapshot. Reopen a conversation to refresh it.");
  }
  const message = warnings.join(" ");
  if (notice.textContent !== message) notice.textContent = message;
  notice.hidden = !message;
  notice.classList.toggle("error", Boolean(integrityErrors || error));
}

async function reloadTitlePreferences() {
  const response = await chrome.runtime.sendMessage({ type: "reload-local-data" });
  if (!response?.ok) throw new Error(response?.error || "Could not load title preferences.");
}

async function syncNow(emptyStatus) {
  const response = await chrome.runtime.sendMessage({ type: "sync-action-logs" });
  if (!response?.ok) throw new Error(response?.error || "Could not sync action logs.");
  if (response.reason) throw new Error("Connect or reconnect the data folder first.");
  setStatus(response.synced ? `Synced ${number.format(response.synced)} action${response.synced === 1 ? "" : "s"}.` : emptyStatus);
}

function setStatus(message, error = false) {
  status.textContent = message;
  status.classList.toggle("error", error);
}

function formatTime(value) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

void refreshDirectory();
void refreshStatus();
void refreshMeetStatus();
setInterval(() => { if (!document.hidden) void refreshMeetStatus(); }, 3000);
// Coalesce bursts from streaming captures while Settings is open.
let refreshTimer;
chrome.storage.onChanged.addListener((changes, area) => {
  if (refreshTimer || area !== "local" || !Object.keys(changes).some((key) =>
    key === "pendingLogs" || key === "lastLogSyncAt" || key.startsWith("chatgpt") || key.startsWith("claude") || key.startsWith("gemini") || key === "meetCaptionsEnabled")) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void refreshStatus();
  }, 250);
});
