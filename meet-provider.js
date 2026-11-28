// @ts-check

(() => {
  const regionSelector = '[aria-label="Captions" i]:not(button):not([role="button"]), [jsname="dsyhDe"] [role="region"]';
  const avatar = 'img[data-iml], img[src*="googleusercontent.com"]';
  const relevant = '[aria-label*="caption" i], [aria-label*="translat" i], [aria-label^="leave " i], [aria-label="hang up" i], [jsname="dsyhDe"]';
  const captionUI = /^(?:captions?\b|live captions?\b|(?:translated captions?|translat(?:e|ing|ion)|speech translation|spoken language)\b|(?:turn (?:on|off)|enable|disable|show|hide) (?:live |closed |translated )?captions?\b)/i;
  const controls = 'button, [role="button"], [role^="menuitem"], [role="switch"]';
  const leave = /^(leave (the )?(call|meeting)|hang up)$/i;
  const on = /^(turn on|enable|show) (live |closed )?captions$/i;
  const off = /^(turn off|disable|hide) (live |closed )?captions$/i;
  const label = (el) => normalize(el.getAttribute("aria-label") || el.getAttribute("data-tooltip") || el.textContent);
  const normalize = (value) => (value || "").replace(/\s+/g, " ").trim();
  const visible = (el) => el.getClientRects().length && !el.closest('[hidden], [aria-hidden="true"], [inert]') &&
    getComputedStyle(el).visibility === "visible";
  const button = (pattern) => [...document.querySelectorAll(controls)].find((el) => pattern.test(label(el)) && visible(el));
  const iconButton = (names) => [...document.querySelectorAll("button .google-symbols, button .material-icons")]
    .find((el) => names.includes(el.textContent.trim()) && visible(el.closest("button")))?.closest("button");
  const leaveButton = () => {
    const candidates = document.querySelectorAll(
      'button[aria-label^="Leave" i], [role="button"][aria-label^="Leave" i], button[aria-label="Hang up" i]',
    );
    return [...candidates].find((el) => leave.test(label(el)) && visible(el)) || iconButton(["call_end"]);
  };

  globalThis.AnandMeetProvider = {
    code() {
      return location.pathname.match(/^\/([a-z0-9][a-z0-9-]{0,79})(?:\/$|$)/i)?.[1].toLowerCase() || "";
    },
    admission: leaveButton,
    leaving(event) {
      return event.isTrusted && event.composedPath().includes(leaveButton());
    },
    ended: () => Boolean(button(/^(rejoin|return to (the )?home( screen)?)$/i)),
    lobby: () => Boolean(button(/^(join now|ask to join|join this call)$/i)),
    explicitlyOff: () => [...document.querySelectorAll(
      'button[aria-label^="Turn on" i], button[aria-label^="Enable" i], button[aria-label^="Show" i], button[aria-label][aria-pressed="false"], [role="button"][aria-label][aria-pressed="false"]',
    )].some((el) => (on.test(label(el)) || (/^captions( and translation)?$/i.test(label(el)) &&
      el.getAttribute("aria-pressed") === "false")) && visible(el)),
    captions() {
      const region = [...document.querySelectorAll(regionSelector)].find(visible) || null;
      const toggle = button(/^captions( and translation)?$/i) || iconButton(["closed_caption", "closed_caption_off"]);
      const enable = button(on);
      const pressed = toggle?.getAttribute("aria-pressed") ?? toggle?.getAttribute("aria-checked");
      return {
        region,
        on: Boolean(button(off) || pressed === "true" || (region && !enable && pressed !== "false")),
        off: Boolean(enable || pressed === "false"),
        action: enable || (toggle?.getAttribute("aria-expanded") !== "true" ? toggle : null),
        actionKind: enable ? "enable" : "menu",
      };
    },
    isCaptionMutation(record) {
      return Boolean((record.target.nodeType === 1 ? record.target : record.target.parentElement)?.closest(regionSelector));
    },
    controlMutation(record) {
      if (record.attributeName === "lang") return record.target === document.documentElement ||
        record.target.matches?.(regionSelector);
      if (record.type === "attributes") return record.target.matches?.(relevant);
      return [...record.addedNodes, ...record.removedNodes].some((node) =>
        node.matches?.(relevant) || node.querySelector?.(relevant));
    },
    diagnosticState({ on, off, region }) {
      const candidates = document.querySelectorAll(
        'button[aria-label], [role^="menuitem"][aria-label], [role="switch"][aria-label], [role="combobox"][aria-label], select[aria-label]',
      );
      const visibleControls = [];
      for (const element of candidates) {
        const label = normalize(element.getAttribute("aria-label"));
        if (!captionUI.test(label) || element.closest(".nMcdL") || !visible(element)) continue;
        visibleControls.push({
          label: label.slice(0, 100),
          pressed: element.getAttribute("aria-pressed") ?? element.getAttribute("aria-checked"),
          selected: element.getAttribute("aria-selected"),
          expanded: element.getAttribute("aria-expanded"),
        });
        if (visibleControls.length === 16) break;
      }
      return { status: on ? "on" : off ? "off" : "unavailable", region: Boolean(region),
        language: region?.lang || "", uiLanguage: document.documentElement?.lang || "", controls: visibleControls };
    },
    layout(region) {
      const rows = [];
      let known = 0;
      let unknown = 0;
      const isRow = (el) => el.matches(".nMcdL") ||
        (el.firstElementChild?.querySelector(avatar) && el.querySelector("span") && el.lastElementChild?.tagName === "DIV" &&
          !el.lastElementChild.querySelector(avatar));
      for (const child of region.children) {
        const nested = [...child.children].filter(isRow);
        const branch = child.matches(".nMcdL") ? [child] : nested.length ? nested : isRow(child) ? [child] : [];
        if (!branch.length && !child.matches('button, [role="button"], [role="toolbar"], [aria-hidden="true"]')) unknown++;
        for (const row of branch) {
          rows.push(row);
          if (row.matches(".nMcdL")) known++;
        }
      }
      return { rows, known, fallback: rows.length - known, unknown };
    },
    read(row) {
      const speaker = normalize((row.querySelector(".NWpY1d") || row.querySelector("span"))?.textContent);
      const textElement = row.querySelector(".ygicle") || [...row.children].findLast(
        (el) => el.tagName === "DIV" && !el.querySelector(avatar),
      );
      const text = normalize(textElement?.textContent);
      return speaker && text ? { speaker, text, language: textElement?.lang || row.lang || "" } : null;
    },
    metadata(code) {
      const title = normalize(document.querySelector("[data-meeting-title]")?.getAttribute("data-meeting-title") ||
        document.title.replace(/^Meet\s*[-–]\s*|\s*[-–]\s*Google Meet$/gi, ""));
      const participants = [...document.querySelectorAll('[aria-label^="More options for " i]')]
        .map((el) => normalize(el.getAttribute("aria-label").replace(/^More options for\s+/i, "")));
      return { title: title === code || /^google meet$/i.test(title) ? "" : title, participants };
    },
  };
})();
