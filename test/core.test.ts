import { describe, expect, test } from "bun:test";
import {
  buildPrompt,
  chunks,
  isAllowed,
  parseIdSet,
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

  test("writes task into stdin prompt and includes approval rule", () => {
    const prompt = buildPrompt("run tests", "server", true);
    expect(prompt).toContain("Request: run tests");
    expect(prompt).toContain("Do not git push");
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
});
