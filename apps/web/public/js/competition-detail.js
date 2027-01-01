/* global document, window, fetch, CustomEvent, Element, HTMLElement, HTMLButtonElement, HTMLDialogElement, HTMLInputElement, HTMLProgressElement, HTMLSelectElement, HTMLTemplateElement, ResizeObserver */
// Strict-CSP progressive enhancement for /competitions/[slug] (tabs, bracket pan/zoom,
// native <dialog> match details, history filtering, and non-destructive live polling).
(() => {
  const root = document.querySelector("[data-competition-detail-root]");
  if (!(root instanceof HTMLElement)) return;

  // --- 1. Responsive Accessible Tabs ---
  let selectTabFn = null;
  const tabContainer = root.querySelector("[data-comp-tabs]");
  if (tabContainer instanceof HTMLElement) {
    const tablist = tabContainer.querySelector('[role="tablist"], [focusgroup*="tablist"]');
    const tabs = Array.from(tabContainer.querySelectorAll("[data-tab-key]"));
    const panels = Array.from(tabContainer.querySelectorAll("[data-tab-panel]"));
    let updateTabScrollControls = () => {};

    const selectTab = (key, options = {}) => {
      let selectedTab = null;
      for (const tab of tabs) {
        const isSelected = tab.getAttribute("data-tab-key") === key;
        tab.setAttribute("aria-selected", String(isSelected));
        tab.toggleAttribute("focusgroupstart", isSelected);
        tab.setAttribute("tabindex", isSelected ? "0" : "-1");
        if (isSelected) selectedTab = tab;
      }
      for (const panel of panels) {
        const isSelected = panel.getAttribute("data-tab-panel") === key;
        if (isSelected) {
          panel.removeAttribute("hidden");
          panel.setAttribute("tabindex", "0");
        } else {
          panel.hidden = "until-found";
          panel.removeAttribute("tabindex");
        }
      }
      if (selectedTab && options.focus) {
        selectedTab.focus();
      }
      if (selectedTab) {
        if (typeof window.wfScrollIntoView === "function") {
          window.wfScrollIntoView(selectedTab, { block: "nearest", inline: "nearest" });
        } else if (typeof selectedTab.scrollIntoView === "function") {
          selectedTab.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
        if (typeof window.requestAnimationFrame === "function") {
          window.requestAnimationFrame(updateTabScrollControls);
        } else {
          updateTabScrollControls();
        }
      }
      if (options.updateHash && window.history && window.history.replaceState) {
        window.history.replaceState(null, "", `#${encodeURIComponent(key)}`);
      }
    };
    selectTabFn = selectTab;

    tabs.forEach((tab, idx) => {
      tab.addEventListener("click", () => {
        const key = tab.getAttribute("data-tab-key");
        if (key) selectTab(key, { updateHash: true });
      });
      tab.addEventListener("keydown", (event) => {
        if (
          event.key !== "ArrowRight" &&
          event.key !== "ArrowLeft" &&
          event.key !== "Home" &&
          event.key !== "End"
        ) {
          return;
        }
        event.preventDefault();
        let nextIdx = idx;
        if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
        else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (event.key === "Home") nextIdx = 0;
        else if (event.key === "End") nextIdx = tabs.length - 1;
        const nextKey = tabs[nextIdx]?.getAttribute("data-tab-key");
        if (nextKey) selectTab(nextKey, { focus: true, updateHash: true });
      });
    });

    panels.forEach((panel) => {
      panel.addEventListener("beforematch", () => {
        const key = panel.getAttribute("data-tab-panel");
        if (key) selectTab(key, { updateHash: true });
      });
    });

    if (tablist instanceof HTMLElement) {
      tablist.setAttribute("role", "tablist");
      tabs.forEach((t) => t.setAttribute("role", "tab"));

      const prevBtn = tabContainer.querySelector('[data-tablist-scroll="prev"]');
      const nextBtn = tabContainer.querySelector('[data-tablist-scroll="next"]');

      updateTabScrollControls = () => {
        const parentEl = tablist.parentElement;
        const availableWidth =
          parentEl instanceof HTMLElement && parentEl.clientWidth > 0
            ? parentEl.clientWidth
            : tablist.clientWidth;
        const overflows = tablist.scrollWidth > availableWidth + 1;

        if (prevBtn instanceof HTMLButtonElement) {
          prevBtn.hidden = !overflows;
        }
        if (nextBtn instanceof HTMLButtonElement) {
          nextBtn.hidden = !overflows;
        }

        if (!overflows) {
          if (prevBtn instanceof HTMLButtonElement) prevBtn.disabled = true;
          if (nextBtn instanceof HTMLButtonElement) nextBtn.disabled = true;
          return;
        }

        const maxScroll = Math.max(0, tablist.scrollWidth - tablist.clientWidth);
        if (prevBtn instanceof HTMLButtonElement) {
          prevBtn.disabled = tablist.scrollLeft <= 1;
        }
        if (nextBtn instanceof HTMLButtonElement) {
          nextBtn.disabled = tablist.scrollLeft >= maxScroll - 1;
        }
      };

      const scrollStep = () => Math.max(160, Math.round(tablist.clientWidth * 0.75));
      tabContainer.querySelectorAll("[data-tablist-scroll]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const dir = btn.getAttribute("data-tablist-scroll") === "prev" ? -1 : 1;
          const behavior =
            typeof window.wfReducedMotion === "function" && window.wfReducedMotion()
              ? "auto"
              : "smooth";
          const maxScroll = Math.max(0, tablist.scrollWidth - tablist.clientWidth);
          const targetLeft = Math.max(
            0,
            Math.min(maxScroll, Math.round(tablist.scrollLeft + dir * scrollStep())),
          );
          if (typeof tablist.scrollTo === "function") {
            tablist.scrollTo({ left: targetLeft, behavior });
          } else {
            tablist.scrollLeft = targetLeft;
          }
          updateTabScrollControls();
        });
      });

      tablist.addEventListener("scroll", updateTabScrollControls, { passive: true });
      const observeTarget =
        tablist.parentElement instanceof HTMLElement ? tablist.parentElement : tablist;
      if (typeof ResizeObserver === "function") {
        const ro = new ResizeObserver(updateTabScrollControls);
        ro.observe(observeTarget);
      } else {
        window.addEventListener("resize", updateTabScrollControls);
      }
      if (document.fonts && typeof document.fonts.ready?.then === "function") {
        document.fonts.ready.then(updateTabScrollControls).catch(() => {});
      }
      updateTabScrollControls();
    }

    const hashKey = window.location.hash.replace(/^#/, "").trim();
    if (hashKey && tabs.some((t) => t.getAttribute("data-tab-key") === hashKey)) {
      selectTab(hashKey);
    }
  }

  // --- 2. Interactive Bracket Pan & Zoom ---
  const ZOOM_LEVELS = [50, 65, 75, 85, 100, 115, 125, 150];
  let zoomIndex = ZOOM_LEVELS.indexOf(100);
  const viewport = root.querySelector("[data-bracket-viewport]");
  const canvas = root.querySelector("[data-bracket-canvas]");
  const zoomReadout = root.querySelector("[data-bracket-zoom-label]");
  const zoomOutBtn = root.querySelector('[data-bracket-zoom-action="out"]');
  const zoomInBtn = root.querySelector('[data-bracket-zoom-action="in"]');

  function applyZoom(nextIdx) {
    if (!(canvas instanceof HTMLElement)) return;
    zoomIndex = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, nextIdx));
    const pct = ZOOM_LEVELS[zoomIndex];
    canvas.setAttribute("data-zoom", String(pct));
    if (zoomReadout) zoomReadout.textContent = `${pct}%`;
    if (zoomOutBtn instanceof HTMLButtonElement) {
      zoomOutBtn.disabled = zoomIndex === 0;
    }
    if (zoomInBtn instanceof HTMLButtonElement) {
      zoomInBtn.disabled = zoomIndex === ZOOM_LEVELS.length - 1;
    }
  }

  applyZoom(zoomIndex);

  root.querySelectorAll("[data-bracket-zoom-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = btn.getAttribute("data-bracket-zoom-action");
      if (action === "in") applyZoom(zoomIndex + 1);
      else if (action === "out") applyZoom(zoomIndex - 1);
      else if (action === "reset") {
        applyZoom(ZOOM_LEVELS.indexOf(100));
        if (viewport instanceof HTMLElement) {
          const behavior =
            typeof window.wfReducedMotion === "function" && window.wfReducedMotion()
              ? "auto"
              : "smooth";
          viewport.scrollTo({ left: 0, top: 0, behavior });
        }
      }
    });
  });

  root.querySelectorAll("[data-bracket-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sectionKey = btn.getAttribute("data-bracket-jump");
      if (!sectionKey || !(viewport instanceof HTMLElement)) return;
      const target = viewport.querySelector(`[data-bracket-section="${sectionKey}"]`);
      if (target instanceof HTMLElement) {
        if (typeof window.wfScrollIntoView === "function") {
          window.wfScrollIntoView(target, { block: "nearest", inline: "start" });
        } else {
          target.scrollIntoView({ block: "nearest", inline: "start" });
        }
      }
    });
  });

  root.querySelectorAll("[data-bracket-jump-match]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const matchKey = btn.getAttribute("data-bracket-jump-match");
      if (!matchKey) return;
      if (typeof selectTabFn === "function") {
        selectTabFn("bracket", { updateHash: true });
      }
      if (!(viewport instanceof HTMLElement)) return;
      const matchBtn = viewport.querySelector(`[data-match-open="${matchKey}"]`);
      if (matchBtn instanceof HTMLElement) {
        window.requestAnimationFrame(() => {
          if (typeof window.wfScrollIntoView === "function") {
            window.wfScrollIntoView(matchBtn, { block: "center", inline: "center" });
          } else {
            matchBtn.scrollIntoView({ block: "center", inline: "center" });
          }
          matchBtn.focus({ preventScroll: true });
        });
      }
    });
  });

  if (viewport instanceof HTMLElement) {
    let dragging = false;
    let pointerDown = false;
    let startX = 0;
    let startY = 0;
    let scrollLeft = 0;
    let scrollTop = 0;
    let suppressClick = false;

    viewport.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "mouse" || event.button !== 0) return;
      pointerDown = true;
      dragging = false;
      startX = event.clientX;
      startY = event.clientY;
      scrollLeft = viewport.scrollLeft;
      scrollTop = viewport.scrollTop;
    });

    viewport.addEventListener("pointermove", (event) => {
      if (!pointerDown || event.pointerType !== "mouse") return;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (!dragging && Math.hypot(dx, dy) > 5) {
        dragging = true;
        suppressClick = true;
        viewport.classList.add("wf-bracket-dragging");
      }
      if (dragging) {
        viewport.scrollLeft = scrollLeft - dx;
        viewport.scrollTop = scrollTop - dy;
      }
    });

    const stopDrag = () => {
      pointerDown = false;
      if (dragging) {
        dragging = false;
        viewport.classList.remove("wf-bracket-dragging");
        window.setTimeout(() => {
          suppressClick = false;
        }, 50);
      }
    };

    viewport.addEventListener("pointerup", stopDrag);
    viewport.addEventListener("pointercancel", stopDrag);
    viewport.addEventListener("pointerleave", stopDrag);

    viewport.addEventListener(
      "click",
      (event) => {
        if (suppressClick) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      true,
    );

    viewport.addEventListener(
      "wheel",
      (event) => {
        if (!(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        applyZoom(event.deltaY < 0 ? zoomIndex + 1 : zoomIndex - 1);
      },
      { passive: false },
    );

    viewport.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.matches("input, textarea, select")
      ) {
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        applyZoom(zoomIndex + 1);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        applyZoom(zoomIndex - 1);
      } else if (event.key === "0") {
        event.preventDefault();
        applyZoom(ZOOM_LEVELS.indexOf(100));
        const behavior =
          typeof window.wfReducedMotion === "function" && window.wfReducedMotion()
            ? "auto"
            : "smooth";
        viewport.scrollTo({ left: 0, top: 0, behavior });
      }
    });
  }

  // --- 3. Match Detail Native <dialog> ---
  const dialog = document.getElementById("cup-match-dialog");
  const dialogTitle = document.getElementById("cup-match-dialog-title");
  const dialogBody = document.getElementById("cup-match-dialog-body");

  if (dialog instanceof HTMLDialogElement && dialogBody instanceof HTMLElement) {
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isOutside = (event) => {
        const rect = dialog.getBoundingClientRect();
        return (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        );
      };
      dialog.addEventListener("pointerdown", (event) => {
        pressedOutside = isOutside(event);
      });
      dialog.addEventListener("pointerup", (event) => {
        if (pressedOutside && isOutside(event)) {
          dialog.close();
        }
      });
    }

    dialog.addEventListener("close", () => {
      dialog.returnValue = "";
      dialogBody.querySelectorAll("video").forEach((videoEl) => {
        try {
          videoEl.pause();
        } catch {
          // Ignore pause errors
        }
      });
      dialogBody.replaceChildren();
    });

    root.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const trigger = target.closest("[data-match-open]");
      if (!(trigger instanceof HTMLElement)) return;
      const matchKey = trigger.getAttribute("data-match-open");
      if (!matchKey) return;
      const tpl = document.getElementById(`cup-match-tpl-${matchKey}`);
      if (!(tpl instanceof HTMLTemplateElement)) return;

      const stage = trigger.getAttribute("data-match-stage") || matchKey;
      if (dialogTitle) {
        dialogTitle.textContent = `${stage} (${matchKey})`;
      }
      dialogBody.replaceChildren(tpl.content.cloneNode(true));
      dialogBody.dispatchEvent(new CustomEvent("wf:format-times", { bubbles: true }));
      if (!dialog.open) {
        dialog.showModal();
      }
    });
  }

  // --- 4. Match History Client-Side Filtering ---
  const historySearch = root.querySelector("[data-history-search]");
  const historyMap = root.querySelector("[data-history-map]");
  const historySource = root.querySelector("[data-history-source]");
  const historyCount = root.querySelector("[data-history-count]");
  const historyRows = Array.from(root.querySelectorAll("tr[data-history-row]"));
  const historyEmpty = root.querySelector("[data-history-empty]");

  function applyHistoryFilters() {
    if (historyRows.length === 0) return;
    const q = historySearch instanceof HTMLInputElement ? historySearch.value.trim().toLowerCase() : "";
    const mapVal = historyMap instanceof HTMLSelectElement ? historyMap.value.trim().toLowerCase() : "";
    const srcVal = historySource instanceof HTMLSelectElement ? historySource.value.trim().toLowerCase() : "";

    let visible = 0;
    for (const row of historyRows) {
      const text = (row.getAttribute("data-history-text") || "").toLowerCase();
      const rowMap = (row.getAttribute("data-history-map-val") || "").toLowerCase();
      const rowSrc = (row.getAttribute("data-history-source-val") || "").toLowerCase();

      const matches =
        (q === "" || text.includes(q)) &&
        (mapVal === "" || rowMap === mapVal) &&
        (srcVal === "" || rowSrc === srcVal);

      row.hidden = !matches;
      if (matches) visible++;
    }
    if (historyCount) {
      historyCount.textContent = `${visible} game${visible === 1 ? "" : "s"}`;
    }
    if (historyEmpty instanceof HTMLElement) {
      historyEmpty.hidden = visible !== 0;
    }
  }

  if (historySearch) historySearch.addEventListener("input", applyHistoryFilters);
  if (historyMap) historyMap.addEventListener("change", applyHistoryFilters);
  if (historySource) historySource.addEventListener("change", applyHistoryFilters);

  // --- 5. Non-Destructive Live Bracket & VOD Progress Polling ---
  const pollSlug = root.getAttribute("data-poll-slug");
  const initialStatus = root.getAttribute("data-comp-status") || "";
  const initialHasActiveVod = root.getAttribute("data-has-active-vod") === "true";
  const initialSignature = root.getAttribute("data-bracket-sig") || "";
  const updateBanner = root.querySelector("[data-live-update-banner]");
  const updateBannerText = root.querySelector("[data-live-update-text]");
  const refreshBtn = root.querySelector("[data-live-refresh-btn]");

  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      window.location.reload();
    });
  }

  function showLiveBanner(message) {
    if (!(updateBanner instanceof HTMLElement)) return;
    if (updateBannerText instanceof HTMLElement && message) {
      updateBannerText.textContent = message;
    }
    updateBanner.hidden = false;
  }

  const computeSig = (data) => {
    const compStatus = data?.competition?.status ?? "";
    const dmStatus = data?.ceremonialDm?.status ?? "";
    const dmCount = Array.isArray(data?.ceremonialDm?.results)
      ? data.ceremonialDm.results.length
      : 0;
    const matches = Array.isArray(data?.matches) ? data.matches : [];
    const parts = matches.map(
      (m) =>
        `${m.matchKey}:${m.status}:${m.player1Wins}-${m.player2Wins}:${m.games?.length ?? 0}:${m.veto?.status ?? ""}`,
    );
    return `${compStatus}|${dmStatus}:${dmCount}|${parts.join(",")}`;
  };

  async function fetchCompetitionUpdate() {
    if (!pollSlug) return { ok: false, retryMs: 10_000, statusChanged: false, changed: false };
    const resp = await fetch(`/api/v1/competitions/${encodeURIComponent(pollSlug)}`, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    if (resp.status === 404) {
      return { ok: false, stop: true, retryMs: 0, statusChanged: false, changed: false };
    }
    if (resp.status === 429) {
      const retryAfter = Number.parseInt(resp.headers.get("Retry-After") ?? "", 10);
      const retryMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(60_000, retryAfter * 1000)
          : 20_000;
      return { ok: false, retryMs, statusChanged: false, changed: false };
    }
    if (!resp.ok) {
      return { ok: false, retryMs: 10_000, statusChanged: false, changed: false };
    }

    const data = await resp.json();
    const matches = Array.isArray(data.matches) ? data.matches : [];
    let activeVodChanged = false;
    for (const m of matches) {
      const vods = Array.isArray(m.vods) ? m.vods : [];
      for (const vod of vods) {
        document.querySelectorAll(`[data-vod-progress-id="${vod.id}"]`).forEach((bar) => {
          if (bar instanceof HTMLProgressElement) {
            bar.value = Number(vod.progressPct) || 0;
          }
        });
        document.querySelectorAll(`[data-vod-stage-id="${vod.id}"]`).forEach((el) => {
          el.textContent = vod.stageText
            ? `${vod.progressPct}% — ${vod.stageText}`
            : `${vod.progressPct}% (${vod.status})`;
        });
        if (
          initialHasActiveVod &&
          (vod.status === "ready" || vod.status === "failed" || vod.status === "cancelled")
        ) {
          const hadBar = document.querySelector(`[data-vod-progress-id="${vod.id}"]`);
          if (hadBar) activeVodChanged = true;
        }
      }
    }

    const newStatus = data?.competition?.status ?? "";
    const statusChanged = Boolean(newStatus && newStatus !== initialStatus);
    const newSig = computeSig(data);
    const changed = activeVodChanged || (Boolean(initialSignature) && newSig !== initialSignature);
    return {
      ok: true,
      retryMs: 10_000,
      statusChanged,
      newStatus,
      changed,
    };
  }

  root.addEventListener("wf:countdown-elapsed", async () => {
    if (!pollSlug) return;
    try {
      const res = await fetchCompetitionUpdate();
      if (res.statusChanged) {
        const msg =
          res.newStatus === "check_in"
            ? "Check-in is now open! Refresh to check in."
            : "Competition status updated. Refresh to view the latest state.";
        showLiveBanner(msg);
      } else if (res.changed) {
        showLiveBanner("New bracket or status updates are available.");
      } else if (initialStatus === "registration") {
        // Re-check once shortly after check-in boundary in case scheduler runs slightly behind
        window.setTimeout(async () => {
          try {
            const followUp = await fetchCompetitionUpdate();
            if (followUp.statusChanged) {
              const msg =
                followUp.newStatus === "check_in"
                  ? "Check-in is now open! Refresh to check in."
                  : "Competition status updated. Refresh to view the latest state.";
              showLiveBanner(msg);
            }
          } catch {
            // Ignore transient error
          }
        }, 5000);
      }
    } catch {
      // Ignore transient error
    }
  });

  const shouldPoll =
    Boolean(pollSlug) &&
    (initialHasActiveVod ||
      initialStatus === "in_progress" ||
      initialStatus === "ceremonial_dm" ||
      initialStatus === "check_in" ||
      initialStatus === "check_in_closed");

  if (shouldPoll && pollSlug) {
    const startedAt = Date.now();
    const MAX_POLL_MS = 60 * 60 * 1000;

    const poll = async () => {
      if (Date.now() - startedAt > MAX_POLL_MS) return;
      let delayMs = 10_000;
      try {
        const res = await fetchCompetitionUpdate();
        if (res.stop) return;
        delayMs = res.retryMs || 10_000;
        if (res.changed) {
          showLiveBanner(
            res.newStatus === "check_in"
              ? "Check-in is now open! Refresh to check in."
              : "New bracket or VOD updates are available.",
          );
          return;
        }
      } catch {
        // Ignore transient network errors; retry on next interval.
      }
      window.setTimeout(poll, delayMs);
    };

    window.setTimeout(poll, 10_000);
  }
})();
