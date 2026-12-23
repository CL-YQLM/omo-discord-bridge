import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobRecord } from "../src/activity";
import {
  jobEnvironment,
  jobRecordFile,
  logStamp,
  looksLikeUsageLimit,
  omoArgv,
  planResume,
  runAttempt,
  runJob,
  usageResetAt,
  type AttemptResult,
  type JobRunDeps,
  type JobSpec,
} from "../src/jobs";

const START = Date.parse("2026-12-23T21:00:00.000Z");
const MINUTE = 60_000;

const makeSpec = (dir: string, overrides: Partial<JobSpec> = {}): JobSpec => ({
  jobId: "job-1",
  sessionId: "sess-1",
  name: "runner-test",
  cwd: dir,
  promptFile: join(dir, "prompt.md"),
  continueFile: join(dir, "continue.md"),
  logFile: join(dir, "job.log"),
  command: ["omo"],
  model: "test-model",
  thinking: "low",
  permissionPreset: "workspace",
  permissionRules: ["eval=allow", "external_directory=allow"],
  sessionDir: join(dir, "sessions"),
  maxAttempts: 3,
  activityDir: join(dir, "activity"),
  outboxDir: join(dir, "outbox"),
  notify: true,
  usageFile: join(dir, "usage.json"),
  env: {},
  ...overrides,
});

describe("usage limits", () => {
  test("recognises usage-limit output and ignores ordinary text", () => {
    expect(looksLikeUsageLimit("Error: currently blocked (rate limit) until 01:20")).toBe(true);
    expect(looksLikeUsageLimit("You have reached your usage limit")).toBe(true);
    expect(looksLikeUsageLimit("All Claude accounts are limited")).toBe(true);
    expect(looksLikeUsageLimit("rate limit exceeded")).toBe(true);
    expect(looksLikeUsageLimit("rate limiting is described in the docs")).toBe(false);
    expect(looksLikeUsageLimit("tests passed")).toBe(false);
  });

  test("takes the latest reset among exhausted claude windows", () => {
    const usage = {
      accounts: {
        "anthropic-subscription/default": {
          windows: [
            { id: "claude:5h", usedPercent: 100, resetsAt: "2026-12-24T01:20:00.000Z" },
            { id: "claude:7d", usedPercent: 29, resetsAt: "2026-12-23T21:30:00.000Z" },
            { id: "claude:7d_extra", usedPercent: 100, resetsAt: "2026-12-24T03:00:00.000Z" },
          ],
        },
        other: { windows: [{ id: "codex:5h", usedPercent: 100, resetsAt: "2026-12-25T00:00:00.000Z" }] },
      },
    };
    expect(usageResetAt(usage)).toBe(Date.parse("2026-12-24T03:00:00.000Z"));
    expect(usageResetAt({})).toBeNull();
    expect(usageResetAt(undefined)).toBeNull();
  });

  test("plans the resume from the activity record, then the usage file, then a default", () => {
    const usage = {
      accounts: { a: { windows: [{ id: "claude:5h", usedPercent: 100, resetsAt: new Date(START + 30 * MINUTE).toISOString() }] } },
    };
    expect(planResume({ now: START, recordResumeAt: START + 10 * MINUTE, usage })).toEqual({
      resumeAt: START + 13 * MINUTE,
      source: "activity",
    });
    expect(planResume({ now: START, recordResumeAt: START - MINUTE, usage })).toEqual({
      resumeAt: START + 33 * MINUTE,
      source: "usage",
    });
    expect(planResume({ now: START })).toEqual({ resumeAt: START + 20 * MINUTE, source: "default" });
    expect(planResume({ now: START, recordResumeAt: START + 1_000, marginMs: 0 })).toEqual({
      resumeAt: START + MINUTE,
      source: "activity",
    });
  });
});

describe("omo invocation", () => {
  test("passes every permission rule in one --permission flag", () => {
    expect(omoArgv(makeSpec("/w"))).toEqual([
      "omo",
      "--print",
      "--session-id",
      "sess-1",
      "--name",
      "runner-test",
      "--thinking",
      "low",
      "--permission-preset",
      "workspace",
      "--permission",
      "eval=allow,external_directory=allow",
      "--model",
      "test-model",
      "--session-dir",
      join("/w", "sessions"),
      "-",
    ]);
    expect(omoArgv(makeSpec("/w", { permissionRules: [], model: undefined, sessionDir: undefined })).slice(-3)).toEqual([
      "--permission-preset",
      "workspace",
      "-",
    ]);
  });

  test("stamps log markers in local time because log watchers parse them", () => {
    expect(logStamp(new Date(2026, 11, 23, 15, 4, 46)).slice(0, 19)).toBe("2026-12-23 15:04:46");
  });

  test("builds a clean child environment that keeps the user bus on Linux", () => {
    expect(jobEnvironment("linux", { USER: "alice", SECRET: "x" }, "/home/alice", 1000)).toEqual({
      HOME: "/home/alice",
      LANG: "C.UTF-8",
      TERM: "dumb",
      USER: "alice",
      LOGNAME: "alice",
      PATH: "/home/alice/.local/bin:/home/alice/.bun/bin:/usr/local/bin:/usr/bin:/bin",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    });
    expect(
      jobEnvironment("linux", { LOGNAME: "u", XDG_RUNTIME_DIR: "/run/x", DBUS_SESSION_BUS_ADDRESS: "unix:path=/b" }, "/h", undefined),
    ).toMatchObject({ USER: "u", XDG_RUNTIME_DIR: "/run/x", DBUS_SESSION_BUS_ADDRESS: "unix:path=/b" });
    expect(jobEnvironment("win32", { PATH: "C:\\bin", SystemRoot: "C:\\Windows", SECRET: "x" }, "C:\\Users\\u", undefined)).toEqual({
      HOME: "C:\\Users\\u",
      LANG: "C.UTF-8",
      TERM: "dumb",
      PATH: "C:\\bin",
      SystemRoot: "C:\\Windows",
    });
  });
});

describe("job runner", () => {
  let dir: string;
  let clock: number;
  let waits: number[];
  let logs: string[];
  let deps: JobRunDeps;

  const notices = async (spec: JobSpec) =>
    Promise.all(
      (await readdir(spec.outboxDir))
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map(async (name) => JSON.parse(await readFile(join(spec.outboxDir, name), "utf8")) as { kind: string; title: string; text: string }),
    );
  const registry = async (spec: JobSpec) => JSON.parse(await readFile(jobRecordFile(spec.activityDir, spec.jobId), "utf8")) as JobRecord;
  const writeActivity = async (spec: JobSpec, updatedAt: number, resumeAt: number) => {
    await mkdir(join(spec.activityDir, "sessions"), { recursive: true });
    await writeFile(
      join(spec.activityDir, "sessions", `${spec.sessionId}.json`),
      JSON.stringify({
        version: 1,
        sessionId: spec.sessionId,
        status: "settled",
        firstStartedAt: new Date(updatedAt).toISOString(),
        startedAt: new Date(updatedAt).toISOString(),
        updatedAt: new Date(updatedAt).toISOString(),
        lastAssistantText: "Limit hit while testing.",
        fallbackExhausted: { resumeAt, resumeAtIso: new Date(resumeAt).toISOString(), error: "limit" },
      }),
    );
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "jobs-"));
    await writeFile(join(dir, "prompt.md"), "first task\n");
    await writeFile(join(dir, "continue.md"), "continue please\n");
    clock = START;
    waits = [];
    logs = [];
    deps = {
      now: () => clock,
      wait: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
      log: (line) => void logs.push(line),
      host: "testhost",
      pid: 4242,
    };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("waits for the reset in the activity record, resumes with the continue prompt and records every step", async () => {
    // Given a first attempt that settles on a usage limit resetting in ten minutes
    const spec = makeSpec(dir);
    const prompts: string[] = [];
    let waitingRecord: JobRecord | undefined;
    const attempt = async (_spec: JobSpec, promptFile: string): Promise<AttemptResult> => {
      prompts.push(promptFile);
      if (prompts.length === 1) {
        await writeActivity(spec, clock, clock + 10 * MINUTE);
        return { code: 1, tail: "provider said no" };
      }
      return { code: 0, tail: "All done." };
    };
    const recordingDeps: JobRunDeps = {
      ...deps,
      wait: async (ms) => {
        waitingRecord = await registry(spec);
        await deps.wait(ms);
      },
    };

    // When the job runs
    const final = await runJob(spec, recordingDeps, attempt);

    // Then it waited for reset plus margin, resumed with the continue prompt and finished
    expect(waits).toEqual([13 * MINUTE]);
    expect(logs).toEqual([
      `attempt 1 prompt=${spec.promptFile}`,
      "usage limit (rc=1); sleeping 780s, then resuming (reset time from activity)",
      `attempt 2 prompt=${spec.continueFile}`,
      "finished rc=0",
    ]);
    expect(prompts).toEqual([spec.promptFile, spec.continueFile]);
    expect(waitingRecord).toMatchObject({ status: "waiting_limit", waitingUntil: new Date(START + 13 * MINUTE).toISOString(), attempts: 1 });
    expect(final).toMatchObject({ status: "finished", attempts: 2, exitCode: 0, host: "testhost", runnerPid: 4242 });
    expect(await registry(spec)).toEqual(final);
    const sent = await notices(spec);
    expect(sent.map((notice) => notice.kind)).toEqual(["job_started", "job_limit_wait", "job_resumed", "job_finished"]);
    expect(sent[1].text).toContain(`resuming at ${new Date(START + 13 * MINUTE).toISOString()} (reset time from activity)`);
    expect(sent[3].title).toBe("Job finished: runner-test on testhost");
    expect(sent[3].text).toContain("exit 0 after 2 attempts");
  });

  test("ignores an activity record left by an earlier attempt", async () => {
    const spec = makeSpec(dir);
    await writeActivity(spec, START - MINUTE, START + 10 * MINUTE);

    const final = await runJob(spec, deps, async () => ({ code: 0, tail: "fine" }));

    expect(waits).toEqual([]);
    expect(final).toMatchObject({ status: "finished", attempts: 1 });
    expect((await notices(spec)).at(-1)?.text).toContain("last message: fine");
  });

  test("gives up after the last attempt without waiting again", async () => {
    const spec = makeSpec(dir, { maxAttempts: 2 });

    const final = await runJob(spec, deps, async () => ({ code: 1, tail: "currently blocked (rate limit)" }));

    expect(waits).toEqual([20 * MINUTE]);
    expect(logs).toEqual([
      `attempt 1 prompt=${spec.promptFile}`,
      "usage limit (rc=1); sleeping 1200s, then resuming (reset time from default)",
      `attempt 2 prompt=${spec.continueFile}`,
      "usage limit (rc=1); no attempts left",
      "gave up after 2 attempts",
    ]);
    expect(final).toMatchObject({ status: "gave_up", attempts: 2, exitCode: 1 });
    const sent = await notices(spec);
    expect(sent.map((notice) => notice.kind)).toEqual(["job_started", "job_limit_wait", "job_resumed", "job_finished"]);
    expect(sent[3].title).toBe("Job gave up: runner-test on testhost");
  });

  test("keeps the registry but posts nothing when notices are off", async () => {
    const spec = makeSpec(dir, { notify: false });

    const final = await runJob(spec, deps, async () => ({ code: 0, tail: "fine" }));

    expect(final).toMatchObject({ status: "finished", attempts: 1 });
    expect(await registry(spec)).toEqual(final);
    expect(await readdir(spec.outboxDir).catch(() => [])).toEqual([]);
  });

  test("reports an ordinary failure once", async () => {
    const spec = makeSpec(dir);

    const final = await runJob(spec, deps, async () => ({ code: 3, tail: "Traceback: boom" }));

    expect(waits).toEqual([]);
    expect(final).toMatchObject({ status: "failed", attempts: 1, exitCode: 3 });
    expect((await notices(spec)).map((notice) => notice.title)).toEqual([
      "Job started: runner-test on testhost",
      "Job failed: runner-test on testhost",
    ]);
  });

  test("runs a real child, logs its output and feeds the continue prompt after a limit", async () => {
    // Given a fake omo that hits a usage limit on its first run and succeeds on its second
    const fake = join(dir, "fake-omo.mjs");
    await writeFile(
      fake,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const counter = join(process.env.FAKE_DIR, "count");',
        'const count = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;',
        "writeFileSync(counter, String(count));",
        "const prompt = await Bun.stdin.text();",
        "console.log(`RUN ${count} ARGS ${JSON.stringify(process.argv.slice(2))}`);",
        "console.log(`NOTIFY ${process.env.OMO_ACTIVITY_NOTIFY}`);",
        "console.log(`PROMPT ${prompt.trim()}`);",
        'if (count === 1) { console.error("Error: currently blocked (rate limit) until later"); process.exit(1); }',
        'console.log("All done.");',
      ].join("\n"),
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const spec = makeSpec(dir, { command: [process.execPath, fake], env: { ...env, FAKE_DIR: dir } });
    await writeFile(
      spec.usageFile,
      JSON.stringify({ accounts: { a: { windows: [{ id: "claude:5h", usedPercent: 100, resetsAt: new Date(START + 30 * MINUTE).toISOString() }] } } }),
    );

    // When the runner drives it with the real attempt function
    const final = await runJob(spec, deps, runAttempt);

    // Then both runs are logged, the second got the continue prompt and the child was told not to notify
    const log = await readFile(spec.logFile, "utf8");
    expect(final).toMatchObject({ status: "finished", attempts: 2, exitCode: 0 });
    expect(waits).toEqual([33 * MINUTE]);
    expect(log).toContain('"--permission","eval=allow,external_directory=allow"');
    expect(log).toContain("RUN 1 ARGS");
    expect(log).toContain("PROMPT first task");
    expect(log).toContain("currently blocked (rate limit)");
    expect(log).toContain("PROMPT continue please");
    expect(log).toContain("All done.");
    expect(log.match(/NOTIFY 0/g)).toHaveLength(2);
    expect((await notices(spec)).at(-1)?.text).toContain("All done.");
  });
});
