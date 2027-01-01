/* global document, window, Event, Element, HTMLElement, HTMLButtonElement, HTMLInputElement, HTMLFormElement, HTMLSelectElement, URL, fetch */
// Strict-CSP progressive enhancements for /admin/* pages (no inline scripts/styles).
// Note: Copy buttons, confirmation dialogs, comboboxes, and reduced-motion scrolling
// are provided globally by wf-copy.js, wf-confirm.js, wf-combobox.js, and wf-scroll.js.
(() => {
  const scrollToSection = (el) => {
    if (!(el instanceof HTMLElement)) return;
    if (typeof window.wfScrollIntoView === "function") {
      window.wfScrollIntoView(el, { behavior: "smooth", block: "start" });
      return;
    }
    el.scrollIntoView({ behavior: "auto", block: "start" });
  };

  // 1. Mode switcher tabs on /admin/servers/connect (role="tablist" / role="tab")
  const activateConnectMode = (selectedMode, focusTab) => {
    if (!selectedMode) return;
    document.querySelectorAll("[data-mode-panel]").forEach((panel) => {
      const panelMode = panel.getAttribute("data-mode-panel");
      panel.classList.toggle("hidden", panelMode !== selectedMode);
    });
    document.querySelectorAll("[data-mode-btn]").forEach((b) => {
      const active = b.getAttribute("data-mode-btn") === selectedMode;
      b.setAttribute("aria-selected", active ? "true" : "false");
      b.setAttribute("tabindex", active ? "0" : "-1");
      b.classList.toggle("border-fork", active);
      b.classList.toggle("bg-fork/15", active);
      b.classList.toggle("text-fork", active);
      b.classList.toggle("border-border", !active);
      b.classList.toggle("bg-surface", !active);
      b.classList.toggle("text-muted", !active);
      if (active && focusTab && b instanceof HTMLElement) {
        b.focus();
      }
    });
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("mode", selectedMode);
      window.history.replaceState({}, "", url.toString());
    } catch {
      // ignore history errors
    }
  };

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-mode-btn]");
    if (!(btn instanceof HTMLElement)) return;
    const selectedMode = btn.getAttribute("data-mode-btn");
    if (!selectedMode) return;
    event.preventDefault();
    activateConnectMode(selectedMode, false);
  });

  document.addEventListener("keydown", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-mode-btn]");
    if (!(btn instanceof HTMLElement)) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const tabs = Array.from(document.querySelectorAll("[data-mode-btn]"));
    const idx = tabs.indexOf(btn);
    if (idx < 0 || tabs.length < 2) return;
    event.preventDefault();
    const nextIdx =
      event.key === "ArrowRight"
        ? (idx + 1) % tabs.length
        : (idx - 1 + tabs.length) % tabs.length;
    const nextTab = tabs[nextIdx];
    const nextMode = nextTab?.getAttribute("data-mode-btn");
    if (nextMode) activateConnectMode(nextMode, true);
  });

  // 2. Server upsert slug overwrite warning on /admin/servers
  document.querySelectorAll("[data-server-upsert-form]").forEach((form) => {
    if (!(form instanceof HTMLFormElement)) return;
    let existingSlugs = new Set();
    try {
      const parsed = JSON.parse(form.getAttribute("data-existing-slugs") || "[]");
      if (Array.isArray(parsed)) {
        existingSlugs = new Set(parsed.map((s) => String(s).toLowerCase()));
      }
    } catch {
      existingSlugs = new Set();
    }

    const slugInput = form.querySelector('input[name="slug"]');
    const syncSlugConfirm = () => {
      if (!(slugInput instanceof HTMLInputElement)) return;
      const val = slugInput.value.trim().toLowerCase();
      if (val && existingSlugs.has(val)) {
        form.setAttribute(
          "data-confirm",
          `Server slug "${val}" already exists. Saving will overwrite its settings and unarchive it if retired. Continue?`,
        );
        form.setAttribute("data-confirm-title", "Overwrite Existing Server");
        form.setAttribute("data-confirm-tone", "warning");
      } else {
        form.removeAttribute("data-confirm");
        form.removeAttribute("data-confirm-title");
        form.removeAttribute("data-confirm-tone");
      }
    };

    if (slugInput instanceof HTMLInputElement) {
      slugInput.addEventListener("input", syncSlugConfirm);
      slugInput.addEventListener("change", syncSlugConfirm);
    }
    form.addEventListener("wf:before-confirm", syncSlugConfirm);
    syncSlugConfirm();
  });

  // 3. Active player count confirmation enrichment on /admin/servers/[slug]
  document.querySelectorAll("[data-server-active-players]").forEach((form) => {
    if (!(form instanceof HTMLFormElement)) return;
    const activeCount = Number.parseInt(
      form.getAttribute("data-server-active-players") || "0",
      10,
    );
    if (!Number.isFinite(activeCount) || activeCount <= 0) return;

    const baseMessage =
      form.dataset.wfBaseConfirm || form.getAttribute("data-confirm") || "";
    if (!baseMessage) return;
    form.dataset.wfBaseConfirm = baseMessage;

    const syncActivePlayersConfirm = () => {
      const playerNoun = activeCount === 1 ? "player is" : "players are";
      const warning = `${activeCount} active ${playerNoun} currently connected to this server.`;
      if (!baseMessage.includes(String(activeCount))) {
        form.setAttribute("data-confirm", `${baseMessage} WARNING: ${warning}`);
      }
      if (!form.getAttribute("data-confirm-tone")) {
        form.setAttribute("data-confirm-tone", "warning");
      }
    };

    form.addEventListener("wf:before-confirm", syncActivePlayersConfirm);
    syncActivePlayersConfirm();
  });

  // 4. Map upload client-side size check + submit lock & Mappool Select All/Clear on /admin/maps
  document.querySelectorAll("[data-map-upload-form]").forEach((form) => {
    if (!(form instanceof HTMLFormElement)) return;
    const thumbInput = form.querySelector('input[name="thumbnail"]');
    const pk3Input = form.querySelector('input[name="pk3"]');
    const errorBox = form.querySelector("[data-upload-client-error]");
    const submitBtn = form.querySelector('button[type="submit"]');

    const clearError = () => {
      if (errorBox instanceof HTMLElement) {
        errorBox.textContent = "";
        errorBox.classList.add("hidden");
      }
    };

    const showError = (msg) => {
      if (errorBox instanceof HTMLElement) {
        errorBox.textContent = msg;
        errorBox.classList.remove("hidden");
      }
    };

    if (thumbInput instanceof HTMLInputElement) {
      thumbInput.addEventListener("change", clearError);
    }
    if (pk3Input instanceof HTMLInputElement) {
      pk3Input.addEventListener("change", clearError);
    }

    form.addEventListener("submit", (event) => {
      clearError();
      const thumbFile =
        thumbInput instanceof HTMLInputElement ? thumbInput.files?.[0] : undefined;
      const pk3File =
        pk3Input instanceof HTMLInputElement ? pk3Input.files?.[0] : undefined;

      if (!thumbFile && !pk3File) {
        event.preventDefault();
        showError("Select a thumbnail image and/or a .pk3 map file before uploading.");
        return;
      }
      if (thumbFile && thumbFile.size > 5 * 1024 * 1024) {
        event.preventDefault();
        showError("Thumbnail image exceeds the 5 MB limit.");
        return;
      }
      if (pk3File && pk3File.size > 120 * 1024 * 1024) {
        event.preventDefault();
        showError("Map .pk3 package exceeds the 120 MB limit.");
        return;
      }
      if (submitBtn instanceof HTMLButtonElement) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Uploading...";
      }
    });
  });

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const selectAllBtn = target.closest("[data-mappool-select-all]");
    const clearAllBtn = target.closest("[data-mappool-clear-all]");
    const btn = selectAllBtn || clearAllBtn;
    if (!(btn instanceof HTMLElement)) return;
    const group = btn.closest("[data-mappool-checkbox-group]");
    if (!group) return;
    const checkValue = Boolean(selectAllBtn);
    group
      .querySelectorAll('input[type="checkbox"][name="mapSlugs"], input[type="checkbox"][name="maps"]')
      .forEach((cb) => {
        if (cb instanceof HTMLInputElement) {
          cb.checked = checkValue;
        }
      });
  });

  // 5. Bulk row selection & confirmation count on /admin/matches
  const getBulkItems = (group) =>
    Array.from(document.querySelectorAll(`input[data-bulk-item="${group}"]`)).filter(
      (el) => el instanceof HTMLInputElement,
    );

  const syncBulkSelectAll = (group) => {
    const items = getBulkItems(group);
    const master = document.querySelector(`input[data-bulk-select-all="${group}"]`);
    if (!(master instanceof HTMLInputElement)) return;
    const checkedCount = items.filter((el) => el.checked).length;
    master.checked = items.length > 0 && checkedCount === items.length;
    master.indeterminate = checkedCount > 0 && checkedCount < items.length;
  };

  document.addEventListener("change", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;

    const selectAllGroup = target.getAttribute("data-bulk-select-all");
    if (selectAllGroup) {
      getBulkItems(selectAllGroup).forEach((cb) => {
        cb.checked = target.checked;
      });
      const bulkForm = document.querySelector(`form[data-bulk-form="${selectAllGroup}"]`);
      const btn = bulkForm?.querySelector('button[type="submit"]');
      if (btn instanceof HTMLButtonElement) btn.setCustomValidity("");
      return;
    }

    const itemGroup = target.getAttribute("data-bulk-item");
    if (itemGroup) {
      syncBulkSelectAll(itemGroup);
      const bulkForm = document.querySelector(`form[data-bulk-form="${itemGroup}"]`);
      const btn = bulkForm?.querySelector('button[type="submit"]');
      if (btn instanceof HTMLButtonElement) btn.setCustomValidity("");
    }
  });

  document.querySelectorAll("form[data-bulk-form]").forEach((form) => {
    if (!(form instanceof HTMLFormElement)) return;
    const group = form.getAttribute("data-bulk-form");
    if (!group) return;
    const baseConfirm =
      form.dataset.wfBaseConfirm || form.getAttribute("data-confirm") || "";
    form.dataset.wfBaseConfirm = baseConfirm;

    const validateAndSyncBulk = (event) => {
      const checkedCount = getBulkItems(group).filter((cb) => cb.checked).length;
      const submitBtn = form.querySelector('button[type="submit"]');
      if (checkedCount === 0) {
        event.preventDefault();
        if (submitBtn instanceof HTMLButtonElement) {
          submitBtn.setCustomValidity("Select at least one row before running this bulk action.");
          submitBtn.reportValidity();
        }
        return;
      }
      if (submitBtn instanceof HTMLButtonElement) {
        submitBtn.setCustomValidity("");
      }
      const noun =
        group === "flags"
          ? `${checkedCount} selected open ${checkedCount === 1 ? "flag" : "flags"}`
          : `${checkedCount} selected ${checkedCount === 1 ? "match" : "matches"}`;
      form.setAttribute(
        "data-confirm",
        group === "flags"
          ? `Dismiss ${noun}?`
          : `Hide ${noun} from public views?`,
      );
    };

    form.addEventListener("wf:before-confirm", validateAndSyncBulk);
    form.addEventListener("submit", validateAndSyncBulk);
  });

  // 6. Competition host permission Edit prefill on /admin/competitions
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-prefill-host-steamid]");
    if (!(btn instanceof HTMLElement)) return;

    const steamId = btn.getAttribute("data-prefill-host-steamid") ?? "";
    const maxActive = btn.getAttribute("data-prefill-host-max") ?? "3";
    const isActive = btn.getAttribute("data-prefill-host-active") !== "false";
    const note = btn.getAttribute("data-prefill-host-note") ?? "";
    let allowedTypes = [];
    try {
      const parsed = JSON.parse(
        btn.getAttribute("data-prefill-host-allowed-types") || "[]",
      );
      if (Array.isArray(parsed)) {
        allowedTypes = parsed.map((v) => String(v));
      }
    } catch {
      allowedTypes = [];
    }

    const steamInput = document.getElementById("host-steam-id");
    if (!(steamInput instanceof HTMLInputElement)) return;
    event.preventDefault();

    steamInput.value = steamId;
    const maxInput = document.getElementById("host-max-active");
    if (maxInput instanceof HTMLInputElement) maxInput.value = maxActive;
    const activeInput = document.getElementById("host-is-active");
    if (activeInput instanceof HTMLInputElement) activeInput.checked = isActive;
    const noteInput = document.getElementById("host-note");
    if (noteInput instanceof HTMLInputElement) noteInput.value = note;

    const hostForm = steamInput.closest("form");
    if (hostForm) {
      hostForm
        .querySelectorAll('input[type="checkbox"][name="allowedTypes"]')
        .forEach((cb) => {
          if (cb instanceof HTMLInputElement) {
            cb.checked = allowedTypes.includes(cb.value);
          }
        });
      scrollToSection(hostForm);
    }
    steamInput.focus();
  });

  // 7. Moderation: Ban duration toggle + dynamic Ban confirmation + Prefills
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

  const banForm = document.querySelector("[data-ban-form]");
  if (banForm instanceof HTMLFormElement) {
    const syncBanConfirm = () => {
      const steamEl = document.getElementById("ban-steam-id");
      const durationEl = document.getElementById("ban-duration");
      const customEl = document.getElementById("ban-custom-expires");
      const hideEl = document.getElementById("ban-hide-profile");
      const obscureEl = document.getElementById("ban-obscure-name");
      const reasonEl = document.getElementById("ban-reason");

      const steamId =
        steamEl instanceof HTMLInputElement && steamEl.value.trim()
          ? steamEl.value.trim()
          : "selected player";
      const durationVal =
        durationEl instanceof HTMLSelectElement ? durationEl.value : "permanent";
      const durationLabel =
        durationEl instanceof HTMLSelectElement
          ? durationEl.options[durationEl.selectedIndex]?.textContent?.trim() ||
            durationVal
          : durationVal;
      const customVal =
        customEl instanceof HTMLInputElement ? customEl.value.trim() : "";

      const scopes = [];
      if (hideEl instanceof HTMLInputElement && hideEl.checked) {
        scopes.push("Hide public profile");
      }
      if (obscureEl instanceof HTMLInputElement && obscureEl.checked) {
        scopes.push("Obscure player name");
      }
      const scopeSummary =
        scopes.length > 0 ? scopes.join(", ") : "Standard ranked ban only";

      const isPermanent = durationVal === "permanent";
      const durationDetail =
        durationVal === "custom" && customVal
          ? `Custom expiry (${customVal})`
          : durationLabel;
      const reasonPreview =
        reasonEl instanceof HTMLInputElement && reasonEl.value.trim()
          ? ` Reason: "${reasonEl.value.trim()}".`
          : "";

      banForm.setAttribute(
        "data-confirm-title",
        isPermanent ? "Confirm PERMANENT Ban" : "Confirm Player Ban",
      );
      banForm.setAttribute("data-confirm-tone", isPermanent ? "danger" : "warning");
      banForm.setAttribute(
        "data-confirm",
        isPermanent
          ? `PERMANENT BAN WARNING: Ban ${steamId} permanently? Scope: ${scopeSummary}.${reasonPreview}`
          : `Ban ${steamId} for ${durationDetail}? Scope: ${scopeSummary}.${reasonPreview}`,
      );
    };

    [
      "ban-steam-id",
      "ban-duration",
      "ban-custom-expires",
      "ban-hide-profile",
      "ban-obscure-name",
      "ban-reason",
    ].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener("input", syncBanConfirm);
        el.addEventListener("change", syncBanConfirm);
      }
    });
    banForm.addEventListener("wf:before-confirm", syncBanConfirm);
    syncBanConfirm();
  }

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
      steamInput.dispatchEvent(new Event("change", { bubbles: true }));
      const formSection = document.getElementById("ban-player-section");
      if (formSection) scrollToSection(formSection);
      steamInput.focus();
    }
  });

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
      if (mergeSection) scrollToSection(mergeSection);
      primaryInput.focus();
    }
  });

  // 8. Slur Rule normalization preview & short-substring warning + Live Test Checker
  const normalizeSlurPreview = (raw, matchMode) => {
    const stripped = String(raw || "")
      .replace(/\^[0-9]/g, "")
      .toLowerCase()
      .replaceAll("0", "o")
      .replaceAll("1", "i")
      .replaceAll("3", "e")
      .replaceAll("4", "a")
      .replaceAll("@", "a")
      .replaceAll("5", "s")
      .replaceAll("$", "s")
      .replaceAll("7", "t")
      .replaceAll("+", "t");
    if (matchMode === "word") {
      return stripped
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .replace(/\s+/g, " ");
    }
    return stripped.replace(/[^a-z0-9]/g, "");
  };

  document.querySelectorAll("[data-slur-rule-form]").forEach((form) => {
    if (!(form instanceof HTMLFormElement)) return;
    const termInput = form.querySelector('input[name="term"]');
    const modeSelect = form.querySelector('select[name="matchMode"]');
    const activeCb = form.querySelector('input[name="isActive"]');
    const previewEl = form.querySelector("[data-slur-norm-preview]");
    const baseConfirm =
      form.dataset.wfBaseConfirm || form.getAttribute("data-confirm") || "Save slur rule?";
    form.dataset.wfBaseConfirm = baseConfirm;

    const syncSlurRule = () => {
      const term = termInput instanceof HTMLInputElement ? termInput.value.trim() : "";
      const mode =
        modeSelect instanceof HTMLSelectElement ? modeSelect.value : "substring";
      const isActive = activeCb instanceof HTMLInputElement ? activeCb.checked : true;
      const norm = normalizeSlurPreview(term, mode);
      const isShortSubstring =
        mode === "substring" && norm.length > 0 && norm.length <= 4;

      if (previewEl instanceof HTMLElement) {
        if (!term) {
          previewEl.textContent =
            "Normalized preview: enter a term above (short substring terms <= 4 chars trigger false-positive warning).";
          previewEl.classList.remove("text-war");
          previewEl.classList.add("text-dim");
        } else if (isShortSubstring) {
          previewEl.textContent = `Normalized: "${norm}" (${norm.length} chars) — WARNING: short substring rules frequently cause false positives in ordinary names/chat.`;
          previewEl.classList.remove("text-dim");
          previewEl.classList.add("text-war");
        } else {
          previewEl.textContent = `Normalized preview: "${norm || "—"}" (${mode})`;
          previewEl.classList.remove("text-war");
          previewEl.classList.add("text-dim");
        }
      }

      if (isActive && isShortSubstring) {
        form.setAttribute("data-confirm-tone", "warning");
        form.setAttribute(
          "data-confirm",
          `WARNING: Enabling short substring rule "${term}" (normalized: "${norm}", ${norm.length} chars) may cause widespread false positives across player names and chat. Save anyway?`,
        );
      } else {
        form.setAttribute("data-confirm-tone", "default");
        form.setAttribute(
          "data-confirm",
          term ? `Save slur rule "${term}" (${mode}, active=${isActive})?` : baseConfirm,
        );
      }
    };

    if (termInput) termInput.addEventListener("input", syncSlurRule);
    if (modeSelect) modeSelect.addEventListener("change", syncSlurRule);
    if (activeCb) activeCb.addEventListener("change", syncSlurRule);
    form.addEventListener("wf:before-confirm", syncSlurRule);
    syncSlurRule();
  });

  const slurTestForm = document.querySelector("[data-slur-test-form]");
  const slurTestOutput = document.querySelector("[data-slur-test-output]");
  if (
    slurTestForm instanceof HTMLFormElement &&
    slurTestOutput instanceof HTMLElement
  ) {
    const input = slurTestForm.querySelector('input[name="testText"]');
    const submitBtn = slurTestForm.querySelector('button[type="submit"]');
    if (input instanceof HTMLInputElement) {
      input.addEventListener("input", () => input.setCustomValidity(""));
    }

    slurTestForm.addEventListener("submit", async (event) => {
      if (!(input instanceof HTMLInputElement)) return;
      const text = input.value;
      if (!text.trim()) {
        event.preventDefault();
        input.setCustomValidity("Enter text or a player name to test.");
        input.reportValidity();
        return;
      }

      event.preventDefault();
      const origLabel =
        submitBtn instanceof HTMLButtonElement
          ? submitBtn.textContent || "Test Text"
          : "Test Text";
      if (submitBtn instanceof HTMLButtonElement) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Testing...";
      }

      try {
        const resp = await fetch(`/admin/slurs/test?text=${encodeURIComponent(text)}`, {
          credentials: "same-origin",
        });
        if (!resp.ok) {
          slurTestForm.submit();
          return;
        }
        const data = await resp.json();
        const nodes = [];

        const statusLine = document.createElement("div");
        statusLine.className = data.matched
          ? "text-negative font-semibold text-sm"
          : "text-positive font-semibold text-sm";
        statusLine.textContent =
          data.matched && data.matchedRule
            ? `MATCHED Rule #${data.matchedRule.id}: "${data.matchedRule.term}" (${data.matchedRule.category} · ${data.matchedRule.matchMode})`
            : "CLEAN — No active slur rules matched.";
        nodes.push(statusLine);

        const normLine = document.createElement("div");
        normLine.className = "tabular-mono text-muted mt-1 text-xs";
        normLine.textContent = `Normalized (i-variant): ${data.normalizedTextI || "—"} | (l-variant): ${data.normalizedTextL || "—"}`;
        nodes.push(normLine);

        if (Array.isArray(data.allowlistHits) && data.allowlistHits.length > 0) {
          const allowLine = document.createElement("div");
          allowLine.className = "tabular-mono text-fork mt-1 text-xs";
          allowLine.textContent = `Allowlist masked: ${data.allowlistHits.join(", ")}`;
          nodes.push(allowLine);
        }

        slurTestOutput.replaceChildren(...nodes);
        slurTestOutput.classList.remove("hidden");
      } catch {
        slurTestForm.submit();
      } finally {
        if (submitBtn instanceof HTMLButtonElement) {
          submitBtn.disabled = false;
          submitBtn.textContent = origLabel;
        }
      }
    });
  }

  // 9. Admin Users Edit prefill & dynamic Save User confirmation on /admin/users
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-edit-staff-steamid]");
    if (!(btn instanceof HTMLElement)) return;

    const steamId = btn.getAttribute("data-edit-staff-steamid") ?? "";
    const role = btn.getAttribute("data-edit-staff-role") ?? "moderator";
    const label = btn.getAttribute("data-edit-staff-label") ?? "";
    const isActive = btn.getAttribute("data-edit-staff-active") !== "false";

    const steamInput = document.getElementById("u-steam");
    const roleSelect = document.getElementById("u-role");
    const labelInput = document.getElementById("u-label");
    const activeCb = document.getElementById("u-active");
    if (!(steamInput instanceof HTMLInputElement)) return;

    event.preventDefault();
    steamInput.value = steamId;
    if (roleSelect instanceof HTMLSelectElement) roleSelect.value = role;
    if (labelInput instanceof HTMLInputElement) labelInput.value = label;
    if (activeCb instanceof HTMLInputElement) activeCb.checked = isActive;

    steamInput.dispatchEvent(new Event("change", { bubbles: true }));
    const form = document.getElementById("staff-upsert-form");
    if (form) scrollToSection(form);
    if (roleSelect instanceof HTMLSelectElement) {
      roleSelect.focus();
    } else {
      steamInput.focus();
    }
  });

  document.querySelectorAll("[data-staff-upsert-form]").forEach((form) => {
    if (!(form instanceof HTMLFormElement)) return;
    let existingStaff = {};
    try {
      const parsed = JSON.parse(form.getAttribute("data-existing-staff") || "{}");
      if (parsed && typeof parsed === "object") {
        existingStaff = parsed;
      }
    } catch {
      existingStaff = {};
    }

    const steamInput = document.getElementById("u-steam");
    const roleSelect = document.getElementById("u-role");
    const activeCb = document.getElementById("u-active");

    const syncStaffConfirm = () => {
      const steamId =
        steamInput instanceof HTMLInputElement ? steamInput.value.trim() : "";
      const role =
        roleSelect instanceof HTMLSelectElement ? roleSelect.value : "moderator";
      const isActive = activeCb instanceof HTMLInputElement ? activeCb.checked : true;
      const existing = steamId ? existingStaff[steamId] : null;

      if (role === "owner") {
        form.setAttribute("data-confirm-tone", "danger");
        form.setAttribute(
          "data-confirm-title",
          "Confirm Owner Role Grant",
        );
        form.setAttribute(
          "data-confirm",
          `WARNING: Grant full OWNER role to ${steamId || "this account"}? Owners have unrestricted access across all servers, users, and audit logs. Active sessions for this account will be revoked.`,
        );
      } else if (existing) {
        form.setAttribute("data-confirm-tone", "warning");
        form.setAttribute("data-confirm-title", "Update Staff Account");
        form.setAttribute(
          "data-confirm",
          `Update existing staff account ${steamId} (${existing.role} -> ${role}, active=${isActive}) and revoke all active sessions?`,
        );
      } else {
        form.setAttribute("data-confirm-tone", "default");
        form.setAttribute("data-confirm-title", "Save Staff Account");
        form.setAttribute(
          "data-confirm",
          `Add staff account ${steamId || "user"} with role "${role}"?`,
        );
      }
    };

    if (steamInput) {
      steamInput.addEventListener("input", syncStaffConfirm);
      steamInput.addEventListener("change", syncStaffConfirm);
    }
    if (roleSelect) roleSelect.addEventListener("change", syncStaffConfirm);
    if (activeCb) activeCb.addEventListener("change", syncStaffConfirm);
    form.addEventListener("wf:before-confirm", syncStaffConfirm);
    syncStaffConfirm();
  });
})();
