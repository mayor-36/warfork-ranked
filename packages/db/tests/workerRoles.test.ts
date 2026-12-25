import { describe, expect, it } from "vitest";
import {
  DEFAULT_CLIP_RENDERER_DB_USER,
  DEFAULT_WORKER_DB_USER,
  ensureClipRendererRole,
  ensureWorkerRole,
} from "../src/index.js";

describe("Least-privilege worker and clip-renderer DB roles (M14)", () => {
  it("skips cleanly when password is empty and validates role names strictly", async () => {
    const workerRes = await ensureWorkerRole({
      workerUser: DEFAULT_WORKER_DB_USER,
      workerPassword: "",
    });
    expect(workerRes).toEqual({
      status: "skipped",
      role: "warfork_worker",
    });

    const rendererRes = await ensureClipRendererRole({
      clipRendererUser: DEFAULT_CLIP_RENDERER_DB_USER,
      clipRendererPassword: "",
    });
    expect(rendererRes).toEqual({
      status: "skipped",
      role: "warfork_clip_renderer",
    });

    await expect(
      ensureWorkerRole({
        workerUser: "bad;role--",
        workerPassword: "secret",
      }),
    ).rejects.toThrow(/Invalid PostgreSQL role name/);

    await expect(
      ensureClipRendererRole({
        clipRendererUser: "bad role!",
        clipRendererPassword: "secret",
      }),
    ).rejects.toThrow(/Invalid PostgreSQL role name/);
  });
});
