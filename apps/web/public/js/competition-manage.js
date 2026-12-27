/* global document, window, fetch, navigator, Element, HTMLElement, HTMLInputElement, HTMLButtonElement, HTMLOptionElement, HTMLProgressElement, HTMLSelectElement, HTMLFormElement, DOMException */
// Strict-CSP progressive enhancement for /competitions/manage,
// /competitions/[slug]/manage, and /admin/competitions.
// DOM-safe external script (textContent/replaceChildren only, class and data-attribute styling only).
(() => {
  // 1. Destructive confirmation guard (<form data-confirm="...">)
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const submitter = event.submitter instanceof HTMLElement ? event.submitter : null;
    const message =
      submitter?.getAttribute("data-confirm") ?? form.getAttribute("data-confirm");
    if (message && !window.confirm(message)) {
      event.preventDefault();
    }
  });

  // 2. Accessible Copy Buttons (Invoker Commands + click fallback)
  const copyTimers = new WeakMap();
  let lastCopyAnnouncement = "";

  function reportCopy(button, ok) {
    const tip = button.nextElementSibling;
    const prev = copyTimers.get(button);
    if (prev) window.clearTimeout(prev);
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");

    let msg = ok ? "Copied" : "Copy failed";
    if (msg === lastCopyAnnouncement) msg += "\u00A0";
    lastCopyAnnouncement = msg;

    if (tip) tip.textContent = "";
    void button.offsetWidth;
    button.setAttribute(ok ? "data-copied" : "data-failed", "");
    if (tip) {
      window.requestAnimationFrame(() => {
        tip.textContent = msg;
      });
    }
    copyTimers.set(
      button,
      window.setTimeout(() => {
        button.removeAttribute("data-copied");
        button.removeAttribute("data-failed");
        if (tip) tip.textContent = "";
      }, 1800),
    );
  }

  async function executeCopy(button, target) {
    if (!(button instanceof HTMLElement) || !(target instanceof HTMLElement)) return;
    const raw =
      target.matches("input, textarea")
        ? target.value
        : (target.getAttribute("data-copy-value") ?? target.textContent ?? "");
    const text = raw.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      reportCopy(button, true);
    } catch {
      reportCopy(button, false);
    }
  }

  document.addEventListener(
    "command",
    (event) => {
      if (event.command === "--copy") {
        executeCopy(event.source, event.target);
      }
    },
    true,
  );

  if (!("CommandEvent" in window)) {
    document.addEventListener("click", (event) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const btn = target.closest('button[command="--copy"]');
      if (!(btn instanceof HTMLElement)) return;
      const forId = btn.getAttribute("commandfor");
      if (!forId) return;
      const copyTarget = document.getElementById(forId);
      if (copyTarget instanceof HTMLElement) {
        executeCopy(btn, copyTarget);
      }
    });
  }

  // 3. Create / Edit Cup form helpers: super-region filtering, format toggles, clone mappool
  document.querySelectorAll("[data-cup-settings-form]").forEach((form) => {
    const syncRegions = () => {
      const selected = form.querySelector("[data-super-region-radio]:checked");
      const activeSuper = selected instanceof HTMLInputElement ? selected.value : "eu";
      form.querySelectorAll("[data-subregion-group]").forEach((group) => {
        const sr = group.getAttribute("data-subregion-group");
        const isMatch = sr === activeSuper;
        group.hidden = !isMatch;
        group.querySelectorAll("[data-subregion-checkbox]").forEach((cb) => {
          if (!(cb instanceof HTMLInputElement)) return;
          cb.disabled = !isMatch;
          if (!isMatch) cb.checked = false;
        });
      });
    };

    const getSelectedFormat = () => {
      const selected = form.querySelector("[data-cup-format-radio]:checked");
      return selected instanceof HTMLInputElement ? selected.value : "double_elim";
    };

    const getSelectedGfMode = () => {
      const selected = form.querySelector("[data-gf-mode-radio]:checked");
      return selected instanceof HTMLInputElement ? selected.value : "bracket_reset";
    };

    const getBestOfValue = (name, fallback) => {
      const sel = form.querySelector(`select[name="${name}"]`);
      if (!(sel instanceof HTMLSelectElement)) return fallback;
      const v = Number.parseInt(sel.value, 10);
      return Number.isFinite(v) ? v : fallback;
    };

    const computeMaxRequiredMaps = () => {
      const format = getSelectedFormat();
      const gfMode = getSelectedGfMode();
      const defaultBo = getBestOfValue("defaultBestOf", 3);
      const candidates = [defaultBo];
      const stageNames =
        format === "single_elim"
          ? [
              "bo_quarterFinals",
              "bo_semiFinals",
              "bo_thirdPlace",
              "bo_winnersSemiFinals",
              "bo_winnersFinal",
              "bo_grandFinal",
            ]
          : [
              "bo_quarterFinals",
              "bo_semiFinals",
              "bo_winnersSemiFinals",
              "bo_winnersFinal",
              "bo_losersEarly",
              "bo_losersSemiFinal",
              "bo_losersFinal",
            ];
      for (const name of stageNames) {
        const bo = getBestOfValue(name, null);
        if (bo !== null) candidates.push(bo);
      }
      if (format === "double_elim") {
        const gfBo = getBestOfValue("bo_grandFinal", defaultBo);
        const gfAdv = gfMode === "upper_advantage" ? 1 : 0;
        candidates.push(Math.max(1, gfBo - gfAdv));
        if (gfMode === "bracket_reset") {
          const gfResetBo = getBestOfValue("bo_grandFinalReset", gfBo);
          candidates.push(gfResetBo);
        }
      }
      return Math.max(...candidates);
    };

    const syncVetoValidation = () => {
      const vetoModeSel = form.querySelector("[data-veto-mode-select]");
      const vetoVenueSel = form.querySelector("[data-veto-venue-select]");
      const vetoStatus = form.querySelector("[data-veto-mappool-status]");
      if (!(vetoModeSel instanceof HTMLSelectElement)) return;
      const mode = vetoModeSel.value;
      const enabled = mode !== "none";
      if (vetoVenueSel instanceof HTMLSelectElement) {
        vetoVenueSel.disabled = !enabled;
        vetoVenueSel.classList.toggle("opacity-50", !enabled);
      }
      if (!enabled) {
        vetoModeSel.setCustomValidity("");
        if (vetoStatus instanceof HTMLElement) {
          vetoStatus.textContent = "Map veto disabled. Players may pick maps from the cup mappool normally.";
          vetoStatus.classList.remove("text-negative", "text-positive");
        }
        return;
      }
      const checkedCount = Array.from(form.querySelectorAll("[data-map-checkbox]")).filter(
        (cb) => cb instanceof HTMLInputElement && cb.checked,
      ).length;
      const required = computeMaxRequiredMaps();
      if (checkedCount < required) {
        const msg = `Map veto requires at least ${required} selected maps (${checkedCount} currently selected).`;
        vetoModeSel.setCustomValidity(msg);
        if (vetoStatus instanceof HTMLElement) {
          vetoStatus.textContent = msg;
          vetoStatus.classList.add("text-negative");
          vetoStatus.classList.remove("text-positive");
        }
      } else {
        vetoModeSel.setCustomValidity("");
        if (vetoStatus instanceof HTMLElement) {
          vetoStatus.textContent = `Mappool OK: ${checkedCount} maps selected (minimum ${required} required for configured series lengths).`;
          vetoStatus.classList.add("text-positive");
          vetoStatus.classList.remove("text-negative");
        }
      }
    };

    const syncCeremonialDmOptions = () => {
      const toggle = form.querySelector("[data-ceremonial-dm-toggle]");
      if (!(toggle instanceof HTMLInputElement)) return;
      const enabled = toggle.checked;
      const seedingCb = form.querySelector("[data-ceremonial-dm-seeding]");
      const seedingWrap = form.querySelector("[data-ceremonial-dm-seeding-wrap]");
      if (seedingCb instanceof HTMLInputElement) {
        seedingCb.disabled = !enabled;
        if (!enabled) seedingCb.checked = false;
      }
      if (seedingWrap instanceof HTMLElement) {
        seedingWrap.classList.toggle("opacity-50", !enabled);
      }
      form.querySelectorAll("[data-ceremonial-dm-field]").forEach((el) => {
        if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) {
          el.disabled = !enabled;
          el.classList.toggle("opacity-50", !enabled);
          if (!enabled && el.hasAttribute("data-ceremonial-dm-threshold")) {
            el.setCustomValidity("");
          }
        }
      });
    };

    const syncCeremonialDmThresholdValidity = () => {
      const thresholdInput = form.querySelector("[data-ceremonial-dm-threshold]");
      const maxPlayersInput = form.querySelector('input[name="maxPlayers"]');
      const toggle = form.querySelector("[data-ceremonial-dm-toggle]");
      if (!(thresholdInput instanceof HTMLInputElement)) return;
      if (toggle instanceof HTMLInputElement && !toggle.checked) {
        thresholdInput.setCustomValidity("");
        return;
      }
      const raw = thresholdInput.value.trim();
      if (!raw) {
        thresholdInput.setCustomValidity("");
        return;
      }
      const val = Number.parseInt(raw, 10);
      const maxVal =
        maxPlayersInput instanceof HTMLInputElement
          ? Number.parseInt(maxPlayersInput.value, 10)
          : NaN;
      if (Number.isFinite(val) && Number.isFinite(maxVal) && val >= maxVal) {
        thresholdInput.setCustomValidity(
          `Must be less than Max Players (${maxVal}).`,
        );
      } else {
        thresholdInput.setCustomValidity("");
      }
    };

    const syncFormatOptions = () => {
      const isDouble = getSelectedFormat() === "double_elim";
      const gfMode = getSelectedGfMode();
      const isUpperAdv = isDouble && gfMode === "upper_advantage";

      const gfOpt = form.querySelector("[data-option-gf-mode]");
      const thirdOpt = form.querySelector("[data-option-third-place]");
      if (gfOpt instanceof HTMLElement) {
        gfOpt.classList.toggle("opacity-50", !isDouble);
        gfOpt.querySelectorAll("input").forEach((inp) => {
          if (inp instanceof HTMLInputElement) inp.disabled = !isDouble;
        });
      }
      if (thirdOpt instanceof HTMLElement) {
        thirdOpt.classList.toggle("opacity-50", isDouble);
        const cb = thirdOpt.querySelector("input");
        if (cb instanceof HTMLInputElement) {
          cb.disabled = isDouble;
          if (isDouble) cb.checked = false;
        }
      }

      // Guard Grand Final Best-Of >= 3 when upper_advantage is selected
      const gfSelect = form.querySelector('select[name="bo_grandFinal"]');
      const defaultSelect = form.querySelector('select[name="defaultBestOf"]');
      const gfResetSelect = form.querySelector('select[name="bo_grandFinalReset"]');
      if (gfSelect instanceof HTMLSelectElement) {
        const bo1Opt = gfSelect.querySelector('option[value="1"]');
        if (bo1Opt instanceof HTMLOptionElement) {
          bo1Opt.disabled = isUpperAdv;
        }
        const defaultBo = defaultSelect instanceof HTMLSelectElement
          ? Number.parseInt(defaultSelect.value, 10)
          : 3;
        if (isUpperAdv) {
          if (gfSelect.value === "1" || (gfSelect.value === "default" && defaultBo < 3)) {
            gfSelect.value = "3";
          }
        }
      }
      if (gfResetSelect instanceof HTMLSelectElement) {
        gfResetSelect.disabled = isUpperAdv;
        gfResetSelect.classList.toggle("opacity-50", isUpperAdv);
      }

      syncVetoValidation();
    };

    form.querySelectorAll("[data-super-region-radio]").forEach((radio) => {
      radio.addEventListener("change", () => {
        syncRegions();
        const selected = form.querySelector("[data-super-region-radio]:checked");
        const activeSuper = selected instanceof HTMLInputElement ? selected.value : "eu";
        form
          .querySelectorAll(`[data-subregion-checkbox="${activeSuper}"]`)
          .forEach((cb) => {
            if (cb instanceof HTMLInputElement) cb.checked = true;
          });
      });
    });

    form.querySelectorAll("[data-cup-format-radio], [data-gf-mode-radio]").forEach((radio) => {
      radio.addEventListener("change", syncFormatOptions);
    });

    form.querySelectorAll('select[name="defaultBestOf"], select[name^="bo_"]').forEach((sel) => {
      sel.addEventListener("change", syncFormatOptions);
    });

    const dmToggle = form.querySelector("[data-ceremonial-dm-toggle]");
    if (dmToggle instanceof HTMLInputElement) {
      dmToggle.addEventListener("change", () => {
        syncCeremonialDmOptions();
        syncCeremonialDmThresholdValidity();
      });
    }

    const dmThresholdInput = form.querySelector("[data-ceremonial-dm-threshold]");
    const maxPlayersInput = form.querySelector('input[name="maxPlayers"]');
    if (dmThresholdInput instanceof HTMLInputElement) {
      dmThresholdInput.addEventListener("input", () => {
        dmThresholdInput.setCustomValidity("");
      });
      dmThresholdInput.addEventListener("blur", syncCeremonialDmThresholdValidity);
      dmThresholdInput.addEventListener("change", syncCeremonialDmThresholdValidity);
    }
    if (maxPlayersInput instanceof HTMLInputElement) {
      maxPlayersInput.addEventListener("change", syncCeremonialDmThresholdValidity);
    }

    const vetoModeSel = form.querySelector("[data-veto-mode-select]");
    if (vetoModeSel instanceof HTMLSelectElement) {
      vetoModeSel.addEventListener("change", syncVetoValidation);
    }

    form.querySelectorAll("[data-map-checkbox]").forEach((cb) => {
      cb.addEventListener("change", syncVetoValidation);
    });

    syncRegions();
    syncCeremonialDmOptions();
    syncCeremonialDmThresholdValidity();
    syncFormatOptions();

    const poolSelect = form.querySelector("[data-clone-pool-select]");
    const poolBtn = form.querySelector("[data-clone-pool-btn]");
    const poolStatus = form.querySelector("[data-clone-pool-status]");
    if (poolSelect instanceof HTMLSelectElement && poolBtn instanceof HTMLButtonElement) {
      poolBtn.addEventListener("click", () => {
        const opt = poolSelect.selectedOptions[0];
        const raw = opt?.getAttribute("data-pool-maps");
        if (!raw) return;
        let slugs = [];
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            slugs = parsed.map((s) => String(s).toLowerCase());
          }
        } catch {
          return;
        }
        const wanted = new Set(slugs);
        let applied = 0;
        form.querySelectorAll("[data-map-checkbox]").forEach((cb) => {
          if (!(cb instanceof HTMLInputElement)) return;
          const match = wanted.has(cb.value.toLowerCase());
          cb.checked = match;
          if (match) applied++;
        });
        if (poolStatus) {
          poolStatus.textContent = `Applied ${applied} map${applied === 1 ? "" : "s"}.`;
        }
        syncVetoValidation();
      });
    }
  });

  // 3b. Ceremonial DM Server Map Pickers (region-aware grouped options + quick filter)
  document.querySelectorAll("[data-dm-map-picker]").forEach((picker) => {
    const rawCatalog = picker.getAttribute("data-dm-map-catalog");
    const select = picker.querySelector("[data-dm-map-select]");
    const filterInput = picker.querySelector("[data-dm-map-filter]");
    const statusEl = picker.querySelector("[data-dm-map-status]");
    if (!rawCatalog || !(select instanceof HTMLSelectElement)) return;

    let catalog = null;
    try {
      catalog = JSON.parse(rawCatalog);
    } catch {
      return;
    }
    if (!catalog || typeof catalog !== "object") return;

    const firstOpt = select.options[0];
    const defaultOptionLabel = firstOpt ? firstOpt.textContent || "First map from cup mappool" : "First map from cup mappool";
    const staticRegionsRaw = picker.getAttribute("data-dm-map-static-regions");
    let staticRegions = null;
    if (staticRegionsRaw) {
      try {
        const parsed = JSON.parse(staticRegionsRaw);
        if (Array.isArray(parsed)) {
          staticRegions = parsed.map((r) => String(r));
        }
      } catch {
        staticRegions = null;
      }
    }

    const parentForm = picker.closest("[data-cup-settings-form]");

    const getActiveRegions = () => {
      if (staticRegions) return staticRegions;
      if (parentForm) {
        const checked = Array.from(
          parentForm.querySelectorAll("[data-subregion-checkbox]"),
        )
          .filter(
            (cb) =>
              cb instanceof HTMLInputElement && cb.checked && !cb.disabled,
          )
          .map((cb) => cb.value);
        if (checked.length > 0) return checked;
      }
      return Object.keys(catalog.regions || {});
    };

    const rebuildOptions = () => {
      const currentVal = select.value;
      const query =
        filterInput instanceof HTMLInputElement
          ? filterInput.value.trim().toLowerCase()
          : "";
      const regions = getActiveRegions();
      const regionMap = catalog.regions || {};
      let totalSynced = 0;
      const countsBySlug = new Map();

      for (const region of regions) {
        const bucket = regionMap[region];
        if (!bucket || typeof bucket !== "object") continue;
        totalSynced += Number(bucket.syncedServerCount || 0);
        const mapsObj = bucket.maps || {};
        for (const [slug, cnt] of Object.entries(mapsObj)) {
          countsBySlug.set(slug, (countsBySlug.get(slug) || 0) + Number(cnt || 0));
        }
      }

      const rankedList = Array.isArray(catalog.rankedMaps) ? catalog.rankedMaps : [];
      const rankedSlugs = new Set();
      const rankedOptions = [];
      for (const m of rankedList) {
        const slug = String(m.slug || "").toLowerCase();
        if (!slug) continue;
        rankedSlugs.add(slug);
        const displayName = String(m.displayName || slug);
        const installed = countsBySlug.get(slug) || 0;
        const badge =
          totalSynced > 0 && installed > 0 && installed < totalSynced
            ? ` (${installed}/${totalSynced} servers)`
            : "";
        const label = `${slug} — ${displayName}${badge}`;
        if (!query || label.toLowerCase().includes(query)) {
          rankedOptions.push({ slug, label });
        }
      }

      const stockList = Array.isArray(catalog.stockDmMaps) ? catalog.stockDmMaps : [];
      const stockDmSlugs = new Set();
      const stockDmOptions = [];
      for (const m of stockList) {
        const slug = String(m.slug || "").toLowerCase();
        if (!slug || rankedSlugs.has(slug)) continue;
        stockDmSlugs.add(slug);
        const displayName = String(m.displayName || slug);
        const installed = countsBySlug.get(slug) || 0;
        const badge =
          totalSynced > 0 && installed > 0 && installed < totalSynced
            ? ` (${installed}/${totalSynced} servers)`
            : "";
        const label = `${slug} — ${displayName}${badge}`;
        if (!query || label.toLowerCase().includes(query)) {
          stockDmOptions.push({ slug, label });
        }
      }

      const otherOptions = [];
      const otherSlugs = Array.from(countsBySlug.keys())
        .filter((s) => !rankedSlugs.has(s) && !stockDmSlugs.has(s))
        .sort((a, b) => a.localeCompare(b));
      for (const slug of otherSlugs) {
        const installed = countsBySlug.get(slug) || 0;
        const badge =
          totalSynced > 1 && installed < totalSynced
            ? ` (${installed}/${totalSynced} servers)`
            : "";
        const label = `${slug}${badge}`;
        if (!query || label.toLowerCase().includes(query)) {
          otherOptions.push({ slug, label });
        }
      }

      const nodes = [];
      const defOpt = document.createElement("option");
      defOpt.value = "";
      defOpt.textContent = defaultOptionLabel;
      nodes.push(defOpt);

      const allVisibleSlugs = new Set([
        ...rankedOptions.map((o) => o.slug),
        ...stockDmOptions.map((o) => o.slug),
        ...otherOptions.map((o) => o.slug),
      ]);
      if (currentVal && !allVisibleSlugs.has(currentVal)) {
        const keepOpt = document.createElement("option");
        keepOpt.value = currentVal;
        keepOpt.textContent = `${currentVal} (selected)`;
        nodes.push(keepOpt);
      }

      if (rankedOptions.length > 0) {
        const grp = document.createElement("optgroup");
        grp.label = "Ranked Pool";
        for (const item of rankedOptions) {
          const opt = document.createElement("option");
          opt.value = item.slug;
          opt.textContent = item.label;
          grp.append(opt);
        }
        nodes.push(grp);
      }

      if (stockDmOptions.length > 0) {
        const grp = document.createElement("optgroup");
        grp.label = "Stock DM Maps (wfdm)";
        for (const item of stockDmOptions) {
          const opt = document.createElement("option");
          opt.value = item.slug;
          opt.textContent = item.label;
          grp.append(opt);
        }
        nodes.push(grp);
      }

      if (otherOptions.length > 0) {
        const grp = document.createElement("optgroup");
        grp.label = "Other Server Maps";
        for (const item of otherOptions) {
          const opt = document.createElement("option");
          opt.value = item.slug;
          opt.textContent = item.label;
          grp.append(opt);
        }
        nodes.push(grp);
      }

      select.replaceChildren(...nodes);
      select.value = currentVal;

      if (statusEl instanceof HTMLElement) {
        const totalShown = rankedOptions.length + stockDmOptions.length + otherOptions.length;
        if (query) {
          statusEl.textContent = `${totalShown} matching map${totalShown === 1 ? "" : "s"} (${stockDmOptions.length} stock wfdm, ${otherOptions.length} extra server).`;
        } else if (otherOptions.length > 0) {
          statusEl.textContent = `${rankedOptions.length} ranked + ${stockDmOptions.length} stock wfdm + ${otherOptions.length} other server map${otherOptions.length === 1 ? "" : "s"} available.`;
        } else if (stockDmOptions.length > 0) {
          statusEl.textContent = `${rankedOptions.length} ranked + ${stockDmOptions.length} stock wfdm maps available.`;
        } else {
          statusEl.textContent =
            "Includes ranked maps, stock wfdm1–wfdm20 maps, and any extra regional server maps.";
        }
      }
    };

    if (filterInput instanceof HTMLInputElement) {
      filterInput.addEventListener("input", rebuildOptions);
    }
    if (parentForm && !staticRegions) {
      parentForm
        .querySelectorAll("[data-super-region-radio], [data-subregion-checkbox]")
        .forEach((el) => {
          el.addEventListener("change", rebuildOptions);
        });
    }

    rebuildOptions();
  });

  // 4. Manual Seeding Reorder List (pointer drag + moveBefore/before fallback + keyboard)
  const seedForm = document.querySelector("[data-seed-reorder-form]");
  const seedList = seedForm?.querySelector("[data-seed-list]");
  const seedInput = seedForm?.querySelector("[data-seed-order-input]");
  const seedLive = seedForm?.querySelector("[data-seed-live]");

  if (seedForm instanceof HTMLFormElement && seedList instanceof HTMLElement) {
    let liveTimer = 0;
    const announce = (text) => {
      if (!(seedLive instanceof HTMLElement)) return;
      window.clearTimeout(liveTimer);
      seedLive.textContent = "";
      liveTimer = window.setTimeout(() => {
        seedLive.textContent = text;
      }, 60);
    };

    const getItems = () => Array.from(seedList.querySelectorAll("[data-seed-item]"));

    const syncRanksAndInput = () => {
      const items = getItems();
      const ids = [];
      items.forEach((item, idx) => {
        const rank = item.querySelector("[data-seed-rank]");
        if (rank) rank.textContent = `#${idx + 1}`;
        const id = item.getAttribute("data-steam-id");
        if (id) ids.push(id);
        const upBtn = item.querySelector('[data-seed-move="up"]');
        const downBtn = item.querySelector('[data-seed-move="down"]');
        if (upBtn instanceof HTMLButtonElement) upBtn.disabled = idx === 0;
        if (downBtn instanceof HTMLButtonElement) downBtn.disabled = idx === items.length - 1;
      });
      if (seedInput instanceof HTMLInputElement) {
        seedInput.value = ids.join(",");
      }
    };

    const moveItemBefore = (item, referenceNode) => {
      if ("moveBefore" in Element.prototype && typeof seedList.moveBefore === "function") {
        seedList.moveBefore(item, referenceNode);
      } else if (referenceNode) {
        referenceNode.before(item);
      } else {
        seedList.append(item);
      }
    };

    const clearDropMarkers = () => {
      seedList.querySelectorAll("[data-drop-target]").forEach((el) => {
        el.removeAttribute("data-drop-target");
      });
    };

    syncRanksAndInput();

    // Explicit Move Up / Move Down buttons
    seedList.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const btn = target.closest("[data-seed-move]");
      if (!(btn instanceof HTMLButtonElement)) return;
      const item = btn.closest("[data-seed-item]");
      if (!(item instanceof HTMLElement)) return;
      const dir = btn.getAttribute("data-seed-move");
      const items = getItems();
      const idx = items.indexOf(item);
      if (idx === -1) return;

      if (dir === "up" && idx > 0) {
        moveItemBefore(item, items[idx - 1]);
        syncRanksAndInput();
        const nextBtn =
          idx - 1 === 0
            ? item.querySelector('[data-seed-move="down"]')
            : btn;
        if (nextBtn instanceof HTMLElement) nextBtn.focus({ preventScroll: true });
        announce(`${item.getAttribute("data-player-name") ?? "Player"} moved to seed ${idx}.`);
      } else if (dir === "down" && idx < items.length - 1) {
        const ref = items[idx + 2] ?? null;
        moveItemBefore(item, ref);
        syncRanksAndInput();
        const nextBtn =
          idx + 1 === items.length - 1
            ? item.querySelector('[data-seed-move="up"]')
            : btn;
        if (nextBtn instanceof HTMLElement) nextBtn.focus({ preventScroll: true });
        announce(`${item.getAttribute("data-player-name") ?? "Player"} moved to seed ${idx + 2}.`);
      }
    });

    // Pointer drag-and-drop on dedicated handle (strict CSP: class & data-drop-target only)
    let activeDrag = null;

    const finishDrag = (commit) => {
      if (!activeDrag) return;
      const { item, handle, pointerId, dropBefore } = activeDrag;
      activeDrag = null;
      document.documentElement.classList.remove("wf-seed-dragging");
      item.classList.remove("wf-seed-item-grabbed");
      clearDropMarkers();
      try {
        if (handle.hasPointerCapture(pointerId)) {
          handle.releasePointerCapture(pointerId);
        }
      } catch (err) {
        if (!(err instanceof DOMException)) throw err;
      }

      if (commit) {
        const ref = dropBefore === item.nextElementSibling ? null : dropBefore;
        if (dropBefore !== item.nextElementSibling) {
          moveItemBefore(item, ref);
          syncRanksAndInput();
          const newIdx = getItems().indexOf(item);
          if (newIdx >= 0) {
            announce(
              `${item.getAttribute("data-player-name") ?? "Player"} moved to seed ${newIdx + 1}.`,
            );
          }
        }
      }
    };

    const computeDropTarget = (clientY, draggedItem) => {
      const items = getItems().filter((el) => el !== draggedItem);
      for (const el of items) {
        const rect = el.getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) {
          return { ref: el, markerEl: el, side: "before" };
        }
      }
      const last = items[items.length - 1] ?? null;
      return { ref: null, markerEl: last, side: "after" };
    };

    seedList.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || activeDrag) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const handle = target.closest("[data-seed-handle]");
      if (!(handle instanceof HTMLElement)) return;
      const item = handle.closest("[data-seed-item]");
      if (!(item instanceof HTMLElement)) return;

      event.preventDefault();
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        // Ignore if capture is unsupported
      }
      document.documentElement.classList.add("wf-seed-dragging");
      item.classList.add("wf-seed-item-grabbed");
      activeDrag = {
        item,
        handle,
        pointerId: event.pointerId,
        dropBefore: item.nextElementSibling,
      };
    });

    document.addEventListener("pointermove", (event) => {
      if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
      const { ref, markerEl, side } = computeDropTarget(event.clientY, activeDrag.item);
      activeDrag.dropBefore = ref;
      clearDropMarkers();
      if (markerEl && ref !== activeDrag.item.nextElementSibling) {
        markerEl.setAttribute("data-drop-target", side);
      }
    });

    document.addEventListener("pointerup", (event) => {
      if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
      finishDrag(true);
    });

    document.addEventListener("pointercancel", (event) => {
      if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
      finishDrag(false);
    });

    // Keyboard Grab-Move-Drop mode on handle (Space/Enter grab, Arrows move, Esc cancel)
    let grabbed = null;
    const setHint = (item, text) => {
      const hint = item.querySelector("[data-seed-hint]");
      if (hint) hint.textContent = text;
    };

    const endGrab = (restore) => {
      if (!grabbed) return;
      const { item, handle, originalIndex } = grabbed;
      grabbed = null;
      handle.setAttribute("aria-pressed", "false");
      item.classList.remove("wf-seed-item-grabbed");
      setHint(item, "Space to reorder");
      if (restore) {
        const items = getItems().filter((el) => el !== item);
        moveItemBefore(item, items[originalIndex] ?? null);
        syncRanksAndInput();
        announce("Reorder cancelled.");
      }
    };

    seedList.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && activeDrag) {
        finishDrag(false);
        return;
      }
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.matches("[data-seed-handle]")) {
        return;
      }
      const item = target.closest("[data-seed-item]");
      if (!(item instanceof HTMLElement)) return;

      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        if (grabbed && grabbed.handle === target) {
          const pos = getItems().indexOf(item) + 1;
          endGrab(false);
          announce(`Dropped ${item.getAttribute("data-player-name") ?? "Player"} at seed ${pos}.`);
        } else {
          if (grabbed) endGrab(false);
          const originalIndex = getItems().indexOf(item);
          grabbed = { item, handle: target, originalIndex };
          target.setAttribute("aria-pressed", "true");
          item.classList.add("wf-seed-item-grabbed");
          setHint(item, "Arrows to move · Space to drop · Esc to cancel");
          announce(
            `Grabbed ${item.getAttribute("data-player-name") ?? "Player"} at seed ${originalIndex + 1}. Use up and down arrows to move, Space to drop, Escape to cancel.`,
          );
        }
        return;
      }

      if (!grabbed || grabbed.handle !== target) return;

      if (event.key === "Escape") {
        event.preventDefault();
        endGrab(true);
        target.focus({ preventScroll: true });
        return;
      }

      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const items = getItems();
        const idx = items.indexOf(item);
        if (event.key === "ArrowUp" && idx > 0) {
          moveItemBefore(item, items[idx - 1]);
          syncRanksAndInput();
          target.focus({ preventScroll: true });
          announce(`${item.getAttribute("data-player-name") ?? "Player"} moved to seed ${idx}.`);
        } else if (event.key === "ArrowDown" && idx < items.length - 1) {
          moveItemBefore(item, items[idx + 2] ?? null);
          syncRanksAndInput();
          target.focus({ preventScroll: true });
          announce(`${item.getAttribute("data-player-name") ?? "Player"} moved to seed ${idx + 2}.`);
        }
      }
    });

    seedForm.addEventListener("submit", () => {
      syncRanksAndInput();
    });
  }

  // 5. Live VOD progress polling on /competitions/[slug]/manage
  const manageRoot = document.querySelector("[data-comp-manage-root]");
  if (
    manageRoot instanceof HTMLElement &&
    manageRoot.getAttribute("data-has-active-vod") === "true"
  ) {
    const slug = manageRoot.getAttribute("data-manage-slug");
    if (slug) {
      const started = Date.now();
      const MAX_POLL_MS = 60 * 60 * 1000;
      const poll = async () => {
        if (Date.now() - started > MAX_POLL_MS) return;
        try {
          const resp = await fetch(`/competitions/${encodeURIComponent(slug)}/manage/vods`, {
            credentials: "same-origin",
            headers: { Accept: "application/json" },
          });
          if (resp.ok) {
            const data = await resp.json();
            const vods = Array.isArray(data?.vods) ? data.vods : [];
            let finished = false;
            for (const vod of vods) {
              const bar = document.querySelector(`[data-manage-vod-progress="${vod.id}"]`);
              if (bar instanceof HTMLProgressElement) {
                bar.value = Number(vod.progressPct) || 0;
              }
              const stage = document.querySelector(`[data-manage-vod-stage="${vod.id}"]`);
              if (stage) {
                stage.textContent = vod.stageText
                  ? `${vod.progressPct}% — ${vod.stageText}`
                  : `${vod.progressPct}%`;
              }
              const statusEl = document.querySelector(`[data-manage-vod-status="${vod.id}"]`);
              if (statusEl) {
                statusEl.textContent = String(vod.status);
              }
              if (
                bar &&
                (vod.status === "ready" || vod.status === "failed" || vod.status === "cancelled")
              ) {
                finished = true;
              }
            }
            if (finished) {
              window.location.reload();
              return;
            }
          }
        } catch {
          // Ignore transient polling failures
        }
        window.setTimeout(poll, 8000);
      };
      window.setTimeout(poll, 8000);
    }
  }

  // 6. Player search autocomplete & edit prefill on /admin/competitions
  const hostSearch = document.querySelector("[data-comp-player-search]");
  const hostResults = document.querySelector("[data-comp-player-results]");
  if (hostSearch instanceof HTMLInputElement && hostResults instanceof HTMLElement) {
    let timer = 0;
    hostSearch.addEventListener("input", () => {
      window.clearTimeout(timer);
      const q = hostSearch.value.trim();
      if (q.length < 2) {
        hostResults.replaceChildren();
        hostResults.hidden = true;
        return;
      }
      timer = window.setTimeout(async () => {
        try {
          const resp = await fetch(`/admin/competitions/players?q=${encodeURIComponent(q)}`, {
            credentials: "same-origin",
          });
          if (!resp.ok) return;
          const data = await resp.json();
          const items = Array.isArray(data?.items) ? data.items : [];
          hostResults.replaceChildren();
          if (items.length === 0) {
            hostResults.hidden = true;
            return;
          }
          for (const item of items) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className =
              "hover:bg-surface flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs";
            const left = document.createElement("span");
            left.className = "text-ink font-medium truncate";
            left.textContent = item.preferredNameClean || item.latestName || item.steamId;
            const right = document.createElement("span");
            right.className = "tabular-mono text-dim shrink-0";
            right.textContent = item.isHost ? `${item.steamId} [HOST]` : item.steamId;
            btn.append(left, right);
            btn.addEventListener("click", () => {
              const steamInput = document.getElementById("host-steam-id");
              if (steamInput instanceof HTMLInputElement) {
                steamInput.value = item.steamId;
                steamInput.focus();
              }
              hostSearch.value = `${left.textContent} (${item.steamId})`;
              hostResults.hidden = true;
            });
            hostResults.appendChild(btn);
          }
          hostResults.hidden = false;
        } catch {
          // Ignore transient fetch errors
        }
      }, 220);
    });
  }

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-prefill-host-steamid]");
    if (!(btn instanceof HTMLElement)) return;
    const steamId = btn.getAttribute("data-prefill-host-steamid") ?? "";
    const maxActive = btn.getAttribute("data-prefill-host-max") ?? "3";
    const isActive = btn.getAttribute("data-prefill-host-active") !== "false";
    const note = btn.getAttribute("data-prefill-host-note") ?? "";
    const steamInput = document.getElementById("host-steam-id");
    const maxInput = document.getElementById("host-max-active");
    const activeInput = document.getElementById("host-is-active");
    const noteInput = document.getElementById("host-note");
    if (steamInput instanceof HTMLInputElement) {
      steamInput.value = steamId;
      steamInput.focus();
      steamInput.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    if (maxInput instanceof HTMLInputElement) maxInput.value = maxActive;
    if (activeInput instanceof HTMLInputElement) activeInput.checked = isActive;
    if (noteInput instanceof HTMLInputElement) noteInput.value = note;
  });

  // 7. Reusable player-name autocomplete on /competitions/[slug]/manage (Co-Admins & Add Player)
  document.querySelectorAll("[data-manage-player-search]").forEach((input) => {
    if (!(input instanceof HTMLInputElement)) return;
    const searchUrl = input.getAttribute("data-search-url");
    const targetInputId = input.getAttribute("data-target-input");
    const resultsId = input.getAttribute("data-results-id");
    const statusId = input.getAttribute("data-status-id");
    if (!searchUrl || !targetInputId || !resultsId) return;

    const resultsEl = document.getElementById(resultsId);
    const statusEl = statusId ? document.getElementById(statusId) : null;
    if (!(resultsEl instanceof HTMLElement)) return;

    let timer = 0;
    let reqSeq = 0;
    let activeIdx = -1;
    let currentItems = [];

    const closeResults = () => {
      resultsEl.replaceChildren();
      resultsEl.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
      activeIdx = -1;
      currentItems = [];
    };

    const setActive = (nextIdx) => {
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
        opt.classList.toggle("bg-surface", selected);
        if (selected && opt.id) {
          input.setAttribute("aria-activedescendant", opt.id);
        }
      });
    };

    const chooseItem = (item) => {
      const targetInput = document.getElementById(targetInputId);
      if (targetInput instanceof HTMLInputElement) {
        targetInput.value = item.steamId;
        targetInput.focus();
      }
      const label = item.displayName || item.preferredNameClean || item.latestName || item.steamId;
      input.value = `${label} (${item.steamId})`;
      closeResults();
      if (statusEl instanceof HTMLElement) {
        statusEl.textContent = `Selected ${label}.`;
      }
    };

    input.addEventListener("input", () => {
      window.clearTimeout(timer);
      const q = input.value.trim();

      if (/^7656119\d{10}$/.test(q)) {
        const targetInput = document.getElementById(targetInputId);
        if (targetInput instanceof HTMLInputElement) {
          targetInput.value = q;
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
          const resp = await fetch(`${searchUrl}?q=${encodeURIComponent(q)}`, {
            credentials: "same-origin",
            headers: { Accept: "application/json" },
          });
          if (seq !== reqSeq || !resp.ok) return;
          const data = await resp.json();
          const items = Array.isArray(data?.items) ? data.items : [];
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
            btn.className =
              "hover:bg-surface flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs";

            const leftWrap = document.createElement("span");
            leftWrap.className = "min-w-0 truncate";
            const primary = document.createElement("span");
            primary.className = "text-ink font-medium";
            const displayName =
              item.displayName || item.preferredNameClean || item.latestName || item.steamId;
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
            right.textContent = item.steamId;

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
  });
})();
