/* global document, Element, HTMLElement, navigator, window */
// Strict-CSP progressive enhancement for click-to-copy buttons (no inline scripts).
(() => {
  document.addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-copy-text]");
    if (!(btn instanceof HTMLElement)) return;

    const text = btn.getAttribute("data-copy-text");
    if (!text) return;

    try {
      await navigator.clipboard.writeText(text.trim());
      const original = btn.dataset.originalLabel ?? btn.textContent ?? "Copy";
      btn.dataset.originalLabel = original;
      btn.textContent = "Copied";

      if (btn.dataset.copyTimerId) {
        window.clearTimeout(Number(btn.dataset.copyTimerId));
      }
      const timerId = window.setTimeout(() => {
        btn.textContent = original;
        delete btn.dataset.copyTimerId;
      }, 1800);
      btn.dataset.copyTimerId = String(timerId);
    } catch {
      // Clipboard API unavailable; the address remains selectable via select-all.
    }
  });
})();
