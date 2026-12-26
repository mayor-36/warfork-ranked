/* global document, window, HTMLElement, HTMLFormElement */
// Strict-CSP progressive enhancement for /competitions (confirmation guard for direct withdraw forms).
(() => {
  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const submitter = event.submitter instanceof HTMLElement ? event.submitter : null;
    const message =
      submitter?.getAttribute("data-confirm") ?? form.getAttribute("data-confirm");
    if (message && !window.confirm(message)) {
      event.preventDefault();
    }
  });
})();
