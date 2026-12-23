import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { defaultActivityDir, defaultOutboxDir } from "../extensions/omo-activity";
import {
  defaultInstanceLockFile,
  normalizeOmoEnvAllowlist,
  normalizeOmoPermissionRules,
  parseIdSet,
} from "./core";

const required = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const booleanValue = (name: string, fallback: boolean): boolean => {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(`${name} must be true or false`);
};

const positiveInteger = (name: string, fallback: number): number => {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
};

const optionalNames = (name: string): readonly string[] =>
  (process.env[name] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

const readToken = async (): Promise<string> => {
  const inline = process.env.DISCORD_BOT_TOKEN?.trim();
  if (inline) return inline;

  const path = required("DISCORD_BOT_TOKEN_FILE");
  if (process.platform !== "win32") {
    const info = await stat(path);
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw new Error(`${path} must be owned by the bridge user`);
    }
    if ((info.mode & 0o077) !== 0) {
      throw new Error(`${path} must not be readable or writable by group/others`);
    }
  }
  const token = (await Bun.file(path).text()).trim();
  if (!token) throw new Error(`${path} is empty`);
  return token;
};

const channelValue = required("DISCORD_CHANNEL_IDS");
const allChannels = channelValue === "*";
const requireBotMention = booleanValue("REQUIRE_BOT_MENTION", allChannels);
if (allChannels && !requireBotMention) {
  throw new Error("DISCORD_CHANNEL_IDS=* requires REQUIRE_BOT_MENTION=true");
}

const permissionPreset = process.env.OMO_PERMISSION_PRESET?.trim() || "workspace";
if (!["full-access", "workspace", "read-only", "ask"].includes(permissionPreset)) {
  throw new Error(
    "OMO_PERMISSION_PRESET must be full-access, workspace, read-only, or ask",
  );
}

const omoEnvAllowlist = normalizeOmoEnvAllowlist(optionalNames("OMO_ENV_ALLOWLIST"));
const omoPermissionRules = normalizeOmoPermissionRules(
  optionalNames("OMO_PERMISSION_RULES"),
);
const guildId = required("DISCORD_GUILD_ID");
const channelIds = allChannels ? new Set<string>() : parseIdSet(channelValue);
const notifyChannelId = process.env.NOTIFY_CHANNEL_ID?.trim() || [...channelIds][0];

export const config = {
  token: await readToken(),
  ownerIds: parseIdSet(required("DISCORD_OWNER_IDS")),
  guildId,
  channelIds,
  allChannels,
  notifyChannelId,
  outboxDir: defaultOutboxDir(process.env, homedir(), process.platform),
  outboxPollMs: positiveInteger("OUTBOX_POLL_MS", 5_000),
  activityDir: defaultActivityDir(process.env, homedir(), process.platform),
  requireBotMention,
  workspace: process.env.WORKSPACE?.trim() || process.cwd(),
  hostLabel: process.env.HOST_LABEL?.trim() || "the OMO host",
  omoCommand: process.env.OMO_COMMAND?.trim() || "omo",
  omoModel: process.env.OMO_MODEL?.trim(),
  omoThinking: process.env.OMO_THINKING?.trim() || "low",
  omoPermissionPreset: permissionPreset,
  omoPermissionRules,
  omoTimeoutMs: positiveInteger("OMO_TIMEOUT_MS", 30 * 60 * 1000),
  omoMaxInputChars: positiveInteger("OMO_MAX_INPUT_CHARS", 12_000),
  omoMaxOutputBytes: positiveInteger("OMO_MAX_OUTPUT_BYTES", 256 * 1024),
  omoSessionDir: process.env.OMO_SESSION_DIR?.trim(),
  omoEnvAllowlist,
  maxQueuePerChannel: positiveInteger("MAX_QUEUE_PER_CHANNEL", 8),
  maxTotalQueue: positiveInteger("MAX_TOTAL_QUEUE", 32),
  maxConcurrentTasks: positiveInteger("MAX_CONCURRENT_TASKS", 1),
  maxResponseMessages: positiveInteger("MAX_RESPONSE_MESSAGES", 8),
  instanceLockFile:
    process.env.INSTANCE_LOCK_FILE?.trim() ||
    defaultInstanceLockFile(guildId, process.platform, process.env),
  requireExternalWriteApproval: booleanValue("REQUIRE_EXTERNAL_WRITE_APPROVAL", true),
};

if (config.ownerIds.size === 0) throw new Error("DISCORD_OWNER_IDS is empty");
const workspaceInfo = await stat(config.workspace);
if (!workspaceInfo.isDirectory()) throw new Error(`${config.workspace} is not a directory`);
