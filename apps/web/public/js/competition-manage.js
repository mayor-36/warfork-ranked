/* global document, window, fetch, Element, HTMLElement, HTMLButtonElement, HTMLDialogElement, HTMLInputElement, HTMLOptionElement, HTMLProgressElement, HTMLSelectElement, HTMLFormElement, DOMException */
// Strict-CSP progressive enhancement for /competitions/manage and /competitions/[slug]/manage.
// Confirmations, copy feedback, and player comboboxes are handled globally by wf-confirm.js,
// wf-copy.js, and wf-combobox.js.
(() => {
  // 1. Pre-lock bracket <dialog> fallback when Invoker Commands are unavailable
  const prelockDialog = document.getElementById("prelock-bracket-dialog");
  if (prelockDialog instanceof HTMLDialogElement) {
    if (!("commandForElement" in HTMLButtonElement.prototype)) {
      document.querySelectorAll("[data-open-prelock-dialog]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!prelockDialog.open) prelockDialog.showModal();
        });
      });
    }
    prelockDialog.addEventListener("close", () => {
      prelockDialog.returnValue = "";
    });
  }

  // 2. Live local-time preview beneath UTC datetime-local inputs
  const localPreviewFormatter = (() => {
    try {
      return new Intl.DateTimeFormat(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
      });
    } catch {
      return null;
    }
  })();

  function updateDatetimePreview(input) {
    if (!(input instanceof HTMLInputElement)) return;
    const container = input.parentElement;
    const preview = container?.querySelector("[data-local-preview]");
    if (!(preview instanceof HTMLElement)) return;
    const val = input.value.trim();
    if (!val || !localPreviewFormatter) {
      preview.textContent = "";
      return;
    }
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(val) ? `${val}:00Z` : `${val}Z`;
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) {
      preview.textContent = "";
      return;
    }
    try {
      preview.textContent = `Your local time: ${localPreviewFormatter.format(dt)}`;
    } catch {
      preview.textContent = "";
    }
  }

  document
    .querySelectorAll('input[type="datetime-local"][data-utc-datetime-preview]')
    .forEach((input) => {
      updateDatetimePreview(input);
      input.addEventListener("input", () => updateDatetimePreview(input));
      input.addEventListener("change", () => updateDatetimePreview(input));
    });

  // 3. Auto-slug from title until manually edited (/competitions/manage)
  const titleInput = document.getElementById("cup-title");
  const slugInput = document.getElementById("cup-slug");
  if (titleInput instanceof HTMLInputElement && slugInput instanceof HTMLInputElement) {
    const slugifyTitle = (raw) =>
      raw
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);

    slugInput.addEventListener("input", () => {
      if (slugInput.value.trim() === "") {
        delete slugInput.dataset.manualSlug;
      } else {
        slugInput.dataset.manualSlug = "1";
      }
    });

    titleInput.addEventListener("input", () => {
      if (slugInput.dataset.manualSlug === "1") return;
      slugInput.value = slugifyTitle(titleInput.value);
    });
  }

  // 4. Create / Edit Cup form helpers: super-region filtering, format toggles, validation, clone mappool
  document.querySelectorAll("[data-cup-settings-form]").forEach((form) => {
    if (!(form instanceof HTMLFormElement)) return;

    const regionsErr = form.querySelector("[data-regions-error]");
    const mapsErr = form.querySelector("[data-maps-error]");

    const clearRegionError = () => {
      if (regionsErr instanceof HTMLElement) {
        regionsErr.textContent = "";
        regionsErr.hidden = true;
      }
    };

    const clearMapError = () => {
      if (mapsErr instanceof HTMLElement) {
        mapsErr.textContent = "";
        mapsErr.hidden = true;
      }
    };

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
      clearRegionError();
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
      if (!(sel instanceof HTMLSelectElement) || sel.disabled) return fallback;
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
              "bo_grandFinal",
            ]
          : [
              "bo_quarterFinals",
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
          vetoStatus.textContent =
            "Map veto disabled. Players may pick maps from the cup mappool normally.";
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

    const syncPlayerBounds = () => {
      const minInput = form.querySelector('input[name="minPlayers"]');
      const maxInput = form.querySelector('input[name="maxPlayers"]');
      if (!(minInput instanceof HTMLInputElement) || !(maxInput instanceof HTMLInputElement)) {
        return;
      }
      const minVal = Number.parseInt(minInput.value, 10);
      const maxVal = Number.parseInt(maxInput.value, 10);
      if (Number.isFinite(minVal) && Number.isFinite(maxVal) && minVal > maxVal) {
        minInput.setCustomValidity(`Min Players (${minVal}) cannot exceed Max Players (${maxVal}).`);
      } else {
        minInput.setCustomValidity("");
      }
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
        thresholdInput.setCustomValidity(`Must be less than Max Players (${maxVal}).`);
      } else {
        thresholdInput.setCustomValidity("");
      }
    };

    const syncFormatOptions = () => {
      const isDouble = getSelectedFormat() === "double_elim";
      const gfMode = getSelectedGfMode();
      const isUpperAdv = isDouble && gfMode === "upper_advantage";

      // Hide and disable DE-only / SE-only Best-Of rows based on selected bracket format
      form.querySelectorAll("[data-bo-stage]").forEach((wrap) => {
        if (!(wrap instanceof HTMLElement)) return;
        const scope = wrap.getAttribute("data-bo-scope");
        const shouldHide =
          (scope === "de" && !isDouble) || (scope === "se" && isDouble);
        wrap.hidden = shouldHide;
        const sel = wrap.querySelector("select");
        if (sel instanceof HTMLSelectElement) {
          sel.disabled = shouldHide;
        }
      });

      const gfOpt = form.querySelector("[data-option-gf-mode]");
      const thirdOpt = form.querySelector("[data-option-third-place]");
      if (gfOpt instanceof HTMLElement) {
        gfOpt.hidden = !isDouble;
        gfOpt.querySelectorAll("input").forEach((inp) => {
          if (inp instanceof HTMLInputElement) inp.disabled = !isDouble;
        });
      }
      if (thirdOpt instanceof HTMLElement) {
        thirdOpt.hidden = isDouble;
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
        const defaultBo =
          defaultSelect instanceof HTMLSelectElement
            ? Number.parseInt(defaultSelect.value, 10)
            : 3;
        if (isUpperAdv) {
          if (gfSelect.value === "1" || (gfSelect.value === "default" && defaultBo < 3)) {
            gfSelect.value = "3";
          }
        }
      }
      if (gfResetSelect instanceof HTMLSelectElement) {
        const hideReset = !isDouble || isUpperAdv;
        gfResetSelect.disabled = hideReset;
        gfResetSelect.classList.toggle("opacity-50", isUpperAdv);
      }

      syncVetoValidation();
    };

    form.querySelectorAll("[data-super-region-radio]").forEach((radio) => {
      radio.addEventListener("change", () => {
        syncRegions();
        const selected = form.querySelector("[data-super-region-radio]:checked");
        const activeSuper = selected instanceof HTMLInputElement ? selected.value : "eu";
        form.querySelectorAll(`[data-subregion-checkbox="${activeSuper}"]`).forEach((cb) => {
          if (cb instanceof HTMLInputElement) cb.checked = true;
        });
      });
    });

    form.querySelectorAll("[data-subregion-checkbox]").forEach((cb) => {
      cb.addEventListener("change", clearRegionError);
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
    const minPlayersInput = form.querySelector('input[name="minPlayers"]');
    const maxPlayersInput = form.querySelector('input[name="maxPlayers"]');
    if (minPlayersInput instanceof HTMLInputElement) {
      minPlayersInput.addEventListener("input", syncPlayerBounds);
      minPlayersInput.addEventListener("change", syncPlayerBounds);
    }
    if (maxPlayersInput instanceof HTMLInputElement) {
      maxPlayersInput.addEventListener("input", () => {
        syncPlayerBounds();
        syncCeremonialDmThresholdValidity();
      });
      maxPlayersInput.addEventListener("change", () => {
        syncPlayerBounds();
        syncCeremonialDmThresholdValidity();
      });
    }
    if (dmThresholdInput instanceof HTMLInputElement) {
      dmThresholdInput.addEventListener("input", () => {
        dmThresholdInput.setCustomValidity("");
      });
      dmThresholdInput.addEventListener("blur", syncCeremonialDmThresholdValidity);
      dmThresholdInput.addEventListener("change", syncCeremonialDmThresholdValidity);
    }

    const vetoModeSel = form.querySelector("[data-veto-mode-select]");
    if (vetoModeSel instanceof HTMLSelectElement) {
      vetoModeSel.addEventListener("change", syncVetoValidation);
    }

    form.querySelectorAll("[data-map-checkbox]").forEach((cb) => {
      cb.addEventListener("change", () => {
        clearMapError();
        syncVetoValidation();
      });
    });

    form.addEventListener("submit", (event) => {
      syncPlayerBounds();
      const regionBoxes = Array.from(form.querySelectorAll("[data-subregion-checkbox]")).filter(
        (cb) => cb instanceof HTMLInputElement && !cb.disabled,
      );
      if (regionBoxes.length > 0 && !regionBoxes.some((cb) => cb.checked)) {
        event.preventDefault();
        if (regionsErr instanceof HTMLElement) {
          regionsErr.textContent = "Select at least one sub-region.";
          regionsErr.hidden = false;
        }
        regionBoxes[0]?.focus();
        return;
      }

      const mapBoxes = Array.from(form.querySelectorAll("[data-map-checkbox]")).filter(
        (cb) => cb instanceof HTMLInputElement,
      );
      if (mapBoxes.length > 0 && !mapBoxes.some((cb) => cb.checked)) {
        event.preventDefault();
        if (mapsErr instanceof HTMLElement) {
          mapsErr.textContent = "Select at least one active Duel map.";
          mapsErr.hidden = false;
        }
        mapBoxes[0]?.focus();
      }
    });

    syncRegions();
    syncPlayerBounds();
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
        clearMapError();
        syncVetoValidation();
      });
    }
  });

  // 5. Ceremonial DM Server Map Pickers (region-aware grouped options + quick filter)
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
    const defaultOptionLabel = firstOpt
      ? firstOpt.textContent || "First map from cup mappool"
      : "First map from cup mappool";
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
        const checked = Array.from(parentForm.querySelectorAll("[data-subregion-checkbox]"))
          .filter((cb) => cb instanceof HTMLInputElement && cb.checked && !cb.disabled)
          .map((cb) => cb.value);
        if (checked.length > 0) return checked;
      }
      return Object.keys(catalog.regions || {});
    };

    const rebuildOptions = () => {
      const currentVal = select.value;
      const query =
        filterInput instanceof HTMLInputElement ? filterInput.value.trim().toLowerCase() : "";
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

  // 6. Manual Seeding Reorder List (sticky save bar, beforeunload guard, edge auto-scroll, keyboard & blur/Esc fixes)
  const seedForm = document.querySelector("[data-seed-reorder-form]");
  const seedList = seedForm?.querySelector("[data-seed-list]");
  const seedInput = seedForm?.querySelector("[data-seed-order-input]");
  const seedLive = seedForm?.querySelector("[data-seed-live]");
  const seedDirtyBadge = seedForm?.querySelector("[data-seed-dirty-badge]");
  const seedCleanLabel = seedForm?.querySelector("[data-seed-clean-label]");
  const seedResetBtn = seedForm?.querySelector("[data-seed-reset]");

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
    const initialChildren = Array.from(seedList.children);
    let initialOrder = "";
    let isDirty = false;
    let isSubmitting = false;

    const updateDirtyState = (currentOrder) => {
      if (!initialOrder) return;
      isDirty = currentOrder !== initialOrder;
      if (seedDirtyBadge instanceof HTMLElement) seedDirtyBadge.hidden = !isDirty;
      if (seedCleanLabel instanceof HTMLElement) seedCleanLabel.hidden = isDirty;
      if (seedResetBtn instanceof HTMLElement) seedResetBtn.hidden = !isDirty;
    };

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
      const orderStr = ids.join(",");
      if (seedInput instanceof HTMLInputElement) {
        seedInput.value = orderStr;
      }
      updateDirtyState(orderStr);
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
    initialOrder = seedInput instanceof HTMLInputElement ? seedInput.value : "";
    updateDirtyState(initialOrder);

    window.addEventListener("beforeunload", (event) => {
      if (isDirty && !isSubmitting) {
        event.preventDefault();
      }
    });

    if (seedResetBtn instanceof HTMLButtonElement) {
      seedResetBtn.addEventListener("click", () => {
        seedList.replaceChildren(...initialChildren);
        syncRanksAndInput();
        announce("Manual seed order reset.");
      });
    }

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
        const nextBtn = idx - 1 === 0 ? item.querySelector('[data-seed-move="down"]') : btn;
        if (nextBtn instanceof HTMLElement) nextBtn.focus({ preventScroll: true });
        announce(`${item.getAttribute("data-player-name") ?? "Player"} moved to seed ${idx}.`);
      } else if (dir === "down" && idx < items.length - 1) {
        const ref = items[idx + 2] ?? null;
        moveItemBefore(item, ref);
        syncRanksAndInput();
        const nextBtn =
          idx + 1 === items.length - 1 ? item.querySelector('[data-seed-move="up"]') : btn;
        if (nextBtn instanceof HTMLElement) nextBtn.focus({ preventScroll: true });
        announce(`${item.getAttribute("data-player-name") ?? "Player"} moved to seed ${idx + 2}.`);
      }
    });

    // Pointer drag-and-drop with requestAnimationFrame edge auto-scroll
    let activeDrag = null;
    let dragRafId = 0;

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

    const updateDragDropMarker = () => {
      if (!activeDrag) return;
      const { ref, markerEl, side } = computeDropTarget(
        activeDrag.lastClientY,
        activeDrag.item,
      );
      activeDrag.dropBefore = ref;
      clearDropMarkers();
      if (markerEl && ref !== activeDrag.item.nextElementSibling) {
        markerEl.setAttribute("data-drop-target", side);
      }
    };

    const runEdgeAutoScroll = () => {
      if (!activeDrag) {
        dragRafId = 0;
        return;
      }
      const y = activeDrag.lastClientY;
      const threshold = 48;
      const vh = window.innerHeight;
      let delta = 0;
      if (y < threshold) {
        delta = -Math.max(2, Math.ceil((threshold - y) / 4));
      } else if (y > vh - threshold) {
        delta = Math.max(2, Math.ceil((y - (vh - threshold)) / 4));
      }
      if (delta !== 0) {
        window.scrollBy(0, delta);
        updateDragDropMarker();
      }
      dragRafId = window.requestAnimationFrame(runEdgeAutoScroll);
    };

    const finishDrag = (commit) => {
      if (!activeDrag) return;
      const { item, handle, pointerId, dropBefore } = activeDrag;
      activeDrag = null;
      if (dragRafId) {
        window.cancelAnimationFrame(dragRafId);
        dragRafId = 0;
      }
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
        lastClientY: event.clientY,
        dropBefore: item.nextElementSibling,
      };
      if (!dragRafId) {
        dragRafId = window.requestAnimationFrame(runEdgeAutoScroll);
      }
    });

    document.addEventListener("pointermove", (event) => {
      if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
      activeDrag.lastClientY = event.clientY;
      updateDragDropMarker();
    });

    document.addEventListener("pointerup", (event) => {
      if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
      finishDrag(true);
    });

    document.addEventListener("pointercancel", (event) => {
      if (!activeDrag || event.pointerId !== activeDrag.pointerId) return;
      finishDrag(false);
    });

    // Keyboard Grab-Move-Drop mode on handle (Space/Enter grab, Arrows move, Esc cancel, focusout cleanup)
    let grabbed = null;
    let isProgrammaticMove = false;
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

    seedList.addEventListener("focusout", (event) => {
      if (isProgrammaticMove || !grabbed) return;
      if (event.relatedTarget !== grabbed.handle) {
        endGrab(false);
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (activeDrag) {
        event.preventDefault();
        finishDrag(false);
        return;
      }
      if (grabbed) {
        event.preventDefault();
        const handle = grabbed.handle;
        endGrab(true);
        handle.focus({ preventScroll: true });
      }
    });

    seedList.addEventListener("keydown", (event) => {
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

      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const items = getItems();
        const idx = items.indexOf(item);
        if (event.key === "ArrowUp" && idx > 0) {
          try {
            isProgrammaticMove = true;
            moveItemBefore(item, items[idx - 1]);
            syncRanksAndInput();
            target.focus({ preventScroll: true });
          } finally {
            isProgrammaticMove = false;
          }
          announce(`${item.getAttribute("data-player-name") ?? "Player"} moved to seed ${idx}.`);
        } else if (event.key === "ArrowDown" && idx < items.length - 1) {
          try {
            isProgrammaticMove = true;
            moveItemBefore(item, items[idx + 2] ?? null);
            syncRanksAndInput();
            target.focus({ preventScroll: true });
          } finally {
            isProgrammaticMove = false;
          }
          announce(`${item.getAttribute("data-player-name") ?? "Player"} moved to seed ${idx + 2}.`);
        }
      }
    });

    seedForm.addEventListener("submit", () => {
      isSubmitting = true;
      syncRanksAndInput();
    });
  }

  // 7. Tab 3 Matches & Overrides: filter, expand/collapse all, and mappool "Other..." select
  const matchesRoot = document.querySelector("[data-manage-matches-root]");
  if (matchesRoot instanceof HTMLElement) {
    const searchInput = matchesRoot.querySelector("[data-manage-match-search]");
    const statusSelect = matchesRoot.querySelector("[data-manage-match-status]");
    const expandAllBtn = matchesRoot.querySelector("[data-manage-expand-all]");
    const collapseAllBtn = matchesRoot.querySelector("[data-manage-collapse-all]");
    const countEl = matchesRoot.querySelector("[data-manage-match-count]");
    const emptyEl = matchesRoot.querySelector("[data-manage-matches-empty]");
    const cards = Array.from(matchesRoot.querySelectorAll("[data-manage-match-card]"));
    const roundGroups = Array.from(matchesRoot.querySelectorAll("[data-manage-round-group]"));
    const sectionGroups = Array.from(matchesRoot.querySelectorAll("[data-manage-section-group]"));

    const applyMatchFilters = () => {
      const q = searchInput instanceof HTMLInputElement ? searchInput.value.trim().toLowerCase() : "";
      const st = statusSelect instanceof HTMLSelectElement ? statusSelect.value.trim().toLowerCase() : "";
      let visible = 0;

      for (const card of cards) {
        if (!(card instanceof HTMLElement)) continue;
        const cardStatus = (card.getAttribute("data-match-status") || "").toLowerCase();
        const cardText = (card.getAttribute("data-match-search-text") || "").toLowerCase();
        const matches = (q === "" || cardText.includes(q)) && (st === "" || cardStatus === st);
        card.hidden = !matches;
        if (matches) visible++;
      }

      for (const rg of roundGroups) {
        if (!(rg instanceof HTMLElement)) continue;
        const hasVisible = Array.from(rg.querySelectorAll("[data-manage-match-card]")).some(
          (c) => c instanceof HTMLElement && !c.hidden,
        );
        rg.hidden = !hasVisible;
      }

      for (const sg of sectionGroups) {
        if (!(sg instanceof HTMLElement)) continue;
        const hasVisible = Array.from(sg.querySelectorAll("[data-manage-match-card]")).some(
          (c) => c instanceof HTMLElement && !c.hidden,
        );
        sg.hidden = !hasVisible;
      }

      if (countEl instanceof HTMLElement) {
        countEl.textContent = `${visible} match${visible === 1 ? "" : "es"}`;
      }
      if (emptyEl instanceof HTMLElement) {
        emptyEl.hidden = visible !== 0;
      }
    };

    if (searchInput instanceof HTMLInputElement) {
      searchInput.addEventListener("input", applyMatchFilters);
    }
    if (statusSelect instanceof HTMLSelectElement) {
      statusSelect.addEventListener("change", applyMatchFilters);
    }
    if (expandAllBtn instanceof HTMLButtonElement) {
      expandAllBtn.addEventListener("click", () => {
        for (const card of cards) {
          if (card instanceof HTMLElement && !card.hidden) {
            card.open = true;
          }
        }
      });
    }
    if (collapseAllBtn instanceof HTMLButtonElement) {
      collapseAllBtn.addEventListener("click", () => {
        for (const card of cards) {
          if (card instanceof HTMLElement) {
            card.open = false;
          }
        }
      });
    }

    matchesRoot.querySelectorAll("[data-map-select-group]").forEach((group) => {
      if (!(group instanceof HTMLElement)) return;
      const fieldName = group.getAttribute("data-map-field-name");
      const sel = group.querySelector("[data-map-select]");
      const otherInput = group.querySelector("[data-map-other-input]");
      if (!fieldName || !(sel instanceof HTMLSelectElement) || !(otherInput instanceof HTMLInputElement)) {
        return;
      }
      sel.addEventListener("change", () => {
        if (sel.value === "__other__") {
          sel.removeAttribute("name");
          otherInput.name = fieldName;
          otherInput.hidden = false;
          otherInput.focus();
        } else {
          otherInput.removeAttribute("name");
          otherInput.hidden = true;
          sel.name = fieldName;
        }
      });
    });
  }

  // 8. Tab 4 VOD Manager: dynamic #vod-pov player names + non-destructive VOD polling with 429 backoff
  const vodMatchSelect = document.getElementById("vod-match");
  const vodPovSelect = document.getElementById("vod-pov");
  if (vodMatchSelect instanceof HTMLSelectElement && vodPovSelect instanceof HTMLSelectElement) {
    const syncVodPovLabels = () => {
      const selected = vodMatchSelect.selectedOptions[0];
      if (!selected) return;
      const p1Name = selected.getAttribute("data-p1-name") || "Player 1";
      const p2Name = selected.getAttribute("data-p2-name") || "Player 2";
      const p1Opt = vodPovSelect.querySelector('option[value="player1"]');
      const p2Opt = vodPovSelect.querySelector('option[value="player2"]');
      if (p1Opt instanceof HTMLOptionElement) p1Opt.textContent = `${p1Name} POV`;
      if (p2Opt instanceof HTMLOptionElement) p2Opt.textContent = `${p2Name} POV`;
    };
    syncVodPovLabels();
    vodMatchSelect.addEventListener("change", syncVodPovLabels);
  }

  const manageRoot = document.querySelector("[data-comp-manage-root]");
  const vodBanner = document.querySelector("[data-manage-vod-banner]");
  const vodRefreshBtn = document.querySelector("[data-manage-vod-refresh]");
  if (vodRefreshBtn instanceof HTMLButtonElement) {
    vodRefreshBtn.addEventListener("click", () => window.location.reload());
  }

  const VOD_STATUS_LABELS = {
    queued: "Queued",
    rendering: "Rendering",
    ready: "Ready",
    failed: "Failed",
    expired: "Expired",
    cancelled: "Cancelled",
  };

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
        let delayMs = 8000;
        try {
          const resp = await fetch(`/competitions/${encodeURIComponent(slug)}/manage/vods`, {
            credentials: "same-origin",
            headers: { Accept: "application/json" },
          });
          if (resp.status === 404) return;
          if (resp.status === 429) {
            const retryAfter = Number.parseInt(resp.headers.get("Retry-After") ?? "", 10);
            delayMs =
              Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(60_000, retryAfter * 1000)
                : 20_000;
          } else if (resp.ok) {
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
                const rawStatus = String(vod.status || "");
                statusEl.textContent = VOD_STATUS_LABELS[rawStatus] || rawStatus;
              }
              if (
                bar &&
                (vod.status === "ready" || vod.status === "failed" || vod.status === "cancelled")
              ) {
                finished = true;
              }
            }
            if (finished) {
              if (vodBanner instanceof HTMLElement) {
                vodBanner.hidden = false;
              }
              return;
            }
          }
        } catch {
          // Ignore transient polling failures
        }
        window.setTimeout(poll, delayMs);
      };
      window.setTimeout(poll, 8000);
    }
  }
})();
