import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";

export type RunCli = (bin: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<string>;

/** Never surface argv, stderr, or parse excerpts: Core responses may include terminal contents. */
export const runCli: RunCli = (bin, args, env) => {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(bin, args, { env, encoding: "utf8", timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
    if (!err) return resolve(stdout);
    const reason = err.code === "ENOENT" ? "not found on PATH" : err.code === "EACCES" ? "permission denied" :
      err.killed ? "timed out" : "command failed";
    reject(new Error(`${basename(bin)}: ${reason}`));
  });
  return promise;
};

export function parseCli(raw: string, name: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${name} returned invalid JSON`);
  }
}

export function ompExecutable(env: NodeJS.ProcessEnv): string {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, "omp");
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* try the next PATH entry */ }
  }
  throw new Error("omp executable not found on PATH");
}

export function validWorktreeBranch(branch: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(branch) && !branch.includes("..") && !branch.endsWith("/");
}

export function workspaceDirectoryError(cwd: string): string | undefined {
  if (!isAbsolute(cwd)) return "the directory must be an absolute path";
  try {
    if (!statSync(cwd).isDirectory()) return "the path is not a directory";
  } catch {
    return "the directory does not exist";
  }
  return undefined;
}

export function resumeKey(file: string, id: string): string {
  return createHash("sha256").update(file).update("\0").update(id).digest("hex");
}

export async function hasSessionLease(bin: string, env: NodeJS.ProcessEnv, run: RunCli): Promise<boolean> {
  // On older hosts an unknown subcommand can be interpreted as a prompt.
  const help = await run(bin, ["--help"], env);
  return /^\s*session\s+/m.test(help) && /\bsession\s+lease\b/.test(await run(bin, ["session", "--help"], env));
}

export async function checkLease(
  bin: string, env: NodeJS.ProcessEnv, run: RunCli, profile: string, id: string,
): Promise<void> {
  const output = await run(bin, ["--profile", profile, "session", "lease", "--json", "--", id], env);
  const lease = parseCli(output, "omp session lease") as { held?: string[]; unknown?: string[] };
  if (!Array.isArray(lease?.held) || !Array.isArray(lease.unknown) || lease.held.length || lease.unknown.length) {
    throw new Error("This omp session is already running or its ownership could not be verified");
  }
}

// OMP follows continuationOf even for --resume /absolute/path. Reject a
// possible redirect instead of choosing between two transcripts on the phone.
async function checkContinuations(file: string, id: string, timestamp: string | undefined): Promise<() => void> {
  const directory = dirname(file);
  const before = statSync(directory, { bigint: true });
  const incomplete = new Map<string, bigint>();
  const since = timestamp && Number.isFinite(Date.parse(timestamp))
    ? new Date(timestamp).toISOString().replace(/[:.]/g, "-") : "";
  for (const name of await readdir(directory)) {
    if (name === basename(file) || name < since || !/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_.+\.jsonl$/.test(name)) continue;
    const path = join(directory, name);
    const candidate = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await candidate.stat({ bigint: true });
      if (!info.isFile()) continue;
      let header = "";
      let complete = false;
      for await (const line of candidate.readLines()) {
        header += line;
        if (header.length > 1024 * 1024) break;
        if (!line.trimEnd().endsWith("}")) continue;
        let record;
        try { record = JSON.parse(header); } catch { continue; }
        if (record?.type === "title" && record.v === 1) {
          header = "";
          continue;
        }
        if (record?.type === "session" && record.continuationOf === id) {
          throw new Error("This saved session has a continuation; choose the correct copy locally");
        }
        complete = record?.type === "session";
        break;
      }
      if (!complete) incomplete.set(path, info.ctimeNs);
    } finally {
      await candidate.close();
    }
  }

  // Creating a continuation or finishing an empty sibling leaves the saved
  // file untouched. Fence both cases without re-reading every transcript.
  return () => {
    if (statSync(directory, { bigint: true, throwIfNoEntry: false })?.ctimeNs !== before.ctimeNs) {
      throw new Error("Saved session directory changed during startup; check for a continuation locally");
    }
    for (const [path, time] of incomplete) {
      if (statSync(path, { bigint: true, throwIfNoEntry: false })?.ctimeNs !== time) {
        throw new Error("A possible session continuation changed during startup; resume locally");
      }
    }
  };
}

/** Check the OMP header, not a filename convention or the topic title. OMP may
 * prefix JSONL with a fixed-width title record, or pretty-print the header. */
export async function checkSessionFile(file: string, id: string, cwd: string): Promise<() => void> {
  if (!isAbsolute(file) || !id) throw new Error("Missing exact saved session file or ID");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new Error("Saved omp session file is missing or inaccessible; resume locally"); });
  try {
    const original = await handle.stat();
    if (!original.isFile()) throw new Error("Saved session is not a regular file");
    let timestamp: string | undefined;
    let header = "";
    let verified = false;
    let moved = false;
    for await (const line of handle.readLines()) {
      if (verified && !line.includes("session-transfer")) continue;
      if (!verified) {
        header += line;
        if (header.length > 1024 * 1024) break;
        if (!line.trimEnd().endsWith("}")) continue;
      }
      let record;
      try {
        record = JSON.parse(verified ? line : header);
      } catch {
        continue;
      }
      if (!verified) {
        if (record?.type === "title" && record.v === 1) {
          header = "";
          continue;
        }
        if (record?.type !== "session" || record.id !== id || typeof record.cwd !== "string" ||
            !isAbsolute(record.cwd) || await realpath(record.cwd) !== await realpath(cwd)) break;
        timestamp = record.timestamp;
        verified = true;
      } else if (record?.type === "custom_message" && record.customType === "session-transfer") {
        moved = record.details?.kind === "departed";
      }
    }
    if (!verified || moved) throw new Error("Saved session identity or directory changed; resume locally");
    const unchanged = await checkContinuations(file, id, timestamp);
    return () => {
      unchanged();
      const current = statSync(file, { throwIfNoEntry: false });
      if (!current || current.ino !== original.ino || current.dev !== original.dev ||
          current.mtimeMs !== original.mtimeMs || current.size !== original.size) {
        throw new Error("Saved session changed during startup; resume locally");
      }
    };
  } finally {
    await handle.close();
  }
}
