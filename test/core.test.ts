import { describe, expect, test } from "bun:test";
import {
  buildPrompt,
  chunks,
  defaultInstanceLockFile,
  isAllowed,
  normalizeOmoEnvAllowlist,
  normalizeOmoPermissionRules,
  omoPermissionArgs,
  parseIdSet,
  RecentMessageIds,
  sanitizeOutput,
  Semaphore,
  sessionId,
  stripBotMention,
} from "../src/core";

describe("core", () => {
  test("parses comma-separated IDs", () => {
    expect([...parseIdSet(" 1,2, 2 ,,3 ")]).toEqual(["1", "2", "3"]);
  });

  test("chunks output under Discord's message limit", () => {
    expect(chunks("abcdef", 2)).toEqual(["ab", "cd", "ef"]);
    expect(chunks("   ")).toEqual(["(no output)"]);
  });

  test("session ID is stable, channel-specific, and UUID-shaped", () => {
    const first = sessionId("bridge", "channel-a");
    expect(first).toBe(sessionId("bridge", "channel-a"));
    expect(first).not.toBe(sessionId("bridge", "channel-b"));
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("enforces owner, guild, channel, and mention policy", () => {
    const policy = {
      ownerIds: new Set(["owner"]),
      guildId: "guild",
      channelIds: new Set(["channel"]),
      allChannels: false,
      requireBotMention: false,
    };
    expect(
      isAllowed(
        { authorId: "owner", guildId: "guild", channelId: "channel", mentionsBot: false },
        policy,
      ),
    ).toBe(true);
    expect(
      isAllowed(
        { authorId: "other", guildId: "guild", channelId: "channel", mentionsBot: false },
        policy,
      ),
    ).toBe(false);
    expect(
      isAllowed(
        { authorId: "owner", guildId: "guild", channelId: "other", mentionsBot: false },
        policy,
      ),
    ).toBe(false);
    expect(
      isAllowed(
        { authorId: "owner", guildId: "guild", channelId: "any", mentionsBot: false },
        { ...policy, allChannels: true, requireBotMention: true },
      ),
    ).toBe(false);
  });

  test("removes both Discord mention formats", () => {
    expect(stripBotMention("<@123> run tests", "123")).toBe("run tests");
    expect(stripBotMention("<@!123> run tests", "123")).toBe("run tests");
  });

  test("sanitizes terminal controls and Discord mentions", () => {
    expect(sanitizeOutput("\u001b[31mred\u001b[0m @everyone <@123>")).toBe(
      "red @\u200beveryone <\u200b@123>",
    );
  });

  test("semaphore bounds concurrent work", async () => {
    const semaphore = new Semaphore(1);
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = semaphore.use(async () => {
      order.push("first-start");
      await firstGate;
      order.push("first-end");
    });
    const second = semaphore.use(async () => {
      order.push("second");
    });
    await Promise.resolve();
    expect(order).toEqual(["first-start"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
  });

  test("uses a shared per-user lock path outside private tmp", () => {
    expect(defaultInstanceLockFile("guild", "linux", { HOME: "/home/user" })).toBe(
      "/home/user/.local/state/omo-discord-bridge/guild.lock",
    );
    expect(
      defaultInstanceLockFile("guild", "linux", {
        HOME: "/home/user",
        XDG_STATE_HOME: "/different/runtime/state",
      }),
    ).toBe("/home/user/.local/state/omo-discord-bridge/guild.lock");
    expect(
      defaultInstanceLockFile("guild", "win32", {
        LOCALAPPDATA: "C:\\Users\\user\\AppData\\Local",
      }),
    ).toBe("C:\\Users\\user\\AppData\\Local\\omo-discord-bridge\\guild.lock");
  });

  test("rejects Discord secret names regardless of casing", () => {
    expect(() => normalizeOmoEnvAllowlist(["discord_bot_token"])).toThrow();
    expect(() => normalizeOmoEnvAllowlist(["DiScOrD_Secret"])).toThrow();
    expect(normalizeOmoEnvAllowlist(["ANTHROPIC_API_KEY", "anthropic_api_key"])).toEqual([
      "ANTHROPIC_API_KEY",
    ]);
  });

  test("normalizes and validates OMO permission rules", () => {
    expect(normalizeOmoPermissionRules(["eval=allow", "EVAL=ALLOW", "bash=ask"])).toEqual([
      "eval=allow",
      "bash=ask",
    ]);
    expect(() => normalizeOmoPermissionRules(["eval"])).toThrow();
    expect(() => normalizeOmoPermissionRules(["eval=maybe"])).toThrow();
    expect(() => normalizeOmoPermissionRules(["bash:a,b=deny"])).toThrow();
  });

  test("passes all permission rules in one flag because OMO keeps only the last --permission", () => {
    expect(omoPermissionArgs([])).toEqual([]);
    expect(omoPermissionArgs(["eval=allow", "external_directory=allow"])).toEqual([
      "--permission",
      "eval=allow,external_directory=allow",
    ]);
  });

  test("puts the host activity block ahead of the request only when one is given", () => {
    const withActivity = buildPrompt("what is running", "workstation", true, "ACTIVITY-BLOCK\n- running now: none");
    expect(withActivity).toContain("\nACTIVITY-BLOCK\n- running now: none\n");
    expect(withActivity.indexOf("ACTIVITY-BLOCK")).toBeLessThan(withActivity.indexOf("what is running"));
    expect(withActivity).toEndWith("what is running");
    expect(buildPrompt("what is running", "workstation", true)).not.toContain("ACTIVITY-BLOCK");
  });

  test("deduplicates recent Discord message IDs and expires old IDs", () => {
    const ids = new RecentMessageIds(100, 2);
    expect(ids.remember("a", 0)).toBe(true);
    expect(ids.remember("a", 1)).toBe(false);
    expect(ids.remember("b", 2)).toBe(true);
    expect(ids.remember("c", 3)).toBe(true);
    expect(ids.remember("a", 4)).toBe(true);
    expect(ids.remember("a", 200)).toBe(true);
  });
});
