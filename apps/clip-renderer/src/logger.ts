export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export const MAX_SERIALIZED_ERROR_MESSAGE_LENGTH = 512;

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
  name: string;
  message: string;
  stack?: string;
} {
  if (err instanceof Error) {
    const sanitizedStack = err.stack
      ? sanitizeErrorMessage(err.stack, 2_048)
      : undefined;
    return {
      name: err.name,
      message: sanitizeErrorMessage(err.message),
      ...(sanitizedStack ? { stack: sanitizedStack } : {}),
    };
  }
  let raw: string;
  if (typeof err === "string") {
    raw = err;
  } else {
    try {
      raw = JSON.stringify(err) ?? String(err);
    } catch {
      raw = String(err);
    }
  }
  return {
    name: "Error",
    message: sanitizeErrorMessage(raw),
  };
}

export function createJsonLogger(
  baseFields: Record<string, unknown> = { service: "warfork-clip-renderer" },
): Logger {
  const emit = (
    level: LogLevel,
    event: string,
    fields?: Record<string, unknown>,
  ): void => {
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      ...baseFields,
      event,
      ...fields,
    });
    if (level === "error") {
      console.error(line);
    } else if (level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  };

  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}

export const defaultLogger = createJsonLogger();
