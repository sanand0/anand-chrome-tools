import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import { appendText, replayTitleEvents } from "./filesystem.js";
await import("./palette-core.js");
const {
  bookmarkletCode,
  commandModeItems,
  aiChatTarget,
  findBookmarklets,
  githubTarget,
  migrateBookmarkletUsage,
  parseCommandInput,
  recentUsageCounts,
  rankItems,
  usageKey,
} = globalThis.AnandPaletteCore;
const manifest = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url), "utf8"));

test("manifest wires the command palette with only required capabilities", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, "135");
  assert.equal(manifest.background?.service_worker, "service-worker.js");
  assert.equal(manifest.background?.type, "module");
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ["alarms", "bookmarks", "scripting", "storage", "tabGroups", "tabs", "unlimitedStorage", "userScripts"].sort(),
  );
  assert.deepEqual(manifest.host_permissions, ["http://*/*", "https://*/*"]);
  assert.equal(manifest.content_scripts, undefined);
  assert.deepEqual(Object.keys(manifest.commands).sort(), ["new-tab-right", "open-command-palette"]);
  assert.deepEqual(manifest.options_ui, { page: "settings.html", open_in_tab: true });
  assert.equal(manifest.action.default_popup, manifest.options_ui.page);
  assert.ok(manifest.commands?.["open-command-palette"]);
  assert.deepEqual(manifest.commands["open-command-palette"].suggested_key, {
    default: "Ctrl+Shift+Space",
  });
  assert.deepEqual(manifest.commands["new-tab-right"]?.suggested_key, {
    default: "Ctrl+Shift+Period",
  });
});

test("the toolbar and management icons have the declared dimensions", () => {
  const svg = readFileSync(new URL("./icon.svg", import.meta.url), "utf8");
  assert.match(svg, /<svg\b/);
  for (const icons of [manifest.icons, manifest.action.default_icon]) {
    for (const [size, path] of Object.entries(icons)) {
      const png = readFileSync(new URL(path, import.meta.url));
      assert.equal(png.toString("ascii", 1, 4), "PNG");
      assert.equal(png.readUInt32BE(16), Number(size));
      assert.equal(png.readUInt32BE(20), Number(size));
    }
  }
});

test("manifest and on-demand injection reference existing local files", () => {
  const files = [
    "service-worker.js",
    "palette-core.js",
    "content-script.js",
    "filesystem.js",
    "settings.html",
    "settings.js",
    "chatgpt-capture.js",
    "chatgpt-bridge.js",
  ];
  for (const file of files) assert.ok(existsSync(new URL(file, import.meta.url)), file);

  const worker = readFileSync(new URL("./service-worker.js", import.meta.url), "utf8");
  assert.match(worker, /chrome\.scripting\.executeScript/);
  assert.match(worker, /files: \["palette-core\.js", "content-script\.js"\]/);
  assert.match(worker, /name === "new-tab-right"/);
  assert.match(worker, /index: current\.index \+ 1/);
});

test("typed commands preserve everything after the first colon", () => {
  assert.deepEqual(parseCommandInput("Title: some text", ["title"]), {
    name: "title",
    argument: "some text",
    separator: ":",
  });
  assert.deepEqual(parseCommandInput("title: prefix: more text", ["title"]), {
    name: "title",
    argument: "prefix: more text",
    separator: ":",
  });
  assert.deepEqual(parseCommandInput("TITLE clear", ["title"]), {
    name: "title",
    argument: "clear",
    separator: " ",
  });
  assert.deepEqual(parseCommandInput("Title: ", ["title"]), {
    name: "title",
    argument: "",
    separator: ":",
  });
  assert.deepEqual(parseCommandInput("Title ", ["title"]), {
    name: "title",
    argument: "",
    separator: " ",
  });
  assert.equal(parseCommandInput("unknown: value", ["title"]), null);
});

test("command mode keeps related commands visible while accepting free text", () => {
  const items = [
    {
      id: "command:title",
      type: "command",
      label: "Title",
      commandMode: "title",
      prefill: "Title: ",
    },
    {
      id: "command:title-clear",
      type: "command",
      label: "Title clear",
      commandMode: "title",
      typedCommand: "Title clear",
    },
    { id: "command:other", type: "command", label: "Other" },
  ];

  assert.deepEqual(
    commandModeItems(items, "Title ", ["title"]).map(({ id }) => id),
    ["command:title", "command:title-clear"],
  );
  assert.deepEqual(
    commandModeItems(items, "Title anything", ["title"]).map(({ id }) => id),
    ["typed-command:title", "command:title-clear"],
  );
  assert.deepEqual(
    commandModeItems(items, "title clear", ["title"]).map(({ id }) => id),
    ["command:title-clear"],
  );
  assert.deepEqual(
    commandModeItems(items, "Title: clear", ["title"]).map(({ id }) => id),
    ["typed-command:title", "command:title-clear"],
  );
  assert.equal(commandModeItems(items, "titles anything", ["title"]), null);
});

test("title event replay materializes the latest prefix per URL", () => {
  const text = [
    JSON.stringify({ timestamp: "2026-10-01T00:00:00Z", url: "https://a.test/", prefix: "A" }),
    "{bad json",
    JSON.stringify({ url: ["https://a.test/"], prefix: "Invalid URL field" }),
    JSON.stringify({ timestamp: "2026-10-02T00:00:00Z", url: "https://b.test/", prefix: "B" }),
    JSON.stringify({ timestamp: "2026-10-03T00:00:00Z", url: "https://a.test/", prefix: null }),
  ].join("\n");
  assert.deepEqual(replayTitleEvents(text), { "https://b.test/": "B" });
});

test("action log append preserves existing bytes and closes the file", async () => {
  const calls = [];
  const writable = {
    async seek(position) {
      calls.push(["seek", position]);
    },
    async write(text) {
      calls.push(["write", text]);
    },
    async close() {
      calls.push(["close"]);
    },
    async abort() {
      calls.push(["abort"]);
    },
  };
  const directory = {
    async getFileHandle(name, options) {
      assert.equal(name, "actions-2026-10.jsonl");
      assert.deepEqual(options, { create: true });
      return {
        async getFile() {
          return { size: 123 };
        },
        async createWritable(options) {
          assert.deepEqual(options, { keepExistingData: true });
          return writable;
        },
      };
    },
  };

  await appendText(directory, "actions-2026-10.jsonl", "{\"ok\":true}\n");
  assert.deepEqual(calls, [
    ["seek", 123],
    ["write", "{\"ok\":true}\n"],
    ["close"],
  ]);
});

test("worker keeps a durable pending queue and schedules one-shot UTC log sync", () => {
  const worker = readFileSync(new URL("./service-worker.js", import.meta.url), "utf8");
  assert.match(worker, /pendingLogs/);
  assert.match(worker, /chrome\.alarms\.create\(LOG_SYNC_ALARM, \{ when: nextUtcMidnight\(\) \}\)/);
  assert.match(worker, /actions-\$\{month\}\.jsonl/);
  assert.match(worker, /current\.filter\(\(\{ eventId \}\) => !written\.has\(eventId\)\)/);
});

test("concurrent palette runs retain every action and its usage count", async () => {
  const h = await workerHarness();
  const item = { id: "command:copy-current-page", type: "command", label: "Copy current page" };
  await Promise.all(Array.from({ length: 5 }, () => h.api.recordRun(item, { status: "success" })));
  assert.equal(h.values.logs.length, 5);
  assert.equal(h.values.pendingLogs.length, 5);
  assert.equal(h.values.usage[item.id].count, 5);
});

test("concurrent sync calls append once and failed writes remain queued", async () => {
  const h = await workerHarness();
  await h.api.recordRun({ id: "tab:1", type: "tab", label: "Tab" }, { status: "success" });
  const filename = `actions-${h.values.logs[0].timestamp.slice(0, 7)}.jsonl`;
  h.fail(filename);
  await assert.rejects(h.api.syncActionLogs(), /disk failure/);
  assert.equal(h.values.pendingLogs.length, 1);
  h.fail(null);
  await Promise.all([h.api.syncActionLogs(), h.api.syncActionLogs()]);
  assert.equal(h.root.files.get(filename).trim().split("\n").length, 1);
  assert.equal(h.values.pendingLogs.length, 0);
});

test("a log recorded during a file write stays queued for the next sync", async () => {
  const h = await workerHarness();
  const item = { id: "tab:1", type: "tab", label: "Tab" };
  await h.api.recordRun(item, { status: "success" });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  h.beforeWrite = () => {
    started.resolve();
    return resume.promise;
  };
  const sync = h.api.syncActionLogs();
  await started.promise;
  await h.api.recordRun(item, { status: "success" });
  resume.resolve();
  await sync;
  assert.deepEqual(h.values.pendingLogs.map(({ eventId }) => eventId), [h.values.logs[1].eventId]);
  assert.ok(h.alarm);
});

test("daily action log sync reschedules when the data folder is unavailable", async () => {
  const h = await workerHarness();
  await h.api.recordRun({ id: "tab:1", type: "tab", label: "Tab" }, { status: "success" });
  h.connect(false);
  h.alarm = null; // Chrome removes a one-shot alarm before firing it.
  await h.onAlarm({ name: "sync-action-logs" });
  assert.ok(h.alarm?.when > Date.now());
  assert.equal(h.values.pendingLogs.length, 1);
});

test("concurrent Title commands preserve preferences for both URLs", async () => {
  const h = await workerHarness();
  h.chrome.tabs.get = async (id) => ({ url: `https://example.test/${id}` });
  h.chrome.scripting = { executeScript: async () => [] };
  await Promise.all([
    h.api.runTitleCommand({ argument: "First", separator: ":" }, 1),
    h.api.runTitleCommand({ argument: "Second", separator: ":" }, 2),
  ]);
  assert.deepEqual(h.values.titlePrefixes, {
    "https://example.test/1": "First",
    "https://example.test/2": "Second",
  });
  assert.deepEqual(replayTitleEvents(h.root.files.get("titles.jsonl")), h.values.titlePrefixes);
});

test("a Title prefix preserves matching site text and follows same-document navigation", async () => {
  const { createContext, runInContext } = await import("node:vm");
  const h = await workerHarness();
  const page = createContext({ document: { title: "Fixture" }, location: { href: "https://example.test/first" } });
  const tab = () => ({ url: page.location.href, title: page.document.title });
  h.chrome.tabs.get = async () => tab();
  h.chrome.scripting = {
    executeScript: async ({ func, args }) => runInContext(`(${func})(...${JSON.stringify(args)})`, page),
  };
  await h.api.runTitleCommand({ argument: "Fixture", separator: ":" }, 1);
  assert.equal(page.document.title, "🔸Fixture🔸 Fixture");
  page.location.href = "https://example.test/second";
  await h.api.applyStoredTitlePrefix(1, tab());
  assert.equal(page.document.title, "Fixture");
  page.location.href = "https://example.test/first";
  await h.api.applyStoredTitlePrefix(1, tab());
  assert.equal(page.document.title, "🔸Fixture🔸 Fixture");
});

test("settings page selects a read-write directory and can force a sync", () => {
  const html = readFileSync(new URL("./settings.html", import.meta.url), "utf8");
  const script = readFileSync(new URL("./settings.js", import.meta.url), "utf8");
  assert.match(html, /id="choose"/);
  assert.match(html, /id="sync"/);
  assert.match(html, /<link rel="icon" href="icon\.svg"/);
  assert.match(script, /showDirectoryPicker/);
  assert.match(script, /mode: "readwrite"/);
  assert.match(script, /type: "sync-action-logs"/);
});

test("command mode drives palette results and sends typed input to the worker", () => {
  const source = readFileSync(new URL("./content-script.js", import.meta.url), "utf8");
  assert.match(source, /commandModeItems\([\s\S]*palette\.input\.value,[\s\S]*palette\.typedCommandNames/);
  assert.match(source, /type: "execute-typed-command", text: typedText, id: item\.id/);
});

test("discoverable parameterized commands can prefill or submit typed input", () => {
  const worker = readFileSync(new URL("./service-worker.js", import.meta.url), "utf8");
  const content = readFileSync(new URL("./content-script.js", import.meta.url), "utf8");
  assert.match(worker, /command\("title", "Title",[\s\S]*prefill: "Title: "/);
  assert.match(worker, /command\("title-clear", "Title clear",[\s\S]*typedCommand: "Title clear"/);
  assert.match(content, /if \(item\.prefill\)[\s\S]*palette\.input\.value = item\.prefill/);
  assert.match(content, /item\.type === "typed-command" \? palette\.input\.value : item\.typedCommand/);
  assert.match(worker, /commandMode: "title"/);
});

test("Title command persists exact-URL events and reapplies decorated prefixes", () => {
  const worker = readFileSync(new URL("./service-worker.js", import.meta.url), "utf8");
  assert.match(worker, /const TITLE_MARKER = "🔸"/);
  assert.match(worker, /title: \{ run: runTitleCommand \}/);
  assert.match(worker, /separator === " " && argument\.toLowerCase\(\) === "clear"/);
  assert.match(worker, /appendText\(await connectedDirectory\(\), "titles\.jsonl",/);
  assert.match(worker, /chrome\.tabs\.onUpdated\.addListener/);
  assert.match(worker, /const prefix = titlePrefixes\[url\]/);
  assert.match(worker, /const decorated = `\$\{TITLE_MARKER\}\$\{prefix\}`/);
  assert.match(worker, /args: \[url, previousPrefix, prefix, TITLE_MARKER\]/);
});

test("all logged palette actions preserve invoking page context and flat extra fields", () => {
  const worker = readFileSync(new URL("./service-worker.js", import.meta.url), "utf8");
  assert.match(worker, /const fields = await actionContextFields\(tabId\)/);
  assert.match(worker, /url: tab\.url \|\| tab\.pendingUrl \|\| ""/);
  assert.match(worker, /title: stripTitleMarker\(tab\.title \|\| ""\)/);
  assert.match(worker, /return title\.startsWith\(TITLE_MARKER\) \? title\.slice\(TITLE_MARKER\.length\) : title/);
  assert.match(worker, /fields = \{\},[\s\S]*const entry = \{[\s\S]*\.\.\.fields,[\s\S]*eventId:/);
  assert.match(worker, /const coreFields = \[[\s\S]*"url",[\s\S]*"title"/);
  assert.match(worker, /Object\.keys\(entry\)[\s\S]*!coreFields\.includes\(field\)/);
  assert.match(worker, /const fields = \[\.\.\.coreFields, \.\.\.extras\]/);
});

test("palette is injected on demand and replaces any previous instance", () => {
  const source = readFileSync(new URL("./content-script.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /BracketLeft|ctrlKey|shiftKey|open-palette/);
  assert.match(source, /querySelector\("anand-command-palette"\)\?\.remove\(\)/);
  assert.match(source, /void openPalette\(\)/);
});

test("search input stays in light DOM so host-page keyboard handlers recognize it", () => {
  const source = readFileSync(new URL("./content-script.js", import.meta.url), "utf8");
  assert.match(source, /input\.slot = "search"/);
  assert.match(source, /<slot name="search"><\/slot>/);
  assert.doesNotMatch(source, /shadow\.querySelector\("input"\)/);
});

test("hover is visual only; keyboard selection controls Enter", () => {
  const source = readFileSync(new URL("./content-script.js", import.meta.url), "utf8");
  assert.match(source, /\.result:hover \{ background:/);
  assert.doesNotMatch(source, /mouseenter/);
  assert.match(source, /button\.addEventListener\("click", \(\) => void execute\(index\)\)/);
  assert.match(source, /event\.key === "Enter"[\s\S]*execute\(palette\.selected\)/);
});

test("recent usage counts successful executions in the trailing quarter", () => {
  const now = Date.parse("2026-10-06T00:00:00Z");
  const logs = [
    { id: "command:a", status: "success", timestamp: new Date(now - 1 * 864e5).toISOString() },
    { id: "command:a", status: "success", timestamp: new Date(now - 89 * 864e5).toISOString() },
    { id: "command:a", status: "success", timestamp: new Date(now - 91 * 864e5).toISOString() },
    { id: "command:a", status: "error", timestamp: new Date(now - 2 * 864e5).toISOString() },
    { id: "command:b", status: "success", timestamp: new Date(now - 10 * 864e5).toISOString() },
  ];

  assert.deepEqual(recentUsageCounts(logs, now), { "command:a": 2, "command:b": 1 });
});

test("bookmarklet counts follow titles, including deleted and recreated bookmarks", () => {
  const now = Date.parse("2026-10-08T00:00:00Z");
  const logs = [
    { type: "bookmarklet", id: "bookmarklet:old", name: "ChatGPT scraper", status: "success", timestamp: new Date(now - 20_000).toISOString() },
    { type: "bookmarklet", id: "bookmarklet:new", name: "ChatGPT scraper", status: "success", timestamp: new Date(now - 10_000).toISOString() },
    { type: "bookmarklet", id: "bookmarklet:new", name: "ChatGPT scraper", status: "error", timestamp: new Date(now - 5000).toISOString() },
    { type: "bookmarklet", id: "bookmarklet:other", name: "Other", status: "success", timestamp: new Date(now - 1000).toISOString() },
    { type: "command", id: "command:test", name: "ChatGPT scraper", status: "success", timestamp: new Date(now - 1000).toISOString() },
  ];
  assert.deepEqual(recentUsageCounts(logs, now), {
    "bookmarklet-title:ChatGPT scraper": 2,
    "bookmarklet-title:Other": 1,
    "command:test": 1,
  });
  assert.equal(usageKey({ type: "bookmarklet", id: "bookmarklet:latest", label: "ChatGPT scraper" }), "bookmarklet-title:ChatGPT scraper");
  assert.equal(usageKey({ type: "command", id: "command:test", label: "ChatGPT scraper" }), "command:test");
});

test("worker uses title-based usage while retaining bookmark IDs for execution and repeat", () => {
  const worker = readFileSync(new URL("./service-worker.js", import.meta.url), "utf8");
  assert.match(worker, /const migratedUsage = migrateBookmarkletUsage\(usage, logs\)/);
  assert.match(worker, /recentUses: recentUses\[usageKey\(item\)\] \|\| 0/);
  assert.match(worker, /const key = usageKey\(item\)/);
  assert.match(worker, /id: `bookmarklet:\$\{node\.id\}`/);
  assert.match(worker, /chrome\.bookmarks\.get\(id\.slice\("bookmarklet:"\.length\)\)/);
  assert.match(worker, /if \(saveLast\) update\.lastRun = \{ id: item\.id \}/);
});

test("legacy bookmarklet frecency merges both IDs once under their shared title", () => {
  const now = Date.parse("2026-10-08T00:00:00Z");
  const usage = {
    "bookmarklet:old": { count: 7, lastUsed: now - 10_000 },
    "bookmarklet:new": { count: 3, lastUsed: now - 1000 },
    "bookmarklet-title:ChatGPT scraper": { count: 2, lastUsed: now },
    "command:test": { count: 8, lastUsed: now },
  };
  const logs = [
    { type: "bookmarklet", id: "bookmarklet:old", name: "ChatGPT scraper" },
    { type: "bookmarklet", id: "bookmarklet:old", name: "ChatGPT scraper" },
    { type: "bookmarklet", id: "bookmarklet:new", name: "ChatGPT scraper" },
  ];
  const migrated = migrateBookmarkletUsage(usage, logs);
  assert.deepEqual(migrated, {
    "bookmarklet-title:ChatGPT scraper": { count: 12, lastUsed: now },
    "command:test": { count: 8, lastUsed: now },
  });
  assert.equal(migrateBookmarkletUsage(migrated, logs), migrated);
  assert.ok(usage["bookmarklet:old"]); // Original storage value stays unchanged.
  assert.equal(rankItems([
    { id: "bookmarklet:replacement", type: "bookmarklet", label: "ChatGPT scraper" },
  ], "", migrated, now)[0].frecency > 0, true);
});

test("exact matches beat fuzzy and frecent matches", () => {
  const now = Date.parse("2026-10-05T12:00:00Z");
  const items = [
    { id: "a", type: "command", label: "Copy current page", texts: ["Copy current page"] },
    { id: "b", type: "command", label: "Copy links from current page", texts: ["Copy links from current page"] },
  ];
  const usage = {
    b: { count: 500, lastUsed: now },
  };
  assert.equal(rankItems(items, "copy current page", usage, now)[0].id, "a");
});

test("fuzzy search handles separators, reordered terms, and abbreviations", () => {
  const items = [
    { id: "one", type: "tab", label: "One-punch man", texts: ["One-punch man"] },
    { id: "pi", type: "tab", label: "Pi Durable Ideas", texts: ["Pi Durable Ideas"] },
    { id: "ocp", type: "command", label: "Open Command Palette", texts: ["Open Command Palette"] },
    {
      id: "ts",
      type: "tab",
      label: "TypeScript: Go to Definition",
      texts: ["TypeScript: Go to Definition"],
    },
  ];

  assert.equal(rankItems(items, "one punch", {}, 0)[0].id, "one");
  assert.equal(rankItems(items, "ideas pi", {}, 0)[0].id, "pi");
  assert.equal(rankItems(items, "ocp", {}, 0)[0].id, "ocp");
  assert.equal(rankItems(items, "ts def", {}, 0)[0].id, "ts");
});

test("multi-term search can match across title, group, and URL", () => {
  const item = {
    id: "tab:1",
    type: "tab",
    label: "Research notes",
    texts: ["Research notes", "AI work", "https://github.com/sanand0/research"],
  };
  assert.equal(rankItems([item], "git res", {}, 0)[0].id, item.id);
});

test("all fuzzy terms must match", () => {
  const item = {
    id: "tab:1",
    type: "tab",
    label: "Pi Durable Ideas",
    texts: ["Pi Durable Ideas"],
  };
  assert.deepEqual(rankItems([item], "ideas missing", {}, 0), []);
});

test("bookmarklet code is decoded once after removing javascript:", () => {
  assert.equal(
    bookmarkletCode("javascript:document.title%3D%27Executed%27%3B"),
    "document.title='Executed';",
  );
  assert.equal(
    bookmarkletCode("javascript:javascript:%20(function()%7Breturn%201%7D)()"),
    "javascript: (function(){return 1})()",
  );
});

test("bookmarklets are found recursively only below Bookmarklets folders on bookmarks bars", () => {
  const bookmarklet = (id) => ({ id, title: id, url: "javascript:void%200" });
  const root = {
    children: [
      {
        folderType: "bookmarks-bar",
        children: [
          {
            title: "Bookmarks",
            children: [
              { title: "Bookmarklets", children: [bookmarklet("nested")] },
              bookmarklet("outside-folder"),
            ],
          },
          { title: "Bookmarklets", children: [bookmarklet("direct")] },
        ],
      },
      {
        folderType: "other",
        children: [{ title: "Bookmarklets", children: [bookmarklet("wrong-root")] }],
      },
    ],
  };

  assert.deepEqual(findBookmarklets(root).map(({ id }) => id), ["nested", "direct"]);
});

test("prefixes scope the palette", () => {
  const items = [
    { id: "tab:1", type: "tab", label: "GitHub", texts: ["GitHub"] },
    { id: "bookmark:1", type: "bookmarklet", label: "GitHub", texts: ["GitHub"] },
    { id: "command:1", type: "command", label: "GitHub", texts: ["GitHub"] },
  ];
  assert.deepEqual(rankItems(items, "@git", {}, 0).map(({ id }) => id), ["tab:1"]);
  assert.deepEqual(rankItems(items, "!git", {}, 0).map(({ id }) => id), ["bookmark:1"]);
  assert.deepEqual(rankItems(items, ">git", {}, 0).map(({ id }) => id), ["command:1"]);
});

test("tab search matches title, group, and URL", () => {
  const item = {
    id: "tab:1",
    type: "tab",
    label: "Issue 123",
    texts: ["Issue 123", "AI research", "https://github.com/sanand0/research/issues/123"],
  };
  assert.equal(rankItems([item], "issue", {}, 0)[0].id, item.id);
  assert.equal(rankItems([item], "research", {}, 0)[0].id, item.id);
  assert.equal(rankItems([item], "github.com", {}, 0)[0].id, item.id);
});

test("frecency breaks ties between equally relevant matches", () => {
  const now = Date.parse("2026-10-05T12:00:00Z");
  const items = [
    { id: "old", type: "command", label: "Copy alpha", texts: ["Copy alpha"] },
    { id: "recent", type: "command", label: "Copy beta", texts: ["Copy beta"] },
  ];
  const usage = {
    old: { count: 20, lastUsed: now - 90 * 864e5 },
    recent: { count: 3, lastUsed: now - 60_000 },
  };
  assert.equal(rankItems(items, "copy", usage, now)[0].id, "recent");
});

test("empty search is ordered by frecency", () => {
  const now = Date.parse("2026-10-05T12:00:00Z");
  const items = [
    { id: "old", type: "command", label: "Old", texts: ["Old"] },
    { id: "recent", type: "command", label: "Recent", texts: ["Recent"] },
  ];
  const usage = {
    old: { count: 20, lastUsed: now - 90 * 864e5 },
    recent: { count: 3, lastUsed: now - 60_000 },
  };
  assert.equal(rankItems(items, "", usage, now)[0].id, "recent");
});

test("Toggle Github maps repositories and standard GitHub Pages sites", () => {
  assert.deepEqual(githubTarget("https://github.com/sanand0/llmevals/issues/12"), {
    url: "https://sanand0.github.io/llmevals/",
    verify: true,
  });
  assert.deepEqual(githubTarget("https://sanand0.github.io/llmevals/foo/"), {
    url: "https://github.com/sanand0/llmevals",
    verify: false,
  });
  assert.deepEqual(githubTarget("https://github.com/sanand0/sanand0.github.io"), {
    url: "https://sanand0.github.io/",
    verify: true,
  });
  assert.equal(githubTarget("https://example.com/"), null);
});

test("Toggle AI Chat maps ChatGPT and Claude conversations to matching Plutonium chats and back", () => {
  const plutonium = "https://plutonium.tail87dc61.ts.net:8443/chats/#/c/abc-123";
  assert.deepEqual(aiChatTarget("https://chatgpt.com/c/abc-123"), {
    url: plutonium,
    site: "chatgpt",
  });
  assert.deepEqual(aiChatTarget("https://claude.ai/chat/abc-123"), {
    url: plutonium,
    site: "claude",
  });
  assert.deepEqual(aiChatTarget(plutonium, "chatgpt"), {
    url: "https://chatgpt.com/c/abc-123",
    site: null,
  });
  assert.deepEqual(aiChatTarget(plutonium, "claude"), {
    url: "https://claude.ai/chat/abc-123",
    site: null,
  });
  assert.equal(aiChatTarget(plutonium), null);
  assert.equal(aiChatTarget("https://chatgpt.com/"), null);
  assert.equal(aiChatTarget("https://chatgpt.com:444/c/abc-123"), null);
  assert.equal(aiChatTarget("https://plutonium.tail87dc61.ts.net:8443/other/#/c/abc-123", "chatgpt"), null);
  assert.equal(aiChatTarget("https://example.com/chat/abc-123"), null);
});

// Native objects stay native: safety decisions never flatten messages or union trees.
test("ChatGPT snapshot classification distinguishes trees, branches and partial pages", () => {
  const { chatgptSnapshot } = globalThis.AnandPaletteCore;
  const id = "12345678-1234-1234-1234-123456789abc";
  const tree = { conversation_id: id, mapping: { r: { id: "r", parent: null, children: ["a"], message: null }, a: { id: "a", parent: "r", children: [], message: { id: "a", content: { content_type: "future", secret: [1] } } } }, current_node: "a" };
  assert.equal(chatgptSnapshot(tree, id).coverage, "tree");
  assert.equal(chatgptSnapshot({ ...tree, current_node: "missing" }, id).coverage, "partial");
  assert.equal(chatgptSnapshot({ ...tree, mapping: { ...tree.mapping, a: { ...tree.mapping.a, children: ["missing"] } } }, id).coverage, "partial");
  const branch = { conversation_id: id, messages: [{ id: "a", status: "finished_successfully", content: { content_type: "future", nested: [1] } }], current_node: "a", page_info: { has_previous_page: false, has_next_page: false } };
  assert.equal(chatgptSnapshot(branch, id).coverage, "branch");
  const placeholder = { id: "a", author: { role: "tool" }, channel: "final", content: { content_type: "multimodal_text", parts: [] } };
  assert.equal(chatgptSnapshot({ ...branch, messages: [placeholder] }, id).coverage, "partial");
  assert.equal(chatgptSnapshot({ ...branch, page_info: { has_previous_page: true, has_next_page: false } }, id).coverage, "partial");
  assert.equal(chatgptSnapshot({ ...branch, messages: [...branch.messages, { ...branch.messages[0], id: "b" }] }, id).coverage, "partial");
  assert.equal(chatgptSnapshot({ ...branch, messages: [{ id: "a", status: "in_progress" }] }, id).coverage, "partial");
  assert.equal(chatgptSnapshot(branch, "87654321-1234-1234-1234-123456789abc"), null);
  assert.equal(chatgptSnapshot({ ...branch, is_temporary_chat: true }, id), null);
});

test("ChatGPT promotion accepts newer complete snapshots and holds delayed or ambiguous captures", () => {
  const { chatgptPromotion } = globalThis.AnandPaletteCore;
  const old = { coverage: "tree", startedAt: 10, finishedAt: 20, updateTime: 5, messages: { a: { content: { parts: ["long response"] } } } };
  const next = { ...old, startedAt: 30, finishedAt: 40, updateTime: 6 };
  assert.equal(chatgptPromotion(null, next), "promote");
  assert.equal(chatgptPromotion(old, next), "promote");
  assert.equal(chatgptPromotion(old, { ...next, startedAt: 15 }), "overlapping-or-delayed");
  assert.equal(chatgptPromotion(old, { ...next, updateTime: 4 }), "older-server-time");
  assert.equal(chatgptPromotion(old, { ...next, messages: {} }), "promote");
  assert.equal(chatgptPromotion(old, { ...next, updateTime: 5, messages: {} }), "missing-messages");
  assert.equal(chatgptPromotion(old, { ...next, coverage: "branch" }), "lower-coverage");
  const edited = { ...next, messages: { a: { content: { parts: ["short"] } } } };
  assert.equal(chatgptPromotion(old, edited), "promote");
  assert.equal(chatgptPromotion(old, { ...edited, updateTime: 5 }), "changed-message-content");
  assert.equal(chatgptPromotion(old, { ...edited, updateTime: null }), "changed-message-content");
  assert.equal(chatgptPromotion(old, { ...next, coverage: "partial" }), "partial");
});

// Execute the actual MAIN-world hook against native Response/ReadableStream objects.
async function captureHarness(fetch, url = "https://chatgpt.com/c/12345678-1234-1234-1234-123456789abc", extra = {}) {
  const { runInNewContext } = await import("node:vm");
  const records = [];
  const listeners = new Map();
  const window = {
    postMessage: (data) => { if (data.record) records.push(data.record); },
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type) => listeners.delete(type),
  };
  const context = { window, location: new URL(url), fetch, crypto, Response, Request, URL, URLSearchParams, TextDecoder, TextEncoder, atob, btoa, structuredClone, setTimeout, clearTimeout, ...extra };
  runInNewContext(readFileSync(new URL("./chatgpt-capture.js", import.meta.url), "utf8"), context);
  const host = new URL(url).hostname;
  const site = host === "chatgpt.com" ? "chatgpt" : host === "gemini.google.com" ? "gemini" : "claude";
  listeners.get("message")({ source: window, origin: context.location.origin, data: { channel: `anand-${site}-backup-v1`, control: "ready" } });
  const done = async () => {
    for (let attempt = 0; attempt < 100 && !records.some((r) => r.kind === "end"); attempt++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(records.some((r) => r.kind === "end"), "capture finished");
    return records;
  };
  return { context, records, done, stop: () => listeners.get("message")?.({ source: window, origin: context.location.origin, data: { channel: `anand-${site}-backup-v1`, control: "stop" } }) };
}

test("ChatGPT hook preserves original promise and page response, including large Unicode JSON", async () => {
  const raw = JSON.stringify({ future: "🧬日本語".repeat(70_000) });
  const original = Promise.resolve(new Response(raw, { headers: { "content-type": "application/json" } }));
  const h = await captureHarness(() => original);
  assert.equal(h.context.fetch("/backend-api/conversations/12345678-1234-1234-1234-123456789abc"), original);
  assert.equal(await (await original).text(), raw);
  const records = await h.done();
  assert.equal(records.filter((r) => r.kind === "chunk").map((r) => r.text).join(""), raw);
  assert.ok(records.every((r) => !r.text || r.text.length <= 128 * 1024));
  assert.equal(records.at(-1).complete, true);
});

test("Dots captures room history as a chatcli branch when room identity arrives later", async () => {
  const w = await workerHarness();
  w.values.chatgptBackupEnabled = true;
  const dotsPage = `/dots/${"a".repeat(64)}~${"b".repeat(32)}`;
  const room = w.id.replaceAll("-", "");
  const path = `/backend-api/messaging/rooms/${room}`;
  const item = (id, account_user_id, hour, text) => ({
    id, account_user_id, role: "user", created_at: `2026-12-04T0${hour}:00:00Z`, content: { text, attachments: [] },
  });
  const items = [item("room/1", "owner", 1, "Hello"), item("room/2", "dot", 2, "Hi")];
  items.push({ ...item("room/3", "dot", 3, "Deleted"), deleted_at: "2026-12-04T04:00:00Z" });
  const history = { items, prev_cursor: null, next_cursor: null };
  const detail = { id: room, type: "DM", creator_account_user_id: "owner", members: [{ account_user_id: "owner" }, { account_user_id: "dot" }], assistant_name: "Example Dot", magic_link_url: "DO-NOT-SAVE" };
  const capture = async (route, body, page = dotsPage) => {
    const h = await captureHarness(() => Promise.resolve(Response.json(body)), `https://chatgpt.com${page}`);
    assert.deepEqual(await (await h.context.fetch(route)).json(), body);
    return h;
  };
  const relay = async (h) => {
    for (const record of await h.done()) await w.api.receiveChatgptCapture(record, { tab: { id: 1 } });
    await w.api.serialBackup(() => w.api.flushChatgptCaptures());
  };
  await relay(await capture(`${path}/messages?limit=30`, history));
  const raw = w.root.dirs.get("chatgpt-raw");
  assert.equal(raw.files.has(`${w.id}.json`), false);
  const metadata = await capture(path, detail);
  await relay(metadata);
  assert.doesNotMatch(JSON.stringify(metadata.records), /DO-NOT-SAVE/);
  const saved = JSON.parse(raw.files.get(`${w.id}.json`));
  assert.equal(saved.conversation_id, w.id);
  assert.equal(saved.dots_url, `https://chatgpt.com${dotsPage}`);
  assert.equal(saved.title, "Dots — Example Dot");
  assert.equal(saved.update_time, Date.parse(items[2].deleted_at) / 1000);
  assert.deepEqual(saved.messages.map((m) => [m.author.role, ...m.content.parts]), [["user", "Hello"], ["assistant", "Hi"]]);
  assert.equal(JSON.parse(raw.files.get(`${w.id}.backup.json`)).coverage, "branch");
  await relay(await capture(`${path}/messages?cursor=older`, { ...history, prev_cursor: "more" }));
  assert.equal(JSON.parse(raw.files.get(`${w.id}.backup.json`)).coverage, "branch");
  const versions = [...raw.dirs.get("versions").dirs.get(w.id).files.values()].map(JSON.parse);
  assert.ok(versions.some((version) => version.page_info.has_previous_page && version.page_info.start_cursor === "more"));
  const floating = await capture(path, detail, "/");
  assert.ok((await floating.done()).some((r) => r.kind === "chunk"));
  for (const [route, page] of [
    [path, "/share/12345678-1234-1234-1234-123456789abc"],
    [`${path}/live`, dotsPage],
    [`${path}/aeon/prepare`, dotsPage],
    ["/backend-api/tbo/dot_123456/environment/status", dotsPage],
    ["/backend-api/tbo/dot_123456/passwords", dotsPage],
  ]) {
    const h = await capture(route, {}, page);
    assert.equal(h.records.length, 0);
  }
});

test("ChatGPT raw SSE keeps unknown events and omits split transport credentials before relay", async () => {
  const secret = 'data: {"type":"resume_conversation_token","token":"NEVER-PERSIST-THIS"}\r\n\r\n';
  const content = 'event: future\r\ndata: {"unknown":{"nested":[1,"🧬"]}}\r\n\r\ndata: [DONE]\n\n';
  const bytes = new TextEncoder().encode(secret + content);
  let offset = 0;
  const response = new Response(new ReadableStream({ pull(c) { if (offset < bytes.length) c.enqueue(bytes.slice(offset, ++offset)); else c.close(); } }), { headers: { "content-type": "text/event-stream" } });
  const h = await captureHarness(() => Promise.resolve(response));
  await h.context.fetch("/backend-api/f/conversation", { method: "POST", body: JSON.stringify({ messages: [{ content: { content_type: "future", parts: [1] } }], authorization: "DO-NOT-COPY" }) });
  const records = await h.done();
  assert.equal(records.filter((r) => r.kind === "chunk").map((r) => r.text).join(""), content);
  assert.doesNotMatch(JSON.stringify(records), /NEVER-PERSIST-THIS|DO-NOT-COPY/);
  assert.equal(records.find((r) => r.kind === "diagnostic").omittedTransportEvents, 1);
  assert.equal(records[0].request.messages[0].content.content_type, "future");
  assert.equal(records.at(-1).stream.doneSeen, true);
  assert.equal(records.at(-1).stream.readerEnd, "eof");
});

test("ChatGPT stores generation evidence and distinguishes an abort after DONE from interruption", async () => {
  const w = await workerHarness();
  w.values.chatgptBackupEnabled = true;
  const parentId = crypto.randomUUID();
  const finalId = crypto.randomUUID();
  const event = (data) => `data: ${JSON.stringify(data)}\r\n\r\n`;
  const marker = (message_id, marker, conversation_id = w.id) => event({ type: "message_marker", conversation_id, message_id, marker });
  const final = marker(finalId, "final_channel_token") + marker(finalId, "last_token");
  const stop = event({ type: "message_stream_complete", conversation_id: w.id }) + "data: [DONE]\r\n\r\n";
  for (const [prefix, doneSeen, messageStreamComplete, serverConversationId, finalMessageId] of [
    [final + stop, true, true, w.id, finalId],
    [final + "data: [DON", false, false, w.id, finalId],
    [final + marker(crypto.randomUUID(), "last_token", crypto.randomUUID()) + stop, true, true, null, null],
    [final + marker(parentId, "final_channel_token") + marker(parentId, "last_token") + stop, true, true, w.id, null],
  ]) {
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(prefix));
        setTimeout(() => controller.error(new DOMException("aborted", "AbortError")), 20);
      },
    }), { headers: { "content-type": "text/event-stream" } });
    const hook = await captureHarness(() => Promise.resolve(response));
    const page = await hook.context.fetch("/backend-api/f/conversation", {
      method: "POST", body: JSON.stringify({ conversation_id: w.id, parent_message_id: parentId }),
    });
    await assert.rejects(page.text(), { name: "AbortError" });
    const records = await hook.done();
    const end = records.at(-1);
    const stream = { serverConversationId, requestParentId: parentId, finalMessageId, doneSeen, messageStreamComplete, readerEnd: "aborted" };
    assert.equal(end.complete, false);
    assert.deepEqual(JSON.parse(JSON.stringify(end.stream)), stream);
    assert.equal(records.filter((r) => r.kind === "chunk").map((r) => r.text).join(""), prefix);
    for (const record of records) await w.api.receiveChatgptCapture(record, { tab: { id: 1 } });
    await w.api.serialBackup(() => w.api.flushChatgptCaptures());
    const raw = w.root.dirs.get("chatgpt-raw");
    const dir = raw.dirs.get("events").dirs.get(`1-${end.captureId}`);
    assert.deepEqual(JSON.parse(dir.files.get(`${String(end.index).padStart(5, "0")}.json`)).stream, stream);
    assert.equal(raw.files.has(`${w.id}.json`), false);
  }
});

test("ChatGPT hook excludes unrelated/auth traffic, shared pages and temporary requests; stop restores fetch", async () => {
  const original = () => Promise.resolve(new Response("{}"));
  const h = await captureHarness(original);
  await h.context.fetch("/api/auth/session");
  await h.context.fetch("/backend-api/conversations", { method: "POST" });
  await h.context.fetch("https://example.org/backend-api/f/conversation");
  await h.context.fetch("/backend-api/f/conversation", { method: "POST", body: '{"history_and_training_disabled":true}' });
  assert.equal(h.records.length, 0);
  h.stop();
  assert.equal(h.context.fetch, original);
  const shared = await captureHarness(original, "https://chatgpt.com/share/12345678-1234-1234-1234-123456789abc");
  await shared.context.fetch("/backend-api/conversation/12345678-1234-1234-1234-123456789abc");
  assert.equal(shared.records.length, 0);
});

test("ChatGPT request failures propagate unchanged and produce provisional diagnostics", async () => {
  const error = new TypeError("offline");
  const h = await captureHarness(() => Promise.reject(error));
  await assert.rejects(h.context.fetch("/backend-api/f/conversation", { method: "POST" }), (e) => e === error);
  const records = await h.done();
  assert.equal(records.at(-1).complete, false);
  assert.match(records.at(-1).reason, /rejected/);
});

test("ChatGPT enforces the SSE record limit even when a complete record arrives in one read", async () => {
  const small = "data: {}\n\n";
  const oversized = `data: "${"界".repeat(375_000)}"\n\n`;
  const raw = small + oversized;
  const hook = await captureHarness(() => Promise.resolve(new Response(raw, { headers: { "content-type": "text/event-stream" } })));
  const page = await hook.context.fetch("/backend-api/f/conversation", { method: "POST" });
  assert.equal(await page.text(), raw);
  const records = await hook.done();
  assert.equal(records.at(-1).complete, false);
  assert.match(records.at(-1).reason, /SSE record exceeded/);
  assert.equal(records.filter((record) => record.kind === "chunk").map((record) => record.text).join(""), small);
});

async function workerHarness() {
  const { runInNewContext } = await import("node:vm");
  const { readText, writeText } = await import("./filesystem.js");
  const values = {};
  const writes = [];
  let connected = true;
  let failFilename = null;
  class Directory {
    files = new Map();
    dirs = new Map();
    constructor(path = "") { this.path = path; }
    async getDirectoryHandle(name, { create } = {}) {
      if (!this.dirs.has(name)) {
        if (!create) throw new DOMException("Missing", "NotFoundError");
        this.dirs.set(name, new Directory(`${this.path}/${name}`));
      }
      return this.dirs.get(name);
    }
    async getFileHandle(name, { create } = {}) {
      if (!this.files.has(name)) {
        if (!create) throw new DOMException("Missing", "NotFoundError");
        this.files.set(name, "");
      }
      return {
        getFile: async () => ({ text: async () => this.files.get(name), size: this.files.get(name).length }),
        createWritable: async ({ keepExistingData } = {}) => {
          let next = keepExistingData ? this.files.get(name) : "";
          let offset = 0;
          return {
            seek: async (position) => { offset = position; },
            write: async (text) => { next = next.slice(0, offset) + text; },
            close: async () => {
              if (name === failFilename) throw new DOMException("Simulated disk failure", "QuotaExceededError");
              if (harness.beforeWrite) await harness.beforeWrite();
              this.files.set(name, next); writes.push(`${this.path}/${name}`);
            },
            abort: async () => {},
          };
        },
      };
    }
  }
  const harness = { alarm: null };
  const root = new Directory();
  const event = { addListener() {} };
  const chrome = {
    commands: { onCommand: event }, tabs: { onUpdated: event, onRemoved: event },
    alarms: {
      onAlarm: { addListener(listener) { harness.onAlarm = listener; } },
      get: async () => harness.alarm,
      create: async (_name, data) => { harness.alarm = data; },
      clear: async () => { harness.alarm = null; },
    },
    runtime: { onStartup: event, onInstalled: event, onMessage: event, getManifest: () => ({ version: "test" }) },
    storage: { local: {
      getKeys: async () => Object.keys(values),
      get: async (keys) => Object.fromEntries((keys === null ? Object.keys(values) : typeof keys === "string" ? [keys] : keys).filter((key) => Object.hasOwn(values, key)).map((key) => [key, structuredClone(values[key])])),
      set: async (data) => Object.assign(values, structuredClone(data)),
      remove: async (keys) => { for (const key of Array.isArray(keys) ? keys : [keys]) delete values[key]; },
    } },
  };
  const source = readFileSync(new URL("./service-worker.js", import.meta.url), "utf8").replace(/^import "\.\/palette-core.js";\n/m, "").replace(/import \{[\s\S]*?\} from "\.\/(filesystem|meet-recording).js";\n/g, "");
  const context = { chrome, crypto, TextEncoder, DOMException, console, MEET_ALARM: "meet-test", AnandPaletteCore: globalThis.AnandPaletteCore, appendText, readText, writeText, getDataDirectory: async () => connected ? root : null, getDirectoryPermission: async () => "granted" };
  const api = runInNewContext(`${source}\n;({saveChatgptSnapshot,flushChatgptCaptures,receiveChatgptCapture,serialBackup,injectBackupIntoOpenTabs,recordRun,syncActionLogs,runTitleCommand,applyStoredTitlePrefix})`, context);
  const id = "12345678-1234-1234-1234-123456789abc";
  const branch = { conversation_id: id, title: "Original", update_time: 1, messages: [{ id: "a", status: "finished_successfully", content: { content_type: "future", parts: ["original"], nested: { kept: true } } }], current_node: "a", page_info: { has_previous_page: false, has_next_page: false } };
  const save = async (value, startedAt = 100, finishedAt = 200) => api.saveChatgptSnapshot(root, JSON.stringify(value), globalThis.AnandPaletteCore.chatgptSnapshot(value, id), { captureId: crypto.randomUUID(), tabId: 1, path: `/backend-api/conversations/${id}`, startedAt, finishedAt });
  return Object.assign(harness, { api, chrome, root, values, writes, branch, id, save, connect: (value) => { connected = value; }, fail: (name) => { failFilename = name; } });
}

test("ChatGPT disk versions deduplicate and retain exact native objects after a branch change", async () => {
  const h = await workerHarness();
  await h.save(h.branch);
  const native = h.root.files.get(`${h.id}.json`);
  const count = h.writes.filter((p) => p === `/${h.id}.json`).length;
  await h.save(h.branch, 300, 400);
  assert.equal(h.writes.filter((p) => p === `/${h.id}.json`).length, count);
  assert.deepEqual(JSON.parse(native), h.branch);
  const history = h.root.dirs.get("versions").dirs.get(h.id);
  assert.equal(history.files.size, 1);
  const rename = { ...h.branch, title: "Renamed", update_time: 2 };
  await h.save(rename, 500, 600);
  assert.equal(JSON.parse(h.root.files.get(`${h.id}.json`)).title, "Renamed");
  assert.equal(history.files.size, 2);
  const deleted = { ...rename, messages: [{ ...rename.messages[0], id: "b" }], current_node: "b", update_time: 3 };
  Object.assign(h.values[`chatgpt-state:${h.id}`], { needsReview: "missing-messages", candidateMeta: { coverage: "branch" } });
  await h.save(deleted, 700, 800);
  assert.equal(JSON.parse(h.root.files.get(`${h.id}.json`)).current_node, "b");
  assert.equal(h.values[`chatgpt-state:${h.id}`].needsReview, undefined);
  assert.equal(h.values[`chatgpt-state:${h.id}`].candidateMeta, undefined);
  assert.ok([...history.files.values()].includes(native));
  assert.equal(history.files.size, 3);
  // Server times alone cannot rescue a delayed response or a conflicting body.
  await h.save({ ...rename, title: "Delayed", update_time: 100 }, 550, 900);
  assert.equal(JSON.parse(h.root.files.get(`${h.id}.json`)).current_node, "b");
  const observations = [...h.root.dirs.get("observations").files.values()].map(JSON.parse);
  assert.equal(observations.at(-1).decision, "overlapping-or-delayed");
});

test("ChatGPT recovers a native/meta commit gap and never overwrites corrupt current data", async () => {
  const h = await workerHarness();
  await h.save(h.branch);
  const rename = { ...h.branch, title: "Commit gap", update_time: 2 };
  h.fail(`${h.id}.backup.json`);
  await assert.rejects(h.save(rename, 300, 400), /disk failure/);
  assert.equal(JSON.parse(h.root.files.get(`${h.id}.json`)).title, "Commit gap");
  h.fail(null);
  await h.save(rename, 300, 400);
  assert.equal(h.values[`chatgpt-state:${h.id}`].integrityError, null);
  h.root.files.set(`${h.id}.json`, "corrupted original");
  await h.save({ ...rename, title: "Candidate" }, 500, 600);
  assert.equal(h.root.files.get(`${h.id}.json`), "corrupted original");
  assert.equal(h.values[`chatgpt-state:${h.id}`].integrityError, "unreadable-current-or-metadata");
});

test("ChatGPT durable queue handles out-of-order fragments, concurrent tabs, unavailable directory and restart", async () => {
  const h = await workerHarness();
  h.values.chatgptBackupEnabled = true;
  const captureId = crypto.randomUUID();
  const base = { captureId, path: `/backend-api/conversations/${h.id}`, method: "GET", startedAt: 100 };
  const records = [
    { ...base, index: 0, kind: "start" },
    { ...base, index: 1, kind: "headers", status: 200 },
    { ...base, index: 2, kind: "chunk", text: JSON.stringify(h.branch) },
    { ...base, index: 3, kind: "end", complete: true, finishedAt: 200 },
  ];
  const sender = { tab: { id: 1 } };
  h.connect(false);
  for (const record of [records[3], records[1], records[0]]) await h.api.receiveChatgptCapture(record, sender);
  await h.api.serialBackup(async () => {});
  assert.equal(Object.keys(h.values).filter((key) => key.startsWith("chatgpt-pending:")).length, 3);
  h.connect(true);
  await h.api.flushChatgptCaptures();
  assert.ok(!h.root.dirs.get("chatgpt-raw").files.has(`${h.id}.json`));
  // A late fragment completes the response; a second tab cannot collide with its keys.
  await Promise.all([
    h.api.receiveChatgptCapture(records[2], sender),
    h.api.receiveChatgptCapture({ ...records[0], method: "POST", path: "/backend-api/f/conversation" }, { tab: { id: 2 } }),
  ]);
  await h.api.serialBackup(async () => {});
  const raw = h.root.dirs.get("chatgpt-raw");
  assert.deepEqual(JSON.parse(raw.files.get(`${h.id}.json`)), h.branch);
  assert.ok(raw.dirs.get("events").dirs.has(`2-${captureId}`));
  // Simulate persisted unfinished data surviving a worker/browser restart.
  const abandonedId = crypto.randomUUID();
  h.values[`chatgpt-pending:3:${abandonedId}:00000`] = { ...records[0], tabId: 3, captureId: abandonedId };
  await h.api.flushChatgptCaptures(true);
  assert.ok(raw.dirs.get("events").dirs.get(`3-${abandonedId}`).files.has("00000.json"));
  assert.equal(Object.keys(h.values).filter((key) => key.startsWith("chatgpt-pending:")).length, 0);
  assert.ok(raw.dirs.get("diagnostics").files.size > 0);
});

test("ChatGPT paginated responses retain native shape and request identity without claiming completeness", async () => {
  const h = await workerHarness();
  const page = { messages: h.branch.messages, page_info: { has_previous_page: false, has_next_page: true }, future: { page: true } };
  const info = globalThis.AnandPaletteCore.chatgptSnapshot(page, h.id, true);
  assert.equal(info.id, h.id);
  assert.equal(info.coverage, "partial");
  await h.api.saveChatgptSnapshot(h.root, JSON.stringify(page), info, { path: `/backend-api/conversations/${h.id}/messages`, query: { before: "cursor" }, captureId: crypto.randomUUID(), startedAt: 100, finishedAt: 200 });
  assert.deepEqual(JSON.parse(h.root.files.get(`${h.id}.json`)), page);
  assert.equal(h.values[`chatgpt-state:${h.id}`].provisional, true);
  assert.equal(JSON.parse(h.root.files.get(`${h.id}.backup.json`)).query.before, "cursor");
  assert.ok(!Object.hasOwn(JSON.parse(h.root.files.get(`${h.id}.json`)), "conversation_id"));
});

test("ChatGPT preserves distinct large numeric literals without parsed-number deduplication", async () => {
  const h = await workerHarness();
  for (const literal of ["9007199254740992", "9007199254740993"]) {
    const raw = JSON.stringify(h.branch).replace('"update_time":1', `"update_time":1,"future_integer":${literal}`);
    const value = JSON.parse(raw);
    await h.api.saveChatgptSnapshot(h.root, raw, globalThis.AnandPaletteCore.chatgptSnapshot(value, h.id), { captureId: crypto.randomUUID(), startedAt: 100, finishedAt: 200 });
  }
  const history = h.root.dirs.get("versions").dirs.get(h.id);
  assert.equal(history.files.size, 2);
  assert.ok([...history.files.values()].some((raw) => raw.includes("9007199254740993")));
});

test("ChatGPT interrupted streams retain delivered complete events and HTTP errors stay provisional", async () => {
  const prefix = 'data: {"future":"kept"}\n\n';
  const response = new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(prefix)); setTimeout(() => c.error(new Error("stream interrupted")), 20); } }), { headers: { "content-type": "text/event-stream" } });
  const h = await captureHarness(() => Promise.resolve(response));
  const page = await h.context.fetch("/backend-api/f/conversation", { method: "POST" });
  await assert.rejects(page.text(), /interrupted/);
  const records = await h.done();
  assert.equal(records.filter((r) => r.kind === "chunk").map((r) => r.text).join(""), prefix);
  assert.equal(records.at(-1).complete, false);
  const failure = await captureHarness(() => Promise.resolve(new Response('{"error":{"future":"diagnostic"}}', { status: 404, headers: { "content-type": "application/json" } })));
  await failure.context.fetch("/backend-api/conversation/12345678-1234-1234-1234-123456789abc");
  const failed = await failure.done();
  assert.equal(failed.find((r) => r.kind === "headers").status, 404);
  assert.match(failed.filter((r) => r.kind === "chunk").map((r) => r.text).join(""), /diagnostic/);
});

test("ChatGPT keeps interrupted SSE tails and partial pages without replacing the current snapshot", async () => {
  const prefix = 'event: delta\ndata: {"future":"unfinished';
  const response = new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(prefix)); setTimeout(() => c.error(new Error("interrupted tail")), 20); } }), { headers: { "content-type": "text/event-stream" } });
  const h = await captureHarness(() => Promise.resolve(response));
  const page = await h.context.fetch("/backend-api/f/conversation", { method: "POST" });
  await assert.rejects(page.text(), /interrupted/);
  const records = await h.done();
  assert.equal(records.filter((r) => r.kind === "chunk").map((r) => r.text).join(""), prefix);
  assert.equal(records.find((r) => r.incompleteSseCharacters).incompleteSseCharacters, prefix.length);
  const w = await workerHarness();
  await w.save(w.branch);
  await w.save({ ...w.branch, update_time: 2, current_node: "b", messages: [{ ...w.branch.messages[0], id: "b" }] }, 300, 400);
  await w.save({ ...w.branch, update_time: 3, page_info: { has_previous_page: true, has_next_page: false } }, 500, 600);
  assert.equal(JSON.parse(w.root.files.get(`${w.id}.json`)).current_node, "b");
  assert.equal(w.values[`chatgpt-state:${w.id}`].provisional, true);
});

test("ChatGPT malformed incoming snapshots are diagnostic-only; branched conversation IDs stay separate", async () => {
  const h = await workerHarness();
  h.values.chatgptBackupEnabled = true;
  const captureId = crypto.randomUUID();
  const records = [
    { kind: "start", index: 0 }, { kind: "headers", index: 1, status: 200 },
    { kind: "chunk", index: 2, text: '{"mapping":' },
    { kind: "end", index: 3, complete: true, finishedAt: 200 },
  ];
  for (const record of records) await h.api.receiveChatgptCapture({ ...record, captureId, method: "GET", path: `/backend-api/conversation/${h.id}`, startedAt: 100 }, { tab: { id: 1 } });
  await h.api.serialBackup(async () => {});
  const raw = h.root.dirs.get("chatgpt-raw");
  assert.ok(!raw.files.has(`${h.id}.json`));
  const capture = raw.dirs.get("events").dirs.get(`1-${captureId}`);
  assert.match(capture.files.get("diagnostic.json"), /Malformed JSON/);
  assert.match(capture.files.get("00002.json"), /mapping/);
  await h.save(h.branch);
  const otherId = "87654321-1234-1234-1234-123456789abc";
  const other = { ...h.branch, conversation_id: otherId, branched_from: h.id };
  await h.api.saveChatgptSnapshot(h.root, JSON.stringify(other), globalThis.AnandPaletteCore.chatgptSnapshot(other, otherId), { captureId: crypto.randomUUID(), startedAt: 300, finishedAt: 400 });
  assert.equal(JSON.parse(h.root.files.get(`${otherId}.json`)).branched_from, h.id);
  assert.equal(JSON.parse(h.root.files.get(`${h.id}.json`)).conversation_id, h.id);
});

test("malformed snapshot fields cannot block later backups", async () => {
  const h = await workerHarness();
  h.values.chatgptBackupEnabled = true;
  const malformed = {
    id: h.id, current_node: "child",
    mapping: {
      child: { id: "child", children: [], parent: "root", message: null },
      root: { id: "root", children: 0, parent: null, message: null },
    },
  };
  for (const [value, startedAt] of [[malformed, 10], [h.branch, 30]]) {
    const base = { captureId: crypto.randomUUID(), method: "GET", path: `/backend-api/conversation/${h.id}`, startedAt };
    const records = [
      { kind: "start", index: 0 }, { kind: "headers", index: 1, status: 200 },
      { kind: "chunk", index: 2, text: JSON.stringify(value) },
      { kind: "end", index: 3, complete: true, finishedAt: startedAt + 1 },
    ];
    for (const record of records) await h.api.receiveChatgptCapture({ ...base, ...record }, { tab: { id: 1 } });
    await h.api.serialBackup(() => h.api.flushChatgptCaptures());
  }
  assert.deepEqual(JSON.parse(h.root.dirs.get("chatgpt-raw").files.get(`${h.id}.json`)), h.branch);
  const { claudeSnapshot } = globalThis.AnandPaletteCore;
  const value = { uuid: h.id, chat_messages: [{ uuid: "m", sender: "assistant", content: {} }] };
  assert.equal(claudeSnapshot(value, h.id).coverage, "partial");
  value.chat_messages[0].content = [null, { stopped: false }];
  assert.equal(claudeSnapshot(value, h.id).coverage, "partial");
});

test("ChatGPT alternative tree selection preserves unknown sibling branches", () => {
  const { chatgptSnapshot, chatgptPromotion } = globalThis.AnandPaletteCore;
  const id = "12345678-1234-1234-1234-123456789abc";
  const tree = { conversation_id: id, mapping: { r: { id: "r", parent: null, children: ["a", "b"], message: null }, a: { id: "a", parent: "r", children: [], message: { id: "a", content: { content_type: "future", parts: [1] } } }, b: { id: "b", parent: "r", children: [], message: { id: "b", content: { content_type: "future", parts: [2] } } } }, current_node: "a" };
  const before = { ...chatgptSnapshot(tree, id), startedAt: 100, finishedAt: 200 };
  const after = { ...chatgptSnapshot({ ...tree, current_node: "b" }, id), startedAt: 300, finishedAt: 400 };
  assert.equal(after.coverage, "tree");
  assert.equal(chatgptPromotion(before, after), "promote");
  assert.deepEqual(Object.keys(after.messages).sort(), ["a", "b"]);
});

test("ChatGPT capture byte limit cannot truncate the page response or claim completion", async () => {
  const megabyte = new Uint8Array(1024 * 1024).fill(65);
  let count = 0;
  const response = new Response(new ReadableStream({ pull(c) { if (count++ < 34) c.enqueue(megabyte); else c.close(); } }), { headers: { "content-type": "application/json" } });
  const h = await captureHarness(() => Promise.resolve(response));
  const page = await h.context.fetch("/backend-api/conversation/12345678-1234-1234-1234-123456789abc");
  assert.equal((await page.text()).length, 34 * 1024 * 1024);
  const records = await h.done();
  assert.equal(records.at(-1).complete, false);
  assert.match(records.at(-1).reason, /32 MiB/);
  assert.equal(records.filter((r) => r.kind === "chunk").reduce((n, r) => n + r.text.length, 0), 32 * 1024 * 1024);
});

test("ChatGPT never overwrites the only good current copy when its retained version is corrupt", async () => {
  const h = await workerHarness();
  await h.save(h.branch);
  const current = h.root.files.get(`${h.id}.json`);
  const hash = h.values[`chatgpt-state:${h.id}`].hash;
  h.root.dirs.get("versions").dirs.get(h.id).files.set(`${hash}.json`, "corrupt version");
  await h.save({ ...h.branch, title: "New snapshot", update_time: 2 }, 300, 400);
  assert.equal(h.root.files.get(`${h.id}.json`), current);
  assert.equal(h.values[`chatgpt-state:${h.id}`].integrityError, "corrupt-previous-version");
});

test("Claude native cache and exports retain tool content and identify partial branch coverage", () => {
  const { claudeSnapshot } = globalThis.AnandPaletteCore;
  const id = "12345678-1234-1234-1234-123456789abc";
  const messages = [{ uuid: "m", parent_message_uuid: null, sender: "assistant", content: [{ type: "tool_use", input: { future: [1] } }], attachments: [{ extracted_content: "kept" }], files: [{ file_uuid: "f" }] }];
  const cache = { kind: "hub_transcript", conversationUuid: id, messages, treeSize: 2, historyWindow: { mode: "full" }, facts: { future: true } };
  assert.equal(claudeSnapshot(cache, id).coverage, "branch"); // treeSize also counts unloaded alternatives.
  assert.equal(claudeSnapshot({ ...cache, treeSize: 1 }, id).coverage, "branch");
  assert.equal(claudeSnapshot({ ...cache, historyWindow: { mode: "windowed" } }, id).coverage, "partial");
  assert.equal(claudeSnapshot({ ...cache, messages: [{ ...messages[0], parent_message_uuid: "missing" }] }, id).coverage, "partial");
  assert.equal(claudeSnapshot({ ...cache, messages: [{ ...messages[0], content: [{ type: "text", text: "partial", stopped: false }] }] }, id).coverage, "partial");
  assert.equal(claudeSnapshot({ uuid: id, chat_messages: messages, updated_at: "2026-11-17T00:00:00Z" }, id).coverage, "branch");
  assert.equal(claudeSnapshot(cache, "87654321-1234-1234-1234-123456789abc"), null);
});

test("Claude binary RPC is preserved byte-for-byte without delaying or altering the page", async () => {
  const bytes = new Uint8Array([1, 0, 0, 0, 8, 31, 139, 8, 255, 128, 0, 254, 37]);
  const response = new Response(bytes, { headers: { "content-type": "application/connect+proto" } });
  const original = Promise.resolve(response);
  const h = await captureHarness(() => original, "https://claude.ai/chat/12345678-1234-1234-1234-123456789abc");
  assert.equal(h.context.fetch("/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline", { method: "POST", body: bytes }), original);
  assert.deepEqual(new Uint8Array(await (await original).arrayBuffer()), bytes);
  const records = await h.done();
  assert.equal(records.find((r) => r.kind === "headers").encoding, "base64");
  assert.deepEqual(Buffer.concat(records.filter((r) => r.kind === "chunk").map((r) => Buffer.from(r.text, r.encoding))), Buffer.from(bytes));
});

test("Claude cache observation touches only committed conversation trees and restores native IDB methods", async () => {
  const org = "aaaaaaaa-1234-1234-1234-123456789abc";
  const id = "12345678-1234-1234-1234-123456789abc";
  const tree = { kind: "hub_transcript", conversationUuid: id, messages: [{ uuid: "m", content: [{ type: "tool_use", input: { future: [1] } }], files_v2: [{ id: "asset" }] }], treeSize: 1, historyWindow: { mode: "full" } };
  const record = { orgUuid: org, conversationUuid: id, tree, fetchedAt: 10, conversationUpdatedAt: 20, sessionMarker: "DO-NOT-PERSIST" };
  class Store {
    constructor(db = "claude-conversation-store", name = "trees") { this.name = name; this.transaction = new EventTarget(); this.transaction.db = { name: db }; }
    get() { this.request = new EventTarget(); return this.request; }
    put() { this.request = new EventTarget(); return this.request; }
    add() { this.request = new EventTarget(); return this.request; }
  }
  const get = Store.prototype.get;
  const h = await captureHarness(() => Promise.resolve(new Response("{}")), `https://claude.ai/chat/${id}`, { IDBObjectStore: Store, indexedDB: { databases: async () => [] }, document: { readyState: "complete" } });
  const unrelated = new Store("claude-device-binding", "trees");
  const unrelatedRequest = unrelated.get(id); unrelatedRequest.result = record; unrelatedRequest.dispatchEvent(new Event("success"));
  assert.equal(h.records.length, 0);
  const store = new Store();
  const request = store.get(id);
  assert.equal(request, store.request);
  request.result = record; request.dispatchEvent(new Event("success"));
  const records = await h.done();
  assert.deepEqual(JSON.parse(records.filter((r) => r.kind === "chunk").map((r) => r.text).join("")), tree);
  assert.doesNotMatch(JSON.stringify(records), /DO-NOT-PERSIST/);
  assert.equal(records[0].cache.fetchedAt, 10);
  const before = h.records.length;
  const replacement = structuredClone(record);
  replacement.tree.messages[0].content[0].input.future.push(2);
  store.put(replacement);
  replacement.tree.messages[0].content[0].input.future.push(3);
  assert.equal(h.records.length, before);
  store.transaction.dispatchEvent(new Event("complete"));
  const added = h.records.slice(before);
  assert.deepEqual(JSON.parse(added.filter((r) => r.kind === "chunk").map((r) => r.text).join("")), { ...tree, messages: [{ ...tree.messages[0], content: [{ type: "tool_use", input: { future: [1, 2] } }] }] });
  h.stop();
  assert.equal(Store.prototype.get, get);
});

test("Claude backups use organization scope, preserve binary events, and never touch ChatGPT state", async () => {
  const h = await workerHarness();
  h.values.claudeBackupEnabled = true;
  const org = "aaaaaaaa-1234-1234-1234-123456789abc";
  const tree = { kind: "hub_transcript", conversationUuid: h.id, messages: [{ uuid: "m", content: [{ type: "future", nested: [1] }] }], treeSize: 1, historyWindow: { mode: "full" } };
  const saveCache = async (snapshot, updateTime, startedAt) => {
    const start = { path: `/local/claude-conversation-store/trees/${org}/${h.id}`, method: "CACHE",
      cache: { conversationUpdatedAt: updateTime, fetchedAt: startedAt }, startedAt, captureId: crypto.randomUUID() };
    const records = [{ kind: "start", index: 0 }, { kind: "headers", index: 1, status: 200 },
      { kind: "chunk", index: 2, text: JSON.stringify(snapshot) }, { kind: "end", index: 3, complete: true, finishedAt: startedAt + 1 }];
    for (const record of records) await h.api.receiveChatgptCapture({ ...start, ...record }, { tab: { id: 1 } }, "claude");
    await h.api.serialBackup(async () => {});
  };
  await saveCache(tree, 10, 100);
  const root = h.root.dirs.get("claude-raw");
  const scope = root.dirs.get(org);
  assert.deepEqual(JSON.parse(scope.files.get(`${h.id}.json`)), tree);
  const edited = { ...tree, messages: [{ uuid: "n", content: [{ type: "text", text: "Edited" }] }] };
  await saveCache(edited, 20, 200);
  assert.deepEqual(JSON.parse(scope.files.get(`${h.id}.json`)), edited);
  assert.ok([...scope.dirs.get("versions").dirs.get(h.id).files.values()].includes(JSON.stringify(tree)));
  assert.ok(h.values[`claude-state:${org}:${h.id}`].hash);
  assert.ok(!Object.keys(h.values).some((k) => k.startsWith("chatgpt")));
  const bytes = Buffer.from([0, 255, 128, 9]);
  const rpc = { captureId: crypto.randomUUID(), method: "POST", path: "/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/StreamTimeline", startedAt: 300 };
  await h.api.receiveChatgptCapture({ ...rpc, kind: "chunk", index: 1, encoding: "base64", text: bytes.toString("base64") }, { tab: { id: 2 } }, "claude");
  await h.api.serialBackup(async () => {});
  const raw = JSON.parse(root.dirs.get("events").dirs.get(`2-${rpc.captureId}`).files.get("00001.json"));
  assert.deepEqual(Buffer.from(raw.text, raw.encoding), bytes);
});

test("Claude accepts newer edits and deletions while holding stale cache and same-time conflicts", () => {
  const { chatgptPromotion } = globalThis.AnandPaletteCore;
  const old = { coverage: "branch", fetchedAt: 20, startedAt: 10, finishedAt: 20, updateTime: 1, messages: { a: { content: [1], files_v2: [{ uuid: "f" }] } } };
  const next = { ...old, fetchedAt: 30, startedAt: 30, finishedAt: 40 };
  assert.equal(chatgptPromotion(old, { ...next, fetchedAt: 10 }), "older-cache-time");
  assert.equal(chatgptPromotion(old, { ...next, messages: { a: { content: [1] } } }), "changed-message-files_v2");
  assert.equal(chatgptPromotion(old, { ...next, updateTime: 2, messages: {} }), "promote");
  assert.equal(chatgptPromotion(old, { ...next, updateTime: 2, fetchedAt: 10, messages: {} }), "older-cache-time");
});

test("Backup activation skips unloaded/restored tabs and isolates a per-tab injection failure", async () => {
  const h = await workerHarness();
  h.chrome.tabs.query = async () => [{ id: 1, status: "unloaded" }, { id: 2, status: "complete", discarded: true }, { id: 3, status: "complete" }, { id: 4, status: "complete" }];
  const attempted = [];
  h.chrome.scripting = { executeScript: async ({ target }) => { attempted.push(target.tabId); if (target.tabId === 3) throw new Error("Page closed"); } };
  await h.api.injectBackupIntoOpenTabs("claude");
  assert.deepEqual(attempted, [3, 4, 4]);
  assert.equal(h.values.claudeBackupError.tabId, 3);
});

test("Claude parent cycles stay provisional while legitimate interrupted/scheduled histories remain valid", () => {
  const { claudeSnapshot } = globalThis.AnandPaletteCore;
  const id = "12345678-1234-1234-1234-123456789abc";
  const conversation = { kind: "hub_transcript", conversationUuid: id, treeSize: 2, historyWindow: { mode: "full" }, messages: [{ uuid: "a", parent_message_uuid: "b", sender: "assistant", content: [] }, { uuid: "b", parent_message_uuid: "a", sender: "assistant", content: [] }] };
  assert.equal(claudeSnapshot(conversation, id).coverage, "partial");
  conversation.messages[0].parent_message_uuid = null;
  assert.equal(claudeSnapshot(conversation, id).coverage, "branch");
});

test("Claude diagnostic identity follows the response path across an in-tab navigation", async () => {
  const h = await workerHarness();
  h.values.claudeBackupEnabled = true;
  const org = "aaaaaaaa-1234-1234-1234-123456789abc";
  const other = "87654321-1234-1234-1234-123456789abc";
  const source = { captureId: crypto.randomUUID(), path: `/api/organizations/${org}/chat_conversations/${other}/completion`, method: "POST", startedAt: 1, pageConversationId: h.id };
  await h.api.receiveChatgptCapture({ ...source, kind: "chunk", index: 1, text: 'data: {"future":"retained"}\n\n' }, { tab: { id: 1 } }, "claude");
  await h.api.serialBackup(async () => {});
  assert.ok(h.values[`claude-state:${org}:${other}`].provisional);
  assert.ok(!h.values[`claude-state:${org}:${h.id}`]);
});

test("ChatGPT adopts a finished turn and a filled final image without accepting unrelated edits", () => {
  const { chatgptPromotion } = globalThis.AnandPaletteCore;
  const message = { author: { role: "assistant" }, status: "in_progress", create_time: 10,
    metadata: { parent_id: "prompt" }, content: { content_type: "thoughts", thoughts: [] } };
  const prior = { coverage: "partial", finishedAt: 20, updateTime: 1, messages: { a: message } };
  const final = { ...message, status: "finished_successfully", content: { content_type: "text", parts: ["done"] } };
  const next = { coverage: "branch", startedAt: 30, updateTime: 1, messages: { a: final } };
  assert.equal(chatgptPromotion(prior, next), "promote");
  assert.equal(chatgptPromotion(prior, { ...next, messages: { a: { ...final, metadata: { parent_id: "edit" } } } }), "changed-message-content");
  assert.equal(chatgptPromotion({ ...prior, messages: { a: final } }, { ...next, messages: { a: message } }), "changed-message-content");
  const placeholder = { ...final, author: { role: "tool" }, channel: "final",
    content: { content_type: "multimodal_text", parts: [] } };
  const image = { ...placeholder, content: { ...placeholder.content,
    parts: [{ content_type: "image_asset_pointer", asset_pointer: "file-service://asset" }] } };
  assert.equal(chatgptPromotion({ ...prior, messages: { a: placeholder } }, { ...next, messages: { a: image } }), "promote");
  assert.equal(chatgptPromotion(prior, { ...next, messages: { a: image } }), "promote");
});

test("ChatGPT catalog keeps observed titles and merges numeric timestamps through the disk queue", async () => {
  const h = await workerHarness();
  h.values.chatgptBackupEnabled = true;
  const raw = await h.root.getDirectoryHandle("chatgpt-raw", { create: true });
  const untouched = crypto.randomUUID();
  raw.files.set("catalog.json", JSON.stringify({ [h.id]: 5, [untouched]: 2 }));
  for (const [seconds, title, expected] of [
    [4, "stale legacy title", 5],
    [5, "first title", { updateTime: 5, title: "first title" }],
    [6, "renamed title", { updateTime: 6, title: "renamed title" }],
    [5, "stale title", { updateTime: 6, title: "renamed title" }],
    [7, undefined, { updateTime: 7, title: "renamed title" }],
  ]) {
    const page = { items: [{ id: h.id, update_time: new Date(seconds * 1000).toISOString(), ...(title !== undefined && { title }), future: "private data" },
      { id: crypto.randomUUID(), update_time: new Date().toISOString(), title: "temporary title", is_temporary_chat: true }] };
    const response = new Response(JSON.stringify(page), { headers: { "content-type": "application/json" } });
    const hook = await captureHarness(() => Promise.resolve(response));
    assert.deepEqual(await (await hook.context.fetch("/backend-api/conversations?offset=0")).json(), page);
    const records = await hook.done();
    assert.deepEqual(JSON.parse(records.find((record) => record.kind === "chunk").text), [{ id: h.id, updateTime: seconds, title: title ?? null }]);
    for (const r of records) await h.api.receiveChatgptCapture(r, { tab: { id: 1 } });
    await h.api.serialBackup(() => h.api.flushChatgptCaptures());
    assert.deepEqual(JSON.parse(raw.files.get("catalog.json")), { [h.id]: expected, [untouched]: 2 });
  }
  assert.equal(raw.dirs.has("events"), false);
});

test("Sidebar renames are archived as events for the target conversation without marking the transcript provisional", async () => {
  const h = await workerHarness();
  const org = crypto.randomUUID();
  const other = crypto.randomUUID();
  for (const [site, url, method, request, response, status] of [
    ["chatgpt", `/backend-api/conversation/id/${h.id}/rename`, "POST", { title: "New title" }, {}, 200],
    ["claude", `/api/organizations/${org}/chat_conversations/${h.id}`, "PUT", { name: "New name" },
      { uuid: h.id, name: "New name", updated_at: new Date().toISOString(), chat_messages: [] }, 202],
  ]) {
    h.values[`${site}BackupEnabled`] = true;
    const origin = site === "chatgpt" ? `https://chatgpt.com/c/${other}` : `https://claude.ai/chat/${other}`;
    const hook = await captureHarness(() => Promise.resolve(new Response(JSON.stringify(response), { status })), origin);
    assert.equal((await hook.context.fetch(url, { method, body: JSON.stringify(request) })).status, status);
    const records = await hook.done();
    for (const record of records) await h.api.receiveChatgptCapture(record, { tab: { id: 2 } }, site);
    await h.api.serialBackup(() => h.api.flushChatgptCaptures(false, site));
    const raw = h.root.dirs.get(`${site}-raw`);
    const files = raw.dirs.get("events").dirs.get(`2-${records[0].captureId}`).files;
    assert.deepEqual(JSON.parse(files.get("00000.json")).request, request);
    assert.equal(JSON.parse(files.get("00000.json")).pageConversationId, other);
    assert.equal(Object.keys(h.values).some(key => key.startsWith(`${site}-state:`)), false);
  }
});

test("Claude list pages archive titles separately from native trees, scoped to the URL organization", async () => {
  const h = await workerHarness();
  h.values.claudeBackupEnabled = true;
  const org = crypto.randomUUID();
  const otherOrg = crypto.randomUUID();
  const temporary = crypto.randomUUID();
  const path = (org) => `/api/organizations/${org}/chat_conversations_v2`;
  const stamp = (seconds) => new Date(seconds * 1000).toISOString();
  const archivePage = async (org, title, seconds, status = 200) => {
    const page = { data: [
      { uuid: h.id, ...(title !== undefined && { name: title }), updated_at: stamp(seconds), summary: "private summary" },
      { uuid: temporary, name: "temporary title", updated_at: stamp(seconds), is_temporary: true },
      { uuid: "invalid", name: "invalid title", updated_at: stamp(seconds) },
    ], has_more: true };
    const response = new Response(JSON.stringify(page), { status, headers: { "content-type": "application/json" } });
    const hook = await captureHarness(() => Promise.resolve(response), `https://claude.ai/chat/${h.id}`);
    assert.deepEqual(await (await hook.context.fetch(`${path(org)}?offset=30`)).json(), page);
    const records = await hook.done();
    assert.doesNotMatch(JSON.stringify(records), /private summary|temporary title|invalid title/);
    for (const record of records) await h.api.receiveChatgptCapture({ ...record, organizationId: otherOrg }, { tab: { id: 1 } }, "claude");
    assert.equal((await h.api.serialBackup(() => h.api.flushChatgptCaptures(false, "claude"))).pending, 0);
  };
  await archivePage(org, "original title", 1);
  await archivePage(org, "renamed title", 2);
  await archivePage(org, "stale title", 1);
  await archivePage(org, undefined, 3);
  await archivePage(org, "failed response title", 4, 500);
  await archivePage(otherOrg, "other organization title", 1);
  const root = h.root.dirs.get("claude-raw");
  assert.deepEqual(JSON.parse(root.dirs.get(org).files.get("catalog.json")), {
    [h.id]: { updateTime: 2000, title: "renamed title" },
  });
  assert.deepEqual(JSON.parse(root.dirs.get(otherOrg).files.get("catalog.json")), {
    [h.id]: { updateTime: 1000, title: "other organization title" },
  });
  assert.equal(root.dirs.has("events"), false);
  assert.equal(root.dirs.get(org).files.has(`${h.id}.json`), false);
});

test("Meet Markdown keeps real observation times, corrections and privacy boundaries", async () => {
  const { captionName, renderCaptionMarkdown } = await import("./meet-recording.js");
  const startedAt = Date.parse("2026-11-13T02:00:00.123Z");
  const session = {
    id: "12345678-1234-1234-1234-123456789abc", code: "abc-defg-hij", startedAt,
    lastObservedAt: startedAt + 4000, revision: 10, title: "Weekly *sync*", participants: ["Riley [Ops]"],
    markers: [{ kind: "pause", at: startedAt + 1000 }, { kind: "resume", at: startedAt + 3000 }],
  };
  assert.equal(captionName(session), "gmeet-abc-defg-hij-2026-11-13-02-00-00.md");
  const output = renderCaptionMarkdown(session, [
    { at: startedAt, speaker: "Riley [Ops]", text: "Kickoff at 10." },
    { at: startedAt + 4000, speaker: "Avery", text: "<script> corrected" },
  ]);
  assert.match(output, /\*\*Started\*\*: 2026-11-13T02:00:00\.123Z/);
  assert.match(output, /\*\*Last observed\*\*: 2026-11-13T02:00:04\.123Z/);
  assert.match(output, /Kickoff at 10\.[\s\S]*Paused[\s\S]*Resumed[\s\S]*## Avery \[0:04\]/);
  assert.match(output, /&lt;script&gt; corrected/);
  assert.doesNotMatch(output, /\*\*Ended\*\*/);
});

test("toolbar configuration is visible without a disclosure", () => {
  const html = readFileSync(new URL("./settings.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /<details\b/);
  for (const id of ["meet-enable", "meet-retry", "chatgpt-enable", "claude-enable", "open-settings"]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
});

test("Meet caption diagnostics allow caption controls and measurements only", async () => {
  const { captionDiagnostic } = await import("./meet-diagnostics.js");
  assert.deepEqual(captionDiagnostic({
    kind: "row", change: "edit", row: 4, chars: 12, previousChars: 11,
    language: "es-ES", text: "an observed phrase", speaker: "a participant",
  }), { kind: "row", change: "edit", row: 4, chars: 12, previousChars: 11,
    language: "es-ES", coalesced: false, speakerChanged: false });
  const state = captionDiagnostic({ kind: "state", status: "on", controls: [
    { label: "Translated captions", selected: "true" },
    { label: "More options for a participant" },
  ] });
  assert.deepEqual(state.controls.map(({ label, selected }) => [label, selected]), [["Translated captions", "true"]]);
  assert.deepEqual(captionDiagnostic({
    kind: "boundary", boundary: 2, source: "resume", reason: "no-stable-anchor",
    changed: true, visibleChars: 28, capturedChars: 0, text: "off the record", speaker: "a participant",
  }), { kind: "boundary", boundary: 2, source: "resume", reason: "no-stable-anchor",
    changed: true, method: undefined, visibleChars: 28, capturedChars: 0 });
  assert.equal(captionDiagnostic({ kind: "boundary", boundary: 2, source: "pause", reason: "baseline" }), null);
  assert.equal(captionDiagnostic({ kind: "boundary", boundary: 2, source: "resume", reason: "raw content" }), null);
  assert.equal(captionDiagnostic({ kind: "network", url: "local-fixture" }), null);
});

test("ChatGPT and Claude capture recognizable account IDs across personal and workspace accounts without persisting secrets", async () => {
  const w = await workerHarness();
  w.values.chatgptBackupEnabled = true;
  w.values.claudeBackupEnabled = true;

  const personalWs = "9103f648-8583-4ae2-9148-7208d096b692";
  const teamWs = "bbbbbbbb-8583-4ae2-9148-7208d096b692";
  const routes = {
    "/backend-api/me": {
      id: "user-9z5qNWPgXt0Yg2OU2qdScSt7",
      email: "root.node@gmail.com",
      name: "Anand S",
      phone_number: "+15550001111",
      access_token: "SECRET-TOKEN",
    },
    "/backend-api/wham/accounts/check": {
      accounts: [
        { id: personalWs, account_user_id: `user-9z5qNWPgXt0Yg2OU2qdScSt7__${personalWs}`, structure: "personal", name: null },
        { id: teamWs, account_user_id: `user-9z5qNWPgXt0Yg2OU2qdScSt7__${teamWs}`, structure: "workspace", name: "Straive" },
      ],
      default_account_id: personalWs,
    },
    [`/backend-api/conversations/${w.id}`]: w.branch,
  };
  const hook = await captureHarness((input) => {
    const u = new URL(typeof input === "string" ? input : input.url, "https://chatgpt.com");
    return Promise.resolve(Response.json(routes[u.pathname] || {}));
  }, `https://chatgpt.com/c/${w.id}`, { Headers });

  const relayNew = async (instance, site = "chatgpt") => {
    const startIdx = instance._relayed ?? 0;
    for (let n = 0; n < 100 && instance.records.slice(startIdx).filter((r) => r.kind === "end").length === 0; n++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const batch = instance.records.slice(startIdx);
    instance._relayed = instance.records.length;
    for (const r of batch) await w.api.receiveChatgptCapture(r, { tab: { id: 1 } }, site);
    await w.api.serialBackup(() => w.api.flushChatgptCaptures(false, site));
    return batch;
  };

  await hook.context.fetch("/backend-api/me");
  const meRecords = await relayNew(hook);
  assert.doesNotMatch(JSON.stringify(meRecords), /\+15550001111|SECRET-TOKEN/);

  await hook.context.fetch("/backend-api/wham/accounts/check");
  await relayNew(hook);

  // Personal workspace request -> recognizable email ID
  await hook.context.fetch(`/backend-api/conversations/${w.id}`, {
    headers: new Headers({ "ChatGPT-Account-Id": personalWs }),
  });
  await relayNew(hook);

  const chatgptRaw = w.root.dirs.get("chatgpt-raw");
  const metaPersonal = JSON.parse(chatgptRaw.files.get(`${w.id}.backup.json`));
  assert.equal(metaPersonal.accountId, "root.node@gmail.com");
  assert.equal(metaPersonal.account.userId, "user-9z5qNWPgXt0Yg2OU2qdScSt7");

  // Team workspace request on another conversation -> email (Workspace)
  const teamConvId = "87654321-1234-1234-1234-123456789abc";
  routes[`/backend-api/conversations/${teamConvId}`] = { ...w.branch, conversation_id: teamConvId };
  await hook.context.fetch(`/backend-api/conversations/${teamConvId}`, {
    headers: { "chatgpt-account-id": teamWs },
  });
  await relayNew(hook);

  const metaTeam = JSON.parse(chatgptRaw.files.get(`${teamConvId}.backup.json`));
  assert.equal(metaTeam.accountId, "root.node@gmail.com (Straive)");
  const accountsFile = JSON.parse(chatgptRaw.files.get("accounts.json"));
  assert.ok(accountsFile.accounts["root.node@gmail.com"]);
  assert.ok(accountsFile.accounts["root.node@gmail.com (Straive)"]);

  // Claude bootstrap + preload seeding
  const org = "ed20bd8b-2f6d-45b1-8f86-4e90225ae6d5";
  const claudeHook = await captureHarness(
    () => Promise.resolve(Response.json({
      account: {
        uuid: "c31d198b-5716-43d5-a43c-6a67a242fa66",
        tagged_id: "user_01R6RRiFu16SBQrpf6598zJq",
        email_address: "sanand@s-anand.net",
        full_name: "Anand S",
        memberships: [{ organization: { uuid: org, name: "Anand Org" } }],
      },
      session_token: "CLAUDE-SECRET",
    })),
    "https://claude.ai/duet?pane=tasks",
    { document: { cookie: `lastActiveOrg=${org}; sessionKey=DO-NOT-READ`, readyState: "complete" } },
  );
  await claudeHook.context.fetch(`/edge-api/bootstrap/${org}/app_start`);
  const claudeRecords = await relayNew(claudeHook, "claude");
  assert.doesNotMatch(JSON.stringify(claudeRecords), /CLAUDE-SECRET|DO-NOT-READ/);
  const claudeAccounts = JSON.parse(w.root.dirs.get("claude-raw").files.get("accounts.json"));
  assert.equal(claudeAccounts.accounts["sanand@s-anand.net"].organizationId, org);
  assert.equal(claudeAccounts.accounts["sanand@s-anand.net"].accountUuid, "c31d198b-5716-43d5-a43c-6a67a242fa66");
});

test("Dots resolves member name over generic ChatGPT assistant_name and applies live WebSocket and POST messages", async () => {
  const w = await workerHarness();
  w.values.chatgptBackupEnabled = true;
  const dotId = `${"5".repeat(64)}~${"6".repeat(32)}`;
  const dotsPage = `/dots/${dotId}`;
  const roomUuid = "6b10e60a-9be0-83ec-a114-ab520ceebfd9";
  const roomHex = roomUuid.replaceAll("-", "");
  const path = `/backend-api/messaging/rooms/${roomHex}`;

  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      FakeWebSocket.instances.push(this);
    }
  }
  FakeWebSocket.instances = [];

  const responses = new Map([
    ["/backend-api/me", { id: "user-owner12345", email: "root.node@gmail.com", name: "Anand S" }],
    [path, {
      id: roomHex,
      type: "DM",
      creator_account_user_id: "user-owner12345",
      assistant_name: "ChatGPT",
      magic_link_token: "NEVER-SAVE",
      members: [
        { account_user_id: "user-owner12345", role: "member", name: "Anand S" },
        { account_user_id: "tbo-maya", role: "dot", name: "Maya", aeon_id: dotId },
      ],
    }],
    [`${path}/messages`, {
      prev_cursor: null,
      next_cursor: null,
      items: [
        { id: "m1", account_user_id: "user-owner12345", role: "user", created_at: "2026-12-18T01:00:00Z", content: { text: "Morning Maya", attachments: [] } },
        { id: "m2", account_user_id: "tbo-maya", role: "assistant", created_at: "2026-12-18T01:01:00Z", content: { text: "Ready!", attachments: [] } },
      ],
    }],
  ]);

  const hook = await captureHarness((input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url, "https://chatgpt.com");
    if (init?.method === "POST" && u.pathname === `${path}/messages`) {
      return Promise.resolve(Response.json({
        message: { id: "m3", account_user_id: "user-owner12345", role: "user", created_at: "2026-12-18T01:02:00Z", content: { text: "Check tasks", attachments: [] } },
      }));
    }
    return Promise.resolve(Response.json(responses.get(u.pathname) || {}));
  }, `https://chatgpt.com${dotsPage}`, { WebSocket: FakeWebSocket });

  let cursor = 0;
  const flushHook = async () => {
    await new Promise((r) => setTimeout(r, 15));
    const batch = hook.records.slice(cursor);
    cursor = hook.records.length;
    for (const r of batch) await w.api.receiveChatgptCapture(r, { tab: { id: 1 } }, "chatgpt");
    await w.api.serialBackup(() => w.api.flushChatgptCaptures(false, "chatgpt"));
  };

  await hook.context.fetch("/backend-api/me");
  await hook.context.fetch(path);
  await hook.context.fetch(`${path}/messages?limit=30`);
  await flushHook();

  const raw = w.root.dirs.get("chatgpt-raw");
  const initial = JSON.parse(raw.files.get(`${roomUuid}.json`));
  assert.equal(initial.title, "Dots — Maya");
  assert.equal(initial.dot_id, dotId);
  assert.equal(initial.account_id, "root.node@gmail.com");
  assert.equal(JSON.parse(raw.files.get(`${roomUuid}.backup.json`)).coverage, "branch");
  assert.equal(JSON.parse(raw.files.get(`${roomUuid}.backup.json`)).accountId, "root.node@gmail.com");

  // Outgoing POST message updates the room branch without reloading
  await hook.context.fetch(`${path}/messages`, { method: "POST", body: JSON.stringify({ text: "Check tasks" }) });
  await flushHook();
  assert.equal(JSON.parse(raw.files.get(`${roomUuid}.json`)).messages.length, 3);

  // Incoming WebSocket message-add, message-update, and room-live events
  const ws = new hook.context.WebSocket("wss://ws.chatgpt.com/ws/user/u1");
  assert.ok(ws instanceof FakeWebSocket);
  const emitWs = (frame) => {
    const ev = new Event("message");
    ev.data = JSON.stringify(frame);
    ws.dispatchEvent(ev);
  };
  emitWs([{
    type: "message",
    topic_id: `calpico:room:${roomHex}`,
    offset: 10,
    payload: {
      type: "calpico-room-live",
      payload: {
        type: "calpico-room-live-state",
        room_id: roomHex,
        revision: 1,
        threads: [{ thread_id: "t1", turn_status: "in_progress", is_active: true }],
      },
    },
  }]);
  // Duplicate identical live frame is deduplicated
  emitWs([{
    type: "message",
    topic_id: `calpico:room:${roomHex}`,
    offset: 11,
    payload: {
      type: "calpico-room-live",
      payload: {
        type: "calpico-room-live-state",
        room_id: roomHex,
        revision: 1,
        threads: [{ thread_id: "t1", turn_status: "in_progress", is_active: true }],
      },
    },
  }]);
  await flushHook();
  const liveDir = raw.dirs.get("dots").dirs.get("rooms");
  assert.equal(JSON.parse(liveDir.files.get(`${roomUuid}-live.backup.json`)).coverage, "partial");

  // Assistant reply arrives via WebSocket
  emitWs([{
    type: "message",
    topic_id: `calpico:room:${roomHex}`,
    offset: 12,
    payload: {
      type: "calpico-message-add",
      payload: {
        room_id: roomHex,
        message: {
          id: "m4",
          account_user_id: "tbo-maya",
          role: "assistant",
          created_at: "2026-12-18T01:03:00Z",
          is_task_update: true,
          message_metadata: { activity_topic_id: "topic_1" },
          content: { text: "All 3 reports checked.", attachments: [], magic_link_url: "SECRET" },
        },
      },
    },
  }]);
  emitWs([{
    type: "message",
    topic_id: `calpico:room:${roomHex}`,
    offset: 13,
    payload: {
      type: "calpico-room-live",
      payload: {
        type: "calpico-room-live-state",
        room_id: roomHex,
        revision: 2,
        threads: [{ thread_id: "t1", turn_status: "completed", is_active: false }],
      },
    },
  }]);
  await flushHook();

  const updated = JSON.parse(raw.files.get(`${roomUuid}.json`));
  assert.equal(updated.messages.length, 4);
  assert.deepEqual(updated.messages.at(-1).content.parts, ["All 3 reports checked."]);
  assert.equal(updated.messages.at(-1).metadata.activity_topic_id, "topic_1");
  assert.equal(JSON.parse(raw.files.get(`${roomUuid}.backup.json`)).coverage, "branch");
  assert.equal(JSON.parse(liveDir.files.get(`${roomUuid}-live.backup.json`)).coverage, "branch");

  // Live WS message on a room with NO loaded base history creates a partial snapshot
  const unseenUuid = "aaaaaaaa-1111-2222-3333-444444444444";
  const unseenHex = unseenUuid.replaceAll("-", "");
  emitWs([{
    type: "message",
    topic_id: `calpico:room:${unseenHex}`,
    payload: {
      type: "calpico-room-update",
      payload: {
        room: {
          id: unseenHex,
          type: "DM",
          creator_account_user_id: "user-owner12345",
          members: [{ account_user_id: "user-owner12345" }, { account_user_id: "tbo-2", name: "Nova" }],
        },
      },
    },
  }, {
    type: "message",
    topic_id: `calpico:room:${unseenHex}`,
    payload: {
      type: "calpico-message-add",
      payload: {
        room_id: unseenHex,
        message: { id: "u1", account_user_id: "tbo-2", role: "assistant", created_at: "2026-12-18T02:00:00Z", content: { text: "Ping" } },
      },
    },
  }]);
  await flushHook();
  assert.equal(JSON.parse(raw.files.get(`${unseenUuid}.json`)).title, "Dots — Nova");
  assert.equal(JSON.parse(raw.files.get(`${unseenUuid}.backup.json`)).coverage, "partial");

  hook.stop();
  assert.equal(hook.context.WebSocket, FakeWebSocket);
});

test("Dot activity topics and scheduled automations preserve partial summaries without overwriting full definitions or deleting absent items", async () => {
  const w = await workerHarness();
  w.values.chatgptBackupEnabled = true;
  const dotId = `${"5".repeat(64)}~${"6".repeat(32)}`;
  const topicA = `${"5".repeat(64)}~TaskTopic_${"1".repeat(32)}`;
  const topicB = `${"5".repeat(64)}~TaskTopic_${"2".repeat(32)}`;

  const sendJson = async (route, body, method = "GET") => {
    const h = await captureHarness(() => Promise.resolve(Response.json(body)), `https://chatgpt.com/dots/${dotId}`);
    await h.context.fetch(route, { method, ...(method !== "GET" ? { body: JSON.stringify({}) } : {}) });
    for (const r of await h.done()) await w.api.receiveChatgptCapture(r, { tab: { id: 1 } }, "chatgpt");
    await w.api.serialBackup(() => w.api.flushChatgptCaptures(false, "chatgpt"));
  };

  // 1. Partial summary from /automations/query
  await sendJson("/backend-api/automations/query", {
    items: [
      { id: "auto_1", title: "Daily Digest", is_enabled: true, updated_at: 100 },
      { id: "auto_2", title: "Weekly Sync", is_enabled: false, updated_at: 100 },
    ],
  }, "POST");

  const tasksDir = w.root.dirs.get("chatgpt-raw").dirs.get("tasks");
  assert.equal(JSON.parse(tasksDir.files.get("auto_1.backup.json")).coverage, "partial");

  // 2. Full definition from GET /automations promotes to branch
  await sendJson("/backend-api/automations", {
    items: [{ id: "auto_1", title: "Daily Digest", prompt: "Summarize unread mail", schedule: "0 8 * * *", is_enabled: true, updated_at: 110 }],
  });
  assert.equal(JSON.parse(tasksDir.files.get("auto_1.backup.json")).coverage, "branch");
  assert.equal(JSON.parse(tasksDir.files.get("auto_1.json")).prompt, "Summarize unread mail");
  // auto_2 was absent from the second response, yet remains in catalog.json and on disk!
  const taskCatalog = JSON.parse(tasksDir.files.get("catalog.json"));
  assert.ok(taskCatalog.auto_1 && taskCatalog.auto_2);

  // 3. Subsequent partial /automations/query must NOT overwrite the full prompt definition
  await sendJson("/backend-api/automations/query", {
    items: [{ id: "auto_1", title: "Daily Digest", is_enabled: true, updated_at: 120 }],
  }, "POST");
  assert.equal(JSON.parse(tasksDir.files.get("auto_1.backup.json")).coverage, "branch");
  assert.equal(JSON.parse(tasksDir.files.get("auto_1.json")).prompt, "Summarize unread mail");
  assert.equal(tasksDir.dirs.get("versions").dirs.get("auto_1").files.size, 3);

  // 4. Dot activity topics list -> detail -> paginated vs complete items
  await sendJson(`/backend-api/tbo/${dotId}/activity/topics?limit=20`, {
    data: [
      { id: topicA, title: "ROE Maze", status: "in_progress", last_activity_at: 200 },
      { id: topicB, title: "Travel Prep", status: "complete", last_activity_at: 190 },
    ],
    next_cursor: null,
  });
  const topicsDir = w.root.dirs.get("chatgpt-raw").dirs.get("dots").dirs.get("topics");
  assert.equal(JSON.parse(topicsDir.files.get(`${topicA}.backup.json`)).coverage, "partial");

  await sendJson(`/backend-api/tbo/${dotId}/activity/topics/${topicA}`, {
    id: topicA, title: "ROE Maze", description: "Detailed check", status: "complete", last_activity_at: 250,
  });
  assert.equal(JSON.parse(topicsDir.files.get(`${topicA}.backup.json`)).coverage, "branch");

  await sendJson(`/backend-api/tbo/${dotId}/activity/topics/${topicA}/items?limit=10`, {
    topic: { id: topicA, title: "ROE Maze", status: "complete", last_activity_at: 250 },
    data: [{ id: "item_1", created_at: 210, summary: "Run 1" }],
    next_cursor: "cursor_2",
  });
  assert.equal(JSON.parse(topicsDir.files.get(`${topicA}-items.backup.json`)).coverage, "partial");

  // 5. Complete /items promotes topicB from list summary to branch; /activity/topics/<id>/messages handles Unix `at` and `before` cursor
  const roomHex = "6b10e60a9be083eca114ab520ceebfd9";
  await sendJson(`/backend-api/tbo/${dotId}/activity/topics/${topicB}/items?limit=5&include_message_sources=true`, {
    topic: { id: topicB, title: "Travel Prep", description: "Sent script", status: "complete", last_activity_at: "2026-12-17T03:53:08.955Z" },
    start: { label: "Task started", created_at: "2026-12-17T03:49:57.415Z" },
    has_visible_messages: true,
    data: [{ id: "item_b1", title: "Sent the script", description: "Asked for key", status: "complete", completed_at: "2026-12-17T03:53:08.754Z" }],
    next_cursor: null,
  });
  assert.equal(JSON.parse(topicsDir.files.get(`${topicB}.backup.json`)).coverage, "branch");
  assert.equal(JSON.parse(topicsDir.files.get(`${topicB}-items.backup.json`)).coverage, "branch");
  assert.equal(JSON.parse(topicsDir.files.get(`${topicB}-items.backup.json`)).query.include_message_sources, "true");

  await sendJson(`/backend-api/messaging/rooms/${roomHex}/activity/topics/${topicB}/messages?include_room_messages=true`, {
    messages: [{ id: "m_b2", at: 1797479578.32, speaker: "dot", text: "Sent!" }],
    before: "older_cursor",
  });
  assert.equal(JSON.parse(topicsDir.files.get(`${topicB}-messages.backup.json`)).coverage, "partial");
  assert.equal(JSON.parse(topicsDir.files.get(`${topicB}-messages.backup.json`)).updateTime, 1797479578.32);

  await sendJson(`/backend-api/messaging/rooms/${roomHex}/activity/topics/${topicB}/messages?include_room_messages=true`, {
    messages: [
      { id: "m_b2", at: 1797479578.32, speaker: "dot", text: "Sent!" },
      { id: "m_b1", at: 1797479378.30, speaker: "owner", text: "Share script" },
    ],
    before: null,
  });
  assert.equal(JSON.parse(topicsDir.files.get(`${topicB}-messages.backup.json`)).coverage, "branch");
  assert.equal(JSON.parse(topicsDir.files.get(`${topicB}-messages.backup.json`)).query.include_room_messages, "true");
});

test("Claude Duet captures channels, timelines, live SSE, task threads, tasks, sessions, and triggers while holding partial/error responses safely", async () => {
  const w = await workerHarness();
  w.values.claudeBackupEnabled = true;
  const org = "ed20bd8b-2f6d-45b1-8f86-4e90225ae6d5";
  const chanId = "chan_01KJ2DX99TW8N8Z6X6A6RGNTF5";
  const threadId = "cmsg_01THREADROOT123456";
  const cookieDoc = { cookie: `lastActiveOrg=${org}`, readyState: "complete" };

  const sendClaude = async (route, responseInit, method = "GET", body = null) => {
    const resp = responseInit instanceof Response ? responseInit : Response.json(responseInit);
    const h = await captureHarness(() => Promise.resolve(resp), "https://claude.ai/duet?pane=tasks", { document: cookieDoc });
    await h.context.fetch(route, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    for (const r of await h.done()) await w.api.receiveChatgptCapture(r, { tab: { id: 2 } }, "claude");
    await w.api.serialBackup(() => w.api.flushChatgptCaptures(false, "claude"));
    return h;
  };

  // Seed account
  await sendClaude(`/edge-api/bootstrap/${org}/app_start`, {
    account: { uuid: "c31d198b-5716-43d5-a43c-6a67a242fa66", email_address: "sanand@s-anand.net", full_name: "Anand S" },
    organization: { uuid: org, name: "Anand" },
  });

  // 1. Empty request-cards:list poll causes zero disk churn
  await sendClaude("/v1/code/aibo/request-cards:list", { entries: [], nothing_waits_as_of_ms: 1000 }, "POST", {});
  const orgDir = w.root.dirs.get("claude-raw").dirs.get(org);
  assert.equal(orgDir, undefined);

  // 2. Paginated timeline saved as partial, then full timeline promotes to branch, then ?bound_only=true does NOT overwrite
  const msg1 = { id: "cmsg_01MSG000000000001", channel_id: chanId, created_at: "2026-12-18T01:00:00Z", body: "First" };
  const msg2 = { id: "cmsg_01MSG000000000002", channel_id: chanId, created_at: "2026-12-18T01:05:00Z", body: "Second" };
  await sendClaude(`/v1/code/channels/${chanId}/timeline?limit=1`, { began_composed_served: true, data: [msg2], next_cursor: "older" });
  const channelsDir = w.root.dirs.get("claude-raw").dirs.get(org).dirs.get("duet").dirs.get("channels");
  assert.equal(JSON.parse(channelsDir.files.get(`${chanId}.backup.json`)).coverage, "partial");
  assert.equal(JSON.parse(channelsDir.files.get(`${chanId}.backup.json`)).accountId, "sanand@s-anand.net");

  await sendClaude(`/v1/code/channels/${chanId}/timeline?limit=200`, { began_composed_served: true, data: [msg2, msg1], next_cursor: null });
  assert.equal(JSON.parse(channelsDir.files.get(`${chanId}.backup.json`)).coverage, "branch");
  assert.equal(JSON.parse(channelsDir.files.get(`${chanId}.json`)).data.length, 2);

  await sendClaude(`/v1/code/channels/${chanId}/timeline?bound_only=true`, { began_composed_served: true, data: [], next_cursor: null });
  assert.equal(JSON.parse(channelsDir.files.get(`${chanId}.json`)).data.length, 2);
  assert.equal(JSON.parse(channelsDir.files.get(`${chanId}.backup.json`)).coverage, "branch");

  // 3. Live SSE stream filters keepalives/tokens and merges live message immediately
  const sseBody = [
    ": keepalive\n\n",
    'data: {"resume_token":"NEVER-PERSIST-SSE"}\n\n',
    `event: message\ndata: ${JSON.stringify({ message: { id: "cmsg_01MSG000000000003", channel_id: chanId, created_at: "2026-12-18T01:10:00Z", body: "Live third!" } })}\n\n`,
  ].join("");
  const sseCapture = await sendClaude(`/v1/code/channels/${chanId}/messages/stream?resume_token=SECRET_QP`, new Response(sseBody, { headers: { "content-type": "text/event-stream" } }));
  assert.doesNotMatch(JSON.stringify(sseCapture.records), /NEVER-PERSIST-SSE|SECRET_QP|keepalive/);
  assert.equal(JSON.parse(channelsDir.files.get(`${chanId}.json`)).data.length, 3);
  assert.equal(JSON.parse(channelsDir.files.get(`${chanId}.backup.json`)).coverage, "branch");

  // 4. Duet tasks board + individual tasks + task thread linkage + additive catalog
  await sendClaude(`/v1/code/aibo/channels/${chanId}/tasks`, {
    artifact_id: "art_1",
    decisions_held_back: 0,
    tasks: [
      { id: "utask_1", updated_at: "2026-12-18T02:00:00Z", thread_own_session_id: "cse_01SESSION123456", data: { title: "Audit repo", section: "doing", done: false, stepsSaved: false, threadRootId: threadId, threadState: { status: "working" } } },
      { id: "utask_2", updated_at: "2026-12-18T01:30:00Z", data: { title: "Ship release", section: "done", done: true, stepsSaved: true, threadState: { status: "idle" } } },
    ],
  });
  const duetDir = w.root.dirs.get("claude-raw").dirs.get(org).dirs.get("duet");
  const duetTasks = duetDir.dirs.get("tasks");
  assert.equal(JSON.parse(duetTasks.files.get("utask_1.backup.json")).coverage, "partial");
  assert.equal(JSON.parse(duetTasks.files.get("utask_2.backup.json")).coverage, "branch");

  // Task 1 finishes; response happens to be filtered to only utask_1 -> utask_2 stays in catalog and on disk!
  await sendClaude(`/v1/code/aibo/channels/${chanId}/tasks`, {
    artifact_id: "art_1",
    decisions_held_back: 0,
    tasks: [
      { id: "utask_1", updated_at: "2026-12-18T02:10:00Z", thread_own_session_id: "cse_01SESSION123456", data: { title: "Audit repo", section: "done", done: true, stepsSaved: true, outcome: "All clean", threadRootId: threadId, threadState: { status: "idle" } } },
    ],
  });
  assert.equal(JSON.parse(duetTasks.files.get("utask_1.backup.json")).coverage, "branch");
  const duetTaskCatalog = JSON.parse(duetTasks.files.get("catalog.json"));
  assert.equal(duetTaskCatalog.utask_1.done, true);
  assert.equal(duetTaskCatalog.utask_2.title, "Ship release");

  // Task thread records taskId in provenance
  await sendClaude(`/v1/code/channels/${chanId}/threads/${threadId}`, {
    data: [
      { id: threadId, created_at: "2026-12-18T02:00:00Z", body: JSON.stringify({ kind: "aibo_task_thread", task_id: "utask_1" }) },
      { id: "cmsg_01REPLY123456", created_at: "2026-12-18T02:05:00Z", body: "Completed step 1." },
    ],
  });
  assert.equal(JSON.parse(duetDir.dirs.get("threads").files.get(`${threadId}.backup.json`)).taskId, "utask_1");

  // 5. Sessions and triggers sanitize tokens and block /api-token
  const sessCap = await sendClaude("/v1/code/sessions", {
    data: [{ id: "cse_01SESSION123456", title: "Audit repo session", status: "idle", updated_at: "2026-12-18T02:10:00Z", resume_token: "SESSION-SECRET" }],
  });
  assert.doesNotMatch(JSON.stringify(sessCap.records), /SESSION-SECRET/);
  assert.equal(JSON.parse(duetDir.dirs.get("sessions").files.get("cse_01SESSION123456.backup.json")).coverage, "partial");

  const trigCap = await sendClaude("/v1/code/triggers", {
    data: [{ id: "trig_01ROUTINE123456", name: "Morning brief", enabled: true, updated_at: "2026-12-18T02:00:00Z", api_token_hint: "sk-ant-hint", last_run: { status: "succeeded" } }],
  });
  assert.doesNotMatch(JSON.stringify(trigCap.records), /sk-ant-hint/);
  assert.equal(JSON.parse(duetDir.dirs.get("triggers").files.get("trig_01ROUTINE123456.backup.json")).coverage, "branch");

  const blockedTokenRoute = await captureHarness(() => Promise.resolve(Response.json({ token: "SECRET" })), "https://claude.ai/duet", { document: cookieDoc });
  await blockedTokenRoute.context.fetch("/v1/code/triggers/trig_01ROUTINE123456/api-token", { method: "POST" });
  assert.equal(blockedTokenRoute.records.length, 0);

  // 6. Folder disconnect queues Duet captures and HTTP 503 preserves existing snapshot while writing diagnostics on reconnect
  w.connect(false);
  const errHook = await captureHarness(
    () => Promise.resolve(new Response('{"error":"overloaded"}', { status: 503, headers: { "content-type": "application/json" } })),
    "https://claude.ai/duet?pane=tasks",
    { document: cookieDoc },
  );
  await errHook.context.fetch(`/v1/code/channels/${chanId}/timeline?limit=200`);
  const errRecords = await errHook.done();
  for (const r of errRecords) await w.api.receiveChatgptCapture(r, { tab: { id: 2 } }, "claude");
  await w.api.serialBackup(async () => {});
  assert.ok(Object.keys(w.values).some((k) => k.startsWith("claude-pending:")));
  w.connect(true);
  await w.api.serialBackup(() => w.api.flushChatgptCaptures(false, "claude"));
  assert.equal(Object.keys(w.values).filter((k) => k.startsWith("claude-pending:")).length, 0);
  assert.equal(JSON.parse(channelsDir.files.get(`${chanId}.json`)).data.length, 3);
  const diag = JSON.parse(w.root.dirs.get("claude-raw").dirs.get("events").dirs.get(`2-${errRecords[0].captureId}`).files.get("diagnostic.json"));
  assert.equal(diag.httpStatus, 503);
  assert.equal(diag.accountId, "sanand@s-anand.net");
});

function geminiBatchResponse(rpcId, payload) {
  const frame = JSON.stringify([["wrb.fr", rpcId, JSON.stringify(payload), null, null, null, "generic"]]);
  return `)]}'\n\n${frame.length}\n${frame}\n`;
}

function geminiBatchBody(rpcId, args, at = "SECRET_XSRF_TOKEN:999") {
  const params = new URLSearchParams();
  params.set("f.req", JSON.stringify([[[rpcId, JSON.stringify(args), null, "generic"]]]));
  params.set("at", at);
  return params.toString();
}

test("Gemini snapshot classification distinguishes complete branches, paginated pages, incomplete drafts, and cycles", () => {
  const core = globalThis.AnandPaletteCore;
  const convId = "c_1568f2d6533c6e2e";
  const turn1 = [[convId, "r_1111111111111111"], null, [["First prompt"]], [[["rc_1111111111111111", ["First reply"]]]], [1797830000, 100000000]];
  const turn2 = [[convId, "r_2222222222222222"], [convId, "r_1111111111111111", "rc_1111111111111111"], [["Second prompt"]], [[["rc_2222222222222222", ["Second reply"]]]], [1797830060, 500000000]];

  const full = core.geminiSnapshot([[turn2, turn1], null, null, []], convId, false);
  assert.equal(full.coverage, "branch");
  assert.equal(full.updateTime, 1797830060500);
  assert.equal(Object.keys(full.messages).length, 2);

  // Paginated by nextCursor or request cursor -> partial
  assert.equal(core.geminiSnapshot([[turn2, turn1], "next_page_cursor", null, []], convId, false).coverage, "partial");
  assert.equal(core.geminiSnapshot([[turn2, turn1], null, null, []], convId, true).coverage, "partial");

  // Missing parent (orphan slice) -> partial
  assert.equal(core.geminiSnapshot([[turn2], null, null, []], convId, false).coverage, "partial");

  // Incomplete draft -> partial
  const inProgress = [[convId, "r_3333333333333333"], [convId, "r_2222222222222222", "rc_2222222222222222"], [["Third"]], [[]], [1797830120, 0]];
  assert.equal(core.geminiSnapshot([[inProgress, turn2, turn1], null, null, []], convId, false).coverage, "partial");

  // Parent cycle -> partial
  const cycA = [[convId, "r_aaaaaaaaaaaaaaaa"], [convId, "r_bbbbbbbbbbbbbbbb", "rc_b"], [["A"]], [[["rc_a", ["a"]]]], [1797830000, 0]];
  const cycB = [[convId, "r_bbbbbbbbbbbbbbbb"], [convId, "r_aaaaaaaaaaaaaaaa", "rc_a"], [["B"]], [[["rc_b", ["b"]]]], [1797830010, 0]];
  assert.equal(core.geminiSnapshot([[cycA, cycB], null, null, []], convId, false).coverage, "partial");

  // Mismatched conversation ID or empty turns -> null
  assert.equal(core.geminiSnapshot([[turn1], null], "c_9999999999999999", false), null);
  assert.equal(core.geminiSnapshot([[], null], convId, false), null);

  // Promotion: partial held after branch; delayed held; newer complete promoted
  const prev = { ...full, startedAt: 1000, finishedAt: 2000 };
  const partialNext = { ...core.geminiSnapshot([[turn2], "cursor"], convId, false), startedAt: 3000, finishedAt: 4000 };
  assert.equal(core.chatgptPromotion(prev, partialNext), "partial");
  const delayedNext = { ...full, updateTime: full.updateTime + 5000, startedAt: 1500, finishedAt: 5000 };
  assert.equal(core.chatgptPromotion(prev, delayedNext), "overlapping-or-delayed");
  const turn3 = [[convId, "r_3333333333333333"], [convId, "r_2222222222222222", "rc_2222222222222222"], [["Third"]], [[["rc_3333333333333333", ["Third reply"]]]], [1797830120, 0]];
  const newerFull = { ...core.geminiSnapshot([[turn3, turn2, turn1], null], convId, false), startedAt: 3000, finishedAt: 4000 };
  assert.equal(core.chatgptPromotion(prev, newerFull), "promote");
});

test("Gemini backups capture multi-account lists, conversations, partial/delayed holds, errors, and streamed XHR/fetch replies without secrets", async () => {
  const w = await workerHarness();
  w.values.geminiBackupEnabled = true;

  const conv0 = "c_1568f2d6533c6e2e";
  const conv1 = "c_d3dbb6dc1a8a3e54";
  const wiz0 = { oPEP7c: "root.node@gmail.com", S06Grb: "108207362455575853987", eptZe: "/_/BardChatUi/", SNlM0e: "NEVER_PERSIST_SNLM0E_0", TSDtV: '{"token":"NEVER_PERSIST_TSDTV"}' };
  const wiz1 = { oPEP7c: "s.anand@straive.com", S06Grb: "105685292426632572114", eptZe: "/u/1/_/BardChatUi/", SNlM0e: "NEVER_PERSIST_SNLM0E_1" };

  const sendGemini = async ({ pageUrl, wiz, route, body, response, tabId }) => {
    const h = await captureHarness(
      () => Promise.resolve(response instanceof Response ? response : new Response(response, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })),
      pageUrl,
      { WIZ_global_data: wiz, document: { readyState: "complete", querySelector: () => null } },
    );
    await h.context.fetch(route, { method: "POST", body });
    const recs = await h.done();
    for (const r of recs) await w.api.receiveChatgptCapture(r, { tab: { id: tabId } }, "gemini");
    await w.api.serialBackup(() => w.api.flushChatgptCaptures(false, "gemini"));
    return { h, recs };
  };

  // 1. Account profile (o30O0e) + conversation list (MaZiqc) on both /app (u/0) and /u/1/app (u/1)
  const o30 = (gaia, name, email) => [[["me", 1, [gaia, null, [[null, name]], null, null, null, null, null, null, [[null, email]]]]]];
  await sendGemini({
    pageUrl: "https://gemini.google.com/app",
    wiz: wiz0,
    route: "/_/BardChatUi/data/batchexecute?rpcids=o30O0e&source-path=%2Fapp&f.sid=SECRET_SID_0",
    body: geminiBatchBody("o30O0e", [["me"]], "SECRET_AT_0"),
    response: geminiBatchResponse("o30O0e", o30("108207362455575853987", "Anand S", "root.node@gmail.com")),
    tabId: 10,
  });
  await sendGemini({
    pageUrl: "https://gemini.google.com/u/1/app",
    wiz: wiz1,
    route: "/u/1/_/BardChatUi/data/batchexecute?rpcids=o30O0e&source-path=%2Fu%2F1%2Fapp&f.sid=SECRET_SID_1",
    body: geminiBatchBody("o30O0e", [["me"]], "SECRET_AT_1"),
    response: geminiBatchResponse("o30O0e", o30("105685292426632572114", "Anand Subramanian", "s.anand@straive.com")),
    tabId: 11,
  });

  const geminiDir = w.root.dirs.get("gemini-raw");
  const accountsFile = JSON.parse(geminiDir.files.get("accounts.json"));
  assert.equal(accountsFile.accounts["root.node@gmail.com"].gaiaId, "108207362455575853987");
  assert.equal(accountsFile.accounts["root.node@gmail.com"].authUser, "0");
  assert.equal(accountsFile.accounts["s.anand@straive.com"].gaiaId, "105685292426632572114");
  assert.equal(accountsFile.accounts["s.anand@straive.com"].authUser, "1");
  assert.doesNotMatch(geminiDir.files.get("accounts.json"), /NEVER_PERSIST|SECRET_AT|SECRET_SID/);

  const makeCatalogItem = (id, title, sec, rc) => {
    const row = Array(25).fill(null);
    row[0] = id; row[1] = title; row[5] = [sec, 500000000]; row[21] = rc;
    return row;
  };
  await sendGemini({
    pageUrl: "https://gemini.google.com/app",
    wiz: wiz0,
    route: "/_/BardChatUi/data/batchexecute?rpcids=MaZiqc&source-path=%2Fapp",
    body: geminiBatchBody("MaZiqc", [36, null], "SECRET_AT_0"),
    response: geminiBatchResponse("MaZiqc", [null, "cursor0", [makeCatalogItem(conv0, "Technologies of Social Distancing", 1797839775, "rc_afb7e9e3b9f61f7a")]]),
    tabId: 10,
  });
  await sendGemini({
    pageUrl: "https://gemini.google.com/u/1/app",
    wiz: wiz1,
    route: "/u/1/_/BardChatUi/data/batchexecute?rpcids=MaZiqc&source-path=%2Fu%2F1%2Fapp",
    body: geminiBatchBody("MaZiqc", [36, null], "SECRET_AT_1"),
    response: geminiBatchResponse("MaZiqc", [null, "cursor1", [makeCatalogItem(conv1, "Understanding SVD Intuitively", 1797836364, "rc_a1645a240563db03")]]),
    tabId: 11,
  });

  const catalog = JSON.parse(geminiDir.files.get("catalog.json"));
  assert.equal(catalog[conv0].accountId, "root.node@gmail.com");
  assert.equal(catalog[conv0].authUser, "0");
  assert.equal(catalog[conv0].title, "Technologies of Social Distancing");
  assert.equal(catalog[conv0].lastResponseId, "rc_afb7e9e3b9f61f7a");
  assert.equal(catalog[conv1].accountId, "s.anand@straive.com");
  assert.equal(catalog[conv1].authUser, "1");
  assert.equal(catalog[conv1].title, "Understanding SVD Intuitively");

  // 2. Opened conversation (hNvQHb) on /u/1/app -> saved as complete branch with recognizable account + URL
  const t1 = [[conv1, "r_5331aa2c9b4641d1"], null, [["Ultra-intuitive explainer for SVD"]], [[["rc_5202cc36da22447e", ["SVD rotates, scales, rotates."]]]], [1797836333, 345853000]];
  const t2 = [[conv1, "r_1be401aa15e62501"], [conv1, "r_5331aa2c9b4641d1", "rc_5202cc36da22447e"], [["Build an interactive 2D SVD visualizer"]], [[["rc_a1645a240563db03", ["Here is the visualizer."]]]], [1797836364, 726007000]];
  const { recs: hnvRecs } = await sendGemini({
    pageUrl: `https://gemini.google.com/u/1/app/${conv1.slice(2)}`,
    wiz: wiz1,
    route: "/u/1/_/BardChatUi/data/batchexecute?rpcids=hNvQHb&source-path=%2Fu%2F1%2Fapp%2Fd3dbb6dc1a8a3e54",
    body: geminiBatchBody("hNvQHb", [conv1, 10, null, 1], "SECRET_AT_1"),
    response: geminiBatchResponse("hNvQHb", [[t2, t1], null, null, []]),
    tabId: 11,
  });
  assert.doesNotMatch(JSON.stringify(hnvRecs), /SECRET_AT_1|NEVER_PERSIST/);
  const conv1Meta = JSON.parse(geminiDir.files.get(`${conv1}.backup.json`));
  assert.equal(conv1Meta.coverage, "branch");
  assert.equal(conv1Meta.accountId, "s.anand@straive.com");
  assert.equal(conv1Meta.authUser, "1");
  assert.equal(conv1Meta.url, `https://gemini.google.com/u/1/app/${conv1.slice(2)}`);
  assert.equal(JSON.parse(geminiDir.files.get(`${conv1}.json`))[0].length, 2);

  // 3. Partial paginated hNvQHb does NOT overwrite complete branch; both versions retained
  await sendGemini({
    pageUrl: `https://gemini.google.com/u/1/app/${conv1.slice(2)}`,
    wiz: wiz1,
    route: "/u/1/_/BardChatUi/data/batchexecute?rpcids=hNvQHb",
    body: geminiBatchBody("hNvQHb", [conv1, 1, "older_cursor", 1], "SECRET_AT_1"),
    response: geminiBatchResponse("hNvQHb", [[t1], "even_older", null, []]),
    tabId: 11,
  });
  assert.equal(JSON.parse(geminiDir.files.get(`${conv1}.json`))[0].length, 2);
  assert.equal(JSON.parse(geminiDir.files.get(`${conv1}.backup.json`)).coverage, "branch");
  assert.equal(geminiDir.dirs.get("versions").dirs.get(conv1).files.size, 2);

  // 4. HTTP 500 error and malformed hNvQHb stay diagnostic-only and preserve good snapshot
  const { recs: err500 } = await sendGemini({
    pageUrl: `https://gemini.google.com/u/1/app/${conv1.slice(2)}`,
    wiz: wiz1,
    route: "/u/1/_/BardChatUi/data/batchexecute?rpcids=hNvQHb",
    body: geminiBatchBody("hNvQHb", [conv1, 10, null, 1], "SECRET_AT_1"),
    response: new Response("Internal Server Error", { status: 500, headers: { "content-type": "text/plain" } }),
    tabId: 11,
  });
  const diag500 = JSON.parse(geminiDir.dirs.get("events").dirs.get(`11-${err500[0].captureId}`).files.get("diagnostic.json"));
  assert.equal(diag500.httpStatus, 500);
  assert.equal(diag500.accountId, "s.anand@straive.com");
  assert.equal(JSON.parse(geminiDir.files.get(`${conv1}.json`))[0].length, 2);

  // 5. StreamGenerate via fetch strips at= and archives streamed reply event
  const { recs: streamGenRecs } = await sendGemini({
    pageUrl: `https://gemini.google.com/app/${conv0.slice(2)}`,
    wiz: wiz0,
    route: "/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?f.sid=SECRET_SID",
    body: `f.req=${encodeURIComponent(JSON.stringify([null, JSON.stringify([["Hello Gemini"], null, [conv0, "r_0", "rc_0"]])]))}&at=SECRET_AT_STREAM`,
    response: geminiBatchResponse(null, [null, [conv0, "r_new"], null, null, [["rc_new", ["Hello human!"]]]]),
    tabId: 10,
  });
  assert.doesNotMatch(JSON.stringify(streamGenRecs), /SECRET_AT_STREAM|SECRET_SID/);
  const sgEvent = geminiDir.dirs.get("events").dirs.get(`10-${streamGenRecs[0].captureId}`);
  assert.ok(sgEvent.files.size >= 3);
  assert.equal(JSON.parse(sgEvent.files.get("00000.json")).accountId, "root.node@gmail.com");

  // 6. WebChannel processSession via XMLHttpRequest: skips keepalives, strips query secrets & ofs=0 attestation, captures prompt + stream + abort
  class FakeXHR {
    constructor() {
      this._listeners = new Map();
      this.status = 0;
      this.responseText = "";
    }
    open(method, url) { this._method = method; this._url = url; }
    send(body) { this._body = body; }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    getResponseHeader(name) { return name.toLowerCase() === "content-type" ? "text/plain; charset=utf-8" : null; }
    _emit(type) { for (const fn of this._listeners.get(type) || []) fn({ type }); }
  }
  const origOpen = FakeXHR.prototype.open;
  const origSend = FakeXHR.prototype.send;
  const xhrHarness = await captureHarness(
    () => Promise.resolve(new Response("ok")),
    "https://gemini.google.com/app",
    { WIZ_global_data: wiz0, XMLHttpRequest: FakeXHR, document: { readyState: "complete", querySelector: () => null } },
  );

  // POST count=0 and ofs=0 (attestation) MUST be ignored
  const xhrHandshake = new xhrHarness.context.XMLHttpRequest();
  xhrHandshake.open("POST", "https://geminiweb-pa.clients6.google.com/v1/processSession?VER=8&gsessionid=SECRET_GSESS&key=SECRET_KEY");
  xhrHandshake.send("count=0");
  xhrHandshake.status = 200;
  xhrHandshake._emit("load");

  const xhrAttest = new xhrHarness.context.XMLHttpRequest();
  xhrAttest.open("POST", "https://geminiweb-pa.clients6.google.com/v1/processSession?VER=8&gsessionid=SECRET_GSESS");
  xhrAttest.send("count=1&ofs=0&req0___data__=ATTESTATION_BLOB_NEVER_SAVE");
  xhrAttest.status = 200;
  xhrAttest._emit("load");

  // POST ofs=1 (user prompt) IS captured without query secrets
  const xhrPrompt = new xhrHarness.context.XMLHttpRequest();
  xhrPrompt.open("POST", "https://geminiweb-pa.clients6.google.com/v1/processSession?VER=8&gsessionid=SECRET_GSESS&$httpHeaders=Authorization%3ASAPISIDHASH");
  xhrPrompt.send(`count=1&ofs=1&req0___data__=${encodeURIComponent(btoa("Reply with pong"))}`);
  xhrPrompt.status = 200;
  xhrPrompt._emit("load");

  // GET stream: keepalive ignored, protobuf frame with convId captured, abort recorded as incomplete
  const xhrStream = new xhrHarness.context.XMLHttpRequest();
  xhrStream.open("GET", "https://geminiweb-pa.clients6.google.com/v1/processSession?gsessionid=SECRET_GSESS&SID=SECRET_SID");
  xhrStream.send();
  xhrStream.status = 200;
  xhrStream.responseText = '14\n[[1,["noop"]]]14\n[[2,["CgA="]]]';
  xhrStream._emit("progress");
  const payloadB64 = btoa(`\n\x12${conv0}\x12\x12r_stream1234567890*pong`);
  xhrStream.responseText += `\n80\n[[3,["${payloadB64}"]]]`;
  xhrStream._emit("progress");
  xhrStream._emit("abort");

  const xhrRecs = xhrHarness.records.filter((r) => r.path === "/v1/processSession");
  assert.doesNotMatch(JSON.stringify(xhrRecs), /SECRET_GSESS|SECRET_SID|SECRET_KEY|SAPISIDHASH|ATTESTATION_BLOB|noop/);
  const streamEnd = xhrRecs.find((r) => r.method === "GET" && r.kind === "end");
  assert.equal(streamEnd.complete, false);
  assert.equal(streamEnd.reason, "XHR aborted");
  assert.equal(streamEnd.streamConversationId, conv0);
  assert.ok(xhrRecs.some((r) => r.method === "POST" && r.kind === "start" && r.request?.ofs === 1));

  for (const r of xhrRecs) await w.api.receiveChatgptCapture(r, { tab: { id: 10 } }, "gemini");
  await w.api.serialBackup(() => w.api.flushChatgptCaptures(false, "gemini"));
  assert.ok(geminiDir.dirs.get("events").dirs.has(`10-${streamEnd.captureId}`));

  // stop() restores both fetch and XMLHttpRequest.prototype methods, and /share/ pages are skipped
  xhrHarness.stop();
  assert.equal(FakeXHR.prototype.open, origOpen);
  assert.equal(FakeXHR.prototype.send, origSend);

  const shareHarness = await captureHarness(
    () => Promise.resolve(new Response(geminiBatchResponse("hNvQHb", [[t1], null]))),
    "https://gemini.google.com/share/abc123",
    { WIZ_global_data: wiz0, document: { readyState: "complete", querySelector: () => null } },
  );
  await shareHarness.context.fetch("/_/BardChatUi/data/batchexecute?rpcids=hNvQHb", { method: "POST", body: geminiBatchBody("hNvQHb", [conv0, 10, null]) });
  assert.equal(shareHarness.records.filter((r) => r.path.includes("batchexecute")).length, 0);
});
