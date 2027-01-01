/* global document, window, localStorage, fetch, HTMLInputElement, HTMLSelectElement */
// Strict-CSP opt-in browser notifications for /servers (no inline scripts or styles).
(() => {
  const STORAGE_KEY = "wf_servers_notify_v1";
  const COOLDOWN_STORAGE_KEY = "wf_servers_notify_cooldown_v1";
  const POLL_INTERVAL_MS = 25_000;
  const COOLDOWN_MS = 300_000;
  const HIGHLIGHT_DURATION_MS = 4_500;
  const SPECTATOR_SCORE = -9999;
  const SAFE_CONNECT_REGEX = /^[A-Za-z0-9._-]+:\d{1,5}$/;

  function stripWarforkColors(raw) {
    return String(raw || "").replace(/\^\d/g, "").trim();
  }

  function isSafeConnectAddress(addr) {
    return typeof addr === "string" && SAFE_CONNECT_REGEX.test(addr);
  }

  function countActivePlayers(snapshot) {
    if (!snapshot || snapshot.isOnline !== true) {
      return 0;
    }
    if (Array.isArray(snapshot.players)) {
      let active = 0;
      for (const p of snapshot.players) {
        if (p && p.score !== SPECTATOR_SCORE && p.team !== 0) {
          active += 1;
        }
      }
      return active;
    }
    if (
      typeof snapshot.playerCount === "number" &&
      Number.isFinite(snapshot.playerCount)
    ) {
      return Math.max(0, snapshot.playerCount);
    }
    return 0;
  }

  function doesServerMatchPreferences(server, prefs) {
    if (!server || !server.snapshot || server.snapshot.isOnline !== true) {
      return { matches: false, activePlayers: 0 };
    }
    if (
      Array.isArray(prefs.regions) &&
      prefs.regions.length > 0 &&
      !prefs.regions.includes(server.region)
    ) {
      return { matches: false, activePlayers: 0 };
    }
    const targetMap =
      typeof prefs.map === "string" ? prefs.map.trim().toLowerCase() : "";
    if (targetMap) {
      const serverMap =
        typeof server.snapshot.mapName === "string"
          ? server.snapshot.mapName.trim().toLowerCase()
          : "";
      if (serverMap !== targetMap) {
        return { matches: false, activePlayers: 0 };
      }
    }
    const minPlayers =
      typeof prefs.minPlayers === "number" && prefs.minPlayers >= 2 ? 2 : 1;
    const activePlayers = countActivePlayers(server.snapshot);
    return {
      matches: activePlayers >= minPlayers,
      activePlayers,
    };
  }

  function findMatchingServersToNotify(servers, prefs, cooldowns, nowMs) {
    const results = [];
    if (!Array.isArray(servers)) {
      return results;
    }
    const mapObj = cooldowns && typeof cooldowns === "object" ? cooldowns : {};
    for (const server of servers) {
      if (!server || typeof server.slug !== "string" || !server.slug) {
        continue;
      }
      const { matches, activePlayers } = doesServerMatchPreferences(server, prefs);
      if (!matches) {
        continue;
      }
      const lastSentAt =
        typeof mapObj[server.slug] === "number" &&
        Number.isFinite(mapObj[server.slug])
          ? mapObj[server.slug]
          : 0;
      if (nowMs - lastSentAt >= COOLDOWN_MS) {
        results.push({ server, activePlayers });
      }
    }
    return results;
  }

  if (typeof window !== "undefined") {
    window.__wfServerNotifyHelpers = {
      POLL_INTERVAL_MS,
      COOLDOWN_MS,
      SAFE_CONNECT_REGEX,
      stripWarforkColors,
      isSafeConnectAddress,
      countActivePlayers,
      doesServerMatchPreferences,
      findMatchingServersToNotify,
    };
  }

  if (typeof document === "undefined" || typeof window === "undefined") {
    return;
  }

  const panel = document.getElementById("wf-notify-panel");
  const toggleBtn = document.getElementById("wf-notify-toggle");
  const statusEl = document.getElementById("wf-notify-status");
  const minPlayersSelect = document.getElementById("wf-notify-min-players");
  const mapSelect = document.getElementById("wf-notify-map");
  const regionCheckboxes = Array.from(
    document.querySelectorAll("[data-notify-region]"),
  ).filter((el) => el instanceof HTMLInputElement);

  if (!panel || !toggleBtn || !statusEl) {
    return;
  }

  const availableRegions = regionCheckboxes.map((cb) => cb.value);

  function sanitizePrefs(raw) {
    const allowedMapValues = new Set(
      mapSelect instanceof HTMLSelectElement
        ? Array.from(mapSelect.options).map((opt) => opt.value)
        : [""],
    );

    const regions = Array.isArray(raw?.regions)
      ? raw.regions.filter(
          (r) => typeof r === "string" && availableRegions.includes(r),
        )
      : [...availableRegions];

    const minPlayers = Number(raw?.minPlayers) === 2 ? 2 : 1;
    const rawMap =
      typeof raw?.map === "string" ? raw.map.trim().toLowerCase() : "";
    const map = allowedMapValues.has(rawMap) ? rawMap : "";
    const enabled = raw?.enabled === true;

    return { enabled, regions, minPlayers, map };
  }

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        return sanitizePrefs(null);
      }
      return sanitizePrefs(JSON.parse(raw));
    } catch {
      return sanitizePrefs(null);
    }
  }

  function savePrefs(nextPrefs) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(nextPrefs));
    } catch {
      // ignore storage errors
    }
  }

  function loadCooldowns() {
    try {
      const raw = localStorage.getItem(COOLDOWN_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      const now = Date.now();
      const cleaned = {};
      for (const [slug, ts] of Object.entries(parsed)) {
        if (typeof ts === "number" && Number.isFinite(ts) && now - ts < COOLDOWN_MS) {
          cleaned[slug] = ts;
        }
      }
      return cleaned;
    } catch {
      return {};
    }
  }

  function saveCooldowns(mapObj) {
    try {
      localStorage.setItem(COOLDOWN_STORAGE_KEY, JSON.stringify(mapObj));
    } catch {
      // ignore storage errors
    }
  }

  let prefs = loadPrefs();
  let cooldowns = loadCooldowns();
  let pollTimerId = 0;
  let isPolling = false;
  let lastCheckedAtMs = 0;

  function setStatus(message) {
    statusEl.textContent = message;
  }

  function formatFilterSummary() {
    const regionPart =
      prefs.regions.length > 0 && prefs.regions.length < availableRegions.length
        ? prefs.regions.join(", ")
        : "all enabled regions";
    const mapPart = prefs.map ? `map ${prefs.map}` : "any map";
    return `${prefs.minPlayers}+ active · ${regionPart} · ${mapPart}`;
  }

  function syncUi() {
    const isActive =
      prefs.enabled &&
      typeof window.Notification !== "undefined" &&
      window.Notification.permission === "granted";

    toggleBtn.setAttribute("aria-pressed", isActive ? "true" : "false");
    toggleBtn.textContent = isActive
      ? "Notifications On"
      : "Enable Notifications";

    toggleBtn.classList.toggle("border-positive/70", isActive);
    toggleBtn.classList.toggle("bg-positive/15", isActive);
    toggleBtn.classList.toggle("text-positive", isActive);
    toggleBtn.classList.toggle("hover:bg-positive/25", isActive);
    toggleBtn.classList.toggle("hover:border-positive", isActive);

    toggleBtn.classList.toggle("border-fork/70", !isActive);
    toggleBtn.classList.toggle("bg-fork/15", !isActive);
    toggleBtn.classList.toggle("text-fork", !isActive);
    toggleBtn.classList.toggle("hover:bg-fork/25", !isActive);
    toggleBtn.classList.toggle("hover:border-fork", !isActive);

    for (const cb of regionCheckboxes) {
      cb.checked = prefs.regions.includes(cb.value);
    }
    if (minPlayersSelect instanceof HTMLSelectElement) {
      minPlayersSelect.value = String(prefs.minPlayers);
    }
    if (mapSelect instanceof HTMLSelectElement) {
      mapSelect.value = prefs.map;
    }
  }

  function focusAndHighlightServerCard(slug) {
    const cards = document.querySelectorAll("[data-notify-server]");
    for (const card of cards) {
      if (card.getAttribute("data-notify-server") === slug) {
        card.scrollIntoView({ behavior: "smooth", block: "center" });
        card.classList.add("wf-notify-highlight");
        window.setTimeout(() => {
          card.classList.remove("wf-notify-highlight");
        }, HIGHLIGHT_DURATION_MS);
        break;
      }
    }
  }

  function fireServerNotification(server, activePlayers) {
    const rawName = server.snapshot?.hostnameRaw || server.name || server.slug;
    const serverName = stripWarforkColors(rawName) || server.slug;
    const mapLabel =
      typeof server.snapshot?.mapName === "string" && server.snapshot.mapName.trim()
        ? server.snapshot.mapName.trim().toLowerCase()
        : "unknown";
    const safeAddr = isSafeConnectAddress(server.connectAddress)
      ? server.connectAddress
      : null;

    const title = `${serverName} (${activePlayers} active)`;
    const body = safeAddr
      ? `Map: ${mapLabel} · Region: ${server.region} · Click to focus & join (${safeAddr})`
      : `Map: ${mapLabel} · Region: ${server.region} · Click to focus`;

    const notif = new window.Notification(title, {
      body,
      tag: `wf-server-${server.slug}`,
    });

    notif.onclick = (event) => {
      if (event && typeof event.preventDefault === "function") {
        event.preventDefault();
      }
      try {
        window.focus();
      } catch {
        // ignore focus errors
      }
      focusAndHighlightServerCard(server.slug);
      if (safeAddr) {
        window.location.assign(`steam://connect/${safeAddr}`);
      }
      try {
        notif.close();
      } catch {
        // ignore close errors
      }
    };
  }

  async function pollServers() {
    if (
      isPolling ||
      !prefs.enabled ||
      typeof window.Notification === "undefined" ||
      window.Notification.permission !== "granted" ||
      document.hidden
    ) {
      return;
    }

    isPolling = true;
    try {
      const resp = await fetch("/api/v1/servers", {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!resp.ok) {
        return;
      }
      const data = await resp.json();
      const nowMs = Date.now();
      lastCheckedAtMs = nowMs;

      cooldowns = loadCooldowns();
      const hits = findMatchingServersToNotify(
        data?.servers,
        prefs,
        cooldowns,
        nowMs,
      );

      if (hits.length > 0) {
        for (const hit of hits) {
          cooldowns[hit.server.slug] = nowMs;
          fireServerNotification(hit.server, hit.activePlayers);
        }
        saveCooldowns(cooldowns);
        const names = hits
          .map((h) => stripWarforkColors(h.server.snapshot?.hostnameRaw || h.server.name))
          .join(", ");
        setStatus(`Alert sent for ${names} (${formatFilterSummary()}).`);
      } else {
        setStatus(`Alerts active (${formatFilterSummary()}). Monitoring every 25s...`);
      }
    } catch {
      // ignore transient poll failures
    } finally {
      isPolling = false;
    }
  }

  function stopPolling() {
    if (pollTimerId) {
      window.clearInterval(pollTimerId);
      pollTimerId = 0;
    }
  }

  function startPolling() {
    stopPolling();
    pollTimerId = window.setInterval(() => {
      void pollServers();
    }, POLL_INTERVAL_MS);
  }

  function readControlsIntoPrefs() {
    const selectedRegions = regionCheckboxes
      .filter((cb) => cb.checked)
      .map((cb) => cb.value);
    const minPlayers =
      minPlayersSelect instanceof HTMLSelectElement &&
      Number(minPlayersSelect.value) === 2
        ? 2
        : 1;
    const map =
      mapSelect instanceof HTMLSelectElement
        ? mapSelect.value.trim().toLowerCase()
        : "";

    prefs = sanitizePrefs({
      enabled: prefs.enabled,
      regions: selectedRegions,
      minPlayers,
      map,
    });
    savePrefs(prefs);
  }

  toggleBtn.addEventListener("click", async () => {
    if (typeof window.Notification === "undefined") {
      setStatus("Desktop notifications are not supported in this browser.");
      return;
    }

    if (prefs.enabled && window.Notification.permission === "granted") {
      prefs.enabled = false;
      savePrefs(prefs);
      stopPolling();
      syncUi();
      setStatus(
        'Alerts off. Click "Enable Notifications" to receive browser alerts while this tab is open.',
      );
      return;
    }

    let perm = window.Notification.permission;
    if (perm === "default") {
      try {
        perm = await window.Notification.requestPermission();
      } catch {
        perm = window.Notification.permission;
      }
    }

    if (perm !== "granted") {
      prefs.enabled = false;
      savePrefs(prefs);
      stopPolling();
      syncUi();
      setStatus(
        perm === "denied"
          ? "Notifications are blocked in your browser site settings. Allow notifications for this site and try again."
          : 'Notification permission was not granted. Click "Enable Notifications" to try again.',
      );
      return;
    }

    readControlsIntoPrefs();
    prefs.enabled = true;
    savePrefs(prefs);
    syncUi();
    setStatus(`Alerts active (${formatFilterSummary()}). Checking servers...`);
    startPolling();
    if (!document.hidden) {
      void pollServers();
    }
  });

  function onFilterChange() {
    readControlsIntoPrefs();
    syncUi();
    if (
      prefs.enabled &&
      typeof window.Notification !== "undefined" &&
      window.Notification.permission === "granted"
    ) {
      setStatus(`Alerts active (${formatFilterSummary()}).`);
      if (!document.hidden) {
        void pollServers();
      }
    }
  }

  for (const cb of regionCheckboxes) {
    cb.addEventListener("change", onFilterChange);
  }
  if (minPlayersSelect instanceof HTMLSelectElement) {
    minPlayersSelect.addEventListener("change", onFilterChange);
  }
  if (mapSelect instanceof HTMLSelectElement) {
    mapSelect.addEventListener("change", onFilterChange);
  }

  document.addEventListener("visibilitychange", () => {
    if (
      !document.hidden &&
      prefs.enabled &&
      typeof window.Notification !== "undefined" &&
      window.Notification.permission === "granted"
    ) {
      if (Date.now() - lastCheckedAtMs >= POLL_INTERVAL_MS) {
        void pollServers();
      }
    }
  });

  // Restore persisted state on page load without calling requestPermission().
  if (typeof window.Notification === "undefined") {
    prefs.enabled = false;
    savePrefs(prefs);
    syncUi();
    setStatus("Desktop notifications are not supported in this browser.");
    return;
  }

  if (prefs.enabled && window.Notification.permission === "granted") {
    syncUi();
    setStatus(`Alerts active (${formatFilterSummary()}). Monitoring every 25s...`);
    startPolling();
    if (!document.hidden) {
      void pollServers();
    }
  } else {
    if (prefs.enabled) {
      prefs.enabled = false;
      savePrefs(prefs);
    }
    syncUi();
    if (window.Notification.permission === "denied") {
      setStatus(
        "Notifications are blocked in your browser site settings. Allow notifications to enable alerts.",
      );
    }
  }
})();
