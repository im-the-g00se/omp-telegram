import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { statePath } from "./access";
import { readLockOwner } from "./api";
import { withStateLock } from "./state-lock";
import { isAlive, type ThreadEntry } from "./topics";

export const REATTACH_MS = 30_000;

interface Reservation {
  pid: number;
  nonce: string;
  launchingAt?: number;
  route?: { chatId: string; threadId: number };
  pollBound?: boolean;
  interrupted?: boolean;
  // A single publication id survives handoff to a new lease nonce. The
  // message itself lives only in the routed envelope, never in this file.
  intent?: { id: string; createdAt: number };
  deferUntil?: number;
}

export function resumeKey(entry: ThreadEntry): string {
  const identity = entry.sessionFile ? `file:${resolve(entry.sessionFile)}` : `id:${entry.sessionId}`;
  return statePath("resume", createHash("sha256").update(identity).digest("hex") + ".json");
}

function read(file: string): Reservation | undefined {
  try {
    const record = JSON.parse(readFileSync(file, "utf8")) as Reservation;
    if (!Number.isInteger(record.pid) || typeof record.nonce !== "string") throw new Error("invalid resume reservation");
    return record;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function save(file: string, record: Reservation): void {
  const tmp = `${file}.${record.nonce}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

// A session process can outlive its polling epoch. Only a new poll-lock
// holder may fence its reservation, never an arbitrary competing writer.
const localEpochs = new Map<string, () => boolean>();

function interrupted(record: Reservation): boolean {
  if (record.pid === 0) return record.interrupted === true;
  if (!isAlive(record.pid)) return true;
  if (!record.pollBound) return false;
  if (record.pid === process.pid) return localEpochs.get(record.nonce)?.() === false;
  return readLockOwner(statePath("bot.lock"))?.pid === process.pid;
}

export function orphanedResume(file: string, chatId: string, threadId: number): Reservation | undefined {
  if (!existsSync(file)) return undefined;
  // A writer holds this lock from intent creation through queue publication.
  return withStateLock(`${file}.lock`, () => {
    const prior = read(file);
    if (!prior?.intent?.id || !interrupted(prior)) return undefined;
    if (prior.route?.chatId !== chatId || prior.route.threadId !== threadId) return undefined;
    return prior;
  });
}

export type ResumeReservation =
  | { kind: "busy" }
  | { kind: "recover"; delay: number }
  | {
    kind: "reserved";
    intentId?: string;
    deferUntil?: number;
    launching(guard?: () => void): void;
    release(outcome?: "finished" | "pending" | "interrupted"): void;
  };

// The synchronous state lock protects only changes to the reservation, never
// Telegram I/O, the Herdr invocation, or the wait for the new topic owner.
export function reserveResume(
  file: string,
  route?: Reservation["route"],
  options: {
    recoverNonce?: string;
    isPolling?: () => boolean;
    publish?: (intent?: Reservation["intent"]) => boolean;
  } = {},
): ResumeReservation {
  const { recoverNonce, isPolling, publish } = options;
  const lock = `${file}.lock`;
  return withStateLock<ResumeReservation>(lock, () => {
    if (isPolling && !isPolling()) return { kind: "busy" };
    const existing = read(file);
    if (recoverNonce !== undefined && (!existing || existing.nonce !== recoverNonce || !interrupted(existing))) {
      return { kind: "busy" };
    }
    const now = Date.now();
    const until = existing?.launchingAt != null ? existing.launchingAt + REATTACH_MS : existing?.deferUntil;
    const deferUntil = until != null && until > now ? until : undefined;
    const active = existing && existing.pid > 0 && (isPolling ? !interrupted(existing) : isAlive(existing.pid));
    const registering = deferUntil && existing?.pid === 0 && !existing.interrupted;
    if (recoverNonce === undefined && (active || registering)) {
      // Join the current launch. This publication and the owner's release are
      // serialized, so a failed preflight cannot leave a local-only exclusion.
      publish?.();
      return { kind: "busy" };
    }
    if (deferUntil && !publish) return { kind: "recover", delay: deferUntil - now };

    const nonce = randomBytes(12).toString("hex");
    const owner: Reservation = {
      pid: process.pid, nonce, route, pollBound: !!isPolling, deferUntil,
      intent: publish ? { id: nonce, createdAt: now } : existing?.intent,
    };
    save(file, owner);
    if (publish) {
      // The marker alone grants no launch authority. A crash before publication
      // leaves no matching envelope; after it, recovery can find that exact turn.
      let inserted = false;
      try {
        if (!isPolling || isPolling()) inserted = publish(owner.intent);
      } finally {
        if (!inserted) {
          if (existing) save(file, existing);
          else rmSync(file, { force: true });
        }
      }
      if (!inserted) return { kind: "busy" };
    }
    if (isPolling) localEpochs.set(owner.nonce, isPolling);
    return {
      kind: "reserved",
      intentId: owner.intent?.id,
      deferUntil,
      launching(guard) {
        withStateLock(lock, () => {
          const current = read(file);
          if (current?.nonce !== owner.nonce) throw new Error("lost resume reservation");
          guard?.();
          if (current.launchingAt == null) save(file, { ...current, launchingAt: Date.now() });
        });
      },
      release(outcome = "finished") {
        try {
          withStateLock(lock, () => {
            const current = read(file);
            if (current?.nonce !== owner.nonce) return;
            if (outcome === "finished") rmSync(file, { force: true });
            else save(file, { ...current, pid: 0, interrupted: outcome === "interrupted" });
          });
        } finally {
          localEpochs.delete(owner.nonce);
        }
      },
    };
  });
}
