import type { APIContext } from "astro";
import { extractClientIp } from "../rateLimit.js";
import type { WebEnv } from "../env.js";
import { verifyCsrfToken, type AuthenticatedAdminSession } from "./session.js";

export function getAdminClientIp(
  context: Pick<APIContext, "request" | "clientAddress">,
  env: Pick<WebEnv, "trustCloudflareProxy">,
): string {
  return extractClientIp(
    context.request,
    context.clientAddress,
    env.trustCloudflareProxy,
  );
}

export function redirectWithStatus(
  path: string,
  params: { notice?: string; error?: string },
): Response {
  const qs = new URLSearchParams();
  if (params.notice) {
    qs.set("notice", params.notice);
  }
  if (params.error) {
    qs.set("error", params.error);
  }
  const suffix = qs.toString();
  const hashIndex = path.indexOf("#");
  const basePath = hashIndex >= 0 ? path.slice(0, hashIndex) : path;
  const fragment = hashIndex >= 0 ? path.slice(hashIndex) : "";
  const sep = basePath.includes("?") ? "&" : "?";
  const location = suffix ? `${basePath}${sep}${suffix}${fragment}` : path;
  return new Response(null, {
    status: 303,
    headers: {
      Location: location,
      "Cache-Control": "no-store, private",
    },
  });
}

export function assertValidFormCsrf(
  session: AuthenticatedAdminSession,
  formData: FormData,
): void {
  const rawToken = formData.get("_csrf");
  const token = typeof rawToken === "string" ? rawToken : null;
  if (!verifyCsrfToken(session, token)) {
    throw new Error("Invalid or missing CSRF token.");
  }
}

export function formString(formData: FormData, key: string): string {
  const v = formData.get(key);
  return typeof v === "string" ? v.trim() : "";
}

export function formBoolean(formData: FormData, key: string): boolean {
  const v = formData.get(key);
  if (typeof v !== "string") {
    return false;
  }
  const lower = v.trim().toLowerCase();
  return lower === "true" || lower === "1" || lower === "on" || lower === "yes";
}
