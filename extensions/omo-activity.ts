/**
 * omo-activity: records every OMO session's agent runs and reports settled
 * headless sessions to the Discord bridge.
 *
 * Install globally (every session of the account loads it):
 *   ~/.omo/agent/extensions/omo-activity.ts
 *
 * On agent_start and agent_settled it writes
 *   <activity dir>/sessions/<sessionId>.json
 * On agent_settled it drops a notice JSON into the bridge outbox directory when
 * wantsNotice() says the session should be reported.
 *
 * Directories (defaults, overridable through the environment):
 *   OMO_ACTIVITY_DIR         ~/.local/state/omo-activity
 *   OMO_ACTIVITY_OUTBOX_DIR  ~/.local/state/omo-discord-bridge/outbox
 *
 * The extension must never throw into the host or slow a session: every
 * handler swallows its own errors, files are small, capped and written
 * atomically (temporary file + rename), and nothing waits on the network.
 *
 * This file is self-contained on purpose: it is copied as-is to the global
 * extensions directory, so it must not import from the bridge sources.
 */
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, posix, win32 } from "node:path";

export const ACTIVITY_RECORD_VERSION = 1;
export const OUTBOX_NOTICE_VERSION = 1;

export type ActivityStatus = "running" | "settled" | "stopped";

export interface ActivityFallback {
  /** Epoch milliseconds of the usage-limit reset OMO collected, if any. */
  readonly resumeAt: number | null;
  readonly resumeAtIso: string | null;
  readonly error: string | null;
}

export interface ActivityRecord {
  readonly version: typeof ACTIVITY_RECORD_VERSION;
  readonly sessionId: string;
  readonly name: string | null;
  readonly parentSessionId: string | null;
  readonly cwd: string;
  readonly pid: number;
  readonly host: string;
  readonly mode: string;
  readonly model: string | null;
  readonly status: ActivityStatus;
  /** First agent_start this process saw for the session. */
  readonly firstStartedAt: string;
  /** Start of the latest low-level agent run (retries and compactions start new ones). */
  readonly startedAt: string;
  readonly settledAt: string | null;
  readonly updatedAt: string;
  readonly runs: number;
  readonly lastAssistantText: string | null;
  readonly lastStopReason: string | null;
  readonly error: string | null;
  readonly fallbackExhausted: ActivityFallback | null;
  readonly sessionFile: string | null;
}

export interface OutboxNotice {
  readonly version: typeof OUTBOX_NOTICE_VERSION;
  readonly kind: string;
  readonly source: string;
  readonly createdAt: string;
  readonly title: string;
  readonly text: string;
  readonly sessionId?: string;
  readonly name?: string | null;
}

export const EXCERPT_MAX_CHARS = 600;
export const ERROR_MAX_CHARS = 500;
const NAME_MAX_CHARS = 120;
const PATH_MAX_CHARS = 300;

type Env = Readonly<Record<string, string | undefined>>;

const stateDir = (platform: string, env: Env, home: string, ...parts: string[]): string =>
  platform === "win32"
    ? win32.join(env.LOCALAPPDATA ?? env.APPDATA ?? env.USERPROFILE ?? home, ...parts)
    : posix.join(home, ".local", "state", ...parts);

export const defaultActivityDir = (env: Env, home: string, platform: string = process.platform): string =>
  env.OMO_ACTIVITY_DIR?.trim() || stateDir(platform, env, home, "omo-activity");

export const defaultOutboxDir = (env: Env, home: string, platform: string = process.platform): string =>
  env.OMO_ACTIVITY_OUTBOX_DIR?.trim() || stateDir(platform, env, home, "omo-discord-bridge", "outbox");

export const cap = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;

export const safeFileName = (id: string): string =>
  id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 150) || "unknown";

export const formatDuration = (ms: number): string => {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
};

/** Writes JSON to dir/file through a temporary file so readers never see a partial file. */
export const writeJsonAtomicSync = (dir: string, file: string, value: unknown): string => {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, file);
  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 1), { mode: 0o600 });
  try {
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temporary file is already gone.
    }
    throw error;
  }
  return target;
};

let noticeCounter = 0;

export const noticeFileName = (now: number, pid: number): string => {
  noticeCounter += 1;
  const random = Math.floor(Math.random() * 0xffff).toString(16).padStart(4, "0");
  return `${now}-${pid}-${noticeCounter.toString(36).padStart(6, "0")}-${random}.json`;
};

export const writeNoticeSync = (dir: string, notice: OutboxNotice): string =>
  writeJsonAtomicSync(dir, noticeFileName(Date.now(), process.pid), notice);

export const formatSettledNotice = (record: ActivityRecord, activityDir: string): OutboxNotice => {
  const label = record.name ?? record.sessionId;
  const lines: string[] = [];
  const started = Date.parse(record.firstStartedAt);
  const settled = record.settledAt ? Date.parse(record.settledAt) : Number.NaN;
  const duration =
    Number.isFinite(started) && Number.isFinite(settled) ? formatDuration(settled - started) : "unknown";
  const facts = [`id: ${record.sessionId}`, `mode: ${record.mode}`, `ran: ${duration}`];
  if (record.model) facts.push(`model: ${record.model}`);
  lines.push(facts.join(" · "));
  lines.push(`cwd: ${record.cwd}`);
  let outcome = "finished";
  if (record.fallbackExhausted) {
    const until = record.fallbackExhausted.resumeAtIso ?? "unknown time";
    outcome = `stopped by a usage limit; reset expected at ${until}`;
  } else if (record.error) {
    outcome = `ended with an error: ${record.error}`;
  } else if (record.lastStopReason === "aborted") {
    outcome = "aborted";
  }
  lines.push(`outcome: ${outcome}`);
  if (record.lastAssistantText) lines.push(`last message: ${record.lastAssistantText}`);
  lines.push(`details: ${join(activityDir, "sessions", `${safeFileName(record.sessionId)}.json`)}`);
  return {
    version: OUTBOX_NOTICE_VERSION,
    kind: "session_settled",
    source: "omo-activity",
    createdAt: new Date().toISOString(),
    title: `Session finished: ${label} on ${record.host}`,
    text: lines.join("\n"),
    sessionId: record.sessionId,
    name: record.name,
  };
};

/**
 * Sessions that get no notice when they settle: Discord bridge children (the bridge
 * replies itself), interactive terminal sessions (a person is watching), sub-agents
 * (their parent reports), and runs whose launcher posts its own notices
 * (OMO_ACTIVITY_NOTIFY=0, set by the job runner).
 */
export const wantsNotice = (record: Pick<ActivityRecord, "name" | "mode" | "parentSessionId">, env: Env): boolean =>
  !["0", "false", "off", "no"].includes((env.OMO_ACTIVITY_NOTIFY ?? "").trim().toLowerCase()) &&
  record.mode !== "tui" &&
  record.parentSessionId === null &&
  !(record.name ?? "").startsWith("discord-");

interface MessageLike {
  readonly role?: string;
  readonly content?: string | ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  readonly stopReason?: string;
  readonly errorMessage?: string;
}

export const assistantText = (message: MessageLike): string => {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n")
    .trim();
};

interface SessionManagerLike {
  getSessionId(): string;
  getSessionName?(): string | undefined;
  getCwd?(): string | undefined;
  getSessionFile?(): string | undefined;
  getHeader?(): { readonly spawnedBy?: { readonly parentSessionId?: string } } | null | undefined;
}

interface ContextLike {
  readonly sessionManager: SessionManagerLike;
  readonly model?: { readonly id?: string; readonly provider?: string } | null;
  readonly mode?: string;
  readonly cwd?: string;
}

interface AgentEndEventLike {
  readonly messages?: ReadonlyArray<MessageLike>;
}

interface AgentSettledEventLike {
  readonly fallbackExhausted?: { readonly resumeAt?: number; readonly error?: unknown };
}

interface ExtensionApiLike {
  on(event: string, handler: (event: never, ctx: never) => unknown): unknown;
}

interface RunState {
  firstStartedAt: string;
  startedAt: string;
  runs: number;
  status: ActivityStatus;
  lastAssistantText: string | null;
  lastStopReason: string | null;
  error: string | null;
}

const describeError = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message);
  return String(error ?? "");
};

export default function omoActivity(pi: ExtensionApiLike): void {
  const home = process.env.HOME || homedir();
  const activityDir = defaultActivityDir(process.env, home);
  const sessionsDir = join(activityDir, "sessions");
  const outboxDir = defaultOutboxDir(process.env, home);
  const host = hostname();
  const states = new Map<string, RunState>();

  const identity = (ctx: ContextLike) => {
    const manager = ctx.sessionManager;
    const sessionId = manager.getSessionId();
    if (!sessionId) return undefined;
    const rawName = manager.getSessionName?.();
    return {
      sessionId,
      name: rawName ? cap(rawName, NAME_MAX_CHARS) : null,
      parentSessionId: manager.getHeader?.()?.spawnedBy?.parentSessionId ?? null,
      cwd: cap(manager.getCwd?.() || ctx.cwd || process.cwd(), PATH_MAX_CHARS),
      sessionFile: manager.getSessionFile?.() ?? null,
      model: ctx.model?.id ? `${ctx.model.provider ?? "unknown"}/${ctx.model.id}` : null,
      mode: ctx.mode ?? "unknown",
    };
  };

  const writeRecord = (
    ctx: ContextLike,
    state: RunState,
    settledAt: string | null,
    fallbackExhausted: ActivityFallback | null,
  ): ActivityRecord | undefined => {
    const id = identity(ctx);
    if (!id) return undefined;
    const record: ActivityRecord = {
      version: ACTIVITY_RECORD_VERSION,
      sessionId: id.sessionId,
      name: id.name,
      parentSessionId: id.parentSessionId,
      cwd: id.cwd,
      pid: process.pid,
      host,
      mode: id.mode,
      model: id.model,
      status: state.status,
      firstStartedAt: state.firstStartedAt,
      startedAt: state.startedAt,
      settledAt,
      updatedAt: new Date().toISOString(),
      runs: state.runs,
      lastAssistantText: state.lastAssistantText,
      lastStopReason: state.lastStopReason,
      error: state.error,
      fallbackExhausted,
      sessionFile: id.sessionFile,
    };
    writeJsonAtomicSync(sessionsDir, `${safeFileName(id.sessionId)}.json`, record);
    return record;
  };

  const guarded = <E>(handler: (event: E, ctx: ContextLike) => void) =>
    (event: E, ctx: ContextLike): void => {
      try {
        handler(event, ctx);
      } catch (error) {
        // Reporting must never disturb the session; a failed write is the only consequence.
        if (process.env.OMO_ACTIVITY_DEBUG) console.error("omo-activity:", describeError(error));
      }
    };

  pi.on(
    "agent_start",
    guarded<unknown>((_event, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId();
      if (!sessionId) return;
      const now = new Date().toISOString();
      const previous = states.get(sessionId);
      const state: RunState = {
        firstStartedAt: previous?.firstStartedAt ?? now,
        startedAt: now,
        runs: (previous?.runs ?? 0) + 1,
        status: "running",
        lastAssistantText: previous?.lastAssistantText ?? null,
        lastStopReason: null,
        error: null,
      };
      states.set(sessionId, state);
      writeRecord(ctx, state, null, null);
    }) as never,
  );

  pi.on(
    "agent_end",
    guarded<AgentEndEventLike>((event, ctx) => {
      const state = states.get(ctx.sessionManager.getSessionId());
      if (!state || !Array.isArray(event.messages)) return;
      for (let index = event.messages.length - 1; index >= 0; index -= 1) {
        const message = event.messages[index];
        if (message.role !== "assistant") continue;
        const text = assistantText(message);
        if (text) state.lastAssistantText = cap(text, EXCERPT_MAX_CHARS);
        state.lastStopReason = message.stopReason ?? null;
        state.error =
          message.stopReason === "error" ? cap(message.errorMessage || "provider error", ERROR_MAX_CHARS) : null;
        break;
      }
    }) as never,
  );

  pi.on(
    "agent_settled",
    guarded<AgentSettledEventLike>((event, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId();
      if (!sessionId) return;
      const now = new Date().toISOString();
      const state = states.get(sessionId) ?? {
        firstStartedAt: now,
        startedAt: now,
        runs: 1,
        status: "running",
        lastAssistantText: null,
        lastStopReason: null,
        error: null,
      };
      state.status = "settled";
      states.set(sessionId, state);
      const exhausted = event.fallbackExhausted;
      const fallback: ActivityFallback | null = exhausted
        ? {
            resumeAt: typeof exhausted.resumeAt === "number" ? exhausted.resumeAt : null,
            resumeAtIso:
              typeof exhausted.resumeAt === "number" ? new Date(exhausted.resumeAt).toISOString() : null,
            error: exhausted.error === undefined ? null : cap(describeError(exhausted.error), ERROR_MAX_CHARS),
          }
        : null;
      const record = writeRecord(ctx, state, now, fallback);
      if (record && wantsNotice(record, process.env)) {
        writeNoticeSync(outboxDir, formatSettledNotice(record, activityDir));
      }
    }) as never,
  );

  pi.on(
    "session_shutdown",
    guarded<unknown>((_event, ctx) => {
      const state = states.get(ctx.sessionManager.getSessionId());
      if (!state || state.status !== "running") return;
      state.status = "stopped";
      writeRecord(ctx, state, null, null);
    }) as never,
  );
}
