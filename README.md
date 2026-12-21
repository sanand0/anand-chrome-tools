# Anand Chrome Tools

A small, dependency-free Edge/Chrome extension for keyboard-first browser actions. Its main interface is a VS Code-style command palette for switching tabs, running bookmarklets, and executing commands.

## Install

1. Open `edge://extensions` or `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select this directory.
4. Open the extension's **Details** page and enable **Allow User Scripts** if you want to run bookmarklets.

Pin Anand Chrome Tools from the browser’s Extensions menu. The toolbar popup shows the data folder, the four capture switches and pending saves. Click **Settings** for folder controls and backup diagnostics. **Choose folder** and the palette’s **Settings** command also open that tab.

## Automatic Google Meet captions

1. Choose your data folder and turn on **Google Meet captions** in the toolbar popup or Settings. Recording is off by default.
2. Join a Google Meet. The recorder waits for the in-call controls, then turns on Meet captions. Its small badge shows recording status, elapsed time and the last file save. Drag the grip if it covers a control.
3. Select **Pause** to go off the record. Meet captions can stay on. **Resume** continues the same transcript. If Meet keeps writing in a row already on screen, the recorder saves the new words when it can identify where they begin. Turning off Meet’s own captions also stops capture until you turn them back on.
4. Find the Markdown in `meetcaptions/` inside the selected folder. With the default folder, `callprompt --dry-run` discovers the file and previews the audio match.

The recorder commits visible caption changes, including unfinished sentences, to this browser profile as they arrive. It normally replaces the Markdown file within five seconds and also attempts a save after pause, resume or departure. If folder access is lost, captions remain in browser storage. Use **Reconnect folder** and **Retry saves** in Settings, or wait for the automatic retry after access returns. A crash can lose changes that the browser had yet to commit.

A reload or a restored tab can continue the same transcript and preserve its pause state when the browser retains that tab’s session identity. Separate tabs and calls get separate files. If Chrome loses the tab identity after a crash and an earlier recording of that code was recently paused, the new recording waits for **Resume** to protect the pause. Interrupted recordings show their last observed caption time. A confirmed departure also records an end time.

Capture uses the caption and call controls that Meet renders, including the English accessible labels and a toolbar icon fallback. If a Meet layout or locale leaves the badge at **Captions unavailable**, try turning on captions in Meet. The extension records captions locally and uses the recording indicator and Settings to report save failures.

Meet diagnostics are retained in `meetcaptions/logs/YYYY-MM/` by UTC event month, with a JSONL file per recording in each month. Look for `activation` and `state` to measure startup and see visible caption and translation settings, `region` and `layout` to spot redraws or unsupported rows, and `row` to see when captions grew, were edited, or were trimmed. Row records include character counts and whether a pending update was coalesced. After Resume or a caption redraw, look for `boundary` events to see whether a visible row changed and why an update was withheld or accepted. The `boundary` number links observations of the same held row within that browser document. They store no caption text or speaker names. Pause stops caption observations, and the logs record the pause and resume times. The browser queues diagnostics with captions and retries both after folder access returns. The logs describe the caption DOM the browser could observe. They cannot establish what was said before captions appeared or what Meet failed to display.

## Use

Press **Ctrl+Shift+Space** to open the command palette. Press **Ctrl+Shift+.** to open a new tab immediately to the right of the current tab.

Start typing to search everything, or narrow the search with:

- `@` — open tabs across all windows, searched by title, tab group, and URL.
- `!` — bookmarklets, searched by name.
- `>` — commands.

Search is fuzzy and keyboard-oriented. For example, `one punch` matches `One-punch man`, `ideas pi` matches `Pi Durable Ideas`, and abbreviations such as `ocp` can match `Open Command Palette`. Frequently and recently used matches rank higher; `4 / Q` means four successful uses in the trailing 90 days.

Bookmarklets are discovered recursively from any folder named **Bookmarklets** below the bookmarks bar. Usage counts and frecency are grouped by **exact bookmarklet title**, so editing a bookmarklet or deleting/recreating it under the same title preserves its displayed 90-day count. Bookmarklets sharing a title share statistics; renaming one starts a separate title-based history.

## Conversation backups

The extension can save structured ChatGPT, Claude, and Gemini conversations, Dot chats, Duet channels, and tasks to your local data folder as you browse. Each site is off by default and has its own opt-in. Capture uses data the page already receives or caches and makes no additional requests to any service.

1. Reload the updated extension and open **Settings**. Choose a data folder and enable capture under **ChatGPT backups**, **Claude backups**, or **Gemini backups** for conversations you are authorized to save. Review the applicable service terms and workspace rules before enabling. [OpenAI Terms of Use](https://openai.com/policies/terms-of-use), [Anthropic Consumer Terms](https://www.anthropic.com/legal/consumer-terms), [Google Terms of Service](https://policies.google.com/terms)
2. Capture attaches to loaded tabs when enabled. Reload a tab to observe responses from the moment the app starts. Open conversations, scroll to load older pages, or visit alternative replies to expose them.
3. The popup shows each site's pending fragment count and last save. Zero pending fragments means the local write queue is empty. Check the raw files for coverage of a specific conversation. The Settings tab shows the last observation and provisional data beneath each backup switch. Settings shows a freshness notice after six hours without a capture.

| File in the data folder | Contents |
| --- | --- |
| `chatgpt-raw/<id>.json`, `claude-raw/<org>/<id>.json`, or `gemini-raw/<id>.json` | Latest accepted snapshot for that conversation (including ChatGPT Dot rooms, keyed by room UUID, and Gemini `c_*` conversations). The first available snapshot may be provisional. |
| `<site>-raw/accounts.json` | Observed accounts keyed by recognizable account ID (for example `user@example.com` or `user@example.com (Workspace)`), without credentials or session tokens. |
| `chatgpt-raw/catalog.json` | Conversation UUIDs mapped to `{updateTime, title, accountId?}` from list responses already fetched by ChatGPT. An unknown title is `null`. Legacy numeric timestamps are upgraded when an equally recent or newer entry is observed. Use the catalog to spot gaps in saved snapshots. |
| `claude-raw/<org>/catalog.json` | Conversation UUIDs mapped to `{updateTime, title, accountId?}` from conversation lists already fetched by Claude. Times are in Unix milliseconds. Claude's cached transcripts can omit titles. Open Claude's chat list and load older entries as needed to capture their titles. |
| `gemini-raw/catalog.json` | Gemini conversation IDs (`c_*`) mapped to `{updateTime, title, accountId?, authUser?, lastResponseId?}` from `MaZiqc` conversation lists across `/app` and `/u/<n>/app` accounts. Times are in Unix milliseconds. |
| `chatgpt-raw/dots/` and `chatgpt-raw/tasks/` | Dot profiles and threads (`dots/`), live turn status (`dots/rooms/`), Dot activity topics and run items (`dots/topics/`), and scheduled tasks/automations (`tasks/`), each with additive `catalog.json`, `versions/`, and `observations/`. |
| `claude-raw/<org>/duet/` | Claude Duet channels, metadata, and artifacts (`channels/`), threads (`threads/`), task boards and individual tasks (`tasks/`), background/coding sessions (`sessions/`), and scheduled triggers (`triggers/`), each with additive `catalog.json`, `versions/`, and `observations/`. |
| `<id>.backup.json` alongside the snapshot | Coverage (`tree`, `branch`, or `partial`), `accountId`, hash, and source and capture timing. Check coverage before treating a snapshot as complete. |
| `versions/<id>/<sha256>.json` beneath the same snapshot folder | Every distinct captured snapshot or page. |
| `observations/<tab>-<capture>.json` beneath the same snapshot folder | Snapshot provenance and the decision to accept or hold it. |
| `<site>-raw/events/<tab>-<capture>/<index>.json` | Raw stream, WebSocket, RPC, rename, mutation, and provisional response fragments. Join text chunks in numeric order. For binary chunks, Base64-decode each chunk separately and concatenate the bytes. |
| `<site>-raw/diagnostics/<uuid>.json` | Capture, queue, and filesystem failures. |

The raw folders are separate from rendered archives and official exports. The backup commands use captured list titles and confirmed rename events to update Markdown without reopening a conversation. Use one browser profile per backup folder.

### Recovery and coverage

- If the folder is unavailable, pending fragments stay in this browser profile. Reconnect the folder and use the site's **Save … pending fragments** button to retry. The button is disabled when the queue is empty. Unfinished responses are saved as provisional events. Turn capture off in Settings to stop observing while retaining files and pending data.
- A complete snapshot with a newer server timestamp and at least the same coverage becomes current automatically. An edit or a switch to another active branch can change the current snapshot. Partial, delayed, or ambiguous captures stay in version history when the current snapshot has stronger evidence. If Settings reports an integrity error, turn capture off and move the affected JSON and its matching metadata together to a recovery location before re-enabling capture and reopening the conversation.
- Coverage follows what the app loads while you browse. A snapshot can contain a complete active branch, a tree, or a partial page. Separate pages and raw events are preserved without reconstructing a tree. Unopened conversations, alternative replies, and background updates may be missing.
- ChatGPT can list a conversation without loading its messages. Follow-ups can arrive as stream events while the saved snapshot stays at an earlier turn. Open or reload the chat to let ChatGPT request its native conversation JSON.
- ChatGPT backups capture Dots room history (on `/dots/*` and floating Dot chats), Dot profiles, activity topics/runs, and scheduled tasks. Room transcripts are saved at `chatgpt-raw/<room-uuid>.json` in the branch format that `chatcli backup` reads, recording the Dot's display name, `dots_url`, `dot_id`, and `account_id`. Outgoing messages and incoming live WebSocket updates merge into the saved room snapshot immediately; if no complete room history has been observed yet, live updates are marked `partial`.
- Dots responses with pagination cursors, running task/topic summaries, and filtered or paginated Duet timelines and task lists are saved as `partial` snapshots. Partial observations never overwrite a fuller `branch` snapshot, and items absent from a filtered or paginated list are never removed from `catalog.json`.
- Claude backups capture Duet channels, timelines, live message streams, threads (linking task threads via `taskId` in `.backup.json`), task boards and individual tasks, sessions, and scheduled triggers under `claude-raw/<org>/duet/`, keeping the top-level `claude-raw/<org>/` layout compatible with `claudecli backup`.
- ChatGPT generation end records include the server conversation ID, request parent ID, and final message ID when the stream identifies them. They record `[DONE]`, the server completion event, and the reader outcome separately. `chatcli backup` can replay eligible completed follow-ups from the raw events.
- Gemini backups capture `MaZiqc` conversation lists, `hNvQHb` opened conversation snapshots (unwrapping the native turn array and marking paginated or incomplete histories as `partial`), and streamed replies from `StreamGenerate` and `geminiweb-pa.clients6.google.com/v1/processSession` WebChannel XHR streams (excluding `at=` XSRF tokens, query session IDs, and `ofs=0` attestation blobs). Multi-account sessions (`/app`, `/u/1/app`, …) are scoped by Google account ID and `authUser` so concurrent tabs never mix accounts.
- ChatGPT observes conversation fetch responses and skips public share pages and recognized temporary chats. Claude also observes the conversation cache and retains binary conversation RPC responses. Capture excludes credential sources and can miss traffic if any app changes its routes, transport, or cache schema.
- Attachments, artifacts, and tool results are retained as they appear in the observed data. Referenced binaries and separate project or artifact APIs are outside coverage. Each response is capped at 32 MiB, with a 1 MiB limit per SSE record. Interrupted or limited captures stay provisional.

## Commands

- **Title** — select it, type a prefix, and press Enter. Selecting it is exactly like typing `Title: ` into the palette yourself. The prefix is applied immediately and automatically restored whenever you revisit that exact URL. Tabs with a saved prefix are visually marked with `🔸` at the start of the displayed title.
- **Title clear** — remove the saved prefix for the current page. You can also type `Title clear` directly.
- **Copy current page** — copy the current page as `[title](URL)`.
- **Toggle Github** — switch between a GitHub repository and its standard GitHub Pages site when available.
- **Toggle AI Chat** — switch a ChatGPT or Claude conversation to the matching Plutonium chat and back to the originating service.
- **Repeat last command** — rerun the last successful repeatable palette item.
- **Settings** — choose the local data folder, sync pending action logs, and manage caption recording and conversation backups.
- **Export command logs** — download the recent in-browser command history as TSV.

Typed commands are case-insensitive. Once you enter a parameterized command such as `Title ` or `Title: `, the palette stays in that command mode: your free-text invocation remains runnable while related explicit commands such as **Title clear** stay visible. For Title, everything after the first colon is the prefix, so `title: Project X` and `Title: prefix: more text` both work. `Title clear` clears the prefix, while `Title: clear` deliberately sets the literal prefix `clear`.

Title preferences are matched against the exact page URL, including its query string and fragment. For example, `Title: Project X` displays as `🔸Project X🔸 <site title>`. The saved preference in `titles.jsonl` is `Project X`. Action logs omit the leading marker from the displayed title.

## Local data

The selected folder (e.g. `~/Documents/data/anand-chrome-tools/`) contains the following files, plus the site directories if you enable [conversation backups](#conversation-backups).

- `titles.jsonl` — an append-only history of Title changes. Each line records the UTC timestamp, exact URL, and prefix; a `null` prefix means the saved title was cleared. Title changes are written immediately.
- `actions-YYYY-MM.jsonl` — command/activity logs grouped by UTC month. Actions are first stored safely in `chrome.storage.local` and flushed to disk once daily, or immediately with **Sync action logs** in Settings. Every logged palette action records the invoking page's exact `url` and `title`; commands may add further action-specific fields at the top level.

The URL→title-prefix map and usage/frecency data live in `chrome.storage.local`, so normal browsing does not require rereading JSONL files. When you choose or change the data folder, the extension replays `titles.jsonl` to rebuild the title-prefix map. Manual edits to `titles.jsonl` take effect after choosing the folder again. On first opening the palette after this update, older bookmark-ID usage statistics are combined by title wherever the retained 90-day action logs identify those IDs, including IDs of deleted bookmarks.

If the data folder is unavailable, Title commands report an error. Pending action logs remain queued in browser storage and the extension retries at the next UTC midnight. If Settings shows **Reconnect required**, use **Reconnect folder** to restore access even when the action queue is empty.

The palette works on ordinary `http://` and `https://` pages. Browser-internal or protected pages such as `edge://extensions` do not allow extension script injection. If a shortcut is missing because of a conflict, set it at `edge://extensions/shortcuts`.

## Developer notes

The extension is dependency-free Manifest V3 with no build step.

- `manifest.json` declares permissions, browser shortcuts, and the toolbar action.
- `icon.svg` is the icon source and Settings favicon. The manifest uses the PNG exports at 16, 32, 48, and 128 pixels.
- `service-worker.js` injects the palette on demand and handles browser actions, logging, export, and the conversation backup queues and disk writes.
- `chatgpt-capture.js` observes conversation, Dot, Duet, task, and account data (`fetch`, ChatGPT `WebSocket`, Gemini `XMLHttpRequest` WebChannel streams, and Claude conversation IndexedDB) in the page's main world, stripping transport/API tokens before relay. `chatgpt-bridge.js` relays bounded fragments from the isolated world. The worker registers both scripts at document start for each enabled site.
- `palette-core.js` contains shared logic for search and ranking, bookmarklets, GitHub URL mapping, account ID resolution, and backup snapshot/entity classification and promotion.
- `content-script.js` is an idempotent injected palette UI and applies clipboard/download effects returned by the worker.
- `settings.html` / `settings.js` provide both the toolbar popup and the full Settings tab. Directory selection and permission prompts use the tab.
- `meet-provider.js` adapts Google Meet’s controls and caption DOM. `meet-content.js` handles the badge, pause boundaries and revisioned observations. `meet-recording.js` owns the strict IndexedDB transactions, file checkpoints and recovery. Content scripts run in the isolated world on Meet only, using existing extension permissions.
- `filesystem.js` stores the selected directory handle in IndexedDB and contains the file read, write, and append helpers shared by settings and the service worker.
- `test.js` covers manifest wiring, shared logic, and backup regressions.

The fuzzy matcher uses fzf-style space-separated AND terms with a compact fzy-style subsequence score. It rewards word starts and consecutive characters, mildly penalizes gaps, and uses frecency only after textual relevance.

Bookmarklets use `chrome.userScripts.execute()` in the page's `MAIN` world. Stored bookmarklet URLs are percent-decoded once after removing `javascript:` before execution. This is why **Allow User Scripts** must be enabled.

Local-data design is intentionally boring and low-overhead. Action logs stay flat: the logger owns the core fields (`eventId`, `timestamp`, `type`, `name`, `id`, `url`, `title`, `status`, `repeated`, `error`) and commands may add arbitrary action-specific fields. The `url` and `title` are captured before executing the action, so actions such as tab switches preserve the page from which they were invoked rather than the destination page. Both the in-browser log and JSONL archive preserve extra fields; TSV export discovers and includes them automatically. The MV3 service worker can disappear after idle time, so pending action logs, title-prefix state, and usage state live in `chrome.storage.local`, never only in memory. The first pending action log schedules a single alarm for the next UTC midnight; a successful flush leaves no recurring alarm behind until another action is pending. There is no unload/exit flush because asynchronous work during service-worker shutdown is not reliable. The JSONL files are an append-only archive, not the live index, so worker startup does not reread or parse them. This avoids filesystem I/O on ordinary browser activity while preserving the existing fast local usage ranking. Monthly files also keep the File System Access API's copy-on-write append cost bounded.

The selected `FileSystemDirectoryHandle` lives in IndexedDB because file-system handles are structured-cloneable there. The full Settings tab can request write permission again from a user gesture. The queue stays in browser storage until a write succeeds. Each JSONL entry has an `eventId`; a crash in the very small interval after a file append but before queue acknowledgement can produce a duplicate on retry rather than lose an action.

Permissions are intentionally limited to the implemented features:

- `alarms` — one-shot daily flush of pending action logs.
- `bookmarks` — discover bookmarklets.
- `tabs` and `tabGroups` — search and switch open tabs.
- `storage` — title prefixes, pending action and conversation backup queues, recent logs, usage/frecency, and last-command state. Backup data uses local storage, never sync storage.
- `unlimitedStorage` — queued backups can exceed the default 10 MB quota. It does not guarantee free disk space; write errors remain visible and queued data is retained.
- `scripting` plus `http://*/*` / `https://*/*` host access — inject the palette, apply saved title prefixes, and register opt-in MAIN/isolated observers restricted to ChatGPT, Claude, or Gemini origins. No additional permissions were introduced for backups.
- `userScripts` — execute bookmarklet code in the page's main world.

Keep the repo flat and dependency-free unless a feature clearly justifies another boundary.

Run checks with:

```bash
npm test
```

Run `node test-meet-browser.js` with Chrome and OpenSSL for the Google Meet lifecycle test. It maps Meet to a local HTTPS fixture in an isolated Chromium profile and exercises the packaged extension, IndexedDB, and Chromium’s origin-private filesystem. On Linux, run `xvfb-run -a env MEET_HEADED=1 node test-meet-browser.js` to also exercise the toolbar popup.
