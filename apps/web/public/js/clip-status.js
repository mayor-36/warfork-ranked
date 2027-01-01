/* global document, window, fetch, HTMLProgressElement */
// Strict-CSP live status polling for queued/running clip render jobs.
(() => {
  const root = document.querySelector('[data-clip-status][data-active="true"]');
  if (!root) return;
  const clipId = root.getAttribute("data-clip-id");
  if (!clipId) return;

  const trackedIds = new Set(
    Array.from(root.querySelectorAll("[data-job-id]"))
      .map((el) => Number.parseInt(el.getAttribute("data-job-id") ?? "", 10))
      .filter((id) => Number.isFinite(id)),
  );

  const startedAt = Date.now();
  const MAX_MS = 30 * 60 * 1000;
  let timer = 0;
  let finished = false;

  function showCompletionBanner() {
    if (finished || root.querySelector("[data-clip-complete-banner]")) return;
    finished = true;

    const banner = document.createElement("div");
    banner.setAttribute("data-clip-complete-banner", "");
    banner.setAttribute("role", "status");
    banner.className =
      "border-positive/60 bg-positive/10 text-ink flex flex-wrap items-center justify-between gap-3 border px-3 py-2 text-sm";

    const msg = document.createElement("span");
    msg.textContent = "Render complete — Reload to view updated clip";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "border-positive/70 bg-positive/15 text-positive hover:bg-positive/25 wf-touch-target cursor-pointer border px-3 py-1 text-xs font-semibold";
    btn.textContent = "Reload";
    btn.addEventListener("click", () => {
      window.location.reload();
    });

    banner.append(msg, btn);
    root.prepend(banner);
  }

  const scheduleNext = (delayMs) => {
    if (finished || document.hidden) return;
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      void poll();
    }, delayMs);
  };

  const poll = async () => {
    if (finished || document.hidden) return;
    if (Date.now() - startedAt > MAX_MS) return;
    let nextDelayMs = 5000;
    try {
      const resp = await fetch(`/api/v1/clips/${encodeURIComponent(clipId)}/status`, {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
        return;
      }
      if (resp.status === 429) {
        const retryAfter = Number.parseInt(resp.headers.get("Retry-After") ?? "", 10);
        nextDelayMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(60_000, retryAfter * 1000)
          : 15_000;
      } else if (resp.ok) {
        const data = await resp.json();
        const jobs = Array.isArray(data.activeJobs) ? data.activeJobs : [];
        const currentIds = new Set(jobs.map((j) => Number(j.id)));
        const anyCompleted =
          jobs.length === 0 ||
          Array.from(trackedIds).some((id) => !currentIds.has(id));
        if (anyCompleted) {
          for (const row of root.querySelectorAll("[data-job-id]")) {
            const id = Number.parseInt(row.getAttribute("data-job-id") ?? "", 10);
            if (!currentIds.has(id)) {
              row.remove();
            }
          }
          showCompletionBanner();
          if (jobs.length === 0) {
            return;
          }
        }
        for (const job of jobs) {
          const row = root.querySelector(`[data-job-id="${job.id}"]`);
          if (!row) continue;
          const progress = row.querySelector("[data-job-progress]");
          if (progress instanceof HTMLProgressElement) {
            progress.value = Number(job.progressPct) || 0;
          }
          const stage = row.querySelector("[data-job-stage]");
          if (stage) {
            stage.textContent =
              job.status === "queued"
                ? `#${job.queuePosition ?? 1} in queue`
                : String(job.stageText ?? "running");
          }
        }
      }
    } catch {
      // transient network error; retry on next tick
    }
    scheduleNext(nextDelayMs);
  };

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (timer) {
        window.clearTimeout(timer);
        timer = 0;
      }
    } else if (!finished) {
      scheduleNext(500);
    }
  });

  scheduleNext(5000);
})();
