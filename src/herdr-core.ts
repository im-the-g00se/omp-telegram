import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ControlSpace, CorePlacement, HerdrBackend } from "./herdr";
import {
  checkLease, checkSessionFile, hasSessionLease, ompExecutable, parseCli, resumeKey, runCli, type RunCli,
  validWorktreeBranch, workspaceDirectoryError,
} from "./herdr-cli";
import { listSessionStatuses, type SessionStatusSnapshot } from "./session-status";
import { loadRegistry, type ThreadEntry } from "./topics";

interface Terminal {
  address: string;
  created_ms: number;
  labels: Record<string, string>;
  pid?: number | null;
  foreground?: { name: string; pid: number } | null;
  status?: { app?: string; state?: string };
}

interface Space {
  id: string;
  name: string;
  folder?: string;
  tabs: Array<{ id: string; terminals: Array<{ terminal: string }> }>;
}

const localTerminal = /^t[a-z0-9]+$/;

function coreEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const socket = env.HC_TERMINAL_SOCKET;
  if (!socket) return env;
  if (!isAbsolute(socket) || !statSync(socket, { throwIfNoEntry: false })?.isSocket()) {
    throw new Error("Herdr Core terminal socket is unavailable");
  }
  // hc selects its endpoint with HC_SOCKET. Do not silently use the default server.
  return { ...env, HC_SOCKET: socket };
}

function terminal(raw: string, id: string, createdMs?: number): Terminal {
  const value = parseCli(raw, "hc get") as Partial<Terminal> & { state?: string };
  if (value?.address !== id || value.state !== "live" || !value.labels || !Number.isSafeInteger(value.created_ms) ||
      (createdMs !== undefined && value.created_ms !== createdMs)) {
    throw new Error("Herdr Core terminal is stale or no longer live");
  }
  return value as Terminal;
}

function serverId(raw: string): string {
  const status = parseCli(raw, "hc server status") as { core?: { id?: string } };
  if (!status?.core?.id || typeof status.core.id !== "string") throw new Error("Herdr Core server is unavailable");
  return status.core.id;
}

function readCore(env: NodeJS.ProcessEnv, ...args: string[]): string {
  return execFileSync("hc", args, {
    encoding: "utf8", env: coreEnvironment(env), stdio: ["ignore", "pipe", "ignore"], timeout: 2_000,
  });
}

function foregroundOmp(terminal: Terminal, pid: number): boolean {
  // After exec the foreground sample can be absent or still name the launcher.
  // Use the root PID only until a foreground sample exists, never over another PID.
  const foreground = terminal.foreground;
  return (foreground?.pid ?? terminal.pid) === pid && (foreground?.name === "omp" || terminal.status?.app === "omp");
}

// Core 0.1.23 samples foreground every 500 ms, independently of OSC status.
// Both the shell sample (possibly nested) and OSC can lag startup. Wait for
// one sample, never authorize the launcher or accept a different generation.
const FOREGROUND_REFRESH_MS = 600;
function awaitingForeground(own: Terminal): boolean {
  return !foregroundOmp(own, process.pid) && own.foreground?.name !== "omp";
}

/** Only an actual local OMP process can delegate its server to a detached poller. */
export function daemonServerId(env: NodeJS.ProcessEnv, sleep: (ms: number) => void): string | undefined {
  const id = env.HC_TERMINAL_ID;
  if (!id || !localTerminal.test(id) || !env.HC_TERMINAL_SOCKET) return undefined;
  try {
    const server = serverId(readCore(env, "server", "status", "--json"));
    let own = terminal(readCore(env, "get", "--json", id), id);
    if (awaitingForeground(own)) {
      sleep(FOREGROUND_REFRESH_MS);
      own = terminal(readCore(env, "get", "--json", id), id, own.created_ms);
    }
    if (foregroundOmp(own, process.pid) && serverId(readCore(env, "server", "status", "--json")) === server) return server;
  } catch {
    // A broken terminal must not disable ordinary Telegram polling.
  }
  return undefined;
}

/** Registration is synchronous. Inspect only our own terminal, never a focused pane.
 * A parent by itself is not a worker marker (ordinary child shells have one too). */
export function isCoreWorker(env: NodeJS.ProcessEnv): boolean {
  const id = env.HC_TERMINAL_ID;
  if (!id || !localTerminal.test(id)) return false;
  try {
    const { labels } = terminal(readCore(env, "get", "--json", id), id);
    return !!(labels["omp.run"] || labels["omp.role"] || labels["team.parent"] || (labels["team.run"] && labels["team.role"]));
  } catch {
    // Missing metadata must not disable ordinary Telegram chat.
    return false;
  }
}

function parseSpaces(raw: string): Space[] {
  const data = parseCli(raw, "herdr-app ls") as { spaces?: Array<Space & { machine?: string }> };
  if (!Array.isArray(data?.spaces)) throw new Error("herdr-app ls did not return spaces");
  return data.spaces.filter((space) => !space.machine && typeof space.id === "string" && space.id &&
    !space.id.includes("/") && Array.isArray(space.tabs) && space.tabs.every((tab) =>
      typeof tab.id === "string" && Array.isArray(tab.terminals)));
}

function spaceName(space: Space): string {
  return space.name?.trim() || (space.folder && basename(space.folder)) || space.id;
}

function members(space: Space): string[] {
  return space.tabs.flatMap((tab) => tab.terminals.map((item) => item.terminal).filter((id) => localTerminal.test(id)));
}

function summary(raw: string): Array<{ address: string; status?: string; agent?: string }> {
  const result = parseCli(raw, "hc ls") as { terminals?: Array<{ address: string; state: string }> };
  if (!Array.isArray(result?.terminals)) throw new Error("hc ls did not return terminals");
  return result.terminals.filter((item) => item.state === "live" && localTerminal.test(item.address));
}

interface CoreOptions {
  env: NodeJS.ProcessEnv;
  run?: RunCli;
  statuses?: () => SessionStatusSnapshot[];
  executable?: () => string;
}

export function coreBackend({ env, run = runCli, statuses = listSessionStatuses, executable = () => ompExecutable(env) }: CoreOptions): HerdrBackend {
  const daemon = env.OMP_TELEGRAM_DAEMON_CHILD === "1";
  const receiver = env.HC_TERMINAL_ID;
  const profile = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim() || "default";
  const profilePaths = {
    home: env.HOME || homedir(),
    configDir: env.PI_CONFIG_DIR || ".omp",
    ...(profile === "default" && env.PI_CODING_AGENT_DIR ? { agentDir: resolve(env.PI_CODING_AGENT_DIR) } : {}),
    xdgDataHome: env.XDG_DATA_HOME ? resolve(env.XDG_DATA_HOME) : "",
    xdgStateHome: env.XDG_STATE_HOME ? resolve(env.XDG_STATE_HOME) : "",
    xdgCacheHome: env.XDG_CACHE_HOME ? resolve(env.XDG_CACHE_HOME) : "",
  };
  let boundServer = daemon ? env.OMP_TELEGRAM_CORE_ID : undefined;
  let boundTerminal: number | undefined;
  const hc = async (...args: string[]) => run("hc", args, coreEnvironment(env));
  const app = async (own?: Terminal) => {
    const raw = await run("herdr-app", ["ls"], env).catch(() => undefined);
    if (raw === undefined) return undefined;
    const spaces = parseSpaces(raw);
    // App and hc choose their endpoints independently. A short address (t7)
    // can exist on two servers. Require a common space ID and a live member.
    if (own) {
      const match = spaces.find((space) => members(space).includes(own.address));
      if (!match) return undefined;
      if (match.id === own.labels["herdr.space"]) return spaces;
    } else {
      for (const space of spaces) {
        const ids = members(space);
        if (!ids.length) continue;
        const live = summary(await hc("ls", "--json", "--label", `herdr.space=${space.id}`));
        if (live.some(({ address }) => ids.includes(address))) return spaces;
      }
    }
    throw new Error("Herdr App has no confirmed local space on this Core server");
  };

  async function ownTerminal(): Promise<Terminal> {
    if (!receiver || !localTerminal.test(receiver)) throw new Error("No local HC_TERMINAL_ID for this session");
    let own = terminal(await hc("get", "--json", receiver), receiver, boundTerminal);
    if (boundTerminal === undefined && awaitingForeground(own)) {
      await delay(FOREGROUND_REFRESH_MS);
      own = terminal(await hc("get", "--json", receiver), receiver, own.created_ms);
    }
    if (!foregroundOmp(own, process.pid)) {
      throw new Error("Current Herdr terminal is not running this omp process in the foreground");
    }
    boundTerminal = own.created_ms;
    return own;
  }

  async function checkServer(): Promise<string> {
    const server = serverId(await hc("server", "status", "--json"));
    if ((daemon || boundServer !== undefined) && server !== boundServer) {
      throw new Error("Unverified or replaced Herdr Core server; restart the Telegram daemon from a live App terminal");
    }
    boundServer = server;
    return server;
  }

  async function connect(): Promise<string> {
    if (!daemon) await ownTerminal();
    else if (!env.HC_TERMINAL_SOCKET) throw new Error("No Herdr Core endpoint for this daemon; restart it from Herdr App");
    return checkServer();
  }

  async function current() {
    if (daemon) return undefined;
    const own = await ownTerminal();
    const [serverId, spaces] = await Promise.all([checkServer(), app(own)]);
    const space = spaces?.find((item) => members(item).includes(own.address));
    const tab = space?.tabs.find((item) => item.terminals.some((term) => term.terminal === own.address));
    const workspaceId = space?.id ?? own.labels["herdr.space"];
    if (!workspaceId || workspaceId.includes("/")) return undefined;
    return {
      workspaceId,
      ...(!space ? { partial: true as const } : {}),
      label: space ? spaceName(space) : basename(process.cwd()),
      terminalIds: space ? members(space) : [own.address],
      core: {
        terminalId: own.address, createdMs: own.created_ms, tabId: tab?.id ?? own.labels["herdr.tab"],
        folder: space?.folder, socket: env.HC_TERMINAL_SOCKET, serverId, profile, profilePaths,
      },
    };
  }

  async function list(): Promise<ControlSpace[]> {
    const server = await connect();
    const [window, raw] = await Promise.all([app(), hc("ls", "--json")]);
    const live = new Map(summary(raw).map((item) => [item.address, item]));
    const spaces = new Map<string, ControlSpace>();
    const placement = new Map<string, ControlSpace>();
    const add = (workspaceId: string, label: string, terminalIds: string[], folder?: string) => {
      const space: ControlSpace = { workspaceId, label, terminalIds, folder, coreServerId: server, status: "unknown", ompCount: 0,
        ompCwds: [], ompStatuses: [], sessions: [] };
      spaces.set(workspaceId, space);
      for (const id of terminalIds) placement.set(id, space);
    };
    if (window) {
      for (const space of window) add(space.id, spaceName(space), members(space), space.folder);
    } else {
      // A closed window has no catalog. Only offer saved spaces still witnessed
      // by a live, labelled terminal on this Core (never recreate a deleted ID).
      for (const entry of Object.values(loadRegistry().threads)) {
        const id = entry.workspaceId;
        if (entry.core?.serverId !== server || entry.core.socket !== env.HC_TERMINAL_SOCKET || !id || id.includes("/") || spaces.has(id)) continue;
        const ids = summary(await hc("ls", "--json", "--label", `herdr.space=${id}`)).map((item) => item.address);
        if (ids.length) add(id, entry.workspaceLabel || id, ids, entry.core.folder);
      }
    }
    // hc ls has no session file, worker labels or opt-out flag. Join only
    // published main sessions; a shared cwd, a title or a PID is not an identity.
    for (const snapshot of statuses()) {
      const ref = snapshot.core;
      if (ref?.serverId !== server || ref.socket !== env.HC_TERMINAL_SOCKET) continue;
      const item = live.get(ref.terminalId);
      if (!item) continue;
      const own = await hc("get", "--json", item.address).then((value) => terminal(value, item.address)).catch(() => undefined);
      if (!own || own.created_ms !== ref.createdMs || !foregroundOmp(own, snapshot.pid)) continue;
      const id = own.labels["herdr.space"];
      if (!window && id && !id.includes("/") && !placement.has(item.address)) {
        const known = spaces.get(id);
        if (known) {
          known.terminalIds.push(item.address);
          placement.set(item.address, known);
        } else add(id, id, [item.address], ref.folder);
      }
      const space = placement.get(ref.terminalId);
      if (!space || space.workspaceId !== id) continue;
      const status = own.status?.state || item.status || snapshot.state;
      space.ompCount++;
      space.ompStatuses.push(status);
      space.sessions!.push({ terminalId: item.address, createdMs: ref.createdMs, pid: snapshot.pid, status,
        sessionFile: snapshot.sessionFile, sessionId: snapshot.sessionId });
    }
    return [...spaces.values()].sort((a, b) => b.ompCount - a.ompCount || a.label.localeCompare(b.label));
  }

  async function destination(id: string, folder?: string): Promise<void> {
    if (!id || id.includes("/")) throw new Error("A local Herdr space is required");
    const spaces = await app();
    if (spaces) {
      const space = spaces.find((item) => item.id === id);
      if (!space || (folder && space.folder !== folder)) throw new Error("Saved Herdr space changed or closed; select it again locally");
      return;
    }
    if (!summary(await hc("ls", "--json", "--label", `herdr.space=${id}`)).length) {
      throw new Error("Herdr App is unavailable and Core cannot confirm this space; reopen Herdr App");
    }
  }

  // Only these non-secret directory/profile selectors cross Core's argv
  // boundary. In particular a default profile must not inherit the server's
  // PI_CODING_AGENT_DIR, and the lease check must use the same account.
  function account(core?: CorePlacement) {
    const selected = core?.profile ?? profile;
    const paths = core?.profilePaths ?? profilePaths;
    return {
      HOME: paths.home, PI_CONFIG_DIR: paths.configDir,
      OMP_PROFILE: selected, PI_PROFILE: selected,
      PI_CODING_AGENT_DIR: selected === "default" ? paths.agentDir ?? "" : "",
      // OMP can resolve both its account DB and session leases under XDG.
      // An absent override must also mask the Core server's environment.
      XDG_DATA_HOME: paths.xdgDataHome ?? "",
      XDG_STATE_HOME: paths.xdgStateHome ?? "",
      XDG_CACHE_HOME: paths.xdgCacheHome ?? "",
    };
  }

  function argv(bin: string, cwd: string, resume?: { file: string; key: string; core: CorePlacement }): string[] {
    const vars = account(resume?.core);
    const state = env.OMP_TELEGRAM_STATE_DIR ?? join(profilePaths.home, ".omp", "agent", "telegram");
    return ["/usr/bin/env", ...Object.entries(vars).map(([name, value]) => `${name}=${value}`),
      `OMP_TELEGRAM_STATE_DIR=${resolve(state)}`, `OMP_TELEGRAM_RESUME=${resume?.key ?? ""}`,
      bin, "--profile", vars.OMP_PROFILE, "--cwd", cwd,
      ...(resume ? ["--resume", resume.file] : ["--session-id", randomUUID()])];
  }

  async function launch(bin: string, id: string, cwd: string, beforeLaunch?: () => void,
    resume?: { file: string; key: string; core: CorePlacement }) {
    const error = workspaceDirectoryError(cwd);
    if (error) throw new Error(error);
    const command = argv(bin, cwd, resume);
    await connect();
    beforeLaunch?.();
    const raw = await hc("run", "--json", "--bg", "--no-notify", "--no-parent", "--cwd", cwd,
      "--label", `herdr.space=${id}`, "--label", `herdr.tab=tb${randomUUID().replaceAll("-", "")}`,
      ...(resume ? ["--label", `telegram.resume=${resume.key}`] : []), "--", ...command);
    const result = parseCli(raw, "hc run") as { address?: string; state?: string };
    if (!result?.address || !localTerminal.test(result.address) || result.state !== "live") {
      throw new Error("Core did not confirm a live local terminal; check Herdr before retrying");
    }
    return { paneId: result.address };
  }

  async function createSpace(bin: string, cwd: string, name: string, beforeLaunch?: () => void) {
    const error = workspaceDirectoryError(cwd);
    if (error) throw new Error(error);
    const args = { name, folder: cwd, machine: "", focus: false, argv: argv(bin, cwd) };
    await connect();
    beforeLaunch?.();
    const raw = await run("herdr-app", ["do", "space.new", JSON.stringify(args)], env);
    const result = parseCli(raw, "space.new") as { space?: string; terminal?: string };
    if (!result?.space || !result.terminal || !localTerminal.test(result.terminal)) throw new Error("Herdr App did not confirm the new space");
    const created = terminal(await hc("get", "--json", result.terminal), result.terminal);
    if (created.labels["herdr.space"] !== result.space) throw new Error("Could not verify the new Herdr space");
    return { paneId: created.address };
  }

  async function checkSpawn(space?: ControlSpace): Promise<string> {
    const server = await connect();
    if (space?.coreServerId && space.coreServerId !== server) throw new Error("Herdr Core changed; select the space again");
    const bin = executable();
    if (!/--session-id\b/.test(await run(bin, ["--help"], env))) {
      throw new Error("Upgrade omp to a version with --session-id before spawning from Core");
    }
    return bin;
  }

  return {
    kind: "core", current, list,
    async spawn(space, guard) {
      const bin = await checkSpawn(space);
      if (!space.folder) throw new Error("Cannot verify the space folder; use /spawn dir <absolute-path>");
      await destination(space.workspaceId, space.folder);
      return launch(bin, space.workspaceId, space.folder, guard);
    },
    async createWorkspace(cwd, guard) {
      const bin = await checkSpawn();
      if (!await app()) throw new Error("Open Herdr App to create a space");
      return createSpace(bin, cwd, basename(cwd) || cwd, guard);
    },
    async createWorktree(space, branch, guard) {
      if (!validWorktreeBranch(branch)) throw new Error("Invalid worktree branch");
      const bin = await checkSpawn(space);
      const source = space.folder;
      if (!source || workspaceDirectoryError(source)) throw new Error("Missing local Git working directory");
      const selected = (await app())?.find((item) => item.id === space.workspaceId && item.folder === source);
      if (!selected) throw new Error("Open the original Herdr App space before creating a worktree");
      // An inherited GIT_DIR overrides -C. A trailing space is part of the path.
      const gitEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
      const root = (await run("git", ["-C", source, "rev-parse", "--show-toplevel"], gitEnv)).replace(/\n$/, "");
      if (!isAbsolute(root)) throw new Error("Not a local Git worktree");
      const path = join(dirname(root), `${basename(root)}-${branch.replaceAll("/", "-")}`);
      if (existsSync(path)) throw new Error("The destination already exists; choose a different branch");
      await connect();
      guard?.();
      await run("git", ["-C", root, "worktree", "add", "-b", branch, "--", path, "HEAD"], gitEnv);
      try {
        if (!await app()) throw new Error("Herdr App is closed");
        return await createSpace(bin, path, branch, guard);
      } catch {
        throw new Error(`Created Git worktree ${path}, but could not confirm startup. Check Herdr before using /spawn dir.`);
      }
    },
    async resume(entry: ThreadEntry, guard) {
      const { sessionFile: file, sessionId, workspaceId, core } = entry;
      if (!core?.profile || !file || !sessionId || !workspaceId || core.socket !== env.HC_TERMINAL_SOCKET ||
          core.serverId !== await connect()) {
        throw new Error("No matching saved Core endpoint, profile and session; resume locally once");
      }
      const unchanged = await checkSessionFile(file, sessionId, entry.cwd);
      const bin = executable();
      if (!await hasSessionLease(bin, env, run)) throw new Error("Upgrade omp to a version with session lease before remote resume");
      const key = resumeKey(file, sessionId);
      await checkLease(bin, { ...env, ...account(core) }, run, core.profile, sessionId);
      await destination(workspaceId, core.folder);
      if (summary(await hc("ls", "--json", "--label", `telegram.resume=${key}`)).length ||
          statuses().some((item) => item.sessionId === sessionId || item.sessionFile === file)) {
        throw new Error("This omp session is already running or resuming");
      }
      return launch(bin, workspaceId, entry.cwd, () => {
        unchanged();
        guard?.();
      }, { file, key, core });
    },
    async doctor(daemonCoreId) {
      const lines = ["Herdr backend: core"];
      const cli = await run("hc", ["--version"], env).then(() => true, () => false);
      const server = await checkServer().then((id) => {
        if (daemonCoreId && id !== daemonCoreId) {
          lines.push("Daemon uses a different Core server; /telegram daemon restart is required. Capabilities below are local.");
        }
        return "available";
      }, (error: Error) => error.message);
      const spaces = await app().catch(() => undefined);
      const context = daemon ? "daemon (not required)" : await ownTerminal().then(() => "confirmed", (error: Error) => error.message);
      lines.push(`hc CLI: ${cli ? "available" : "unavailable"} · Core server: ${server} · terminal: ${context}`,
        `Herdr App: ${spaces ? `${spaces.length} local spaces` : "unavailable; live Core spaces only, no new spaces/worktrees"}`);
      let all: ControlSpace[];
      try {
        all = await list();
        lines.push(`list: available (${all.length} spaces)`);
      } catch (error) {
        lines.push(`list / spawn / resume: unavailable · ${error instanceof Error ? error.message : "connection failed"}`);
        return lines;
      }
      try {
        const fresh = /--session-id\b/.test(await run(executable(), ["--help"], env));
        lines.push(`spawn: ${!fresh ? "requires omp --session-id" : spaces || all.some((space) => space.folder) ? "available" : "no confirmed folder"}`);
      } catch {
        lines.push("spawn / resume: unavailable · omp not found on PATH");
        return lines;
      }
      const lease = await hasSessionLease(executable(), env, run).catch(() => false);
      lines.push(`resume: ${lease ? "available for exact saved files in confirmed spaces" : "requires omp session lease"}`);
      return lines;
    },
  };
}
