// Classic Herdr uses its workspace and pane CLI, not Core terminal addresses.
import { execFile } from "node:child_process";
import type { ControlSpace, HerdrBackend } from "./herdr";
import { checkLease, checkSessionFile, hasSessionLease, ompExecutable, resumeKey, runCli, validWorktreeBranch, workspaceDirectoryError } from "./herdr-cli";
import { listSessionStatuses, type SessionStatusSnapshot } from "./session-status";
import type { ThreadEntry } from "./topics";

export type RunHerdr = (args: readonly string[]) => Promise<string>;

interface WorkspaceWire {
  workspace_id?: unknown;
  label?: unknown;
  agent_status?: unknown;
}

interface PaneWire {
  workspace_id?: unknown;
  pane_id?: unknown;
  agent?: unknown;
  agent_status?: unknown;
  cwd?: unknown;
  terminal_id?: unknown;
  agent_session?: unknown;
}

interface AgentWire {
  name?: unknown;
  agent_session?: unknown;
}

function resultArray(raw: string, key: "workspaces" | "panes" | "agents"): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`herdr returned invalid JSON for ${key}`);
  }
  const result = (parsed as { result?: Record<string, unknown> } | null)?.result;
  const value = result?.[key];
  if (!Array.isArray(value)) throw new Error(`herdr response is missing result.${key}`);
  return value;
}

function resultCreatedTab(raw: string): { tabId: string; paneId: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("herdr returned invalid JSON for tab create");
  }
  const result = (parsed as { result?: { tab?: { tab_id?: unknown }; root_pane?: { pane_id?: unknown } } } | null)?.result;
  const tabId = result?.tab?.tab_id;
  const paneId = result?.root_pane?.pane_id;
  if (typeof tabId !== "string" || tabId.length === 0) {
    throw new Error("herdr tab create response is missing result.tab.tab_id");
  }
  if (typeof paneId !== "string" || paneId.length === 0) {
    throw new Error("herdr tab create response is missing result.root_pane.pane_id");
  }
  return { tabId, paneId };
}

export const runHerdr: RunHerdr = async (args) => {
  if (process.env.HERDR_ENV !== "1") throw new Error("herdr control is unavailable outside a herdr-managed pane");
  const bin = process.env.HERDR_BIN_PATH || "herdr";
  return await new Promise<string>((resolve, reject) => {
    execFile(bin, [...args], { encoding: "utf8", timeout: 15_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) {
        reject(new Error(err.code === "ENOENT" ? "herdr not found on PATH" : `herdr ${args[0]} ${args[1]} failed`));
        return;
      }
      resolve(stdout);
    });
  });
};

type Registration = Pick<SessionStatusSnapshot, "sessionFile" | "sessionId" | "classicPaneId">;

function paneSession(pane: PaneWire): string | undefined {
  const identity = (pane.agent_session as { value?: unknown } | undefined)?.value;
  return typeof identity === "string" ? identity : undefined;
}

function visiblePanes(panes: PaneWire[], registrations: readonly Registration[]): Set<PaneWire> {
  const byPane = new Map<string, Registration>();
  const legacy = new Set<string>();
  for (const item of registrations) {
    if (item.classicPaneId) byPane.set(item.classicPaneId, item);
    else {
      legacy.add(item.sessionId);
      if (item.sessionFile) legacy.add(item.sessionFile);
    }
  }

  const visible = new Set<PaneWire>();
  const unique = new Map<string, PaneWire | undefined>();
  for (const pane of panes) {
    if (pane.agent !== "omp") continue;
    const id = paneSession(pane);
    const item = typeof pane.pane_id === "string" ? byPane.get(pane.pane_id) : undefined;
    if (item && (!id || id === item.sessionFile || id === item.sessionId)) visible.add(pane);
    // Older registrations have no pane ID. Never attribute a second process
    // opening the same transcript to the one registered session.
    if (id && legacy.has(id)) unique.set(id, unique.has(id) ? undefined : pane);
  }
  for (const pane of unique.values()) if (pane) visible.add(pane);
  return visible;
}

/** Snapshot open herdr spaces, enriched with live omp counts and statuses. */
export async function listControlSpaces(
  run: RunHerdr = runHerdr,
  registrations?: readonly Registration[],
): Promise<ControlSpace[]> {
  const [workspaceRaw, paneRaw] = await Promise.all([run(["workspace", "list"]), run(["pane", "list"])]);
  const panes = resultArray(paneRaw, "panes") as PaneWire[];
  const visible = registrations && visiblePanes(panes, registrations);
  const ompByWorkspace = new Map<string, { statuses: string[]; cwds: string[] }>();
  const terminalsByWorkspace = new Map<string, string[]>();

  for (const pane of panes) {
    if (typeof pane.workspace_id !== "string") continue;
    if (typeof pane.terminal_id === "string") {
      const terminalIds = terminalsByWorkspace.get(pane.workspace_id) ?? [];
      terminalIds.push(pane.terminal_id);
      terminalsByWorkspace.set(pane.workspace_id, terminalIds);
    }
    if (pane.agent !== "omp" || (visible && !visible.has(pane))) continue;
    const session = ompByWorkspace.get(pane.workspace_id) ?? { statuses: [], cwds: [] };
    session.statuses.push(typeof pane.agent_status === "string" ? pane.agent_status : "unknown");
    if (typeof pane.cwd === "string") session.cwds.push(pane.cwd);
    ompByWorkspace.set(pane.workspace_id, session);
  }

  const spaces: ControlSpace[] = [];
  for (const item of resultArray(workspaceRaw, "workspaces") as WorkspaceWire[]) {
    if (typeof item.workspace_id !== "string" || typeof item.label !== "string") continue;
    const omp = ompByWorkspace.get(item.workspace_id) ?? { statuses: [], cwds: [] };
    spaces.push({
      workspaceId: item.workspace_id,
      label: item.label,
      ompCwds: omp.cwds,
      terminalIds: terminalsByWorkspace.get(item.workspace_id) ?? [],
      status: typeof item.agent_status === "string" ? item.agent_status : "unknown",
      ompCount: omp.statuses.length,
      ompStatuses: omp.statuses,
    });
  }

  return spaces.sort((a, b) => b.ompCount - a.ompCount || a.label.localeCompare(b.label));
}

/** Locate the herdr space that currently hosts one exact omp session file. */
export async function findSessionSpace(sessionFile: string, run: RunHerdr = runHerdr): Promise<ControlSpace | undefined> {
  const panes = resultArray(await run(["pane", "list"]), "panes") as PaneWire[];
  const pane = panes.find((candidate) => candidate.agent === "omp" && paneSession(candidate) === sessionFile);
  if (typeof pane?.workspace_id !== "string") return undefined;
  return (await listControlSpaces(run)).find((space) => space.workspaceId === pane.workspace_id);
}

/**
 * The herdr agent name bound to one exact omp session file.
 *
 * A pane's agent name is the identity an operator deliberately assigned to it
 * (`herdr agent start <name>` / `agent rename`) and it is one-to-one with the
 * session, which is exactly what a per-session topic represents. `pane list` does
 * not carry it; only `agent list` does.
 */
export async function agentNameForSession(
  sessionFile: string,
  run: RunHerdr = runHerdr,
): Promise<string | undefined> {
  const agents = resultArray(await run(["agent", "list"]), "agents") as AgentWire[];
  const hit = agents.find(
    (candidate) => (candidate.agent_session as { value?: unknown } | undefined)?.value === sessionFile,
  );
  return typeof hit?.name === "string" && hit.name.length > 0 ? hit.name : undefined;
}

type HerdrSpaceRef = Pick<ControlSpace, "workspaceId" | "label" | "terminalIds">;
const spawnCommand = "OMP_TELEGRAM_SPAWN=1 omp";

/** Revalidate a space snapshot, create an unfocused tab, and run one shell command. */
export async function spawnOmp(
  expected: HerdrSpaceRef,
  run: RunHerdr = runHerdr,
  command = spawnCommand,
): Promise<{ paneId: string }> {
  const current = await listControlSpaces(run);
  const space = current.find(
    (candidate) =>
      candidate.workspaceId === expected.workspaceId &&
      candidate.label === expected.label &&
      (expected.terminalIds.length === 0 ||
        candidate.terminalIds.length === 0 ||
        expected.terminalIds.some((terminalId) => candidate.terminalIds.includes(terminalId))),
  );
  if (!space) throw new Error("that herdr space changed or closed; run /spawn again");

  const created = resultCreatedTab(
    await run(["tab", "create", "--workspace", space.workspaceId, "--label", "omp", "--no-focus"]),
  );
  try {
    await run(["pane", "run", created.paneId, command]);
  } catch (err) {
    await run(["tab", "close", created.tabId]).catch(() => undefined);
    throw err;
  }
  return { paneId: created.paneId };
}

interface CreatedWorkspaceRefs {
  workspaceId?: string;
  paneId?: string;
}

function createdWorkspaceRefs(raw: string, operation: string): CreatedWorkspaceRefs {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`herdr returned invalid JSON for ${operation}`);
  }
  if (!parsed || typeof parsed !== "object" || !("result" in parsed) || !parsed.result || typeof parsed.result !== "object") {
    throw new Error(`herdr ${operation} response is missing result`);
  }
  const result = parsed.result;
  const workspace =
    "workspace" in result && result.workspace && typeof result.workspace === "object" ? result.workspace : undefined;
  const rootPane =
    "root_pane" in result && result.root_pane && typeof result.root_pane === "object" ? result.root_pane : undefined;
  const nestedWorkspaceId =
    workspace && "workspace_id" in workspace && typeof workspace.workspace_id === "string" ? workspace.workspace_id : undefined;
  const directWorkspaceId =
    "workspace_id" in result && typeof result.workspace_id === "string" ? result.workspace_id : undefined;
  const paneId = rootPane && "pane_id" in rootPane && typeof rootPane.pane_id === "string" ? rootPane.pane_id : undefined;
  return { workspaceId: nestedWorkspaceId ?? directWorkspaceId, paneId };
}

async function resolveCreatedPane(
  raw: string,
  operation: string,
  previousWorkspaceIds: ReadonlySet<string>,
  run: RunHerdr,
): Promise<string> {
  const refs = createdWorkspaceRefs(raw, operation);
  if (refs.paneId) return refs.paneId;
  let workspaceId = refs.workspaceId;
  if (!workspaceId) {
    for (const item of resultArray(await run(["workspace", "list"]), "workspaces")) {
      if (!item || typeof item !== "object" || !("workspace_id" in item) || typeof item.workspace_id !== "string") continue;
      if (!previousWorkspaceIds.has(item.workspace_id)) {
        if (workspaceId) throw new Error(`herdr ${operation} did not identify one new workspace`);
        workspaceId = item.workspace_id;
      }
    }
  }
  if (!workspaceId) throw new Error(`herdr ${operation} response did not identify the created workspace`);
  if (previousWorkspaceIds.has(workspaceId)) throw new Error(`herdr ${operation} returned an existing workspace`);
  const roots = (resultArray(await run(["pane", "list"]), "panes") as PaneWire[])
    .filter((pane) => pane.workspace_id === workspaceId);
  if (roots.length === 1 && typeof roots[0].pane_id === "string" && roots[0].pane_id) return roots[0].pane_id;
  throw new Error(`herdr ${operation} response did not identify the created root pane`);
}

/** Create a git worktree from a revalidated source space and start omp in it. */
export async function createWorktreeOmp(
  source: HerdrSpaceRef,
  branch: string,
  run: RunHerdr = runHerdr,
): Promise<{ paneId: string }> {
  if (!validWorktreeBranch(branch)) throw new Error("invalid worktree branch");
  const spaces = await listControlSpaces(run);
  const current = spaces.find(
    (candidate) =>
      candidate.workspaceId === source.workspaceId &&
      candidate.label === source.label &&
      (source.terminalIds.length === 0 ||
        candidate.terminalIds.length === 0 ||
        source.terminalIds.some((terminalId) => candidate.terminalIds.includes(terminalId))),
  );
  if (!current) throw new Error("that herdr space changed or closed; run /spawn new again");
  const raw = await run([
    "worktree",
    "create",
    "--workspace",
    current.workspaceId,
    "--branch",
    branch,
    "--no-focus",
    "--json",
  ]);
  const paneId = await resolveCreatedPane(raw, "worktree create", new Set(spaces.map((space) => space.workspaceId)), run);
  await run(["pane", "run", paneId, spawnCommand]);
  return { paneId };
}

/** Create a herdr workspace rooted at one local directory and start omp in it. */
export async function createWorkspaceOmp(cwd: string, run: RunHerdr = runHerdr): Promise<{ paneId: string }> {
  const invalid = workspaceDirectoryError(cwd);
  if (invalid) throw new Error(invalid);
  const spaces = await listControlSpaces(run);
  const raw = await run(["workspace", "create", "--cwd", cwd, "--no-focus"]);
  const paneId = await resolveCreatedPane(raw, "workspace create", new Set(spaces.map((space) => space.workspaceId)), run);
  await run(["pane", "run", paneId, spawnCommand]);
  return { paneId };
}

/** Single-quote one local value for herdr's shell-command interface. */
function shellArg(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

/** Restart the exact omp conversation previously attached to a stale topic. */
export async function resumeOmp(entry: ThreadEntry, bin: string, run: RunHerdr = runHerdr): Promise<{ paneId: string }> {
  const resume = entry.sessionFile;
  if (!resume || !entry.sessionId || !entry.profile) throw new Error("this topic has no saved omp session identity or profile; resume locally once");
  if (!entry.workspaceId || !entry.workspaceLabel || !entry.workspaceTerminalIds) {
    throw new Error("this topic has no saved herdr space identity");
  }
  const command = `OMP_TELEGRAM_RESUME=${resumeKey(resume, entry.sessionId)} ${shellArg(bin)} --profile ${shellArg(entry.profile)} --cwd ${shellArg(entry.cwd)} --resume ${shellArg(resume)}`;
  return spawnOmp(
    {
      workspaceId: entry.workspaceId,
      label: entry.workspaceLabel,
      terminalIds: entry.workspaceTerminalIds,
    },
    run,
    command,
  );
}


function guarded(beforeLaunch?: () => void): RunHerdr {
  return (args) => {
    if (args[1] === "create" || args[1] === "run") beforeLaunch?.();
    return runHerdr(args);
  };
}

export const classic: HerdrBackend = {
  kind: "classic",
  list: () => listControlSpaces(runHerdr, listSessionStatuses().filter((status) => !status.core)),
  spawn: (space, guard) => spawnOmp(space, guarded(guard)),
  createWorkspace: (cwd, guard) => createWorkspaceOmp(cwd, guarded(guard)),
  createWorktree: (space, branch, guard) => createWorktreeOmp(space, branch, guarded(guard)),
  async resume(entry, beforeLaunch) {
    if (entry.core) throw new Error("This session belongs to Herdr Core; restart the Telegram daemon from Core.");
    const { sessionFile, sessionId, profile } = entry;
    if (!sessionFile || !sessionId || !profile) throw new Error("Missing exact saved session or profile; resume locally once");
    const unchanged = await checkSessionFile(sessionFile, sessionId, entry.cwd);
    const bin = ompExecutable(process.env);
    if (await hasSessionLease(bin, process.env, runCli)) {
      await checkLease(bin, process.env, runCli, profile, sessionId);
    }
    if (await findSessionSpace(sessionFile)) throw new Error("This omp session is already running");
    return resumeOmp(entry, bin, guarded(() => {
      unchanged();
      beforeLaunch?.();
    }));
  },
  fallbackAgentName: (file) => agentNameForSession(file),
  async current(sessionFile) {
    const workspaceId = process.env.HERDR_WORKSPACE_ID;
    const space = (sessionFile ? await findSessionSpace(sessionFile) : undefined) ??
      (workspaceId ? (await listControlSpaces()).find((item) => item.workspaceId === workspaceId) : undefined);
    if (!space) return undefined;
    const agentName = sessionFile ? await agentNameForSession(sessionFile).catch(() => undefined) : undefined;
    return { ...space, agentName };
  },
  async doctor() {
    const lines = ["Herdr backend: classic · Core server / Herdr App: not used"];
    try {
      const spaces = await listControlSpaces();
      lines.push(`Herdr CLI: available · ${spaces.length} spaces · terminal: ${process.env.HERDR_PANE_ID ? "present" : "unknown"}`,
        "list: available · spawn: available · resume: requires saved session and space");
    } catch (error) {
      lines.push(`Herdr CLI: ${error instanceof Error ? error.message : "unavailable"} · list / spawn / resume: unavailable`);
    }
    return lines;
  },
};
