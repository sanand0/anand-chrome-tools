(() => {
  "use strict";

  const TYPE_FOR_PREFIX = { "@": "tab", "!": "bookmarklet", ">": "command" };
  const SCORE_MIN = -Infinity;
  const GAP_LEADING = -0.005;
  const GAP_TRAILING = -0.005;
  const GAP_INNER = -0.01;
  const MATCH_CONSECUTIVE = 1;
  const MATCH_WORD = 0.8;
  const MATCH_CAPITAL = 0.7;

  const searchText = (value) =>
    String(value ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();

  function matchBonuses(text) {
    const bonuses = new Array(text.length).fill(0);
    let previous = " ";
    for (let index = 0; index < text.length; index += 1) {
      const character = text[index];
      if (previous === " ") bonuses[index] = MATCH_WORD;
      else if (
        previous.toLowerCase() === previous &&
        character.toUpperCase() === character &&
        character.toLowerCase() !== character
      ) {
        bonuses[index] = MATCH_CAPITAL;
      }
      previous = character;
    }
    return bonuses;
  }

  // fzy-style optimal subsequence score: prefer consecutive characters and word starts.
  function fuzzyScore(needle, haystack) {
    if (!needle || !haystack || needle.length > haystack.length || haystack.length > 1024) {
      return SCORE_MIN;
    }

    const query = needle.toLowerCase();
    const text = haystack.toLowerCase();
    if (query === text) return query.length + 10;

    const bonuses = matchBonuses(haystack);
    let previousMatch = [];
    let previousBest = [];

    for (let queryIndex = 0; queryIndex < query.length; queryIndex += 1) {
      const currentMatch = new Array(text.length).fill(SCORE_MIN);
      const currentBest = new Array(text.length).fill(SCORE_MIN);
      const gap = queryIndex === query.length - 1 ? GAP_TRAILING : GAP_INNER;
      let best = SCORE_MIN;

      for (let textIndex = 0; textIndex < text.length; textIndex += 1) {
        if (query[queryIndex] === text[textIndex]) {
          const score =
            queryIndex === 0
              ? textIndex * GAP_LEADING + bonuses[textIndex]
              : textIndex > 0
                ? Math.max(
                    previousBest[textIndex - 1] + bonuses[textIndex],
                    previousMatch[textIndex - 1] + MATCH_CONSECUTIVE,
                  )
                : SCORE_MIN;
          currentMatch[textIndex] = score;
          best = Math.max(score, best + gap);
        } else {
          best += gap;
        }
        currentBest[textIndex] = best;
      }

      previousMatch = currentMatch;
      previousBest = currentBest;
    }

    return previousBest[text.length - 1];
  }

  function queryScore(query, texts) {
    const normalizedQuery = searchText(query);
    const candidates = texts.map(searchText).filter(Boolean);
    if (!normalizedQuery || !candidates.length) return null;

    const loweredQuery = normalizedQuery.toLowerCase();
    const loweredCandidates = candidates.map((text) => text.toLowerCase());
    if (loweredCandidates.some((text) => text === loweredQuery)) return { tier: 4, score: 0 };
    if (loweredCandidates.some((text) => text.startsWith(loweredQuery))) {
      return { tier: 3, score: 0 };
    }
    if (loweredCandidates.some((text) => text.includes(loweredQuery))) {
      return { tier: 2, score: 0 };
    }

    let score = 0;
    for (const term of normalizedQuery.split(" ")) {
      const best = Math.max(
        ...candidates.map((candidate, field) => fuzzyScore(term, candidate) - field * 0.05),
      );
      if (!Number.isFinite(best)) return null;
      score += best;
    }
    return { tier: 1, score };
  }

  function frecencyScore(stats = {}, now = Date.now()) {
    const count = Math.max(0, Number(stats.count) || 0);
    const lastUsed = Number(stats.lastUsed) || 0;
    if (!count || !lastUsed) return 0;
    const ageDays = Math.max(0, now - lastUsed) / 86_400_000;
    return 50 * Math.log2(count + 1) + 300 * Math.exp(-ageDays / 7);
  }

  // Bookmarklet usage is identified by title; execution still uses the browser bookmark ID.
  const usageKey = ({ type, id, label, name }) =>
    type === "bookmarklet" ? `bookmarklet-title:${name ?? label}` : id;

  function recentUsageCounts(logs, now = Date.now()) {
    const cutoff = now - 90 * 86_400_000;
    const counts = {};
    for (const entry of logs) {
      const { status, timestamp } = entry;
      const key = usageKey(entry);
      const time = Date.parse(timestamp);
      if (status === "success" && key && time >= cutoff && time <= now) {
        counts[key] = (counts[key] || 0) + 1;
      }
    }
    return counts;
  }

  function migrateBookmarkletUsage(usage, logs) {
    // Recover titles for old bookmark IDs (including deleted ones) from retained action logs.
    const titles = new Map(
      logs
        .filter(({ type, id, name }) => type === "bookmarklet" && id && name)
        .map(({ id, name }) => [id, name]),
    );
    let result = usage;
    for (const [id, name] of titles) {
      if (!result[id]) continue;
      if (result === usage) result = { ...usage };
      const key = usageKey({ type: "bookmarklet", name });
      const previous = result[key] || {};
      result[key] = {
        count: (Number(previous.count) || 0) + (Number(result[id].count) || 0),
        lastUsed: Math.max(Number(previous.lastUsed) || 0, Number(result[id].lastUsed) || 0),
      };
      delete result[id];
    }
    return result;
  }

  function parseQuery(rawQuery) {
    const raw = String(rawQuery ?? "");
    const type = TYPE_FOR_PREFIX[raw[0]] ?? null;
    return { type, query: (type ? raw.slice(1) : raw).trim() };
  }

  function parseCommandInput(rawInput, names = []) {
    const input = String(rawInput ?? "").trimStart();
    const match = input.match(/^([\p{L}\p{N}_-]+)(\s*:|\s+)(.*)$/su);
    if (!match) return null;

    const name = match[1].toLowerCase();
    if (names.length && !names.includes(name)) return null;
    return {
      name,
      argument: match[3].trim(),
      separator: match[2].includes(":") ? ":" : " ",
    };
  }

  function commandModeItems(items, rawInput, names = []) {
    const command = parseCommandInput(rawInput, names);
    if (!command) return null;

    const related = items.filter((item) => item.commandMode === command.name);
    if (!command.argument) return related;

    const typed = String(rawInput).trim().replace(/\s+/g, " ").toLowerCase();
    const exact = related.find(
      (item) => item.typedCommand?.replace(/\s+/g, " ").toLowerCase() === typed,
    );
    if (exact) return [exact, ...related.filter((item) => item !== exact && item.typedCommand)];

    return [
      {
        id: `typed-command:${command.name}`,
        type: "typed-command",
        prefix: ">",
        label: String(rawInput).trim(),
        detail: `Run ${command.name} command`,
      },
      ...related.filter((item) => item.typedCommand),
    ];
  }

  function rankItems(items, rawQuery, usage = {}, now = Date.now()) {
    const { type, query } = parseQuery(rawQuery);
    return items
      .filter((item) => !type || item.type === type)
      .map((item) => {
        const frecency = frecencyScore(usage[usageKey(item)], now);
        if (!query) return { ...item, frecency, tier: 0, score: 0 };
        const match = queryScore(query, item.texts?.length ? item.texts : [item.label]);
        return match ? { ...item, frecency, ...match } : null;
      })
      .filter(Boolean)
      .sort(
        (left, right) =>
          right.tier - left.tier ||
          right.score - left.score ||
          right.frecency - left.frecency ||
          left.label.localeCompare(right.label, undefined, { sensitivity: "base" }),
      );
  }

  function bookmarkletCode(url) {
    return decodeURIComponent(String(url ?? "").replace(/^\s*javascript:/i, ""));
  }

  function findBookmarklets(root) {
    const bookmarklets = [];

    const visit = (node, inBar = false, inBookmarklets = false) => {
      const underBar = inBar || node?.folderType === "bookmarks-bar";
      const underBookmarklets =
        inBookmarklets ||
        (underBar && !node?.url && node?.title?.trim().toLowerCase() === "bookmarklets");

      if (underBookmarklets && node?.url?.trim().toLowerCase().startsWith("javascript:")) {
        bookmarklets.push(node);
      }
      for (const child of node?.children || []) visit(child, underBar, underBookmarklets);
    };

    visit(root);
    return bookmarklets;
  }

  function githubTarget(rawUrl) {
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      return null;
    }

    if (url.hostname.toLowerCase() === "github.com") {
      const [owner, rawRepo] = url.pathname.split("/").filter(Boolean);
      if (!owner || !rawRepo) return null;
      const repo = rawRepo.replace(/\.git$/i, "");
      return {
        url:
          repo.toLowerCase() === `${owner.toLowerCase()}.github.io`
            ? `https://${owner}.github.io/`
            : `https://${owner}.github.io/${repo}/`,
        verify: true,
      };
    }

    const pagesMatch = url.hostname.match(/^([^.]+)\.github\.io$/i);
    if (!pagesMatch) return null;
    const owner = pagesMatch[1];
    const [repo] = url.pathname.split("/").filter(Boolean);
    return { url: `https://github.com/${owner}/${repo || `${owner}.github.io`}`, verify: false };
  }

  function aiChatTarget(rawUrl, returnSite) {
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      return null;
    }

    const plutoniumOrigin = "https://plutonium.tail87dc61.ts.net:8443";
    let chatId;
    let site;
    if (url.origin === plutoniumOrigin && url.pathname === "/chats/") {
      const match = url.hash.match(/^#\/c\/(.+)$/);
      if (!match || !["chatgpt", "claude"].includes(returnSite)) return null;
      chatId = match[1];
      site = returnSite;
      return {
        url: `${site === "claude" ? "https://claude.ai/chat/" : "https://chatgpt.com/c/"}${chatId}`,
        site: null,
      };
    } else if (url.origin === "https://chatgpt.com") {
      const match = url.pathname.match(/^\/c\/(.+)$/);
      if (!match) return null;
      chatId = match[1];
      site = "chatgpt";
    } else if (url.origin === "https://claude.ai") {
      const match = url.pathname.match(/^\/chat\/(.+)$/);
      if (!match) return null;
      chatId = match[1];
      site = "claude";
    } else {
      return null;
    }

    return { url: `${plutoniumOrigin}/chats/#/c/${chatId}`, site };
  }

  // Used only for comparisons. The saved native object is never normalized.
  function chatgptJSON(value) {
    if (Array.isArray(value)) return `[${value.map(chatgptJSON).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${chatgptJSON(value[key])}`).join(",")}}`;
    }
    return JSON.stringify(value);
  }

  function chatgptSnapshot(value, expectedId, messagePage = false) {
    if (!value || typeof value !== "object" || value.is_temporary_chat) return null;
    const id = value.conversation_id ?? value.id ?? (messagePage ? expectedId : null);
    if (id !== expectedId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return null;
    const messages = Object.create(null);
    let coverage = "partial";
    if (value.mapping && typeof value.mapping === "object" && !Array.isArray(value.mapping)) {
      const nodes = Object.entries(value.mapping);
      const roots = nodes.filter(([, n]) => n?.parent === null);
      const valid = nodes.length && roots.length === 1 && Object.hasOwn(value.mapping, value.current_node) && nodes.every(([key, n]) =>
        n && n.id === key && Array.isArray(n.children) &&
        new Set(n.children).size === n.children.length &&
        (n.message === null || (n.message && typeof n.message === "object" && n.message.id === key && n.message.content && typeof n.message.content === "object")) &&
        n.children.every((child) => typeof child === "string" && Object.hasOwn(value.mapping, child) && value.mapping[child]?.parent === key));
      // Child links validate each parent. Reachability rejects disconnected or missing links.
      const seen = new Set();
      const pending = valid ? [roots[0][0]] : [];
      while (pending.length) {
        const key = pending.pop();
        if (seen.has(key)) break;
        seen.add(key);
        for (const child of value.mapping[key].children) pending.push(child);
      }
      for (const [key, node] of nodes) if (node?.message) messages[key] = node.message;
      if (valid && !pending.length && seen.size === nodes.length) coverage = "tree";
    } else if (Array.isArray(value.messages)) {
      for (const message of value.messages) if (message?.id) messages[message.id] = message;
      if (!messagePage && value.messages.length && Object.keys(messages).length === value.messages.length &&
        value.messages.every((m) => typeof m?.id === "string" && m.id && m.content && typeof m.content === "object") &&
        value.messages.at(-1).id === value.current_node && value.page_info?.has_previous_page === false &&
        value.page_info?.has_next_page === false) coverage = "branch";
    } else return null;
    if (messages[value.current_node]?.status === "in_progress" ||
        Object.values(messages).some(chatgptEmptyImage)) coverage = "partial";
    return { id, coverage, messages, updateTime: typeof value.update_time === "number" && Number.isFinite(value.update_time) ? value.update_time : null };
  }

  function chatgptEmptyImage(message) {
    return message.author?.role === "tool" && message.channel === "final" &&
      message.content?.content_type === "multimodal_text" &&
      Array.isArray(message.content.parts) && message.content.parts.length === 0;
  }

  function chatgptSettled(before, after) {
    const role = before.author?.role;
    if (after.status !== "finished_successfully" || !["assistant", "tool"].includes(role) ||
        !Number.isFinite(before.create_time) || before.create_time !== after.create_time ||
        before.metadata?.parent_id !== after.metadata?.parent_id) return false;
    const image = after.author?.role === "tool" && after.channel === "final" &&
      after.content?.content_type === "multimodal_text" && Array.isArray(after.content.parts) &&
      after.content.parts.some((part) => part?.content_type === "image_asset_pointer" && part.asset_pointer);
    // ChatGPT can reuse the in-progress thinking ID for the finished image tool reply.
    if (before.status === "in_progress") {
      return role === after.author?.role || (role === "assistant" && before.content?.content_type === "thoughts" && image);
    }
    return image && chatgptEmptyImage(before);
  }

  // Missing/changed content can mean deletion, a branch switch, a page or a stale server.
  // A newer complete server version may edit or replace a branch. Retain both native versions.
  function chatgptPromotion(previous, next) {
    if (!previous) return next.coverage === "partial" ? "promote-provisional" : "promote";
    if (next.coverage === "partial" && previous.coverage !== "partial") return "partial";
    if (previous.coverage === "tree" && next.coverage !== "tree") return "lower-coverage";
    if (next.startedAt <= previous.finishedAt) return "overlapping-or-delayed";
    if (typeof next.fetchedAt === "number" && typeof previous.fetchedAt === "number" && next.fetchedAt < previous.fetchedAt) return "older-cache-time";
    if (next.updateTime !== null && previous.updateTime !== null && next.updateTime < previous.updateTime) return "older-server-time";
    if (next.coverage !== "partial" && Number.isFinite(previous.updateTime) && Number.isFinite(next.updateTime) &&
        next.updateTime > previous.updateTime) return "promote";
    for (const [id, message] of Object.entries(previous.messages)) {
      if (!Object.hasOwn(next.messages, id)) return "missing-messages";
      if (chatgptJSON(message.content) !== chatgptJSON(next.messages[id].content) &&
          (next.coverage === "partial" || !chatgptSettled(message, next.messages[id]))) return "changed-message-content";
      for (const key of ["attachments", "files", "files_v2", "sync_sources"]) {
        if (Object.hasOwn(message, key) && chatgptJSON(message[key]) !== chatgptJSON(next.messages[id][key])) return `changed-message-${key}`;
      }
    }
    return next.coverage === "partial" ? "promote-provisional" : "promote";
  }

  function claudeSnapshot(value, expectedId, _page = false, cache = {}) {
    if (!value || typeof value !== "object") return null;
    const id = value.uuid ?? value.conversationUuid;
    if (id !== expectedId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return null;
    const list = value.chat_messages ?? (value.kind === "hub_transcript" ? value.messages : null);
    if (!Array.isArray(list)) return null;
    const messages = Object.create(null);
    for (const m of list) if (typeof m?.uuid === "string") messages[m.uuid] = m;
    const checked = new Set();
    let cycle = false;
    for (const message of list) {
      let parent = message?.uuid;
      const path = new Set();
      while (Object.hasOwn(messages, parent) && !checked.has(parent)) {
        if (path.has(parent)) { cycle = true; break; }
        path.add(parent);
        parent = messages[parent].parent_message_uuid;
      }
      for (const id of path) checked.add(id);
    }
    let coverage = "partial";
    const root = "00000000-0000-4000-8000-000000000000";
    if (!cycle && list.length === Object.keys(messages).length && list.every((m) => Array.isArray(m.content)) &&
      (value.kind !== "hub_transcript" || (value.historyWindow?.mode === "full" && list.every((m) => !m.parent_message_uuid || m.parent_message_uuid === root || Object.hasOwn(messages, m.parent_message_uuid))))) coverage = "branch";
    const last = list.at(-1);
    if (last?.sender === "assistant" && Array.isArray(last.content) && last.content.some((block) => block?.stopped === false)) coverage = "partial";
    const updateTime = typeof cache.conversationUpdatedAt === "number" ? cache.conversationUpdatedAt : Date.parse(value.updated_at);
    return { id, coverage, messages, updateTime: Number.isFinite(updateTime) ? updateTime : null, ...(typeof cache.fetchedAt === "number" ? { fetchedAt: cache.fetchedAt } : {}) };
  }

  const GEMINI_CONV_ID = /^c_[0-9a-f]{8,32}$/i;
  const GEMINI_RESP_ID = /^r_[0-9a-f]{8,32}$/i;

  function geminiSnapshot(value, expectedId, paginated = false) {
    if (!Array.isArray(value) || !Array.isArray(value[0]) || typeof expectedId !== "string" || !GEMINI_CONV_ID.test(expectedId)) return null;
    const turns = value[0];
    if (!turns.length) return null;
    const messages = Object.create(null);
    let maxTime = null;
    let incompleteDraft = false;
    for (const turn of turns) {
      if (!Array.isArray(turn) || !Array.isArray(turn[0])) return null;
      const [convId, respId] = turn[0];
      if (convId !== expectedId || typeof respId !== "string" || !GEMINI_RESP_ID.test(respId)) return null;
      const parent = Array.isArray(turn[1]) && typeof turn[1][1] === "string" && GEMINI_RESP_ID.test(turn[1][1]) ? turn[1][1] : null;
      const drafts = Array.isArray(turn[3]?.[0]) ? turn[3][0] : [];
      if (!drafts.length) incompleteDraft = true;
      const ts = Array.isArray(turn[4]) && Number.isFinite(turn[4][0])
        ? turn[4][0] * 1000 + Math.floor((Number.isFinite(turn[4][1]) ? turn[4][1] : 0) / 1e6)
        : null;
      if (ts !== null && (maxTime === null || ts > maxTime)) maxTime = ts;
      messages[respId] = { id: respId, parent, content: [turn[2] ?? null, turn[3] ?? null], timestamp: ts };
    }
    const checked = new Set();
    let cycle = false;
    for (const id of Object.keys(messages)) {
      let cur = id;
      const path = new Set();
      while (Object.hasOwn(messages, cur) && !checked.has(cur)) {
        if (path.has(cur)) { cycle = true; break; }
        path.add(cur);
        cur = messages[cur].parent;
      }
      for (const seenId of path) checked.add(seenId);
    }
    const nextCursor = typeof value[1] === "string" && value[1].length > 0 ? value[1] : null;
    const allParentsPresent = Object.values(messages).every((m) => !m.parent || Object.hasOwn(messages, m.parent));
    const hasRoot = Object.values(messages).some((m) => !m.parent);
    const coverage = !paginated && !nextCursor && !cycle && !incompleteDraft &&
      turns.length === Object.keys(messages).length && allParentsPresent && hasRoot
      ? "branch"
      : "partial";
    return { id: expectedId, coverage, messages, updateTime: maxTime };
  }

  const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const SAFE_ENTITY_ID = /^(?!(?:catalog|versions|observations|events|diagnostics)$)[A-Za-z0-9_-]{4,120}(?:~[A-Za-z0-9_-]{4,120})?$/;
  const cleanLine = (value, max = 160) => {
    if (typeof value !== "string") return null;
    const text = value.replace(/[\r\n\t]+/g, " ").trim();
    return text && text.length <= max ? text : null;
  };
  const cleanEmail = (value) => {
    const text = cleanLine(value, 160)?.toLowerCase() ?? null;
    return text && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? text : null;
  };
  const parseMs = (value) => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value > 1e12 ? value : value * 1000;
    if (typeof value === "string" && value) {
      if (/^\d{10,16}$/.test(value)) {
        const num = Number(value);
        return num > 1e12 ? num : num * 1000;
      }
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return null;
  };
  const maxTimestamp = (values, seconds = false) => {
    let best = null;
    for (const item of values) {
      const ms = parseMs(item);
      if (ms !== null && (best === null || ms > best)) best = ms;
    }
    return best === null ? null : seconds ? best / 1000 : best;
  };

  // Prefer human-recognizable email (plus non-personal workspace when present), falling back to stable IDs.
  function recognizableAccount(site, raw = {}, known = {}) {
    const email = cleanEmail(raw?.email) ?? cleanEmail(known?.email);
    const name = cleanLine(raw?.name, 120) ?? cleanLine(known?.name, 120);
    if (site === "gemini") {
      const gaiaId = [raw?.gaiaId, known?.gaiaId].find((v) => typeof v === "string" && /^\d{10,30}$/.test(v)) ?? null;
      const authUser = [raw?.authUser, known?.authUser].find((v) => typeof v === "string" && /^\d{1,2}$/.test(v)) ?? null;
      const workspaceName = cleanLine(raw?.workspaceName, 120) ?? cleanLine(known?.workspaceName, 120);
      const id = email ?? (gaiaId ? `gaia:${gaiaId}` : null) ?? (authUser !== null ? `u/${authUser}` : null);
      if (!id) return null;
      return {
        id,
        ...(email && { email }),
        ...(name && { name }),
        ...(gaiaId && { gaiaId }),
        ...(authUser !== null && { authUser }),
        ...(workspaceName && { workspaceName }),
      };
    }
    if (site === "claude") {
      const accountUuid = [raw?.accountUuid, known?.accountUuid].find((v) => typeof v === "string" && UUID_RE.test(v)) ?? null;
      const taggedId = [raw?.taggedId, known?.taggedId].find((v) => typeof v === "string" && /^user_[A-Za-z0-9]{8,64}$/.test(v)) ?? null;
      const organizationId = [raw?.organizationId, known?.organizationId].find((v) => typeof v === "string" && UUID_RE.test(v)) ?? null;
      const organizationName = cleanLine(raw?.organizationName, 120) ?? cleanLine(known?.organizationName, 120);
      const id = email ?? organizationName ?? accountUuid ?? taggedId;
      if (!id) return null;
      return {
        id,
        ...(email && { email }),
        ...(name && { name }),
        ...(accountUuid && { accountUuid }),
        ...(taggedId && { taggedId }),
        ...(organizationId && { organizationId }),
        ...(organizationName && { organizationName }),
      };
    }
    const username = cleanLine(raw?.username, 80) ?? cleanLine(known?.username, 80);
    const userId = [raw?.userId, known?.userId].find((v) => typeof v === "string" && /^user-[A-Za-z0-9_-]{6,64}$/.test(v)) ?? null;
    const workspaceId = [raw?.workspaceId, known?.workspaceId].find((v) => typeof v === "string" && UUID_RE.test(v)) ?? null;
    const structure = cleanLine(raw?.structure, 40) ?? cleanLine(known?.structure, 40);
    const workspaceName = cleanLine(raw?.workspaceName, 120) ?? cleanLine(known?.workspaceName, 120);
    const base = email ?? (username ? `@${username}` : null) ?? userId ?? workspaceId;
    const id = base && structure && structure !== "personal" && workspaceName
      ? `${base} (${workspaceName})`
      : base ?? workspaceName;
    if (!id) return null;
    return {
      id,
      ...(email && { email }),
      ...(username && { username }),
      ...(name && { name }),
      ...(userId && { userId }),
      ...(workspaceId && { workspaceId }),
      ...(structure && { structure }),
      ...(workspaceName && { workspaceName }),
    };
  }

  function dotsRoomInfo(value, roomUuid, existing = null) {
    const body = value?.room && typeof value.room === "object" ? value.room : value;
    const rawId = typeof body?.id === "string" ? body.id.replaceAll("-", "").toLowerCase() : "";
    if (!body || rawId !== roomUuid.replaceAll("-", "").toLowerCase()) return null;
    if (body.type && body.type !== "DM") return null;
    const rawMembers = Array.isArray(body.members) ? body.members : null;
    const memberIds = rawMembers
      ? rawMembers.map((m) => (typeof m === "string" ? m : m?.account_user_id)).filter((m) => typeof m === "string" && m)
      : existing?.members;
    const creator = typeof body.creator_account_user_id === "string" && body.creator_account_user_id
      ? body.creator_account_user_id
      : existing?.creator_account_user_id;
    if (!Array.isArray(memberIds) || memberIds.length !== 2 || memberIds[0] === memberIds[1] || !creator || !memberIds.includes(creator)) {
      return null;
    }
    const dotMember = rawMembers?.find((m) => typeof m === "object" && m && m.account_user_id && m.account_user_id !== creator);
    const assistant = cleanLine(body.assistant_name, 120);
    const memberName = cleanLine(dotMember?.name, 120);
    const aeonId = [body.aeon_id, dotMember?.aeon_id, existing?.aeon_id].find((v) => typeof v === "string" && SAFE_ENTITY_ID.test(v)) ?? null;
    const assistantName = memberName
      ?? (assistant && assistant !== "ChatGPT" ? assistant : null)
      ?? cleanLine(existing?.assistant_name, 120)
      ?? assistant
      ?? "";
    return {
      members: memberIds,
      creator_account_user_id: creator,
      assistant_name: assistantName,
      ...(aeonId && { aeon_id: aeonId }),
    };
  }

  function dotsMessageEntry(item, room) {
    const created = Date.parse(item?.created_at);
    if (!Number.isFinite(created) || typeof item?.id !== "string" || !item.id || !room?.members?.includes(item.account_user_id)) return null;
    const updated = Math.max(created, Date.parse(item.updated_at) || 0, Date.parse(item.deleted_at) || 0);
    if (item.deleted_at) return { id: item.id, created, updated, deleted: true, message: null };
    const rawAttachments = item.attachments ?? item.content?.attachments;
    const attachments = Array.isArray(rawAttachments) ? rawAttachments.map((a) => ({
      id: a?.id ?? a?.attachment_id, name: a?.name || a?.type || "File", mime_type: a?.mime_type,
    })) : [];
    const text = typeof item.text === "string" ? item.text : typeof item.content?.text === "string" ? item.content.text : null;
    const meta = {
      ...(attachments.length && { attachments }),
      ...(typeof item.reply_to?.message_id === "string" && { reply_to_id: item.reply_to.message_id }),
      ...(typeof item.message_metadata?.activity_topic_id === "string" && { activity_topic_id: item.message_metadata.activity_topic_id }),
      ...(item.is_task_update === true && { is_task_update: true }),
      ...(item.reactions && typeof item.reactions === "object" && Object.keys(item.reactions).length > 0 && { reactions: item.reactions }),
    };
    return {
      id: item.id,
      created,
      updated,
      deleted: false,
      message: {
        id: item.id,
        create_time: created / 1000,
        status: "finished_successfully",
        author: { role: item.account_user_id === room.creator_account_user_id ? "user" : "assistant" },
        content: { content_type: "text", parts: text !== null ? [text] : [] },
        ...(Object.keys(meta).length && { metadata: meta }),
      },
    };
  }

  function resolveDotsUrl(page, room, fallbackUrl) {
    if (typeof page === "string" && /^\/dots\/[A-Za-z0-9_~-]+/.test(page)) return `https://chatgpt.com${page}`;
    if (typeof room?.aeon_id === "string" && SAFE_ENTITY_ID.test(room.aeon_id)) return `https://chatgpt.com/dots/${room.aeon_id}`;
    if (typeof fallbackUrl === "string" && fallbackUrl.startsWith("https://chatgpt.com/dots")) return fallbackUrl;
    if (typeof page === "string" && page.startsWith("/dots")) return `https://chatgpt.com${page}`;
    return "https://chatgpt.com/dots";
  }

  function dotsSnapshot(value, room, id, page, accountId = null) {
    if (!room || !Array.isArray(value?.items) || ![value.prev_cursor, value.next_cursor].every((cursor) => cursor === null || typeof cursor === "string")) return null;
    const messages = [];
    let updateTime = 0;
    const ids = new Set();
    for (const rawItem of value.items) {
      const entry = dotsMessageEntry(rawItem, room);
      if (!entry || ids.has(entry.id)) return null;
      ids.add(entry.id);
      updateTime = Math.max(updateTime, entry.updated);
      if (!entry.deleted && entry.message) messages.push(entry.message);
    }
    if (!messages.length) return null;
    messages.sort((a, b) => a.create_time - b.create_time);
    return {
      conversation_id: id,
      title: room.assistant_name?.trim() ? `Dots — ${room.assistant_name.trim()}` : "Dots",
      dots_url: resolveDotsUrl(page, room, null),
      ...(room.aeon_id && { dot_id: room.aeon_id }),
      ...(accountId && { account_id: accountId }),
      update_time: updateTime / 1000,
      messages,
      current_node: messages.at(-1).id,
      page_info: {
        has_previous_page: value.prev_cursor !== null,
        has_next_page: value.next_cursor !== null,
        start_cursor: value.prev_cursor,
        end_cursor: value.next_cursor,
      },
    };
  }

  function applyDotsMessage(currentSnapshot, rawEvent, room, id, page, accountId = null) {
    const candidate = rawEvent?.payload?.message ?? rawEvent?.message ?? rawEvent;
    const entry = dotsMessageEntry(candidate, room);
    if (!entry) return null;
    const prior = Array.isArray(currentSnapshot?.messages) ? currentSnapshot.messages : [];
    const byId = new Map(prior.filter((m) => typeof m?.id === "string").map((m) => [m.id, m]));
    if (entry.deleted) byId.delete(entry.id);
    else if (entry.message) byId.set(entry.id, entry.message);
    const messages = [...byId.values()].sort((a, b) => a.create_time - b.create_time);
    if (!messages.length) return null;
    const completeBase = Boolean(currentSnapshot && currentSnapshot.page_info?.has_previous_page === false && currentSnapshot.page_info?.has_next_page === false);
    const updateSeconds = Math.max(Number(currentSnapshot?.update_time) || 0, entry.updated / 1000);
    return {
      conversation_id: id,
      title: room.assistant_name?.trim() ? `Dots — ${room.assistant_name.trim()}` : (currentSnapshot?.title || "Dots"),
      dots_url: resolveDotsUrl(page, room, currentSnapshot?.dots_url),
      ...((room.aeon_id || currentSnapshot?.dot_id) && { dot_id: room.aeon_id || currentSnapshot.dot_id }),
      ...((accountId || currentSnapshot?.account_id) && { account_id: accountId || currentSnapshot.account_id }),
      update_time: updateSeconds,
      messages,
      current_node: messages.at(-1).id,
      page_info: completeBase
        ? { has_previous_page: false, has_next_page: false, start_cursor: null, end_cursor: null }
        : {
            has_previous_page: currentSnapshot?.page_info?.has_previous_page ?? true,
            has_next_page: currentSnapshot?.page_info?.has_next_page ?? false,
            start_cursor: currentSnapshot?.page_info?.start_cursor ?? messages[0].id,
            end_cursor: currentSnapshot?.page_info?.end_cursor ?? null,
          },
    };
  }

  function applyDuetMessage(currentSnapshot, rawMessage, channelId) {
    if (!rawMessage || typeof rawMessage.id !== "string" || !/^cmsg_[A-Za-z0-9]{12,96}$/.test(rawMessage.id)) return null;
    if (rawMessage.channel_id && rawMessage.channel_id !== channelId) return null;
    if (parseMs(rawMessage.created_at) === null) return null;
    const prior = Array.isArray(currentSnapshot?.data) ? currentSnapshot.data : [];
    const byId = new Map(prior.filter((m) => typeof m?.id === "string").map((m) => [m.id, m]));
    byId.set(rawMessage.id, rawMessage);
    const data = [...byId.values()].sort((a, b) => (parseMs(b.created_at) || 0) - (parseMs(a.created_at) || 0));
    const completeBase = Boolean(currentSnapshot && !currentSnapshot.next_cursor && !currentSnapshot.has_more);
    return {
      ...(currentSnapshot && typeof currentSnapshot === "object" ? currentSnapshot : {}),
      channel_id: channelId,
      data,
      ...(completeBase ? { has_more: false, next_cursor: null } : { has_more: true }),
    };
  }

  function entitySnapshot(kind, value, expectedId, query = {}) {
    if (!value || typeof value !== "object" || typeof expectedId !== "string" || !SAFE_ENTITY_ID.test(expectedId)) return null;
    const messages = Object.create(null);
    const hasCursorQuery = Boolean(query?.cursor || query?.before || query?.after);

    if (kind === "dot-profile") {
      if (value.id !== expectedId) return null;
      messages[expectedId] = { content: value };
      return { id: expectedId, coverage: "branch", messages, updateTime: maxTimestamp([value.updated_at, value.last_check_in_at, value.created_at], true) };
    }
    if (kind === "dot-activity-header") {
      if (Array.isArray(value)) return null;
      messages[expectedId] = { content: value };
      return { id: expectedId, coverage: "branch", messages, updateTime: maxTimestamp([value.updated_at, value.last_activity_at], true) };
    }
    if (kind === "dot-threads") {
      if (!Array.isArray(value.items)) return null;
      const stamps = [];
      for (const item of value.items) {
        const key = item?.id ?? item?.thread_id;
        if (typeof key !== "string" || !key) return null;
        messages[key] = { content: item };
        stamps.push(item.updated_at, item.created_at);
      }
      const coverage = !value.cursor && !value.next_cursor && !hasCursorQuery ? "branch" : "partial";
      return { id: expectedId, coverage, messages, updateTime: maxTimestamp(stamps, true) };
    }
    if (kind === "dot-topic") {
      if (value.id !== expectedId) return null;
      const clean = { ...value };
      const summary = Boolean(clean._listSummary);
      delete clean._listSummary;
      messages[expectedId] = { content: clean };
      const coverage = summary || value.status === "in_progress" || value.is_shimmering === true ? "partial" : "branch";
      return { id: expectedId, coverage, messages, updateTime: maxTimestamp([value.last_activity_at, value.last_meaningful_update_time, value.updated_at, value.created_at], true) };
    }
    if (kind === "dot-topic-items") {
      const rows = value.data ?? value.items;
      if (!Array.isArray(rows)) return null;
      const stamps = [value.topic?.last_activity_at, value.topic?.updated_at, value.start?.created_at];
      for (const row of rows) {
        if (typeof row?.id !== "string" || !row.id) return null;
        messages[row.id] = { content: row };
        stamps.push(row.completed_at, row.updated_at, row.created_at);
      }
      const coverage = !value.next_cursor && !hasCursorQuery && value.topic?.status !== "in_progress" &&
        value.topic?.is_shimmering !== true && value.refreshFailed !== true ? "branch" : "partial";
      return { id: expectedId, coverage, messages, updateTime: maxTimestamp(stamps, true) };
    }
    if (kind === "dot-topic-messages") {
      const rows = value.items ?? value.data ?? value.messages;
      if (!Array.isArray(rows)) return null;
      const stamps = [];
      for (const row of rows) {
        if (typeof row?.id !== "string" || !row.id) return null;
        messages[row.id] = { content: row };
        stamps.push(row.at, row.updated_at, row.created_at);
      }
      const coverage = !value.before && !value.next_cursor && !value.prev_cursor && !hasCursorQuery ? "branch" : "partial";
      return { id: expectedId, coverage, messages, updateTime: maxTimestamp(stamps, true) };
    }
    if (kind === "dot-room-live") {
      if (typeof value.room_id !== "string") return null;
      messages[expectedId] = { content: value };
      const active = Array.isArray(value.threads) && value.threads.some((t) => t?.turn_status === "in_progress" || t?.is_active === true);
      const coverage = value.type === "calpico-room-live-error" || active ? "partial" : "branch";
      return { id: expectedId, coverage, messages, updateTime: typeof value.revision === "number" && Number.isFinite(value.revision) ? value.revision : null };
    }
    if (kind === "chatgpt-task") {
      const task = value.automation && typeof value.automation === "object" ? value.automation : value;
      if (task?.id !== expectedId) return null;
      messages[expectedId] = { content: task };
      const full = Object.hasOwn(task, "prompt") || Object.hasOwn(task, "schedule_components") || typeof task.schedule === "string";
      return { id: expectedId, coverage: full ? "branch" : "partial", messages, updateTime: maxTimestamp([task.updated_at, task.last_edited_at, task.last_run_time, value.as_of], true) };
    }
    if (kind === "duet-channel") {
      if (!Array.isArray(value.data)) return null;
      const stamps = [];
      let working = false;
      for (const row of value.data) {
        if (typeof row?.id !== "string" || !row.id) return null;
        messages[row.id] = { content: row.body, attachments: row.attachments, edited_at: row.edited_at, reply_count: row.reply_count };
        stamps.push(row.created_at, row.edited_at, row.last_reply_at);
        if (row.thread_any_session_working === true || row.thread_status === "working") working = true;
      }
      const coverage = !value.next_cursor && !value.has_more && query?.bound_only !== "true" && !hasCursorQuery && !working ? "branch" : "partial";
      return { id: expectedId, coverage, messages, updateTime: maxTimestamp(stamps, false) };
    }
    if (kind === "duet-channel-meta") {
      const summary = Boolean(value._listSummary);
      const rawCh = value.channel && typeof value.channel === "object" ? value.channel : value;
      if (typeof rawCh?.id !== "string" || `${rawCh.id}-meta` !== expectedId) return null;
      const ch = { ...rawCh };
      delete ch._listSummary;
      messages[expectedId] = { content: ch };
      return {
        id: expectedId,
        coverage: summary ? "partial" : "branch",
        messages,
        updateTime: maxTimestamp([ch.updated_at, ch.last_activity_at, ch.last_message_at, ch.read_state?.acked_at, ch.created_at], false),
      };
    }
    if (kind === "duet-channel-artifacts") {
      if (!Array.isArray(value.data)) return null;
      const stamps = [];
      for (const [idx, item] of value.data.entries()) {
        const key = item?.slug ?? item?.artifact_id ?? item?.url ?? String(idx);
        messages[key] = { content: item };
        stamps.push(item?.updated_at, item?.created_at);
      }
      return { id: expectedId, coverage: value.truncated || value.has_more ? "partial" : "branch", messages, updateTime: maxTimestamp(stamps, false) };
    }
    if (kind === "duet-thread") {
      if (!Array.isArray(value.data) || !value.data.length) return null;
      const stamps = [];
      let working = false;
      for (const row of value.data) {
        if (typeof row?.id !== "string" || !row.id) return null;
        messages[row.id] = { content: row.body, attachments: row.attachments, edited_at: row.edited_at };
        stamps.push(row.created_at, row.edited_at, row.last_reply_at);
        if (row.thread_any_session_working === true || row.thread_status === "working" ||
            (Array.isArray(row.bound_sessions) && row.bound_sessions.some((s) => s?.status === "running" || s?.working === true))) {
          working = true;
        }
      }
      const coverage = !value.next_cursor && !value.has_more && !hasCursorQuery && !working ? "branch" : "partial";
      return { id: expectedId, coverage, messages, updateTime: maxTimestamp(stamps, false) };
    }
    if (kind === "duet-task") {
      if (value.id !== expectedId) return null;
      messages[expectedId] = { content: value.data ?? value, card: value.card };
      const working = value.data?.threadState?.status === "working" || value.data?.stepsSaved === false;
      return { id: expectedId, coverage: working ? "partial" : "branch", messages, updateTime: maxTimestamp([value.updated_at, value.data?.updatedAt, value.data?.syncedAt, value.card?.worded_at, value.data?.createdAt], false) };
    }
    if (kind === "duet-tasks-board") {
      if (!Array.isArray(value.tasks)) return null;
      const stamps = [];
      let working = false;
      for (const task of value.tasks) {
        if (typeof task?.id !== "string" || !task.id) return null;
        messages[task.id] = { content: task.data ?? task, card: task.card };
        stamps.push(task.updated_at, task.data?.updatedAt, task.data?.createdAt);
        if (task.data?.threadState?.status === "working" || task.data?.stepsSaved === false) working = true;
      }
      const limit = Number(query?.limit);
      const limitHit = Number.isFinite(limit) && limit > 0 && value.tasks.length >= limit;
      const coverage = value.has_more || Number(value.decisions_held_back) > 0 || limitHit || working ? "partial" : "branch";
      return { id: expectedId, coverage, messages, updateTime: maxTimestamp(stamps, false) };
    }
    if (kind === "duet-session") {
      const clean = { ...value };
      const summary = Boolean(clean._listSummary);
      delete clean._listSummary;
      const shape = clean.response_shape && typeof clean.response_shape === "object" ? clean.response_shape : clean;
      if (!shape || typeof shape !== "object") return null;
      if (typeof shape.id === "string" && shape.id !== expectedId) return null;
      messages[expectedId] = { content: shape };
      const running = shape.status === "running" || shape.foreground_active === true || shape.working === true;
      return { id: expectedId, coverage: summary || running ? "partial" : "branch", messages, updateTime: maxTimestamp([shape.last_event_at, shape.updated_at, shape.external_metadata?.aibo_last_send_client?.at, shape.created_at], false) };
    }
    if (kind === "duet-session-events") {
      const rows = value.data ?? value.events;
      if (!Array.isArray(rows)) return null;
      const stamps = [];
      for (const [idx, row] of rows.entries()) {
        const key = row?.id ?? row?.uuid ?? String(idx);
        messages[key] = { content: row };
        stamps.push(row?.created_at, row?.timestamp, row?.at);
      }
      const coverage = !value.has_more && !value.next_cursor && !hasCursorQuery ? "branch" : "partial";
      return { id: expectedId, coverage, messages, updateTime: maxTimestamp(stamps, false) };
    }
    if (kind === "duet-trigger") {
      if (value.id !== expectedId) return null;
      messages[expectedId] = { content: value };
      const running = value.last_run?.status === "running" || value.last_run?.state === "running";
      return { id: expectedId, coverage: running ? "partial" : "branch", messages, updateTime: maxTimestamp([value.updated_at, value.last_run?.finished_at, value.last_run?.started_at, value.last_fired_at, value.created_at], false) };
    }
    if (kind === "duet-request-cards") {
      if (!Array.isArray(value.entries)) return null;
      for (const [idx, entry] of value.entries.entries()) {
        messages[entry?.id ?? String(idx)] = { content: entry };
      }
      return { id: expectedId, coverage: "partial", messages, updateTime: maxTimestamp([value.nothing_waits_as_of_ms, value.paused?.as_of_ms], false) };
    }
    return null;
  }

  function entityPromotion(previous, next) {
    if (!previous) return next.coverage === "partial" ? "promote-provisional" : "promote";
    if (next.coverage === "partial" && previous.coverage !== "partial") return "partial";
    if (next.startedAt <= previous.finishedAt) return "overlapping-or-delayed";
    if (next.updateTime !== null && previous.updateTime !== null && next.updateTime < previous.updateTime) return "older-server-time";
    if (Number.isFinite(previous.updateTime) && Number.isFinite(next.updateTime) && next.updateTime > previous.updateTime) {
      if (next.coverage !== "partial") return "promote";
      for (const id of Object.keys(previous.messages)) {
        if (!Object.hasOwn(next.messages, id)) return "missing-messages";
      }
      return "promote-provisional";
    }
    if (previous.coverage === "partial" && next.coverage !== "partial") {
      for (const id of Object.keys(previous.messages)) {
        if (!Object.hasOwn(next.messages, id)) return "missing-messages";
      }
      return "promote";
    }
    for (const [id, message] of Object.entries(previous.messages)) {
      if (!Object.hasOwn(next.messages, id)) return "missing-messages";
      if (chatgptJSON(message.content) !== chatgptJSON(next.messages[id].content)) return "changed-message-content";
    }
    return next.coverage === "partial" ? "promote-provisional" : "promote";
  }

  globalThis.AnandPaletteCore = {
    applyDotsMessage,
    applyDuetMessage,
    chatgptJSON,
    chatgptPromotion,
    chatgptSnapshot,
    claudeSnapshot,
    geminiSnapshot,
    dotsRoomInfo,
    dotsSnapshot,
    entityPromotion,
    entitySnapshot,
    recognizableAccount,
    bookmarkletCode,
    commandModeItems,
    findBookmarklets,
    githubTarget,
    aiChatTarget,
    migrateBookmarkletUsage,
    recentUsageCounts,
    parseCommandInput,
    parseQuery,
    rankItems,
    usageKey,
  };
})();
