import { classic } from "./herdr-classic";
import { coreBackend, isCoreWorker } from "./herdr-core";
import { resumeKey } from "./herdr-cli";
import type { ThreadEntry } from "./topics";

/** Placement is not conversation identity. A restart can replace both tab and terminal. */
export interface CorePlacement {
  terminalId: string;
  createdMs: number;
  tabId?: string;
  folder?: string;
  socket?: string;
  serverId: string;
  profile: string;
  /** Core's server environment need not be the one that launched omp. */
  profilePaths?: {
    home: string;
    configDir: string;
    agentDir?: string;
    xdgDataHome?: string;
    xdgStateHome?: string;
    xdgCacheHome?: string;
  };
}

export interface ControlSpace {
  workspaceId: string;
  label: string;
  ompCwds: string[];
  terminalIds: string[];
  status: string;
  ompCount: number;
  ompStatuses: string[];
  folder?: string;
  coreServerId?: string;
  sessions?: Array<Pick<ThreadEntry, "pid" | "sessionFile" | "sessionId"> & {
    terminalId: string;
    createdMs: number;
    status: string;
  }>;
}

export type CurrentSpace = Pick<ControlSpace, "workspaceId" | "label" | "terminalIds"> & {
  /** Core labels only: retain a previously confirmed App name and folder. */
  partial?: true;
  agentName?: string;
  core?: CorePlacement;
};

export interface HerdrBackend {
  kind: "classic" | "core" | "standalone";
  current(sessionFile?: string): Promise<CurrentSpace | undefined>;
  fallbackAgentName?(sessionFile: string): Promise<string | undefined>;
  list(): Promise<ControlSpace[]>;
  // Recheck the caller's authority after asynchronous discovery, immediately before mutation.
  spawn(space: ControlSpace, beforeLaunch?: () => void): Promise<{ paneId: string }>;
  createWorkspace(cwd: string, beforeLaunch?: () => void): Promise<{ paneId: string }>;
  createWorktree(space: ControlSpace, branch: string, beforeLaunch?: () => void): Promise<{ paneId: string }>;
  resume(entry: ThreadEntry, beforeLaunch?: () => void): Promise<{ paneId: string }>;
  doctor(daemonCoreId?: string): Promise<string[]>;
}

async function unavailable(): Promise<never> {
  throw new Error("Herdr control is unavailable outside a Herdr terminal; start omp in Herdr and restart the Telegram daemon");
}

const standalone: HerdrBackend = {
  kind: "standalone",
  current: async () => undefined,
  list: unavailable,
  spawn: unavailable,
  createWorkspace: unavailable,
  createWorktree: unavailable,
  resume: unavailable,
  doctor: async () => [
    "Herdr backend: standalone · no Core or Classic terminal context",
    "CLI / Core server / Herdr App: not used · list / spawn / resume: unavailable outside Herdr",
  ],
};

// Markers select the protocol, not authority. Core validates the endpoint and
// caller before use; a broken Core context must never fall through to Classic.
export function herdr(env: NodeJS.ProcessEnv = process.env): HerdrBackend {
  if (env.HC_TERMINAL_ID || env.HC_TERMINAL_SOCKET) return coreBackend({ env });
  return env.HERDR_ENV === "1" ? classic : standalone;
}

export function isWorkerProcess(argv = process.argv, env: NodeJS.ProcessEnv = process.env): boolean {
  // Classic awesome-worker and OMP workers also use an explicit overlay + prompt.
  const option = (name: string, value: RegExp) => argv.some((arg, index) =>
    arg === name ? value.test(argv[index + 1] ?? "") : arg.startsWith(`${name}=`) && value.test(arg.slice(name.length + 1)),
  );
  return (option("--config", /(?:^|\/)worker\.yml$/) &&
    option("--append-system-prompt", /(?:^|\/)(?:herdr-)?worker\.md$/)) || isCoreWorker(env);
}

/** OMP can follow a continuation or fork a moved session instead of opening the requested file. */
export function matchesResume(identity: Pick<ThreadEntry, "sessionFile" | "sessionId">): boolean {
  const expected = process.env.OMP_TELEGRAM_RESUME;
  return !expected || (!!identity.sessionFile && !!identity.sessionId && expected === resumeKey(identity.sessionFile, identity.sessionId));
}
