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
  let timer;

  const poll = async () => {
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
          window.location.reload();
          return;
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
    timer = window.setTimeout(poll, nextDelayMs);
  };

  timer = window.setTimeout(poll, 5000);
  void timer;
})();
