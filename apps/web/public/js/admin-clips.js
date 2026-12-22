/* global document, window, HTMLFormElement, HTMLInputElement, HTMLTextAreaElement, Element */
// Strict-CSP client helper for /admin/clips: confirmation prompts, live .cfg
// preset allowlist validation feedback, and preset edit prefill.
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
      return;
    }
    const { count, errors } = validateCfg(raw);
    if (errors.length > 0) {
      cfgFeedback.textContent = errors.slice(0, 3).join(" · ");
      cfgFeedback.className = "text-negative mt-1 text-[11px]";
    } else if (count === 0) {
      cfgFeedback.textContent = "Enter at least one allowlisted cvar.";
      cfgFeedback.className = "text-dim mt-1 text-[11px]";
    } else {
      cfgFeedback.textContent = `Valid: ${count} allowlisted cvar${count === 1 ? "" : "s"}.`;
      cfgFeedback.className = "text-positive mt-1 text-[11px]";
    }
  };

  if (cfgInput instanceof HTMLTextAreaElement) {
    cfgInput.addEventListener("input", renderFeedback);
    renderFeedback();
  }

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const editBtn = target.closest("[data-edit-preset]");
    if (editBtn) {
      const form = document.getElementById("preset-upsert-form");
      if (!(form instanceof HTMLFormElement)) return;
      const setField = (name, val) => {
        const el = form.elements.namedItem(name);
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          el.value = val;
        }
      };
      const setCheck = (name, checked) => {
        const el = form.elements.namedItem(name);
        if (el instanceof HTMLInputElement) {
          el.checked = checked;
        }
      };
      setField("slug", editBtn.getAttribute("data-preset-slug") ?? "");
      setField("name", editBtn.getAttribute("data-preset-name") ?? "");
      setField("description", editBtn.getAttribute("data-preset-desc") ?? "");
      setField("cfgContent", editBtn.getAttribute("data-preset-cfg") ?? "");
      setCheck("isDefault", editBtn.getAttribute("data-preset-default") === "true");
      setCheck("isActive", editBtn.getAttribute("data-preset-active") === "true");
      renderFeedback();
      form.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  });

  document.addEventListener("submit", (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const message = form.getAttribute("data-confirm");
    if (message && !window.confirm(message)) {
      event.preventDefault();
    }
  });
})();
