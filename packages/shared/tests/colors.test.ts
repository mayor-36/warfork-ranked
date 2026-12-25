import { describe, expect, it } from "vitest";
import {
  WARFORK_COLOR_MAP,
  parseWarforkColors,
  renderWarforkColorsHtml,
  resolveCleanPlayerName,
  stripWarforkColors,
} from "../src/index.js";

describe("Warfork color utilities", () => {
  it("parses and strips multi-color nicknames", () => {
    const raw = "^1ESCAPE^7 twinks";

    expect(stripWarforkColors(raw)).toBe("ESCAPE twinks");
    expect(parseWarforkColors(raw)).toEqual([
      { text: "ESCAPE", colorCode: "1" },
      { text: " twinks", colorCode: "7" },
    ]);

    const html = renderWarforkColorsHtml(raw);
    expect(html).toBe(
      `<span style="color: ${WARFORK_COLOR_MAP["1"]}">ESCAPE</span><span style="color: ${WARFORK_COLOR_MAP["7"]}"> twinks</span>`,
    );
  });

  it("remaps ^0 (black) to #788290 for dark-grey legibility", () => {
    const html = renderWarforkColorsHtml("^0Shadow^7Runner");
    expect(WARFORK_COLOR_MAP["0"]).toBe("#788290");
    expect(html).toContain('<span style="color: #788290">Shadow</span>');
    expect(stripWarforkColors("^0Shadow^7Runner")).toBe("ShadowRunner");
  });

  it("handles trailing ^, consecutive codes, and escaped ^^ safely", () => {
    expect(parseWarforkColors("^1hello^")).toEqual([
      { text: "hello^", colorCode: "1" },
    ]);
    expect(stripWarforkColors("^1hello^")).toBe("hello^");
    expect(stripWarforkColors("plain^")).toBe("plain^");
    expect(parseWarforkColors("^1^2green")).toEqual([
      { text: "green", colorCode: "2" },
    ]);
    expect(stripWarforkColors("^^1literal")).toBe("^1literal");
    expect(parseWarforkColors("")).toEqual([]);
    expect(renderWarforkColorsHtml("")).toBe("");
  });

  it("escapes XSS payloads before wrapping color spans", () => {
    const xss = '^1<script>alert("xss")</script>';
    const html = renderWarforkColorsHtml(xss);

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("</script>");
    expect(html).toBe(
      `<span style="color: ${WARFORK_COLOR_MAP["1"]}">&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;</span>`,
    );

    const attrInjection = `^2' onmouseover='alert(1)&"`;
    const attrHtml = renderWarforkColorsHtml(attrInjection);
    expect(attrHtml).toContain("&#39; onmouseover=&#39;alert(1)&amp;&quot;");
    expect(attrHtml).not.toMatch(/onmouseover='alert/);
  });

  it("resolveCleanPlayerName falls back when color-only or blank names strip to empty", () => {
    expect(stripWarforkColors("^1")).toBe("");
    expect(resolveCleanPlayerName("^1")).toBe("Unnamed");
    expect(resolveCleanPlayerName("^1^2   ", "Player")).toBe("Player");
    expect(resolveCleanPlayerName("  ^4Quake^7Pro  ")).toBe("QuakePro");
  });
});
