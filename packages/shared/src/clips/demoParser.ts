import fs from "node:fs";
import zlib from "node:zlib";
import { stripWarforkColors } from "../warfork/colors.js";

const HEADER_READ_BYTES = 8192;
export const MAX_DEMO_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_DEMO_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
export const MAX_CHUNK_INFLATED_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_INFLATED_BYTES = 256 * 1024 * 1024;
export const MAX_DEMO_CHUNKS = 200_000;
export const MAX_DEMO_EVENTS = 50_000;
export const MAX_DEMO_PLAYERS = 256;
export const MAX_LAST_SEEN_CMDS = 4_096;
const SVC_CLCACK = 0x0a;
const SVC_FRAME = 0x0c;
const SVC_DEMOINFO = 0x0d;
const EOF_MARKER = 0xffffffff;
const CS_PLAYERINFOS_START = 2912;
const DEDUP_WINDOW_SEC = 1.5;

/**
 * Warfork `mod_damage_t` weapon/damage mapping verified against
 * `source/gameshared/gs_public.h` at commit `82128e31f1593d3929efcbb93b7f3f806b1b3f85`.
 */
export const DEMO_MOD_NAMES: Readonly<Record<number, string>> = Object.freeze({
  0: "Unknown",
  36: "Gunblade",
  37: "Gunblade",
  38: "Machinegun",
  39: "Machinegun",
  40: "Riotgun",
  41: "Riotgun",
  42: "Grenade Launcher",
  43: "Grenade Launcher",
  44: "Rocket Launcher",
  45: "Rocket Launcher",
  46: "Plasmagun",
  47: "Plasmagun",
  48: "Electrobolt",
  49: "Electrobolt",
  50: "Instagun",
  51: "Instagun",
  52: "Lasergun",
  53: "Lasergun",
  54: "Grenade Launcher",
  55: "Grenade Launcher",
  56: "Rocket Launcher",
  57: "Rocket Launcher",
  58: "Plasmagun",
  59: "Plasmagun",
  60: "Water",
  61: "Slime",
  62: "Lava",
  63: "Crush",
  64: "Telefrag",
  65: "Falling",
  66: "Suicide",
  67: "Explosive",
  68: "Barrel",
  69: "Bomb",
  70: "Exit",
  71: "Splash",
  72: "Target Laser",
  73: "Trigger Hurt",
  74: "Hit",
});

export interface DemoHeader {
  localtime: number;
  duration: number;
  mapname: string;
  gametype: string;
  levelname: string;
  matchname: string;
  matchscore: string;
  hostname: string;
  multipov: boolean;
}

export interface DemoPlayerInfo {
  slot: number;
  entNum: number;
  rawName: string;
  cleanName: string;
  steamId: string;
}

export interface DemoPovSelector {
  steamId?: string | null;
  targetSteamId?: string | null;
  clientNum?: number | null;
  targetClientNum?: number | null;
  fallbackNames?: readonly string[];
}

export interface DemoKillEvent {
  type: "user_kill" | "user_death" | "user_suicide" | "other_kill";
  demoSec: number;
  mod: number;
  weapon: string;
  victim: string;
  attacker: string;
  victimEnt: number;
  attackerEnt: number;
  victimSteamId?: string;
  attackerSteamId?: string;
}

export interface DemoAwardEvent {
  type: "award";
  demoSec: number;
  text: string;
}

export type DemoEvent = DemoKillEvent | DemoAwardEvent;

export interface ParsedDemo {
  header: DemoHeader | null;
  players: Record<number, DemoPlayerInfo>;
  userEntNum: number | null;
  fightStartSec: number | null;
  matchEndSec: number | null;
  lastDemoSec: number;
  events: DemoEvent[];
}

export interface ParseDemoOptions {
  warn?: (message: string) => void;
  label?: string;
}

export type DemoInput = Buffer | Uint8Array | string;

export function getDemoWeaponName(mod: number): string {
  return DEMO_MOD_NAMES[mod] ?? `MOD_${mod}`;
}

/**
 * Parses a Qfusion backslash-delimited userinfo string (e.g. `\name\36\steam_id\...`).
 */
export function parseDemoUserinfo(str: string): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  if (!str) {
    return result;
  }
  const trimmed = str.startsWith("\\") ? str.slice(1) : str;
  const parts = trimmed.split("\\");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const key = parts[i];
    const value = parts[i + 1];
    if (key && value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function roundSec(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function isGzipBuffer(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function toBuffer(input: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

/**
 * Parses `svc_demoinfo` metadata from Chunk 0's payload (starting at opcode byte 0x0d).
 */
function parseDemoInfoPayload(
  payload: Buffer,
  sourceLabel: string,
  warn: (msg: string) => void,
): DemoHeader | null {
  if (payload.length < 17) {
    warn(`[demo-parser] Truncated demoinfo payload in ${sourceLabel}`);
    return null;
  }
  const opcode = payload[0];
  if (opcode !== SVC_DEMOINFO) {
    warn(
      `[demo-parser] Expected svc_demoinfo (0x0d), got 0x${(opcode ?? 0).toString(16)} in ${sourceLabel}`,
    );
    return null;
  }

  const metaOfs = payload.readUInt32LE(5);
  const metaRealsize = payload.readUInt32LE(9);
  const metaStart = 17 + metaOfs;
  const metaEnd = metaStart + metaRealsize;

  if (metaEnd > payload.length) {
    warn(`[demo-parser] Demoinfo metadata out of bounds in ${sourceLabel}`);
    return null;
  }

  const metaStr = payload.subarray(metaStart, metaEnd).toString("latin1");
  const parts = metaStr.split("\0");
  const meta = Object.create(null) as Record<string, string>;
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const key = parts[i];
    const value = parts[i + 1];
    if (key && value !== undefined) {
      meta[key] = value;
    }
  }

  if (meta["localtime"] === undefined || meta["duration"] === undefined) {
    warn(`[demo-parser] Missing localtime or duration metadata in ${sourceLabel}`);
    return null;
  }

  const localtime = Number(meta["localtime"]);
  const duration = Number(meta["duration"]);
  if (!Number.isFinite(localtime) || !Number.isFinite(duration)) {
    warn(`[demo-parser] Invalid localtime/duration in ${sourceLabel}`);
    return null;
  }

  return {
    localtime,
    duration,
    mapname: meta["mapname"] ?? "",
    gametype: meta["gametype"] ?? "",
    levelname: meta["levelname"] ?? "",
    matchname: stripWarforkColors(meta["matchname"] ?? ""),
    matchscore: meta["matchscore"] ?? "",
    hostname: meta["hostname"] ?? "",
    multipov: meta["multipov"] === "1",
  };
}

type Chunk0Result =
  | { needsFullRead: true; requiredBytes: number }
  | { needsFullRead: false; payload: Buffer };

/**
 * Extracts Chunk 0's payload from an already-decompressed demo buffer.
 */
function extractChunk0Payload(
  buf: Buffer,
  sourceLabel: string,
  warn: (msg: string) => void,
): Chunk0Result | null {
  if (buf.length < 21) {
    warn(`[demo-parser] File too small for demo header: ${sourceLabel}`);
    return null;
  }
  const rawLen = buf.readUInt32LE(0);
  if (rawLen === EOF_MARKER) {
    warn(`[demo-parser] Immediate EOF marker in ${sourceLabel}`);
    return null;
  }
  const isZlib = (rawLen & 0x80000000) !== 0;
  const len = rawLen & 0x7fffffff;

  if (isZlib) {
    if (4 + len > buf.length) {
      return { needsFullRead: true, requiredBytes: 4 + len };
    }
    const inflated = zlib.inflateSync(buf.subarray(4, 4 + len), {
      maxOutputLength: MAX_CHUNK_INFLATED_BYTES,
    });
    return { needsFullRead: false, payload: inflated };
  }

  const availableEnd = Math.min(buf.length, 4 + len);
  const payload = buf.subarray(4, availableEnd);
  if (payload.length >= 17 && payload[0] === SVC_DEMOINFO) {
    const metaOfs = payload.readUInt32LE(5);
    const metaRealsize = payload.readUInt32LE(9);
    const needed = 4 + 17 + metaOfs + metaRealsize;
    if (needed > buf.length) {
      return { needsFullRead: true, requiredBytes: needed };
    }
  }
  return { needsFullRead: false, payload };
}

/**
 * Fast header mode: accepts either a file path or a `Buffer`/`Uint8Array`.
 * When given a file path, reads only the first 8,192 bytes (unless gzipped or
 * chunk 0 metadata exceeds 8,192 bytes). Never throws; logs a warning and
 * returns `null` on corrupt or unreadable inputs.
 */
export function parseDemoHeader(
  input: DemoInput,
  options: ParseDemoOptions = {},
): DemoHeader | null {
  const warn = options.warn ?? console.warn;
  const sourceLabel =
    typeof input === "string" ? input : (options.label ?? "<buffer>");

  try {
    let workBuf: Buffer;
    let isFullBuf = false;

    if (typeof input === "string") {
      const fileStat = fs.statSync(input);
      if (fileStat.size > MAX_DEMO_FILE_BYTES) {
        warn(
          `[demo-parser] Demo file exceeds ${MAX_DEMO_FILE_BYTES} byte limit: ${sourceLabel}`,
        );
        return null;
      }

      const fd = fs.openSync(input, "r");
      try {
        const alloc = Buffer.allocUnsafe(HEADER_READ_BYTES);
        const bytesRead = fs.readSync(fd, alloc, 0, HEADER_READ_BYTES, 0);
        workBuf = alloc.subarray(0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }

      if (isGzipBuffer(workBuf)) {
        const rawBuf = fs.readFileSync(input);
        workBuf = zlib.gunzipSync(rawBuf, {
          maxOutputLength: MAX_DEMO_DECOMPRESSED_BYTES,
        });
        isFullBuf = true;
      }
    } else {
      const rawBuf = toBuffer(input);
      if (rawBuf.length > MAX_DEMO_FILE_BYTES) {
        warn(
          `[demo-parser] Demo buffer exceeds ${MAX_DEMO_FILE_BYTES} byte limit: ${sourceLabel}`,
        );
        return null;
      }
      workBuf = isGzipBuffer(rawBuf)
        ? zlib.gunzipSync(rawBuf, {
            maxOutputLength: MAX_DEMO_DECOMPRESSED_BYTES,
          })
        : rawBuf;
      isFullBuf = true;
    }

    let extracted = extractChunk0Payload(workBuf, sourceLabel, warn);
    if (!extracted) {
      return null;
    }

    if (extracted.needsFullRead && !isFullBuf && typeof input === "string") {
      const rawBuf = fs.readFileSync(input);
      workBuf = isGzipBuffer(rawBuf)
        ? zlib.gunzipSync(rawBuf, {
            maxOutputLength: MAX_DEMO_DECOMPRESSED_BYTES,
          })
        : rawBuf;
      extracted = extractChunk0Payload(workBuf, sourceLabel, warn);
      if (!extracted || extracted.needsFullRead) {
        warn(`[demo-parser] Truncated chunk 0 in ${sourceLabel}`);
        return null;
      }
    } else if (extracted.needsFullRead) {
      warn(`[demo-parser] Truncated chunk 0 in ${sourceLabel}`);
      return null;
    }

    return parseDemoInfoPayload(extracted.payload, sourceLabel, warn);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`[demo-parser] Failed to parse header for ${sourceLabel}: ${message}`);
    return null;
  }
}

function getEffectiveTargetSteamId(selector: DemoPovSelector): string {
  const candidate = selector.targetSteamId ?? selector.steamId ?? "";
  return candidate ? String(candidate).trim() : "";
}

function getFallbackEntNum(selector: DemoPovSelector): number | null {
  const clientNum = selector.targetClientNum ?? selector.clientNum;
  if (
    typeof clientNum === "number" &&
    Number.isInteger(clientNum) &&
    clientNum >= 0
  ) {
    return clientNum + 1;
  }
  return null;
}

function buildFallbackNameSet(selector: DemoPovSelector): Set<string> {
  return new Set(
    (selector.fallbackNames ?? [])
      .filter((n): n is string => typeof n === "string" && n.length > 0)
      .map((n) => n.toLowerCase()),
  );
}

function resolveUserEntNum(
  players: Map<number, DemoPlayerInfo>,
  targetSteamId: string,
  fallbackSet: ReadonlySet<string>,
  fallbackEntNum: number | null,
): { entNum: number | null; bySteamId: boolean; byName: boolean } {
  if (targetSteamId) {
    for (const player of players.values()) {
      if (player.steamId && player.steamId === targetSteamId) {
        return { entNum: player.entNum, bySteamId: true, byName: false };
      }
    }
  }
  if (fallbackSet.size > 0) {
    for (const player of players.values()) {
      if (fallbackSet.has(player.cleanName.toLowerCase())) {
        return { entNum: player.entNum, bySteamId: false, byName: true };
      }
    }
  }
  if (fallbackEntNum !== null) {
    const existing = players.get(fallbackEntNum);
    if (!targetSteamId || !existing?.steamId || existing.steamId === targetSteamId) {
      return { entNum: fallbackEntNum, bySteamId: false, byName: false };
    }
  }
  return { entNum: null, bySteamId: false, byName: false };
}

function classifyObryType(
  victimEnt: number,
  attackerEnt: number,
  userEntNum: number | null,
): DemoKillEvent["type"] {
  if (userEntNum === null) {
    return "other_kill";
  }
  if (attackerEnt === userEntNum && victimEnt !== userEntNum) {
    return "user_kill";
  }
  if (
    victimEnt === userEntNum &&
    attackerEnt !== userEntNum &&
    attackerEnt !== 0
  ) {
    return "user_death";
  }
  if (
    victimEnt === userEntNum &&
    (attackerEnt === userEntNum || attackerEnt === 0)
  ) {
    return "user_suicide";
  }
  return "other_kill";
}

/**
 * Full event mode: walks every chunk of a `.wfdz22`/`.wfdz23` demo up to
 * `0xFFFFFFFF`, tracking frame `serverTime`, dynamic `CS_PLAYERINFOS`, and
 * deduplicated reliable commands (`obry`, `aw`, `cp`, `pr`).
 * Accepts either a file path or a `Buffer`/`Uint8Array`.
 */
export function parseDemoEvents(
  input: DemoInput,
  playerConfig: DemoPovSelector = {},
  options: ParseDemoOptions = {},
): ParsedDemo {
  const warn = options.warn ?? console.warn;
  const sourceLabel =
    typeof input === "string" ? input : (options.label ?? "<buffer>");

  let buf: Buffer;
  if (typeof input === "string") {
    const fileStat = fs.statSync(input);
    if (fileStat.size > MAX_DEMO_FILE_BYTES) {
      throw new Error(
        `Demo file exceeds ${MAX_DEMO_FILE_BYTES} byte limit (${fileStat.size} bytes)`,
      );
    }
    buf = fs.readFileSync(input);
  } else {
    buf = toBuffer(input);
    if (buf.length > MAX_DEMO_FILE_BYTES) {
      throw new Error(
        `Demo buffer exceeds ${MAX_DEMO_FILE_BYTES} byte limit (${buf.length} bytes)`,
      );
    }
  }
  if (isGzipBuffer(buf)) {
    buf = zlib.gunzipSync(buf, {
      maxOutputLength: MAX_DEMO_DECOMPRESSED_BYTES,
    });
  }

  const targetSteamId = getEffectiveTargetSteamId(playerConfig);
  const fallbackSet = buildFallbackNameSet(playerConfig);
  const fallbackEntNum = getFallbackEntNum(playerConfig);

  let header: DemoHeader | null = null;
  const players = new Map<number, DemoPlayerInfo>();
  let userEntNum: number | null = targetSteamId ? null : fallbackEntNum;
  let userMatchedBySteam = false;
  let userMatchedByName = false;
  let firstServerTime: number | null = null;
  let curServerTime: number | null = null;
  let lastDemoSec = 0;
  let fightStartSec: number | null = null;
  let matchEndSec: number | null = null;
  let totalScannedBytes = 0;

  const lastSeenCmd = new Map<string, number>();
  const events: DemoEvent[] = [];

  // Anchor to start-of-chunk, NUL delimiter, or svc_servercmd (0x05) so chat/userinfo text cannot spoof commands.
  // eslint-disable-next-line no-control-regex
  const csRegex = /(?:^|[\x00\x05])cs (\d+) "([^\x00"]*)"/g;
  // eslint-disable-next-line no-control-regex
  const cmdRegex = /(?:^|[\x00\x05])((?:obry|aw|pr|cp) [^\x00]{1,256})/g;
  const obryRegex = /^obry\s+(\d+)\s+(\d+)\s+(\d+)(?:\s|$)/;
  const quotedArgRegex = /^(?:aw|cp|pr)\s+"([^"]*)"/;

  let offset = 0;
  let chunkIndex = 0;

  while (offset + 4 <= buf.length) {
    if (chunkIndex >= MAX_DEMO_CHUNKS) {
      warn(
        `[demo-parser] Exceeded max chunk count (${MAX_DEMO_CHUNKS}) in ${sourceLabel}; stopping parse.`,
      );
      break;
    }

    const rawLen = buf.readUInt32LE(offset);
    offset += 4;

    if (rawLen === EOF_MARKER) {
      break;
    }

    const isZlib = (rawLen & 0x80000000) !== 0;
    const len = rawLen & 0x7fffffff;

    if (offset + len > buf.length) {
      warn(
        `[demo-parser] Truncated chunk #${chunkIndex} (need ${len} bytes, ${buf.length - offset} left) in ${sourceLabel}`,
      );
      break;
    }

    let payload = buf.subarray(offset, offset + len);
    offset += len;

    if (isZlib) {
      try {
        payload = zlib.inflateSync(payload, {
          maxOutputLength: MAX_CHUNK_INFLATED_BYTES,
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        warn(
          `[demo-parser] Failed to inflate chunk #${chunkIndex} in ${sourceLabel}: ${message}`,
        );
        break;
      }
    }
    totalScannedBytes += payload.length;
    if (totalScannedBytes > MAX_TOTAL_INFLATED_BYTES) {
      warn(
        `[demo-parser] Exceeded max total scanned bytes (${MAX_TOTAL_INFLATED_BYTES}) in ${sourceLabel}; stopping parse.`,
      );
      break;
    }

    if (chunkIndex === 0 && payload.length > 0 && payload[0] === SVC_DEMOINFO) {
      header = parseDemoInfoPayload(payload, sourceLabel, warn);
    }

    // Track serverTime from svc_clcack + svc_frame or direct svc_frame
    if (
      payload.length >= 16 &&
      payload[0] === SVC_CLCACK &&
      payload[9] === SVC_FRAME
    ) {
      curServerTime = payload.readUInt32LE(12);
      if (firstServerTime === null) {
        firstServerTime = curServerTime;
      }
    } else if (payload.length >= 7 && payload[0] === SVC_FRAME) {
      curServerTime = payload.readUInt32LE(3);
      if (firstServerTime === null) {
        firstServerTime = curServerTime;
      }
    }

    const demoSec =
      firstServerTime !== null && curServerTime !== null
        ? Math.max(0, roundSec((curServerTime - firstServerTime) / 1000))
        : 0;
    if (demoSec > lastDemoSec) {
      lastDemoSec = demoSec;
    }

    const text = payload.toString("latin1");

    // 1. Update CS_PLAYERINFOS before processing obry commands in this chunk
    csRegex.lastIndex = 0;
    let csMatch: RegExpExecArray | null;
    while ((csMatch = csRegex.exec(text)) !== null) {
      const idx = Number(csMatch[1]);
      const userinfoStr = csMatch[2] ?? "";
      if (
        idx >= CS_PLAYERINFOS_START &&
        idx < CS_PLAYERINFOS_START + MAX_DEMO_PLAYERS &&
        userinfoStr.includes("\\name\\")
      ) {
        const slot = idx - CS_PLAYERINFOS_START;
        const entNum = slot + 1;
        if (!players.has(entNum) && players.size >= MAX_DEMO_PLAYERS) {
          continue;
        }
        const info = parseDemoUserinfo(userinfoStr);
        const rawName = info["name"] ?? "";
        const cleanName = stripWarforkColors(rawName);
        const steamId = info["steam_id"] ?? "";

        players.set(entNum, { slot, entNum, rawName, cleanName, steamId });

        if (targetSteamId && steamId === targetSteamId) {
          userEntNum = entNum;
          userMatchedBySteam = true;
          userMatchedByName = false;
        } else if (entNum === userEntNum && (userMatchedBySteam || userMatchedByName || (targetSteamId && steamId && steamId !== targetSteamId))) {
          // Existing matched slot was overwritten by someone else; re-resolve from map
          const resolved = resolveUserEntNum(
            players,
            targetSteamId,
            fallbackSet,
            fallbackEntNum,
          );
          userEntNum = resolved.entNum;
          userMatchedBySteam = resolved.bySteamId;
          userMatchedByName = resolved.byName;
        } else if (
          !userMatchedBySteam &&
          fallbackSet.has(cleanName.toLowerCase())
        ) {
          userEntNum = entNum;
          userMatchedByName = true;
        } else if (
          userEntNum === null &&
          !userMatchedBySteam &&
          !userMatchedByName &&
          fallbackEntNum !== null &&
          entNum === fallbackEntNum &&
          (!targetSteamId || !steamId)
        ) {
          userEntNum = entNum;
        }
      }
    }

    // 2. Extract and deduplicate reliable game commands
    cmdRegex.lastIndex = 0;
    let cmdMatch: RegExpExecArray | null;
    while ((cmdMatch = cmdRegex.exec(text)) !== null) {
      const cmdStr = cmdMatch[1] ?? "";
      const spaceIdx = cmdStr.indexOf(" ");
      const verb = spaceIdx > 0 ? cmdStr.slice(0, spaceIdx) : "";

      const prevSec = lastSeenCmd.get(cmdStr);
      if (
        prevSec !== undefined &&
        demoSec >= prevSec &&
        demoSec - prevSec < DEDUP_WINDOW_SEC
      ) {
        continue;
      }
      if (lastSeenCmd.size >= MAX_LAST_SEEN_CMDS) {
        for (const [k, ts] of lastSeenCmd.entries()) {
          if (demoSec - ts >= DEDUP_WINDOW_SEC || demoSec < ts) {
            lastSeenCmd.delete(k);
          }
        }
        if (lastSeenCmd.size >= MAX_LAST_SEEN_CMDS) {
          const oldestKey = lastSeenCmd.keys().next().value;
          if (oldestKey !== undefined) {
            lastSeenCmd.delete(oldestKey);
          }
        }
      }
      lastSeenCmd.set(cmdStr, demoSec);

      if (events.length >= MAX_DEMO_EVENTS) {
        warn(
          `[demo-parser] Exceeded max event count (${MAX_DEMO_EVENTS}) in ${sourceLabel}; skipping remaining events.`,
        );
        break;
      }

      if (verb === "obry") {
        const om = obryRegex.exec(cmdStr);
        if (!om) {
          continue;
        }

        const victimEnt = Number(om[1]);
        const attackerEnt = Number(om[2]);
        const mod = Number(om[3]);
        const type = classifyObryType(victimEnt, attackerEnt, userEntNum);

        const victimInfo = players.get(victimEnt);
        const attackerInfo = attackerEnt === 0 ? undefined : players.get(attackerEnt);
        const victim = victimInfo?.cleanName ?? `Player ${victimEnt}`;
        const attacker =
          attackerEnt === 0
            ? "World"
            : (attackerInfo?.cleanName ?? `Player ${attackerEnt}`);

        events.push({
          type,
          demoSec,
          mod,
          weapon: getDemoWeaponName(mod),
          victim,
          attacker,
          victimEnt,
          attackerEnt,
          ...(victimInfo?.steamId ? { victimSteamId: victimInfo.steamId } : {}),
          ...(attackerInfo?.steamId
            ? { attackerSteamId: attackerInfo.steamId }
            : {}),
        });
      } else if (verb === "aw") {
        const am = quotedArgRegex.exec(cmdStr);
        if (!am) {
          continue;
        }
        const cleanText = stripWarforkColors(am[1] ?? "").trim();
        if (cleanText) {
          events.push({
            type: "award",
            demoSec,
            text: cleanText,
          });
        }
      } else if (verb === "cp") {
        const cm = quotedArgRegex.exec(cmdStr);
        if (!cm) {
          continue;
        }
        const cleanText = stripWarforkColors(cm[1] ?? "").trim();
        if (cleanText === "FIGHT!" && fightStartSec === null) {
          fightStartSec = demoSec;
        }
      } else if (verb === "pr") {
        const pm = quotedArgRegex.exec(cmdStr);
        if (!pm) {
          continue;
        }
        const cleanText = stripWarforkColors(pm[1] ?? "");
        if (/final score/i.test(cleanText)) {
          matchEndSec = demoSec;
        }
      }
    }

    chunkIndex++;
  }

  const playersRecord: Record<number, DemoPlayerInfo> = {};
  for (const [entNum, info] of players.entries()) {
    playersRecord[entNum] = info;
  }

  return {
    header,
    players: playersRecord,
    userEntNum,
    fightStartSec,
    matchEndSec,
    lastDemoSec,
    events,
  };
}

/**
 * Re-classifies an already-parsed multipov demo's kill events for a different
 * POV selector without re-reading or re-inflating the binary demo buffer.
 */
export function reclassifyDemoEventsForPov(
  parsed: ParsedDemo,
  selector: DemoPovSelector,
): ParsedDemo {
  const playersMap = new Map<number, DemoPlayerInfo>();
  for (const info of Object.values(parsed.players)) {
    playersMap.set(info.entNum, info);
  }

  const targetSteamId = getEffectiveTargetSteamId(selector);
  const resolved = resolveUserEntNum(
    playersMap,
    targetSteamId,
    buildFallbackNameSet(selector),
    getFallbackEntNum(selector),
  );

  const reclassifiedEvents: DemoEvent[] = parsed.events.map((ev) => {
    if (ev.type === "award") {
      return { ...ev };
    }
    if (targetSteamId && (ev.attackerSteamId || ev.victimSteamId)) {
      const attackerIsUser = ev.attackerSteamId
        ? ev.attackerSteamId === targetSteamId
        : resolved.entNum !== null && ev.attackerEnt === resolved.entNum;
      const victimIsUser = ev.victimSteamId
        ? ev.victimSteamId === targetSteamId
        : resolved.entNum !== null && ev.victimEnt === resolved.entNum;
      let type: DemoKillEvent["type"] = "other_kill";
      if (attackerIsUser && !victimIsUser) {
        type = "user_kill";
      } else if (victimIsUser) {
        type =
          ev.attackerEnt === 0 || attackerIsUser
            ? "user_suicide"
            : "user_death";
      }
      return { ...ev, type };
    }
    return {
      ...ev,
      type: classifyObryType(ev.victimEnt, ev.attackerEnt, resolved.entNum),
    };
  });

  return {
    ...parsed,
    userEntNum: resolved.entNum,
    events: reclassifiedEvents,
  };
}
