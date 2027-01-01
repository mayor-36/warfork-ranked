import type { APIContext } from "astro";
import { competitionSlugSchema } from "@warfork-ranked/shared";
import type { Database } from "@warfork-ranked/db";
import { formString, redirectWithStatus } from "../admin/pageHelpers.js";
import { getPlayerDb } from "../db.js";
import { getWebEnv, type WebEnv } from "../env.js";
import {
  appendClearPlayerCookies,
  hasPlayerSessionCookie,
  resolvePlayerSession,
  verifyPlayerCsrfToken,
  type AuthenticatedPlayerSession,
} from "../playerSession.js";
import {
  COMPETITION_ERROR_MESSAGES,
  COMPETITION_NOTICE_MESSAGES,
  type CompetitionErrorCode,
  type CompetitionNoticeCode,
} from "./messages.js";

export interface CompetitionPlayerActionContext {
  slug: string;
  player: AuthenticatedPlayerSession;
  playerDb: Database;
  env: WebEnv;
  formData: FormData;
  wantsJson: boolean;
}

export type CompetitionPlayerActionResult =
  | { ok: true; ctx: CompetitionPlayerActionContext }
  | { ok: false; response: Response };

export function requestWantsJson(request: Request): boolean {
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("application/json");
}

function jsonNoStore(body: unknown, status: number, extraHeaders?: Headers): Response {
  const headers = extraHeaders ? new Headers(extraHeaders) : new Headers();
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store, private");
  return new Response(JSON.stringify(body), { status, headers });
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function sanitizeCompetitionReturnPath(
  raw: string | null | undefined,
  fallbackSlug: string,
): string {
  const fallback = `/competitions/${encodeURIComponent(fallbackSlug)}`;
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 512 ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    hasControlChars(trimmed)
  ) {
    return fallback;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://warforkranked.local");
  } catch {
    return fallback;
  }
  if (parsed.origin !== "https://warforkranked.local") {
    return fallback;
  }
  if (parsed.pathname !== "/competitions") {
    return fallback;
  }
  parsed.searchParams.delete("notice");
  parsed.searchParams.delete("error");
  const qs = parsed.searchParams.toString();
  return qs ? `/competitions?${qs}` : "/competitions";
}

export function competitionActionErrorResponse(
  request: Request,
  slug: string | null,
  status: number,
  code: CompetitionErrorCode,
  extraHeaders?: Headers,
  returnTo?: string | null,
): Response {
  const message = COMPETITION_ERROR_MESSAGES[code];
  if (requestWantsJson(request)) {
    return jsonNoStore({ ok: false, code, error: message }, status, extraHeaders);
  }
  if (status === 401 || status === 403 || status === 404) {
    if (slug && (code === "banned" || code === "account_merged" || code === "disqualified" || code === "closed" || code === "check_in_closed" || code === "not_registered" || code === "bracket_locked")) {
      const target = sanitizeCompetitionReturnPath(returnTo, slug);
      const res = redirectWithStatus(target, {
        error: code,
      });
      if (extraHeaders) {
        extraHeaders.forEach((value, key) => res.headers.append(key, value));
      }
      return res;
    }
    const headers = extraHeaders ? new Headers(extraHeaders) : new Headers();
    headers.set("Content-Type", "text/plain; charset=utf-8");
    headers.set("Cache-Control", "no-store, private");
    return new Response(message, { status, headers });
  }
  if (slug) {
    const target = sanitizeCompetitionReturnPath(returnTo, slug);
    return redirectWithStatus(target, {
      error: code,
    });
  }
  const headers = extraHeaders ? new Headers(extraHeaders) : new Headers();
  headers.set("Content-Type", "text/plain; charset=utf-8");
  headers.set("Cache-Control", "no-store, private");
  return new Response(message, { status, headers });
}

export function competitionActionSuccessResponse(
  request: Request,
  slug: string,
  code: CompetitionNoticeCode,
  extra?: Record<string, unknown>,
  returnTo?: string | null,
): Response {
  if (requestWantsJson(request)) {
    return jsonNoStore(
      {
        ok: true,
        code,
        message: COMPETITION_NOTICE_MESSAGES[code],
        ...extra,
      },
      200,
    );
  }
  const target = sanitizeCompetitionReturnPath(returnTo, slug);
  return redirectWithStatus(target, {
    notice: code,
  });
}

export async function requireCompetitionPlayerAction(
  context: Pick<APIContext, "request" | "params">,
): Promise<CompetitionPlayerActionResult> {
  const rawSlug = String(context.params.slug ?? "").trim().toLowerCase();
  const parsedSlug = competitionSlugSchema.safeParse(rawSlug);
  if (!parsedSlug.success) {
    return {
      ok: false,
      response: competitionActionErrorResponse(
        context.request,
        null,
        404,
        "not_found",
      ),
    };
  }
  const slug = parsedSlug.data;

  const env = getWebEnv();
  if (!hasPlayerSessionCookie(context.request, env)) {
    return {
      ok: false,
      response: competitionActionErrorResponse(
        context.request,
        slug,
        401,
        "auth_required",
      ),
    };
  }

  const playerDb = getPlayerDb();
  const player = await resolvePlayerSession(playerDb, context.request, env);
  if (!player) {
    const headers = new Headers();
    appendClearPlayerCookies(headers, env);
    return {
      ok: false,
      response: competitionActionErrorResponse(
        context.request,
        slug,
        401,
        "auth_required",
        headers,
      ),
    };
  }

  let formData: FormData;
  try {
    formData = await context.request.formData();
  } catch {
    return {
      ok: false,
      response: competitionActionErrorResponse(
        context.request,
        slug,
        400,
        "invalid_action",
      ),
    };
  }

  if (!verifyPlayerCsrfToken(player, formString(formData, "_csrf"))) {
    return {
      ok: false,
      response: competitionActionErrorResponse(
        context.request,
        slug,
        403,
        "invalid_csrf",
      ),
    };
  }

  return {
    ok: true,
    ctx: {
      slug,
      player,
      playerDb,
      env,
      formData,
      wantsJson: requestWantsJson(context.request),
    },
  };
}
