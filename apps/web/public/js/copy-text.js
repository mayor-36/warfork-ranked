/* global document, window, navigator, Element, HTMLElement */
// Legacy shim: BaseLayout loads /js/wf-copy.js globally. Keep guarded so pages
// still referencing /js/copy-text.js never double-bind click listeners.
(() => {
  if (window.__wfCopyBound) return;
  document.addEventListener("click", async (event) => {
    if (window.__wfCopyBound) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-copy-text]");
    if (!(btn instanceof HTMLElement)) return;
    const text = btn.getAttribute("data-copy-text");
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text.trim());
    } catch {
      // Clipboard API unavailable
    }
  });
})();
