/* global document, window, fetch, HTMLProgressElement */
// Strict-CSP live status polling for queued/running clip render jobs.
(() => {
  const root = document.querySelector('[data-clip-status][data-active="true"]');
  if (!root) return;
  const clipId = root.getAttribute("data-clip-id");
  if (!clipId) return;

  const startedAt = Date.now();
  const MAX_MS = 30 * 60 * 1000;
  let timer = 0;

  const poll = async () => {
    if (Date.now() - startedAt > MAX_MS) return;
    try {
      const resp = await fetch(`/api/v1/clips/${encodeURIComponent(clipId)}/status`, {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (resp.ok) {
        const data = await resp.json();
        const jobs = Array.isArray(data.activeJobs) ? data.activeJobs : [];
        if (jobs.length === 0) {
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
    timer = window.setTimeout(poll, 5000);
  };

  timer = window.setTimeout(poll, 5000);
  void timer;
})();
