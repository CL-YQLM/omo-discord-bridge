import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ActivityRecord, ActivityStatus } from "../extensions/omo-activity";
import { formatDuration } from "../extensions/omo-activity";

export type { ActivityRecord, ActivityStatus };

export type JobStatus = "running" | "waiting_limit" | "finished" | "failed" | "gave_up";

export interface JobRecord {
  readonly version: 1;
  readonly jobId: string;
  readonly sessionId: string;
  readonly name: string;
  readonly cwd: string;
  readonly host: string;
  readonly runnerPid: number;
  readonly status: JobStatus;
  readonly attempts: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly waitingUntil: string | null;
  readonly exitCode: number | null;
  readonly pid: number | null;
  readonly logFile: string;
}

export const isActivityRecord = (value: unknown): value is ActivityRecord => {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<ActivityRecord>;
  return (
    record.version === 1 &&
    typeof record.sessionId === "string" &&
    typeof record.startedAt === "string" &&
    typeof record.firstStartedAt === "string" &&
    (record.status === "running" || record.status === "settled" || record.status === "stopped")
  );
};

export const isJobRecord = (value: unknown): value is JobRecord => {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<JobRecord>;
  return (
    record.version === 1 &&
    typeof record.jobId === "string" &&
    typeof record.sessionId === "string" &&
    typeof record.status === "string" &&
    typeof record.startedAt === "string"
  );
};

const readJsonDir = async <T>(dir: string, guard: (value: unknown) => value is T): Promise<T[]> => {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const result: T[] = [];
  for (const name of names.filter((item) => item.endsWith(".json")).sort()) {
    try {
      const parsed: unknown = JSON.parse(await readFile(join(dir, name), "utf8"));
      if (guard(parsed)) result.push(parsed);
    } catch {
      // A file being replaced or a hand-edited file is skipped, not fatal.
    }
  }
  return result;
};

export const readActivityRecords = (activityDir: string): Promise<ActivityRecord[]> =>
  readJsonDir(join(activityDir, "sessions"), isActivityRecord);

export const readJobRecords = (activityDir: string): Promise<JobRecord[]> =>
  readJsonDir(join(activityDir, "jobs"), isJobRecord);

export const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

export type ActivityState = "running" | "finished" | "stopped" | "stale";

export interface ActivityRow {
  readonly record: ActivityRecord;
  readonly state: ActivityState;
  readonly label: string;
  readonly startedMs: number;
  readonly endedMs: number | null;
}

export interface ActivitySummary {
  readonly running: readonly ActivityRow[];
  readonly waiting: readonly JobRecord[];
  readonly finished: readonly ActivityRow[];
}

export interface SummaryOptions {
  readonly isAlive?: (pid: number) => boolean;
  readonly localHost?: string;
  readonly maxFinished?: number;
}

const parseTime = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export const summarizeActivity = (
  records: readonly ActivityRecord[],
  jobs: readonly JobRecord[] = [],
  options: SummaryOptions = {},
): ActivitySummary => {
  const isAlive = options.isAlive ?? isPidAlive;
  const checkable = (host: string | undefined): boolean => !options.localHost || options.localHost === host;
  const rows: ActivityRow[] = records.map((record) => {
    let state: ActivityState;
    if (record.status === "settled") state = "finished";
    else if (record.status === "stopped") state = "stopped";
    else state = checkable(record.host) && !isAlive(record.pid) ? "stale" : "running";
    const base = record.name ?? record.sessionId;
    return {
      record,
      state,
      label: record.parentSessionId ? `${base} (sub-agent)` : base,
      startedMs: parseTime(record.firstStartedAt) ?? parseTime(record.startedAt) ?? 0,
      endedMs: state === "running" ? null : parseTime(record.settledAt) ?? parseTime(record.updatedAt),
    };
  });
  const running = rows.filter((row) => row.state === "running").sort((a, b) => b.startedMs - a.startedMs);
  const finished = rows
    .filter((row) => row.state !== "running" && !row.record.parentSessionId)
    .sort((a, b) => (b.endedMs ?? 0) - (a.endedMs ?? 0))
    .slice(0, options.maxFinished ?? 10);
  const waiting = jobs.filter(
    (job) =>
      job.status === "waiting_limit" &&
      (!checkable(job.host) || typeof job.runnerPid !== "number" || isAlive(job.runnerPid)),
  );
  return { running, waiting, finished };
};

const shortIso = (ms: number | null): string =>
  ms === null ? "?" : `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}Z`;

const firstLine = (text: string | null, max: number): string => {
  if (!text) return "";
  const line = text.split("\n").find((item) => item.trim()) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const outcome = (row: ActivityRow): string => {
  const { record } = row;
  if (row.state === "stale") return "process gone, never settled";
  if (row.state === "stopped") return "stopped before settling";
  if (record.fallbackExhausted) return `usage limit, reset ${record.fallbackExhausted.resumeAtIso ?? "unknown"}`;
  if (record.error) return `error: ${firstLine(record.error, 80)}`;
  if (record.lastStopReason === "aborted") return "aborted";
  return "finished";
};

export const formatJobs = (summary: ActivitySummary, now = Date.now()): string => {
  const lines: string[] = [`Running (${summary.running.length}):`];
  if (summary.running.length === 0) lines.push("  none");
  for (const row of summary.running) {
    const model = row.record.model ? ` ${row.record.model}` : "";
    lines.push(
      `  ${row.label} [${row.record.mode}] pid ${row.record.pid} since ${shortIso(row.startedMs)} (${formatDuration(now - row.startedMs)})${model}`,
      `    cwd ${row.record.cwd} · id ${row.record.sessionId}`,
    );
  }
  if (summary.waiting.length > 0) {
    lines.push(`Waiting for a usage-limit reset (${summary.waiting.length}):`);
    for (const job of summary.waiting) {
      lines.push(`  ${job.name} until ${job.waitingUntil ?? "unknown"} (attempt ${job.attempts}) · id ${job.sessionId}`);
    }
  }
  lines.push(`Recently finished (${summary.finished.length}):`);
  if (summary.finished.length === 0) lines.push("  none");
  for (const row of summary.finished) {
    const ran = row.endedMs === null ? "" : ` ran ${formatDuration(row.endedMs - row.startedMs)}`;
    lines.push(`  ${row.label} [${row.record.mode}] ${shortIso(row.endedMs)}${ran} · ${outcome(row)}`);
    const excerpt = firstLine(row.record.lastAssistantText, 140);
    if (excerpt) lines.push(`    ${excerpt}`);
  }
  return ["```", ...lines, "```"].join("\n");
};

export const hostActivityBlock = (summary: ActivitySummary, activityDir: string, now = Date.now()): string => {
  const lines: string[] = ["Host activity (OMO sessions on this machine, from the activity records):"];
  if (summary.running.length === 0) lines.push("- running now: none");
  for (const row of summary.running) {
    lines.push(
      `- running now: ${row.label} (id ${row.record.sessionId}, pid ${row.record.pid}, started ${shortIso(row.startedMs)}, ${formatDuration(now - row.startedMs)} ago, cwd ${row.record.cwd})`,
    );
  }
  for (const job of summary.waiting) {
    lines.push(`- waiting for a usage-limit reset: ${job.name} until ${job.waitingUntil ?? "unknown"} (id ${job.sessionId})`);
  }
  const finished = summary.finished.slice(0, 5);
  if (finished.length === 0) lines.push("- recently finished: none");
  for (const row of finished) {
    const excerpt = firstLine(row.record.lastAssistantText, 160);
    lines.push(
      `- finished ${shortIso(row.endedMs)}: ${row.label} (id ${row.record.sessionId}, ${outcome(row)})${excerpt ? ` — ${excerpt}` : ""}`,
    );
  }
  lines.push(
    `- details: ${join(activityDir, "sessions")}/<id>.json holds each session's record; job registry in ${join(activityDir, "jobs")}.`,
  );
  return lines.join("\n");
};
