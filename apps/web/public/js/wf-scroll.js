/* global window */
// Strict-CSP reduced-motion scroll helper.
(() => {
  window.wfReducedMotion = () =>
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  window.wfScrollIntoView = (el, opts = {}) => {
    if (!el || typeof el.scrollIntoView !== "function") return;
    const behavior = window.wfReducedMotion() ? "auto" : opts.behavior ?? "smooth";
    el.scrollIntoView({ ...opts, behavior });
  };
})();
