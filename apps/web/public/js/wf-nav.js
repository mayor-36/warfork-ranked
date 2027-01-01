/* global document, window, Element, HTMLElement, HTMLButtonElement, HTMLDialogElement, ResizeObserver, URL */
// Strict-CSP responsive navigation popover, admin mobile drawer, and banner dismiss.
(() => {
  if (window.__wfNavBound) return;
  window.__wfNavBound = true;

  const hasPopover = Object.hasOwn(HTMLElement.prototype, "popover");
  const hasInvokerCommands = "commandForElement" in HTMLButtonElement.prototype;
  const hasClosedBy = "closedBy" in HTMLDialogElement.prototype;

  // 1. Responsive public site header (.wf-site-header)
  const header = document.querySelector(".wf-site-header");
  const inner = header?.querySelector(".wf-site-header-inner");
  const menuBtn = document.getElementById("site-menu-btn");
  const menuEl = document.getElementById("site-menu");

  if (
    header instanceof HTMLElement &&
    inner instanceof HTMLElement &&
    menuBtn instanceof HTMLButtonElement &&
    menuEl instanceof HTMLElement
  ) {
    let lastNarrowWidth = 0;

    const isMenuOpen = () => {
      if (hasPopover) {
        try {
          return menuEl.matches(":popover-open");
        } catch {
          return menuEl.classList.contains("wf-popover-open");
        }
      }
      return menuEl.classList.contains("wf-popover-open");
    };

    const measure = () => {
      const wasOpen = isMenuOpen();
      header.classList.add("is-measuring", "is-wide");
      header.classList.remove("is-narrow");
      menuEl.removeAttribute("popover");
      menuEl.classList.remove("wf-popover-open");

      const fits = inner.scrollWidth <= inner.clientWidth;

      if (fits) {
        menuBtn.setAttribute("aria-expanded", "false");
        lastNarrowWidth = 0;
      } else {
        header.classList.remove("is-wide");
        header.classList.add("is-narrow");
        menuEl.setAttribute("popover", "auto");
        lastNarrowWidth = header.clientWidth;
        if (wasOpen) {
          if (hasPopover && typeof menuEl.showPopover === "function") {
            try {
              menuEl.showPopover();
            } catch {
              menuEl.classList.add("wf-popover-open");
            }
          } else {
            menuEl.classList.add("wf-popover-open");
          }
        }
      }

      window.requestAnimationFrame(() => {
        header.classList.remove("is-measuring");
      });
    };

    measure();

    const accountSlot = header.querySelector("[data-nav-account]");
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(() => {
        const isCurrentlyWide = header.classList.contains("is-wide");
        if (isCurrentlyWide || header.clientWidth > lastNarrowWidth) {
          measure();
        }
      });
      ro.observe(header);
      ro.observe(inner);
      ro.observe(menuEl);
      if (accountSlot instanceof HTMLElement) {
        ro.observe(accountSlot);
      }
    } else {
      window.addEventListener("resize", measure);
    }

    window.addEventListener("wf:nav-updated", measure);

    if (document.fonts && typeof document.fonts.ready?.then === "function") {
      document.fonts.ready.then(measure).catch(() => {});
    }
  }

  // 2. Sync aria-expanded for native popovers + lightweight fallback when Popover API is unavailable
  document.addEventListener(
    "toggle",
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.id) return;
      const newState = event.newState;
      document
        .querySelectorAll(`[popovertarget="${target.id}"]`)
        .forEach((trigger) => {
          trigger.setAttribute("aria-expanded", String(newState === "open"));
        });
    },
    true,
  );

  if (!hasPopover) {
    const closeAllFallbackPopovers = () => {
      document.querySelectorAll(".wf-popover-open").forEach((el) => {
        el.classList.remove("wf-popover-open");
        if (el.id) {
          document
            .querySelectorAll(`[popovertarget="${el.id}"]`)
            .forEach((trigger) => trigger.setAttribute("aria-expanded", "false"));
        }
      });
    };

    document.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const trigger = target.closest("[popovertarget]");
      if (trigger instanceof HTMLElement) {
        const targetId = trigger.getAttribute("popovertarget");
        const popEl = targetId ? document.getElementById(targetId) : null;
        if (popEl instanceof HTMLElement && popEl.hasAttribute("popover")) {
          event.preventDefault();
          const willOpen = !popEl.classList.contains("wf-popover-open");
          closeAllFallbackPopovers();
          if (willOpen) {
            popEl.classList.add("wf-popover-open");
            trigger.setAttribute("aria-expanded", "true");
          }
        }
        return;
      }
      if (!target.closest("[popover]")) {
        closeAllFallbackPopovers();
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closeAllFallbackPopovers();
      }
    });
  }

  // 3. Admin mobile drawer fallback when invoker commands or closedby are unavailable
  if (!hasInvokerCommands) {
    document.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const btn = target.closest("button[command][commandfor]");
      if (!(btn instanceof HTMLButtonElement)) return;
      const cmd = btn.getAttribute("command");
      const targetId = btn.getAttribute("commandfor");
      const targetEl = targetId ? document.getElementById(targetId) : null;
      if (!(targetEl instanceof HTMLDialogElement)) return;

      if (cmd === "show-modal" && typeof targetEl.showModal === "function") {
        event.preventDefault();
        if (!targetEl.open) targetEl.showModal();
      } else if (cmd === "close") {
        event.preventDefault();
        targetEl.close();
      }
    });
  }

  if (!hasClosedBy) {
    const isOutsideDialog = (event, dialog) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };

    document.querySelectorAll('dialog[closedby="any"]').forEach((dialog) => {
      if (!(dialog instanceof HTMLDialogElement)) return;
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (event) => {
        pressedOutside = isOutsideDialog(event, dialog);
      });
      dialog.addEventListener("pointerup", (event) => {
        if (pressedOutside && isOutsideDialog(event, dialog)) {
          dialog.close();
        }
        pressedOutside = false;
      });
    });
  }

  // 4. Dismissible status/alert banners + strip ?notice=/&error= on /admin/*
  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const dismissBtn = target.closest("[data-banner-dismiss]");
    if (!(dismissBtn instanceof HTMLElement)) return;
    const root = dismissBtn.closest("[data-banner-root]");
    if (root instanceof HTMLElement) {
      root.remove();
    }
  });

  if (window.location.pathname.startsWith("/admin")) {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has("notice") || url.searchParams.has("error")) {
        url.searchParams.delete("notice");
        url.searchParams.delete("error");
        window.history.replaceState({}, "", url.toString());
      }
    } catch {
      // Ignore history API errors
    }
  }
})();
