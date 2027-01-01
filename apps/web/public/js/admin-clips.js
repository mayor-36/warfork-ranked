/* global document, window, HTMLFormElement, HTMLInputElement, HTMLTextAreaElement, HTMLButtonElement, HTMLElement, Element */
// Strict-CSP client helper for /admin/clips: live .cfg preset allowlist
// validation with setCustomValidity, preset/permission edit prefill, and HUD upload guard.
(() => {
  const ALLOWED_EXACT = new Set([
    "fov",
    "zoomfov",
    "s_volume",
    "s_musicvolume",
    "hand",
  ]);
  const ALLOWED_PATTERNS = [
    /^cg_[a-z0-9_]+$/i,
    /^r_[a-z0-9_]+$/i,
    /^gl_[a-z0-9_]+$/i,
    /^hud[a-z0-9_]*$/i,
  ];
  const DENYLISTED = new Set([
    "gl_driver",
    "gl_finish",
    "r_multithreading",
    "r_samples",
    "r_fullscreen",
    "r_mode",
    "r_customwidth",
    "r_customheight",
    "r_portalmaps_maxtexsize",
    "r_screenshot_fmtstr",
    "r_screenshot_format",
    "cg_autoaction_demo",
    "cg_autoaction_screenshot",
    "cg_autoaction_stats",
  ]);
  const FORBIDDEN_CMDS = new Set([
    "exec",
    "vstr",
    "bind",
    "unbind",
    "unbindall",
    "alias",
    "unalias",
    "connect",
    "reconnect",
    "disconnect",
    "quit",
    "killserver",
    "rcon",
    "cmd",
    "wait",
    "writeconfig",
    "demo",
    "demoavi",
    "demojump",
    "record",
    "stoprecord",
    "screenshot",
    "condump",
    "logfile",
    "cvarlist",
    "setu",
    "sets",
    "toggle",
    "cvar_reset",
  ]);

  const isAllowedCvar = (name) => {
    const lower = name.toLowerCase();
    if (DENYLISTED.has(lower) || FORBIDDEN_CMDS.has(lower)) return false;
    if (ALLOWED_EXACT.has(lower)) return true;
    return ALLOWED_PATTERNS.some((re) => re.test(lower));
  };

  const hasUnclosedQuotes = (line) => {
    let count = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '"') count += 1;
    }
    return count % 2 !== 0;
  };

  const validateCfg = (raw) => {
    const lines = raw.split(/\r\n|\r|\n/);
    const errors = [];
    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith("//")) continue;
      if (/[;`|$\r]/.test(trimmed)) {
        errors.push(`Line ${i + 1}: forbidden delimiter (;, \`, |, $)`);
        continue;
      }
      if (hasUnclosedQuotes(trimmed)) {
        errors.push(`Line ${i + 1}: unclosed quote (")`);
        continue;
      }
      const tokens = trimmed.match(/"[^"]*"|\S+/g) ?? [];
      if (tokens.length === 0) continue;
      const first = tokens[0].toLowerCase();
      let cvar;
      if (first === "set" || first === "seta") {
        if (tokens.length !== 3) {
          errors.push(`Line ${i + 1}: expected "${first} <cvar> <value>"`);
          continue;
        }
        cvar = tokens[1];
      } else {
        if (tokens.length !== 2) {
          errors.push(`Line ${i + 1}: expected "<cvar> <value>" or "set <cvar> <value>"`);
          continue;
        }
        cvar = tokens[0];
      }
      if (!isAllowedCvar(cvar)) {
        errors.push(`Line ${i + 1}: cvar "${cvar}" is not allowed`);
        continue;
      }
      count += 1;
    }
    return { count, errors };
  };

  const cfgInput = document.getElementById("preset-cfg-input");
  const cfgFeedback = document.getElementById("preset-cfg-feedback");
  const renderFeedback = () => {
    if (!(cfgInput instanceof HTMLTextAreaElement) || !cfgFeedback) return;
    const raw = cfgInput.value;
    if (!raw.trim()) {
      cfgFeedback.textContent = "Enter at least one allowlisted cvar.";
      cfgFeedback.className = "text-dim mt-1 text-[11px]";
      cfgInput.setCustomValidity("Enter at least one allowlisted cvar.");
      return;
    }
    const { count, errors } = validateCfg(raw);
    if (errors.length > 0) {
      const suffix =
        errors.length > 3 ? ` (+${errors.length - 3} more)` : "";
      cfgFeedback.textContent = errors.slice(0, 3).join(" · ") + suffix;
      cfgFeedback.className = "text-negative mt-1 text-[11px]";
      cfgInput.setCustomValidity(errors[0]);
    } else if (count === 0) {
      cfgFeedback.textContent = "Enter at least one allowlisted cvar.";
      cfgFeedback.className = "text-dim mt-1 text-[11px]";
      cfgInput.setCustomValidity("Enter at least one allowlisted cvar.");
    } else {
      cfgFeedback.textContent = `Valid: ${count} allowlisted cvar${count === 1 ? "" : "s"}.`;
      cfgFeedback.className = "text-positive mt-1 text-[11px]";
      cfgInput.setCustomValidity("");
    }
  };

  if (cfgInput instanceof HTMLTextAreaElement) {
    cfgInput.addEventListener("input", renderFeedback);
    renderFeedback();
  }

  const presetForm = document.getElementById("preset-upsert-form");
  const presetSlugInput = document.getElementById("preset-slug-input");
  const presetBanner = document.getElementById("preset-editing-banner");
  const presetBannerSlug = presetBanner?.querySelector("[data-editing-preset-slug]");

  const scrollTarget = (el) => {
    if (typeof window.wfScrollIntoView === "function") {
      window.wfScrollIntoView(el, { block: "nearest" });
    } else if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  };

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const cancelPresetBtn = target.closest("[data-cancel-preset-edit]");
    if (cancelPresetBtn && presetForm instanceof HTMLFormElement) {
      presetForm.reset();
      if (presetSlugInput instanceof HTMLInputElement) {
        presetSlugInput.readOnly = false;
      }
      if (presetBanner) {
        presetBanner.hidden = true;
      }
      if (presetBannerSlug) {
        presetBannerSlug.textContent = "";
      }
      renderFeedback();
      return;
    }

    const editBtn = target.closest("[data-edit-preset]");
    if (editBtn && presetForm instanceof HTMLFormElement) {
      const setField = (name, val) => {
        const el = presetForm.elements.namedItem(name);
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          el.value = val;
        }
      };
      const setCheck = (name, checked) => {
        const el = presetForm.elements.namedItem(name);
        if (el instanceof HTMLInputElement) {
          el.checked = checked;
        }
      };
      const slug = editBtn.getAttribute("data-preset-slug") ?? "";
      setField("slug", slug);
      setField("name", editBtn.getAttribute("data-preset-name") ?? "");
      setField("description", editBtn.getAttribute("data-preset-desc") ?? "");
      setField("cfgContent", editBtn.getAttribute("data-preset-cfg") ?? "");
      setCheck("isDefault", editBtn.getAttribute("data-preset-default") === "true");
      setCheck("isActive", editBtn.getAttribute("data-preset-active") === "true");

      if (presetSlugInput instanceof HTMLInputElement) {
        presetSlugInput.readOnly = slug.length > 0;
      }
      if (presetBanner && slug) {
        presetBanner.hidden = false;
        if (presetBannerSlug) {
          presetBannerSlug.textContent = slug;
        }
      }

      renderFeedback();
      scrollTarget(presetForm);
      const nameInput = presetForm.elements.namedItem("name");
      if (nameInput instanceof HTMLInputElement) {
        nameInput.focus();
      }
      return;
    }

    const editPermBtn = target.closest("[data-edit-clip-perm]");
    if (editPermBtn) {
      const permForm = document.getElementById("clip-perm-form");
      if (!(permForm instanceof HTMLFormElement)) return;
      const steamId = editPermBtn.getAttribute("data-perm-steamid") ?? "";
      const inGame = editPermBtn.getAttribute("data-perm-ingame") === "true";
      const anyClip = editPermBtn.getAttribute("data-perm-any") === "true";
      const limit = editPermBtn.getAttribute("data-perm-limit") ?? "";
      const note = editPermBtn.getAttribute("data-perm-note") ?? "";
      const rawTiers = editPermBtn.getAttribute("data-perm-tiers") ?? "[]";

      let allowedTiers = [];
      try {
        const parsed = JSON.parse(rawTiers);
        if (Array.isArray(parsed)) {
          allowedTiers = parsed.map(String);
        }
      } catch {
        allowedTiers = [];
      }
      const tierSet = new Set(allowedTiers);

      const steamEl = permForm.elements.namedItem("steamId");
      if (steamEl instanceof HTMLInputElement) steamEl.value = steamId;
      const limitEl = permForm.elements.namedItem("dailyExportLimit");
      if (limitEl instanceof HTMLInputElement) limitEl.value = limit;
      const noteEl = permForm.elements.namedItem("note");
      if (noteEl instanceof HTMLInputElement) noteEl.value = note;
      const inGameEl = permForm.elements.namedItem("canIngameClip");
      if (inGameEl instanceof HTMLInputElement) inGameEl.checked = inGame;
      const anyEl = permForm.elements.namedItem("canExportAnyClip");
      if (anyEl instanceof HTMLInputElement) anyEl.checked = anyClip;

      permForm.querySelectorAll('input[name="allowedExportTiers"]').forEach((box) => {
        if (box instanceof HTMLInputElement) {
          box.checked = tierSet.has(box.value);
        }
      });

      scrollTarget(permForm);
      if (steamEl instanceof HTMLInputElement) {
        steamEl.focus();
      }
    }
  });

  // HUD Upload client-side size validation + submit lock
  const hudForm = document.querySelector("[data-hud-upload-form]");
  if (hudForm instanceof HTMLFormElement) {
    const MAX_PK3_BYTES = 120 * 1024 * 1024;
    const MAX_HUD_BYTES = 2 * 1024 * 1024;
    const fileInput = hudForm.querySelector('input[name="hud"]');
    const errBox = hudForm.querySelector("[data-hud-upload-error]");
    const submitBtn = hudForm.querySelector('button[type="submit"]');

    const clearHudErr = () => {
      if (errBox instanceof HTMLElement) {
        errBox.textContent = "";
        errBox.classList.add("hidden");
      }
    };

    if (fileInput instanceof HTMLInputElement) {
      fileInput.addEventListener("change", clearHudErr);
    }

    hudForm.addEventListener("submit", (event) => {
      clearHudErr();
      if (!(fileInput instanceof HTMLInputElement) || !fileInput.files?.[0]) {
        return;
      }
      const file = fileInput.files[0];
      const lower = file.name.toLowerCase();
      let errorMsg = "";
      if (lower.endsWith(".pk3")) {
        if (file.size > MAX_PK3_BYTES) {
          errorMsg = `.pk3 file "${file.name}" exceeds the 120 MB limit.`;
        }
      } else if (lower.endsWith(".hud")) {
        if (file.size > MAX_HUD_BYTES) {
          errorMsg = `.hud file "${file.name}" exceeds the 2 MB limit.`;
        }
      } else {
        errorMsg = "Select a .pk3 or .hud file.";
      }

      if (errorMsg) {
        event.preventDefault();
        if (errBox instanceof HTMLElement) {
          errBox.textContent = errorMsg;
          errBox.classList.remove("hidden");
        }
        return;
      }

      if (submitBtn instanceof HTMLButtonElement) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Uploading...";
      }
    });
  }
})();
