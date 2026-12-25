import dgram from "node:dgram";
import { describe, expect, it } from "vitest";
import {
  detectRconErrorResponse,
  MAX_UDP_PACKET_BYTES,
  MAX_UDP_PLAYERS,
  parseStatusResponse,
  pollActiveServersUdp,
  queryServerStatus,
  sendRconCommand,
} from "../src/udp/query.js";

function buildOobPacket(body: string): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xff, 0xff, 0xff]),
    Buffer.from(body, "utf8"),
  ]);
}

describe("parseStatusResponse", () => {
  it("parses a standard Warfork Duel server with color-coded multi-word names and team column", () => {
    const packet = buildOobPacket(
      [
        "statusResponse",
        "\\sv_hostname\\^4Warfork Ranked^7 EU Duel #1\\mapname\\wfdm12\\g_gametype\\duel\\sv_maxclients\\16\\clients\\3",
        '14 28 "^1ESCAPE^7 twinks" 2',
        '9 34 "^4TETO^7 Maine" 3',
        '0 52 "^2Coach^7 With Multiple Words" 1',
        "",
      ].join("\n"),
    );

    const parsed = parseStatusResponse(packet);

    expect(parsed.hostnameRaw).toBe("^4Warfork Ranked^7 EU Duel #1");
    expect(parsed.hostnameClean).toBe("Warfork Ranked EU Duel #1");
    expect(parsed.mapName).toBe("wfdm12");
    expect(parsed.gametype).toBe("duel");
    expect(parsed.maxPlayers).toBe(16);
    expect(parsed.clients).toBe(3);
    expect(parsed.info.sv_hostname).toBe("^4Warfork Ranked^7 EU Duel #1");
    expect(parsed.players).toEqual([
      {
        score: 14,
        ping: 28,
        rawName: "^1ESCAPE^7 twinks",
        cleanName: "ESCAPE twinks",
        team: 2,
      },
      {
        score: 9,
        ping: 34,
        rawName: "^4TETO^7 Maine",
        cleanName: "TETO Maine",
        team: 3,
      },
      {
        score: 0,
        ping: 52,
        rawName: "^2Coach^7 With Multiple Words",
        cleanName: "Coach With Multiple Words",
        team: 1,
      },
    ]);
  });

  it("parses an empty server with 0 players", () => {
    const packet = buildOobPacket(
      [
        "statusResponse",
        "\\sv_hostname\\Empty Duel Server\\mapname\\wfdm5\\g_gametype\\duel\\sv_maxclients\\8\\clients\\0",
        "",
      ].join("\n"),
    );

    const parsed = parseStatusResponse(packet);

    expect(parsed.hostnameRaw).toBe("Empty Duel Server");
    expect(parsed.hostnameClean).toBe("Empty Duel Server");
    expect(parsed.mapName).toBe("wfdm5");
    expect(parsed.gametype).toBe("duel");
    expect(parsed.maxPlayers).toBe(8);
    expect(parsed.clients).toBe(0);
    expect(parsed.players).toEqual([]);
  });

  it("handles negative scores and missing optional team field", () => {
    const packet = buildOobPacket(
      [
        "statusResponse",
        "\\sv_hostname\\Warfork Test\\mapname\\wfdm2\\g_gametype\\duel\\sv_maxclients\\12",
        '-3 41 "^3Unlucky^7 Selfkill" 2',
        '-1 19 "^5No Team Player"',
      ].join("\n"),
    );

    const parsed = parseStatusResponse(packet);

    expect(parsed.clients).toBe(2);
    expect(parsed.players).toEqual([
      {
        score: -3,
        ping: 41,
        rawName: "^3Unlucky^7 Selfkill",
        cleanName: "Unlucky Selfkill",
        team: 2,
      },
      {
        score: -1,
        ping: 19,
        rawName: "^5No Team Player",
        cleanName: "No Team Player",
        team: null,
      },
    ]);
  });

  it("supports both g_gametype and gametype keys (preferring g_gametype)", () => {
    const withGametypeOnly = parseStatusResponse(
      buildOobPacket(
        [
          "statusResponse",
          "\\sv_hostname\\Server A\\mapname\\wfdm10\\gametype\\duel_ranked\\sv_maxclients\\10",
        ].join("\n"),
      ),
    );
    expect(withGametypeOnly.gametype).toBe("duel_ranked");

    const withBoth = parseStatusResponse(
      buildOobPacket(
        [
          "statusResponse",
          "\\sv_hostname\\Server B\\mapname\\wfdm10\\gametype\\fallback\\g_gametype\\duel\\sv_maxclients\\10",
        ].join("\n"),
      ),
    );
    expect(withBoth.gametype).toBe("duel");
  });

  it("handles CRLF line endings and empty info values cleanly", () => {
    const packet = buildOobPacket(
      "statusResponse\r\n\\sv_hostname\\CRLF Server\\g_needpass\\\\mapname\\wfdm6\\gametype\\duel\\sv_maxclients\\6\r\n5 22 \"^6Alpha\" 2\r\n",
    );

    const parsed = parseStatusResponse(packet);
    expect(parsed.info.g_needpass).toBe("");
    expect(parsed.mapName).toBe("wfdm6");
    expect(parsed.players).toHaveLength(1);
    expect(parsed.players[0]?.cleanName).toBe("Alpha");
  });

  it("throws descriptive errors on invalid or truncated packets", () => {
    // Empty buffer
    expect(() => parseStatusResponse(Buffer.alloc(0))).toThrow(
      /0xFFFFFFFF/i,
    );

    // Truncated OOB prefix
    expect(() => parseStatusResponse(Buffer.from([0xff, 0xff]))).toThrow(
      /0xFFFFFFFF/i,
    );

    // Wrong response command
    expect(() =>
      parseStatusResponse(buildOobPacket("infoResponse\n\\mapname\\wfdm12")),
    ).toThrow(/unexpected header/i);

    // Missing info line
    expect(() =>
      parseStatusResponse(buildOobPacket("statusResponse\n")),
    ).toThrow(/info line/i);

    // Truncated infostring (odd key/value count)
    expect(() =>
      parseStatusResponse(
        buildOobPacket("statusResponse\n\\sv_hostname\\Warfork\\mapna"),
      ),
    ).toThrow(/truncated/i);

    // Truncated/malformed player line
    expect(() =>
      parseStatusResponse(
        buildOobPacket(
          "statusResponse\n\\sv_hostname\\Warfork\\mapname\\wfdm12\n14 32 \"^1ESCAPE",
        ),
      ),
    ).toThrow(/malformed player line/i);
  });

  it("rejects oversized UDP packets and caps excessive player counts at MAX_UDP_PLAYERS", () => {
    const oversized = Buffer.alloc(MAX_UDP_PACKET_BYTES + 1, 0xff);
    expect(() => parseStatusResponse(oversized)).toThrow(/exceeds/i);

    const manyPlayers = Array.from(
      { length: MAX_UDP_PLAYERS + 5 },
      (_, idx) => `0 10 "Player${idx}" 0`,
    );
    const packet = buildOobPacket(
      ["statusResponse", "\\sv_hostname\\Flood\\mapname\\wfdm12", ...manyPlayers].join("\n"),
    );
    const parsed = parseStatusResponse(packet);
    expect(parsed.players).toHaveLength(MAX_UDP_PLAYERS);
  });

  it("verifies getstatus challenge and ignores malformed/wrong-challenge packets until valid reply arrives", async () => {
    const server = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => server.bind(0, "127.0.0.1", resolve));
    const port = server.address().port;

    try {
      server.on("message", (msg, rinfo) => {
        const text = msg.subarray(4).toString("ascii").trim();
        const challenge = text.split(/\s+/)[1] ?? "";
        // 1. Send malformed garbage packet first
        server.send(Buffer.from("garbage"), rinfo.port, rinfo.address);
        // 2. Send wrong-challenge packet second
        server.send(
          buildOobPacket(
            "statusResponse\n\\challenge\\wrongchal\\sv_hostname\\Spoof\\mapname\\wfdm1\n",
          ),
          rinfo.port,
          rinfo.address,
        );
        // 3. Send valid packet with echoed challenge
        setTimeout(() => {
          server.send(
            buildOobPacket(
              `statusResponse\n\\challenge\\${challenge}\\sv_hostname\\RealServer\\mapname\\wfdm12\\sv_maxclients\\16\n`,
            ),
            rinfo.port,
            rinfo.address,
          );
        }, 20);
      });

      const res = await queryServerStatus("127.0.0.1", port, 1000);
      expect(res.isOnline).toBe(true);
      if (res.isOnline) {
        expect(res.status.hostnameClean).toBe("RealServer");
        expect(res.status.mapName).toBe("wfdm12");
      }
    } finally {
      server.close();
    }
  });

  it("isolates per-server errors in pollActiveServersUdp so remaining servers are still polled", async () => {
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async () => [
            { id: 1, slug: "bad-srv", host: "127.0.0.1", udpPort: 44400 },
            { id: 2, slug: "good-srv", host: "127.0.0.1", udpPort: 44401 },
          ],
        }),
      }),
    } as unknown as Parameters<typeof pollActiveServersUdp>[0];

    const outcomes = await pollActiveServersUdp(fakeDb, {
      dryRun: true,
      queryFn: async (_host, port) => {
        if (port === 44400) {
          throw new Error("simulated per-server failure");
        }
        return {
          isOnline: true,
          latencyMs: 5,
          status: {
            info: {},
            hostnameRaw: "Good",
            hostnameClean: "Good",
            mapName: "wfdm12",
            gametype: "duel_ranked",
            maxPlayers: 16,
            clients: 0,
            players: [],
          },
        };
      },
    });

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.slug).toBe("good-srv");
    expect(outcomes[0]?.result.isOnline).toBe(true);
  });
});

describe("RCON response validation & source verification (H4)", () => {
  it("detects Warfork/Qfusion RCON error responses", () => {
    expect(detectRconErrorResponse("Bad rcon_password.\n")).toMatch(
      /bad rcon_password/i,
    );
    expect(
      detectRconErrorResponse(
        "You must set 'rcon_password' before issuing an rcon command.\n",
      ),
    ).toMatch(/not configured/i);
    expect(detectRconErrorResponse("Bad rcon_address.\n")).toMatch(
      /bad rcon_address/i,
    );
    expect(detectRconErrorResponse("Couldn't find map: nope123\n")).toMatch(
      /not found/i,
    );
    expect(detectRconErrorResponse('Unknown command "foo"\n')).toMatch(
      /unknown/i,
    );
    expect(detectRconErrorResponse("Changing map to wfdm12...\n")).toBeNull();
    expect(detectRconErrorResponse("")).toBeNull();
  });

  it("rejects Bad rcon_password and Couldn't find map replies over UDP and ignores wrong source ports", async () => {
    const server = dgram.createSocket("udp4");
    const spoofer = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => server.bind(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => spoofer.bind(0, "127.0.0.1", resolve));
    const port = server.address().port;

    try {
      server.on("message", (msg, rinfo) => {
        const text = msg.subarray(4).toString("utf8");
        if (text.includes("wrongpass")) {
          // Send spoofed "ok" from wrong port first — must be ignored
          spoofer.send(
            buildOobPacket("print\nok\n"),
            rinfo.port,
            "127.0.0.1",
          );
          setTimeout(() => {
            server.send(
              buildOobPacket("print\nBad rcon_password.\n"),
              rinfo.port,
              rinfo.address,
            );
          }, 25);
          return;
        }
        if (text.includes("missing_map")) {
          server.send(
            buildOobPacket("print\nCouldn't find map: missing_map\n"),
            rinfo.port,
            rinfo.address,
          );
          return;
        }
        server.send(
          buildOobPacket("print\nChanging map to wfdm12\n"),
          rinfo.port,
          rinfo.address,
        );
      });

      const badPass = await sendRconCommand(
        "127.0.0.1",
        port,
        "wrongpass",
        "map wfdm12",
        1000,
      );
      expect(badPass.ok).toBe(false);
      if (!badPass.ok) {
        expect(badPass.error).toMatch(/bad rcon_password/i);
      }

      const badMap = await sendRconCommand(
        "127.0.0.1",
        port,
        "goodpass",
        "map missing_map",
        1000,
      );
      expect(badMap.ok).toBe(false);
      if (!badMap.ok) {
        expect(badMap.error).toMatch(/not found/i);
      }

      const okRes = await sendRconCommand(
        "127.0.0.1",
        port,
        "goodpass",
        "map wfdm12",
        1000,
      );
      expect(okRes.ok).toBe(true);
    } finally {
      server.close();
      spoofer.close();
    }
  });

  it("rejects RCON control/quote injection characters, quotes whitespace passphrases, and avoids Object.prototype collisions", async () => {
    const protoPacket = buildOobPacket(
      "statusResponse\n\\hasOwnProperty\\1\\sv_hostname\\ProtoSafe\\mapname\\wfdm12\\sv_maxclients\\16\n",
    );
    const parsed = parseStatusResponse(protoPacket);
    expect(parsed.hostnameClean).toBe("ProtoSafe");
    expect(Object.getPrototypeOf(parsed.info)).toBeNull();

    const newlineCmd = await sendRconCommand(
      "127.0.0.1",
      44400,
      "secret",
      "status\nquit",
      200,
    );
    expect(newlineCmd.ok).toBe(false);

    const quotePass = await sendRconCommand(
      "127.0.0.1",
      44400,
      'bad"pass',
      "status",
      200,
    );
    expect(quotePass.ok).toBe(false);

    const server = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => server.bind(0, "127.0.0.1", resolve));
    const port = server.address().port;
    let receivedWire = "";
    try {
      server.on("message", (msg, rinfo) => {
        receivedWire = msg.subarray(4).toString("utf8");
        server.send(buildOobPacket("print\nok\n"), rinfo.port, rinfo.address);
      });
      const res = await sendRconCommand(
        "127.0.0.1",
        port,
        "my pass phrase",
        "status",
        1000,
      );
      expect(res.ok).toBe(true);
      expect(receivedWire).toBe('rcon "my pass phrase" status\n');
    } finally {
      server.close();
    }
  });
});
