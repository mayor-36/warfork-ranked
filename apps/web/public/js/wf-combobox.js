/* global document, window, Element, HTMLElement, HTMLInputElement, Event, fetch */
// Strict-CSP accessible ARIA combobox for player SteamID64 search.
(() => {
  if (window.__wfComboboxBound) return;
  window.__wfComboboxBound = true;

  function enhanceCombobox(input) {
    if (!(input instanceof HTMLInputElement)) return;
    if (input.dataset.wfComboboxInit === "1") return;

    const searchUrl = input.getAttribute("data-search-url");
    const targetInputId = input.getAttribute("data-target-input");
    const resultsId = input.getAttribute("data-results-id");
    const statusId = input.getAttribute("data-status-id");
    if (!searchUrl || !targetInputId || !resultsId) return;

    const resultsEl = document.getElementById(resultsId);
    const statusEl = statusId ? document.getElementById(statusId) : null;
    if (!(resultsEl instanceof HTMLElement)) return;

    input.dataset.wfComboboxInit = "1";
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-controls", resultsId);
    resultsEl.setAttribute("role", "listbox");

    let timer = 0;
    let reqSeq = 0;
    let activeIdx = -1;
    let currentItems = [];

    function closeResults() {
      resultsEl.replaceChildren();
      resultsEl.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
      activeIdx = -1;
      currentItems = [];
    }

    function setActive(nextIdx) {
      const options = Array.from(resultsEl.querySelectorAll('[role="option"]'));
      if (options.length === 0) {
        activeIdx = -1;
        input.removeAttribute("aria-activedescendant");
        return;
      }
      activeIdx = ((nextIdx % options.length) + options.length) % options.length;
      options.forEach((opt, i) => {
        const selected = i === activeIdx;
        opt.setAttribute("aria-selected", String(selected));
        if (selected && opt.id) {
          input.setAttribute("aria-activedescendant", opt.id);
          if (typeof opt.scrollIntoView === "function") {
            opt.scrollIntoView({ block: "nearest" });
          }
        }
      });
    }

    function chooseItem(item) {
      const targetInput = document.getElementById(targetInputId);
      if (targetInput instanceof HTMLInputElement) {
        targetInput.value = item.steamId;
        targetInput.dispatchEvent(new Event("input", { bubbles: true }));
        targetInput.dispatchEvent(new Event("change", { bubbles: true }));
        targetInput.focus();
      }
      const label =
        item.displayName || item.preferredNameClean || item.latestName || item.steamId;
      input.value = `${label} (${item.steamId})`;
      closeResults();
      if (statusEl instanceof HTMLElement) {
        statusEl.textContent = `Selected ${label}.`;
      }
    }

    input.addEventListener("input", () => {
      window.clearTimeout(timer);
      const q = input.value.trim();

      if (/^7656119\d{10}$/.test(q)) {
        const targetInput = document.getElementById(targetInputId);
        if (targetInput instanceof HTMLInputElement) {
          targetInput.value = q;
          targetInput.dispatchEvent(new Event("input", { bubbles: true }));
          targetInput.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }

      if (q.length < 2) {
        closeResults();
        if (statusEl instanceof HTMLElement) statusEl.textContent = "";
        return;
      }

      const seq = ++reqSeq;
      timer = window.setTimeout(async () => {
        try {
          const sep = searchUrl.includes("?") ? "&" : "?";
          const resp = await fetch(`${searchUrl}${sep}q=${encodeURIComponent(q)}`, {
            credentials: "same-origin",
            headers: { Accept: "application/json" },
          });
          if (seq !== reqSeq || !resp.ok) return;
          const data = await resp.json();
          const items = Array.isArray(data?.items)
            ? data.items
            : Array.isArray(data?.players)
              ? data.players
              : [];
          if (seq !== reqSeq) return;

          resultsEl.replaceChildren();
          currentItems = items;
          activeIdx = -1;

          if (items.length === 0) {
            resultsEl.hidden = true;
            input.setAttribute("aria-expanded", "false");
            input.removeAttribute("aria-activedescendant");
            if (statusEl instanceof HTMLElement) {
              statusEl.textContent = "No matching players found.";
            }
            return;
          }

          items.forEach((item, idx) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.id = `${resultsId}-opt-${idx}`;
            btn.setAttribute("role", "option");
            btn.setAttribute("aria-selected", "false");
            btn.className = "wf-combobox-option";

            const leftWrap = document.createElement("span");
            leftWrap.className = "min-w-0 truncate";
            const primary = document.createElement("span");
            primary.className = "text-ink font-medium";
            const displayName =
              item.displayName ||
              item.preferredNameClean ||
              item.latestName ||
              item.steamId;
            primary.textContent = displayName;
            leftWrap.append(primary);
            if (item.latestName && item.latestName !== displayName) {
              const alias = document.createElement("span");
              alias.className = "text-dim ml-1.5";
              alias.textContent = `(${item.latestName})`;
              leftWrap.append(alias);
            }

            const right = document.createElement("span");
            right.className = "tabular-mono text-dim shrink-0";
            const badges = [];
            if (item.isHost) badges.push("[HOST]");
            if (item.isBanned) badges.push("[BANNED]");
            right.textContent =
              badges.length > 0 ? `${item.steamId} ${badges.join(" ")}` : item.steamId;

            btn.append(leftWrap, right);
            btn.addEventListener("click", () => chooseItem(item));
            resultsEl.appendChild(btn);
          });

          resultsEl.hidden = false;
          input.setAttribute("aria-expanded", "true");
          if (statusEl instanceof HTMLElement) {
            statusEl.textContent = `${items.length} player${items.length === 1 ? "" : "s"} found.`;
          }
        } catch {
          // Ignore transient fetch errors
        }
      }, 220);
    });

    input.addEventListener("keydown", (event) => {
      if (resultsEl.hidden || currentItems.length === 0) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActive(activeIdx + 1);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setActive(activeIdx <= 0 ? currentItems.length - 1 : activeIdx - 1);
      } else if (event.key === "Enter" && !event.isComposing && activeIdx >= 0) {
        event.preventDefault();
        const chosen = currentItems[activeIdx];
        if (chosen) chooseItem(chosen);
      } else if (event.key === "Escape") {
        event.preventDefault();
        closeResults();
      }
    });

    document.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (!input.contains(target) && !resultsEl.contains(target)) {
        closeResults();
      }
    });
  }

  document
    .querySelectorAll("[data-wf-combobox], [data-manage-player-search]")
    .forEach(enhanceCombobox);
})();
