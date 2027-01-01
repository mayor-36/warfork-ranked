export const PROFILE_NOTICE_MESSAGES = {
  saved: "Profile settings saved.",
  discord_unlinked: "Discord account unlinked.",
} as const;

export type ProfileNoticeCode = keyof typeof PROFILE_NOTICE_MESSAGES;

export const PROFILE_ERROR_MESSAGES = {
  name_locked:
    "Your display name is currently locked by staff moderation and cannot be changed.",
  socials_locked:
    "Your social links are currently locked by staff moderation and cannot be changed.",
  profile_locked:
    "Your profile settings are currently locked by staff moderation.",
  invalid_country: "Select a valid ISO country code.",
  invalid_name:
    "Preferred display name is invalid. Use 1–32 visible characters with no invisible, control, excessive combining, or reserved text.",
  invalid_twitch:
    "Invalid Twitch username or channel URL (expected username or https://www.twitch.tv/<username>).",
  invalid_youtube:
    "Invalid YouTube handle or channel URL (expected @handle or a youtube.com channel link).",
  invalid_region: "Select a valid enabled region.",
  invalid_profile: "Invalid profile settings.",
  slur_name:
    "Preferred display name contains restricted language and could not be saved.",
  slur_twitch:
    "Twitch handle contains restricted language and could not be saved.",
  slur_youtube:
    "YouTube channel handle contains restricted language and could not be saved.",
  name_taken:
    "That preferred display name is already in use by another player.",
  discord_already_linked:
    "Your account is already linked to Discord. Unlink it first to generate a new code.",
  unlink_active_pickup:
    "You cannot unlink Discord while you are in an active pickup match. Finish or cancel that pickup in Discord first.",
} as const;

export type ProfileErrorCode = keyof typeof PROFILE_ERROR_MESSAGES;

export function resolveProfileNotice(code: string | null): string | null {
  if (!code) return null;
  return Object.prototype.hasOwnProperty.call(PROFILE_NOTICE_MESSAGES, code)
    ? PROFILE_NOTICE_MESSAGES[code as ProfileNoticeCode]
    : null;
}

export function resolveProfileError(code: string | null): string | null {
  if (!code) return null;
  return Object.prototype.hasOwnProperty.call(PROFILE_ERROR_MESSAGES, code)
    ? PROFILE_ERROR_MESSAGES[code as ProfileErrorCode]
    : null;
}

export function mapProfileValidationErrorToCode(
  path: readonly PropertyKey[] | undefined,
): ProfileErrorCode {
  const field = path?.[0];
  switch (field) {
    case "countryCode":
      return "invalid_country";
    case "preferredNameRaw":
      return "invalid_name";
    case "twitchInput":
      return "invalid_twitch";
    case "youtubeInput":
      return "invalid_youtube";
    case "defaultRegion":
      return "invalid_region";
    default:
      return "invalid_profile";
  }
}

export type ProfileFieldKey =
  | "countryCode"
  | "preferredNameRaw"
  | "twitchInput"
  | "youtubeInput"
  | "defaultRegion";

export function mapProfileErrorCodeToField(
  code: ProfileErrorCode,
): ProfileFieldKey | null {
  switch (code) {
    case "invalid_country":
      return "countryCode";
    case "invalid_name":
    case "slur_name":
    case "name_taken":
    case "name_locked":
      return "preferredNameRaw";
    case "invalid_twitch":
    case "slur_twitch":
      return "twitchInput";
    case "invalid_youtube":
    case "slur_youtube":
      return "youtubeInput";
    case "invalid_region":
      return "defaultRegion";
    default:
      return null;
  }
}
