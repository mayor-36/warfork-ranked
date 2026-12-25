/* global document, window, fetch, navigator, CustomEvent, Element, HTMLElement, HTMLDialogElement, HTMLInputElement, HTMLProgressElement, HTMLSelectElement, HTMLTemplateElement */
// Strict-CSP progressive enhancement for /competitions/[slug] (tabs, bracket pan/zoom,
// native <dialog> match details, accessible copy feedback, history filtering, and live polling).
(() => {
  const root = document.querySelector("[data-competition-detail-root]");
  if (!(root instanceof HTMLElement)) return;

  // --- 1. Accessible Copy Buttons (Invoker Commands + click fallback) ---
  const copyTimers = new WeakMap();
  let lastCopyAnnouncement = "";

  function reportCopy(button, ok) {
    const tip = button.nextElementSibling;
    const prevTimer = copyTimers.get(button);
    if (prevTimer) window.clearTimeout(prevTimer);
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");

    let message = ok ? "Copied" : "Copy failed";
    if (message === lastCopyAnnouncement) {
      message += "\u00A0";
    }
    lastCopyAnnouncement = message;

    if (tip) tip.textContent = "";
    void button.offsetWidth;
    button.setAttribute(ok ? "data-copied" : "data-failed", "");
    if (tip) {
      window.requestAnimationFrame(() => {
        tip.textContent = message;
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
        : (target.getAttribute("data-copy-value") ?? target.innerText ?? "");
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
      const button = target.closest('button[command="--copy"]');
      if (!(button instanceof HTMLElement)) return;
      const forId = button.getAttribute("commandfor");
      if (!forId) return;
      const copyTarget = document.getElementById(forId);
      if (copyTarget instanceof HTMLElement) {
        executeCopy(button, copyTarget);
      }
    });
  }

  // --- 2. Responsive Accessible Tabs ---
  const tabContainer = root.querySelector("[data-comp-tabs]");
  if (tabContainer instanceof HTMLElement) {
    const tablist = tabContainer.querySelector('[role="tablist"], [focusgroup*="tablist"]');
    const tabs = Array.from(tabContainer.querySelectorAll("[data-tab-key]"));
    const panels = Array.from(tabContainer.querySelectorAll("[data-tab-panel]"));

    function selectTab(key, options = {}) {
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
      if (selectedTab && typeof selectedTab.scrollIntoView === "function") {
        try {
          selectedTab.scrollIntoView({ block: "nearest", inline: "nearest" });
        } catch {
          selectedTab.scrollIntoView();
        }
      }
      if (options.updateHash && window.history && window.history.replaceState) {
        window.history.replaceState(null, "", `#${encodeURIComponent(key)}`);
      }
    }

    tabs.forEach((tab, idx) => {
      tab.addEventListener("click", () => {
        const key = tab.getAttribute("data-tab-key");
        if (key) selectTab(key, { updateHash: true });
      });
      tab.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft" && event.key !== "Home" && event.key !== "End") {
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

    if (tablist) {
      tablist.setAttribute("role", "tablist");
      tabs.forEach((t) => t.setAttribute("role", "tab"));
    }

    const hashKey = window.location.hash.replace(/^#/, "").trim();
    if (hashKey && tabs.some((t) => t.getAttribute("data-tab-key") === hashKey)) {
      selectTab(hashKey);
    }
  }

  // --- 3. Interactive Bracket Pan & Zoom ---
  const ZOOM_LEVELS = [50, 65, 75, 85, 100, 115, 125, 150];
  let zoomIndex = ZOOM_LEVELS.indexOf(100);
  const viewport = root.querySelector("[data-bracket-viewport]");
  const canvas = root.querySelector("[data-bracket-canvas]");
  const zoomReadout = root.querySelector("[data-bracket-zoom-label]");

  function applyZoom(nextIdx) {
    if (!(canvas instanceof HTMLElement)) return;
    zoomIndex = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, nextIdx));
    const pct = ZOOM_LEVELS[zoomIndex];
    canvas.setAttribute("data-zoom", String(pct));
    if (zoomReadout) zoomReadout.textContent = `${pct}%`;
  }

  root.querySelectorAll("[data-bracket-zoom-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = btn.getAttribute("data-bracket-zoom-action");
      if (action === "in") applyZoom(zoomIndex + 1);
      else if (action === "out") applyZoom(zoomIndex - 1);
      else if (action === "reset") {
        applyZoom(ZOOM_LEVELS.indexOf(100));
        if (viewport instanceof HTMLElement) {
          viewport.scrollTo({ left: 0, top: 0, behavior: "smooth" });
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
        target.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "start" });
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
      if (event.button !== 0) return;
      pointerDown = true;
      dragging = false;
      startX = event.clientX;
      startY = event.clientY;
      scrollLeft = viewport.scrollLeft;
      scrollTop = viewport.scrollTop;
    });

    viewport.addEventListener("pointermove", (event) => {
      if (!pointerDown) return;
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
  }

  // --- 4. Match Detail Native <dialog> ---
  const dialog = document.getElementById("cup-match-dialog");
  const dialogTitle = document.getElementById("cup-match-dialog-title");
  const dialogBody = document.getElementById("cup-match-dialog-body");

  if (dialog instanceof HTMLDialogElement && dialogBody instanceof HTMLElement) {
    // Fallback for browsers without native closedby="any" light dismiss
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

  // --- 5. Match History Client-Side Filtering ---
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

  // --- 6. Live Bracket & VOD Progress Polling ---
  const pollSlug = root.getAttribute("data-poll-slug");
  const initialStatus = root.getAttribute("data-comp-status") || "";
  const initialHasActiveVod = root.getAttribute("data-has-active-vod") === "true";
  const initialSignature = root.getAttribute("data-bracket-sig") || "";
  const updateBanner = root.querySelector("[data-live-update-banner]");
  const refreshBtn = root.querySelector("[data-live-refresh-btn]");

  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      window.location.reload();
    });
  }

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

    const poll = async () => {
      if (Date.now() - startedAt > MAX_POLL_MS) return;
      let delayMs = 10_000;
      try {
        const resp = await fetch(`/api/v1/competitions/${encodeURIComponent(pollSlug)}`, {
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

          const newSig = computeSig(data);
          if (activeVodChanged || (initialSignature && newSig !== initialSignature)) {
            if (dialog instanceof HTMLDialogElement && dialog.open) {
              if (updateBanner instanceof HTMLElement) {
                updateBanner.hidden = false;
              }
            } else {
              window.location.reload();
              return;
            }
          }
        }
      } catch {
        // Ignore transient network errors; retry on next interval.
      }
      window.setTimeout(poll, delayMs);
    };

    window.setTimeout(poll, 10_000);
  }
})();
