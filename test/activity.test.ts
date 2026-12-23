import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import omoActivity, {
  assistantText,
  cap,
  defaultActivityDir,
  defaultOutboxDir,
  formatSettledNotice,
  noticeFileName,
  wantsNotice,
  type ActivityRecord,
} from "../extensions/omo-activity";
import {
  formatJobs,
  hostActivityBlock,
  readActivityRecords,
  readJobRecords,
  summarizeActivity,
  type JobRecord,
} from "../src/activity";

const NOW = Date.parse("2026-12-23T21:00:00.000Z");

const record = (overrides: Partial<ActivityRecord>): ActivityRecord => ({
  version: 1,
  sessionId: "sess-1",
  name: "demo",
  parentSessionId: null,
  cwd: "/work/demo",
  pid: 4242,
  host: "workstation",
  mode: "print",
  model: "anthropic-subscription/claude-haiku-5-5",
  status: "settled",
  firstStartedAt: "2026-12-23T20:00:00.000Z",
  startedAt: "2026-12-23T20:00:00.000Z",
  settledAt: "2026-12-23T20:30:00.000Z",
  updatedAt: "2026-12-23T20:30:00.000Z",
  runs: 1,
  lastAssistantText: "Done: shipped the thing.\nSecond line.",
  lastStopReason: "stop",
  error: null,
  fallbackExhausted: null,
  sessionFile: null,
  ...overrides,
});

const running = (overrides: Partial<ActivityRecord>): ActivityRecord =>
  record({
    status: "running",
    pid: 1,
    settledAt: null,
    firstStartedAt: "2026-12-23T20:50:00.000Z",
    startedAt: "2026-12-23T20:50:00.000Z",
    ...overrides,
  });

const job = (overrides: Partial<JobRecord>): JobRecord => ({
  version: 1,
  jobId: "limited-job-1",
  sessionId: "limited",
  name: "limited-job",
  cwd: "/work/demo",
  host: "workstation",
  runnerPid: 1,
  status: "waiting_limit",
  attempts: 2,
  startedAt: "2026-12-23T19:00:00.000Z",
  updatedAt: "2026-12-23T20:30:00.000Z",
  finishedAt: null,
  waitingUntil: "2026-12-23T22:03:00.000Z",
  exitCode: 1,
  pid: null,
  logFile: "/logs/limited.out",
  ...overrides,
});

describe("activity summary", () => {
  test("separates live runs from finished, stale and stopped sessions and hides finished sub-agents", () => {
    // Given one record of every state, including a live and a finished sub-agent
    const records = [
      running({ sessionId: "live", name: "live-job" }),
      running({ sessionId: "child", name: "helper", parentSessionId: "live", firstStartedAt: "2026-12-23T20:55:00.000Z" }),
      record({ sessionId: "child-done", name: "helper-done", parentSessionId: "live", settledAt: "2026-12-23T20:58:00.000Z" }),
      running({ sessionId: "dead", name: "dead-job", pid: 2, updatedAt: "2026-12-23T19:00:00.000Z" }),
      record({ sessionId: "old", name: "old-job", settledAt: "2026-12-23T18:00:00.000Z" }),
      record({ sessionId: "new", name: "new-job" }),
      record({ sessionId: "stopped", name: "stopped-job", status: "stopped", settledAt: null, updatedAt: "2026-12-23T20:45:00.000Z" }),
    ];

    // When only pid 1 is alive and three finished rows are kept
    const summary = summarizeActivity(records, [], { isAlive: (pid) => pid === 1, maxFinished: 3 });

    // Then running rows are newest first and the finished list skips the finished sub-agent
    expect(summary.running.map((row) => row.label)).toEqual(["helper (sub-agent)", "live-job"]);
    expect(summary.finished.map((row) => [row.label, row.state])).toEqual([
      ["stopped-job", "stopped"],
      ["new-job", "finished"],
      ["dead-job", "stale"],
    ]);
  });

  test("ignores the pid for records written on another host", () => {
    const foreign = running({ sessionId: "remote", pid: 99, host: "elsewhere" });
    const summary = summarizeActivity([foreign], [], { isAlive: () => false, localHost: "workstation" });
    expect(summary.running).toHaveLength(1);
  });

  test("lists only waiting jobs whose runner is still alive on this host", () => {
    const jobs = [
      job({ jobId: "a", name: "alive" }),
      job({ jobId: "b", name: "runner-gone", runnerPid: 2 }),
      job({ jobId: "c", name: "done", status: "finished" }),
      job({ jobId: "d", name: "other-host", host: "elsewhere", runnerPid: 2 }),
    ];
    const summary = summarizeActivity([], jobs, { isAlive: (pid) => pid === 1, localHost: "workstation" });
    expect(summary.waiting.map((item) => item.name)).toEqual(["alive", "other-host"]);
  });

  test("!jobs lists running sessions, waiting jobs and recent outcomes", () => {
    const records = [
      running({ sessionId: "live", name: "live-job" }),
      record({
        sessionId: "limited",
        name: "limited-job",
        lastAssistantText: null,
        fallbackExhausted: { resumeAt: NOW + 3_600_000, resumeAtIso: "2026-12-23T22:00:00.000Z", error: "limit" },
      }),
      record({ sessionId: "broken", name: "broken-job", error: "provider exploded", lastAssistantText: null, settledAt: "2026-12-23T20:20:00.000Z" }),
      record({ sessionId: "new", name: "new-job", settledAt: "2026-12-23T20:40:00.000Z" }),
    ];

    const text = formatJobs(summarizeActivity(records, [job({})], { isAlive: () => true }), NOW);

    expect(text).toBe(
      [
        "```",
        "Running (1):",
        "  live-job [print] pid 1 since 2026-12-23 20:50Z (10m 0s) anthropic-subscription/claude-haiku-5-5",
        "    cwd /work/demo · id live",
        "Waiting for a usage-limit reset (1):",
        "  limited-job until 2026-12-23T22:03:00.000Z (attempt 2) · id limited",
        "Recently finished (3):",
        "  new-job [print] 2026-12-23 20:40Z ran 40m 0s · finished",
        "    Done: shipped the thing.",
        "  limited-job [print] 2026-12-23 20:30Z ran 30m 0s · usage limit, reset 2026-12-23T22:00:00.000Z",
        "  broken-job [print] 2026-12-23 20:20Z ran 20m 0s · error: provider exploded",
        "```",
      ].join("\n"),
    );
  });

  test("!jobs says so when nothing is recorded", () => {
    expect(formatJobs(summarizeActivity([], []), NOW)).toBe(
      "```\nRunning (0):\n  none\nRecently finished (0):\n  none\n```",
    );
  });

  test("host activity block names running, waiting and finished sessions and where records live", () => {
    const dir = join("state", "omo-activity");
    const summary = summarizeActivity(
      [running({ sessionId: "live", name: "live-job" }), record({ sessionId: "new", name: "new-job", settledAt: "2026-12-23T20:40:00.000Z" })],
      [job({})],
      { isAlive: () => true },
    );

    const lines = hostActivityBlock(summary, dir, NOW).split("\n");

    expect(lines).toHaveLength(5);
    expect(lines[1]).toEndWith("live-job (id live, pid 1, started 2026-12-23 20:50Z, 10m 0s ago, cwd /work/demo)");
    expect(lines[2]).toEndWith("limited-job until 2026-12-23T22:03:00.000Z (id limited)");
    expect(lines[3]).toEndWith("2026-12-23 20:40Z: new-job (id new, finished) — Done: shipped the thing.");
    expect(lines[4]).toContain(`${join(dir, "sessions")}/<id>.json`);
    expect(lines[4]).toContain(join(dir, "jobs"));
  });

  test("host activity block keeps only the last five finished sessions", () => {
    const finished = Array.from({ length: 7 }, (_, index) =>
      record({ sessionId: `f${index}`, name: `finished-${index}`, settledAt: `2026-12-23T20:${String(10 + index).padStart(2, "0")}:00.000Z` }),
    );

    const lines = hostActivityBlock(summarizeActivity(finished, []), "state", NOW).split("\n");

    expect(lines.filter((line) => line.startsWith("- finished ")).map((line) => line.split(" (")[0])).toEqual([
      "- finished 2026-12-23 20:16Z: finished-6",
      "- finished 2026-12-23 20:15Z: finished-5",
      "- finished 2026-12-23 20:14Z: finished-4",
      "- finished 2026-12-23 20:13Z: finished-3",
      "- finished 2026-12-23 20:12Z: finished-2",
    ]);
  });
});

describe("activity records on disk", () => {
  let dir: string;
  let handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;
  const activityDir = () => join(dir, "activity");
  const outboxDir = () => join(dir, "outbox");
  const outboxNotices = async () =>
    Promise.all(
      (await readdir(outboxDir()).catch(() => [] as string[]))
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map(async (name) => JSON.parse(await readFile(join(outboxDir(), name), "utf8")) as { kind: string; title: string; text: string }),
    );
  const sessionRecord = async (file: string) =>
    JSON.parse(await readFile(join(activityDir(), "sessions", file), "utf8")) as ActivityRecord;
  const context = (sessionId: string, name: string | undefined, extra: Record<string, unknown> = {}) => ({
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionName: () => name,
      getCwd: () => "/work/demo",
      getSessionFile: () => "/sessions/one.jsonl",
      getHeader: () => extra.header,
    },
    model: { id: "claude-haiku-5-5", provider: "anthropic-subscription" },
    mode: (extra.mode as string | undefined) ?? "print",
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "activity-"));
    process.env.OMO_ACTIVITY_DIR = activityDir();
    process.env.OMO_ACTIVITY_OUTBOX_DIR = outboxDir();
    handlers = new Map();
    try {
      omoActivity({ on: (event, handler) => void handlers.set(event, handler as (event: unknown, ctx: unknown) => unknown) });
    } finally {
      delete process.env.OMO_ACTIVITY_DIR;
      delete process.env.OMO_ACTIVITY_OUTBOX_DIR;
    }
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("reads valid session and job records and skips the rest", async () => {
    await mkdir(join(dir, "sessions"), { recursive: true });
    await mkdir(join(dir, "jobs"), { recursive: true });
    await writeFile(join(dir, "sessions", "good.json"), JSON.stringify(record({ sessionId: "good" })));
    await writeFile(join(dir, "sessions", "bad.json"), "{broken");
    await writeFile(join(dir, "sessions", "shape.json"), JSON.stringify({ version: 1 }));
    await writeFile(join(dir, "sessions", "ignored.tmp"), JSON.stringify(record({ sessionId: "tmp" })));
    await writeFile(join(dir, "jobs", "job.json"), JSON.stringify(job({ jobId: "j" })));

    expect((await readActivityRecords(dir)).map((item) => item.sessionId)).toEqual(["good"]);
    expect((await readJobRecords(dir)).map((item) => item.jobId)).toEqual(["j"]);
    expect(await readActivityRecords(join(dir, "missing"))).toEqual([]);
  });

  test("records a run and drops one notice when a headless session settles", async () => {
    const ctx = context("session/one", "demo-job");

    await handlers.get("agent_start")?.({}, ctx);
    const afterStart = await sessionRecord("session_one.json");
    await handlers.get("agent_end")?.(
      { messages: [{ role: "user", content: "hi" }, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All done." }] }] },
      ctx,
    );
    await handlers.get("agent_settled")?.({ fallbackExhausted: { resumeAt: NOW, error: new Error("limit") } }, ctx);
    const settled = await sessionRecord("session_one.json");
    const notices = await outboxNotices();

    expect(afterStart).toMatchObject({ status: "running", runs: 1, pid: process.pid, parentSessionId: null, model: "anthropic-subscription/claude-haiku-5-5" });
    expect(settled).toMatchObject({ status: "settled", lastAssistantText: "All done.", sessionFile: "/sessions/one.jsonl" });
    expect(settled.fallbackExhausted).toEqual({ resumeAt: NOW, resumeAtIso: "2026-12-23T21:00:00.000Z", error: "limit" });
    expect(notices).toHaveLength(1);
    expect(notices[0].kind).toBe("session_settled");
    expect(notices[0].title).toBe(`Session finished: demo-job on ${settled.host}`);
    expect(notices[0].text).toContain("outcome: stopped by a usage limit; reset expected at 2026-12-23T21:00:00.000Z");
    expect(notices[0].text).toContain("last message: All done.");
  });

  test("records but never notifies for bridge children, sub-agents, terminal sessions and runner jobs", async () => {
    const quiet = [
      context("d1", "discord-123"),
      context("c1", "helper", { header: { spawnedBy: { parentSessionId: "root-1" } } }),
      context("t1", "terminal", { mode: "tui" }),
    ];
    for (const ctx of quiet) {
      await handlers.get("agent_start")?.({}, ctx);
      await handlers.get("agent_settled")?.({}, ctx);
    }
    process.env.OMO_ACTIVITY_NOTIFY = "0";
    try {
      const runnerJob = context("r1", "runner-job");
      await handlers.get("agent_start")?.({}, runnerJob);
      await handlers.get("agent_settled")?.({}, runnerJob);
    } finally {
      delete process.env.OMO_ACTIVITY_NOTIFY;
    }

    expect((await readActivityRecords(activityDir())).map((item) => [item.sessionId, item.parentSessionId])).toEqual([
      ["c1", "root-1"],
      ["d1", null],
      ["r1", null],
      ["t1", null],
    ]);
    expect(await outboxNotices()).toEqual([]);
  });

  test("swallows handler failures instead of disturbing the session", () => {
    const broken = { sessionManager: { getSessionId: () => { throw new Error("no session"); } } };
    for (const event of ["agent_start", "agent_end", "agent_settled", "session_shutdown"]) {
      expect(() => handlers.get(event)?.({}, broken)).not.toThrow();
    }
  });

  test("marks a run that shuts down before settling as stopped", async () => {
    const ctx = context("s1", "killed-job");
    await handlers.get("agent_start")?.({}, ctx);
    await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
    expect((await sessionRecord("s1.json")).status).toBe("stopped");
  });
});

describe("extension helpers", () => {
  test("extension, runner and bridge share one state location per platform", () => {
    expect(defaultActivityDir({}, "/home/u", "linux")).toBe("/home/u/.local/state/omo-activity");
    expect(defaultOutboxDir({}, "/home/u", "linux")).toBe("/home/u/.local/state/omo-discord-bridge/outbox");
    expect(defaultOutboxDir({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "C:\\Users\\u", "win32")).toBe(
      "C:\\Users\\u\\AppData\\Local\\omo-discord-bridge\\outbox",
    );
    expect(defaultActivityDir({ OMO_ACTIVITY_DIR: "/elsewhere" }, "/home/u", "linux")).toBe("/elsewhere");
  });

  test("notice policy", () => {
    const root = { name: "nightly-job", mode: "print", parentSessionId: null };
    expect(wantsNotice(root, {})).toBe(true);
    expect(wantsNotice({ ...root, name: null, mode: "rpc" }, {})).toBe(true);
    expect(wantsNotice({ ...root, name: "discord-123456789012345678" }, {})).toBe(false);
    expect(wantsNotice({ ...root, mode: "tui" }, {})).toBe(false);
    expect(wantsNotice({ ...root, parentSessionId: "root-1" }, {})).toBe(false);
    expect(wantsNotice(root, { OMO_ACTIVITY_NOTIFY: "0" })).toBe(false);
    expect(wantsNotice(root, { OMO_ACTIVITY_NOTIFY: "1" })).toBe(true);
  });

  test("settled notice describes errors and plain finishes", () => {
    const dir = join("state", "omo-activity");
    expect(formatSettledNotice(record({ error: "boom", lastAssistantText: null }), dir).text.split("\n")).toEqual([
      "id: sess-1 · mode: print · ran: 30m 0s · model: anthropic-subscription/claude-haiku-5-5",
      "cwd: /work/demo",
      "outcome: ended with an error: boom",
      `details: ${join(dir, "sessions", "sess-1.json")}`,
    ]);
    expect(formatSettledNotice(record({}), dir).text).toContain("outcome: finished\nlast message: Done: shipped the thing.");
  });

  test("notice file names sort in write order within one millisecond", () => {
    const names = Array.from({ length: 40 }, () => noticeFileName(1, 2));
    expect([...names].sort()).toEqual(names);
  });

  test("extracts assistant text and caps long values", () => {
    expect(
      assistantText({ role: "assistant", content: [{ type: "thinking", text: "x" }, { type: "text", text: " a " }, { type: "text", text: "b" }] }),
    ).toBe("a \nb");
    expect(assistantText({ role: "assistant", content: "plain" })).toBe("plain");
    expect(cap("abcdef", 4)).toBe("abc…");
    expect(cap("abc", 4)).toBe("abc");
  });
});
