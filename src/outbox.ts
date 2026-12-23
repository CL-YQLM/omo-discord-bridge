import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { OutboxNotice } from "../extensions/omo-activity";
import { noticeFileName } from "../extensions/omo-activity";
import { chunks, sanitizeOutput } from "./core";

export type { OutboxNotice };

export const MAX_NOTICE_BYTES = 64 * 1024;
export const MAX_NOTICE_MESSAGES = 4;

export const isOutboxNotice = (value: unknown): value is OutboxNotice => {
  if (!value || typeof value !== "object") return false;
  const notice = value as Partial<OutboxNotice>;
  return (
    notice.version === 1 &&
    typeof notice.kind === "string" &&
    typeof notice.source === "string" &&
    typeof notice.createdAt === "string" &&
    typeof notice.title === "string" &&
    typeof notice.text === "string" &&
    notice.text.trim().length > 0
  );
};

export const writeNotice = async (dir: string, notice: OutboxNotice): Promise<string> => {
  await mkdir(dir, { recursive: true });
  const target = join(dir, noticeFileName(Date.now(), process.pid));
  const tmp = `${target}.tmp`;
  await writeFile(tmp, JSON.stringify(notice, null, 1), { mode: 0o600 });
  await rename(tmp, target);
  return target;
};

export const noticeMessages = (notice: OutboxNotice): string[] => {
  const body = sanitizeOutput(`${notice.title.trim()}\n${notice.text}`);
  const parts = chunks(body);
  if (parts.length <= MAX_NOTICE_MESSAGES) return parts;
  const kept = parts.slice(0, MAX_NOTICE_MESSAGES);
  const last = MAX_NOTICE_MESSAGES - 1;
  kept[last] = `${kept[last].slice(0, 1800)}\n\n[notice truncated]`;
  return kept;
};

export interface DeliveryResult {
  readonly delivered: number;
  readonly failed: number;
  readonly retained: number;
}

export interface DeliveryOptions {
  readonly dir: string;
  readonly send: (messages: readonly string[]) => Promise<void>;
  readonly log?: (line: string) => void;
}

const moveToFailed = async (dir: string, name: string, log: (line: string) => void, reason: string): Promise<void> => {
  const failedDir = join(dir, "failed");
  await mkdir(failedDir, { recursive: true });
  await rename(join(dir, name), join(failedDir, name)).catch(() => undefined);
  log(`OUTBOX_FAILED file=${name} reason=${JSON.stringify(reason)}`);
};

export const deliverOutbox = async (options: DeliveryOptions): Promise<DeliveryResult> => {
  const log = options.log ?? (() => undefined);
  let names: string[];
  try {
    names = (await readdir(options.dir)).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { delivered: 0, failed: 0, retained: 0 };
    throw error;
  }
  let delivered = 0;
  let failed = 0;
  let retained = 0;
  for (const name of names) {
    const path = join(options.dir, name);
    let notice: OutboxNotice;
    try {
      const raw = await readFile(path, "utf8");
      if (Buffer.byteLength(raw) > MAX_NOTICE_BYTES) throw new Error(`larger than ${MAX_NOTICE_BYTES} bytes`);
      const parsed: unknown = JSON.parse(raw);
      if (!isOutboxNotice(parsed)) throw new Error("not a version 1 notice");
      notice = parsed;
    } catch (error) {
      failed += 1;
      await moveToFailed(options.dir, name, log, (error as Error).message);
      continue;
    }
    try {
      await options.send(noticeMessages(notice));
    } catch (error) {
      retained += 1;
      log(`OUTBOX_SEND_ERROR file=${name} error=${JSON.stringify((error as Error).message)}`);
      break;
    }
    delivered += 1;
    await unlink(path).catch(() => undefined);
    log(`OUTBOX_DELIVERED file=${name} kind=${notice.kind} source=${notice.source}`);
  }
  return { delivered, failed, retained };
};

export const startOutboxWorker = (options: DeliveryOptions & { readonly intervalMs: number }): (() => void) => {
  let busy = false;
  const tick = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      await deliverOutbox(options);
    } catch (error) {
      (options.log ?? console.error)(`OUTBOX_ERROR ${(error as Error).message}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), options.intervalMs);
  void tick();
  return () => clearInterval(timer);
};
