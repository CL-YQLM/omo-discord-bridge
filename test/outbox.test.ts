import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverOutbox, isOutboxNotice, noticeMessages, writeNotice, type OutboxNotice } from "../src/outbox";

const notice = (overrides: Partial<OutboxNotice> = {}): OutboxNotice => ({
  version: 1,
  kind: "session_settled",
  source: "test",
  createdAt: "2026-12-23T20:00:00.000Z",
  title: "Session finished: demo",
  text: "outcome: finished",
  ...overrides,
});

describe("outbox", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "outbox-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("validates the notice contract", () => {
    expect(isOutboxNotice(notice())).toBe(true);
    expect(isOutboxNotice(notice({ text: "   " }))).toBe(false);
    expect(isOutboxNotice({ ...notice(), version: 2 })).toBe(false);
    expect(isOutboxNotice("nope")).toBe(false);
  });

  test("delivers a written notice once and deletes the file", async () => {
    const sent: string[][] = [];
    await writeNotice(dir, notice({ text: "hello @everyone and <@123> @here" }));
    const first = await deliverOutbox({ dir, send: async (messages) => void sent.push([...messages]) });
    const second = await deliverOutbox({ dir, send: async (messages) => void sent.push([...messages]) });

    expect(first).toEqual({ delivered: 1, failed: 0, retained: 0 });
    expect(second).toEqual({ delivered: 0, failed: 0, retained: 0 });
    expect(sent).toEqual([["Session finished: demo\nhello @\u200beveryone and <\u200b@123> @\u200bhere"]]);
    expect(await readdir(dir)).toEqual([]);
  });

  test("moves unreadable files to failed/ and keeps delivering the rest", async () => {
    await writeFile(join(dir, "0001-broken.json"), "{not json");
    await writeFile(join(dir, "0002-wrong-shape.json"), JSON.stringify({ version: 1, text: "x" }));
    await writeNotice(dir, notice());
    const sent: string[][] = [];

    const result = await deliverOutbox({ dir, send: async (messages) => void sent.push([...messages]) });

    expect(result).toEqual({ delivered: 1, failed: 2, retained: 0 });
    expect(sent).toHaveLength(1);
    expect((await readdir(join(dir, "failed"))).sort()).toEqual(["0001-broken.json", "0002-wrong-shape.json"]);
    expect(await readdir(dir)).toEqual(["failed"]);
  });

  test("keeps the file when Discord rejects the send so it is retried later", async () => {
    await writeNotice(dir, notice());

    const result = await deliverOutbox({
      dir,
      send: async () => {
        throw new Error("gateway down");
      },
    });

    expect(result).toEqual({ delivered: 0, failed: 0, retained: 1 });
    expect((await readdir(dir)).filter((name) => name.endsWith(".json"))).toHaveLength(1);
  });

  test("chunks long text and caps the number of messages", () => {
    const long = notice({ text: "x".repeat(1900 * 6) });
    const messages = noticeMessages(long);
    expect(messages).toHaveLength(4);
    expect(messages.every((part) => part.length <= 1900)).toBe(true);
    expect(messages[3]).toEndWith("[notice truncated]");
  });

  test("reports nothing for a missing directory", async () => {
    const result = await deliverOutbox({ dir: join(dir, "missing"), send: async () => undefined });
    expect(result).toEqual({ delivered: 0, failed: 0, retained: 0 });
  });
});
