import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

export function loadWorkspaceEnv(): void {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), ".env"),
    resolve(process.cwd(), "../../.env"),
    resolve(currentDir, "../../../.env"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      dotenv.config({ path: candidate });
      return;
    }
  }
}

export function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const entryPath = resolve(entry);
  const currentPath = resolve(fileURLToPath(metaUrl));
  if (process.platform === "win32") {
    return entryPath.toLowerCase() === currentPath.toLowerCase();
  }
  return entryPath === currentPath;
}
