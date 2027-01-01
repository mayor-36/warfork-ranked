/* global document, Event, HTMLInputElement, Element */
// Strict-CSP clip timeline editor: no inline scripts/styles; SVG updated via attributes only.
(() => {
  const root = document.getElementById("clip-editor");
  if (!root) return;

  const num = (name) => Number.parseFloat(root.dataset[name] ?? "0");
  const viewStart = num("viewStart");
  const viewEnd = num("viewEnd");
  const duration = num("duration");
  const autoStart = num("autoStart");
  const autoEnd = num("autoEnd");
  const width = num("width") || 1000;
  const span = Math.max(0.001, viewEnd - viewStart);

  let start = num("start");
  let end = num("end");

  const startInput = document.getElementById("clip-start-input");
  const endInput = document.getElementById("clip-end-input");
  const durationOut = document.getElementById("clip-duration-output");
  const rect = document.getElementById("clip-window-rect");
  const exportStart = document.getElementById("export-start-input");
  const exportEnd = document.getElementById("export-end-input");
  const errorEl = document.getElementById("clip-editor-error");

  const round1 = (n) => Math.round(n * 10) / 10;
  const fmt = (sec) => {
    const tenths = Math.round(Math.max(0, sec) * 10);
    const m = Math.floor(tenths / 600);
    const rem = tenths - m * 600;
    return `${m}:${String(Math.floor(rem / 10)).padStart(2, "0")}.${rem % 10}`;
  };
  const parse = (raw) => {
    const v = String(raw).trim();
    if (/^\d{1,5}(\.\d{1,3})?$/.test(v)) return Number.parseFloat(v);
    const m = /^(\d{1,3}):([0-5]\d)(\.\d{1,3})?$/.exec(v);
    if (m) {
      return Number.parseInt(m[1], 10) * 60 + Number.parseInt(m[2], 10) +
        (m[3] ? Number.parseFloat(`0${m[3]}`) : 0);
    }
    return null;
  };
  const xOf = (sec) =>
    Math.min(width, Math.max(0, ((sec - viewStart) / span) * width));

  const setValidationError = (msg) => {
    if (!errorEl) return;
    if (msg) {
      errorEl.textContent = msg;
      errorEl.removeAttribute("hidden");
    } else {
      errorEl.textContent = "";
      errorEl.setAttribute("hidden", "");
    }
  };

  // `moved` is which edge the user changed; the opposite edge yields when bounds break.
  const clamp = (moved) => {
    start = round1(Math.min(Math.max(0, start), duration));
    end = round1(Math.min(Math.max(0, end), duration));
    if (end - start > 60) {
      if (moved === "start") end = round1(Math.min(duration, start + 60));
      else start = round1(Math.max(0, end - 60));
    }
    if (end - start < 1) {
      if (moved === "start") {
        end = round1(Math.min(duration, start + 1));
        start = round1(Math.max(0, end - 1));
      } else {
        start = round1(Math.max(0, end - 1));
        end = round1(Math.min(duration, start + 1));
      }
    }
  };

  const customChecked = () => {
    const radio = document.querySelector('input[name="timing"][value="custom"]');
    return radio instanceof HTMLInputElement && radio.checked;
  };

  const selectCustomTiming = () => {
    const radio = document.querySelector('input[name="timing"][value="custom"]');
    if (radio instanceof HTMLInputElement && !radio.checked) {
      radio.checked = true;
    }
  };

  const render = (syncCustom = false) => {
    if (startInput instanceof HTMLInputElement) startInput.value = fmt(start);
    if (endInput instanceof HTMLInputElement) endInput.value = fmt(end);
    if (durationOut) durationOut.textContent = fmt(end - start);
    if (rect) {
      const x = xOf(start);
      rect.setAttribute("x", String(x));
      rect.setAttribute("width", String(Math.max(1, xOf(end) - x)));
    }
    if (syncCustom && !(startInput instanceof HTMLInputElement)) {
      selectCustomTiming();
    }
    if (customChecked()) {
      if (exportStart instanceof HTMLInputElement) exportStart.value = fmt(start);
      if (exportEnd instanceof HTMLInputElement) exportEnd.value = fmt(end);
    }
  };

  const onMarker = (target) => {
    const sec = Number.parseFloat(target.getAttribute("data-sec") ?? "");
    if (!Number.isFinite(sec)) return;
    setValidationError("");
    if (sec < (start + end) / 2) {
      start = Math.max(0, sec - 5);
      clamp("start");
    } else {
      end = Math.min(duration, sec + 3);
      clamp("end");
    }
    render(true);
  };

  const handleTimeInput = (input, isStart, isExport = false) => {
    const raw = input.value;
    const v = parse(raw);
    if (v === null) {
      setValidationError(
        `Invalid timestamp "${raw.trim()}". Use seconds (e.g. 42.5) or M:SS.s (e.g. 1:23.0).`,
      );
      render();
      return;
    }
    if (v < 0 || v > duration) {
      setValidationError(
        `Timestamp clamped to demo bounds (0:00.0 – ${fmt(duration)}).`,
      );
    } else if (isStart && end - v > 60) {
      setValidationError("Clip duration is capped at 60.0s; end adjusted.");
    } else if (!isStart && v - start > 60) {
      setValidationError("Clip duration is capped at 60.0s; start adjusted.");
    } else if (isStart && end - v < 1) {
      setValidationError("Minimum clip duration is 1.0s; end adjusted.");
    } else if (!isStart && v - start < 1) {
      setValidationError("Minimum clip duration is 1.0s; start adjusted.");
    } else {
      setValidationError("");
    }

    if (isExport) {
      selectCustomTiming();
    }
    if (isStart) {
      start = v;
      clamp("start");
    } else {
      end = v;
      clamp("end");
    }
    render();
  };

  root.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const marker = target.closest("[data-sec]");
    if (marker) {
      onMarker(marker);
      return;
    }
    const shift = target.closest("[data-clip-shift]");
    if (shift) {
      setValidationError("");
      const dir = shift.getAttribute("data-clip-shift");
      if (dir === "earlier") {
        start = Math.max(0, start - 5);
        clamp("start");
      } else if (dir === "later") {
        start = Math.min(end - 1, start + 5);
        clamp("start");
      } else if (dir === "shorter") {
        end = Math.max(start + 1, end - 5);
        clamp("end");
      } else {
        end = Math.min(duration, end + 5);
        clamp("end");
      }
      render(true);
      return;
    }
    if (target.closest("[data-clip-reset]")) {
      setValidationError("");
      start = autoStart;
      end = autoEnd;
      clamp("end");
      render(true);
    }
  });

  root.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.target;
    if (target instanceof Element && target.hasAttribute("data-sec")) {
      event.preventDefault();
      onMarker(target);
    }
  });

  if (startInput instanceof HTMLInputElement) {
    startInput.addEventListener("change", () => {
      handleTimeInput(startInput, true, false);
    });
  }
  if (endInput instanceof HTMLInputElement) {
    endInput.addEventListener("change", () => {
      handleTimeInput(endInput, false, false);
    });
  }

  if (exportStart instanceof HTMLInputElement) {
    exportStart.addEventListener("change", () => {
      handleTimeInput(exportStart, true, true);
    });
  }
  if (exportEnd instanceof HTMLInputElement) {
    exportEnd.addEventListener("change", () => {
      handleTimeInput(exportEnd, false, true);
    });
  }

  document.querySelectorAll('input[name="timing"]').forEach((el) => {
    el.addEventListener("change", () => {
      setValidationError("");
      if (customChecked()) {
        render();
      } else {
        const initialStart = num("start");
        const initialEnd = num("end");
        if (exportStart instanceof HTMLInputElement) exportStart.value = fmt(initialStart);
        if (exportEnd instanceof HTMLInputElement) exportEnd.value = fmt(initialEnd);
      }
    });
  });

  void Event;
  render();
})();
