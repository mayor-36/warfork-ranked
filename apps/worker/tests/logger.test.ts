import { describe, expect, it } from "vitest";
import {
  MAX_SERIALIZED_ERROR_MESSAGE_LENGTH,
  sanitizeErrorMessage,
  serializeError,
} from "../src/logger.js";

describe("Worker logger error sanitization (M9)", () => {
  it("strips Drizzle bound params from error messages so raw_json and secrets are never logged", () => {
    const rawMsg =
      'Failed query: insert into "matches" ("match_uuid", "raw_json") values ($1, $2)\nparams: 1787850600_duel_wfdm12_a4f9c2,{"secret":"super_sensitive_token_hash"}';

    const sanitized = sanitizeErrorMessage(rawMsg);
    expect(sanitized).toContain('Failed query: insert into "matches"');
    expect(sanitized).toContain("[params redacted]");
    expect(sanitized).not.toContain("super_sensitive_token_hash");
    expect(sanitized).not.toContain("\nparams:");
  });

  it("truncates overly long error messages", () => {
    const huge = `Database error: ${"x".repeat(2000)}`;
    const sanitized = sanitizeErrorMessage(huge);
    expect(sanitized.length).toBeLessThanOrEqual(
      MAX_SERIALIZED_ERROR_MESSAGE_LENGTH + "...[truncated]".length,
    );
    expect(sanitized.endsWith("...[truncated]")).toBe(true);
  });

  it("preserves underlying PostgreSQL error codes from Error.cause while redacting params", () => {
    const pgCause = Object.assign(new Error("value out of range for type integer"), {
      code: "22003",
    });
    const drizzleErr = Object.assign(
      new Error('Failed query: insert into "matches" ...\nparams: [999999999999, "secret_rcon_enc"]'),
      { cause: pgCause },
    );

    const serialized = serializeError(drizzleErr);
    expect(serialized.code).toBe("22003");
    expect(serialized.message).toContain("[params redacted]");
    expect(serialized.message).toContain("value out of range for type integer");
    expect(serialized.message).not.toContain("secret_rcon_enc");
  });
});
