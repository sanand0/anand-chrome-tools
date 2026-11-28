// @ts-check

(() => {
  if (globalThis.anandMeetRecorder) return;
  globalThis.anandMeetRecorder = true;
  const provider = globalThis.AnandMeetProvider;
  const tokenKey = "anand-meet-caption-session";
  const tokenId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const RETRY_MS = 1000;
  const packetSize = 128;
  const diagnosticLimit = 4 * packetSize;
  let enabled = false;
  let current;
  let reconcileTimer;
  let previousAdmission;
  let panel;

  const lifecycle = new MutationObserver((records) => {
    if (current?.region && !current.region.isConnected) {
      scan(false);
      reconcile();
    } else if (records.some(provider.controlMutation)) {
      clearTimeout(reconcileTimer);
      reconcileTimer = undefined;
      reconcile();
    } else if (records.some((record) => !provider.isCaptionMutation(record))) schedule();
  });
  const captionObserver = new MutationObserver((records) => scan(false, records));
  const controlAttributes = ["aria-label", "aria-pressed", "aria-checked", "aria-expanded", "aria-hidden", "aria-selected", "hidden", "inert", "lang"];

  function setEnabled(value) {
    enabled = value;
    if (!value) {
      lifecycle.disconnect();
      if (current) {
        // Stop immediately. The worker may already have committed a sent observation.
        disconnectSpeech(current);
        current.pending.clear();
        current.diagnostics.length = 0;
        current.diagnosticOverflow = 0;
        detach();
      }
      return;
    }
    lifecycle.observe(document, {
      subtree: true, childList: true, attributes: true, attributeFilter: controlAttributes,
    });
    reconcile();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.meetCaptionsEnabled) setEnabled(changes.meetCaptionsEnabled.newValue === true);
  });
  chrome.storage.local.get("meetCaptionsEnabled").then(({ meetCaptionsEnabled }) => setEnabled(meetCaptionsEnabled === true)).catch(() => {});

  function schedule(delay = 60) {
    if (enabled) reconcileTimer ??= setTimeout(() => { reconcileTimer = undefined; reconcile(); }, delay);
  }
  addEventListener("popstate", () => schedule());
  addEventListener("pageshow", () => schedule());
  // Handles SPA URL changes even if Meet reuses the same control nodes.
  setInterval(() => {
    if (!enabled) return;
    reconcile();
    if (current) {
      render();
      if (current.id && !current.sending && !current.commands.length && !current.pending.size &&
          Date.now() - current.polledAt > 2500) void poll(current);
    }
  }, 1000);

  document.addEventListener("click", (event) => {
    if (current && provider.leaving(event)) current.leaveAt = Date.now();
  }, true);

  function getTokens(code) {
    const valid = (value) => value?.code === code && tokenId.test(value.id) && tokenId.test(value.fresh);
    try {
      const remembered = JSON.parse(sessionStorage.getItem(tokenKey) || "null");
      if (valid(remembered)) return remembered;
    } catch { /* Storage may be unavailable. */ }
    const navigation = history.state?.[tokenKey];
    if (valid(navigation)) return navigation;
    return { code, id: crypto.randomUUID(), fresh: crypto.randomUUID() };
  }

  function saveTokens(tokens) {
    try {
      if (tokens) sessionStorage.setItem(tokenKey, JSON.stringify(tokens));
      else sessionStorage.removeItem(tokenKey);
    } catch { /* Session storage is only a hint. */ }
    try {
      // Chromium can restore navigation entries after a crash without restoring their
      // sessionStorage. Keep the opaque hint alongside Meet's existing history fields.
      const state = history.state;
      if (state !== null && Object.getPrototypeOf(state) !== Object.prototype) return;
      if (state?.[tokenKey]?.id === tokens?.id && state?.[tokenKey]?.fresh === tokens?.fresh) return;
      const next = { ...state };
      if (tokens) next[tokenKey] = tokens;
      else delete next[tokenKey];
      history.replaceState(next, "");
    } catch { /* Leave unusual or unavailable page history alone. */ }
  }

  function start(code, admission) {
    const tokens = getTokens(code);
    saveTokens(tokens);
    const session = {
      lease: crypto.randomUUID(),
      code, admission, tokens, detectedAt: Date.now(), pending: new Map(), commands: [],
      diagnostics: [], diagnosticOverflow: 0, seen: new WeakMap(), blocked: new WeakMap(),
      visible: [], nextRow: 0, nextBoundary: 0, polledAt: 0, muted: false, engaged: false, lastClicks: {},
    };
    current = session;
    render();
    void connect(session);
  }

  async function connect(session) {
    if (current !== session || session.connecting) return;
    session.connecting = true;
    try {
      const result = await send({ type: "meet-open", lease: session.lease, detectedAt: session.detectedAt, ...session.tokens });
      // A disappearing call can still leave a committed start before its reply.
      if (current !== session) return;
      Object.assign(session, result, { fence: result.resumed ? "reattach" : "", error: "" });
      const fallback = result.id === session.tokens.id ? session.tokens.fresh : crypto.randomUUID();
      saveTokens({ code: session.code, id: result.id, fresh: fallback });
      reconcile();
    } catch {
      session.error = "Browser storage unavailable";
      if (current === session) setTimeout(() => void connect(session), RETRY_MS);
    } finally {
      session.connecting = false;
      if (current === session) render();
    }
  }

  function reconcile() {
    if (!enabled) return;
    const code = provider.code();
    const admission = provider.admission();
    if (current && current.code !== code) {
      previousAdmission = current.admission;
      finish(current, false);
    }
    if (!admission) previousAdmission = null;
    if (!code || !admission) {
      if (current) {
        if (current.leaveAt || provider.ended()) finish(current, true, current.leaveAt || Date.now());
        else if (provider.lobby()) finish(current, false);
        else {
          if (current.watching) diagnose(current, { kind: "region", action: "lost" });
          disconnectSpeech(current);
          if (current.diagnostics.length) void drain(current);
          current.fence = "reconnect";
          current.unavailable = true;
          render();
        }
      } else if (provider.ended()) {
        // A reload may land on Meet's post-call screen before another call uses the code.
        // Never reuse its hint after the UI confirms departure.
        saveTokens(null);
      }
      return;
    }
    // Meet can change the URL before replacing the old call toolbar.
    if (admission === previousAdmission) return;
    if (!current) start(code, admission);
    const session = current;
    session.admission = admission;
    if (Date.now() - session.leaveAt > 5000) session.leaveAt = 0;
    if (!session.id) return;
    const state = provider.captions();
    session.unavailable = !state.on;
    if (state.on) {
      session.engaged = true;
      if (session.muted) markMuted(session, false);
    } else if (state.off && session.engaged && !session.muted) markMuted(session, true);
    if (!session.paused && !session.changing) {
      const diagnostic = provider.diagnosticState(state);
      const signature = JSON.stringify(diagnostic);
      if (signature !== session.diagnosticState) {
        session.diagnosticState = signature;
        diagnose(session, { kind: "state", ...diagnostic });
      }
      // Opening the menu and enabling captions are distinct actions. Retry each
      // slowly, but click a newly available enable control without the menu delay.
      if (!state.on && !session.muted && !session.engaged && state.action &&
          Date.now() - (session.lastClicks[state.actionKind] || 0) >= 3000) {
        session.lastClicks[state.actionKind] = Date.now();
        diagnose(session, { kind: "activation", action: state.actionKind });
        state.action.click();
      }
      if (!state.on && state.off && session.region) {
        disconnectSpeech(session);
        session.fence = "caption-toggle";
      } else if (state.on && state.region) {
        if (session.region !== state.region || !session.watching) watchSpeech(session, state.region);
      } else if (session.watching) {
        diagnose(session, { kind: "region", action: "lost" });
        captionObserver.disconnect();
        session.watching = false;
      }
      const meta = provider.metadata(code);
      const metaSignature = JSON.stringify(meta);
      if (metaSignature !== session.metaSignature) {
        session.metaSignature = metaSignature;
        session.meta = meta;
      }
      if (session.meta || session.diagnostics.length || session.diagnosticOverflow) void drain(session);
    }
    render();
  }

  function markMuted(session, muted) {
    session.muted = muted;
    session.muteChanged = true;
    void drain(session);
  }

  function diagnose(session, event, at = Date.now()) {
    if (session.paused || session.changing) return;
    if (session.diagnostics.length < diagnosticLimit) session.diagnostics.push({ ...event, at });
    else {
      session.diagnosticOverflow++;
      session.diagnosticOverflowAt = at;
    }
  }

  function watchSpeech(session, region) {
    captionObserver.disconnect();
    const previous = session.region;
    session.region = region;
    const replacement = Boolean(previous && previous !== region);
    diagnose(session, { kind: "region", action: replacement ? "replaced" : "attached" });
    if (session.fence || (replacement && session.quarantined)) {
      const { rows } = provider.layout(region);
      const source = session.fence || "region-redraw";
      session.fence = "";
      session.visible = [];
      for (const row of rows) blockRow(session, row, source);
      session.quarantined = Boolean(rows.length);
    }
    session.watching = true;
    captionObserver.observe(region, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["lang"] });
    scan(replacement);
  }

  function disconnectSpeech(session) {
    captionObserver.disconnect();
    session.watching = false;
    session.region = null;
    session.visible = [];
    session.blocked = new WeakMap();
    session.blockedRows = [];
    session.quarantined = false;
    session.diagnosticLayout = undefined;
    session.diagnosticState = undefined;
  }

  function blockRow(session, row, source) {
    if (session.blocked.has(row)) return;
    // The public continuation needs its own turn, even if this row was saved before Pause.
    session.seen.delete(row);
    session.blocked.set(row, { id: ++session.nextBoundary, source });
  }

  const anchorWord = (word) => word.toLowerCase().replace(/^\p{P}+|\p{P}+$/gu, "") || word;
  const matchesAt = (words, anchor, offset = 0) =>
    words.length >= offset + anchor.length && anchor.every((word, i) => words[offset + i] === word);

  function uniqueOffset(words, anchor) {
    const first = words.findIndex((_, i) => matchesAt(words, anchor, i));
    if (first < 0 || words.slice(first + 1).some((_, i) => matchesAt(words, anchor, first + i + 1))) return -1;
    return first;
  }

  function alignBoundary(previous, keys) {
    const before = previous.keys;
    const minimum = 4;
    const inPrivateHistory = (anchor) => previous.privateKeys.some((_, i) => matchesAt(previous.privateKeys, anchor, i));
    // Prefer the whole private prefix. Once it has scrolled away, require a stable
    // public anchor that can't also identify the original private window.
    const prefix = before.slice(0, previous.cutoff || minimum);
    const prefixMatches = matchesAt(keys, prefix);
    const privateMatch = prefixMatches && !previous.cutoff && inPrivateHistory(prefix);
    if (prefixMatches && !privateMatch) {
      return { method: "prefix", cutoff: previous.cutoff, dropped: 0 };
    }
    for (let dropped = Math.max(1, before.length - keys.length); dropped <= before.length - minimum; dropped++) {
      if (before[dropped] !== keys[0]) continue;
      const anchor = before.slice(dropped);
      if (!matchesAt(keys, anchor)) continue;
      if (uniqueOffset(before, anchor) !== dropped || uniqueOffset(keys, anchor) !== 0) return { reason: "repeated-anchor" };
      if (dropped >= previous.cutoff && inPrivateHistory(anchor)) return { reason: "matches-private-history" };
      return { method: "rolling", cutoff: Math.max(0, previous.cutoff - dropped), dropped };
    }
    // Earlier words can be edited in place. A unique tail of the excluded prefix
    // still marks where the public text starts. An edited boundary is ambiguous.
    if (previous.cutoff >= minimum) {
      const start = Math.max(0, previous.cutoff - 8);
      const anchor = before.slice(start, previous.cutoff);
      const at = uniqueOffset(keys, anchor);
      if (at >= 0 && uniqueOffset(before, anchor) === start) {
        return { method: "edited-prefix", cutoff: at + anchor.length, dropped: 0 };
      }
    }
    return { reason: privateMatch ? "matches-private-history" : "no-stable-anchor" };
  }

  function logBoundary(session, boundary, turn, reason, method, capturedChars = 0) {
    const text = turn?.text ?? null;
    const changed = typeof boundary.observedText === "string" && text !== null && text !== boundary.observedText;
    const observed = text !== boundary.observedText ||
      turn?.speaker !== boundary.observedSpeaker || turn?.language !== boundary.observedLanguage;
    if (!observed) return;
    // Ordinary row events already log continued updates. Record every distinct
    // withheld window and transitions into capture or a new alignment method.
    if (reason !== "continued" || boundary.reason !== reason || boundary.method !== method) {
      diagnose(session, { kind: "boundary", boundary: boundary.id, source: boundary.source,
        reason, method, changed, visibleChars: text?.length ?? 0, capturedChars });
    }
    Object.assign(boundary, { observedText: text, observedSpeaker: turn?.speaker, observedLanguage: turn?.language, reason, method });
  }

  function readSpeech(session, row) {
    const turn = provider.read(row);
    const previous = session.blocked.get(row);
    if (!previous) return turn;
    if (!turn) {
      logBoundary(session, previous, turn, "unreadable");
      return null;
    }
    const words = turn.text.split(" ");
    const keys = words.map(anchorWord);
    if (!previous.keys) {
      // Read the baseline only after Resume. Keep it in the page's isolated memory
      // and never send its words, including to the diagnostic log.
      Object.assign(previous, {
        speaker: turn.speaker, language: turn.language, words, keys, privateKeys: keys, cutoff: words.length, saved: [],
      });
      logBoundary(session, previous, turn, "baseline");
      return null;
    }
    const contextChange = previous.speaker !== turn.speaker ? "speaker-changed"
      : previous.language !== turn.language ? "language-changed" : "";
    if (contextChange) {
      logBoundary(session, previous, turn, contextChange);
      return null;
    }
    const aligned = alignBoundary(previous, keys);
    // Do not adopt an ambiguous or shortened prefix as a new baseline. The old
    // private words may reappear on Meet's next redraw.
    if (aligned.reason) {
      logBoundary(session, previous, turn, aligned.reason);
      return null;
    }
    const { dropped, cutoff, method } = aligned;
    const saved = dropped > previous.cutoff
      ? [...previous.saved, ...previous.words.slice(previous.cutoff, dropped)] : previous.saved;
    Object.assign(previous, { words, keys, cutoff, saved });
    if (cutoff === words.length) {
      logBoundary(session, previous, turn, "waiting-for-new-words", method);
      return null;
    }
    const text = [...saved, ...words.slice(cutoff)].join(" ");
    logBoundary(session, previous, turn, "continued", method, text.length);
    return { ...turn, text };
  }

  function similar(a, b) {
    if (a.speaker !== b.speaker) return false;
    const old = a.text.toLowerCase();
    const next = b.text.toLowerCase();
    return old.startsWith(next) || next.startsWith(old) || old.endsWith(" " + next) ||
      old.split(" ").slice(0, 3).join(" ") === next.split(" ").slice(0, 3).join(" ");
  }

  function scan(replacement, records = []) {
    const session = current;
    if (!session?.watching || session.paused || session.changing || provider.code() !== session.code ||
        !provider.admission() || provider.explicitlyOff()) return;
    const { rows, known, fallback, unknown } = provider.layout(session.region);
    const prior = session.visible;
    const at = Date.now();
    // Mutation records for a detached subtree can still contain its final correction.
    // Read only known, on-the-record rows here.
    for (const entry of prior) {
      if (entry.node.isConnected) continue;
      const turn = readSpeech(session, entry.node);
      if (turn) Object.assign(entry, trackTurn(session, { node: entry.node, ...turn }, at));
    }
    if (!session.region.isConnected) {
      if (session.pending.size || session.diagnostics.length || session.diagnosticOverflow) void drain(session);
      schedule(0);
      return;
    }
    const blockedReplaced = session.quarantined && records.some((record) => record.type === "childList" &&
      [...record.removedNodes].some((node) => session.blocked.has(node) ||
        session.blockedRows.some((row) => node.contains(row))));
    if (blockedReplaced) for (const record of records) {
      for (const node of record.addedNodes) {
        for (const row of rows) if (node.contains(row)) blockRow(session, row, "row-redraw");
      }
    }
    session.blockedRows = rows.filter((row) => session.blocked.has(row));
    session.quarantined = Boolean(session.blockedRows.length);
    let blocked = 0;
    const live = rows.flatMap((node) => {
      const turn = readSpeech(session, node);
      if (turn) return [{ node, ...turn }];
      if (session.blocked.has(node)) blocked++;
      return [];
    });
    // Reconcile the old suffix with the new prefix on region replacement or an
    // anchored re-render. Separate nodes appended normally are separate utterances.
    let matched = 0;
    if (replacement === true || (prior.length >= 2 && !live.some(({ node }) => session.seen.has(node)))) {
      for (let count = Math.min(prior.length, live.length); count >= (replacement === true ? 1 : 2); count--) {
        const tail = prior.slice(-count);
        if (!tail.every((entry, i) => similar(entry, live[i]) &&
            (!session.seen.has(live[i].node) || session.seen.get(live[i].node).row === entry.row))) continue;
        for (let i = 0; i < count; i++) session.seen.set(live[i].node, tail[i]);
        matched = count;
        break;
      }
    }
    const layout = { known, fallback, unknown, blocked, unreadable: rows.length - blocked - live.length, matched };
    const signature = JSON.stringify(layout);
    if (signature !== session.diagnosticLayout) {
      session.diagnosticLayout = signature;
      diagnose(session, { kind: "layout", ...layout }, at);
    }
    session.visible = live.map((entry) => trackTurn(session, entry, at));
    if (session.pending.size || session.diagnostics.length || session.diagnosticOverflow) void drain(session);
  }

  function trackTurn(session, entry, at) {
    const previous = session.seen.get(entry.node);
    entry.row = previous?.row ?? ++session.nextRow;
    const spoken = entry.text;
    const speakerChanged = Boolean(previous && previous.speaker !== entry.speaker);
    const trimmed = !speakerChanged && previous?.text.endsWith(" " + spoken);
    if ((previous?.visibleText ?? previous?.text) !== spoken || speakerChanged || previous?.language !== entry.language) {
      const change = !previous ? "new" : trimmed ? "trim" : spoken.startsWith(previous.text) && !speakerChanged &&
        spoken.length > previous.text.length ? "growth" : "edit";
      diagnose(session, { kind: "row", row: entry.row, change, chars: spoken.length, previousChars: previous?.text.length || 0,
        speakerChanged, coalesced: session.pending.has(entry.row), language: entry.language }, at);
    }
    // Keep the removed prefix when Meet replaces visible caption text with its suffix.
    entry.visibleText = trimmed ? spoken : undefined;
    if (trimmed) entry.text = previous.text;
    if (previous?.text !== entry.text || speakerChanged) {
      const { row, speaker, text } = entry;
      session.pending.set(row, { row, speaker, text, at });
    }
    session.seen.set(entry.node, entry);
    return entry;
  }

  function finish(session, confirmed, at = Date.now()) {
    disconnectSpeech(session);
    if (session.id) {
      session.commands.push({ kind: "end", confirmed, at });
      void drain(session);
    }
    detach();
    saveTokens(null);
  }

  function detach() {
    current = null;
    panel?.host.remove();
    panel = null;
  }

  function toggle() {
    const session = current;
    if (!session?.id || session.changing) return;
    disconnectSpeech(session);
    session.changing = session.paused ? "resume" : "pause";
    session.commands.push({ kind: session.changing, at: Date.now() });
    render();
    void drain(session);
  }

  function nextPacket(session) {
    if (!session.commands.length && !session.pending.size && !session.meta && !session.muteChanged &&
        !session.diagnostics.length && !session.diagnosticOverflow) return null;
    const changes = [...session.pending.values()].slice(0, packetSize);
    for (const turn of changes) session.pending.delete(turn.row);
    const diagnostics = session.diagnostics.splice(0, packetSize);
    if (session.diagnosticOverflow && diagnostics.length < packetSize) {
      diagnostics.push({ kind: "overflow", count: session.diagnosticOverflow, at: session.diagnosticOverflowAt });
      session.diagnosticOverflow = 0;
    }
    const control = !session.pending.size && !session.diagnostics.length && !session.diagnosticOverflow && session.commands.shift();
    const packet = {
      type: "meet-packet", id: session.id, generation: session.generation, sequence: session.sequence + 1,
      kind: "observe", changes, diagnostics, meta: session.meta, muted: session.muteChanged ? session.muted : undefined, ...control,
    };
    session.meta = undefined;
    session.muteChanged = false;
    return packet;
  }

  async function send(message) {
    const reply = await chrome.runtime.sendMessage(message);
    if (!reply?.ok) throw new Error(reply?.error || "Caption recorder is unavailable.");
    const { ok, ...state } = reply;
    return state;
  }

  async function drain(session) {
    if (session.sending || session.retry) return;
    session.sending = true;
    while ((session.packet ??= nextPacket(session))) {
      const packet = session.packet;
      try {
        const state = await send(packet);
        session.packet = null;
        session.sequence = packet.sequence;
        const muted = session.muteChanged ? session.muted : state.muted;
        Object.assign(session, state, { muted, error: "" });
        if (packet.kind === session.changing) {
          session.changing = null;
          if (packet.kind === "resume") session.fence = "resume";
          if (current === session) reconcile();
        }
      } catch {
        session.error = "Browser storage unavailable · retrying";
        if (enabled || packet.kind === "end") session.retry = setTimeout(() => {
          session.retry = null;
          void drain(session);
        }, RETRY_MS);
        break;
      }
    }
    session.sending = false;
    if (current === session) render();
  }

  async function poll(session) {
    session.polledAt = Date.now();
    const sequence = session.sequence;
    try {
      const state = await send({ type: "meet-status", id: session.id });
      if (current !== session || session.sequence !== sequence || session.sending) return;
      if (state.id) Object.assign(session, state, { error: "" });
      else session.error = "Recording session changed";
      render();
    } catch {
      if (current !== session) return;
      session.error = "Browser storage unavailable";
      render();
    }
  }

  function createPanel() {
    const host = document.createElement("div");
    host.id = "anand-meet-recorder";
    const shadow = host.attachShadow({ mode: "open" });
    const css = new CSSStyleSheet();
    css.replaceSync(`
      :host { all: initial; position: fixed; inset: 12px auto auto 50%; translate: -50% 0;
        z-index: 2147483647; color-scheme: light dark; }
      .bar { --surface: light-dark(#fff, #242924); --ink: light-dark(#202b25, #f2f5f1);
        --muted: light-dark(#495d51, #bbc9bd); --mark: light-dark(#127249, #81d6a5);
        border: 1px solid light-dark(#becdc2, #53655a); border-radius: 14px;
        box-shadow: 0 4px 20px #101a1926; background: var(--surface); color: var(--ink);
        display: flex; align-items: center; gap: 8px; padding: 4px 5px 4px 9px;
        font: 600 12px/1.3 system-ui, sans-serif; max-width: calc(100vw - 26px); width: max-content; }
      .bar[data-state="paused"] { --mark: light-dark(#725400, #f5ca6a); }
      .bar[data-state="waiting"] { --mark: light-dark(#635227, #eed590); }
      .bar[data-state="error"] { --mark: light-dark(#ad3027, #ffa69d); }
      .label { color: var(--mark); }
      .clock { color: var(--muted); font-variant-numeric: tabular-nums; }
      .save { display: block; color: var(--muted); font-size: 11px; font-weight: 400; }
      .grip { cursor: grab; touch-action: none; padding: 3px; border-radius: 5px; }
      .grip:active { cursor: grabbing; }
      button { color: var(--ink); background: light-dark(#eef2ee, #343d36);
        font: inherit; padding: 4px 8px; min-height: 28px; cursor: pointer;
        border: 1px solid transparent; border-radius: 8px; }
      button:focus-visible { outline: 2px solid var(--mark); outline-offset: 1px; }
      button:disabled { cursor: default; }
    `);
    shadow.adoptedStyleSheets = [css];
    const bar = document.createElement("div");
    bar.className = "bar";
    const grip = document.createElement("span");
    grip.className = "grip";
    grip.textContent = "⠿";
    grip.setAttribute("aria-hidden", "true");
    const copy = document.createElement("div");
    const status = document.createElement("span");
    status.className = "label";
    status.setAttribute("role", "status");
    const clock = document.createElement("span");
    clock.className = "clock";
    const save = document.createElement("span");
    save.className = "save";
    copy.append(status, clock, save);
    const button = document.createElement("button");
    button.type = "button";
    button.addEventListener("click", toggle);
    bar.append(grip, copy, button);
    shadow.append(bar);
    document.documentElement.append(host);
    let offset;
    grip.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const rect = host.getBoundingClientRect();
      offset = [event.clientX - rect.left, event.clientY - rect.top];
      grip.setPointerCapture(event.pointerId);
    });
    grip.addEventListener("pointermove", (event) => {
      if (!offset) return;
      host.style.translate = "none";
      host.style.left = `${Math.max(0, Math.min(innerWidth - host.offsetWidth, event.clientX - offset[0]))}px`;
      host.style.top = `${Math.max(0, Math.min(innerHeight - host.offsetHeight, event.clientY - offset[1]))}px`;
    });
    grip.addEventListener("lostpointercapture", () => { offset = null; });
    return { host, bar, status, save, clock, button };
  }

  function render() {
    if (!current) return;
    if (!panel?.host.isConnected) panel = createPanel();
    const session = current;
    const paused = session.changing === "pause" || session.paused;
    const unattended = session.unavailable || !session.id;
    const problem = session.error || session.fileError;
    const label = session.changing ? (paused ? "Pausing…" : "Resuming…") : paused ? "Paused · off the record" :
      session.error ? "Capture interrupted" : !session.id ? "Starting caption recorder…" :
        unattended ? "Captions unavailable" : session.fileError ? "Recording · file unavailable" : "Recording captions";
    panel.bar.dataset.state = problem ? "error" : paused ? "paused" : unattended ? "waiting" : "recording";
    if (panel.status.textContent !== label) panel.status.textContent = label;
    if (session.startedAt) {
      const sec = Math.max(0, Math.floor((Date.now() - session.startedAt) / 1000));
      panel.clock.textContent = ` · ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
    }
    const saved = session.savedAt ? `Last file save ${new Date(session.savedAt).toLocaleTimeString()}` : "No file saved yet";
    panel.save.textContent = session.error || (session.fileError ? "Pending in browser · reconnect folder in Settings" :
      session.needsResume && !session.changing ? "Previous pause carried over · press Resume to start" :
      session.dirty || session.pending.size || session.sending ? `Save pending · ${saved}` : saved);
    panel.button.textContent = paused ? "Resume" : "Pause";
    panel.button.disabled = !session.id || Boolean(session.changing);
  }
})();
