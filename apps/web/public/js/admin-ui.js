// Strict-CSP progressive enhancements for /admin/* pages (no inline scripts/styles).
(() => {
  // 1. Copy-to-clipboard buttons: <button data-copy-target="element-id">Copy</button>
  document.addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-copy-target]");
    if (!(btn instanceof HTMLElement)) return;

    const sourceId = btn.getAttribute("data-copy-target");
    if (!sourceId) return;
    const sourceEl = document.getElementById(sourceId);
    if (!sourceEl) return;

    const text =
      sourceEl instanceof HTMLInputElement || sourceEl instanceof HTMLTextAreaElement
        ? sourceEl.value
        : sourceEl.textContent ?? "";

    try {
      await navigator.clipboard.writeText(text.trim());
      const original = btn.dataset.originalLabel ?? btn.textContent ?? "Copy";
      btn.dataset.originalLabel = original;
      btn.textContent = "Copied!";
      window.setTimeout(() => {
        btn.textContent = original;
      }, 1800);
    } catch {
      // Clipboard API unavailable; select text for manual copy if possible
      if (sourceEl instanceof HTMLInputElement || sourceEl instanceof HTMLTextAreaElement) {
        sourceEl.select();
      }
    }
  });

  // 2. Destructive action confirmation: <form data-confirm="..."> or <button data-confirm="...">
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

  // 3. Mode switcher tabs on /admin/servers/connect
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest("[data-mode-btn]");
    if (!(btn instanceof HTMLElement)) return;

    const selectedMode = btn.getAttribute("data-mode-btn");
    if (!selectedMode) return;

    event.preventDefault();
    document.querySelectorAll("[data-mode-panel]").forEach((panel) => {
      const panelMode = panel.getAttribute("data-mode-panel");
      panel.classList.toggle("hidden", panelMode !== selectedMode);
    });
    document.querySelectorAll("[data-mode-btn]").forEach((b) => {
      const active = b.getAttribute("data-mode-btn") === selectedMode;
      b.setAttribute("aria-pressed", active ? "true" : "false");
      b.classList.toggle("border-fork", active);
      b.classList.toggle("bg-fork/15", active);
      b.classList.toggle("text-fork", active);
      b.classList.toggle("border-border", !active);
      b.classList.toggle("text-muted", !active);
    });
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("mode", selectedMode);
      window.history.replaceState({}, "", url.toString());
    } catch {
      // ignore history errors
    }
  });
})();
