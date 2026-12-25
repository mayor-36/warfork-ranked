export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface JsonLoggerOptions {
  service?: string;
  writeStdout?: (line: string) => void;
  writeStderr?: (line: string) => void;
  now?: () => Date;
}

export const MAX_SERIALIZED_ERROR_MESSAGE_LENGTH = 512;

/**
 * Strips Drizzle/pg bound parameter dumps (`\nparams: ...`) from error messages
 * so large `raw_json` payloads, token hashes, or encrypted RCON values never
 * leak into logs, and truncates long messages.
 */
export function sanitizeErrorMessage(
  rawMessage: string,
  maxLength = MAX_SERIALIZED_ERROR_MESSAGE_LENGTH,
): string {
  const paramsMatch = /\r?\nparams:/i.exec(rawMessage);
  let cleaned =
    paramsMatch !== null
      ? `${rawMessage.slice(0, paramsMatch.index)} [params redacted]`
      : rawMessage;

  if (cleaned.length > maxLength) {
    cleaned = `${cleaned.slice(0, maxLength)}...[truncated]`;
  }
  return cleaned;
}

export function serializeError(err: unknown): {
  message: string;
  name?: string;
  code?: string;
} {
  if (err instanceof Error) {
    const record = err as Error & {
      code?: unknown;
      cause?: unknown;
    };
    const causeRecord =
      record.cause && typeof record.cause === "object"
        ? (record.cause as { code?: unknown; message?: unknown })
        : undefined;
    const rawCode = record.code ?? causeRecord?.code;

    let message = sanitizeErrorMessage(err.message);
    if (
      typeof causeRecord?.message === "string" &&
      causeRecord.message.trim().length > 0
    ) {
      const sanitizedCause = sanitizeErrorMessage(causeRecord.message, 256);
      if (!message.includes(sanitizedCause)) {
        message = sanitizeErrorMessage(`${message} (cause: ${sanitizedCause})`);
      }
    }

    return {
      name: err.name,
      message,
      ...(typeof rawCode === "string" || typeof rawCode === "number"
        ? { code: String(rawCode) }
        : {}),
    };
  }
  return { message: sanitizeErrorMessage(String(err)) };
}

export function createJsonLogger(options: JsonLoggerOptions = {}): Logger {
  const service = options.service ?? "warfork-ranked-worker";
  const writeStdout =
    options.writeStdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const writeStderr =
    options.writeStderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = options.now ?? (() => new Date());

  const emit = (
    level: LogLevel,
    event: string,
    fields?: Record<string, unknown>,
  ): void => {
    const payload: Record<string, unknown> = {
      timestamp: now().toISOString(),
      level,
      service,
      event,
      ...fields,
    };

    const line = JSON.stringify(payload);
    if (level === "error") {
      writeStderr(line);
    } else {
      writeStdout(line);
    }
  };

  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}

export const defaultLogger: Logger = createJsonLogger();
