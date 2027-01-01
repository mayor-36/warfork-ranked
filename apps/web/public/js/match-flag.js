/* global document, fetch, FormData, HTMLButtonElement, HTMLFormElement, HTMLInputElement, HTMLElement */
// Strict-CSP progressive enhancement for private match review flagging on /matches/[id].
// Exits immediately for anonymous visitors (no wf_player_hint=1 cookie).
(() => {
  if (!/(?:^|;\s*)wf_player_hint=1(?:;|$)/.test(document.cookie)) return;

  const root = document.querySelector("[data-match-flag-root]");
  if (!root) return;

  const matchId = root.getAttribute("data-match-id");
  if (!matchId || !/^\d+$/.test(matchId)) return;

  const statusEl = root.querySelector("[data-match-flag-status]");
  const profileLinkEl = root.querySelector("[data-match-flag-profile-link]");
  const signInLinkEl = root.querySelector("[data-match-flag-signin]");
  const toggleBtn = root.querySelector("[data-match-flag-toggle]");
  const form = root.querySelector("[data-match-flag-form]");
  const csrfInput = root.querySelector("[data-match-flag-csrf]");
  const reasonEl = root.querySelector("#match-flag-reason");
  const errorEl = root.querySelector("[data-match-flag-error]");
  const submitBtn = root.querySelector("[data-match-flag-submit]");
  const cancelBtn = root.querySelector("[data-match-flag-cancel]");

  function formatStatusLabel(status) {
    if (status === "resolved") return "Resolved";
    if (status === "dismissed") return "Dismissed";
    return "Open";
  }

  function showFlaggedStatus(status, moveFocus) {
    if (signInLinkEl) signInLinkEl.setAttribute("hidden", "");
    if (statusEl) {
      statusEl.textContent = `Flagged by you (${formatStatusLabel(status)})`;
      statusEl.removeAttribute("hidden");
    }
    if (profileLinkEl) {
      profileLinkEl.removeAttribute("hidden");
    }
    if (toggleBtn) {
      toggleBtn.setAttribute("hidden", "");
      toggleBtn.setAttribute("aria-expanded", "false");
    }
    if (form) form.setAttribute("hidden", "");
    root.removeAttribute("hidden");
    if (moveFocus && statusEl instanceof HTMLElement) {
      statusEl.focus({ preventScroll: true });
    }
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

  function setFormOpen(open) {
    if (!form || !toggleBtn) return;
    if (open) {
      clearError();
      form.removeAttribute("hidden");
      toggleBtn.setAttribute("aria-expanded", "true");
      if (reasonEl instanceof HTMLElement) {
        reasonEl.focus({ preventScroll: true });
      }
    } else {
      clearError();
      form.setAttribute("hidden", "");
      toggleBtn.setAttribute("aria-expanded", "false");
    }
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

      if (signInLinkEl) {
        signInLinkEl.setAttribute("hidden", "");
      }

      if (data.alreadyFlagged) {
        showFlaggedStatus(data.flagStatus, false);
        return;
      }

      if (!data.canFlag || !data.csrfToken) return;

      if (csrfInput instanceof HTMLInputElement) {
        csrfInput.value = data.csrfToken;
      }
      if (toggleBtn) {
        toggleBtn.removeAttribute("hidden");
        toggleBtn.setAttribute("aria-expanded", "false");
      }
      root.removeAttribute("hidden");

      if (toggleBtn && form) {
        toggleBtn.addEventListener("click", () => {
          const isHidden = form.hasAttribute("hidden");
          setFormOpen(isHidden);
        });
      }

      if (cancelBtn && form) {
        cancelBtn.addEventListener("click", () => {
          setFormOpen(false);
          if (toggleBtn instanceof HTMLElement) {
            toggleBtn.focus({ preventScroll: true });
          }
        });
      }

      if (form instanceof HTMLFormElement) {
        form.addEventListener("keydown", (event) => {
          if (event.key === "Escape" && !form.hasAttribute("hidden")) {
            event.preventDefault();
            setFormOpen(false);
            if (toggleBtn instanceof HTMLElement) {
              toggleBtn.focus({ preventScroll: true });
            }
          }
        });

        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          clearError();
          const originalLabel =
            submitBtn instanceof HTMLButtonElement
              ? submitBtn.textContent
              : "Submit Report";
          if (submitBtn instanceof HTMLButtonElement) {
            submitBtn.disabled = true;
            submitBtn.textContent = "Submitting...";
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
              showFlaggedStatus(payload.status || "open", true);
              return;
            }
            if (payload && payload.alreadyFlagged) {
              showFlaggedStatus(payload.flagStatus || "open", true);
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
              submitBtn.textContent = originalLabel;
            }
          }
        });
      }
    } catch {
      // Fail silently on transient errors; match page remains fully functional.
    }
  })();
})();
