import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reserveResume, resumeKey } from "./resume-lock";

const previous = process.env.OMP_TELEGRAM_STATE_DIR;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omp-tg-resume-"));
  process.env.OMP_TELEGRAM_STATE_DIR = dir;
});

afterEach(() => {
  if (previous === undefined) delete process.env.OMP_TELEGRAM_STATE_DIR;
  else process.env.OMP_TELEGRAM_STATE_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

const entry = { pid: 0, cwd: "/project", name: "topic", claimedAt: 1, sessionFile: "/project/a.jsonl" };

test("a second poller cannot reserve the same file through a different topic or runtime id", async () => {
  const key = resumeKey({ ...entry, sessionId: "before" });
  const first = reserveResume(key);
  if (first.kind !== "reserved") throw new Error("first poller did not acquire the reservation");
  try {
    const child = Bun.spawn([process.execPath, "-e", `
      import { reserveResume, resumeKey } from ${JSON.stringify(join(import.meta.dirname, "resume-lock.ts"))};
      const same = reserveResume(resumeKey({ sessionFile: '/project/sub/../a.jsonl', sessionId: 'after' }));
      const other = reserveResume(resumeKey({ sessionFile: '/project/b.jsonl', sessionId: 'after' }));
      if (same.kind !== 'busy' || other.kind !== 'reserved') process.exit(1);
      other.release();
    `], { env: { OMP_TELEGRAM_STATE_DIR: dir } });
    expect(await child.exited).toBe(0);
  } finally {
    first.release();
  }
  const next = reserveResume(key);
  expect(next.kind).toBe("reserved");
  if (next.kind === "reserved") next.release();
});

test.each(["before", "during", "expired"])("restart %s the registration window", async (phase) => {
  const key = resumeKey(entry);
  const child = Bun.spawn([process.execPath, "-e", `
    import { REATTACH_MS, reserveResume } from ${JSON.stringify(join(import.meta.dirname, "resume-lock.ts"))};
    const reservation = reserveResume(${JSON.stringify(key)});
    if (reservation.kind !== 'reserved') process.exit(1);
    if ('${phase}' === 'expired') {
      const past = Date.now() - REATTACH_MS - 1;
      Date.now = () => past;
    }
    if ('${phase}' !== 'before') reservation.launching();
    process.exit(9);
  `], { env: { OMP_TELEGRAM_STATE_DIR: dir } });
  expect(await child.exited).toBe(9);
  const next = reserveResume(key);
  expect(next.kind).toBe(phase === "during" ? "recover" : "reserved");
  if (next.kind === "recover") expect(next.delay).toBeGreaterThan(0);
  if (next.kind === "reserved") next.release();
});
