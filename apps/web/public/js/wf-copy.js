/* global document, window, navigator, Element, HTMLElement, HTMLInputElement, HTMLTextAreaElement */
// Strict-CSP unified copy-to-clipboard with accessible live-region feedback.
(() => {
  if (window.__wfCopyBound) return;
  window.__wfCopyBound = true;

  const timers = new WeakMap();
  let lastSrMessage = "";

  function ensureSrStatus() {
    let el = document.getElementById("wf-copy-sr-status");
    if (el instanceof HTMLElement) return el;
    el = document.createElement("span");
    el.id = "wf-copy-sr-status";
    el.className = "sr-only";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    document.body.appendChild(el);
    return el;
  }

  function legacyCopy(text) {
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.className = "sr-only";
    document.body.appendChild(ta);
    ta.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      ta.remove();
      prevFocus?.focus({ preventScroll: true });
    }
  }

  function findTip(button) {
    const next = button.nextElementSibling;
    if (next instanceof HTMLElement && next.classList.contains("wf-copy-tip")) {
      return next;
    }
    const parentTip = button.parentElement?.querySelector(".wf-copy-tip");
    if (parentTip instanceof HTMLElement) {
      return parentTip;
    }
    return null;
  }

  function report(button, ok) {
    const prevTimer = timers.get(button);
    if (prevTimer) {
      window.clearTimeout(prevTimer);
    }

    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");
    void button.offsetWidth;
    button.setAttribute(ok ? "data-copied" : "data-failed", "");

    let msg = ok ? "Copied" : "Copy failed";
    if (msg === lastSrMessage) {
      msg += "\u00A0";
    }
    lastSrMessage = msg;

    const tip = findTip(button);
    if (tip) {
      tip.textContent = "";
      window.requestAnimationFrame(() => {
        tip.textContent = msg;
      });
    } else {
      const sr = ensureSrStatus();
      sr.textContent = "";
      window.requestAnimationFrame(() => {
        sr.textContent = msg;
      });
      if (!button.hasAttribute("data-copy-no-label-swap")) {
        if (!button.dataset.wfOriginalLabel) {
          button.dataset.wfOriginalLabel = button.textContent ?? "Copy";
        }
        button.textContent = ok ? "Copied" : "Copy failed";
      }
    }

    const timerId = window.setTimeout(() => {
      button.removeAttribute("data-copied");
      button.removeAttribute("data-failed");
      if (tip) {
        tip.textContent = "";
      } else if (button.dataset.wfOriginalLabel && !button.hasAttribute("data-copy-no-label-swap")) {
        button.textContent = button.dataset.wfOriginalLabel;
      }
      timers.delete(button);
    }, 2000);
    timers.set(button, timerId);
  }

  function readTargetText(target) {
    if (!target) return "";
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      return target.value.trim();
    }
    return (target.innerText || target.textContent || "").trim();
  }

  async function performCopy(button, text) {
    if (!text) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        report(button, true);
        return;
      }
      if (legacyCopy(text)) {
        report(button, true);
      } else {
        report(button, false);
      }
    } catch {
      if (legacyCopy(text)) {
        report(button, true);
      } else {
        report(button, false);
      }
    }
  }

  document.addEventListener(
    "command",
    (event) => {
      if (event.command !== "--copy") return;
      const btn = event.source;
      const target = event.target;
      if (!(btn instanceof HTMLElement) || !(target instanceof HTMLElement)) return;
      const text = readTargetText(target);
      if (text) {
        void performCopy(btn, text);
      }
    },
    true,
  );

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented) return;
    const rawTarget = event.target;
    if (!(rawTarget instanceof Element)) return;

    if (!("CommandEvent" in window)) {
      const cmdBtn = rawTarget.closest('button[command="--copy"][commandfor]');
      if (cmdBtn instanceof HTMLElement) {
        const targetId = cmdBtn.getAttribute("commandfor");
        const targetEl = targetId ? document.getElementById(targetId) : null;
        const text = readTargetText(targetEl);
        if (text) {
          void performCopy(cmdBtn, text);
        }
        return;
      }
    }

    const textBtn = rawTarget.closest("[data-copy-text]");
    if (textBtn instanceof HTMLElement) {
      const text = (textBtn.getAttribute("data-copy-text") ?? "").trim();
      if (text) {
        void performCopy(textBtn, text);
      }
      return;
    }

    const targetBtn = rawTarget.closest("[data-copy-target]");
    if (targetBtn instanceof HTMLElement) {
      const sourceId = targetBtn.getAttribute("data-copy-target");
      const sourceEl = sourceId ? document.getElementById(sourceId) : null;
      const text = readTargetText(sourceEl);
      if (text) {
        void performCopy(targetBtn, text);
      } else if (
        sourceEl instanceof HTMLInputElement ||
        sourceEl instanceof HTMLTextAreaElement
      ) {
        sourceEl.select();
      }
    }
  });
})();
