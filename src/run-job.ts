import { appendFileSync } from "node:fs";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { defaultActivityDir, defaultOutboxDir } from "../extensions/omo-activity";
import { normalizeOmoPermissionRules } from "./core";
import { DEFAULT_CONTINUE_PROMPT, defaultJobRunDeps, jobEnvironment, logStamp, runJob, type JobSpec } from "./jobs";

const usage = `usage: bun src/run-job.ts --session-id ID --name NAME --cwd DIR --prompt-file FILE --log-file FILE
         [--continue-file FILE] [--model MODEL] [--thinking LEVEL] [--permission-preset PRESET]
         [--permission RULE]... [--session-dir DIR] [--max-attempts N] [--job-id ID]
         [--activity-dir DIR] [--outbox-dir DIR] [--omo PATH] [--notify on|off]
   or:  bun src/run-job.ts SESSION_ID NAME CWD PROMPT_FILE LOG_FILE   (positional form)

Runs one headless OMO session and resumes it after a usage limit resets, using the
reset time the omo-activity extension recorded (fallback: ~/.omo/agent/subscription-usage.json).
Log markers are plain "=== <local time> ..." lines, so simple log watchers can follow a job.
--notify off keeps the registry and the log but posts no Discord notices (for jobs another
watcher already reports).
Environment overrides: OMO_LOOP_MODEL, OMO_LOOP_THINKING, OMO_LOOP_MAX_ATTEMPTS, OMO_COMMAND.`;

const { values, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    "session-id": { type: "string" },
    name: { type: "string" },
    cwd: { type: "string" },
    "prompt-file": { type: "string" },
    "log-file": { type: "string" },
    "continue-file": { type: "string" },
    model: { type: "string" },
    thinking: { type: "string" },
    "permission-preset": { type: "string" },
    permission: { type: "string", multiple: true },
    "session-dir": { type: "string" },
    "max-attempts": { type: "string" },
    "job-id": { type: "string" },
    "activity-dir": { type: "string" },
    "outbox-dir": { type: "string" },
    omo: { type: "string" },
    notify: { type: "string" },
    help: { type: "boolean" },
  },
});

if (values.help) {
  console.log(usage);
  process.exit(0);
}

const positional = positionals.length === 5 ? positionals : [];
const sessionId = values["session-id"] ?? positional[0];
const name = values.name ?? positional[1];
const cwd = values.cwd ?? positional[2];
const promptFile = values["prompt-file"] ?? positional[3];
const logFile = values["log-file"] ?? positional[4];
if (!sessionId || !name || !cwd || !promptFile || !logFile) {
  console.error(usage);
  process.exit(64);
}

const home = process.env.HOME || homedir();
const activityDir = values["activity-dir"] ?? defaultActivityDir(process.env, home);
const outboxDir = values["outbox-dir"] ?? defaultOutboxDir(process.env, home);
const omoCommand = values.omo ?? process.env.OMO_COMMAND ?? join(home, ".local", "bin", "omo");
const omoExecutable = Bun.which(omoCommand) ?? omoCommand;
if (!(await stat(omoExecutable).catch(() => undefined))?.isFile()) {
  console.error(`OMO executable not found: ${omoCommand}`);
  process.exit(66);
}
if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) {
  console.error(`working directory not found: ${cwd}`);
  process.exit(66);
}
if (!(await stat(promptFile).catch(() => undefined))?.isFile()) {
  console.error(`prompt file not found: ${promptFile}`);
  process.exit(66);
}
const notify = values.notify ?? "on";
if (notify !== "on" && notify !== "off") {
  console.error("--notify must be on or off");
  process.exit(64);
}
const maxAttempts = Number(values["max-attempts"] || process.env.OMO_LOOP_MAX_ATTEMPTS || "12");
if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0) {
  console.error("--max-attempts must be a positive integer");
  process.exit(64);
}

let continueFile = values["continue-file"];
if (!continueFile) {
  continueFile = join(activityDir, "continue.md");
  await mkdir(activityDir, { recursive: true });
  if (!(await stat(continueFile).catch(() => undefined))) await writeFile(continueFile, DEFAULT_CONTINUE_PROMPT);
}

const spec: JobSpec = {
  jobId: values["job-id"] ?? `${name}-${Date.now().toString(36)}`,
  sessionId,
  name,
  cwd,
  promptFile,
  continueFile,
  logFile,
  command: [omoExecutable],
  model: values.model || process.env.OMO_LOOP_MODEL || "anthropic-subscription/claude-opus-5-5",
  thinking: values.thinking || process.env.OMO_LOOP_THINKING || "max",
  permissionPreset: values["permission-preset"] ?? "full-access",
  permissionRules: normalizeOmoPermissionRules(values.permission ?? []),
  sessionDir: values["session-dir"],
  maxAttempts,
  activityDir,
  outboxDir,
  notify: notify === "on",
  usageFile: join(home, ".omo", "agent", "subscription-usage.json"),
  env: jobEnvironment(process.platform, process.env, home, process.getuid?.()),
};

const record = await runJob(spec, {
  ...defaultJobRunDeps(),
  log: (line) => {
    console.log(line);
    appendFileSync(spec.logFile, `=== ${logStamp()} ${line}\n`);
  },
});
if (record.status === "finished") process.exit(0);
if (record.status === "gave_up") process.exit(75);
process.exit(record.exitCode ?? 1);
