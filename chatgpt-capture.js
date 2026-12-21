// @ts-check
// Packaged MAIN-world observer. It never initiates, retries, blocks or alters a request.
(() => {
  "use strict";
  const SITE = location.hostname === "chatgpt.com" ? "chatgpt"
    : location.hostname === "gemini.google.com" ? "gemini"
    : "claude";
  const KEY = SITE === "chatgpt" ? "__anandChatGPTCapture"
    : SITE === "gemini" ? "__anandGeminiCapture"
    : "__anandClaudeCapture";
  if (globalThis[KEY]) return;
  const CHANNEL = `anand-${SITE}-backup-v1`;
  const MAX_BYTES = 32 * 1024 * 1024;
  const MAX_SSE_BYTES = 1024 * 1024;
  const CHUNK = 128 * 1024;
  const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const GENERATION_PATH = /^\/backend-api\/(?:f\/)?conversation$/;
  const CHATGPT_ACCOUNT_PATH = /^\/backend-api\/(?:me|(?:wham\/)?profiles\/me|wham\/usage|(?:wham\/)?accounts\/check(?:\/v[0-9a-z-]+)?)$/i;
  const DOTS_ROOM_PATH = /^\/backend-api\/messaging\/rooms\/[0-9a-f]{32}(?:\/(messages|live|journal\/catch-up|activity\/topics(?:\/[A-Za-z0-9_~.-]{1,160})?\/messages))?$/i;
  const DOTS_DM_PATH = /^\/backend-api\/messaging\/dots\/[A-Za-z0-9_~.-]{1,160}\/dm$/i;
  const DOTS_TBO_PATH = /^\/backend-api\/tbo(?:\/(?:primary|by-thread\/[0-9a-f-]{36}|[A-Za-z0-9_~.-]{6,160}(?:\/(?:threads|root-thread|messaging-room|activity\/header|activity\/topics(?:\/[A-Za-z0-9_~.-]{1,160}(?:\/(?:items(?:\/[A-Za-z0-9_~.-]{1,160}\/set-status)?|feedback|set-status))?)?|automations(?:\/(?:set_status|remove|[A-Za-z0-9_-]{4,128}))?))?))?$/i;
  const AUTOMATIONS_PATH = /^\/backend-api\/automations(?:\/(?:query|save|set_status|remove|[A-Za-z0-9_-]{4,128}))?$/i;
  const CLAUDE_ACCOUNT_PATH = /^\/(?:edge-api\/bootstrap\/[0-9a-f-]{36}\/app_start|api\/bootstrap|api\/auth\/current_account)$/i;
  const CLAUDE_DUET_PATH = /^\/v1\/code\/(?:aibo\/(?:project|request-cards:list|channels\/chan_[A-Za-z0-9_-]{8,96}\/(?:tasks|new-project-card:answer))|channels(?:\/chan_[A-Za-z0-9_-]{8,96}(?:\/(?:timeline|artifacts|threads(?:\/cmsg_[A-Za-z0-9_-]{8,96})?|messages(?:\/stream|\/cmsg_[A-Za-z0-9_-]{8,96}(?:\/actions\/[A-Za-z0-9_-]{1,96}\/press)?)?))?)?|sessions(?::resolve|\/watch|\/(?:cse|session)_[A-Za-z0-9_-]{8,96}(?:\/events(?:\/stream)?)?)?|triggers(?:\/trig_[A-Za-z0-9_-]{8,96}(?:\/run)?)?)$/;
  const GEMINI_CONV_ID = /^c_[0-9a-f]{8,32}$/i;
  const GEMINI_BATCH_PATH = /^(?:\/u\/\d+)?\/_\/BardChatUi\/data\/batchexecute$/;
  const GEMINI_STREAM_PATH = /^(?:\/u\/\d+)?\/_\/BardChatUi\/data\/assistant\.lamda\.BardFrontendService\/StreamGenerate$/;
  const GEMINI_CAPTURE_RPCS = new Set(["MaZiqc", "hNvQHb", "o30O0e", "GzXR5e", "c8a17d", "aW0G9d", "Zy5M6c"]);
  const SECRET_KEY_RE = /^(?:magic_link(?:_url|_id|_token)?|invited_by(?:_account_user_id)?|resume_token|api_token(?:_hint)?|access_token|refresh_token|session_token|client_secret|authorization_connector_id|download_url|signed_url)$/i;
  const SECRET_JSON_HINT = /"(?:magic_link|invited_by|resume_token|api_token|access_token|refresh_token|session_token|client_secret|authorization_connector_id|download_url|signed_url)|X-Amz-Signature/i;
  const isUUID = (value) => typeof value === "string" && UUID.test(value);
  const cleanStr = (value, max = 120) => {
    if (typeof value !== "string") return null;
    const text = value.trim();
    return text && text.length <= max ? text : null;
  };
  const cleanEmail = (value) => {
    const text = cleanStr(value, 160)?.toLowerCase() ?? null;
    return text && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? text : null;
  };
  const original = globalThis.fetch;
  let enabled = true;
  let relayReady = false;
  const early = [];
  const readers = new Set();
  const restores = [];
  let organizationId = null;

  const accountState = SITE === "chatgpt"
    ? { email: null, name: null, username: null, userId: null, workspaceId: null }
    : SITE === "gemini"
      ? { email: null, name: null, gaiaId: null, authUser: null, workspaceName: null }
      : { email: null, name: null, accountUuid: null, taggedId: null, organizationId: null };
  const scopeMap = new Map();
  let lastEmittedAccount = "";

  const post = (record) => {
    try {
      if (!relayReady) {
        if (early.length >= 64) throw new Error("Backup relay did not start");
        early.push(record);
      } else window.postMessage({ channel: CHANNEL, record }, location.origin);
    } catch { console.warn(`Anand ${SITE} backup relay unavailable; reload this tab.`); }
  };
  const geminiAuthUser = (urlPath = "") =>
    urlPath.match(/^\/u\/(\d{1,2})\//)?.[1] ??
    location.pathname.match(/^\/u\/(\d{1,2})\//)?.[1] ??
    (typeof globalThis.WIZ_global_data?.eptZe === "string" ? globalThis.WIZ_global_data.eptZe.match(/^\/u\/(\d{1,2})\//)?.[1] : null) ??
    "0";
  const conversationId = () => {
    if (SITE === "gemini") {
      const hex = location.pathname.match(/^\/(?:u\/\d+\/)?app\/([0-9a-f]{8,32})(?:\/|$)/i)?.[1];
      return hex ? `c_${hex.toLowerCase()}` : null;
    }
    return location.pathname.match(SITE === "chatgpt" ? /\/c\/([0-9a-f-]{36})(?:\/|$)/i : /\/chat\/([0-9a-f-]{36})(?:\/|$)/i)?.[1] ?? null;
  };

  function headerValue(headers, target) {
    if (!headers) return null;
    const lower = target.toLowerCase();
    try {
      if (typeof headers.get === "function") return headers.get(target) ?? headers.get(lower);
      if (Array.isArray(headers)) {
        const pair = headers.find((item) => Array.isArray(item) && String(item[0]).toLowerCase() === lower);
        return pair ? String(pair[1]) : null;
      }
      if (typeof headers === "object") {
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === lower && typeof v === "string") return v;
        }
      }
    } catch { /* Ignore exotic header wrappers. */ }
    return null;
  }

  function cookieValue(name) {
    try {
      const raw = typeof document === "object" && typeof document?.cookie === "string" ? document.cookie : "";
      for (const part of raw.split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0 && part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
      }
    } catch { /* Cookies may be unavailable. */ }
    return null;
  }

  function absorbAccountData(data, urlPath = "") {
    if (!data || typeof data !== "object") return;
    if (SITE === "chatgpt") {
      const email = cleanEmail(data.email ?? data.user?.email);
      const name = cleanStr(data.name ?? data.display_name ?? data.user?.name);
      const username = cleanStr(data.username ?? data.user?.username, 80);
      const rawUser = data.user_id ?? data.userId ?? (typeof data.id === "string" && data.id.startsWith("user-") ? data.id : data.user?.id);
      if (email) accountState.email = email;
      if (name && !data.accounts) accountState.name = name;
      if (username) accountState.username = username;
      if (typeof rawUser === "string" && /^user-[A-Za-z0-9_-]{6,64}$/.test(rawUser)) accountState.userId = rawUser;
      const acctId = data.account_id ?? data.accountId ?? data.default_account_id ?? data.account?.id;
      if (isUUID(acctId) && !accountState.workspaceId) accountState.workspaceId = acctId;
      const registerWs = (ws) => {
        const id = ws?.account_id ?? ws?.id;
        if (!isUUID(id)) return;
        const prev = scopeMap.get(id) || {};
        const structure = cleanStr(ws.structure, 40) ?? prev.structure ?? null;
        const workspaceName = cleanStr(ws.name) ?? prev.workspaceName ?? null;
        scopeMap.set(id, { workspaceId: id, ...(structure && { structure }), ...(workspaceName && { workspaceName }) });
        if (typeof ws.account_user_id === "string") {
          const m = ws.account_user_id.match(/^(user-[A-Za-z0-9_-]{6,64})__([0-9a-f-]{36})$/i);
          if (m && !accountState.userId) accountState.userId = m[1];
        }
      };
      if (Array.isArray(data.accounts)) {
        for (const item of data.accounts) registerWs(item?.account ?? item);
      } else if (data.accounts && typeof data.accounts === "object") {
        for (const [key, item] of Object.entries(data.accounts)) {
          registerWs({ id: key, ...(item?.account && typeof item.account === "object" ? item.account : item) });
        }
      }
      if (data.account && typeof data.account === "object") registerWs(data.account);
      if (!accountState.workspaceId && Array.isArray(data.account_ordering) && isUUID(data.account_ordering[0])) {
        accountState.workspaceId = data.account_ordering[0];
      }
      return;
    }
    const urlOrg = urlPath.match(/^\/(?:api\/organizations|edge-api\/bootstrap)\/([0-9a-f-]{36})\//i)?.[1];
    if (isUUID(urlOrg)) {
      organizationId = urlOrg;
      accountState.organizationId ??= urlOrg;
    }
    const acct = data.account && typeof data.account === "object" ? data.account : data;
    const email = cleanEmail(acct.email_address ?? acct.email);
    const name = cleanStr(acct.full_name ?? acct.display_name ?? acct.name);
    const uuid = acct.uuid ?? data.account_uuid;
    const tagged = acct.tagged_id ?? data.tagged_id;
    if (email) accountState.email = email;
    if (name && (acct !== data || email || isUUID(uuid))) accountState.name = name;
    if (isUUID(uuid)) accountState.accountUuid = uuid;
    if (typeof tagged === "string" && /^user_[A-Za-z0-9]{8,64}$/.test(tagged)) accountState.taggedId = tagged;
    const registerOrg = (org) => {
      const id = org?.uuid ?? org?.id;
      if (!isUUID(id)) return;
      const prev = scopeMap.get(id) || {};
      const organizationName = cleanStr(org.name) ?? prev.organizationName ?? null;
      scopeMap.set(id, { organizationId: id, ...(organizationName && { organizationName }) });
      if (!accountState.organizationId) accountState.organizationId = id;
      if (!organizationId) organizationId = id;
    };
    if (data.organization && typeof data.organization === "object") registerOrg(data.organization);
    const memberships = acct.memberships ?? data.memberships ?? data.organizations;
    if (Array.isArray(memberships)) {
      for (const m of memberships) registerOrg(m?.organization ?? m);
    }
  }

  function parseGoogleBatchExecute(text) {
    const frames = [];
    const stripped = String(text || "").replace(/^\)\]\}'\r?\n/, "");
    for (const line of stripped.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || /^\d+$/.test(trimmed)) continue;
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch { continue; }
      if (!Array.isArray(parsed)) continue;
      for (const item of parsed) {
        if (Array.isArray(item) && item[0] === "wrb.fr") {
          frames.push({ rpcId: typeof item[1] === "string" ? item[1] : null, payloadStr: typeof item[2] === "string" ? item[2] : null });
        }
      }
    }
    return frames;
  }

  function parseGeminiBatchRequest(body) {
    if (typeof body !== "string" || !body) return [];
    try {
      const params = new URLSearchParams(body);
      const rawReq = params.get("f.req");
      if (!rawReq) return [];
      const outer = JSON.parse(rawReq);
      const list = Array.isArray(outer?.[0]) ? outer[0] : [];
      return list.flatMap((entry) => {
        if (!Array.isArray(entry) || typeof entry[0] !== "string") return [];
        let args = null;
        if (typeof entry[1] === "string") {
          try { args = JSON.parse(entry[1]); } catch { /* Ignore non-JSON RPC args. */ }
        }
        return [{ rpcId: entry[0], args }];
      });
    } catch { return []; }
  }

  function absorbGeminiProfile(payload) {
    if (!Array.isArray(payload)) return;
    const person = payload?.[0]?.[0]?.[2];
    if (!Array.isArray(person)) return;
    if (typeof person[0] === "string" && /^\d{10,30}$/.test(person[0])) accountState.gaiaId = person[0];
    const name = cleanStr(person[2]?.[0]?.[1]);
    if (name) accountState.name = name;
    const findEmail = (value, depth = 0) => {
      if (depth > 8 || value === null || value === undefined) return null;
      if (typeof value === "string") return cleanEmail(value);
      if (Array.isArray(value)) {
        for (const item of value) {
          const found = findEmail(item, depth + 1);
          if (found) return found;
        }
      }
      return null;
    };
    const email = findEmail(person);
    if (email) accountState.email = email;
  }

  function seedAccountState() {
    try {
      if (SITE === "gemini") {
        accountState.authUser = geminiAuthUser();
        const wiz = globalThis.WIZ_global_data;
        if (wiz && typeof wiz === "object") {
          const email = cleanEmail(wiz.oPEP7c);
          if (email) accountState.email = email;
          if (typeof wiz.S06Grb === "string" && /^\d{10,30}$/.test(wiz.S06Grb)) accountState.gaiaId = wiz.S06Grb;
        }
        if (typeof document === "object" && typeof document?.querySelector === "function") {
          const acctEl = document.querySelector('a[aria-label*="Google Account"], button[aria-label*="Google Account"]');
          const label = acctEl?.getAttribute?.("aria-label") || "";
          const emailMatch = label.match(/\(([^\s@()]+@[^\s@()]+\.[^\s@()]+)\)/);
          if (emailMatch) {
            const email = cleanEmail(emailMatch[1]);
            if (email) accountState.email ??= email;
          }
          const nameMatch = label.match(/Google Account:\s*([^\n(]+)/i);
          if (nameMatch) {
            const name = cleanStr(nameMatch[1]);
            if (name) accountState.name ??= name;
          }
        }
        return;
      }
      if (SITE === "chatgpt") {
        const loader = globalThis.__reactRouterContext?.state?.loaderData;
        if (loader && typeof loader === "object") {
          for (const entry of Object.values(loader)) {
            const session = entry?.clientBootstrap?.session ?? entry?.session;
            if (session) absorbAccountData(session);
          }
        }
        if (typeof localStorage === "object" && localStorage) {
          const rawSwitch = localStorage.getItem("oai/apps/accountSwitchSessions");
          if (rawSwitch) {
            const parsed = JSON.parse(rawSwitch);
            for (const item of Array.isArray(parsed) ? parsed : Object.values(parsed || {})) absorbAccountData(item);
          }
          for (let i = 0; i < Math.min(localStorage.length || 0, 200); i++) {
            const k = localStorage.key(i);
            const m = k?.match(/^cache\/(user-[A-Za-z0-9_-]{6,64})\/([0-9a-f-]{36})\//i);
            if (m) {
              accountState.userId ??= m[1];
              accountState.workspaceId ??= m[2];
            }
          }
        }
      } else {
        const preload = globalThis.__BOOTSTRAP_PRELOAD__?.parsedIn;
        if (preload) absorbAccountData(preload);
        const cookieOrg = cookieValue("lastActiveOrg");
        if (isUUID(cookieOrg)) {
          organizationId ??= cookieOrg;
          accountState.organizationId ??= cookieOrg;
        }
        if (typeof localStorage === "object" && localStorage) {
          const rawOrg = localStorage.getItem("ccd-sync-org")?.replace(/^"|"$/g, "");
          if (isUUID(rawOrg)) {
            organizationId ??= rawOrg;
            accountState.organizationId ??= rawOrg;
          }
          for (const key of ["rq-cache-confirmed-account-session", "kohlrabi-look-account"]) {
            const raw = localStorage.getItem(key);
            if (raw && raw.startsWith("{")) {
              try { absorbAccountData(JSON.parse(raw)); } catch { /* Ignore non-JSON cache values. */ }
            }
          }
        }
      }
    } catch { /* Storage or globals may be unavailable in sandboxed/test contexts. */ }
  }

  function snapshotAccountForRequest(input, init, urlPath = "") {
    if (SITE === "gemini") {
      if (!accountState.email || !accountState.gaiaId) seedAccountState();
      const authUser = geminiAuthUser(urlPath);
      accountState.authUser = authUser;
      const out = {
        ...(accountState.email && { email: accountState.email }),
        ...(accountState.name && { name: accountState.name }),
        ...(accountState.gaiaId && { gaiaId: accountState.gaiaId }),
        authUser,
        ...(accountState.workspaceName && { workspaceName: accountState.workspaceName }),
      };
      return out;
    }
    if (SITE === "chatgpt") {
      const headerWs = headerValue(init?.headers ?? (input instanceof Request ? input.headers : input?.headers), "chatgpt-account-id");
      const workspaceId = isUUID(headerWs) ? headerWs : accountState.workspaceId;
      if (isUUID(headerWs) && !accountState.workspaceId) accountState.workspaceId = headerWs;
      const ws = workspaceId ? scopeMap.get(workspaceId) : null;
      const out = {
        ...(accountState.email && { email: accountState.email }),
        ...(accountState.name && { name: accountState.name }),
        ...(accountState.username && { username: accountState.username }),
        ...(accountState.userId && { userId: accountState.userId }),
        ...(workspaceId && { workspaceId }),
        ...(ws?.structure && { structure: ws.structure }),
        ...(ws?.workspaceName && { workspaceName: ws.workspaceName }),
      };
      return Object.keys(out).length ? out : null;
    }
    const urlOrg = urlPath.match(/^\/(?:api\/organizations|edge-api\/bootstrap)\/([0-9a-f-]{36})\//i)?.[1];
    const cookieOrg = cookieValue("lastActiveOrg");
    const orgId = (isUUID(urlOrg) && urlOrg) || (isUUID(cookieOrg) && cookieOrg) || organizationId || accountState.organizationId;
    if (isUUID(orgId)) {
      organizationId = orgId;
      accountState.organizationId ??= orgId;
    }
    const org = orgId ? scopeMap.get(orgId) : null;
    const hasIdentity = Boolean(accountState.email || accountState.name || accountState.accountUuid || accountState.taggedId || org?.organizationName);
    if (!hasIdentity) return null;
    return {
      ...(accountState.email && { email: accountState.email }),
      ...(accountState.name && { name: accountState.name }),
      ...(accountState.accountUuid && { accountUuid: accountState.accountUuid }),
      ...(accountState.taggedId && { taggedId: accountState.taggedId }),
      ...(orgId && { organizationId: orgId }),
      ...(org?.organizationName && { organizationName: org.organizationName }),
    };
  }

  function buildAccountPayload() {
    const account = snapshotAccountForRequest(null, null);
    if (!account) return null;
    return { account, scopes: [...scopeMap.values()] };
  }

  function emitSynthetic(path, method, payload, extra = {}) {
    if (!enabled) return;
    const text = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > MAX_BYTES) return;
    const account = snapshotAccountForRequest(null, null, path);
    const orgId = SITE === "claude" ? (account?.organizationId ?? organizationId) : undefined;
    const emit = begin({
      path, method, ...(account && { account }), ...(SITE === "claude" ? { organizationId: orgId } : {}), ...extra,
    });
    emit({ kind: "headers", status: 200, contentType: "application/json" });
    for (let offset = 0; enabled && offset < text.length; offset += CHUNK) {
      emit({ kind: "chunk", text: text.slice(offset, offset + CHUNK) });
    }
    emit({ kind: "end", complete: true, bytesRead: bytes, finishedAt: Date.now() });
  }

  function readReactQueryAccount() {
    try {
      if (typeof document !== "object" || typeof document?.querySelector !== "function") return;
      const rootEl = document.querySelector("#root, #main, [data-reactroot], body > div");
      if (!rootEl) return;
      const fiberKey = Object.keys(rootEl).find((k) => k.startsWith("__reactContainer$") || k.startsWith("__reactFiber$"));
      if (!fiberKey) return;
      const queue = [rootEl[fiberKey]];
      const seen = new Set();
      let client = null;
      while (queue.length && seen.size < 250 && !client) {
        const node = queue.shift();
        if (!node || typeof node !== "object" || seen.has(node)) continue;
        seen.add(node);
        let state = node.memoizedState;
        for (let depth = 0; state && depth < 12; depth++, state = state.next) {
          const candidate = state.memoizedState?.client ?? state.memoizedState;
          if (typeof candidate?.getQueryCache === "function") { client = candidate; break; }
        }
        const ctx = node.dependencies?.firstContext?.memoizedValue;
        if (!client && typeof ctx?.getQueryCache === "function") client = ctx;
        if (node.child) queue.push(node.child);
        if (node.sibling) queue.push(node.sibling);
      }
      const queries = client?.getQueryCache?.()?.getAll?.();
      if (!Array.isArray(queries)) return;
      for (const q of queries) {
        const key0 = Array.isArray(q?.queryKey) ? q.queryKey[0] : q?.queryKey;
        const data = q?.state?.data;
        if (!data || typeof data !== "object") continue;
        if (SITE === "chatgpt" && (key0 === "chatgpt-current-user" || key0 === "accounts" || key0 === "vscode/account-info")) {
          absorbAccountData(data);
        } else if (SITE === "claude" && (key0 === "current_account" || key0 === "bootstrap")) {
          absorbAccountData(data);
        }
      }
    } catch { /* Fiber layout is optional best-effort enrichment. */ }
  }

  async function flushSeededAccount() {
    seedAccountState();
    if (!accountState.email) readReactQueryAccount();
    const payload = buildAccountPayload();
    if (!payload) return;
    const serialized = JSON.stringify(payload);
    if (serialized === lastEmittedAccount) return;
    for (let n = 0; enabled && !relayReady && n < 50; n++) await new Promise((resolve) => setTimeout(resolve, 20));
    if (!enabled || !relayReady) return;
    const latest = buildAccountPayload();
    if (!latest) return;
    const latestText = JSON.stringify(latest);
    if (latestText === lastEmittedAccount) return;
    lastEmittedAccount = latestText;
    emitSynthetic(`/local/${SITE}-account`, "ACCOUNT", latest);
  }

  function projectDotsRoom(body) {
    if (!body || typeof body !== "object") return body;
    const { id, type, aeon_id, creator_account_user_id, members, assistant_name } = body;
    return {
      id, type, ...(aeon_id && { aeon_id }), creator_account_user_id, assistant_name,
      members: Array.isArray(members) ? members.map((m) => typeof m === "string" ? m : ({
        account_user_id: m?.account_user_id,
        ...(m?.role && { role: m.role }),
        ...(m?.name && { name: m.name }),
        ...(m?.username && { username: m.username }),
        ...(m?.aeon_id && { aeon_id: m.aeon_id }),
      })) : members,
    };
  }

  function projectDotsMessage(m) {
    if (!m || typeof m !== "object") return m;
    const rawAttachments = m.content?.attachments ?? m.attachments;
    return {
      id: m.id, role: m.role, account_user_id: m.account_user_id,
      created_at: m.created_at, updated_at: m.updated_at, deleted_at: m.deleted_at ?? null,
      text: m.deleted_at ? null : (m.content?.text ?? m.text ?? null),
      attachments: m.deleted_at ? [] : Array.isArray(rawAttachments)
        ? rawAttachments.map(({ id, attachment_id, type, name, mime_type }) => ({
            ...(id && { id }), ...(attachment_id && { attachment_id }), type, name, mime_type,
          }))
        : [],
      ...(m.reply_to?.message_id && { reply_to: { message_id: m.reply_to.message_id } }),
      ...(m.is_task_update === true && { is_task_update: true }),
      ...(m.message_metadata?.activity_topic_id && { message_metadata: { activity_topic_id: m.message_metadata.activity_topic_id } }),
      ...(m.reactions && typeof m.reactions === "object" && Object.keys(m.reactions).length > 0 && { reactions: m.reactions }),
    };
  }

  function sanitizeJsonValue(value, depth = 0) {
    if (depth > 24 || value === null || typeof value !== "object") {
      if (typeof value === "string" && /^https?:\/\//i.test(value) && /(?:X-Amz-Signature|Signature=|sig=)/i.test(value)) {
        try { const u = new URL(value); u.search = ""; return u.toString(); } catch { return "[REDACTED_URL]"; }
      }
      return value;
    }
    if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) continue;
      out[k] = sanitizeJsonValue(v, depth + 1);
    }
    return out;
  }

  function describe(input, init) {
    if (location.pathname.startsWith("/share/") || new URLSearchParams(location.search).get("temporary-chat") === "true") return null;
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, location.href);
    if (url.origin !== location.origin) return null;
    const path = url.pathname;
    const method = String(init?.method ?? (input instanceof Request ? input.method : input?.method) ?? "GET").toUpperCase();
    if (!["GET", "POST", "PATCH", "DELETE", "PUT"].includes(method)) return null;

    if (SITE === "gemini") {
      if (method !== "POST") return null;
      const isBatch = GEMINI_BATCH_PATH.test(path);
      const isStream = GEMINI_STREAM_PATH.test(path);
      if (!isBatch && !isStream) return null;
      const account = snapshotAccountForRequest(input, init, path);
      const body = init?.body;
      if (isStream) {
        let request = null;
        let requestBodyUnavailable = false;
        if (typeof body === "string" && body.length <= CHUNK) {
          try {
            const params = new URLSearchParams(body);
            const rawReq = params.get("f.req");
            if (rawReq) {
              const outer = JSON.parse(rawReq);
              const inner = typeof outer?.[1] === "string" ? JSON.parse(outer[1]) : null;
              const prompt = Array.isArray(inner?.[0]) && typeof inner[0][0] === "string" ? inner[0][0] : null;
              const conv = Array.isArray(inner?.[2]) && typeof inner[2][0] === "string" && GEMINI_CONV_ID.test(inner[2][0]) ? inner[2][0] : null;
              request = { ...(prompt !== null && { prompt }), ...(conv && { conversationId: conv }) };
            }
          } catch { requestBodyUnavailable = true; }
        } else requestBodyUnavailable = body != null || input instanceof Request;
        return {
          path,
          query: {},
          queryKeys: [...url.searchParams.keys()].filter((k) => !/^(?:at|key|f\.sid|gsessionid|SID)$/i.test(k)),
          method,
          request,
          requestBodyUnavailable,
          pageConversationId: conversationId(),
          ...(account && { account }),
        };
      }
      const rpcids = (url.searchParams.get("rpcids") || "").split(",").map((s) => s.trim()).filter(Boolean);
      const matched = rpcids.filter((id) => GEMINI_CAPTURE_RPCS.has(id));
      if (!matched.length) return null;
      const parsedCalls = typeof body === "string" && body.length <= CHUNK ? parseGeminiBatchRequest(body) : [];
      const hnvCall = parsedCalls.find((c) => c.rpcId === "hNvQHb");
      const maziqcCall = parsedCalls.find((c) => c.rpcId === "MaZiqc");
      const mutCall = parsedCalls.find((c) => ["GzXR5e", "c8a17d", "aW0G9d", "Zy5M6c"].includes(c.rpcId));
      const isAccount = matched.length === 1 && matched[0] === "o30O0e";
      const isCatalog = matched.length === 1 && matched[0] === "MaZiqc";
      const isSnapshot = matched.includes("hNvQHb");
      let request = null;
      if (hnvCall && Array.isArray(hnvCall.args)) {
        const convId = typeof hnvCall.args[0] === "string" && GEMINI_CONV_ID.test(hnvCall.args[0]) ? hnvCall.args[0] : null;
        request = {
          rpcId: "hNvQHb",
          ...(convId && { conversationId: convId }),
          ...(typeof hnvCall.args[1] === "number" && { pageSize: hnvCall.args[1] }),
          hasCursor: Boolean(hnvCall.args[2]),
        };
      } else if (maziqcCall && Array.isArray(maziqcCall.args)) {
        request = {
          rpcId: "MaZiqc",
          ...(typeof maziqcCall.args[0] === "number" && { pageSize: maziqcCall.args[0] }),
          hasCursor: Boolean(maziqcCall.args[1]),
        };
      } else if (mutCall && Array.isArray(mutCall.args)) {
        const convId = mutCall.args.find((a) => typeof a === "string" && GEMINI_CONV_ID.test(a)) ?? null;
        const title = mutCall.args.find((a) => typeof a === "string" && a !== convId && a.length <= 200) ?? null;
        request = { rpcId: mutCall.rpcId, ...(convId && { conversationId: convId }), ...(title && { title }) };
      }
      const sourcePath = url.searchParams.get("source-path");
      return {
        path,
        ...(isAccount && { accountMeta: true }),
        ...(isCatalog && { catalog: true }),
        ...(isSnapshot && { geminiSnapshot: true }),
        query: {
          rpcids: matched.join(","),
          ...(sourcePath && sourcePath.length <= 160 ? { "source-path": sourcePath } : {}),
        },
        queryKeys: [...url.searchParams.keys()].filter((k) => !/^(?:at|key|f\.sid|gsessionid|SID)$/i.test(k)),
        method,
        request,
        requestBodyUnavailable: !parsedCalls.length && (body != null || input instanceof Request),
        pageConversationId: conversationId(),
        ...(account && { account }),
      };
    }

    const accountMeta = SITE === "chatgpt" ? CHATGPT_ACCOUNT_PATH.test(path) : CLAUDE_ACCOUNT_PATH.test(path);
    if (accountMeta && method !== "GET") return null;

    const dotsMatch = SITE === "chatgpt" ? DOTS_ROOM_PATH.exec(path) : null;
    if (dotsMatch) {
      const sub = dotsMatch[1] || "";
      if (!sub && method !== "GET") return null;
      if (sub === "messages" && !["GET", "POST"].includes(method)) return null;
      if ((sub === "live" || sub === "journal/catch-up") && method !== "POST") return null;
      if (sub.startsWith("activity/topics") && !["GET", "POST"].includes(method)) return null;
    }
    const dotsDm = SITE === "chatgpt" && DOTS_DM_PATH.test(path) && method === "POST";
    const dotsEntity = SITE === "chatgpt" && (DOTS_TBO_PATH.test(path) || AUTOMATIONS_PATH.test(path));
    const duet = SITE === "claude" && CLAUDE_DUET_PATH.test(path);
    const catalog = SITE === "chatgpt" ? path === "/backend-api/conversations" :
      /^\/api\/organizations\/[0-9a-f-]{36}\/chat_conversations_v2$/i.test(path);
    const rename = SITE === "chatgpt" && /^\/backend-api\/conversation\/id\/[0-9a-f-]{36}\/rename$/i.test(path);

    if ((catalog && method !== "GET") || (rename && method !== "POST")) return null;
    if (SITE === "chatgpt" && !accountMeta && !dotsMatch && !dotsDm && !dotsEntity && !catalog && !rename &&
      !GENERATION_PATH.test(path) && !/^\/backend-api\/conversations?\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\/[a-z_-]+)?$/i.test(path)) {
      return null;
    }
    if (SITE === "claude" && !accountMeta && !duet && !catalog &&
      !/^\/api\/organizations\/[0-9a-f-]{36}\/chat_conversations\/[0-9a-f-]{36}(?:\/[a-z_-]+)?$/i.test(path) &&
      !/^\/claudeai-rpc\/anthropic\.bard\.api\.v1alpha\.ConversationService\/(?:StreamTimeline|PerformAction)$/.test(path)) {
      return null;
    }

    let request = null;
    let requestBodyUnavailable = false;
    if (method !== "GET") {
      const body = init?.body;
      if (typeof body === "string" && body.length <= CHUNK) {
        try {
          const data = JSON.parse(body);
          if (data.history_and_training_disabled || data.is_temporary_chat || data.conversation_mode?.kind === "temporary") return null;
          // Retain native message content and mutation intent; never copy arbitrary auth fields.
          const fields = [
            "messages", "conversation_id", "parent_message_id", "action", "model", "title", "is_visible", "is_archived", "current_node",
            "content", "text", "reply_to", "topic_id", "item_id", "automation_id", "tbo_id", "status", "prompt", "schedule",
            "schedule_components", "is_enabled", "display_name", "emoji", "feedback",
            ...(SITE === "claude" ? [
              "parent_message_uuid", "attachments", "files", "files_v2", "sync_sources", "name",
              "body", "channel_id", "in_reply_to_message_id", "client_message_id", "task_id", "session_id", "trigger_id",
              "cron", "enabled", "description", "answer", "action_id",
            ] : []),
          ];
          request = sanitizeJsonValue(Object.fromEntries(fields.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]])));
        } catch { requestBodyUnavailable = true; }
      } else requestBodyUnavailable = body != null || input instanceof Request;
    }
    const allowedQueryKeys = [
      "cursor", "before", "after", "limit", "offset", "current_node", "message_id", "num_turns",
      "include_has_versions", "tree", "rendering_mode", "render_all_tools",
      "bound_only", "omit_timeline", "status", "topic_id", "thread_id", "exclude_tags", "events", "sign_in_requests", "direction",
      "include_room_messages", "include_external", "include_message_sources", "include_computer_use", "include_attachments", "filter",
    ];
    const query = Object.fromEntries([...url.searchParams].filter(([key]) => allowedQueryKeys.includes(key)));
    const account = snapshotAccountForRequest(input, init, path);
    const dotsRoomProjection = Boolean(dotsDm || (dotsMatch && (!dotsMatch[1] || dotsMatch[1] === "messages")));
    const sanitizeJson = Boolean(dotsEntity || duet || (dotsMatch && dotsMatch[1] && dotsMatch[1] !== "live"));
    return {
      path,
      ...(accountMeta && { accountMeta: true }),
      ...(catalog && { catalog: true }),
      ...((dotsMatch || dotsDm) && { dotsPage: location.pathname }),
      ...(dotsRoomProjection && { dotsRoomProjection: true }),
      ...(sanitizeJson && { sanitizeJson: true }),
      query,
      queryKeys: [...url.searchParams.keys()].filter((k) => !SECRET_KEY_RE.test(k)),
      method,
      request,
      requestBodyUnavailable,
      pageConversationId: conversationId(),
      ...(account && { account }),
      ...(SITE === "claude" ? { organizationId: account?.organizationId ?? organizationId } : {}),
    };
  }

  function begin(info) {
    let captureId = crypto.randomUUID();
    const startedAt = Date.now();
    let index = 0;
    const cleanInfo = { ...info };
    delete cleanInfo.accountMeta;
    delete cleanInfo.dotsRoomProjection;
    delete cleanInfo.sanitizeJson;
    delete cleanInfo.geminiSnapshot;
    const emit = (record) => {
      if (!enabled) return;
      if (index > 4000 && record.kind === "chunk") {
        const prevId = captureId;
        post({ captureId: prevId, index: index++, path: info.path, method: info.method, startedAt, kind: "end", complete: true, reason: "rotated", finishedAt: Date.now() });
        captureId = crypto.randomUUID();
        index = 0;
        post({ captureId, index: index++, startedAt, kind: "start", continuedFrom: prevId, ...cleanInfo });
      }
      post({
        captureId, index: index++, path: info.path, method: info.method, startedAt, pageConversationId: conversationId(),
        ...(SITE === "gemini" && info.query?.rpcids ? { query: { rpcids: info.query.rpcids } } : {}),
        ...(info.account && { account: info.account }),
        ...(SITE === "claude" ? { organizationId: info.organizationId ?? organizationId } : {}),
        ...record,
      });
    };
    emit({ kind: "start", ...cleanInfo });
    return emit;
  }

  function generationEvidence({ request }) {
    const parent = request?.parent_message_id;
    const requestParentId = parent === "client-created-root" || isUUID(parent) ? parent : null;
    const ids = new Set();
    const finalMarkers = new Set();
    const lastMarkers = new Set();
    let doneSeen = false;
    let messageStreamComplete = false;
    return {
      record(block) {
        if (!block.includes("[DONE]") && !block.includes('"conversation_id"')) return;
        const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
        if (data.trim() === "[DONE]") {
          doneSeen = true;
          return;
        }
        let value;
        try { value = JSON.parse(data); } catch { return; }
        const id = value?.conversation_id ?? value?.v?.conversation_id;
        if (!isUUID(id)) return;
        ids.add(id);
        if (value.type === "message_stream_complete") messageStreamComplete = true;
        if (value.type === "message_marker" && isUUID(value.message_id)) {
          if (value.marker === "final_channel_token") finalMarkers.add(value.message_id);
          if (value.marker === "last_token") lastMarkers.add(value.message_id);
        }
      },
      summary(readerEnd) {
        // Multiple answers can share a stream. Only attribute an unambiguous final marker.
        const finals = [...finalMarkers].filter((id) => lastMarkers.has(id));
        const serverConversationId = ids.size === 1 ? ids.values().next().value : null;
        const finalMessageId = serverConversationId && finals.length === 1 ? finals[0] : null;
        return { serverConversationId, requestParentId, finalMessageId, doneSeen, messageStreamComplete, readerEnd };
      },
    };
  }

  async function observe(response, { accountMeta, catalog, dotsRoomProjection, sanitizeJson, geminiSnapshot, path, method }, emit, generation) {
    let reader;
    let buffer = "";
    let timer;
    let bytes = 0;
    let eventBuffer = "";
    let jsonBody = "";
    let omittedTransportEvents = 0;
    // UTF-8 uses at most three bytes per UTF-16 code unit. Encode only near the limit.
    const oversizedEvent = (text) => text.length > MAX_SSE_BYTES ||
      (text.length > MAX_SSE_BYTES / 3 && new TextEncoder().encode(text).byteLength > MAX_SSE_BYTES);
    const transport = (text) => /"type"\s*:\s*"resume_conversation_token"|"(?:access_token|refresh_token|resume_token|api_token)"\s*:/.test(text);
    const filterIdleSse = (SITE === "claude" && path.startsWith("/v1/code/")) || (SITE === "chatgpt" && path.startsWith("/backend-api/messaging/"));
    const isIdleKeepalive = (block) => {
      if (!filterIdleSse) return false;
      const trimmed = block.trim();
      if (!trimmed || trimmed.split(/\r?\n/).every((line) => line.startsWith(":"))) return true;
      return path === "/v1/code/sessions/watch" && /^event:\s*sync\r?\ndata:\s*\{\}\s*$/.test(trimmed);
    };
    const omitted = () => emit({ kind: "diagnostic", omittedTransportEvents: ++omittedTransportEvents });
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (buffer && enabled) emit({ kind: "chunk", text: buffer });
      buffer = "";
    };
    const append = (text) => {
      buffer += text;
      if (buffer.length >= CHUNK) {
        clearTimeout(timer);
        timer = undefined;
        while (buffer.length >= CHUNK) {
          emit({ kind: "chunk", text: buffer.slice(0, CHUNK) });
          buffer = buffer.slice(CHUNK);
        }
      }
      if (buffer && !timer) timer = setTimeout(flush, 1000);
    };
    const end = (complete, reason = "", readerEnd = complete ? "eof" : "error") => emit({
      kind: "end", complete, reason, bytesRead: bytes, finishedAt: Date.now(),
      ...(generation && { stream: generation.summary(readerEnd) }),
    });
    try {
      if ((catalog || accountMeta) && !response.ok) return end(false, `HTTP ${response.status}`);
      if (!response.body) {
        emit({ kind: "headers", status: response.status, contentType: response.headers.get("content-type") || "" });
        end(false, `HTTP ${response.status} or empty body`, "no-body");
        return;
      }
      const clone = response.clone();
      reader = clone.body.getReader();
      readers.add(reader);
      const contentType = response.headers.get("content-type") || "";
      const binary = SITE === "claude" && !catalog && !accountMeta && /(?:connect\+proto|application\/proto|octet-stream)/i.test(contentType);
      emit({ kind: "headers", status: response.status, contentType, ...(binary ? { encoding: "base64" } : {}) });
      const decoder = new TextDecoder();
      const sse = contentType.includes("text/event-stream");
      const consume = (text, final = false) => {
        if (accountMeta) {
          jsonBody += text;
          if (final) {
            if (SITE === "gemini") {
              for (const frame of parseGoogleBatchExecute(jsonBody)) {
                if (frame.rpcId === "o30O0e" && frame.payloadStr) {
                  try { absorbGeminiProfile(JSON.parse(frame.payloadStr)); } catch { /* Ignore malformed profile frame. */ }
                }
              }
            } else {
              const body = JSON.parse(jsonBody);
              absorbAccountData(body, path);
            }
            const payload = buildAccountPayload() || { account: null, scopes: [] };
            lastEmittedAccount = JSON.stringify(payload);
            append(lastEmittedAccount);
          }
          return;
        }
        if (dotsRoomProjection) {
          jsonBody += text;
          if (final) {
            if (!response.ok) {
              if (!SECRET_JSON_HINT.test(jsonBody)) append(jsonBody);
              return;
            }
            const body = JSON.parse(jsonBody);
            // Room responses also carry profile details, instructions and invite links.
            if (!path.endsWith("/messages")) {
              append(JSON.stringify(projectDotsRoom(body?.room ?? body)));
            } else if (method === "GET") {
              const { items, prev_cursor, next_cursor } = body;
              append(JSON.stringify({
                prev_cursor: prev_cursor ?? null,
                next_cursor: next_cursor ?? null,
                items: Array.isArray(items) ? items.map(projectDotsMessage) : items,
              }));
            } else {
              append(JSON.stringify(projectDotsMessage(body?.message ?? body)));
            }
          }
          return;
        }
        if (catalog) {
          jsonBody += text;
          if (final) {
            if (SITE === "gemini") {
              const authUser = geminiAuthUser(path);
              const out = [];
              for (const frame of parseGoogleBatchExecute(jsonBody)) {
                if (frame.rpcId !== "MaZiqc" || !frame.payloadStr) continue;
                const payload = JSON.parse(frame.payloadStr);
                const lists = [payload?.[2], payload?.[3]].filter(Array.isArray);
                for (const list of lists) {
                  for (const item of list) {
                    if (!Array.isArray(item)) continue;
                    const id = typeof item[0] === "string" && GEMINI_CONV_ID.test(item[0]) ? item[0] : null;
                    const title = typeof item[1] === "string" ? item[1] : null;
                    const ts = Array.isArray(item[5]) && Number.isFinite(item[5][0])
                      ? item[5][0] * 1000 + Math.floor((Number.isFinite(item[5][1]) ? item[5][1] : 0) / 1e6)
                      : null;
                    const lastResponseId = typeof item[21] === "string" && /^rc_[0-9a-f]{8,32}$/i.test(item[21]) ? item[21] : null;
                    if (id && ts !== null) {
                      out.push({ id, updateTime: ts, title, authUser, ...(lastResponseId ? { lastResponseId } : {}) });
                    }
                  }
                }
              }
              append(JSON.stringify(out));
              return;
            }
            const body = JSON.parse(jsonBody);
            const items = SITE === "claude" ? body.data : body.items;
            if (!Array.isArray(items)) throw new Error("Invalid conversation list");
            append(JSON.stringify(items.flatMap((item) => {
              const { uuid, name, updated_at, is_temporary } = item || {};
              const id = SITE === "claude" ? uuid : item?.id;
              const updateTime = SITE === "claude" ? Date.parse(updated_at) : Date.parse(item?.update_time) / 1000;
              const title = SITE === "claude" ? name : item?.title;
              return isUUID(id) && Number.isFinite(updateTime) && !(SITE === "claude" ? is_temporary : item.is_temporary_chat) &&
                (SITE !== "claude" || (typeof title === "string" && title.trim()))
                ? [{ id, updateTime, title: typeof title === "string" ? title : null }] : [];
            })));
          }
          return;
        }
        if (geminiSnapshot) {
          jsonBody += text;
          if (final) {
            if (!response.ok) {
              if (!SECRET_JSON_HINT.test(jsonBody)) append(jsonBody);
              return;
            }
            const frame = parseGoogleBatchExecute(jsonBody).find((f) => f.rpcId === "hNvQHb" && typeof f.payloadStr === "string");
            if (!frame) throw new Error("Missing Gemini hNvQHb snapshot frame");
            append(frame.payloadStr);
          }
          return;
        }
        if (sanitizeJson && !sse) {
          jsonBody += text;
          if (final) {
            if (!SECRET_JSON_HINT.test(jsonBody)) append(jsonBody);
            else {
              try { append(JSON.stringify(sanitizeJsonValue(JSON.parse(jsonBody)))); }
              catch { /* Omit unparseable JSON that matched a secret token hint. */ }
            }
          }
          return;
        }
        if (!sse) return append(text);
        eventBuffer += text;
        // Buffer whole SSE records so credentials split across network chunks never escape.
        let match;
        while ((match = /\r?\n\r?\n/.exec(eventBuffer))) {
          const block = eventBuffer.slice(0, match.index);
          if (oversizedEvent(block)) throw new Error("SSE record exceeded 1 MiB safety limit");
          const separator = match[0];
          eventBuffer = eventBuffer.slice(match.index + separator.length);
          if (transport(block)) omitted();
          else if (!isIdleKeepalive(block)) {
            generation?.record(block);
            append(block + separator);
          }
        }
        if (eventBuffer.length > MAX_SSE_BYTES || (final && oversizedEvent(eventBuffer))) {
          throw new Error("SSE record exceeded 1 MiB safety limit");
        }
        if (final && eventBuffer) {
          // An incomplete SSE record may contain a credential; retain only when identifiable.
          if (transport(eventBuffer) || /"token"\s*:/.test(eventBuffer)) omitted();
          else if (!isIdleKeepalive(eventBuffer)) {
            if (/^data: ?\[DONE\](?:\r?\n)?$/.test(eventBuffer)) generation?.record(eventBuffer);
            append(eventBuffer);
          }
          eventBuffer = "";
        }
      };
      const limit = catalog || accountMeta ? 1024 * 1024 : MAX_BYTES;
      while (enabled) {
        const { value, done } = await reader.read();
        if (!enabled) return;
        if (done) {
          consume(decoder.decode(), true);
          flush();
          end(true);
          return;
        }
        bytes += value.byteLength;
        if (bytes > limit) {
          flush();
          end(false, catalog ? "Conversation list exceeded 1 MiB capture limit" : "Response exceeded 32 MiB capture limit", "limit");
          void reader.cancel().catch(() => {});
          return;
        }
        if (binary) {
          // Connect/Protobuf is binary (often gzip-compressed), not UTF-8 text. Preserve
          // exact bytes; a later decoder can recover fields unknown to this extension.
          for (let offset = 0; offset < value.length; offset += 64 * 1024) {
            const part = value.subarray(offset, offset + 64 * 1024);
            let text = "";
            for (const byte of part) text += String.fromCharCode(byte);
            emit({ kind: "chunk", text: btoa(text), encoding: "base64" });
          }
        } else consume(decoder.decode(value, { stream: true }));
      }
    } catch (error) {
      if (eventBuffer) {
        if (transport(eventBuffer) || /"token"\s*:/.test(eventBuffer)) omitted();
        else if (!oversizedEvent(eventBuffer) && !isIdleKeepalive(eventBuffer)) {
          if (/^data: ?\[DONE\](?:\r?\n)?$/.test(eventBuffer)) generation?.record(eventBuffer);
          append(eventBuffer);
        }
        emit({ kind: "diagnostic", incompleteSseCharacters: eventBuffer.length });
      }
      flush();
      if (enabled) end(false, error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : "Response interrupted or unreadable",
        error?.name === "AbortError" ? "aborted" : "error");
    } finally {
      clearTimeout(timer);
      if (reader) {
        readers.delete(reader);
        void reader.cancel().catch(() => {});
      }
    }
  }

  function wrapped(...args) {
    let info;
    try { if (enabled) info = describe(...args); } catch { /* Never reject a page request. */ }
    // Return the original promise. Capture is a detached side effect, never awaited by ChatGPT.
    const result = Reflect.apply(original, this, args);
    if (info) {
      try {
        const emit = begin(info);
        const generation = SITE === "chatgpt" && info.method === "POST" && GENERATION_PATH.test(info.path) ? generationEvidence(info) : null;
        void result.then(
          (response) => { if (enabled) void observe(response, info, emit, generation); },
          () => emit({ kind: "end", complete: false, reason: "Request rejected", finishedAt: Date.now(),
            ...(generation && { stream: generation.summary("request-rejected") }),
          }),
        ).catch(() => {});
      } catch { /* Capture failures never escape into the page. */ }
    }
    return result;
  }

  // Passively observe incoming ChatGPT user WebSocket events for live Dot messages, rooms, and automations.
  if (SITE === "chatgpt" && typeof globalThis.WebSocket === "function") {
    const OriginalWebSocket = globalThis.WebSocket;
    const observeWebSocket = (ws) => {
      const lastLiveByRoom = new Map();
      const onMessage = (event) => {
        if (!enabled || location.pathname.startsWith("/share/") || typeof event?.data !== "string" || event.data.length > MAX_SSE_BYTES) return;
        if (!event.data.includes("calpico-") && !event.data.includes("automation_id")) return;
        let parsed;
        try { parsed = JSON.parse(event.data); } catch { return; }
        const items = [];
        for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
          if (!entry || typeof entry !== "object") continue;
          if (Array.isArray(entry.reply?.catchups)) {
            for (const c of entry.reply.catchups) {
              if (c?.payload) items.push({ topic_id: entry.reply.topic_id, offset: c.offset, catchup: true, payload: c.payload });
            }
          } else if (entry.payload && typeof entry.payload === "object") {
            items.push({ topic_id: entry.topic_id, offset: entry.offset, payload: entry.payload });
          } else if (typeof entry.type === "string" || typeof entry.automation_id === "string") {
            items.push({ payload: entry });
          }
        }
        for (const { topic_id, offset, catchup, payload } of items) {
          if (typeof payload?.type === "string" && payload.type.startsWith("calpico-")) {
            const rawRoom = payload.room_id ?? payload.payload?.room_id ?? payload.payload?.room?.id ??
              topic_id?.match(/^calpico:room:([0-9a-f-]{32,36})$/i)?.[1];
            const roomHex = typeof rawRoom === "string" ? rawRoom.replaceAll("-", "").toLowerCase() : "";
            if (!/^[0-9a-f]{32}$/.test(roomHex)) continue;
            if (payload.type === "calpico-room-live") {
              const live = sanitizeJsonValue(payload.payload && typeof payload.payload === "object" ? payload.payload : payload);
              const sig = JSON.stringify(live);
              if (lastLiveByRoom.get(roomHex) === sig) continue;
              lastLiveByRoom.set(roomHex, sig);
              emitSynthetic(`/backend-api/messaging/rooms/${roomHex}/live/ws`, "WS", live, { dotsPage: location.pathname });
            } else if ([
              "calpico-message-add", "calpico-message-update", "calpico-message-activity-topics-updated",
              "calpico-room-update", "calpico-room-metadata-update",
            ].includes(payload.type)) {
              const inner = payload.payload && typeof payload.payload === "object" ? { ...payload.payload } : {};
              if (inner.room) inner.room = projectDotsRoom(inner.room);
              if (inner.message) inner.message = projectDotsMessage(inner.message);
              emitSynthetic(`/backend-api/messaging/rooms/${roomHex}/ws`, "WS", sanitizeJsonValue({
                type: payload.type,
                ...(topic_id && { topic_id }),
                ...(offset !== undefined && { offset }),
                ...(catchup && { catchup: true }),
                payload: inner,
              }), { dotsPage: location.pathname });
            }
          } else if (typeof payload?.automation_id === "string" && /^[A-Za-z0-9_-]{4,128}$/.test(payload.automation_id)) {
            emitSynthetic(`/backend-api/automations/${payload.automation_id}/ws`, "WS", sanitizeJsonValue(payload));
          }
        }
      };
      ws.addEventListener("message", onMessage);
      restores.push(() => ws.removeEventListener("message", onMessage));
    };
    const WrappedWebSocket = new Proxy(OriginalWebSocket, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        try {
          const wsUrl = new URL(String(args[0] ?? ""), location.href);
          if (enabled && (wsUrl.protocol === "wss:" || wsUrl.protocol === "ws:") && /(?:^|\.)chatgpt\.com$/i.test(wsUrl.hostname)) {
            observeWebSocket(ws);
          }
        } catch { /* Never block or alter WebSocket creation. */ }
        return ws;
      },
    });
    globalThis.WebSocket = WrappedWebSocket;
    restores.push(() => { if (globalThis.WebSocket === WrappedWebSocket) globalThis.WebSocket = OriginalWebSocket; });
  }

  // Passively observe Gemini WebChannel XHR streams (geminiweb-pa.clients6.google.com/v1/processSession).
  // Never alter, delay, or persist query credentials (gsessionid, SID, key, $httpHeaders) or WAA attestation (ofs=0).
  if (SITE === "gemini" && typeof globalThis.XMLHttpRequest === "function") {
    const proto = globalThis.XMLHttpRequest.prototype;
    const origOpen = proto.open;
    const origSend = proto.send;
    const metaMap = new WeakMap();
    const isKeepaliveChunk = (chunk) => {
      const stripped = chunk.replace(/\b\d+\r?\n/g, "").trim();
      if (!stripped) return true;
      return /^(?:\[\[\d+,\["(?:noop|CgA=)"\]\]\])+$/i.test(stripped);
    };
    const extractConvFromChunk = (chunk) => {
      for (const m of chunk.matchAll(/\["([A-Za-z0-9+/=]{16,})"\]/g)) {
        try {
          const decoded = atob(m[1]);
          const cid = decoded.match(/c_[0-9a-f]{8,32}/i)?.[0];
          if (cid) return cid.toLowerCase();
        } catch { /* Ignore non-base64 frames. */ }
      }
      return null;
    };
    const observedOpen = function (method, url, ...rest) {
      try {
        if (enabled && !location.pathname.startsWith("/share/")) {
          const parsed = new URL(String(url ?? ""), location.href);
          const m = String(method ?? "GET").toUpperCase();
          if (parsed.origin === "https://geminiweb-pa.clients6.google.com" && parsed.pathname === "/v1/processSession" && (m === "GET" || m === "POST")) {
            metaMap.set(this, { method: m, path: "/v1/processSession" });
          } else if (parsed.origin === location.origin && GEMINI_STREAM_PATH.test(parsed.pathname) && m === "POST") {
            metaMap.set(this, { method: m, path: parsed.pathname });
          }
        }
      } catch { /* Never alter XHR.open. */ }
      return Reflect.apply(origOpen, this, [method, url, ...rest]);
    };
    const observedSend = function (body) {
      try {
        const meta = enabled ? metaMap.get(this) : null;
        if (meta) {
          if (meta.path === "/v1/processSession" && meta.method === "POST") {
            if (typeof body === "string" && body.length <= CHUNK) {
              const params = new URLSearchParams(body);
              const ofs = Number(params.get("ofs"));
              const data = params.get("req0___data__");
              // Skip count=0 handshake and ofs=0 attestation payload; capture prompt frames (ofs >= 1).
              if (Number.isInteger(ofs) && ofs >= 1 && data && data.length <= CHUNK) {
                const account = snapshotAccountForRequest(null, null);
                const emit = begin({
                  path: meta.path, method: "POST", query: {}, queryKeys: [],
                  request: { ofs, data },
                  pageConversationId: conversationId(),
                  ...(account && { account }),
                });
                let done = false;
                const finish = (complete, reason = "") => {
                  if (done || !enabled) return;
                  done = true;
                  emit({ kind: "headers", status: this.status || 0, contentType: this.getResponseHeader("content-type") || "" });
                  emit({ kind: "end", complete, reason, bytesRead: 0, finishedAt: Date.now() });
                };
                this.addEventListener("load", () => finish(this.status >= 200 && this.status < 300, this.status >= 200 && this.status < 300 ? "" : `HTTP ${this.status}`), { once: true });
                this.addEventListener("error", () => finish(false, "XHR error"), { once: true });
                this.addEventListener("abort", () => finish(false, "XHR aborted"), { once: true });
                this.addEventListener("timeout", () => finish(false, "XHR timeout"), { once: true });
                this.addEventListener("loadend", () => finish(this.status >= 200 && this.status < 300, this.status >= 200 && this.status < 300 ? "" : `HTTP ${this.status || 0}`), { once: true });
                this.addEventListener("readystatechange", () => {
                  if (this.readyState === 4) finish(this.status >= 200 && this.status < 300, this.status >= 200 && this.status < 300 ? "" : `HTTP ${this.status || 0}`);
                });
              }
            }
          } else {
            let offset = 0;
            let bytes = 0;
            let emit = null;
            let headersSent = false;
            let detectedConvId = conversationId();
            let capped = false;
            const ensureEmit = () => {
              if (emit) return emit;
              const account = snapshotAccountForRequest(null, null);
              emit = begin({
                path: meta.path, method: meta.method, query: {}, queryKeys: [],
                pageConversationId: detectedConvId || conversationId(),
                ...(account && { account }),
              });
              return emit;
            };
            const sendHeaders = () => {
              if (headersSent || !emit) return;
              headersSent = true;
              emit({ kind: "headers", status: this.status || 200, contentType: this.getResponseHeader("content-type") || "text/plain" });
            };
            const drain = () => {
              if (!enabled || capped) return;
              let text = "";
              try { text = typeof this.responseText === "string" ? this.responseText : ""; } catch { return; }
              if (text.length <= offset) return;
              const delta = text.slice(offset);
              offset = text.length;
              if (meta.path === "/v1/processSession" && isKeepaliveChunk(delta)) return;
              if (!detectedConvId) detectedConvId = extractConvFromChunk(delta) || conversationId();
              const e = ensureEmit();
              sendHeaders();
              const deltaBytes = new TextEncoder().encode(delta).byteLength;
              if (bytes + deltaBytes > MAX_BYTES) {
                capped = true;
                e({ kind: "end", complete: false, reason: "Response exceeded 32 MiB capture limit", bytesRead: bytes, finishedAt: Date.now(), ...(detectedConvId && { streamConversationId: detectedConvId }) });
                return;
              }
              bytes += deltaBytes;
              for (let i = 0; enabled && i < delta.length; i += CHUNK) {
                e({ kind: "chunk", text: delta.slice(i, i + CHUNK) });
              }
            };
            let done = false;
            const finish = (complete, reason = "") => {
              if (done || !enabled || capped) return;
              done = true;
              drain();
              if (!emit) {
                if (complete && this.status >= 200 && this.status < 300) return; // Idle WebChannel poll with no data.
                ensureEmit();
              }
              sendHeaders();
              emit({ kind: "end", complete, reason, bytesRead: bytes, finishedAt: Date.now(), ...(detectedConvId && { streamConversationId: detectedConvId }) });
            };
            this.addEventListener("progress", drain);
            this.addEventListener("readystatechange", () => { if (this.readyState >= 3) drain(); });
            this.addEventListener("load", () => finish(this.status >= 200 && this.status < 300, this.status >= 200 && this.status < 300 ? "" : `HTTP ${this.status}`), { once: true });
            this.addEventListener("error", () => finish(false, "XHR error"), { once: true });
            this.addEventListener("abort", () => finish(false, "XHR aborted"), { once: true });
            this.addEventListener("timeout", () => finish(false, "XHR timeout"), { once: true });
            this.addEventListener("loadend", () => finish(this.status >= 200 && this.status < 300, this.status >= 200 && this.status < 300 ? "" : `HTTP ${this.status || 0}`), { once: true });
          }
        }
      } catch { /* Capture failures never escape into the page. */ }
      return Reflect.apply(origSend, this, [body]);
    };
    proto.open = observedOpen;
    proto.send = observedSend;
    restores.push(() => {
      if (proto.open === observedOpen) proto.open = origOpen;
      if (proto.send === observedSend) proto.send = origSend;
    });
  }

  const stop = (event) => {
    if (event.source !== window || event.origin !== location.origin || event.data?.channel !== CHANNEL) return;
    if (event.data?.control === "ready") {
      relayReady = true;
      for (const record of early.splice(0)) post(record);
      return;
    }
    if (event.data?.control !== "stop") return;
    enabled = false;
    if (globalThis.fetch === wrapped) globalThis.fetch = original;
    for (const reader of readers) void reader.cancel().catch(() => {});
    for (const restore of restores) restore();
    window.removeEventListener("message", stop);
    delete globalThis[KEY];
  };
  seedAccountState();
  globalThis[KEY] = true;
  window.addEventListener("message", stop);
  globalThis.fetch = wrapped;
  window.postMessage({ channel: CHANNEL, control: "hello" }, location.origin);
  if (typeof document === "object" && document) {
    const onReady = () => { void flushSeededAccount(); };
    if (document.readyState === "loading" && typeof document.addEventListener === "function") {
      document.addEventListener("DOMContentLoaded", onReady, { once: true });
      restores.push(() => document.removeEventListener("DOMContentLoaded", onReady));
    } else void flushSeededAccount();
  } else if (buildAccountPayload()) {
    void flushSeededAccount();
  }

  // Claude now streams binary RPC and persists its own JSON transcript. Observe only
  // the conversation trees store, never device-binding/auth databases or DOM messages.
  if (SITE === "claude" && typeof IDBObjectStore === "function") {
    const prototype = IDBObjectStore.prototype;
    const originalGet = prototype.get;
    async function captureCache(record) {
      if (!enabled || !record?.tree || !/^[0-9a-f-]{36}$/i.test(record.orgUuid || "") || record.tree.conversationUuid !== record.conversationUuid) return;
      try {
        organizationId = record.orgUuid;
        accountState.organizationId ??= record.orgUuid;
        const cache = Object.fromEntries(["fetchedAt", "conversationUpdatedAt", "messageCount", "writtenAt", "v"].filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]));
        const text = JSON.stringify(record.tree);
        const bytes = new TextEncoder().encode(text).length;
        for (let n = 0; enabled && !relayReady && n < 50; n++) await new Promise((resolve) => setTimeout(resolve, 20));
        if (!enabled || !relayReady) return;
        const account = snapshotAccountForRequest(null, null);
        const emit = begin({
          path: `/local/claude-conversation-store/trees/${record.orgUuid}/${record.conversationUuid}`,
          method: "CACHE",
          organizationId: record.orgUuid,
          ...(account && { account }),
          cache,
        });
        emit({ kind: "headers", status: 200, contentType: "application/json" });
        if (bytes > MAX_BYTES) return emit({ kind: "end", complete: false, reason: "Cache tree exceeded 32 MiB capture limit", finishedAt: Date.now() });
        for (let offset = 0; enabled && offset < text.length; offset += CHUNK) {
          emit({ kind: "chunk", text: text.slice(offset, offset + CHUNK) });
          if (offset && offset % (CHUNK * 8) === 0) await new Promise((resolve) => setTimeout(resolve, 0));
        }
        emit({ kind: "end", complete: true, bytesRead: bytes, finishedAt: Date.now() });
      } catch { console.warn("Anand Claude cache capture failed; reopen this conversation."); }
    }
    for (const method of ["get", "put", "add"]) {
      const originalMethod = prototype[method];
      function observed(...args) {
        const result = Reflect.apply(originalMethod, this, args);
        try {
          if (enabled && this.transaction.db.name === "claude-conversation-store" && this.name === "trees") {
            if (method === "get") result.addEventListener("success", () => void captureCache(result.result), { once: true });
            else {
              // Snapshot after the native request accepted its structured-cloned value.
              const record = structuredClone(args[0]);
              this.transaction.addEventListener("complete", () => void captureCache(record), { once: true });
            }
          }
        } catch { /* An observation cannot change the native IDB request. */ }
        return result;
      }
      prototype[method] = observed;
      restores.push(() => { if (prototype[method] === observed) prototype[method] = originalMethod; });
    }
    const readCurrent = async () => {
      const id = conversationId();
      if (!enabled || !id) return;
      try {
        if (!(await indexedDB.databases()).some((db) => db.name === "claude-conversation-store")) return;
        const open = indexedDB.open("claude-conversation-store");
        open.onupgradeneeded = () => open.transaction.abort();
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("trees")) return db.close();
          const tx = db.transaction("trees", "readonly");
          const request = Reflect.apply(originalGet, tx.objectStore("trees"), [id]);
          request.addEventListener("success", () => void captureCache(request.result), { once: true });
          tx.addEventListener("complete", () => db.close(), { once: true });
          tx.addEventListener("abort", () => db.close(), { once: true });
        };
      } catch { /* Local cache may be absent, blocked or an unknown future schema. */ }
    };
    for (const name of ["pageshow", "popstate"]) {
      window.addEventListener(name, readCurrent);
      restores.push(() => window.removeEventListener(name, readCurrent));
    }
    window.navigation?.addEventListener("navigatesuccess", readCurrent);
    restores.push(() => window.navigation?.removeEventListener("navigatesuccess", readCurrent));
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", readCurrent, { once: true });
    else void readCurrent();
  }
})();
