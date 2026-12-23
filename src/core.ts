import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";

export const parseIdSet = (value: string): ReadonlySet<string> =>
  new Set(
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );

export const chunks = (text: string, max = 1900): string[] => {
  const clean = text.trim() || "(no output)";
  const result: string[] = [];
  for (let index = 0; index < clean.length; index += max) {
    result.push(clean.slice(index, index + max));
  }
  return result;
};

const ansiPattern =
  // CSI, OSC, and two-character escape sequences.
  /[\u001b\u009b](?:(?:\][^\u0007]*(?:\u0007|\u001b\\))|(?:\[[0-?]*[ -/]*[@-~])|(?:[@-_]))/g;

export const sanitizeOutput = (text: string): string =>
  text
    .replace(ansiPattern, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replaceAll("@everyone", "@\u200beveryone")
    .replaceAll("@here", "@\u200bhere")
    .replaceAll("<@", "<\u200b@");

export const sessionId = (namespace: string, channelId: string): string => {
  const hex = createHash("sha256")
    .update(`${namespace}:${channelId}`)
    .digest("hex")
    .slice(0, 32);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
};

export interface AccessInput {
  readonly authorId: string;
  readonly guildId?: string;
  readonly channelId: string;
  readonly mentionsBot: boolean;
}

export interface AccessPolicy {
  readonly ownerIds: ReadonlySet<string>;
  readonly guildId: string;
  readonly channelIds: ReadonlySet<string>;
  readonly allChannels: boolean;
  readonly requireBotMention: boolean;
}

export const isAllowed = (input: AccessInput, policy: AccessPolicy): boolean => {
  if (!policy.ownerIds.has(input.authorId)) return false;
  if (input.guildId !== policy.guildId) return false;
  if (!policy.allChannels && !policy.channelIds.has(input.channelId)) return false;
  if (policy.requireBotMention && !input.mentionsBot) return false;
  return true;
};

export const stripBotMention = (text: string, botId: string): string =>
  text.replaceAll(`<@${botId}>`, "").replaceAll(`<@!${botId}>`, "").trim();

export const buildPrompt = (
  request: string,
  hostLabel: string,
  requireExternalWriteApproval: boolean,
  hostActivity?: string,
): string => {
  const lines = [
    `You are running on ${hostLabel} and replying through a private Discord channel.`,
    "Complete the requested task using the tools available on this host.",
  ];
  if (hostActivity) {
    lines.push(
      "",
      hostActivity,
      "Use this block to answer questions about OMO sessions and jobs on this host; read the record files for more detail.",
      "",
    );
  }
  if (requireExternalWriteApproval) {
    lines.push(
      "Do not git push, merge, publish, send messages, deploy, purchase, or perform other external writes without explicit confirmation in the current Discord conversation.",
    );
  }
  lines.push(
    "Return a concise plain-text result suitable for Discord (under 1800 characters when possible).",
    "",
    `Request: ${request}`,
  );
  return lines.join("\n");
};

export const normalizeOmoEnvAllowlist = (names: readonly string[]): readonly string[] => {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`invalid environment variable name: ${name}`);
    }
    const canonical = name.toUpperCase();
    if (canonical.includes("DISCORD")) {
      throw new Error(`${name} cannot be forwarded to the OMO child`);
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      result.push(name);
    }
  }
  return result;
};

export const normalizeOmoPermissionRules = (rules: readonly string[]): readonly string[] => {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    const match = rule.match(/^(.+?)=(allow|ask|deny)$/i);
    if (!match) throw new Error(`invalid OMO permission rule: ${rule}`);
    const selector = match[1].trim();
    if (!selector || /[\s,]/.test(selector)) {
      throw new Error(`invalid OMO permission selector: ${selector}`);
    }
    const normalized = `${selector}=${match[2].toLowerCase()}`;
    const canonical = normalized.toLowerCase();
    if (!seen.has(canonical)) {
      seen.add(canonical);
      result.push(normalized);
    }
  }
  return result;
};

export const omoPermissionArgs = (rules: readonly string[]): string[] =>
  rules.length === 0 ? [] : ["--permission", rules.join(",")];

export const defaultInstanceLockFile = (
  guildId: string,
  platform: string,
  env: Readonly<Record<string, string | undefined>>,
): string => {
  const path = platform === "win32" ? win32 : posix;
  const base =
    platform === "win32"
      ? env.LOCALAPPDATA ?? env.APPDATA ?? env.USERPROFILE
      : env.HOME
        ? path.join(env.HOME, ".local", "state")
        : undefined;
  if (!base) throw new Error("cannot determine a per-user state directory for INSTANCE_LOCK_FILE");
  return path.join(base, "omo-discord-bridge", `${guildId}.lock`);
};

export class RecentMessageIds {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = 10 * 60 * 1000,
    private readonly maxEntries = 2048,
  ) {}

  remember(messageId: string, now = Date.now()): boolean {
    for (const [id, seenAt] of this.seen) {
      if (now - seenAt > this.ttlMs) this.seen.delete(id);
    }
    if (this.seen.has(messageId)) return false;
    this.seen.set(messageId, now);
    if (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value as string | undefined;
      if (oldest) this.seen.delete(oldest);
    }
    return true;
  }
}

export class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new Error("semaphore capacity must be a positive integer");
    }
    this.available = capacity;
  }

  async use<T>(task: () => Promise<T>): Promise<T> {
    if (this.available === 0) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    } else {
      this.available -= 1;
    }
    try {
      return await task();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.available += 1;
    }
  }
}
