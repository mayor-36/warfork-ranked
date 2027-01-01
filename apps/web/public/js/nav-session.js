/* global document, window, CustomEvent */
// Strict-CSP progressive enhancement: reveal signed-in nav links (Profile, My Stats,
// Sign out) and the own-profile Edit Profile link using non-secret hint cookies
// (`wf_player_hint` and `wf_player_steam`). Never used for server-side authorization.
(() => {
  function getCookie(name) {
    const raw = document.cookie;
    if (!raw) return null;
    for (const part of raw.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      if (part.slice(0, idx).trim() === name) {
        try {
          return decodeURIComponent(part.slice(idx + 1).trim());
        } catch {
          return part.slice(idx + 1).trim();
        }
      }
    }
    return null;
  }

  if (getCookie("wf_player_hint") !== "1") return;

  document.querySelectorAll("[data-nav-signed-out]").forEach((el) => {
    el.setAttribute("hidden", "");
  });
  document.querySelectorAll("[data-nav-signed-in]").forEach((el) => {
    el.removeAttribute("hidden");
  });

  const steamId = getCookie("wf_player_steam");
  let validSteamId = false;
  if (steamId && /^\d{17}$/.test(steamId)) {
    try {
      const parsed = BigInt(steamId);
      validSteamId =
        parsed >= 76561197960265729n && parsed <= 76561202255233023n;
    } catch {
      validSteamId = false;
    }
  }
  if (steamId && validSteamId) {
    const profilePath = `/players/${steamId}`;
    const isMyStats = window.location.pathname === profilePath;
    document.querySelectorAll("[data-nav-my-stats]").forEach((el) => {
      el.setAttribute("href", profilePath);
      if (isMyStats) {
        el.setAttribute("aria-current", "page");
      } else {
        el.removeAttribute("aria-current");
      }
      el.removeAttribute("hidden");
    });

    document.querySelectorAll("[data-own-profile-edit]").forEach((el) => {
      if (el.getAttribute("data-profile-steam-id") === steamId) {
        el.removeAttribute("hidden");
      }
    });
  }

  window.dispatchEvent(new CustomEvent("wf:nav-updated"));
})();
