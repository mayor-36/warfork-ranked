/* global document, window, HTMLInputElement, HTMLElement */
// Strict-CSP live WarforkName preview & local-time expiry countdown for /profile and /profile/discord.
(() => {
  function parseWarforkSegments(raw) {
    const str = String(raw || "");
    const segments = [];
    let currentColor = null;
    let buffer = "";
    for (let i = 0; i < str.length; i += 1) {
      if (str[i] === "^" && i + 1 < str.length) {
        const next = str[i + 1];
        if (next >= "0" && next <= "9") {
          if (buffer.length > 0) {
            segments.push({ text: buffer, colorCode: currentColor });
            buffer = "";
          }
          currentColor = next;
          i += 1;
          continue;
        }
      }
      buffer += str[i];
    }
    if (buffer.length > 0) {
      segments.push({ text: buffer, colorCode: currentColor });
    }
    return segments;
  }

  function renderWarforkNameInto(container, raw) {
    const segments = parseWarforkSegments(raw);
    const clean = segments.map((s) => s.text).join("").trim();
    if (segments.length === 0 || clean.length === 0) {
      container.textContent = "Unnamed";
      return;
    }
    if (segments.length === 1) {
      const seg = segments[0];
      if (seg.colorCode !== null) {
        const span = document.createElement("span");
        span.className = `wf-c-${seg.colorCode}`;
        span.textContent = seg.text;
        container.replaceChildren(span);
      } else {
        container.textContent = seg.text;
      }
      return;
    }
    const sr = document.createElement("span");
    sr.className = "sr-only";
    sr.textContent = clean;

    const visual = document.createElement("span");
    visual.setAttribute("aria-hidden", "true");
    for (const seg of segments) {
      if (seg.colorCode !== null) {
        const span = document.createElement("span");
        span.className = `wf-c-${seg.colorCode}`;
        span.textContent = seg.text;
        visual.appendChild(span);
      } else {
        visual.appendChild(document.createTextNode(seg.text));
      }
    }
    container.replaceChildren(sr, visual);
  }

  // 1. Live WarforkName preview on /profile
  const nameInput = document.getElementById("profile-preferred-name");
  const previewTarget = document.querySelector("[data-profile-name-preview]");
  if (
    nameInput instanceof HTMLInputElement &&
    previewTarget instanceof HTMLElement
  ) {
    const fallbackRaw =
      previewTarget.getAttribute("data-fallback-raw") || "Unnamed";
    const syncPreview = () => {
      const val = nameInput.value.trim();
      renderWarforkNameInto(previewTarget, val.length > 0 ? nameInput.value : fallbackRaw);
    };
    nameInput.addEventListener("input", syncPreview);
    syncPreview();
  }

  // 2. Local time formatting & live expiry countdown on /profile/discord
  const localTimeEls = document.querySelectorAll("time[data-local-time]");
  for (const el of localTimeEls) {
    const iso = el.getAttribute("datetime");
    if (!iso) continue;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) continue;
    try {
      const formatted = new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(d);
      el.textContent = formatted;
    } catch {
      // keep SSR UTC fallback
    }
  }

  const countdownEl = document.querySelector("[data-discord-countdown]");
  if (countdownEl instanceof HTMLElement) {
    const expiresAtMs = Number.parseInt(
      countdownEl.getAttribute("data-expires-ms") || "",
      10,
    );
    if (Number.isFinite(expiresAtMs)) {
      const updateCountdown = () => {
        const remainingSec = Math.max(
          0,
          Math.floor((expiresAtMs - Date.now()) / 1000),
        );
        if (remainingSec <= 0) {
          countdownEl.textContent = "Expired — generate a new code on /profile.";
          return false;
        }
        const mins = Math.floor(remainingSec / 60);
        const secs = remainingSec % 60;
        countdownEl.textContent = `${mins}m ${String(secs).padStart(2, "0")}s remaining`;
        return true;
      };
      if (updateCountdown()) {
        const intervalId = window.setInterval(() => {
          if (!updateCountdown()) {
            window.clearInterval(intervalId);
          }
        }, 1000);
      }
    }
  }
})();
