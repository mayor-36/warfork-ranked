/* global document, fetch, FormData, HTMLButtonElement, HTMLFormElement, HTMLInputElement */
// Strict-CSP progressive enhancement for private match review flagging on /matches/[id].
// Exits immediately for anonymous visitors (no wf_player_hint=1 cookie).
(() => {
  if (!/(?:^|;\s*)wf_player_hint=1(?:;|$)/.test(document.cookie)) return;

  const root = document.querySelector("[data-match-flag-root]");
  if (!root) return;

  const matchId = root.getAttribute("data-match-id");
  if (!matchId || !/^\d+$/.test(matchId)) return;

  const statusEl = root.querySelector("[data-match-flag-status]");
  const toggleBtn = root.querySelector("[data-match-flag-toggle]");
  const form = root.querySelector("[data-match-flag-form]");
  const csrfInput = root.querySelector("[data-match-flag-csrf]");
  const errorEl = root.querySelector("[data-match-flag-error]");
  const submitBtn = root.querySelector("[data-match-flag-submit]");
  const cancelBtn = root.querySelector("[data-match-flag-cancel]");

  function formatStatusLabel(status) {
    if (status === "resolved") return "Resolved";
    if (status === "dismissed") return "Dismissed";
    return "Open";
  }

  function showFlaggedStatus(status) {
    if (statusEl) {
      statusEl.textContent = `Flagged by you (${formatStatusLabel(status)})`;
      statusEl.removeAttribute("hidden");
    }
    if (toggleBtn) toggleBtn.setAttribute("hidden", "");
    if (form) form.setAttribute("hidden", "");
    root.removeAttribute("hidden");
  }

  function showError(msg) {
    if (!errorEl) return;
    errorEl.textContent = msg;
    errorEl.removeAttribute("hidden");
  }

  function clearError() {
    if (!errorEl) return;
    errorEl.textContent = "";
    errorEl.setAttribute("hidden", "");
  }

  (async () => {
    try {
      const resp = await fetch(
        `/profile/match-flag-status?matchId=${encodeURIComponent(matchId)}`,
        {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        },
      );
      if (!resp.ok) return;
      const data = await resp.json();
      if (!data || !data.signedIn) return;

      if (data.alreadyFlagged) {
        showFlaggedStatus(data.flagStatus);
        return;
      }

      if (!data.canFlag || !data.csrfToken) return;

      if (csrfInput instanceof HTMLInputElement) {
        csrfInput.value = data.csrfToken;
      }
      if (toggleBtn) {
        toggleBtn.removeAttribute("hidden");
      }
      root.removeAttribute("hidden");

      if (toggleBtn && form) {
        toggleBtn.addEventListener("click", () => {
          clearError();
          const isHidden = form.hasAttribute("hidden");
          if (isHidden) {
            form.removeAttribute("hidden");
          } else {
            form.setAttribute("hidden", "");
          }
        });
      }

      if (cancelBtn && form) {
        cancelBtn.addEventListener("click", () => {
          clearError();
          form.setAttribute("hidden", "");
        });
      }

      if (form instanceof HTMLFormElement) {
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          clearError();
          if (submitBtn instanceof HTMLButtonElement) {
            submitBtn.disabled = true;
          }
          try {
            const postResp = await fetch(form.action, {
              method: "POST",
              credentials: "same-origin",
              headers: { Accept: "application/json" },
              body: new FormData(form),
            });
            const payload = await postResp.json().catch(() => null);
            if (postResp.ok && payload && payload.ok) {
              showFlaggedStatus(payload.status || "open");
              return;
            }
            if (payload && payload.alreadyFlagged) {
              showFlaggedStatus(payload.flagStatus || "open");
              return;
            }
            showError(
              (payload && payload.error) ||
                "Failed to submit match review report.",
            );
          } catch {
            showError("Network error while submitting report. Please try again.");
          } finally {
            if (submitBtn instanceof HTMLButtonElement) {
              submitBtn.disabled = false;
            }
          }
        });
      }
    } catch {
      // Fail silently on transient errors; match page remains fully functional.
    }
  })();
})();
