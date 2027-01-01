/* global document, window, history, HTMLElement, HTMLButtonElement, HTMLAnchorElement */
// Strict-CSP accessible section tabs for /players/[steamId] with hidden="until-found" & hash sync.
(() => {
  const root = document.querySelector("[data-player-tabs-root]");
  if (!(root instanceof HTMLElement)) return;

  const tablist = root.querySelector('[role="tablist"]');
  if (!(tablist instanceof HTMLElement)) return;

  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]')).filter(
    (el) => el instanceof HTMLButtonElement,
  );
  const panels = Array.from(root.querySelectorAll('[role="tabpanel"]')).filter(
    (el) => el instanceof HTMLElement,
  );

  if (tabs.length === 0 || panels.length === 0) return;

  const hashToTab = {
    "#overview": "overview",
    "#linked-accounts": "overview",
    "#matches": "matches",
    "#achievements": "achievements",
    "#clips": "clips",
    "#h2h": "h2h",
  };

  function getTabKey(tab) {
    return tab.getAttribute("data-player-tab") || "";
  }

  function findPanel(key) {
    return (
      panels.find((p) => p.getAttribute("data-player-panel") === key) || null
    );
  }

  function activateTab(key, opts = {}) {
    const targetTab = tabs.find((t) => getTabKey(t) === key);
    const targetPanel = findPanel(key);
    if (!targetTab || !targetPanel) return false;

    for (const tab of tabs) {
      const isSelected = tab === targetTab;
      tab.setAttribute("aria-selected", isSelected ? "true" : "false");
      tab.setAttribute("tabindex", isSelected ? "0" : "-1");
    }

    for (const panel of panels) {
      const isSelected = panel === targetPanel;
      if (isSelected) {
        panel.removeAttribute("hidden");
        panel.setAttribute("tabindex", "0");
      } else {
        panel.setAttribute("hidden", "until-found");
        panel.removeAttribute("tabindex");
      }
    }

    if (opts.focusTab) {
      targetTab.focus({ preventScroll: true });
    }

    targetTab.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });

    if (opts.updateHash !== false) {
      const nextHash = `#${key}`;
      if (window.location.hash !== nextHash) {
        const nextUrl = `${window.location.pathname}${window.location.search}${nextHash}`;
        history.replaceState(null, "", nextUrl);
      }
    }

    return true;
  }

  // Initialize roving tabindex
  for (const tab of tabs) {
    const selected = tab.getAttribute("aria-selected") === "true";
    tab.setAttribute("tabindex", selected ? "0" : "-1");
  }

  // Sync initial hash if present
  const initialHashKey = hashToTab[window.location.hash];
  if (initialHashKey) {
    activateTab(initialHashKey, { updateHash: false });
  }

  tablist.addEventListener("click", (event) => {
    const btn =
      event.target instanceof HTMLElement
        ? event.target.closest('[role="tab"]')
        : null;
    if (!(btn instanceof HTMLButtonElement)) return;
    const key = getTabKey(btn);
    if (key) {
      activateTab(key, { updateHash: true });
    }
  });

  tablist.addEventListener("keydown", (event) => {
    const current =
      document.activeElement instanceof HTMLButtonElement
        ? document.activeElement
        : null;
    if (!current || !tabs.includes(current)) return;

    const idx = tabs.indexOf(current);
    let nextIdx = -1;
    if (event.key === "ArrowRight") {
      nextIdx = (idx + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIdx = (idx - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = tabs.length - 1;
    }

    if (nextIdx >= 0) {
      event.preventDefault();
      const nextTab = tabs[nextIdx];
      if (nextTab) {
        activateTab(getTabKey(nextTab), { focusTab: true, updateHash: true });
      }
    }
  });

  root.addEventListener("beforematch", (event) => {
    const panel =
      event.target instanceof HTMLElement
        ? event.target.closest('[role="tabpanel"]')
        : null;
    if (!(panel instanceof HTMLElement)) return;
    const key = panel.getAttribute("data-player-panel");
    if (key) {
      activateTab(key, { updateHash: true });
    }
  });

  window.addEventListener("hashchange", () => {
    const key = hashToTab[window.location.hash];
    if (key) {
      activateTab(key, { updateHash: false });
    }
  });

  // Ensure in-page links like #linked-accounts switch to overview first
  document.addEventListener("click", (event) => {
    const link =
      event.target instanceof HTMLElement ? event.target.closest("a[href^='#']") : null;
    if (!(link instanceof HTMLAnchorElement)) return;
    const hash = link.getAttribute("href") || "";
    const key = hashToTab[hash];
    if (!key) return;
    activateTab(key, { updateHash: false });
    const targetEl = document.getElementById(hash.slice(1));
    if (targetEl && typeof window.wfScrollIntoView === "function") {
      window.wfScrollIntoView(targetEl, { block: "start" });
    }
  });
})();
