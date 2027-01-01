/* global document, window, navigator, Element, HTMLElement, HTMLInputElement, HTMLTextAreaElement, HTMLFormElement, HTMLSelectElement, URL, fetch */
// Strict-CSP progressive enhancements for /admin/* pages (no inline scripts/styles).
(() => {
  // 1. Copy-to-clipboard buttons: <button data-copy-target="element-id">Copy</button>
  document.addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-copy-target]");
    if (!(btn instanceof HTMLElement)) return;

    const sourceId = btn.getAttribute("data-copy-target");
    if (!sourceId) return;
    const sourceEl = document.getElementById(sourceId);
    if (!sourceEl) return;

    const text =
      sourceEl instanceof HTMLInputElement || sourceEl instanceof HTMLTextAreaElement
        ? sourceEl.value
        : sourceEl.textContent ?? "";

    try {
      await navigator.clipboard.writeText(text.trim());
      const original = btn.dataset.originalLabel ?? btn.textContent ?? "Copy";
      btn.dataset.originalLabel = original;
      btn.textContent = "Copied!";
      window.setTimeout(() => {
        btn.textContent = original;
      }, 1800);
    } catch {
      // Clipboard API unavailable; select text for manual copy if possible
      if (sourceEl instanceof HTMLInputElement || sourceEl instanceof HTMLTextAreaElement) {
        sourceEl.select();
      }
    }
  });

  // 2. Destructive action confirmation: <form data-confirm="..."> or <button data-confirm="...">
  if (!window.__wfConfirmBound) {
    window.__wfConfirmBound = true;
    document.addEventListener("submit", (event) => {
      if (event.defaultPrevented) return;
      const form = event.target;
      if (!(form instanceof HTMLFormElement)) return;
      const submitter = event.submitter instanceof HTMLElement ? event.submitter : null;
      const message =
        submitter?.getAttribute("data-confirm") ?? form.getAttribute("data-confirm");
      if (message && !window.confirm(message)) {
        event.preventDefault();
      }
    });
  }

  // 3. Mode switcher tabs on /admin/servers/connect
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-mode-btn]");
    if (!(btn instanceof HTMLElement)) return;

    const selectedMode = btn.getAttribute("data-mode-btn");
    if (!selectedMode) return;

    event.preventDefault();
    document.querySelectorAll("[data-mode-panel]").forEach((panel) => {
      const panelMode = panel.getAttribute("data-mode-panel");
      panel.classList.toggle("hidden", panelMode !== selectedMode);
    });
    document.querySelectorAll("[data-mode-btn]").forEach((b) => {
      const active = b.getAttribute("data-mode-btn") === selectedMode;
      b.setAttribute("aria-pressed", active ? "true" : "false");
      b.classList.toggle("border-fork", active);
      b.classList.toggle("bg-fork/15", active);
      b.classList.toggle("text-fork", active);
      b.classList.toggle("border-border", !active);
      b.classList.toggle("text-muted", !active);
    });
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("mode", selectedMode);
      window.history.replaceState({}, "", url.toString());
    } catch {
      // ignore history errors
    }
  });

  // 4. Ban duration preset selector on /admin/moderation
  const syncCustomDurationVisibility = (selectEl) => {
    const customWrap = document.querySelector("[data-ban-custom-expires]");
    if (!customWrap) return;
    const isCustom = selectEl.value === "custom";
    customWrap.classList.toggle("hidden", !isCustom);
    const input = customWrap.querySelector("input");
    if (input instanceof HTMLInputElement) {
      input.required = isCustom;
    }
  };

  document.querySelectorAll("[data-ban-duration-select]").forEach((el) => {
    if (el instanceof HTMLSelectElement) {
      syncCustomDurationVisibility(el);
      el.addEventListener("change", () => syncCustomDurationVisibility(el));
    }
  });

  // 5. 1-Click Ban prefill from Auto-Moderation Event Log on /admin/moderation
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-prefill-ban-steamid]");
    if (!(btn instanceof HTMLElement)) return;

    const steamId = btn.getAttribute("data-prefill-ban-steamid") ?? "";
    const obscure = btn.getAttribute("data-prefill-ban-obscure") === "true";
    const reason = btn.getAttribute("data-prefill-ban-reason") ?? "";

    const steamInput = document.getElementById("ban-steam-id");
    if (steamInput instanceof HTMLInputElement && steamId) {
      event.preventDefault();
      steamInput.value = steamId;
      const obscureInput = document.getElementById("ban-obscure-name");
      if (obscureInput instanceof HTMLInputElement) {
        obscureInput.checked = obscure;
      }
      const reasonInput = document.getElementById("ban-reason");
      if (reasonInput instanceof HTMLInputElement && reason && !reasonInput.value) {
        reasonInput.value = reason;
      }
      const formSection = document.getElementById("ban-player-section");
      if (formSection) {
        formSection.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      steamInput.focus();
    }
  });

  // 5b. 1-Click Merge prefill & Primary/Alt swap on /admin/moderation
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const swapBtn = target.closest("[data-swap-merge-steamids]");
    if (swapBtn instanceof HTMLElement) {
      const primaryInput = document.getElementById("merge-primary-steam-id");
      const altInput = document.getElementById("merge-alt-steam-id");
      if (
        primaryInput instanceof HTMLInputElement &&
        altInput instanceof HTMLInputElement
      ) {
        const tmp = primaryInput.value;
        primaryInput.value = altInput.value;
        altInput.value = tmp;
        primaryInput.focus();
      }
      return;
    }

    const mergeBtn = target.closest("[data-prefill-merge-primary]");
    if (!(mergeBtn instanceof HTMLElement)) return;

    const primaryId = mergeBtn.getAttribute("data-prefill-merge-primary") ?? "";
    const altId = mergeBtn.getAttribute("data-prefill-merge-alt") ?? "";
    const reason = mergeBtn.getAttribute("data-prefill-merge-reason") ?? "";

    const primaryInput = document.getElementById("merge-primary-steam-id");
    const altInput = document.getElementById("merge-alt-steam-id");
    if (
      primaryInput instanceof HTMLInputElement &&
      altInput instanceof HTMLInputElement &&
      primaryId &&
      altId
    ) {
      event.preventDefault();
      primaryInput.value = primaryId;
      altInput.value = altId;
      const reasonInput = document.getElementById("merge-reason");
      if (reasonInput instanceof HTMLInputElement && reason) {
        reasonInput.value = reason;
      }
      const mergeSection = document.getElementById("merge-accounts-section");
      if (mergeSection) {
        mergeSection.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      primaryInput.focus();
    }
  });

  // 6. Player search autocomplete on /admin/moderation
  const searchInput = document.querySelector("[data-player-search-input]");
  const resultsBox = document.querySelector("[data-player-search-results]");
  if (searchInput instanceof HTMLInputElement && resultsBox instanceof HTMLElement) {
    let timerId = 0;
    searchInput.addEventListener("input", () => {
      window.clearTimeout(timerId);
      const q = searchInput.value.trim();
      if (q.length < 2) {
        resultsBox.innerHTML = "";
        resultsBox.classList.add("hidden");
        return;
      }
      timerId = window.setTimeout(async () => {
        try {
          const resp = await fetch(`/admin/moderation/players?q=${encodeURIComponent(q)}`, {
            credentials: "same-origin",
          });
          if (!resp.ok) return;
          const data = await resp.json();
          const items = Array.isArray(data.items) ? data.items : [];
          resultsBox.innerHTML = "";
          if (items.length === 0) {
            resultsBox.classList.add("hidden");
            return;
          }
          for (const item of items) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className =
              "hover:bg-surface-alt flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs";
            const left = document.createElement("span");
            left.className = "text-ink font-medium truncate";
            left.textContent = item.latestName;
            const right = document.createElement("span");
            right.className = "tabular-mono text-dim shrink-0";
            const tags = [item.steamId];
            if (item.isBanned) tags.push("[BANNED]");
            if (item.obscureName) tags.push("[OBSCURED]");
            right.textContent = tags.join(" ");
            btn.appendChild(left);
            btn.appendChild(right);
            btn.addEventListener("click", () => {
              const steamInput = document.getElementById("ban-steam-id");
              if (steamInput instanceof HTMLInputElement) {
                steamInput.value = item.steamId;
                steamInput.focus();
              }
              searchInput.value = `${item.latestName} (${item.steamId})`;
              resultsBox.classList.add("hidden");
            });
            resultsBox.appendChild(btn);
          }
          resultsBox.classList.remove("hidden");
        } catch {
          // ignore transient network errors
        }
      }, 220);
    });
  }

  // 7. Live "Test Text" checker on /admin/slurs
  const slurTestForm = document.querySelector("[data-slur-test-form]");
  const slurTestOutput = document.querySelector("[data-slur-test-output]");
  if (slurTestForm instanceof HTMLFormElement && slurTestOutput instanceof HTMLElement) {
    slurTestForm.addEventListener("submit", async (event) => {
      const input = slurTestForm.querySelector('input[name="testText"]');
      if (!(input instanceof HTMLInputElement)) return;
      event.preventDefault();
      const text = input.value;
      try {
        const resp = await fetch(`/admin/slurs/test?text=${encodeURIComponent(text)}`, {
          credentials: "same-origin",
        });
        if (!resp.ok) {
          slurTestForm.submit();
          return;
        }
        const data = await resp.json();
        slurTestOutput.innerHTML = "";
        slurTestOutput.classList.remove("hidden");

        const statusLine = document.createElement("div");
        statusLine.className = data.matched
          ? "text-negative font-semibold text-sm"
          : "text-positive font-semibold text-sm";
        statusLine.textContent = data.matched && data.matchedRule
          ? `MATCHED Rule #${data.matchedRule.id}: "${data.matchedRule.term}" (${data.matchedRule.category} · ${data.matchedRule.matchMode})`
          : "CLEAN — No active slur rules matched.";
        slurTestOutput.appendChild(statusLine);

        const normLine = document.createElement("div");
        normLine.className = "tabular-mono text-muted mt-1 text-xs";
        normLine.textContent = `Normalized (i-variant): ${data.normalizedTextI || "—"} | (l-variant): ${data.normalizedTextL || "—"}`;
        slurTestOutput.appendChild(normLine);

        if (Array.isArray(data.allowlistHits) && data.allowlistHits.length > 0) {
          const allowLine = document.createElement("div");
          allowLine.className = "tabular-mono text-fork mt-1 text-xs";
          allowLine.textContent = `Allowlist masked: ${data.allowlistHits.join(", ")}`;
          slurTestOutput.appendChild(allowLine);
        }
      } catch {
        slurTestForm.submit();
      }
    });
  }
})();
