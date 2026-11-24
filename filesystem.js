// @ts-check

const DB_NAME = "anand-chrome-tools";
const STORE_NAME = "settings";
const DIRECTORY_KEY = "data-directory";

export async function getDataDirectory() {
  return idbRequest("readonly", (store) => store.get(DIRECTORY_KEY));
}

export async function setDataDirectory(handle) {
  await idbRequest("readwrite", (store) => store.put(handle, DIRECTORY_KEY));
}

export async function clearDataDirectory() {
  await idbRequest("readwrite", (store) => store.delete(DIRECTORY_KEY));
}

export async function getDirectoryPermission(handle, request = false) {
  const options = { mode: "readwrite" };
  let permission = await handle.queryPermission(options);
  if (permission === "prompt" && request) permission = await handle.requestPermission(options);
  return permission;
}

export async function appendText(directory, filename, text) {
  const handle = await directory.getFileHandle(filename, { create: true });
  const file = await handle.getFile();
  const writable = await handle.createWritable({ keepExistingData: true });

  try {
    await writable.seek(file.size);
    await writable.write(text);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

export async function readText(directory, filename) {
  try {
    const handle = await directory.getFileHandle(filename);
    return await (await handle.getFile()).text();
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return "";
    throw error;
  }
}

// File System Access commits a replacement on close; an aborted write leaves the old file.
export async function writeText(directory, filename, text) {
  const handle = await directory.getFileHandle(filename, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(text);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

// Replays the latest prefix per URL. A null prefix clears the preference.
export function replayTitleEvents(text) {
  const latest = {};
  for (const line of String(text ?? "").split(/\r?\n/).filter(Boolean)) {
    try {
      const event = JSON.parse(line);
      const { url, prefix } = event ?? {};
      if (typeof url !== "string" || !/^https?:\//i.test(url)) continue;
      if (prefix === null) delete latest[url];
      else if (typeof prefix === "string" && prefix) latest[url] = prefix;
    } catch {
      // A manually edited/corrupt line should not hide otherwise valid entries.
    }
  }
  return latest;
}

function idbRequest(mode, operation) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE_NAME);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const transaction = db.transaction(STORE_NAME, mode);
        const request = operation(transaction.objectStore(STORE_NAME));
        transaction.onabort = () => {
          db.close();
          reject(transaction.error);
        };
        transaction.oncomplete = () => {
          db.close();
          resolve(request.result);
        };
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}
