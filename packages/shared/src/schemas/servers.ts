import { z } from "zod";
import { normalizeRegionSlug, REGIONS } from "../warfork/regions.js";

const SERVER_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SFTP_USERNAME_REGEX = /^[a-z_][a-z0-9._-]{0,63}$/i;
const SSH_SHA256_FINGERPRINT_REGEX = /^SHA256:[A-Za-z0-9+/]{43}=?$/;

function isPlaceholderHostOrUser(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return (
    lower.length === 0 ||
    lower.startsWith("your_") ||
    lower.startsWith("your.")
  );
}

const STRICT_IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const STRICT_HOSTNAME_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isStrictHostnameOrIpv4(value: string): boolean {
  if (value.length === 0 || value.length > 253) {
    return false;
  }
  if (STRICT_IPV4_REGEX.test(value)) {
    return true;
  }
  if (value.endsWith(".")) {
    return false;
  }
  const labels = value.split(".");
  if (labels.length === 0) {
    return false;
  }
  // Reject all-numeric final label when not valid dotted IPv4
  const lastLabel = labels[labels.length - 1] ?? "";
  if (/^\d+$/.test(lastLabel)) {
    return false;
  }
  return labels.every((label) => STRICT_HOSTNAME_LABEL_REGEX.test(label));
}

function isSafeServerHost(value: string): boolean {
  if (isPlaceholderHostOrUser(value)) {
    return false;
  }
  return isStrictHostnameOrIpv4(value);
}

const IPV6_HEX_GROUP_REGEX = /^[0-9a-fA-F]{1,4}$/;

function isValidBareIpv6(value: string): boolean {
  if (!value.includes(":") || !/^[0-9a-fA-F:]+$/.test(value)) {
    return false;
  }
  if (value === "::" || value.includes(":::")) {
    return false;
  }
  const doubleColonParts = value.split("::");
  if (doubleColonParts.length > 2) {
    return false;
  }
  if (doubleColonParts.length === 1) {
    const groups = value.split(":");
    return (
      groups.length === 8 &&
      groups.every((g) => IPV6_HEX_GROUP_REGEX.test(g))
    );
  }
  const [leftRaw, rightRaw] = doubleColonParts as [string, string];
  const left = leftRaw.length > 0 ? leftRaw.split(":") : [];
  const right = rightRaw.length > 0 ? rightRaw.split(":") : [];
  if (left.length + right.length >= 8) {
    return false;
  }
  return (
    left.every((g) => IPV6_HEX_GROUP_REGEX.test(g)) &&
    right.every((g) => IPV6_HEX_GROUP_REGEX.test(g))
  );
}

function isSafeRconHost(value: string): boolean {
  if (isPlaceholderHostOrUser(value)) {
    return false;
  }
  if (value.length > 253) {
    return false;
  }
  if (value.includes(":")) {
    // Only allow valid bare IPv6 addresses (no port syntax like host:44400)
    return isValidBareIpv6(value);
  }
  return isStrictHostnameOrIpv4(value);
}

function isSafePosixBasePath(value: string): boolean {
  if (!value.startsWith("/") || value.length > 512) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return !value.split("/").some((segment) => segment === "..");
}

const optionalNullableNonEmptyString = z
  .string()
  .trim()
  .min(1, "Value must not be empty when provided")
  .nullable()
  .optional()
  .transform((val) => (val === undefined ? null : val));

export const serverEntrySchema = z
  .object({
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(
        SERVER_SLUG_REGEX,
        "Server slug must be 2-64 lowercase alphanumeric/hyphen characters starting with a-z or 0-9",
      ),
    name: z
      .string()
      .trim()
      .min(1, "Server name must not be empty")
      .max(120, "Server name must be at most 120 characters"),
    host: z
      .string()
      .trim()
      .min(1, "Server host must not be empty")
      .refine(
        (val) => isSafeServerHost(val),
        "Server host must be a valid hostname or IPv4 address (not a template placeholder or URL)",
      ),
    rconHost: optionalNullableNonEmptyString.refine(
      (val) => val === null || isSafeRconHost(val),
      "RCON host must be a valid private IPv4/IPv6/hostname without ports or URL syntax",
    ),
    udpPort: z
      .number()
      .int("UDP port must be an integer")
      .min(1, "UDP port must be between 1 and 65535")
      .max(65_535, "UDP port must be between 1 and 65535")
      .default(44_400),
    region: z
      .string()
      .trim()
      .min(1, "Region must not be empty")
      .transform((val, ctx) => {
        const normalized = normalizeRegionSlug(val);
        if (!normalized) {
          ctx.addIssue({
            code: "custom",
            message: `Invalid region "${val}". Valid regions: ${REGIONS.join(", ")}`,
          });
          return z.NEVER;
        }
        return normalized;
      }),
    sftpEnabled: z.boolean().default(true),
    sftpBasePath: optionalNullableNonEmptyString.refine(
      (val) => val === null || isSafePosixBasePath(val),
      "SFTP base path must be an absolute POSIX path without '..' traversal segments",
    ),
    sftpPort: z
      .number()
      .int("SFTP port must be an integer")
      .min(1, "SFTP port must be between 1 and 65535")
      .max(65_535, "SFTP port must be between 1 and 65535")
      .nullable()
      .optional()
      .transform((val) => (val === undefined ? null : val)),
    sftpUsername: optionalNullableNonEmptyString.refine(
      (val) =>
        val === null ||
        (!isPlaceholderHostOrUser(val) && SFTP_USERNAME_REGEX.test(val)),
      "SFTP username must be a valid POSIX username and not a template placeholder",
    ),
    sftpHostKeyFingerprint: optionalNullableNonEmptyString
      .refine(
        (val) => val === null || SSH_SHA256_FINGERPRINT_REGEX.test(val),
        "SFTP host key fingerprint must be in OpenSSH SHA256:<base64> format",
      )
      .transform((val) => (val === null ? null : val.replace(/=+$/, ""))),
    isActive: z.boolean().default(true),
  })
  .strict();

export type ServerEntryInput = z.input<typeof serverEntrySchema>;
export type ServerEntry = z.output<typeof serverEntrySchema>;

export const serversConfigSchema = z
  .object({
    servers: z
      .array(serverEntrySchema)
      .min(1, "At least one server entry is required"),
  })
  .strict()
  .superRefine((config, ctx) => {
    const seen = new Map<string, number>();
    config.servers.forEach((srv, idx) => {
      const firstIdx = seen.get(srv.slug);
      if (firstIdx !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["servers", idx, "slug"],
          message: `Duplicate server slug "${srv.slug}" (already defined at index ${firstIdx})`,
        });
      } else {
        seen.set(srv.slug, idx);
      }
    });
  });

export type ServersConfigInput = z.input<typeof serversConfigSchema>;
export type ServersConfig = z.output<typeof serversConfigSchema>;
