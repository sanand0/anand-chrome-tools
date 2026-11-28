// @ts-check

import { appendText } from "./filesystem.js";

const number = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const language = (value) => typeof value === "string" && /^[a-z]{2,8}(?:-[a-z0-9]{1,8}){0,4}$/i.test(value) ? value : "";
export const diagnosticControl = /^(?:captions?\b|live captions?\b|(?:translated captions?|translat(?:e|ing|ion)|speech translation|spoken language)\b|(?:turn (?:on|off)|enable|disable|show|hide) (?:live |closed |translated )?captions?\b)/i;

// Only allow bounded caption UI metadata and row measurements over the message boundary.
export function captionDiagnostic(event) {
  if (!event || typeof event !== "object") return null;
  const { kind } = event;
  if (kind === "activation" && ["menu", "enable"].includes(event.action)) return { kind, action: event.action };
  if (kind === "state" && ["on", "off", "unavailable"].includes(event.status)) {
    const controls = Array.isArray(event.controls) ? event.controls.slice(0, 16).flatMap((control) => {
      const label = typeof control?.label === "string" ? control.label.slice(0, 100) : "";
      const state = (value) => ["true", "false", "mixed"].includes(value) ? value : undefined;
      return diagnosticControl.test(label) ? [{
        label, pressed: state(control.pressed), selected: state(control.selected), expanded: state(control.expanded),
      }] : [];
    }) : [];
    return {
      kind, status: event.status, region: Boolean(event.region),
      language: language(event.language), uiLanguage: language(event.uiLanguage), controls,
    };
  }
  if (kind === "region" && ["attached", "replaced", "lost"].includes(event.action)) return { kind, action: event.action };
  if (kind === "layout") return {
    kind, known: number(event.known), fallback: number(event.fallback), unreadable: number(event.unreadable),
    blocked: number(event.blocked), unknown: number(event.unknown), matched: number(event.matched),
  };
  if (kind === "row" && ["new", "growth", "edit", "trim"].includes(event.change) && number(event.row)) return {
    kind, change: event.change, row: event.row, chars: number(event.chars), previousChars: number(event.previousChars),
    speakerChanged: Boolean(event.speakerChanged), coalesced: Boolean(event.coalesced),
    language: language(event.language),
  };
  if (kind === "boundary" && number(event.boundary) &&
      ["resume", "reattach", "reconnect", "caption-toggle", "region-redraw", "row-redraw"].includes(event.source) &&
      ["baseline", "unreadable", "speaker-changed", "language-changed", "repeated-anchor", "matches-private-history",
        "no-stable-anchor", "waiting-for-new-words", "continued"].includes(event.reason)) return {
    kind, boundary: event.boundary, source: event.source, reason: event.reason,
    method: ["prefix", "rolling", "edited-prefix"].includes(event.method) ? event.method : undefined,
    changed: Boolean(event.changed), visibleChars: number(event.visibleChars), capturedChars: number(event.capturedChars),
  };
  if (kind === "overflow" && number(event.count)) return { kind, count: event.count };
  return null;
}

const utc = (value) => new Date(value).toISOString();

export async function appendMeetDiagnostics(folder, recording, events) {
  if (!events.length) return;
  const logs = await folder.getDirectoryHandle("logs", { create: true });
  const name = `${recording.filename.replace(/\.md$/, "")}-${recording.id}.jsonl`;
  for (const [month, records] of Map.groupBy(events, (event) => utc(event.at).slice(0, 7))) {
    const directory = await logs.getDirectoryHandle(month, { create: true });
    let tail = 0;
    try {
      const file = await (await directory.getFileHandle(name)).getFile();
      if (file.size) {
        // A replacement can commit before IndexedDB acknowledges it. Read only the
        // last line and skip committed sequence numbers when replaying the batch.
        const data = await file.slice(-16_384).text();
        let last;
        try { last = JSON.parse(data.trimEnd().split("\n").at(-1)); } catch { /* A corrupted tail cannot be replayed safely. */ }
        if (!data.endsWith("\n") || last?.recording !== recording.id || !number(last.index)) {
          throw new Error("Caption diagnostic file conflicts with the recording.");
        }
        tail = last.index;
      }
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
    const exportedAt = utc(Date.now());
    const pending = records.filter(({ index }) => index > tail).map(({ recording: id, at, committedAt, ...record }) =>
      JSON.stringify({ format: 1, recording: id, observedAt: utc(at), committedAt: utc(committedAt), exportedAt, ...record }) + "\n");
    if (pending.length) await appendText(directory, name, pending.join(""));
  }
}
