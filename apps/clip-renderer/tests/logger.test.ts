import { describe, expect, it } from "vitest";
import {
  sanitizeErrorMessage,
  serializeError,
} from "../src/logger.js";

describe("Clip-renderer logger error sanitization (M9)", () => {
  it("strips Drizzle params from error messages and stack traces", () => {
    const err = new Error(
      'Failed query: update "clip_render_jobs" set "error_text" = $1\nparams: huge_secret_blob',
    );
    const serialized = serializeError(err);
    expect(serialized.message).toContain("[params redacted]");
    expect(serialized.message).not.toContain("huge_secret_blob");
    if (serialized.stack) {
      expect(serialized.stack).not.toContain("huge_secret_blob");
    }
  });

  it("truncates very long messages", () => {
    const out = sanitizeErrorMessage("a".repeat(1000), 100);
    expect(out).toBe(`${"a".repeat(100)}...[truncated]`);
  });
});
