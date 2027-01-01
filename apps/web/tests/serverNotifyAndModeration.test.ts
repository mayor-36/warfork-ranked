import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  findSuspiciousFingerprintMatches,
  type FingerprintCandidateSnapshot,
} from "@warfork-ranked/shared";

const WEB_ROOT = resolve(import.meta.dirname, "..");

function readWebFile(relPath: string): string {
  return readFileSync(resolve(WEB_ROOT, relPath), "utf8");
}

describe("Milestone C strict CSP & template invariants", () => {
  const astroFiles = [
    "src/pages/admin/moderation/index.astro",
    "src/pages/servers/index.astro",
    "src/components/ServerCard.astro",
  ];

  it("contains zero inline style= attributes or inline <script> blocks in modified Astro files", () => {
    for (const file of astroFiles) {
      const content = readWebFile(file);
      expect(content, `${file} must not contain style= attribute`).not.toMatch(
        /\sstyle\s*=/i,
      );

      const scriptTags = content.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
      for (const tag of scriptTags) {
        expect(tag, `${file} script tag must use external src=`).toMatch(
          /\bsrc\s*=/i,
        );
        const inner = tag
          .replace(/^<script\b[^>]*>/i, "")
          .replace(/<\/script>$/i, "")
          .trim();
        expect(inner, `${file} script tag must have empty body`).toBe("");
      }
      // Also catch self-closing or unclosed inline <script> without src
      const openScriptTags = content.match(/<script\b[^>]*>/gi) ?? [];
      for (const openTag of openScriptTags) {
        expect(openTag, `${file} <script> must include src=`).toMatch(
          /\bsrc\s*=/i,
        );
      }
    }
  });

  it("contains zero inline style mutations or innerHTML sinks in server-notify.js", () => {
    const js = readWebFile("public/js/server-notify.js");
    expect(js).not.toMatch(/\.style\b/);
    expect(js).not.toMatch(/setAttribute\s*\(\s*["']style["']/i);
    expect(js).not.toMatch(/\.innerHTML\b/);
  });

  it("wires /admin/moderation strictly via requireAdminAuth and auth.db without public getDb", () => {
    const modPage = readWebFile("src/pages/admin/moderation/index.astro");
    expect(modPage).toContain('requireAdminAuth(Astro, "players:moderate")');
    expect(modPage).not.toContain("getDb(");
    expect(modPage).toContain("player_client_settings");
    expect(modPage).toContain("findSuspiciousFingerprintMatches");
    expect(modPage).toContain("BAN EVASION");
    expect(modPage).toContain("DISCORD_ID MATCH");
    expect(modPage).toContain("data-prefill-ban-steamid");
    expect(modPage).toContain("border-negative bg-negative/15 text-negative");
    expect(modPage).toContain('id="merge-accounts-section"');
    expect(modPage).toContain("data-prefill-merge-primary");
    expect(modPage).toContain("data-swap-merge-steamids");
    expect(modPage).toContain('id="merge-ban-alt"');
    expect(modPage).not.toContain('name="csrfToken"');
    expect(modPage).not.toContain("data-confirm-message=");

    const playerPage = readWebFile("src/pages/players/[steamId].astro");
    expect(playerPage).toContain("resolveCanonicalSteamId");
    expect(playerPage).toContain('id="linked-accounts"');
    expect(playerPage).toContain("Linked Steam Accounts");
  });

  it("wires /servers Notify Me controls, ServerCard markers, and global.css highlight", () => {
    const serversPage = readWebFile("src/pages/servers/index.astro");
    expect(serversPage).toContain("getRegisteredMapsForGametype");
    expect(serversPage).toContain("getActiveServersWithSnapshots");
    expect(serversPage).toContain("ENABLED_REGIONS");
    expect(serversPage).toContain("getRegionLabel");
    expect(serversPage).toContain('id="wf-notify-panel"');
    expect(serversPage).toContain('id="wf-notify-toggle"');
    expect(serversPage).toContain('aria-pressed="false"');
    expect(serversPage).toContain('id="wf-notify-status"');
    expect(serversPage).toContain('aria-live="polite"');
    expect(serversPage).toContain('id="wf-notify-min-players"');
    expect(serversPage).toContain('id="wf-notify-map"');
    expect(serversPage).toContain('<script defer src="/js/server-notify.js"></script>');

    const serverCard = readWebFile("src/components/ServerCard.astro");
    expect(serverCard).toContain("data-notify-server={server.slug}");
    expect(serverCard).toContain("id={`server-${server.slug}`}");

    const css = readWebFile("src/styles/global.css");
    expect(css).toContain(".wf-notify-highlight");
  });
});

interface MockElementOptions {
  id?: string;
  value?: string;
  checked?: boolean;
  attrs?: Record<string, string>;
  options?: Array<{ value: string }>;
}

function createMockElement(opts: MockElementOptions = {}) {
  const listeners = new Map<string, Array<(ev: unknown) => unknown>>();
  const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
  const classSet = new Set<string>();
  return {
    id: opts.id ?? "",
    value: opts.value ?? "",
    checked: Boolean(opts.checked),
    textContent: "",
    options: opts.options ?? [],
    scrollIntoView: vi.fn(),
    focus: vi.fn(),
    querySelector: () => null,
    querySelectorAll: () => [],
    replaceChildren: () => {},
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    setAttribute(name: string, val: string) {
      attrs.set(name, String(val));
    },
    addEventListener(type: string, fn: (ev: unknown) => unknown) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    async dispatch(type: string, ev: unknown = {}) {
      for (const fn of listeners.get(type) ?? []) {
        await fn(ev);
      }
    },
    classList: {
      add: (c: string) => classSet.add(c),
      remove: (c: string) => classSet.delete(c),
      toggle: (c: string, force?: boolean) => {
        if (force === undefined) {
          if (classSet.has(c)) classSet.delete(c);
          else classSet.add(c);
        } else if (force) {
          classSet.add(c);
        } else {
          classSet.delete(c);
        }
      },
      contains: (c: string) => classSet.has(c),
    },
  };
}

function loadServerNotifyHarness(options: {
  initialPermission?: NotificationPermission;
  requestPermissionResult?: NotificationPermission;
  initialStorage?: Record<string, string>;
  fetchServersPayload?: unknown;
  hidden?: boolean;
} = {}) {
  const source = readWebFile("public/js/server-notify.js");

  class MockInputElement {}
  class MockSelectElement {}
  class MockHtmlElement {}

  const panel = createMockElement({ id: "wf-notify-panel" });
  const toggleBtn = createMockElement({
    id: "wf-notify-toggle",
    attrs: { "aria-pressed": "false" },
  });
  const statusEl = createMockElement({ id: "wf-notify-status" });
  const minPlayersSelect = Object.assign(
    createMockElement({ id: "wf-notify-min-players", value: "1" }),
    { constructor: MockSelectElement },
  );
  Object.setPrototypeOf(minPlayersSelect, MockSelectElement.prototype);

  const mapSelect = Object.assign(
    createMockElement({
      id: "wf-notify-map",
      value: "",
      options: [{ value: "" }, { value: "wfdm2" }, { value: "wfdm12" }],
    }),
    { constructor: MockSelectElement },
  );
  Object.setPrototypeOf(mapSelect, MockSelectElement.prototype);

  const regionNa = Object.assign(
    createMockElement({
      value: "na-east",
      checked: true,
      attrs: { "data-notify-region": "na-east" },
    }),
    { constructor: MockInputElement },
  );
  Object.setPrototypeOf(regionNa, MockInputElement.prototype);

  const regionEu = Object.assign(
    createMockElement({
      value: "eu-west",
      checked: true,
      attrs: { "data-notify-region": "eu-west" },
    }),
    { constructor: MockInputElement },
  );
  Object.setPrototypeOf(regionEu, MockInputElement.prototype);

  const cardEu = Object.assign(
    createMockElement({
      id: "server-eu-duel-1",
      attrs: { "data-notify-server": "eu-duel-1" },
    }),
    { constructor: MockHtmlElement },
  );
  Object.setPrototypeOf(cardEu, MockHtmlElement.prototype);

  const store = new Map<string, string>(
    Object.entries(options.initialStorage ?? {}),
  );

  const localStorageMock = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
  };

  const notificationsCreated: Array<{
    title: string;
    options: { body?: string; tag?: string };
    onclick: ((ev?: { preventDefault?: () => void }) => void) | null;
    close: ReturnType<typeof vi.fn>;
  }> = [];

  let currentPermission: NotificationPermission =
    options.initialPermission ?? "default";
  const requestPermissionMock = vi.fn(async () => {
    currentPermission = options.requestPermissionResult ?? "granted";
    return currentPermission;
  });

  class MockNotification {
    title: string;
    options: { body?: string; tag?: string };
    onclick: ((ev?: { preventDefault?: () => void }) => void) | null = null;
    close = vi.fn();

    static get permission() {
      return currentPermission;
    }

    static requestPermission = requestPermissionMock;

    constructor(title: string, opts: { body?: string; tag?: string } = {}) {
      this.title = title;
      this.options = opts;
      notificationsCreated.push(this);
    }
  }

  const docListeners = new Map<string, Array<() => unknown>>();
  let isHidden = Boolean(options.hidden);
  const documentMock = {
    get hidden() {
      return isHidden;
    },
    set hidden(val: boolean) {
      isHidden = val;
    },
    getElementById(id: string) {
      switch (id) {
        case "wf-notify-panel":
          return panel;
        case "wf-notify-toggle":
          return toggleBtn;
        case "wf-notify-status":
          return statusEl;
        case "wf-notify-min-players":
          return minPlayersSelect;
        case "wf-notify-map":
          return mapSelect;
        default:
          return null;
      }
    },
    querySelectorAll(selector: string) {
      if (selector === "[data-notify-region]") {
        return [regionNa, regionEu];
      }
      if (selector === "[data-notify-server]") {
        return [cardEu];
      }
      return [];
    },
    addEventListener(type: string, fn: () => unknown) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    async dispatchVisibilityChange() {
      for (const fn of docListeners.get("visibilitychange") ?? []) {
        await fn();
      }
    },
  };

  let intervalCb: (() => void) | null = null;
  let intervalMs: number | null = null;
  const assignMock = vi.fn();
  const focusMock = vi.fn();
  const fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => options.fetchServersPayload ?? { servers: [] },
  }));

  const windowMock: Record<string, unknown> = {
    Notification: MockNotification,
    focus: focusMock,
    location: { assign: assignMock },
    setInterval: (cb: () => void, ms: number) => {
      intervalCb = cb;
      intervalMs = ms;
      return 1;
    },
    clearInterval: vi.fn(),
    setTimeout: vi.fn(() => 1),
  };

  const sandbox = {
    window: windowMock,
    document: documentMock,
    localStorage: localStorageMock,
    fetch: fetchMock,
    HTMLInputElement: MockInputElement,
    HTMLSelectElement: MockSelectElement,
    HTMLElement: MockHtmlElement,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    JSON,
  };

  vm.runInNewContext(source, sandbox);

  const helpers = windowMock.__wfServerNotifyHelpers as {
    POLL_INTERVAL_MS: number;
    COOLDOWN_MS: number;
    countActivePlayers: (snapshot: unknown) => number;
    doesServerMatchPreferences: (
      server: unknown,
      prefs: { regions: string[]; minPlayers: number; map: string },
    ) => { matches: boolean; activePlayers: number };
    findMatchingServersToNotify: (
      servers: unknown[],
      prefs: { regions: string[]; minPlayers: number; map: string },
      cooldowns: Record<string, number>,
      nowMs: number,
    ) => Array<{ server: { slug: string }; activePlayers: number }>;
    isSafeConnectAddress: (addr: unknown) => boolean;
  };

  return {
    helpers,
    panel,
    toggleBtn,
    statusEl,
    minPlayersSelect,
    mapSelect,
    regionNa,
    regionEu,
    cardEu,
    store,
    documentMock,
    requestPermissionMock,
    notificationsCreated,
    fetchMock,
    focusMock,
    assignMock,
    getIntervalMs: () => intervalMs,
    triggerPollTick: () => intervalCb?.(),
  };
}

describe("server-notify.js matching, cooldown, permission & click behavior", () => {
  it("counts non-spectator active players and validates safe steam:// connect addresses", () => {
    const { helpers } = loadServerNotifyHarness();

    expect(
      helpers.countActivePlayers({
        isOnline: true,
        playerCount: 3,
        players: [
          { score: 10, team: 2 },
          { score: -9999, team: 0 },
          { score: 0, team: 0 },
          { score: -1, team: 3 },
        ],
      }),
    ).toBe(2);

    expect(helpers.countActivePlayers({ isOnline: false, playerCount: 4 })).toBe(
      0,
    );
    expect(helpers.countActivePlayers({ isOnline: true, playerCount: 2 })).toBe(
      2,
    );

    expect(helpers.isSafeConnectAddress("172.237.100.92:44400")).toBe(true);
    expect(helpers.isSafeConnectAddress("eu.warfork.example:44400")).toBe(true);
    expect(helpers.isSafeConnectAddress("127.0.0.1:44400; quit")).toBe(false);
    expect(helpers.isSafeConnectAddress("javascript:alert(1)")).toBe(false);
  });

  it("enforces region, minPlayers, map filter, and 5-minute per-server cooldown", () => {
    const { helpers } = loadServerNotifyHarness();
    const servers = [
      {
        slug: "eu-duel-1",
        region: "eu-west",
        connectAddress: "172.237.100.92:44400",
        snapshot: {
          isOnline: true,
          hostnameRaw: "^1EU Duel 1",
          mapName: "WFDM2",
          playerCount: 2,
          players: [
            { score: 5, team: 2 },
            { score: -9999, team: 0 },
          ],
        },
      },
      {
        slug: "na-duel-1",
        region: "na-east",
        connectAddress: "198.51.100.2:44400",
        snapshot: {
          isOnline: true,
          hostnameRaw: "NA Duel 1",
          mapName: "wfdm12",
          playerCount: 2,
          players: [
            { score: 5, team: 2 },
            { score: 3, team: 3 },
          ],
        },
      },
    ];

    const hits = helpers.findMatchingServersToNotify(
      servers,
      { regions: ["eu-west"], minPlayers: 1, map: "wfdm2" },
      {},
      1_000_000,
    );
    expect(hits.map((h) => h.server.slug)).toEqual(["eu-duel-1"]);

    // Blocked within 5 minutes (300_000ms)
    const cooled = helpers.findMatchingServersToNotify(
      servers,
      { regions: ["eu-west"], minPlayers: 1, map: "wfdm2" },
      { "eu-duel-1": 800_000 },
      1_000_000,
    );
    expect(cooled).toEqual([]);

    // Allowed again once 300_000ms elapsed
    const uncooled = helpers.findMatchingServersToNotify(
      servers,
      { regions: ["eu-west"], minPlayers: 1, map: "wfdm2" },
      { "eu-duel-1": 700_000 },
      1_000_000,
    );
    expect(uncooled.map((h) => h.server.slug)).toEqual(["eu-duel-1"]);
  });

  it("returns { matches: false, activePlayers: 0 } when prefs.regions is empty []", () => {
    const { helpers } = loadServerNotifyHarness();
    const server = {
      slug: "eu-duel-1",
      region: "eu-west",
      connectAddress: "172.237.100.92:44400",
      snapshot: {
        isOnline: true,
        hostnameRaw: "EU Duel 1",
        mapName: "wfdm2",
        playerCount: 2,
        players: [
          { score: 5, team: 2 },
          { score: 3, team: 3 },
        ],
      },
    };

    expect(
      helpers.doesServerMatchPreferences(server, {
        regions: [],
        minPlayers: 1,
        map: "",
      }),
    ).toEqual({ matches: false, activePlayers: 0 });

    expect(
      helpers.findMatchingServersToNotify(
        [server],
        { regions: [], minPlayers: 1, map: "" },
        {},
        1_000_000,
      ),
    ).toEqual([]);
  });

  it("requests Notification permission only on click, persists prefs, polls every 25s, and focuses/highlights card without auto-launching steam://", async () => {
    const harness = loadServerNotifyHarness({
      initialPermission: "default",
      requestPermissionResult: "granted",
      fetchServersPayload: {
        servers: [
          {
            slug: "eu-duel-1",
            name: "EU Duel 1",
            region: "eu-west",
            connectAddress: "172.237.100.92:44400",
            snapshot: {
              isOnline: true,
              hostnameRaw: "^4Warfork Ranked EU",
              mapName: "wfdm2",
              playerCount: 2,
              players: [
                { score: 12, team: 2 },
                { score: -9999, team: 0 },
              ],
            },
          },
        ],
      },
    });

    // Must NOT request permission on initial load
    expect(harness.requestPermissionMock).not.toHaveBeenCalled();
    expect(harness.fetchMock).not.toHaveBeenCalled();

    // User clicks Notify Me toggle
    await harness.toggleBtn.dispatch("click");
    // Wait for async fetch microtasks inside pollServers
    await new Promise((r) => setTimeout(r, 15));

    expect(harness.requestPermissionMock).toHaveBeenCalledTimes(1);
    expect(harness.toggleBtn.getAttribute("aria-pressed")).toBe("true");
    expect(harness.getIntervalMs()).toBe(25_000);
    expect(harness.fetchMock).toHaveBeenCalledTimes(1);
    expect(harness.notificationsCreated).toHaveLength(1);
    expect(harness.notificationsCreated[0]!.title).toBe(
      "Warfork Ranked EU (1 active)",
    );

    const saved = JSON.parse(harness.store.get("wf_servers_notify_v1") ?? "{}");
    expect(saved.enabled).toBe(true);
    expect(saved.minPlayers).toBe(1);

    // Clicking the notification focuses window and highlights card without immediately launching steam://
    harness.notificationsCreated[0]!.onclick?.({ preventDefault: vi.fn() });
    expect(harness.focusMock).toHaveBeenCalledTimes(1);
    expect(harness.cardEu.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(harness.cardEu.classList.contains("wf-notify-highlight")).toBe(true);
    expect(harness.assignMock).not.toHaveBeenCalled();

    // Second poll immediately after must NOT re-notify (5-minute cooldown)
    harness.triggerPollTick();
    await new Promise((r) => setTimeout(r, 15));
    expect(harness.fetchMock).toHaveBeenCalledTimes(2);
    expect(harness.notificationsCreated).toHaveLength(1);
  });

  it("continues polling while tab is hidden and does not request permission on page load", async () => {
    const harness = loadServerNotifyHarness({
      initialPermission: "granted",
      hidden: true,
      initialStorage: {
        wf_servers_notify_v1: JSON.stringify({
          enabled: true,
          regions: ["eu-west"],
          minPlayers: 1,
          map: "",
        }),
      },
      fetchServersPayload: {
        servers: [
          {
            slug: "eu-duel-1",
            name: "EU Duel 1",
            region: "eu-west",
            connectAddress: "172.237.100.92:44400",
            snapshot: {
              isOnline: true,
              hostnameRaw: "EU Duel 1",
              mapName: "wfdm2",
              playerCount: 1,
              players: [{ score: 4, team: 2 }],
            },
          },
        ],
      },
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(harness.requestPermissionMock).not.toHaveBeenCalled();
    expect(harness.fetchMock).toHaveBeenCalledTimes(1);
    expect(harness.notificationsCreated).toHaveLength(1);

    // Interval tick while hidden MUST still poll (so backgrounded tabs receive alerts)
    harness.triggerPollTick();
    await new Promise((r) => setTimeout(r, 15));
    expect(harness.fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("Moderation fingerprint matching integration", () => {
  it("flags ban evasion and discord_id matches even when banned snapshot is older than recent pool", () => {
    const bannedId = "76561198000000099";
    const altId = "76561198000000101";
    const snapshots: FingerprintCandidateSnapshot[] = [
      {
        steamId: bannedId,
        playerNameRaw: "^1MainBanned",
        playerNameClean: "MainBanned",
        collectedAt: Date.UTC(2026, 0, 1),
        isBanned: true,
        cvars: {
          sensitivity: "1.85",
          m_accel: "0.12",
          fov: "112",
          cg_crosshair: "5",
          cg_crosshair_color: "0 255 128",
          cg_clientHUD: "cleanhud",
          r_picmip: "4",
          discord_id: "banned_user#1234",
        },
      },
      {
        steamId: altId,
        playerNameRaw: "FreshAlt",
        playerNameClean: "FreshAlt",
        collectedAt: Date.UTC(2027, 0, 1),
        isBanned: false,
        cvars: {
          sensitivity: "1.85",
          m_accel: "0.12",
          fov: "112",
          cg_crosshair: "5",
          cg_crosshair_color: "0 255 128",
          cg_clientHUD: "cleanhud",
          r_picmip: "4",
          discord_id: "banned_user#1234",
        },
      },
    ];

    const matches = findSuspiciousFingerprintMatches(snapshots, {
      bannedSteamIds: new Set([bannedId]),
      minSimilarityPct: 75,
      maxResults: 100,
    });

    expect(matches).toHaveLength(1);
    expect(matches[0]!.isBanEvasion).toBe(true);
    expect(matches[0]!.discordMatch).toBe(true);
    expect(matches[0]!.steamIdA).toBe(altId);
    expect(matches[0]!.steamIdB).toBe(bannedId);
    expect(matches[0]!.similarityPct).toBe(100);
  });
});
