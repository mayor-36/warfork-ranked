import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  buildAuditCsv,
  escapeCsvCell,
  parseAuditDateRange,
} from "../src/lib/admin/audit.js";
import { formatAdminJobSummary } from "../src/lib/admin/jobSummary.js";
import { formatAchievementDetail } from "../src/lib/format.js";
import {
  buildClearDiscordLinkFlashCookieHeader,
  buildDiscordLinkFlashCookieHeader,
  decryptDiscordLinkFlash,
  DISCORD_LINK_FLASH_COOKIE_NAME,
  encryptDiscordLinkFlash,
} from "../src/lib/playerSession.js";

const WEB_ROOT = resolve(import.meta.dirname, "..");

function collectAllFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectAllFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe("Static strict-CSP scan across ALL files in apps/web/src and apps/web/public/js", () => {
  const allFiles = [
    ...collectAllFiles(resolve(WEB_ROOT, "src")),
    ...collectAllFiles(resolve(WEB_ROOT, "public", "js")),
  ];

  it("finds files to scan and enforces zero inline scripts (except single Bearlytics tag in BaseLayout.astro)", () => {
    expect(allFiles.length).toBeGreaterThan(50);

    let bearlyticsCount = 0;

    for (const filePath of allFiles) {
      const rel = relative(WEB_ROOT, filePath).replaceAll("\\", "/");
      const content = readFileSync(filePath, "utf8");

      // Inspect every <script ...> opening tag (handling both self-closing /> and >...</script>)
      const openScriptRegex = /<script\b([^>]*)>/gi;
      let match: RegExpExecArray | null;
      while ((match = openScriptRegex.exec(content)) !== null) {
        const attrs = match[1] ?? "";
        const isSelfClosing = attrs.trimEnd().endsWith("/");
        expect(attrs, `${rel}: <script> must specify src=`).toMatch(/\bsrc\s*=/i);

        if (/\bis:inline\b/i.test(attrs)) {
          expect(rel, `${rel}: is:inline is only allowed for Bearlytics in BaseLayout.astro`).toBe(
            "src/layouts/BaseLayout.astro",
          );
          expect(attrs).toContain("analyticsScriptPath");
          expect(attrs).toContain("analyticsSiteId");
          expect(isSelfClosing).toBe(true);
          bearlyticsCount += 1;
        }

        if (!isSelfClosing) {
          const afterOpen = content.slice(match.index + match[0].length);
          const closeIdx = afterOpen.search(/<\/script>/i);
          expect(closeIdx, `${rel}: unclosed <script> tag`).toBeGreaterThanOrEqual(0);
          const body = afterOpen.slice(0, closeIdx).trim();
          expect(body, `${rel}: external <script> must have empty body`).toBe("");
        }
      }
    }

    expect(bearlyticsCount).toBe(1);
  });

  it("enforces zero style= attributes, zero .style./cssText mutations, and zero inline on*= event handlers", () => {
    for (const filePath of allFiles) {
      const rel = relative(WEB_ROOT, filePath).replaceAll("\\", "/");
      const content = readFileSync(filePath, "utf8");

      expect(content, `${rel}: inline style= attribute`).not.toMatch(
        /<[^>]*\sstyle\s*=/i,
      );
      expect(content, `${rel}: setAttribute('style', ...)`).not.toMatch(
        /setAttribute\s*\(\s*["']style["']/i,
      );
      expect(content, `${rel}: .style. or .style[ mutation`).not.toMatch(
        /\.style(?:\.|\[)/,
      );
      expect(content, `${rel}: cssText mutation`).not.toMatch(/\bcssText\b/);
      expect(content, `${rel}: inline HTML on*= event handler`).not.toMatch(
        /<[a-zA-Z][^>]*\son[a-z]+\s*=/i,
      );
      expect(content, `${rel}: setAttribute('on...', ...)`).not.toMatch(
        /setAttribute\s*\(\s*["']on[a-z]+["']/i,
      );
    }
  });
});

describe("/admin/audit date range inclusivity and CSV formula-injection escaping", () => {
  it("parses inclusive end-date YYYY-MM-DD as exclusive next-day UTC midnight", () => {
    const range = parseAuditDateRange("2026-12-01", "2026-12-31");
    expect(range.fromError).toBeNull();
    expect(range.toError).toBeNull();
    expect(range.fromDate?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(range.toExclusiveDate?.toISOString()).toBe("2027-01-01T00:00:00.000Z");

    // 2026-12-31T23:59:59.999Z falls strictly below toExclusiveDate
    const endOfDay = new Date("2026-12-31T23:59:59.999Z");
    expect(endOfDay.getTime()).toBeLessThan(range.toExclusiveDate!.getTime());

    // Single-day inclusive range
    const sameDay = parseAuditDateRange("2026-12-31", "2026-12-31");
    expect(sameDay.fromError).toBeNull();
    expect(sameDay.toError).toBeNull();
    expect(sameDay.fromDate?.toISOString()).toBe("2026-12-31T00:00:00.000Z");
    expect(sameDay.toExclusiveDate?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("rejects invalid dates and inverted date ranges cleanly", () => {
    const badDay = parseAuditDateRange("2026-02-30", "not-a-date");
    expect(badDay.fromDate).toBeNull();
    expect(badDay.toExclusiveDate).toBeNull();
    expect(badDay.fromError).toContain("Invalid");
    expect(badDay.toError).toContain("Invalid");

    const inverted = parseAuditDateRange("2026-12-31", "2026-12-01");
    expect(inverted.fromDate).toBeNull();
    expect(inverted.toExclusiveDate).toBeNull();
    expect(inverted.toError).toContain("on or after");
  });

  it("escapes CSV formula-injection prefixes (=, +, -, @, tab, CR) and quotes special characters", () => {
    expect(escapeCsvCell("=CMD('calc')")).toBe(`"'=CMD('calc')"`);
    expect(escapeCsvCell("+SUM(A1:A2)")).toBe(`"'+SUM(A1:A2)"`);
    expect(escapeCsvCell("-1+1")).toBe(`"'-1+1"`);
    expect(escapeCsvCell("@HYPERLINK")).toBe(`"'@HYPERLINK"`);
    expect(escapeCsvCell("\tfoo")).toBe(`"'\tfoo"`);
    expect(escapeCsvCell("\rfoo")).toBe(`"'\rfoo"`);
    expect(escapeCsvCell('plain, "quoted"')).toBe(`"plain, ""quoted"""`);
    expect(escapeCsvCell(null)).toBe("");

    const csv = buildAuditCsv([
      {
        id: 42,
        createdAt: new Date("2026-12-31T23:59:00.000Z"),
        actorSteamId: "76561198000000001",
        actorName: "=EVIL()",
        actorRole: "owner",
        action: "player.ban",
        targetType: "player",
        targetId: "76561198000000002",
        payloadJson: { note: "+cmd", count: 2 },
        ipAddress: "198.51.100.1",
      },
    ]);
    const lines = csv.split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("actor_steam_id,actor_name,actor_role");
    expect(lines[1]).toContain(`"'=EVIL()"`);
    expect(lines[1]).toContain("2026-12-31T23:59:00.000Z");
  });
});

describe("Negative-score achievement display sanitization", () => {
  it("formats stored double-hyphen negative scores cleanly via formatAchievementDetail", () => {
    expect(formatAchievementDetail("Zero deaths in 4--1 win")).toBe(
      "Zero deaths in 4 : -1 win",
    );
    expect(formatAchievementDetail("Won by 36 frags (33--3)")).toBe(
      "Won by 36 frags (33 : -3)",
    );
    expect(formatAchievementDetail("Zero deaths in -1--4 win")).toBe(
      "Zero deaths in -1 : -4 win",
    );
    expect(formatAchievementDetail("Zero deaths in 12-0 win")).toBe(
      "Zero deaths in 12-0 win",
    );
    expect(formatAchievementDetail(null)).toBe("");
    expect(formatAchievementDetail(undefined)).toBe("");
  });
});

describe("jobSummary.ts player.merge formatting", () => {
  it("formats player.merge across pending, running, failed, and succeeded states", () => {
    expect(
      formatAdminJobSummary({
        type: "player.merge",
        status: "pending",
      }),
    ).toEqual({
      label: "Player Account Merge",
      summary: "Waiting for worker…",
    });

    expect(
      formatAdminJobSummary({
        type: "player.merge",
        status: "running",
      }),
    ).toEqual({
      label: "Player Account Merge",
      summary: "Running on worker…",
    });

    expect(
      formatAdminJobSummary({
        type: "player.merge",
        status: "failed",
        errorText: "Source and target must differ",
      }),
    ).toEqual({
      label: "Player Account Merge",
      summary: "Source and target must differ",
    });

    expect(
      formatAdminJobSummary({
        type: "player.merge",
        status: "succeeded",
        paramsJson: {
          altSteamId: "76561198000000011",
          primarySteamId: "76561198000000022",
        },
        resultJson: {
          matchesMoved: 14,
          cupRegistrationsMoved: 2,
          matchesReplayed: 14,
        },
      }),
    ).toEqual({
      label: "Player Account Merge",
      summary:
        "Merged 76561198000000011 -> 76561198000000022 (14 matches, 2 cup regs, 14 replayed)",
    });
  });
});

describe("WarforkName empty & multi-segment screen-reader output", () => {
  it("emits Unnamed fallback and single sr-only consolidated span in WarforkName.astro", () => {
    const astro = readFileSync(
      resolve(WEB_ROOT, "src/components/WarforkName.astro"),
      "utf8",
    );
    expect(astro).toContain('"Unnamed"');
    expect(astro).toContain('<span class="sr-only">{cleanName}</span>');
    expect(astro).toContain('<span aria-hidden="true">');
  });

  it("renders Unnamed, single-segment, and multi-segment sr-only + aria-hidden DOM via profile-preview.js", () => {
    const source = readFileSync(resolve(WEB_ROOT, "public/js/profile-preview.js"), "utf8");

    class MockEl {
      tagName = "SPAN";
      className = "";
      textContent = "";
      value = "";
      children: unknown[] = [];
      attrs = new Map<string, string>();
      listeners = new Map<string, Array<() => void>>();

      setAttribute(k: string, v: string) {
        this.attrs.set(k, String(v));
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      appendChild(child: unknown) {
        this.children.push(child);
        return child;
      }
      replaceChildren(...nodes: unknown[]) {
        this.children = nodes;
        this.textContent = "";
      }
      addEventListener(type: string, fn: () => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      trigger(type: string) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn();
        }
      }
    }
    class MockInput extends MockEl {}

    const input = new MockInput();
    input.value = "^1";

    const preview = new MockEl();
    preview.setAttribute("data-fallback-raw", "");

    const docMock = {
      getElementById: (id: string) => (id === "profile-preferred-name" ? input : null),
      querySelector: (sel: string) =>
        sel === "[data-profile-name-preview]" ? preview : null,
      querySelectorAll: () => [],
      createElement: (tag: string) => {
        const el = new MockEl();
        el.tagName = tag.toUpperCase();
        return el;
      },
      createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
    };

    vm.runInNewContext(source, {
      window: { setInterval: vi.fn(), clearInterval: vi.fn() },
      document: docMock,
      HTMLInputElement: MockInput,
      HTMLElement: MockEl,
      Intl,
      Date,
      Number,
      String,
      Math,
    });

    // Empty / color-code-only ("^1") -> "Unnamed"
    expect(preview.textContent).toBe("Unnamed");

    // Multi-segment ("^1Li^7(Q)^4uid") -> .sr-only "Li(Q)uid" + aria-hidden visual container
    input.value = "^1Li^7(Q)^4uid";
    input.trigger("input");
    expect(preview.children).toHaveLength(2);
    const sr = preview.children[0] as MockEl;
    const visual = preview.children[1] as MockEl;
    expect(sr.className).toBe("sr-only");
    expect(sr.textContent).toBe("Li(Q)uid");
    expect(visual.getAttribute("aria-hidden")).toBe("true");
    expect(visual.children).toHaveLength(3);

    // Single-segment ("^2Solo") -> single .wf-c-2 span without .sr-only
    input.value = "^2Solo";
    input.trigger("input");
    expect(preview.children).toHaveLength(1);
    const solo = preview.children[0] as MockEl;
    expect(solo.className).toBe("wf-c-2");
    expect(solo.textContent).toBe("Solo");
  });
});

describe("/profile/discord flash cookie encryption, decryption, and expiry", () => {
  const csrf = "csrf-secret-token-for-unit-test";
  const payload = {
    steamId: "76561198000000055",
    code: "WF-9911-ABCD",
    expiresAtMs: Date.now() + 60_000,
  };

  it("encrypts and decrypts payload with matching csrfToken and rejects tampering or wrong token", () => {
    const encrypted = encryptDiscordLinkFlash(csrf, payload);
    expect(encrypted.split(".")).toHaveLength(3);
    expect(encrypted).not.toContain(payload.code);

    expect(decryptDiscordLinkFlash(csrf, encrypted)).toEqual(payload);
    expect(decryptDiscordLinkFlash("wrong-csrf-token", encrypted)).toBeNull();
    expect(decryptDiscordLinkFlash(csrf, undefined)).toBeNull();
    expect(decryptDiscordLinkFlash(csrf, "not.valid")).toBeNull();

    const parts = encrypted.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -2)}AA`;
    expect(decryptDiscordLinkFlash(csrf, tampered)).toBeNull();
  });

  it("builds scoped flash cookie headers with 60s TTL and Max-Age=0 clear header", () => {
    const encrypted = encryptDiscordLinkFlash(csrf, payload);
    const httpsCookie = buildDiscordLinkFlashCookieHeader(encrypted, {
      publicSiteUrl: "https://warforkranked.com",
    });
    expect(httpsCookie).toContain(`${DISCORD_LINK_FLASH_COOKIE_NAME}=`);
    expect(httpsCookie).toContain("Path=/profile/discord");
    expect(httpsCookie).toContain("HttpOnly");
    expect(httpsCookie).toContain("SameSite=Lax");
    expect(httpsCookie).toContain("Max-Age=60");
    expect(httpsCookie).toContain("Secure");

    const httpCookie = buildDiscordLinkFlashCookieHeader(encrypted, {
      publicSiteUrl: "http://127.0.0.1:4321",
    });
    expect(httpCookie).not.toContain("Secure");

    const cleared = buildClearDiscordLinkFlashCookieHeader({
      publicSiteUrl: "https://warforkranked.com",
    });
    expect(cleared).toContain("Path=/profile/discord");
    expect(cleared).toContain("Max-Age=0");
  });
});

describe("admin-clips.js .cfg validation (unclosed quote & setCustomValidity)", () => {
  function loadAdminClipsCfgHarness(initialValue = "") {
    const source = readFileSync(resolve(WEB_ROOT, "public/js/admin-clips.js"), "utf8");

    class MockTextArea {
      value = initialValue;
      validityMessage = "";
      listeners = new Map<string, Array<() => void>>();
      setCustomValidity(msg: string) {
        this.validityMessage = msg;
      }
      addEventListener(type: string, fn: () => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      triggerInput(nextValue: string) {
        this.value = nextValue;
        for (const fn of this.listeners.get("input") ?? []) {
          fn();
        }
      }
    }
    class MockForm {}
    class MockInput {}
    class MockButton {}
    class MockElement {}

    const cfgInput = new MockTextArea();
    const cfgFeedback = { textContent: "", className: "" };

    const docMock = {
      getElementById: (id: string) => {
        if (id === "preset-cfg-input") return cfgInput;
        if (id === "preset-cfg-feedback") return cfgFeedback;
        return null;
      },
      querySelector: () => null,
      addEventListener: vi.fn(),
    };

    vm.runInNewContext(source, {
      window: {},
      document: docMock,
      HTMLFormElement: MockForm,
      HTMLInputElement: MockInput,
      HTMLTextAreaElement: MockTextArea,
      HTMLButtonElement: MockButton,
      HTMLElement: MockElement,
      Element: MockElement,
      Set,
      Array,
      String,
      JSON,
    });

    return { cfgInput, cfgFeedback };
  }

  it("flags unclosed quotes and forbidden cvars via setCustomValidity and clears on valid allowlisted cfg", () => {
    const { cfgInput, cfgFeedback } = loadAdminClipsCfgHarness("");

    // Empty input -> invalid
    expect(cfgInput.validityMessage).toBe("Enter at least one allowlisted cvar.");

    // Unclosed quote -> explicit error + setCustomValidity
    cfgInput.triggerInput('seta cg_fov "110');
    expect(cfgInput.validityMessage).toBe('Line 1: unclosed quote (")');
    expect(cfgFeedback.textContent).toContain('Line 1: unclosed quote (")');
    expect(cfgFeedback.className).toContain("text-negative");

    // Forbidden command + delimiter + multiple errors (> 3 shows (+N more))
    cfgInput.triggerInput(
      [
        "exec bad.cfg",
        "fov 110; quit",
        "gl_driver foo",
        "bind x quit",
      ].join("\n"),
    );
    expect(cfgInput.validityMessage).toContain("Line 1:");
    expect(cfgFeedback.textContent).toContain("(+1 more)");

    // Valid allowlisted cvars -> clears custom validity
    cfgInput.triggerInput('fov 110\nseta cg_crosshair "5"');
    expect(cfgInput.validityMessage).toBe("");
    expect(cfgFeedback.textContent).toBe("Valid: 2 allowlisted cvars.");
    expect(cfgFeedback.className).toContain("text-positive");
  });
});

describe("Gate 2 regressions: classic JS parsing, /admin/users combobox, /admin/maps Select All, and wf-seed-list fallback", () => {
  it("parses every file in apps/web/public/js/*.js as a valid classic script without top-level import/export", () => {
    const jsDir = resolve(WEB_ROOT, "public", "js");
    const jsFiles = collectAllFiles(jsDir).filter((f) => f.endsWith(".js"));
    expect(jsFiles.length).toBeGreaterThan(10);

    for (const filePath of jsFiles) {
      const rel = relative(WEB_ROOT, filePath).replaceAll("\\", "/");
      const content = readFileSync(filePath, "utf8");
      expect(content, `${rel}: top-level export not allowed in classic script`).not.toMatch(
        /^\s*export\b/m,
      );
      expect(content, `${rel}: top-level import not allowed in classic script`).not.toMatch(
        /^\s*import\b/m,
      );
      expect(() => new vm.Script(content, { filename: rel }), `${rel}: must parse as classic script`).not.toThrow();
    }
  });

  it("places data-wf-combobox on <input id='u-player-search'> and uses boolean hidden on #u-player-results in /admin/users", () => {
    const usersAstro = readFileSync(
      resolve(WEB_ROOT, "src/pages/admin/users/index.astro"),
      "utf8",
    );
    const inputMatch = usersAstro.match(/<input\b[^>]*id="u-player-search"[^>]*>/s);
    expect(inputMatch).not.toBeNull();
    expect(inputMatch![0]).toContain("data-wf-combobox");
    expect(inputMatch![0]).toContain('data-results-id="u-player-results"');
    expect(inputMatch![0]).toContain('data-target-input="u-steam"');

    // Only the <input> should carry data-wf-combobox (not a wrapper <div>)
    expect(usersAstro.match(/\bdata-wf-combobox\b/g)).toHaveLength(1);

    const resultsMatch = usersAstro.match(/<div\b[^>]*id="u-player-results"[^>]*>/s);
    expect(resultsMatch).not.toBeNull();
    expect(resultsMatch![0]).toMatch(/\bhidden\b/);
    expect(resultsMatch![0]).not.toMatch(/\bclass="[^"]*\bhidden\b[^"]*"/);
  });

  it("targets name='mapSlugs' for Pickup Mappool Select All / Clear in admin/maps and admin-ui.js", () => {
    const mapsAstro = readFileSync(
      resolve(WEB_ROOT, "src/pages/admin/maps/index.astro"),
      "utf8",
    );
    expect(mapsAstro).toContain("data-mappool-checkbox-group");
    expect(mapsAstro).toContain("data-mappool-select-all");
    expect(mapsAstro).toContain("data-mappool-clear-all");
    expect(mapsAstro).toContain('name="mapSlugs"');

    const adminUiSource = readFileSync(
      resolve(WEB_ROOT, "public/js/admin-ui.js"),
      "utf8",
    );

    class MockElement {
      tagName = "DIV";
      attrs = new Map<string, string>();
      getAttribute(name: string) {
        return this.attrs.get(name) ?? null;
      }
      closest(_sel: string): MockElement | null {
        return null;
      }
      querySelector() {
        return null;
      }
      querySelectorAll(): unknown[] {
        return [];
      }
    }
    class MockHtmlElement extends MockElement {}
    class MockInput extends MockHtmlElement {
      type = "checkbox";
      name = "mapSlugs";
      checked = false;
      addEventListener() {}
    }
    class MockButton extends MockHtmlElement {}
    class MockForm extends MockHtmlElement {}
    class MockSelect extends MockHtmlElement {}

    const cb1 = new MockInput();
    const cb2 = new MockInput();
    const selectAllBtn = new MockButton();
    const clearAllBtn = new MockButton();
    const group = new MockHtmlElement();

    group.querySelectorAll = () => [cb1, cb2];
    selectAllBtn.closest = (sel: string) =>
      sel === "[data-mappool-select-all]"
        ? selectAllBtn
        : sel === "[data-mappool-checkbox-group]"
          ? group
          : null;
    clearAllBtn.closest = (sel: string) =>
      sel === "[data-mappool-clear-all]"
        ? clearAllBtn
        : sel === "[data-mappool-checkbox-group]"
          ? group
          : null;

    const docListeners = new Map<string, Array<(ev: unknown) => void>>();
    const docMock = {
      querySelectorAll: () => [],
      querySelector: () => null,
      getElementById: () => null,
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        const list = docListeners.get(type) ?? [];
        list.push(fn);
        docListeners.set(type, list);
      },
    };

    vm.runInNewContext(adminUiSource, {
      window: { location: { href: "https://warforkranked.com/admin/maps" } },
      document: docMock,
      Event: class {},
      Element: MockElement,
      HTMLElement: MockHtmlElement,
      HTMLButtonElement: MockButton,
      HTMLInputElement: MockInput,
      HTMLFormElement: MockForm,
      HTMLSelectElement: MockSelect,
      URL,
      fetch: vi.fn(),
      Set,
      Array,
      String,
      JSON,
    });

    const clickHandlers = docListeners.get("click") ?? [];
    for (const fn of clickHandlers) fn({ target: selectAllBtn });
    expect(cb1.checked).toBe(true);
    expect(cb2.checked).toBe(true);

    for (const fn of clickHandlers) fn({ target: clearAllBtn });
    expect(cb1.checked).toBe(false);
    expect(cb2.checked).toBe(false);
  });

  it("preserves grabbed state across multi-step ArrowDown/ArrowUp moves in wf-seed-list when moveBefore is absent and focusout fires synchronously", () => {
    const compManageSource = readFileSync(
      resolve(WEB_ROOT, "public/js/competition-manage.js"),
      "utf8",
    );

    class MockElement {
      attrs = new Map<string, string>();
      classSet = new Set<string>();
      parentElement: MockElement | null = null;
      children: MockElement[] = [];
      listeners = new Map<string, Array<(ev: unknown) => void>>();
      textContent = "";
      hidden = false;
      disabled = false;
      value = "";

      focus: (_opts?: unknown) => void = vi.fn();
      matches: (_sel: string) => boolean = () => false;
      closest: (_sel: string) => MockElement | null = () => null;
      querySelector: (_sel: string) => MockElement | null = () => null;
      querySelectorAll: (_sel: string) => MockElement[] = () => [];
      before: (_node: MockElement) => void = () => {};
      append: (_node: MockElement) => void = () => {};

      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, String(v));
      }
      removeAttribute(k: string) {
        this.attrs.delete(k);
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      dispatch(type: string, ev: Record<string, unknown>) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(ev);
        }
      }
      get classList() {
        const set = this.classSet;
        return {
          add: (c: string) => set.add(c),
          remove: (c: string) => set.delete(c),
          contains: (c: string) => set.has(c),
          toggle: (c: string, f?: boolean) => (f ? set.add(c) : set.delete(c)),
        };
      }
    }
    // Intentionally omit moveBefore from MockElement.prototype
    class MockHtmlElement extends MockElement {}
    class MockForm extends MockHtmlElement {}
    class MockInput extends MockHtmlElement {}
    class MockButton extends MockHtmlElement {}
    class MockDialog extends MockHtmlElement {}
    class MockOption extends MockHtmlElement {}
    class MockProgress extends MockHtmlElement {}
    class MockSelect extends MockHtmlElement {}

    const seedList = new MockHtmlElement();
    const seedOrderInput = new MockInput();
    const seedLive = new MockHtmlElement();
    const seedForm = new MockForm();

    const makeSeedItem = (steamId: string, name: string) => {
      const item = new MockHtmlElement();
      item.setAttribute("data-seed-item", "");
      item.setAttribute("data-steam-id", steamId);
      item.setAttribute("data-player-name", name);
      item.parentElement = seedList;

      const handle = new MockButton();
      handle.setAttribute("data-seed-handle", "");
      handle.setAttribute("aria-pressed", "false");
      handle.parentElement = item;
      handle.focus = vi.fn();
      handle.matches = (sel: string) => sel === "[data-seed-handle]";
      handle.closest = (sel: string) => (sel === "[data-seed-item]" ? item : null);

      const rank = new MockHtmlElement();
      const hint = new MockHtmlElement();
      const upBtn = new MockButton();
      const downBtn = new MockButton();

      item.querySelector = (sel: string) => {
        if (sel === "[data-seed-rank]") return rank;
        if (sel === "[data-seed-hint]") return hint;
        if (sel === '[data-seed-move="up"]') return upBtn;
        if (sel === '[data-seed-move="down"]') return downBtn;
        return null;
      };

      // Simulate synchronous focusout fired by browsers during DOM detach/re-insert
      item.before = (moving: MockHtmlElement) => {
        seedList.dispatch("focusout", { relatedTarget: null });
        seedList.children = seedList.children.filter((c) => c !== moving);
        const idx = seedList.children.indexOf(item);
        seedList.children.splice(idx, 0, moving);
      };
      return { item, handle, rank };
    };

    const p1 = makeSeedItem("76561198000000001", "Alpha");
    const p2 = makeSeedItem("76561198000000002", "Beta");
    const p3 = makeSeedItem("76561198000000003", "Gamma");
    seedList.children = [p1.item, p2.item, p3.item];

    seedList.append = (moving: MockHtmlElement) => {
      seedList.dispatch("focusout", { relatedTarget: null });
      seedList.children = seedList.children.filter((c) => c !== moving);
      seedList.children.push(moving);
    };
    seedList.querySelectorAll = (sel: string) =>
      sel === "[data-seed-item]" ? [...seedList.children] : [];

    seedForm.querySelector = (sel: string) => {
      if (sel === "[data-seed-list]") return seedList;
      if (sel === "[data-seed-order-input]") return seedOrderInput;
      if (sel === "[data-seed-live]") return seedLive;
      return null;
    };

    const docMock = {
      getElementById: () => null,
      querySelector: (sel: string) => (sel === "[data-seed-reorder-form]" ? seedForm : null),
      querySelectorAll: () => [],
      addEventListener: vi.fn(),
    };

    vm.runInNewContext(compManageSource, {
      window: {
        addEventListener: vi.fn(),
        setTimeout: vi.fn(() => 1),
        clearTimeout: vi.fn(),
      },
      document: docMock,
      fetch: vi.fn(),
      Element: MockElement,
      HTMLElement: MockHtmlElement,
      HTMLButtonElement: MockButton,
      HTMLDialogElement: MockDialog,
      HTMLInputElement: MockInput,
      HTMLOptionElement: MockOption,
      HTMLProgressElement: MockProgress,
      HTMLSelectElement: MockSelect,
      HTMLFormElement: MockForm,
      DOMException: Error,
      Intl,
      Date,
      Number,
      String,
      Array,
      Set,
      JSON,
    });

    // 1. Grab Alpha with Space
    seedList.dispatch("keydown", {
      key: " ",
      target: p1.handle,
      preventDefault: vi.fn(),
    });
    expect(p1.handle.getAttribute("aria-pressed")).toBe("true");

    // 2. Move down twice (into seed 2 via before(), then seed 3 via append())
    seedList.dispatch("keydown", {
      key: "ArrowDown",
      target: p1.handle,
      preventDefault: vi.fn(),
    });
    expect(p1.handle.getAttribute("aria-pressed")).toBe("true");
    expect(seedOrderInput.value).toBe(
      "76561198000000002,76561198000000001,76561198000000003",
    );

    seedList.dispatch("keydown", {
      key: "ArrowDown",
      target: p1.handle,
      preventDefault: vi.fn(),
    });
    expect(p1.handle.getAttribute("aria-pressed")).toBe("true");
    expect(seedOrderInput.value).toBe(
      "76561198000000002,76561198000000003,76561198000000001",
    );

    // 3. Move back up once and verify grabbed state still holds
    seedList.dispatch("keydown", {
      key: "ArrowUp",
      target: p1.handle,
      preventDefault: vi.fn(),
    });
    expect(p1.handle.getAttribute("aria-pressed")).toBe("true");
    expect(seedOrderInput.value).toBe(
      "76561198000000002,76561198000000001,76561198000000003",
    );

    // 4. Drop with Space
    seedList.dispatch("keydown", {
      key: " ",
      target: p1.handle,
      preventDefault: vi.fn(),
    });
    expect(p1.handle.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("scrollbar stability, layered touch targets, and overflow-aware cup tab scroll controls", () => {
  it("reserves scrollbar-gutter on html and layers .wf-touch-target and .wf-menu-button inside @layer components", () => {
    const css = readFileSync(resolve(WEB_ROOT, "src/styles/global.css"), "utf8");
    const htmlBlock = css.match(/html\s*\{[^}]*\}/s);
    expect(htmlBlock).not.toBeNull();
    expect(htmlBlock![0]).toContain("scrollbar-gutter: stable;");

    const wave1Idx = css.indexOf(
      "/* Wave 1 Shared Foundation: touch targets, scroll tables, controls, subtabs, responsive nav & admin shell */",
    );
    expect(wave1Idx).toBeGreaterThan(-1);
    const wave1Section = css.slice(wave1Idx);
    expect(wave1Section).toMatch(/@layer components\s*\{[\s\S]*\.wf-touch-target\s*\{/);
    expect(wave1Section).toMatch(/@layer components\s*\{[\s\S]*\.wf-menu-button\s*\{/);
  });

  it("hides cup tab scroll buttons by default in SSR markup, cache-busts competition-detail.js, and revalidates /js/* in Caddyfile", () => {
    const cupDetail = readFileSync(
      resolve(WEB_ROOT, "src/components/competitions/CupDetail.astro"),
      "utf8",
    );
    const prevMatch = cupDetail.match(/<button\b[^>]*data-tablist-scroll="prev"[^>]*>/s);
    const nextMatch = cupDetail.match(/<button\b[^>]*data-tablist-scroll="next"[^>]*>/s);
    expect(prevMatch).not.toBeNull();
    expect(nextMatch).not.toBeNull();
    expect(prevMatch![0]).toMatch(/\bhidden\b/);
    expect(nextMatch![0]).toMatch(/\bhidden\b/);
    expect(prevMatch![0]).not.toContain("sm:hidden");
    expect(nextMatch![0]).not.toContain("sm:hidden");

    const slugPage = readFileSync(
      resolve(WEB_ROOT, "src/pages/competitions/[slug].astro"),
      "utf8",
    );
    expect(slugPage).toContain('src="/js/competition-detail.js?v=2"');

    const caddyfile = readFileSync(resolve(WEB_ROOT, "../../deploy/Caddyfile"), "utf8");
    expect(caddyfile).toContain("@public_js path /js/*");
    expect(caddyfile).toContain(
      'header @public_js Cache-Control "public, max-age=0, must-revalidate"',
    );
  });

  it("hides scroll buttons when tabs fit and scrolls/updates disabled state when tabs overflow", () => {
    const source = readFileSync(
      resolve(WEB_ROOT, "public/js/competition-detail.js"),
      "utf8",
    );

    class MockElement {
      attrs = new Map<string, string>();
      listeners = new Map<string, Array<(ev: unknown) => void>>();
      parentElement: MockElement | null = null;
      hidden = false;
      disabled = false;
      clientWidth = 0;
      scrollWidth = 0;
      scrollLeft = 0;

      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, String(v));
      }
      removeAttribute(k: string) {
        this.attrs.delete(k);
      }
      toggleAttribute(k: string, force?: boolean) {
        if (force) this.attrs.set(k, "");
        else this.attrs.delete(k);
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const arr = this.listeners.get(type) ?? [];
        arr.push(fn);
        this.listeners.set(type, arr);
      }
      dispatch(type: string, ev: unknown = {}) {
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
      scrollTo(opts: { left?: number }) {
        if (typeof opts?.left === "number") {
          this.scrollLeft = opts.left;
        }
      }
      querySelector(_sel: string): MockElement | null {
        return null;
      }
      querySelectorAll(_sel: string): MockElement[] {
        return [];
      }
    }
    class MockHtmlElement extends MockElement {}
    class MockButton extends MockHtmlElement {}
    class MockDialog extends MockHtmlElement {}
    class MockInput extends MockHtmlElement {}
    class MockProgress extends MockHtmlElement {}
    class MockSelect extends MockHtmlElement {}
    class MockTemplate extends MockHtmlElement {}

    const resizeCallbacks: Array<() => void> = [];
    class MockResizeObserver {
      cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        resizeCallbacks.push(cb);
      }
      observe() {}
    }

    const row = new MockHtmlElement();
    row.clientWidth = 1088;

    const tablist = new MockHtmlElement();
    tablist.parentElement = row;
    tablist.clientWidth = 1088;
    tablist.scrollWidth = 581;

    const prevBtn = new MockButton();
    prevBtn.setAttribute("data-tablist-scroll", "prev");
    prevBtn.hidden = true;

    const nextBtn = new MockButton();
    nextBtn.setAttribute("data-tablist-scroll", "next");
    nextBtn.hidden = true;

    const tabContainer = new MockHtmlElement();
    tabContainer.querySelector = (sel: string) => {
      if (sel === '[data-tablist-scroll="prev"]') return prevBtn;
      if (sel === '[data-tablist-scroll="next"]') return nextBtn;
      if (sel.includes("tablist")) return tablist;
      return null;
    };
    tabContainer.querySelectorAll = (sel: string) => {
      if (sel === "[data-tablist-scroll]") return [prevBtn, nextBtn];
      return [];
    };

    const root = new MockHtmlElement();
    root.querySelector = (sel: string) => (sel === "[data-comp-tabs]" ? tabContainer : null);
    root.querySelectorAll = () => [];

    const docMock = {
      querySelector: (sel: string) => (sel === "[data-competition-detail-root]" ? root : null),
      querySelectorAll: () => [],
      getElementById: () => null,
      fonts: undefined,
    };

    vm.runInNewContext(source, {
      window: {
        location: { hash: "" },
        history: { replaceState: vi.fn() },
        addEventListener: vi.fn(),
        setTimeout: vi.fn(),
        requestAnimationFrame: (fn: () => void) => fn(),
        wfReducedMotion: () => true,
      },
      document: docMock,
      fetch: vi.fn(),
      CustomEvent: class {},
      Element: MockElement,
      HTMLElement: MockHtmlElement,
      HTMLButtonElement: MockButton,
      HTMLDialogElement: MockDialog,
      HTMLInputElement: MockInput,
      HTMLProgressElement: MockProgress,
      HTMLSelectElement: MockSelect,
      HTMLTemplateElement: MockTemplate,
      ResizeObserver: MockResizeObserver,
      Math,
      Number,
      String,
      Array,
      Date,
    });

    // Desktop (1088px >= 581px): buttons remain hidden
    expect(prevBtn.hidden).toBe(true);
    expect(nextBtn.hidden).toBe(true);

    // Narrow mobile (343px row, 241px tablist vs 581px tabs): buttons appear
    row.clientWidth = 343;
    tablist.clientWidth = 241;
    expect(resizeCallbacks.length).toBeGreaterThan(0);
    for (const cb of resizeCallbacks) cb();
    expect(prevBtn.hidden).toBe(false);
    expect(nextBtn.hidden).toBe(false);
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);

    // Click next -> scrolls right and enables prev
    nextBtn.dispatch("click");
    expect(tablist.scrollLeft).toBeGreaterThan(0);
    expect(prevBtn.disabled).toBe(false);

    // Click next again -> reaches maxScroll (340) and disables next
    nextBtn.dispatch("click");
    expect(tablist.scrollLeft).toBe(340);
    expect(nextBtn.disabled).toBe(true);

    // Click prev twice -> returns to 0 and disables prev
    prevBtn.dispatch("click");
    prevBtn.dispatch("click");
    expect(tablist.scrollLeft).toBe(0);
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);
  });
});

describe("Clip delete, maps region pills, clip frag wording, and server card footer", () => {
  it("permanently deletes clips from the clip page and grants player DELETE RLS on clips", () => {
    const clipPage = readFileSync(
      resolve(WEB_ROOT, "src/pages/clips/[id].astro"),
      "utf8",
    );
    expect(clipPage).toContain('name="action" value="delete"');
    expect(clipPage).toContain("Delete Clip");
    expect(clipPage).not.toContain("Hide / Delete Clip");

    const clipActions = readFileSync(
      resolve(WEB_ROOT, "src/pages/clips/[id]/actions.ts"),
      "utf8",
    );
    expect(clipActions).toContain("tx.delete(clips).where(eq(clips.id, clip.id))");
    expect(clipActions).toContain('notice: "clip_deleted"');

    const playerRole = readFileSync(
      resolve(WEB_ROOT, "../../packages/db/src/ensurePlayerRole.ts"),
      "utf8",
    );
    expect(playerRole).toContain("GRANT SELECT, DELETE ON TABLE public.clips TO %I");
    expect(playerRole).toContain("CREATE POLICY clips_player_delete ON public.clips FOR DELETE");
  });

  it("removes region badges and link divider from /maps cards and updates ClipCard borders, hover, and frag wording", () => {
    const mapsPage = readFileSync(
      resolve(WEB_ROOT, "src/pages/maps/index.astro"),
      "utf8",
    );
    expect(mapsPage).not.toContain("getRegionLabel");
    expect(mapsPage).not.toContain("border-border/70");
    expect(mapsPage).not.toContain("border-t pt-2");

    const clipCard = readFileSync(
      resolve(WEB_ROOT, "src/components/ClipCard.astro"),
      "utf8",
    );
    expect(clipCard).toContain('{clip.killCount === 1 ? "frag" : "frags"}');
    expect(clipCard).not.toContain(">K<");
    expect(clipCard).toContain("hover:border-fork");
    expect(clipCard).toContain("transition-colors");
    expect(clipCard).toContain("border-border relative block aspect-video w-full overflow-hidden border-b");
  });

  it("matches ServerCard lower row to bg-surface with border-t and fades gradient to --color-surface", () => {
    const serverCard = readFileSync(
      resolve(WEB_ROOT, "src/components/ServerCard.astro"),
      "utf8",
    );
    expect(serverCard).toContain(
      'class="border-border bg-surface relative z-10 flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2.5"',
    );

    const css = readFileSync(resolve(WEB_ROOT, "src/styles/global.css"), "utf8");
    const bottomFadeMatch = css.match(/\.wf-server-card-bottom-fade\s*\{[^}]*\}/);
    expect(bottomFadeMatch).not.toBeNull();
    expect(bottomFadeMatch![0]).toContain("var(--color-surface)");
    expect(bottomFadeMatch![0]).not.toContain("var(--color-canvas)");
  });
});
