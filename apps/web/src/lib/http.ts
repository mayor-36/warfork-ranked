export const PUBLIC_CACHE_CONTROL =
  "public, max-age=15, stale-while-revalidate=30";

export interface JsonResponseOptions {
  cacheControl?: string;
}

export function jsonResponse(
  data: unknown,
  status = 200,
  options: JsonResponseOptions = {},
): Response {
  const cacheControl =
    options.cacheControl ??
    (status === 200 ? PUBLIC_CACHE_CONTROL : "no-store");

  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
    },
  });
}

export function errorResponse(
  code: string,
  message: string,
  status = 500,
): Response {
  return jsonResponse(
    {
      error: {
        code,
        message,
      },
    },
    status,
    { cacheControl: "no-store" },
  );
}
