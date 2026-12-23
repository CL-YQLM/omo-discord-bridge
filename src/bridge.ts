import os from "node:os";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DiscordBotClient,
  DiscordBotListener,
  DiscordIntent,
} from "agent-messenger/discordbot";
import {
  formatJobs,
  hostActivityBlock,
  readActivityRecords,
  readJobRecords,
  summarizeActivity,
} from "./activity";
import { config } from "./config";
import {
  buildPrompt,
  chunks,
  isAllowed,
  omoPermissionArgs,
  RecentMessageIds,
  sanitizeOutput,
  Semaphore,
  sessionId,
  stripBotMention,
} from "./core";
import { startOutboxWorker } from "./outbox";

const client = await new DiscordBotClient().login({ token: config.token });
const listener = new DiscordBotListener(client, {
  intents:
    DiscordIntent.Guilds |
    DiscordIntent.GuildMessages |
    DiscordIntent.MessageContent,
});

const omoExecutable = Bun.which(config.omoCommand);
if (!omoExecutable) throw new Error(`OMO executable not found: ${config.omoCommand}`);

const acquireInstanceLock = async (): Promise<() => Promise<void>> => {
  await mkdir(dirname(config.instanceLockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(config.instanceLockFile, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return async () => {
        await unlink(config.instanceLockFile).catch(() => undefined);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = Number((await readFile(config.instanceLockFile, "utf8")).trim());
      try {
        process.kill(existing, 0);
        throw new Error(`another bridge instance is running with PID ${existing}`);
      } catch (probeError) {
        if ((probeError as NodeJS.ErrnoException).code === "EPERM") {
          throw new Error(`another bridge instance may be running with PID ${existing}`);
        }
        if ((probeError as NodeJS.ErrnoException).code !== "ESRCH") throw probeError;
        await unlink(config.instanceLockFile).catch(() => undefined);
      }
    }
  }
  throw new Error(`could not acquire instance lock: ${config.instanceLockFile}`);
};

const releaseInstanceLock = await acquireInstanceLock();

const childEnvironment = (): Record<string, string> => {
  const names = [
    "HOME",
    "PATH",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TERM",
    "TMPDIR",
    "TEMP",
    "TMP",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    ...config.omoEnvAllowlist,
  ];
  const env: Record<string, string> = { DO_NOT_TRACK: "1" };
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
};

const killProcessTree = async (pid: number): Promise<void> => {
  if (process.platform === "win32") {
    const killer = Bun.spawn(["taskkill.exe", "/PID", String(pid), "/T", "/F"], {
      stdin: null,
      stdout: "ignore",
      stderr: "ignore",
    });
    const code = await killer.exited;
    if (code !== 0) console.error(`TASKKILL_ERROR pid=${pid} exit=${code}`);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The process may already have exited.
  }
};

const readLimited = async (
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onLimit: () => void,
): Promise<{ text: string; exceeded: boolean }> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) return { text: text + decoder.decode(), exceeded: false };
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      onLimit();
      return { text, exceeded: true };
    }
    text += decoder.decode(value, { stream: true });
  }
};

type ChildProcess = ReturnType<typeof Bun.spawn>;
const activeProcesses = new Map<number, ChildProcess>();
const activeByChannel = new Map<string, ChildProcess>();
let shuttingDown = false;

const run = async (
  argv: string[],
  timeoutMs: number,
  stdinText?: string,
  channelId?: string,
): Promise<{ code: number; stdout: string; failed: boolean; reason?: string }> => {
  let proc: ChildProcess;
  try {
    proc = Bun.spawn(argv, {
      cwd: config.workspace,
      env: childEnvironment(),
      detached: true,
      stdin: stdinText === undefined ? null : new TextEncoder().encode(stdinText),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    console.error("SPAWN_ERROR", error);
    return { code: -1, stdout: "", failed: true, reason: "spawn failure" };
  }
  activeProcesses.set(proc.pid, proc);
  if (channelId) activeByChannel.set(channelId, proc);
  let timedOut = false;
  let outputExceeded = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void killProcessTree(proc.pid);
  }, timeoutMs);
  let code: number;
  let stdoutResult: { text: string; exceeded: boolean };
  let stderrResult: { text: string; exceeded: boolean };
  try {
    [code, stdoutResult, stderrResult] = await Promise.all([
      proc.exited,
      readLimited(proc.stdout as ReadableStream<Uint8Array>, config.omoMaxOutputBytes, () => {
        outputExceeded = true;
        void killProcessTree(proc.pid);
      }),
      readLimited(proc.stderr as ReadableStream<Uint8Array>, config.omoMaxOutputBytes, () => {
        outputExceeded = true;
        void killProcessTree(proc.pid);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    activeProcesses.delete(proc.pid);
    if (channelId && activeByChannel.get(channelId)?.pid === proc.pid) {
      activeByChannel.delete(channelId);
    }
  }
  if (timedOut) return { code, stdout: "", failed: true, reason: "timeout" };
  if (outputExceeded || stdoutResult.exceeded || stderrResult.exceeded) {
    return { code, stdout: "", failed: true, reason: "output limit" };
  }
  if (code !== 0) {
    const diagnostic = sanitizeOutput(stderrResult.text).trim().slice(0, 4000);
    if (diagnostic) console.error(`OMO_EXIT code=${code} stderr=${JSON.stringify(diagnostic)}`);
    return { code, stdout: "", failed: true, reason: "OMO error" };
  }
  return { code, stdout: sanitizeOutput(stdoutResult.text), failed: false };
};

const responseChunks = (text: string): string[] => {
  const allParts = chunks(text);
  const truncated = allParts.length > config.maxResponseMessages;
  const parts = allParts.slice(0, config.maxResponseMessages);
  if (truncated) {
    const index = parts.length - 1;
    parts[index] = `${parts[index].slice(0, 1750)}\n\n[output truncated by MAX_RESPONSE_MESSAGES]`;
  }
  return parts;
};

const sendResult = async (channelId: string, text: string, replyTo?: string): Promise<void> => {
  const parts = responseChunks(text);
  for (let index = 0; index < parts.length; index++) {
    await client.sendMessage(
      channelId,
      parts[index],
      index === 0 && replyTo ? { reply_to: replyTo } : undefined,
    );
  }
};

const activitySummary = async () => {
  const [records, jobs] = await Promise.all([
    readActivityRecords(config.activityDir),
    readJobRecords(config.activityDir),
  ]);
  return summarizeActivity(records, jobs, { localHost: os.hostname() });
};

const hostActivity = async (): Promise<string | undefined> => {
  try {
    return hostActivityBlock(await activitySummary(), config.activityDir);
  } catch (error) {
    console.error("ACTIVITY_ERROR", error);
    return undefined;
  }
};

const queues = new Map<string, Promise<void>>();
const queueDepths = new Map<string, number>();
const taskSlots = new Semaphore(config.maxConcurrentTasks);
const recentMessageIds = new RecentMessageIds();
let totalQueueDepth = 0;
let botId = "";

const enqueue = (channelId: string, task: () => Promise<void>): boolean => {
  const depth = queueDepths.get(channelId) ?? 0;
  if (depth >= config.maxQueuePerChannel || totalQueueDepth >= config.maxTotalQueue) return false;
  queueDepths.set(channelId, depth + 1);
  totalQueueDepth += 1;
  const previous = queues.get(channelId) ?? Promise.resolve();
  const next = previous
    .then(() => taskSlots.use(task))
    .catch((error) => console.error("MESSAGE_ERROR", error));
  const settled = next.finally(() => {
    if (queues.get(channelId) === settled) queues.delete(channelId);
    const remaining = (queueDepths.get(channelId) ?? 1) - 1;
    totalQueueDepth -= 1;
    if (remaining <= 0) queueDepths.delete(channelId);
    else queueDepths.set(channelId, remaining);
  });
  queues.set(channelId, settled);
  return true;
};

listener.on("connected", ({ user }) => {
  botId = user.id;
  console.log(
    `READY bot=${user.username} guild=${config.guildId} channels=${
      config.allChannels ? "*" : [...config.channelIds].join(",")
    } owners=${[...config.ownerIds].join(",")}`,
  );
});
listener.on("disconnected", () => console.log("DISCONNECTED"));
listener.on("error", (error) => console.error("GATEWAY_ERROR", error));

listener.on("message_create", (message) => {
  if (message.author.bot || !botId || shuttingDown) return;
  const mentionsBot = (message.mentions ?? []).some((user) => user.id === botId);
  if (
    !isAllowed(
      {
        authorId: message.author.id,
        guildId: message.guild_id,
        channelId: message.channel_id,
        mentionsBot,
      },
      config,
    )
  ) {
    return;
  }
  if (!recentMessageIds.remember(message.id)) return;

  const text = stripBotMention(message.content, botId);
  if (!text) return;

  if (text === "!cancel") {
    const active = activeByChannel.get(message.channel_id);
    if (active) {
      void killProcessTree(active.pid)
        .then(() =>
          client.sendMessage(message.channel_id, "Cancellation requested.", {
            reply_to: message.id,
          }),
        )
        .catch((error) => console.error("CANCEL_ERROR", error));
    } else {
      void client.sendMessage(message.channel_id, "No task is currently running in this channel.", {
        reply_to: message.id,
      }).catch((error) => console.error("DISCORD_SEND_ERROR", error));
    }
    return;
  }

  if (text === "!jobs") {
    void activitySummary()
      .then((summary) => sendResult(message.channel_id, formatJobs(summary), message.id))
      .catch((error) => console.error("JOBS_ERROR", error));
    return;
  }

  const accepted = enqueue(message.channel_id, async () => {
    if (text.length > config.omoMaxInputChars) {
      await client.sendMessage(
        message.channel_id,
        `Request rejected: maximum length is ${config.omoMaxInputChars} characters.`,
        { reply_to: message.id },
      );
      return;
    }
    await client.addReaction(message.channel_id, message.id, "👀").catch(() => undefined);

    if (text === "!ping") {
      await sendResult(
        message.channel_id,
        [
          "OMO host execution proof:",
          "```",
          `host=${os.hostname()}`,
          `time=${new Date().toISOString()}`,
          "```",
        ].join("\n"),
        message.id,
      );
      return;
    }

    if (text === "!status") {
      const version = await run([omoExecutable, "--version"], 15_000);
      await sendResult(
        message.channel_id,
        [
          "```",
          `host=${os.hostname()}`,
          `uptime_seconds=${Math.floor(os.uptime())}`,
          `memory_free_gib=${(os.freemem() / 1024 ** 3).toFixed(1)}`,
          `memory_total_gib=${(os.totalmem() / 1024 ** 3).toFixed(1)}`,
          version.failed ? "omo=unavailable" : version.stdout,
          "```",
        ].join("\n"),
        message.id,
      );
      return;
    }

    const ack = await client.sendMessage(message.channel_id, "Received. Running on the OMO host…", {
      reply_to: message.id,
    });
    const argv = [
      omoExecutable,
      "--print",
      "--session-id",
      sessionId(`omo-discord-bridge:${config.guildId}`, message.channel_id),
      "--name",
      `discord-${message.channel_id}`,
      "--thinking",
      config.omoThinking,
      "--permission-preset",
      config.omoPermissionPreset,
    ];
    argv.push(...omoPermissionArgs(config.omoPermissionRules));
    if (config.omoModel) argv.push("--model", config.omoModel);
    if (config.omoSessionDir) argv.push("--session-dir", config.omoSessionDir);
    argv.push("-");

    const result = await run(
      argv,
      config.omoTimeoutMs,
      buildPrompt(text, config.hostLabel, config.requireExternalWriteApproval, await hostActivity()),
      message.channel_id,
    );
    const output = result.failed
      ? `OMO execution failed (${result.reason ?? `exit ${result.code}`}). Check the host service log.`
      : result.stdout;
    const parts = responseChunks(output);
    await client.editMessage(message.channel_id, ack.id, parts[0]);
    for (const part of parts.slice(1)) await client.sendMessage(message.channel_id, part);
  });
  if (!accepted) {
    void client.sendMessage(
      message.channel_id,
      "Bridge queue is full. Try again after an active task finishes.",
      { reply_to: message.id },
    ).catch((error) => console.error("DISCORD_SEND_ERROR", error));
  }
});

let stopOutboxWorker = (): void => undefined;

const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  stopOutboxWorker();
  listener.stop();
  await Promise.all([...activeProcesses.values()].map((proc) => killProcessTree(proc.pid)));
  await Promise.allSettled([...activeProcesses.values()].map((proc) => proc.exited));
  await releaseInstanceLock();
};

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void shutdown().finally(() => process.exit(0));
  });
}

await listener.start();
console.log("LISTENER_STARTED");

if (config.notifyChannelId) {
  const channelId = config.notifyChannelId;
  stopOutboxWorker = startOutboxWorker({
    dir: config.outboxDir,
    intervalMs: config.outboxPollMs,
    log: (line) => console.log(line),
    send: async (messages) => {
      for (const part of messages) await client.sendMessage(channelId, part);
    },
  });
  console.log(`OUTBOX_STARTED dir=${config.outboxDir} channel=${channelId} activity=${config.activityDir}`);
} else {
  console.log("OUTBOX_DISABLED set NOTIFY_CHANNEL_ID to deliver notices when DISCORD_CHANNEL_IDS=*");
}
