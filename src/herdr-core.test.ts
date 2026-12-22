import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSessions, SpawnController, type TelegramCall } from "./control";
import { defaultAccess } from "./access";
import { herdr, isWorkerProcess, matchesResume } from "./herdr";
import { coreBackend, daemonServerId } from "./herdr-core";
import { resumeKey, runCli, type RunCli } from "./herdr-cli";
import type { SessionStatusSnapshot } from "./session-status";
import { saveRegistry, type ThreadEntry } from "./topics";

// hc 0.1.23 and herdr-app 0.1.21, anonymized and reduced to relevant fields.
// ls has flat agent/status strings. Only get carries labels and foreground.
const own = {
  address: "t7", state: "live", created_ms: 1700000000000, parent: null,
  labels: { "herdr.space": "sp123", "herdr.tab": "tb456", "herdr.seen": "1", where: "repo" },
  foreground: { name: "omp", pid: process.pid, cwd: "/repo" }, status: { app: "omp", state: "working" }, reported: true,
};
const peers = {
  hidden_finished: 0,
  terminals: [
    { address: "t7", agent: "omp", state: "live", status: "working", cwd: "/repo", where: "repo", turn: 1 },
    { address: "t8", agent: "zsh", state: "live", status: "idle", cwd: "/repo", where: "repo", turn: 0 },
    { address: "t9", agent: "omp", state: "live", status: "working", parent: "t7", cwd: "/repo", turn: 1 },
    { address: "ta", state: "finished", exit_code: 0, cwd: "/repo", turn: 0 },
  ],
};
const previous = process.env.OMP_TELEGRAM_STATE_DIR;
let root: string;
let entry: ThreadEntry;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tg-core-"));
  process.env.OMP_TELEGRAM_STATE_DIR = root;
  entry = {
    pid: 0, cwd: root, name: "Repo", claimedAt: 1, workspaceId: "sp123", workspaceLabel: "Repo",
    workspaceTerminalIds: ["told"], sessionFile: join(root, "my 'session' $(false).jsonl"), sessionId: "saved-id",
    core: { terminalId: "told", tabId: "tb-old", folder: root, createdMs: 1, serverId: "server", profile: "personal" },
  };
  writeFileSync(entry.sessionFile!, [
    JSON.stringify({ type: "title", v: 1, title: "Project", updatedAt: "2026-01-01", pad: "" }),
    JSON.stringify({ type: "session", id: entry.sessionId, cwd: root }, null, 2),
  ].join("\n"));
});
afterEach(() => {
  if (previous == null) delete process.env.OMP_TELEGRAM_STATE_DIR;
  else process.env.OMP_TELEGRAM_STATE_DIR = previous;
  rmSync(root, { force: true, recursive: true });
});

function fixture(env: NodeJS.ProcessEnv = { HC_TERMINAL_ID: "t7", OMP_PROFILE: "test" }) {
  const calls: string[][] = [];
  const statuses: SessionStatusSnapshot[] = [];
  const space = {
    id: "sp123", name: "Renamed", machine: null, folder: root, active: false,
    tabs: [
      { id: "tb456", name: "same", active: true, terminals: [{ app: "omp", status: "working", terminal: "t7", pane: "p1" }] },
      { id: "tb457", name: "same", active: false, terminals: [{ app: "omp", status: "idle", terminal: "t8", pane: "p2" }] },
    ],
  };
  const wire = {
    current: structuredClone(own), server: "server", window: true, witnessed: true, recovering: false,
    help: "--session-id=<value>\n  session     Transfer or check ownership of saved sessions",
    lease: { held: [] as string[], unknown: [] as string[] },
    spaces: [space, { ...space, id: "sp456", name: "Empty", tabs: [] }],
  };
  const run: RunCli = async (bin, args, cliEnv) => {
    calls.push([bin, ...args]);
    if (bin === "hc") {
      if (env.HC_TERMINAL_SOCKET && args[0] !== "--version") expect(cliEnv.HC_SOCKET).toBe(env.HC_TERMINAL_SOCKET);
      if (args[0] === "--version") return "hc 0.1.23";
      if (args[0] === "server") return JSON.stringify({ core: { id: wire.server, name: "test" }, version: "0.1.23" });
      if (args[0] === "ls") {
        if (args.at(-1)?.startsWith("telegram.resume=") && !wire.recovering) return '{"terminals":[]}';
        if (args.includes("--label") && !wire.witnessed) return '{"terminals":[]}';
        return JSON.stringify(peers);
      }
      if (args[0] === "get" && args.at(-1) === "t7") return JSON.stringify(wire.current);
      if (args[0] === "get" && args.at(-1) === "t8") return JSON.stringify({ ...own, address: "t8",
        foreground: { name: "omp", pid: 102 }, status: { app: "omp", state: "idle" } });
      if (args[0] === "get" && args.at(-1) === "tc") return JSON.stringify({ ...own, address: "tc", labels: { "herdr.space": "sp789" } });
      if (args[0] === "run") return '{"address":"tb","state":"live","parent":null,"notify":false}';
    }
    if (bin === "herdr-app" && args[0] === "ls") {
      if (!wire.window) throw new Error("window closed");
      return JSON.stringify({ spaces: wire.spaces, recent: [{ name: "Old", folder: root }] });
    }
    if (bin === "herdr-app" && args[0] === "do" && args[1] === "space.new") return '{"space":"sp789","tab":"tab","terminal":"tc"}';
    if (bin === "/bin/omp" && args[0] === "--help") return wire.help;
    if (bin === "/bin/omp" && args.includes("--help")) return "omp session lease --json -- <id>";
    if (bin === "/bin/omp" && args.includes("lease")) return JSON.stringify(wire.lease);
    if (bin === "git" && args.includes("rev-parse")) return `${root}\n`;
    if (bin === "git" && args.includes("worktree")) return "";
    throw new Error(`unexpected command ${bin} ${args[0]}`);
  };
  return { calls, statuses, wire, run, backend: coreBackend({ env, run, statuses: () => statuses, executable: () => "/bin/omp" }) };
}

describe("select and verify Herdr", () => {
  test("installed binaries alone never select a manager; broken Core never tries Classic", async () => {
    expect(herdr({ PATH: process.env.PATH }).kind).toBe("standalone");
    expect(herdr({ HERDR_ENV: "1" }).kind).toBe("classic");
    const env = { HERDR_ENV: "1", HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: join(root, "absent.sock"), PATH: root };
    const selected = herdr(env);

    expect(selected.kind).toBe("core");
    await expect(selected.current()).rejects.toThrow("socket");
    await expect(herdr({ HC_TERMINAL_SOCKET: env.HC_TERMINAL_SOCKET }).list()).rejects.toThrow("HC_TERMINAL_ID");
    await expect(herdr({ HC_TERMINAL_ID: "t7", PATH: root }).list()).rejects.toThrow("hc: not found");
    await expect(herdr({}).resume(entry)).rejects.toThrow("outside a Herdr terminal");
    expect((await selected.doctor()).join("\n")).toContain("list / spawn / resume: unavailable");
  });

  test("rejects an address mismatch, finished terminal, unrelated foreground or remote context", async () => {
    for (const change of [
      { address: "t8" }, { state: "finished" },
      { foreground: { name: "omp", pid: process.pid + 1 } },
      { pid: process.pid, foreground: { name: "sh", pid: process.pid + 1 } },
      { foreground: { name: "sh", pid: process.pid }, status: null },
      { pid: process.pid + 1, foreground: null },
      { pid: process.pid, foreground: null, status: null },
    ]) {
      const { backend, wire, calls } = fixture();
      Object.assign(wire.current, change);

      await expect(backend.createWorkspace(root)).rejects.toThrow(/terminal/);
      expect(calls.some((call) => call.includes("do"))).toBe(false);
    }
    await expect(fixture({ HC_TERMINAL_ID: "host/t7" }).backend.list()).rejects.toThrow("local");
  });

  test.each(["launcher", "absent"])("reattaches a reported OMP while its foreground sample is %s", async (sample) => {
    const { backend, wire, statuses } = fixture();
    if (sample === "launcher") wire.current.foreground.name = "sh";
    else Object.assign(wire.current, { pid: process.pid, foreground: null });

    const placement = await backend.current();
    statuses.push({
      core: placement?.core, pid: process.pid, sessionId: "reattached", cwd: root, name: "Resumed",
      pending: false, state: "idle", lastActivityAt: 1,
    });
    const [space] = await backend.list();

    expect(placement?.core).toMatchObject({ terminalId: "t7", tabId: "tb456" });
    expect(space.sessions).toMatchObject([{ terminalId: "t7", sessionId: "reattached" }]);
  });

  test.each(["reported", "no status", "no foreground"])("waits for the actual OMP PID after a shell sample with %s", async (sample) => {
    const { run } = fixture();
    const shell = {
      ...own, pid: 101, status: sample === "reported" ? own.status : null,
      foreground: sample === "no foreground" ? null : { name: "zsh", pid: 102 },
    };
    let initial = true;
    const backend = coreBackend({
      env: { HC_TERMINAL_ID: "t7" },
      run: async (bin, args, env) => {
        if (initial && bin === "hc" && args[0] === "get") {
          initial = false;
          return JSON.stringify(shell);
        }
        return run(bin, args, env);
      },
    });

    const current = await backend.current();

    expect(current?.core).toMatchObject({ terminalId: "t7", tabId: "tb456", createdMs: own.created_ms });
    expect(current?.workspaceId).toBe("sp123");
  });

  test("a late foreground sample can delegate only the same terminal generation to the daemon", async () => {
    const socket = join(root, "hc.sock");
    const server = createServer();
    const listening = Promise.withResolvers<void>();
    server.once("error", listening.reject);
    server.listen(socket, listening.resolve);
    await listening.promise;
    try {
      const env = { PATH: root, HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: socket };
      const respond = (sample: object, id = "server") => writeFileSync(join(root, "hc"),
        `#!/bin/sh\nif [ "$1" = server ]; then echo '{"core":{"id":"${id}"}}'; else echo '${JSON.stringify(sample)}'; fi\n`,
        { mode: 0o700 });
      const shell = { ...own, pid: 101, foreground: { name: "zsh", pid: 102 }, status: null };

      respond(shell);
      expect(daemonServerId(env, () => respond(own))).toBe("server");
      respond(shell);
      expect(daemonServerId(env, () => respond({ ...own, created_ms: own.created_ms + 1 }))).toBeUndefined();
      respond(shell);
      expect(daemonServerId(env, () => respond({ ...own, foreground: { name: "omp", pid: process.pid + 1 } }))).toBeUndefined();
      respond({ ...shell, foreground: null });
      expect(daemonServerId(env, () => respond(own, "different"))).toBeUndefined();
    } finally {
      server.close();
    }
  });

  test("a detached daemon checks its socket, not a dead parent's ID", async () => {
    const socket = join(root, "hc.sock");
    const server = createServer();
    const listening = Promise.withResolvers<void>();
    server.once("error", listening.reject);
    server.listen(socket, listening.resolve);
    await listening.promise;
    try {
      const env = { HC_TERMINAL_SOCKET: socket, OMP_TELEGRAM_DAEMON_CHILD: "1", HC_TERMINAL_ID: "tdead" };
      const { backend, calls } = fixture({ ...env, OMP_TELEGRAM_CORE_ID: "server" });
      entry.core!.socket = socket;

      await backend.resume(entry);

      expect(calls).toContainEqual(["hc", "server", "status", "--json"]);
      expect(calls.flat()).not.toContain("tdead");
      expect(calls.some((call) => call.includes("--resume"))).toBe(true);
      for (const id of [undefined, "different"]) {
        const denied = fixture({ ...env, OMP_TELEGRAM_CORE_ID: id });

        await expect(denied.backend.createWorkspace(root)).rejects.toThrow("Unverified or replaced");

        expect(denied.calls.some((call) => call.includes("do"))).toBe(false);
      }
    } finally {
      server.close();
    }
  });

  test("a parent alone is not a worker; real OMP and team labels are", () => {
    for (const labels of [{}, { "omp.run": "r", "omp.role": "review" }, { "team.parent": "tp", "team.run": "r", "team.role": "dev" }]) {
      const raw = JSON.stringify({ ...own, parent: "tp", labels });
      writeFileSync(join(root, "hc"), `#!/bin/sh\nprintf '%s' '${raw}'\n`, { mode: 0o700 });

      expect(isWorkerProcess([], { PATH: root, HC_TERMINAL_ID: "t7" })).toBe(Object.keys(labels).length > 0);
    }
    expect(isWorkerProcess(["omp", "--config=/x/worker.yml", "--append-system-prompt", "/x/worker.md"], {})).toBe(true);
  });

  test("does not leak command arguments or stderr into failure notices", async () => {
    await expect(runCli("/bin/ls", [join(root, "private-marker")], {})).rejects.toThrow(/^ls: command failed$/);
    const backend = coreBackend({ env: { HC_TERMINAL_ID: "t7" }, run: async () => "{private-marker" });
    await expect(backend.current()).rejects.toThrow(/^hc get returned invalid JSON$/);
  });
});

describe("Core destinations and topics", () => {
  test("joins live registrations by terminal generation and exact session, not cwd, tab title or process alone", async () => {
    const { backend, statuses, wire } = fixture();
    const threads: Record<string, ThreadEntry> = {};
    for (const [id, pid] of [["t7", process.pid], ["t8", 102]] as const) {
      const core = { terminalId: id, createdMs: own.created_ms, profile: "test", serverId: "server" };
      const session = { core, sessionFile: `${root}/${id}.jsonl`, pid, sessionId: id, name: `Topic ${id}`, cwd: root };
      statuses.push({ ...session, pending: false, state: "idle", lastActivityAt: 1 });
      threads[id.slice(1)] = { ...session, claimedAt: 1 };
    }
    threads["3"] = entry;
    const registry = { version: 1 as const, chatId: "42", threads };
    delete wire.current.labels["herdr.tab"];

    const placement = await backend.current();
    const spaces = await backend.list();
    const text = formatSessions(spaces, registry, (pid) => pid > 0);

    expect(placement).toMatchObject({ label: "Renamed", core: { tabId: "tb456", terminalId: "t7", folder: root } });
    expect(spaces.map((item) => item.ompCount)).toEqual([2, 0]);
    expect(text).toContain("t7 · working · Topic t7 · thread 7");
    expect(text).toContain("t8 · idle · Topic t8 · thread 8");
    expect(text).toContain("Empty — 0 omp");
    expect(text).toContain("[stale topic]");
    expect(text).not.toContain("t9");
    statuses[0].core!.createdMs--;
    expect((await backend.list())[0].ompCount).toBe(1);
  });

  test("a double tap on a selected space starts one independent new conversation in a fresh tab", async () => {
    const { backend, calls } = fixture();
    const msg = { message_id: 1, date: 1, chat: { id: 42, type: "private" }, from: { id: 42 } };
    const controller = new SpawnController({ getAccess: () => ({ ...defaultAccess(), enabled: true, allowFrom: ["42"] }),
      callTelegram: (async () => msg) as TelegramCall, nonce: () => "n", listSpaces: backend.list, spawn: backend.spawn });
    const tap = { id: "tap", from: msg.from, message: msg, data: "sp:y:n" };

    await controller.start(msg, "Renamed");
    await Promise.all([controller.handleCallback(tap), controller.handleCallback({ ...tap, id: "again" })]);

    const launches = calls.filter((call) => call[1] === "run");
    expect(launches).toHaveLength(1);
    const argv = launches[0];
    expect(argv).toContain("--no-parent");
    expect(argv).toContain("--no-notify");
    expect(argv).toContain("--bg");
    expect(argv).toContain("herdr.space=sp123");
    expect(argv.find((arg) => arg.startsWith("herdr.tab="))).toMatch(/^herdr.tab=tb[0-9a-f]{32}$/);
    expect(argv.slice(-7, -1)).toEqual(["/bin/omp", "--profile", "test", "--cwd", root, "--session-id"]);
    expect(argv).toContain("PI_CODING_AGENT_DIR=");
    expect(argv).toContain("OMP_TELEGRAM_RESUME=");
  });

  test("opens an explicit local directory and creates a Git worktree using distinct arguments", async () => {
    const { backend, calls } = fixture();
    const [source] = await backend.list();
    const path = `${root}-feature-x`;
    const create = fixture();
    const adapter = coreBackend({ env: { HC_TERMINAL_ID: "t7" }, executable: () => "/bin/omp", run: async (...args) => {
      const result = await create.run(...args);
      if (args[0] === "git" && args[1].includes("worktree")) mkdirSync(path);
      return result;
    } });
    try {
      await backend.createWorkspace(root);
      await adapter.createWorktree(source, "feature/x");

      const request = JSON.parse(calls.find((call) => call[2] === "space.new")![3]);
      expect(request).toMatchObject({ folder: root, machine: "", focus: false });
      expect(request.argv).toContain(root);
      expect(create.calls).toContainEqual(["git", "-C", root, "worktree", "add", "-b", "feature/x", "--", path, "HEAD"]);
      expect(JSON.parse(create.calls.find((call) => call[2] === "space.new")![3])).toMatchObject({ folder: path, focus: false });
      await expect(adapter.createWorktree(source, "../escape")).rejects.toThrow("Invalid worktree");
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  });

  test("resumes only the exact file and profile after the old terminal/tab disappeared", async () => {
    const { backend, calls } = fixture();
    const previousKey = process.env.OMP_TELEGRAM_RESUME;
    try {
      await backend.resume(entry);

      const launch = calls.find((call) => call[1] === "run")!;
      expect(launch.slice(-7)).toEqual(["/bin/omp", "--profile", "personal", "--cwd", root, "--resume", entry.sessionFile!]);
      expect(launch).not.toContain("herdr.tab=tb-old");
      process.env.OMP_TELEGRAM_RESUME = resumeKey(entry.sessionFile!, entry.sessionId!);
      expect(launch).toContain(`OMP_TELEGRAM_RESUME=${process.env.OMP_TELEGRAM_RESUME}`);
      expect(matchesResume(entry)).toBe(true);
      expect(matchesResume({ ...entry, sessionId: "fork" })).toBe(false);
    } finally {
      if (previousKey == null) delete process.env.OMP_TELEGRAM_RESUME;
      else process.env.OMP_TELEGRAM_RESUME = previousKey;
    }
  });

  test("spawn carries the poller's default account while lease and resume use the saved account", async () => {
    const env = {
      HC_TERMINAL_ID: "t7", HOME: root, PI_CODING_AGENT_DIR: join(root, "poller agent"),
      OMP_TELEGRAM_STATE_DIR: join(root, "bridge"), TELEGRAM_BOT_TOKEN: "private-marker",
    };
    const { run, calls } = fixture(env);
    let lease: NodeJS.ProcessEnv | undefined;
    const backend = coreBackend({
      env, executable: () => "/bin/omp",
      run: (bin, args, vars) => {
        if (args.includes("lease")) lease = vars;
        return run(bin, args, vars);
      },
    });
    const [space] = await backend.list();
    const saved = { home: join(root, "old home"), configDir: ".custom", agentDir: join(root, "old agent") };
    entry.core = { ...entry.core!, profile: "default", profilePaths: saved };

    await backend.spawn(space);
    await backend.resume(entry);

    const [spawn, resume] = calls.filter((call) => call[1] === "run");
    expect(spawn).toContain(`PI_CODING_AGENT_DIR=${env.PI_CODING_AGENT_DIR}`);
    expect(lease).toMatchObject({ HOME: saved.home, PI_CONFIG_DIR: saved.configDir, PI_CODING_AGENT_DIR: saved.agentDir });
    expect(resume).toContain(`HOME=${saved.home}`);
    expect(resume).toContain(`PI_CONFIG_DIR=${saved.configDir}`);
    expect(resume).toContain(`PI_CODING_AGENT_DIR=${saved.agentDir}`);
    expect(resume).toContain(`OMP_TELEGRAM_STATE_DIR=${env.OMP_TELEGRAM_STATE_DIR}`);
    expect(calls.flat().join(" ")).not.toContain("private-marker");
  });

  test.each(["default", "personal"])("uses the saved %s XDG roots for both lease and resume, including unset overrides", async (profile) => {
    const saved = { HC_TERMINAL_ID: "t7", OMP_PROFILE: profile, XDG_DATA_HOME: join(root, "data home"), XDG_STATE_HOME: join(root, "state") };
    const placement = await fixture(saved).backend.current();
    entry.core = placement!.core;
    const env = { HC_TERMINAL_ID: "t7", XDG_DATA_HOME: join(root, "other"), XDG_CACHE_HOME: join(root, "cache") };
    const { run, calls } = fixture(env);
    let lease: NodeJS.ProcessEnv | undefined;
    const backend = coreBackend({
      env, executable: () => "/bin/omp",
      run: (bin, args, vars) => {
        if (args.includes("lease")) lease = vars;
        return run(bin, args, vars);
      },
    });

    await backend.spawn((await backend.list())[0]);
    await backend.resume(entry);

    const [spawn, resume] = calls.filter((call) => call[1] === "run");
    expect(spawn).toContain(`XDG_DATA_HOME=${env.XDG_DATA_HOME}`);
    expect(spawn).toContain("XDG_STATE_HOME=");
    expect(spawn).toContain(`XDG_CACHE_HOME=${env.XDG_CACHE_HOME}`);
    const expected = { XDG_DATA_HOME: saved.XDG_DATA_HOME, XDG_STATE_HOME: saved.XDG_STATE_HOME, XDG_CACHE_HOME: "" };
    expect(lease).toMatchObject(expected);
    for (const [name, value] of Object.entries(expected)) expect(resume).toContain(`${name}=${value}`);
  });

  test.each(["spawn", "workspace", "worktree", "resume"])("refuses a Core replacement during %s preflight", async (operation) => {
    const { run, calls, wire } = fixture();
    const backend = coreBackend({
      env: { HC_TERMINAL_ID: "t7" }, executable: () => "/bin/omp",
      run: async (bin, args, env) => {
        const result = await run(bin, args, env);
        if (args[0] === "--help" || args.includes("rev-parse")) wire.server = "replacement";
        return result;
      },
    });
    const [space] = await backend.list();

    const pending = operation === "spawn" ? backend.spawn(space)
      : operation === "workspace" ? backend.createWorkspace(root)
      : operation === "worktree" ? backend.createWorktree(space, "new")
      : backend.resume(entry);

    await expect(pending).rejects.toThrow("replaced Herdr Core server");
    expect(calls.flat()).not.toContain("run");
    expect(calls.flat()).not.toContain("space.new");
    expect(calls.flat()).not.toContain("worktree");
  });

  test("a replaced caller cannot spend an earlier selection; doctor distinguishes a stale daemon", async () => {
    const { backend, calls, wire } = fixture();
    const [space] = await backend.list();
    expect((await backend.doctor("another-server")).join("\n")).toContain("Daemon uses a different Core server");

    wire.current.created_ms++;

    await expect(backend.spawn(space)).rejects.toThrow("stale");
    expect(calls.flat()).not.toContain("run");
  });

  test("a closed App needs live space evidence; absence or a deleted space cannot create a replacement", async () => {
    const { backend, calls, wire } = fixture();
    saveRegistry({ version: 1, chatId: "42", threads: { "7": entry } });
    wire.window = false;

    await backend.resume(entry);
    expect((await backend.list())[0].label).toBe("Repo");
    await expect(backend.createWorkspace(root)).rejects.toThrow("Open Herdr App");
    wire.witnessed = false;
    await expect(backend.resume(entry)).rejects.toThrow("cannot confirm");
    wire.window = true;
    wire.spaces = [];
    await expect(backend.resume(entry)).rejects.toThrow("no confirmed local space");
    expect(calls.filter((call) => call[1] === "run")).toHaveLength(1);
  });

  test("refuses an unrelated window or server, even if a terminal address was reused", async () => {
    const { backend, wire, calls } = fixture();
    wire.current.labels["herdr.space"] = "unrelated";
    wire.witnessed = false;

    await expect(backend.current()).rejects.toThrow("no confirmed local space");
    await expect(backend.createWorkspace(root)).rejects.toThrow("no confirmed local space");
    await expect(backend.resume({ ...entry, core: { ...entry.core!, serverId: "other" } })).rejects.toThrow("Core endpoint");

    expect(calls.flat()).not.toContain("space.new");
    expect(calls.flat()).not.toContain("run");
  });

  test("an old omp cannot create a worktree or start an unintended conversation", async () => {
    const { backend, calls, wire } = fixture();
    const [space] = await backend.list();
    wire.help = "--profile --resume";

    await expect(backend.spawn(space)).rejects.toThrow("--session-id");
    await expect(backend.createWorktree(space, "new")).rejects.toThrow("--session-id");
    await expect(backend.resume(entry)).rejects.toThrow("session lease");

    expect((await backend.doctor()).join(" ")).toContain("spawn: requires omp --session-id");
    expect(calls.flat()).not.toContain("git");
    expect(calls.flat()).not.toContain("run");
    expect(calls.flat()).not.toContain("session");
  });

  test("revocation at the last launch boundary prevents every side effect", async () => {
    const { backend, calls } = fixture();
    const [space] = await backend.list();
    const refuse = () => { throw new Error("revoked"); };

    await expect(backend.spawn(space, refuse)).rejects.toThrow("revoked");
    await expect(backend.createWorkspace(root, refuse)).rejects.toThrow("revoked");
    await expect(backend.createWorktree(space, "branch", refuse)).rejects.toThrow("revoked");
    await expect(backend.resume(entry, refuse)).rejects.toThrow("revoked");

    expect(calls.flat()).not.toContain("run");
    expect(calls.flat()).not.toContain("space.new");
    expect(calls.flat()).not.toContain("worktree");
  });

  test("rejects OMP continuation redirects before opening a terminal", async () => {
    const { backend, calls } = fixture();
    const header = { type: "session", id: "another", continuationOf: entry.sessionId, cwd: root };
    writeFileSync(join(root, "2026-10-26T18-29-27-740Z_another.jsonl"), JSON.stringify(header, null, 2));

    await expect(backend.resume(entry)).rejects.toThrow("continuation");

    expect(calls.flat()).not.toContain("run");
  });

  test.each(["new", "incomplete"])("a %s continuation completed during lease lookup cancels launch", async (kind) => {
    const { run, calls } = fixture();
    const sibling = join(root, "2026-10-26T18-29-27-740Z_another.jsonl");
    if (kind === "incomplete") writeFileSync(sibling, "");
    const backend = coreBackend({
      env: { HC_TERMINAL_ID: "t7" },
      executable: () => "/bin/omp",
      run: async (bin, args, env) => {
        if (args.includes("lease")) {
          const header = { type: "session", id: "another", continuationOf: entry.sessionId, cwd: root };
          writeFileSync(sibling, JSON.stringify(header));
        }
        return run(bin, args, env);
      },
    });

    await expect(backend.resume(entry)).rejects.toThrow("continuation");

    expect(calls.flat()).not.toContain("run");
  });

  test("Git -C keeps trailing spaces and ignores the poller's repository", async () => {
    const { run, backend } = fixture();
    const [space] = await backend.list();
    const adapter = coreBackend({
      env: { HC_TERMINAL_ID: "t7", GIT_DIR: "/other", GIT_WORK_TREE: "/other" },
      executable: () => "/bin/omp",
      run: async (bin, args, env) => {
        if (bin !== "git") return run(bin, args, env);
        expect(env.GIT_DIR).toBeUndefined();
        expect(env.GIT_WORK_TREE).toBeUndefined();
        if (args.includes("rev-parse")) return `${root} \n`;
        expect(args[1]).toBe(`${root} `);
        throw new Error("worktree refused");
      },
    });

    await expect(adapter.createWorktree(space, "branch")).rejects.toThrow("worktree refused");
  });

  test("fails closed on missing, replaced, moved, leased or already launching sessions", async () => {
    const { backend, calls, wire } = fixture();
    await expect(backend.resume({ ...entry, core: undefined })).rejects.toThrow("Core endpoint");
    await expect(backend.resume({ ...entry, sessionFile: join(root, "gone") })).rejects.toThrow("missing");
    await expect(backend.resume({ ...entry, sessionId: "other" })).rejects.toThrow("identity");
    wire.lease.held = [entry.sessionId!];
    await expect(backend.resume(entry)).rejects.toThrow("ownership");
    wire.lease = { held: [], unknown: [entry.sessionId!] };
    await expect(backend.resume(entry)).rejects.toThrow("ownership");
    wire.lease.unknown = [];
    wire.recovering = true;
    await expect(backend.resume(entry)).rejects.toThrow("already running");
    writeFileSync(entry.sessionFile!, '\n{"type":"custom_message","customType":"session-transfer","details":{"kind":"departed","to":"away"}}\n', { flag: "a" });
    await expect(backend.resume(entry)).rejects.toThrow("identity");
    expect(calls.some((call) => call.includes("run"))).toBe(false);
  });
});
