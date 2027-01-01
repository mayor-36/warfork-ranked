/* global document, window, CustomEvent, HTMLElement, HTMLFormElement, HTMLDialogElement */
// Strict-CSP unified confirmation modal (replaces native window.confirm()).
(() => {
  if (window.__wfConfirmBound) return;
  window.__wfConfirmBound = true;

  const bypassForms = new WeakSet();
  let pendingAction = null;

  function applyTone(acceptBtn, detailEl, tone) {
    if (tone === "danger") {
      acceptBtn.className =
        "wf-touch-target cursor-pointer border px-4 py-1.5 text-sm font-semibold border-negative bg-negative/15 text-negative hover:bg-negative/25";
      detailEl.setAttribute("data-tone", "danger");
    } else if (tone === "warning") {
      acceptBtn.className =
        "wf-touch-target cursor-pointer border px-4 py-1.5 text-sm font-semibold border-war bg-war/15 text-war hover:bg-war/25";
      detailEl.setAttribute("data-tone", "warning");
    } else {
      acceptBtn.className =
        "wf-touch-target cursor-pointer border px-4 py-1.5 text-sm font-semibold border-fork bg-fork/15 text-fork hover:bg-fork/25";
      detailEl.removeAttribute("data-tone");
    }
  }

  function ensureDialog() {
    const existing = document.getElementById("wf-confirm-dialog");
    if (existing instanceof HTMLDialogElement) {
      return existing;
    }

    const dialog = document.createElement("dialog");
    dialog.id = "wf-confirm-dialog";
    dialog.className = "wf-dialog";
    dialog.setAttribute("aria-labelledby", "wf-confirm-title");

    const header = document.createElement("div");
    header.className = "wf-dialog-header border-border flex items-center justify-between border-b px-5 py-3.5";
    const title = document.createElement("h1");
    title.id = "wf-confirm-title";
    title.className = "text-ink text-base font-semibold";
    title.textContent = "Confirm Action";
    header.appendChild(title);

    const body = document.createElement("div");
    body.className = "space-y-3 px-5 py-4";
    const message = document.createElement("p");
    message.id = "wf-confirm-message";
    message.className = "text-ink text-sm leading-relaxed";
    const detail = document.createElement("p");
    detail.id = "wf-confirm-detail";
    detail.className = "wf-dialog-confirm-warning";
    detail.hidden = true;
    body.append(message, detail);

    const footerForm = document.createElement("form");
    footerForm.method = "dialog";
    footerForm.className = "border-border flex flex-wrap items-center justify-end gap-2.5 border-t px-5 py-3.5";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "submit";
    cancelBtn.value = "cancel";
    cancelBtn.id = "wf-confirm-cancel";
    cancelBtn.setAttribute("autofocus", "");
    cancelBtn.className =
      "border-border bg-surface-alt text-ink hover:border-fork wf-touch-target cursor-pointer border px-4 py-1.5 text-sm font-medium";
    cancelBtn.textContent = "Cancel";

    const acceptBtn = document.createElement("button");
    acceptBtn.type = "submit";
    acceptBtn.value = "confirm";
    acceptBtn.id = "wf-confirm-accept";
    acceptBtn.className =
      "wf-touch-target cursor-pointer border px-4 py-1.5 text-sm font-semibold border-fork bg-fork/15 text-fork hover:bg-fork/25";
    acceptBtn.textContent = "Confirm";

    footerForm.append(cancelBtn, acceptBtn);
    dialog.append(header, body, footerForm);

    dialog.addEventListener("close", () => {
      const confirmed = dialog.returnValue === "confirm";
      dialog.returnValue = "";
      const action = pendingAction;
      pendingAction = null;
      if (confirmed && action && action.form.isConnected) {
        bypassForms.add(action.form);
        if (typeof action.form.requestSubmit === "function") {
          action.form.requestSubmit(
            action.submitter && action.submitter.isConnected ? action.submitter : undefined,
          );
        } else {
          action.form.submit();
        }
      }
    });

    document.body.appendChild(dialog);
    return dialog;
  }

  document.addEventListener("submit", (event) => {
    if (event.defaultPrevented) return;
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;

    if (bypassForms.has(form)) {
      bypassForms.delete(form);
      return;
    }

    const submitter = event.submitter instanceof HTMLElement ? event.submitter : null;

    const beforeEvent = new CustomEvent("wf:before-confirm", {
      bubbles: true,
      cancelable: true,
      detail: { form, submitter },
    });
    if (!form.dispatchEvent(beforeEvent)) {
      event.preventDefault();
      return;
    }

    const message =
      submitter?.getAttribute("data-confirm") ?? form.getAttribute("data-confirm");
    if (!message) return;

    const titleText =
      submitter?.getAttribute("data-confirm-title") ??
      form.getAttribute("data-confirm-title") ??
      "Confirm Action";
    const detailText =
      submitter?.getAttribute("data-confirm-detail") ??
      form.getAttribute("data-confirm-detail") ??
      "";
    const labelText =
      submitter?.getAttribute("data-confirm-label") ??
      form.getAttribute("data-confirm-label") ??
      "Confirm";
    const tone =
      submitter?.getAttribute("data-confirm-tone") ??
      form.getAttribute("data-confirm-tone") ??
      "default";

    event.preventDefault();

    const dialog = ensureDialog();
    if (typeof dialog.showModal !== "function") {
      const fallbackText = detailText ? `${message}\n\n${detailText}` : message;
      if (window.confirm(fallbackText)) {
        bypassForms.add(form);
        if (typeof form.requestSubmit === "function") {
          form.requestSubmit(submitter ?? undefined);
        } else {
          form.submit();
        }
      }
      return;
    }

    const titleEl = document.getElementById("wf-confirm-title");
    const msgEl = document.getElementById("wf-confirm-message");
    const detailEl = document.getElementById("wf-confirm-detail");
    const acceptBtn = document.getElementById("wf-confirm-accept");
    const cancelBtn = document.getElementById("wf-confirm-cancel");

    if (titleEl) titleEl.textContent = titleText;
    if (msgEl) msgEl.textContent = message;
    if (detailEl) {
      if (detailText) {
        detailEl.textContent = detailText;
        detailEl.hidden = false;
      } else {
        detailEl.textContent = "";
        detailEl.hidden = true;
      }
    }
    if (acceptBtn) {
      acceptBtn.textContent = labelText;
      if (detailEl) applyTone(acceptBtn, detailEl, tone);
    }

    pendingAction = { form, submitter };
    dialog.showModal();
    if (cancelBtn instanceof HTMLElement) {
      cancelBtn.focus({ preventScroll: true });
    }
  });
})();
