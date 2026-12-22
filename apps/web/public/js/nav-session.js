/* global document */
// Strict-CSP progressive enhancement: reveal Sign out / hide Sign in when the
// non-secret `wf_player_hint` cookie is present (no inline scripts/styles).
(() => {
  if (!/(?:^|;\s*)wf_player_hint=1(?:;|$)/.test(document.cookie)) return;
  document.querySelectorAll("[data-nav-signed-out]").forEach((el) => {
    el.setAttribute("hidden", "");
  });
  document.querySelectorAll("[data-nav-signed-in]").forEach((el) => {
    el.removeAttribute("hidden");
  });
})();
