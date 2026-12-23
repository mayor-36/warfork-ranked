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

const SENSITIVE_KEY_REGEX =
  /password|secret|token|authorization|cookie|params|rcon|database_?url|api_?key|private_?key/i;
const PG_URL_CRED_REGEX = /\b(postgres(?:ql)?:\/\/)([^:@\s]+):([^@\s]+)@/gi;
const BEARER_REGEX = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const DRIZZLE_PARAMS_SUFFIX_REGEX = /\n?params:\s*.*$/is;

export function scrubSensitiveString(text: string): string {
  return text
    .replace(PG_URL_CRED_REGEX, "$1$2:[REDACTED]@")
    .replace(BEARER_REGEX, "Bearer [REDACTED]")
    .replace(DRIZZLE_PARAMS_SUFFIX_REGEX, " [params redacted]");
}

export function redactLogValue(value: unknown, depth = 0): unknown {
  if (depth > 6) {
    return "[TRUNCATED]";
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return scrubSensitiveString(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactLogValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_REGEX.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return scrubSensitiveString(String(value));
}

export function serializeError(err: unknown): {
  message: string;
  name?: string;
  code?: string;
} {
  if (err instanceof Error) {
    const record = err as Error & { code?: unknown; cause?: { code?: unknown } };
    const code = record.code ?? record.cause?.code;
    return {
      name: err.name,
      message: scrubSensitiveString(err.message),
      ...(typeof code === "string" || typeof code === "number"
        ? { code: String(code) }
        : {}),
    };
  }
  return { message: scrubSensitiveString(String(err)) };
}

export function createJsonLogger(options: JsonLoggerOptions = {}): Logger {
  const service = options.service ?? "warfork-ranked-bot";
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
    const safeFields = fields
      ? (redactLogValue(fields) as Record<string, unknown>)
      : undefined;
    const payload: Record<string, unknown> = {
      timestamp: now().toISOString(),
      level,
      service,
      event,
      ...safeFields,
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
