/* global document, window, CustomEvent */
// Strict-CSP local timezone formatting and countdown updates for /competitions pages.
(() => {
  const formatter = (() => {
    try {
      return new Intl.DateTimeFormat(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
      });
    } catch {
      return null;
    }
  })();

  function formatLocalTimes(root) {
    if (!formatter) return;
    const scope = root && typeof root.querySelectorAll === "function" ? root : document;
    scope.querySelectorAll("time[data-local-time]").forEach((el) => {
      const iso = el.getAttribute("datetime");
      if (!iso) return;
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return;
      try {
        el.setAttribute("title", el.getAttribute("title") || el.textContent.trim());
        el.textContent = formatter.format(date);
      } catch {
        // Keep SSR UTC fallback text intact.
      }
    });
  }

  function formatRemaining(diffMs) {
    const totalSec = Math.max(0, Math.floor(diffMs / 1000));
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    if (days > 0) return `${days}d ${hours}h ${mins}m`;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins}m ${String(secs).padStart(2, "0")}s`;
  }

  function updateCountdowns() {
    const now = Date.now();
    const nodes = document.querySelectorAll("[data-countdown-target]");
    if (nodes.length === 0) return false;
    let hasActive = false;
    nodes.forEach((el) => {
      const targetIso = el.getAttribute("data-countdown-target");
      const label = el.getAttribute("data-countdown-label") || "";
      const doneLabel = el.getAttribute("data-countdown-done") || "Started";
      if (!targetIso) return;
      const targetMs = Date.parse(targetIso);
      if (!Number.isFinite(targetMs)) return;
      const diff = targetMs - now;
      if (diff <= 0) {
        el.textContent = doneLabel;
        if (!el.dataset.wfCountdownElapsedFired) {
          el.dataset.wfCountdownElapsedFired = "1";
          el.dispatchEvent(
            new CustomEvent("wf:countdown-elapsed", {
              bubbles: true,
              detail: { targetIso },
            }),
          );
        }
      } else {
        hasActive = true;
        const formatted = formatRemaining(diff);
        el.textContent = label ? `${label} ${formatted}` : formatted;
      }
    });
    return hasActive;
  }

  formatLocalTimes(document);
  document.addEventListener("wf:format-times", (event) => {
    const target = event.target;
    formatLocalTimes(target);
  });

  if (updateCountdowns()) {
    const intervalId = window.setInterval(() => {
      if (!updateCountdowns()) {
        window.clearInterval(intervalId);
      }
    }, 1000);
  }
})();
