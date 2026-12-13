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

export function serializeError(err: unknown): {
  message: string;
  name?: string;
  code?: string;
} {
  if (err instanceof Error) {
    const record = err as Error & { code?: unknown };
    return {
      name: err.name,
      message: err.message,
      ...(typeof record.code === "string" || typeof record.code === "number"
        ? { code: String(record.code) }
        : {}),
    };
  }
  return { message: String(err) };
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
