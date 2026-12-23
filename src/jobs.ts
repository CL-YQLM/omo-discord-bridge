import { createWriteStream } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { isActivityRecord, type ActivityRecord, type JobRecord } from "./activity";
import { safeFileName, writeJsonAtomicSync } from "../extensions/omo-activity";
import { writeNotice, type OutboxNotice } from "./outbox";

export const USAGE_LIMIT_PATTERN =
  /currently blocked \(rate limit|usage limit|All Claude accounts|rate[- ]limit(?:ed|s)? (?:reached|exceeded|hit)/i;

export const looksLikeUsageLimit = (tail: string): boolean => USAGE_LIMIT_PATTERN.test(tail);

export interface UsageWindow {
  readonly id?: string;
  readonly usedPercent?: number;
  readonly resetsAt?: string;
}

export interface SubscriptionUsage {
  readonly accounts?: Record<string, { readonly windows?: readonly UsageWindow[] }>;
}

export const usageResetAt = (usage: SubscriptionUsage | undefined, windowPrefix = "claude"): number | null => {
  let latest: number | null = null;
  for (const account of Object.values(usage?.accounts ?? {})) {
    for (const window of account.windows ?? []) {
      if (!String(window.id ?? "").startsWith(windowPrefix)) continue;
      if ((window.usedPercent ?? 0) < 100 || !window.resetsAt) continue;
      const at = Date.parse(window.resetsAt);
      if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
    }
  }
  return latest;
};

export interface ResumePlanInput {
  readonly now: number;
  readonly recordResumeAt?: number | null;
  readonly usage?: SubscriptionUsage;
  readonly marginMs?: number;
  readonly minWaitMs?: number;
  readonly defaultWaitMs?: number;
}

export interface ResumePlan {
  readonly resumeAt: number;
  readonly source: "activity" | "usage" | "default";
}

export const planResume = (input: ResumePlanInput): ResumePlan => {
  const margin = input.marginMs ?? 3 * 60 * 1000;
  const minWait = input.minWaitMs ?? 60 * 1000;
  const defaultWait = input.defaultWaitMs ?? 20 * 60 * 1000;
  const earliest = input.now + minWait;
  if (typeof input.recordResumeAt === "number" && input.recordResumeAt > input.now) {
    return { resumeAt: Math.max(input.recordResumeAt + margin, earliest), source: "activity" };
  }
  const fromUsage = usageResetAt(input.usage);
  if (fromUsage !== null && fromUsage > input.now) {
    return { resumeAt: Math.max(fromUsage + margin, earliest), source: "usage" };
  }
  return { resumeAt: Math.max(input.now + defaultWait, earliest), source: "default" };
};

export interface JobSpec {
  readonly jobId: string;
  readonly sessionId: string;
  readonly name: string;
  readonly cwd: string;
  readonly promptFile: string;
  readonly continueFile: string;
  readonly logFile: string;
  readonly command: readonly string[];
  readonly model?: string;
  readonly thinking: string;
  readonly permissionPreset: string;
  readonly permissionRules: readonly string[];
  readonly sessionDir?: string;
  readonly maxAttempts: number;
  readonly activityDir: string;
  readonly outboxDir: string;
  readonly notify: boolean;
  readonly usageFile: string;
  readonly env: Readonly<Record<string, string>>;
}

export const omoArgv = (spec: JobSpec): string[] => {
  const argv = [
    ...spec.command,
    "--print",
    "--session-id",
    spec.sessionId,
    "--name",
    spec.name,
    "--thinking",
    spec.thinking,
    "--permission-preset",
    spec.permissionPreset,
  ];
  if (spec.permissionRules.length > 0) argv.push("--permission", spec.permissionRules.join(","));
  if (spec.model) argv.push("--model", spec.model);
  if (spec.sessionDir) argv.push("--session-dir", spec.sessionDir);
  argv.push("-");
  return argv;
};

export const jobEnvironment = (
  platform: string,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  uid: number | undefined,
): Record<string, string> => {
  const result: Record<string, string> = { HOME: home, LANG: "C.UTF-8", TERM: "dumb" };
  if (platform === "win32") {
    for (const name of ["SystemRoot", "ComSpec", "PATHEXT", "PATH", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "USERNAME"]) {
      const value = env[name];
      if (value !== undefined) result[name] = value;
    }
    return result;
  }
  const user = env.USER ?? env.LOGNAME ?? "";
  result.USER = user;
  result.LOGNAME = user;
  result.PATH = [`${home}/.local/bin`, `${home}/.bun/bin`, "/usr/local/bin", "/usr/bin", "/bin"].join(":");
  const runtimeDir = env.XDG_RUNTIME_DIR ?? (uid === undefined ? undefined : `/run/user/${uid}`);
  if (runtimeDir) {
    result.XDG_RUNTIME_DIR = runtimeDir;
    result.DBUS_SESSION_BUS_ADDRESS = env.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=${runtimeDir}/bus`;
  }
  return result;
};

export const DEFAULT_CONTINUE_PROMPT =
  "Your previous run in this session was interrupted, most likely by a usage limit. Re-check the current state first (git status, running processes, files you were writing), then continue the original task from where it stopped and finish it, including its final report.\n";

export interface JobRunDeps {
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
  readonly host: string;
  readonly pid: number;
}

export const defaultJobRunDeps = (): JobRunDeps => ({
  now: Date.now,
  wait: (ms) => Bun.sleep(ms),
  log: (line) => console.log(line),
  host: hostname(),
  pid: process.pid,
});

const timestamp = (ms: number): string => new Date(ms).toISOString();

/** Local "YYYY-MM-DD HH:MM:SS ZONE", the marker prefix that log watchers parse. */
export const logStamp = (date: Date = new Date()): string => {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const zone =
    new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
      .formatToParts(date)
      .find((part) => part.type === "timeZoneName")?.value ?? "";
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${zone}`.trimEnd();
};

export const jobRecordFile = (activityDir: string, jobId: string): string =>
  join(activityDir, "jobs", `${safeFileName(jobId)}.json`);

const readActivitySince = async (
  activityDir: string,
  sessionId: string,
  sinceMs: number,
): Promise<ActivityRecord | undefined> => {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(activityDir, "sessions", `${safeFileName(sessionId)}.json`), "utf8"),
    );
    return isActivityRecord(parsed) && Date.parse(parsed.updatedAt) >= sinceMs ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const readUsage = async (path: string): Promise<SubscriptionUsage | undefined> => {
  try {
    return JSON.parse(await readFile(path, "utf8")) as SubscriptionUsage;
  } catch {
    return undefined;
  }
};

export interface AttemptResult {
  readonly code: number;
  readonly tail: string;
}

export const runAttempt = async (
  spec: JobSpec,
  promptFile: string,
  onSpawn: (pid: number) => void,
): Promise<AttemptResult> => {
  const prompt = await readFile(promptFile);
  const logStream = createWriteStream(spec.logFile, { flags: "a" });
  let tail = "";
  const record = (chunk: Uint8Array): void => {
    logStream.write(chunk);
    tail = (tail + new TextDecoder().decode(chunk)).slice(-8000);
  };
  const proc = Bun.spawn(omoArgv(spec), {
    cwd: spec.cwd,
    env: { ...spec.env, OMO_ACTIVITY_NOTIFY: "0" },
    stdin: prompt,
    stdout: "pipe",
    stderr: "pipe",
  });
  onSpawn(proc.pid);
  const drain = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
    for await (const chunk of stream) record(chunk);
  };
  const [code] = await Promise.all([
    proc.exited,
    drain(proc.stdout as ReadableStream<Uint8Array>),
    drain(proc.stderr as ReadableStream<Uint8Array>),
  ]);
  await new Promise<void>((resolve, reject) => logStream.end((error?: Error | null) => (error ? reject(error) : resolve())));
  return { code, tail };
};

export const runJob = async (
  spec: JobSpec,
  deps: JobRunDeps = defaultJobRunDeps(),
  attempt: (spec: JobSpec, promptFile: string, onSpawn: (pid: number) => void) => Promise<AttemptResult> = runAttempt,
): Promise<JobRecord> => {
  await mkdir(join(spec.activityDir, "jobs"), { recursive: true });
  let record: JobRecord = {
    version: 1,
    jobId: spec.jobId,
    sessionId: spec.sessionId,
    name: spec.name,
    cwd: spec.cwd,
    host: deps.host,
    runnerPid: deps.pid,
    status: "running",
    attempts: 0,
    startedAt: timestamp(deps.now()),
    updatedAt: timestamp(deps.now()),
    finishedAt: null,
    waitingUntil: null,
    exitCode: null,
    pid: null,
    logFile: spec.logFile,
  };
  const save = (patch: Partial<JobRecord>): void => {
    record = { ...record, ...patch, updatedAt: timestamp(deps.now()) };
    writeJsonAtomicSync(join(spec.activityDir, "jobs"), `${safeFileName(spec.jobId)}.json`, record);
  };
  const notify = async (kind: string, title: string, lines: readonly string[]): Promise<void> => {
    if (!spec.notify) return;
    const notice: OutboxNotice = {
      version: 1,
      kind,
      source: "run-job",
      createdAt: timestamp(deps.now()),
      title,
      text: lines.join("\n"),
      sessionId: spec.sessionId,
      name: spec.name,
    };
    try {
      await writeNotice(spec.outboxDir, notice);
    } catch (error) {
      console.error(`notice ${kind} not written: ${(error as Error).message}`);
    }
  };
  const facts = `job ${spec.jobId} · session ${spec.sessionId} · cwd ${spec.cwd} · log ${spec.logFile}`;

  save({});
  await notify("job_started", `Job started: ${spec.name} on ${deps.host}`, [facts]);
  let promptFile = spec.promptFile;
  for (let attemptNumber = 1; attemptNumber <= spec.maxAttempts; attemptNumber += 1) {
    deps.log(`attempt ${attemptNumber} prompt=${promptFile}`);
    save({ status: "running", attempts: attemptNumber, waitingUntil: null });
    const attemptStartedMs = deps.now();
    const result = await attempt(spec, promptFile, (pid) => save({ pid }));
    const activity = await readActivitySince(spec.activityDir, spec.sessionId, attemptStartedMs);
    if (activity?.fallbackExhausted || (result.code !== 0 && looksLikeUsageLimit(result.tail))) {
      if (attemptNumber === spec.maxAttempts) {
        deps.log(`usage limit (rc=${result.code}); no attempts left`);
        save({ exitCode: result.code, pid: null });
        break;
      }
      const plan = planResume({
        now: deps.now(),
        recordResumeAt: activity?.fallbackExhausted?.resumeAt ?? null,
        usage: await readUsage(spec.usageFile),
      });
      const until = timestamp(plan.resumeAt);
      const waitSeconds = Math.ceil(Math.max(0, plan.resumeAt - deps.now()) / 1000);
      deps.log(`usage limit (rc=${result.code}); sleeping ${waitSeconds}s, then resuming (reset time from ${plan.source})`);
      save({ status: "waiting_limit", waitingUntil: until, exitCode: result.code, pid: null });
      await notify("job_limit_wait", `Job waiting for a usage-limit reset: ${spec.name}`, [
        `attempt ${attemptNumber} exited ${result.code}; resuming at ${until} (reset time from ${plan.source})`,
        facts,
      ]);
      await deps.wait(Math.max(0, plan.resumeAt - deps.now()));
      await notify("job_resumed", `Job resumed: ${spec.name}`, [`attempt ${attemptNumber + 1} starting`, facts]);
      promptFile = spec.continueFile;
      continue;
    }
    const status = result.code === 0 ? "finished" : "failed";
    save({ status, exitCode: result.code, finishedAt: timestamp(deps.now()), pid: null });
    deps.log(`finished rc=${result.code}`);
    const summary = activity?.lastAssistantText ?? result.tail.trim().slice(-600);
    await notify("job_finished", `Job ${status}: ${spec.name} on ${deps.host}`, [
      `exit ${result.code} after ${attemptNumber} attempt${attemptNumber === 1 ? "" : "s"}`,
      facts,
      ...(summary ? [`last message: ${summary}`] : []),
    ]);
    return record;
  }
  save({ status: "gave_up", finishedAt: timestamp(deps.now()), pid: null });
  deps.log(`gave up after ${spec.maxAttempts} attempts`);
  await notify("job_finished", `Job gave up: ${spec.name} on ${deps.host}`, [
    `${spec.maxAttempts} attempts all ended in a usage limit`,
    facts,
  ]);
  return record;
};
