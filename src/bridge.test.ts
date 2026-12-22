import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultAccess, loadAccess, saveAccess, statePath } from "./access";
import { type Logger, type TgMessage, TgError } from "./api";
import { type BridgeHost, BOT_COMMANDS, PUBLIC_BOT_COMMANDS, cleanupPreviewLine, handleUpdate, parseCleanupArgs, recoverPendingResumes, selectCleanupTargets, syncBotCommands } from "./bridge";
import { type TelegramCall, SpawnController } from "./control";
import { herdr } from "./herdr";
import { TelegramPromptController } from "./prompts";
import { REATTACH_MS, reserveResume, resumeKey } from "./resume-lock";
import { sessionCardCallbackId } from "./session-status";
import { DM_ROUTE_KEY, ROUTED_TTL_MS, type ThreadEntry, claimDmOwner, claimThread, classifyStale, loadRegistry, saveRegistry, watchRoute, writeRouted } from "./topics";
import { handleSessionRename } from "./session-rename";

const inherited = new Map<string, string>();
let dir: string;
let calls: Array<{ method: string; payload: Record<string, unknown> }>;

const log: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!/^(HC_|HERDR_|OMP_TELEGRAM)/.test(key)) continue;
    inherited.set(key, process.env[key]!);
    delete process.env[key];
  }
  dir = mkdtempSync(join(tmpdir(), "omp-tg-bridge-"));
  process.env.OMP_TELEGRAM_STATE_DIR = dir;
  calls = [];
  saveAccess({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "42", controlThreadId: 99 });
});

afterEach(() => {
  delete process.env.OMP_TELEGRAM_STATE_DIR;
  for (const [key, value] of inherited) process.env[key] = value;
  inherited.clear();
  rmSync(dir, { recursive: true, force: true });
});

function makeHost(overrides: Partial<BridgeHost> = {}): BridgeHost {
  const callTelegram: TelegramCall = async <T>(method: string, payload: Record<string, unknown>): Promise<T> => {
    calls.push({ method, payload });
    return undefined!;
  };
  return {
    isDaemon: true,
    backend: herdr(),
    selfPid: process.pid + 1000,
    token: () => "token",
    botUsername: () => "omp_bot",
    botHasTopics: () => true,
    botAllowsUserTopics: () => false,
    ownThreadId: () => undefined,
    callTelegram,
    warn: () => {},
    log,
    spawnController: new SpawnController({ getAccess: () => defaultAccess(), callTelegram, warn: () => {} }),
    promptController: new TelegramPromptController({ callTelegram, authorize: () => false }),
    ...overrides,
  };
}

function message(text: string, topic?: number): TgMessage {
  return {
    message_id: topic ?? 1,
    date: 1,
    from: { id: 42 },
    chat: { id: 42, type: "private" },
    text,
    ...(topic == null ? {} : { is_topic_message: true, message_thread_id: topic }),
  };
}

type InlineButton = { text: string; callback_data: string };
/** Read the inline keyboard the bridge attached to a captured sendMessage payload. */
function keyboardOf(call: { payload: Record<string, unknown> } | undefined): InlineButton[][] {
  const markup = call?.payload.reply_markup;
  if (!markup || typeof markup !== "object" || !("inline_keyboard" in markup)) throw new Error("payload has no inline keyboard");
  const rows = markup.inline_keyboard; // unknown after the `in` narrow
  return rows as InlineButton[][]; // known Bot API shape in these tests
}

describe("/rename", () => {
  let name: string | undefined;
  let renamed: string[];
  let syncChecks: number;

  beforeEach(() => {
    name = "Current session";
    renamed = [];
    syncChecks = 0;
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: { "7": { pid: process.pid, cwd: "/project", name: "project", claimedAt: 1 } },
    });
  });

  function renameHost(): BridgeHost {
    return makeHost({
      isDaemon: false,
      selfPid: process.pid,
      ownThreadId: () => 7,
      handleSessionCommand: async (msg, parsed) => {
        if (parsed.name !== "rename") return false;
        await handleSessionRename(msg, parsed.args, {
          access: loadAccess(),
          ownThreadId: 7,
          hasContext: true,
          getSessionName: () => name,
          setSessionName: (value) => { name = value; renamed.push(value); },
          syncTopicName: () => { syncChecks++; },
          reply: async (text) => { calls.push({ method: "sendMessage", payload: { text } }); },
        });
        return true;
      },
    });
  }

  test("the paired owner renames its session, preserving the full normalized name", async () => {
    saveAccess({ ...loadAccess(), topicsNames: "session" });
    const fullName = "a".repeat(40) + " new name";
    await handleUpdate(renameHost(), { update_id: 1, message: message(`/rename  ${fullName.replace(/ /g, "  ")}  `, 7) });
    expect(renamed).toEqual([fullName]);
    expect(syncChecks).toBe(1);
    expect(calls.at(-1)?.payload.text).toBe(`Session renamed: ${fullName}`);
  });

  test("bare /rename shows the current name and usage without mutation", async () => {
    await handleUpdate(renameHost(), { update_id: 2, message: message("/rename", 7) });
    expect(calls.at(-1)?.payload.text).toBe("Current session name: Current session\nUsage: /rename <name>");
    expect(renamed).toEqual([]);
    expect(syncChecks).toBe(0);
  });

  test("a non-owner cannot rename or obtain the session name", async () => {
    await handleUpdate(renameHost(), { update_id: 3, message: { ...message("/rename hacked", 7), from: { id: 99 } } });
    expect(renamed).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("the control topic and untopiced DM show usage only", async () => {
    for (const topic of [99, undefined]) {
      await handleUpdate(renameHost(), { update_id: 4, message: message("/rename wrong", topic) });
      expect(calls.at(-1)?.payload.text).toBe("Use /rename <name> inside a live omp session topic.");
    }
    expect(renamed).toEqual([]);
    expect(syncChecks).toBe(0);
  });

  test("an unowned topic shows usage only", async () => {
    await handleUpdate(renameHost(), { update_id: 5, message: message("/rename wrong", 8) });
    expect(calls.at(-1)?.payload.text).toBe("Use /rename <name> inside a live omp session topic.");
    expect(renamed).toEqual([]);
  });

  test("a resumable dead topic shows usage instead of starting the session", async () => {
    const registry = loadRegistry();
    registry.threads["8"] = {
      pid: 2_000_000_000,
      cwd: "/tmp/project",
      name: "project",
      claimedAt: 1,
      sessionFile: "/tmp/session.jsonl",
      workspaceId: "workspace-1",
      workspaceLabel: "project",
      workspaceTerminalIds: ["pane-1"],
    };
    saveRegistry(registry);
    const resumed: number[] = [];
    await handleUpdate(makeHost({ resumeTopic: async (_msg, threadId) => void resumed.push(threadId) }), {
      update_id: 10,
      message: message("/rename wrong", 8),
    });
    expect(resumed).toEqual([]);
    expect(calls.at(-1)?.payload.text).toBe("Use /rename <name> inside a live omp session topic.");
  });

  test("accepts the @botname suffix", async () => {
    await handleUpdate(renameHost(), { update_id: 6, message: message("/rename@omp_bot New name", 7) });
    expect(renamed).toEqual(["New name"]);
  });

  test("space mode still renames the session and explains how to follow session names", async () => {
    saveAccess({ ...loadAccess(), topicsNames: "space" });
    await handleUpdate(renameHost(), { update_id: 8, message: message("/rename New name", 7) });
    expect(renamed).toEqual(["New name"]);
    expect(calls.at(-1)?.payload.text).toBe("Session renamed: New name\nTopic keeps the space name. Use /telegram topics names session to follow session names.");
    expect(loadRegistry().threads["7"].name).toBe("project");
  });

  test("a daemon forwards /rename unchanged to the live owning session", async () => {
    const msg = message("/rename@omp_bot New name", 7);
    await handleUpdate(makeHost(), { update_id: 9, message: msg });
    const delivered = Promise.withResolvers<TgMessage>();
    const stop = watchRoute(7, (routed) => { delivered.resolve(routed); }, log);
    try {
      expect((await delivered.promise).text).toBe(msg.text);
      expect(calls).toEqual([]);
    } finally {
      stop();
    }
  });
});

describe("exact stale-topic resume", () => {
  const saved: ThreadEntry = {
    pid: 0,
    cwd: "/project",
    claimedAt: 123,
    name: "work",
    sessionId: "before",
    sessionFile: "/project/saved.jsonl",
    workspaceId: "workspace-1",
    core: { terminalId: "terminal-1", createdMs: 456 },
  };

  beforeEach(() => {
    claimThread("42", 8, saved);
  });

  test.each(["topic", "dm"] as const)("one-off enablement delivers a live %s without allowing stale launch", async (route) => {
    saveAccess({ ...loadAccess(), enabled: false });
    const live = { ...saved, pid: process.pid, sessionFile: "/live.jsonl" };
    if (route === "topic") claimThread("42", 7, live);
    else claimDmOwner(live);
    const received: string[] = [];
    let launches = 0;
    const host = makeHost({
      isDaemon: false,
      selfPid: process.pid,
      sessionIdentity: () => live,
      resumeTopic: async () => { launches++; },
      deliverLocal: async (msg) => { received.push(msg.text!); },
    });
    await handleUpdate(host, { update_id: 1, message: message("live", route === "topic" ? 7 : undefined) });
    await handleUpdate(host, { update_id: 2, message: message("stale", 8) });
    const delivered = Promise.withResolvers<void>();
    const stop = watchRoute(route === "topic" ? 7 : DM_ROUTE_KEY,
      (msg) => handleUpdate(host, { update_id: 1, message: msg }, { routed: true }),
      log, undefined, (_msg, state) => { if (state === "accepted") delivered.resolve(); });
    try {
      expect(received).toEqual(["live"]);
      expect(launches).toBe(0);
      expect(existsSync(statePath("route", "8"))).toBe(false);
      await delivered.promise;
    } finally {
      stop();
    }
  });

  function orphan(turn: TgMessage, launchingAt?: number, target = saved): void {
    const key = resumeKey(saved);
    const lease = reserveResume(key, { chatId: "42", threadId: 8 }, {
      publish: (intent) => writeRouted(8, turn, target, intent),
    });
    if (lease.kind !== "reserved") throw new Error("expected an unoccupied resume reservation");
    const record = JSON.parse(readFileSync(key, "utf8"));
    writeFileSync(key, JSON.stringify({ ...record, pid: 2_000_000_000, launchingAt }));
  }

  test("a poller exiting immediately after publication leaves intent for its own envelope, not earlier backlog", async () => {
    writeRouted(8, { ...message("earlier backlog", 8), message_id: 7 });
    const child = Bun.spawn([process.execPath, "-e", `
      import { reserveResume, resumeKey } from ${JSON.stringify(join(import.meta.dirname, "resume-lock.ts"))};
      import { writeRouted } from ${JSON.stringify(join(import.meta.dirname, "topics.ts"))};
      const saved = ${JSON.stringify(saved)};
      const attempt = reserveResume(resumeKey(saved), { chatId: '42', threadId: 8 }, {
        publish: intent => writeRouted(8, ${JSON.stringify(message("only this turn", 8))}, saved, intent),
      });
      process.exit(attempt.kind === 'reserved' ? 9 : 1);
    `], { env: { OMP_TELEGRAM_STATE_DIR: dir } });
    expect(await child.exited).toBe(9);
    expect(readFileSync(resumeKey(saved), "utf8")).not.toContain("only this turn");
    const started: string[] = [];
    const next = makeHost({ resumeTopic: async (msg) => { started.push(msg.text!); } });
    recoverPendingResumes(next, () => true);
    await Promise.resolve();
    await handleUpdate(next, { update_id: 10, message: message("only this turn", 8) });
    expect(started).toEqual(["only this turn"]);
  });

  test("an empty interrupted intent cannot authorize an unrelated queue but allows a redelivered update", async () => {
    const original = message("interrupted", 8);
    orphan(original);
    const spool = statePath("route", "8");
    rmSync(join(spool, readdirSync(spool)[0]));
    writeRouted(8, { ...message("other turn", 8), message_id: 9 });
    const started: string[] = [];
    const next = makeHost({ resumeTopic: async (msg) => { started.push(msg.text!); } });
    recoverPendingResumes(next, () => true);
    expect(started).toEqual([]);
    await handleUpdate(next, { update_id: 1, message: original });
    expect(started).toEqual(["interrupted"]);
  });

  test("a handoff during the delivery report leaves publication to the new epoch", async () => {
    let polling = true;
    const started: string[] = [];
    const first = makeHost({
      reportDelivery: async (_msg, state) => { if (state === "queued") polling = false; },
      resumeTopic: async () => { started.push("old"); },
    });
    recoverPendingResumes(first, () => polling);
    const update = { update_id: 1, message: message("continue", 8) };
    await handleUpdate(first, update);
    expect(existsSync(statePath("route", "8"))).toBe(false);
    expect(existsSync(resumeKey(saved))).toBe(false);
    const next = makeHost({ resumeTopic: async () => { started.push("new"); } });
    recoverPendingResumes(next, () => true);
    await handleUpdate(next, update);
    expect(started).toEqual(["new"]);
  });

  test("a fresh poller resumes a crashed launch once, without another Telegram update", async () => {
    orphan(message("recover me", 8), Date.now() - REATTACH_MS - 1);
    const starts: string[] = [];
    const host = makeHost({ resumeTopic: async (msg) => { starts.push(msg.text!); } });
    recoverPendingResumes(host, () => true);
    recoverPendingResumes(host, () => true);
    await Promise.resolve();
    recoverPendingResumes(host, () => true);
    expect(starts).toEqual(["recover me"]);
    claimThread("42", 8, { ...saved, pid: process.pid, sessionId: "after" });
    const delivered: string[] = [];
    watchRoute(8, (msg) => { delivered.push(msg.text!); })();
    expect(delivered).toEqual(["recover me"]);
  });

  test("a fresh turn can retry while the previous refusal is still being reported, but replay cannot", async () => {
    const reporting = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let starts = 0;
    const host = makeHost({
      resumeTopic: async () => {
        if (++starts === 1) throw new Error("refused");
      },
      callTelegram: async <T>() => {
        reporting.resolve();
        await finish.promise;
        return undefined as T;
      },
    });
    await handleUpdate(host, { update_id: 1, message: message("do not replay", 8) });
    await reporting.promise;
    try {
      expect(existsSync(resumeKey(saved))).toBe(false);
      recoverPendingResumes(host, () => true);
      await handleUpdate(host, { update_id: 1, message: message("do not replay", 8) });
      expect(starts).toBe(1);
      await handleUpdate(host, { update_id: 2, message: { ...message("fixed, retry", 8), message_id: 9 } });
      expect(starts).toBe(2);
    } finally {
      finish.resolve();
    }
  });

  test("losing the poll lock during the startup grace period leaves recovery to the next poller", async () => {
    const now = Date.now();
    setSystemTime(new Date(now));
    try {
      orphan(message("interrupted", 8), now - REATTACH_MS + 5);
      const checked = Promise.withResolvers<void>();
      let polling = true;
      let starts = 0;
      const host = makeHost({ resumeTopic: async () => { starts++; } });
      recoverPendingResumes(host, () => {
        if (!polling) checked.resolve();
        return polling;
      });
      polling = false;
      setSystemTime(new Date(now + 100));
      await checked.promise;
      expect(starts).toBe(0);
      recoverPendingResumes(host, () => true);
      await Promise.resolve();
      expect(starts).toBe(1);
    } finally {
      setSystemTime();
    }
  });

  test.each([
    "bare", "active", "disabled", "unpaired", "group", "live", "foreign", "different file", "wrong thread",
    "wrong chat", "control", "command", "expired", "failed", "inflight", "uncertain", "claimed", "retried", "accepted",
  ])("restart ignores an ineligible %s queue", (reason) => {
    const turn = message(reason === "command" ? "/model" : "private", 8);
    if (reason === "foreign") turn.from = { id: 43 };
    if (reason === "wrong thread") turn.message_thread_id = 9;
    if (reason === "wrong chat") turn.chat.id = 43;
    if (reason === "group") turn.chat = { id: -100, type: "supergroup" };
    const target = reason === "different file" ? { ...saved, sessionFile: "/project/other.jsonl" } : saved;
    if (reason === "bare") writeRouted(8, turn, target);
    else if (reason === "active") {
      reserveResume(resumeKey(saved), { chatId: "42", threadId: 8 }, {
        publish: (intent) => writeRouted(8, turn, target, intent),
      });
    } else orphan(turn, undefined, target);
    if (reason === "disabled") saveAccess({ ...loadAccess(), enabled: false });
    if (reason === "unpaired") saveAccess({ ...loadAccess(), allowFrom: [] });
    if (reason === "control") saveAccess({ ...loadAccess(), controlThreadId: 8 });
    if (reason === "live") claimThread("42", 8, { ...saved, pid: process.pid });
    const spool = statePath("route", "8");
    const file = join(spool, readdirSync(spool)[0]);
    const payload = JSON.parse(readFileSync(file, "utf8"));
    if (reason === "expired") payload.createdAt = Date.now() - ROUTED_TTL_MS - 10;
    if (reason === "retried") payload.attempts = 1;
    if (["failed", "inflight", "uncertain", "claimed"].includes(reason)) payload.state = reason;
    if (reason === "accepted") {
      writeFileSync(statePath("route", "8.accepted.json"), JSON.stringify({
        version: 1, entries: [{ identity: payload.identity, acceptedAt: Date.now() }],
      }));
    }
    writeFileSync(file, JSON.stringify(payload));
    let starts = 0;
    recoverPendingResumes(makeHost({ resumeTopic: async () => { starts++; } }), () => true);
    expect(starts).toBe(0);
    if (["different file", "wrong chat", "wrong thread", "foreign", "group", "control"].includes(reason)) {
      claimThread("42", 8, { ...saved, pid: process.pid });
      const leaked: number[] = [];
      watchRoute(8, (msg) => { leaked.push(msg.message_id); })();
      expect(leaked).toEqual([]);
    }
  });

  test.each(["same file", "id only"])("two stale claims with %s cannot launch an ambiguous conversation", async (kind) => {
    const duplicate = kind === "same file" ? { ...saved, sessionId: "other" } : {
      ...saved, core: undefined, sessionFile: undefined, workspaceLabel: "classic", workspaceTerminalIds: ["one"],
    };
    claimThread("42", 9, duplicate);
    let starts = 0;
    const host = makeHost({ resumeTopic: async () => { starts++; } });
    await Promise.all([8, 9].map((id) => handleUpdate(host, { update_id: id, message: message("continue", id) })));
    expect(starts).toBe(0);
    expect(calls.some(({ payload }) => String(payload.text).includes("multiple topics"))).toBe(true);
  });

  test("a replay of a previously accepted id cannot start a stale session, even with other queued turns", async () => {
    const accepted = message("already submitted", 8);
    claimThread("42", 8, { ...saved, pid: process.pid });
    writeRouted(8, accepted);
    const delivered: string[] = [];
    watchRoute(8, (msg) => { delivered.push(msg.text!); })();
    expect(delivered).toEqual(["already submitted"]);
    claimThread("42", 8, saved);
    writeRouted(8, { ...message("other turn", 8), message_id: 22 });
    let starts = 0;
    await handleUpdate(makeHost({ resumeTopic: async () => { starts++; } }), { update_id: 2, message: accepted });
    expect(starts).toBe(0);
    expect(existsSync(resumeKey(saved))).toBe(false);
  });

  test("service updates and locations cannot launch omp; a captionless photo can", async () => {
    const starts: number[] = [];
    const host = makeHost({ resumeTopic: async (msg) => { starts.push(msg.message_id); } });
    const empty = { ...message("", 8), text: undefined };
    const unsupported = [
      { ...empty, forum_topic_edited: { name: "renamed" } },
      { ...empty, message_id: 9, location: { latitude: 0, longitude: 0 } },
      { ...empty, message_id: 10, text: "  " },
    ];
    for (const msg of unsupported) await handleUpdate(host, { update_id: msg.message_id, message: msg });
    expect(existsSync(statePath("route", "8"))).toBe(false);
    await handleUpdate(host, { update_id: 11, message: {
      ...empty, message_id: 11, photo: [{ file_id: "photo", file_unique_id: "photo", width: 10, height: 10 }],
    } });
    expect(starts).toEqual([11]);
  });

  test("a routed omp slash prompt cannot be overtaken by ordinary text during asynchronous command checks", async () => {
    const live = { ...saved, pid: process.pid };
    claimThread("42", 8, live);
    writeRouted(8, message("/review", 8));
    writeRouted(8, { ...message("the diff", 8), message_id: 9 });
    const submitted: string[] = [];
    const host = makeHost({
      isDaemon: false,
      selfPid: process.pid,
      sessionIdentity: () => live,
      handleSessionCommand: async () => false,
      deliverLocal: async (turn) => { submitted.push(turn.text!); },
    });
    let count = 0;
    const settled = Promise.withResolvers<void>();
    const stop = watchRoute(8, (turn) => handleUpdate(host, { update_id: turn.message_id, message: turn }, { routed: true }),
      log, undefined, (_msg, state) => { if (state === "accepted" && ++count === 2) settled.resolve(); });
    try {
      await settled.promise;
      expect(submitted).toEqual(["/review", "the diff"]);
    } finally {
      stop();
    }
  });

  test.each(["access", "claim", "duplicate", "queue", "second guard"])(
    "the backend guard rejects changed %s after asynchronous preflight",
    async (change) => {
      const completed = Promise.withResolvers<void>();
      let starts = 0;
      let firstGuard = false;
      const backend = spyOn(herdr(), "resume").mockImplementation(async (_entry, beforeLaunch) => {
        try {
          await Promise.resolve();
          if (change === "second guard") {
            beforeLaunch!();
            firstGuard = true;
          }
          if (change === "access" || change === "second guard") saveAccess({ ...loadAccess(), allowFrom: [] });
          if (change === "claim") claimThread("42", 8, { ...saved, workspaceId: "moved" });
          if (change === "duplicate") claimThread("42", 9, saved);
          if (change === "queue") {
            const spool = statePath("route", "8");
            rmSync(join(spool, readdirSync(spool)[0]));
            writeRouted(8, { ...message("unrelated", 8), message_id: 10 });
          }
          beforeLaunch!();
          starts++;
          throw new Error("unexpected launch");
        } finally {
          completed.resolve();
        }
      });
      try {
        await handleUpdate(makeHost(), { update_id: 1, message: message("original", 8) });
        await completed.promise;
        await Promise.resolve();
        expect(firstGuard).toBe(change === "second guard");
        expect(starts).toBe(0);
      } finally {
        backend.mockRestore();
      }
    },
  );

  test.each(["before", "after"])("a session poller can recover %s a stopped live poller's preflight settles", async (when) => {
    let polling = true;
    const old = makeHost();
    recoverPendingResumes(old, () => polling);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const starts: string[] = [];
    const backend = spyOn(herdr(), "resume").mockImplementation(async (_entry, beforeLaunch) => {
      entered.resolve();
      await finish.promise;
      try {
        beforeLaunch!();
        starts.push("old");
        throw new Error("stale epoch launched");
      } finally {
        done.resolve();
      }
    });
    const next = makeHost({ isDaemon: false, resumeTopic: async () => { starts.push("new"); } });
    try {
      await handleUpdate(old, { update_id: 1, message: message("continue", 8) });
      await entered.promise;
      expect(JSON.parse(readFileSync(resumeKey(saved), "utf8")).launchingAt).toBeUndefined();
      recoverPendingResumes(next, () => true);
      expect(starts).toEqual([]);
      polling = false;
      if (when === "before") recoverPendingResumes(next, () => true);
      finish.resolve();
      await done.promise;
      await Promise.resolve();
      if (when === "after") recoverPendingResumes(next, () => true);
      await Promise.resolve();
      expect(starts).toEqual(["new"]);
    } finally {
      finish.resolve();
      backend.mockRestore();
    }
  });

  test("out-of-order reports still publish an album in order, once, to the exact reattached file", async () => {
    const secondQueued = Promise.withResolvers<void>();
    const resumed: number[] = [];
    const poller = makeHost({
      reportDelivery: async (msg, state) => {
        if (state !== "queued") return;
        if (msg.message_id === 10) await secondQueued.promise;
        else secondQueued.resolve();
      },
      resumeTopic: async (msg) => { resumed.push(msg.message_id); },
    });
    await Promise.all([10, 11].map((id) => handleUpdate(poller, {
      update_id: id,
      message: { ...message(`part ${id}`, 8), message_id: id, media_group_id: "album" },
    })));
    expect(resumed).toEqual([10]);

    const started: number[] = [];
    claimThread("42", 8, { ...saved, pid: process.pid, sessionFile: "/project/replacement.jsonl" });
    watchRoute(8, (msg) => { started.push(msg.message_id); })();
    expect(started).toEqual([]);

    const reattached = { ...saved, pid: process.pid, sessionId: "after" };
    claimThread("42", 8, reattached);
    const batch = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const owner = makeHost({
      isDaemon: false,
      selfPid: process.pid,
      sessionIdentity: () => reattached,
      deliverLocal: async (msg) => {
        started.push(msg.message_id);
        await batch.promise;
      },
    });
    let accepted = 0;
    const stop = watchRoute(8, (msg) => handleUpdate(owner, { update_id: msg.message_id, message: msg }, { routed: true }),
      log, undefined, (_msg, state) => {
        if (state === "accepted" && ++accepted === 2) settled.resolve();
      });
    try {
      expect(started).toEqual([10, 11]);
      batch.resolve();
      await settled.promise;
    } finally {
      stop();
    }
  });

  test("a second poller queues its own turn without launching the same conversation", async () => {
    const release = Promise.withResolvers<void>();
    let launches = 0;
    const host = makeHost({ resumeTopic: async () => { launches++; await release.promise; } });
    await handleUpdate(host, { update_id: 1, message: message("first", 8) });
    try {
      const child = Bun.spawn([process.execPath, "-e", `
        import { handleUpdate } from ${JSON.stringify(join(import.meta.dirname, "bridge.ts"))};
        let launches = 0;
        await handleUpdate({
          isDaemon: true, selfPid: process.pid, botUsername: () => 'test',
          warn: () => process.exit(2), promptController: { handleMessage: async () => false },
          resumeTopic: async () => { launches++; },
          callTelegram: async () => process.exit(3),
        }, { update_id: 2, message: ${JSON.stringify({ ...message("second", 8), message_id: 9 })} });
        if (launches) process.exit(4);
      `], { env: { OMP_TELEGRAM_STATE_DIR: dir } });
      expect(await child.exited).toBe(0);
      expect(launches).toBe(1);
      claimThread("42", 8, { ...saved, pid: process.pid });
      const received: string[] = [];
      watchRoute(8, (msg) => { received.push(msg.text!); })();
      expect(received).toEqual(["first", "second"]);
    } finally {
      release.resolve();
    }
  });

  test.each(["disabled", "unpaired", "host", "control", "conversation", "placement", "reattached"] as const)(
    "revalidates %s changes after asynchronous delivery reports",
    async (change) => {
      const launches: number[] = [];
      const host = makeHost({
        resumeTopic: async (_msg, id) => { launches.push(id); },
        reportDelivery: async (_msg, state) => {
          if (state !== "queued") return;
          switch (change) {
            case "disabled": saveAccess({ ...loadAccess(), dmPolicy: "disabled" }); break;
            case "unpaired": saveAccess({ ...loadAccess(), allowFrom: ["43"] }); break;
            case "host": saveAccess({ ...loadAccess(), topicsChat: "43" }); break;
            case "control": saveAccess({ ...loadAccess(), controlThreadId: 8 }); break;
            case "conversation": claimThread("42", 8, { ...saved, sessionFile: "/other.jsonl" }); break;
            case "placement": claimThread("42", 8, { ...saved, workspaceId: "another" }); break;
            case "reattached": claimThread("42", 8, { ...saved, pid: process.pid }); break;
          }
        },
      });
      await handleUpdate(host, { update_id: 1, message: message("continue", 8) });
      expect(launches).toEqual([]);
      if (["disabled", "unpaired", "host", "control"].includes(change)) {
        expect(existsSync(statePath("route", "8"))).toBe(false);
      }
      if (change === "reattached") {
        const delivered: string[] = [];
        watchRoute(8, (msg) => { delivered.push(msg.text!); })();
        expect(delivered).toEqual(["continue"]);
      }
    },
  );

  test("a turn acknowledged as the topic owner exits still starts exact recovery", async () => {
    const live = { ...saved, pid: process.pid };
    claimThread("42", 8, live);
    const launches: ThreadEntry[] = [];
    const host = makeHost({
      reportDelivery: async (_msg, state) => {
        if (state === "queued") claimThread("42", 8, saved);
      },
      resumeTopic: async (_msg, _id, target) => { launches.push(target); },
    });

    await handleUpdate(host, { update_id: 1, message: message("continue", 8) });

    expect(launches).toEqual([saved]);
    claimThread("42", 8, live);
    const received: string[] = [];
    watchRoute(8, (msg) => { received.push(msg.text!); })();
    expect(received).toEqual(["continue"]);
  });

  test("a closing topic is neither routable nor eligible for resume until cleanup finishes", async () => {
    claimThread("42", 8, { ...saved, tidyingPid: process.pid });
    let launched = false;

    await handleUpdate(makeHost({ resumeTopic: async () => { launched = true; } }), { update_id: 1, message: message("continue", 8) });

    expect(launched).toBe(false);
    expect(existsSync(statePath("route", "8"))).toBe(false);
    expect(calls.at(-1)?.payload.text).toContain("No live omp session");
  });

  test.each(["topic", "dm"] as const)("a live %s claim on the same saved file wins over stale resume", async (route) => {
    const other = { ...saved, sessionId: "changed", pid: process.pid };
    if (route === "topic") claimThread("42", 9, other);
    else claimDmOwner(other);
    let launches = 0;
    await handleUpdate(makeHost({ resumeTopic: async () => { launches++; } }), { update_id: 1, message: message("continue", 8) });
    expect(launches).toBe(0);
    expect(calls.at(-1)?.payload.text).toContain("already running");
  });

  test("neither controls, an edited control, foreign senders, nor a configured group can launch omp", async () => {
    let launches = 0;
    const host = makeHost({ resumeTopic: async () => { launches++; } });
    for (const command of ["/stop", "/compact", "/model", "/thinking", "/session", "/retry", "/rename@omp_bot new", "/cancel"]) {
      await handleUpdate(host, { update_id: 1, message: message(command, 8) });
    }
    await handleUpdate(host, { update_id: 2, edited_message: message("/stop", 8) });
    await handleUpdate(host, { update_id: 3, message: { ...message("continue", 8), from: { id: 43 } } });
    saveAccess({ ...loadAccess(), topicsChat: "-100", groups: { "-100": { requireMention: false, allowFrom: ["42"] } } });
    claimThread("-100", 8, saved);
    await handleUpdate(host, { update_id: 4, message: { ...message("continue", 8), chat: { id: -100, type: "supergroup" } } });
    expect(launches).toBe(0);
    expect(existsSync(statePath("route", "8"))).toBe(false);
  });

  test("a registry from a different chat cannot resume even for an identical thread number", async () => {
    claimThread("43", 8, saved);
    let launches = 0;
    await handleUpdate(makeHost({ resumeTopic: async () => { launches++; } }), { update_id: 1, message: message("continue", 8) });
    expect(launches).toBe(0);
    expect(existsSync(statePath("route", "8"))).toBe(false);
  });

  test("a watcher in the same process cannot send a queued turn to a switched session", async () => {
    claimThread("42", 8, { ...saved, pid: process.pid });
    const delivered: TgMessage[] = [];
    const host = makeHost({
      isDaemon: false,
      selfPid: process.pid,
      sessionIdentity: () => ({ sessionId: saved.sessionId, sessionFile: "/other.jsonl" }),
      deliverLocal: async (msg) => { delivered.push(msg); },
    });
    await expect(handleUpdate(host, { update_id: 1, message: message("continue", 8) }, { routed: true }))
      .rejects.toThrow("switched conversations");
    expect(delivered).toEqual([]);
  });
});

describe("shared bridge routing", () => {
  test("forwards a live foreign topic through the filesystem spool", async () => {
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: { "7": { pid: process.pid, cwd: "/tmp/project", name: "project", claimedAt: 1 } },
    });

    await handleUpdate(makeHost(), { update_id: 1, message: message("hello", 7) });

    expect(readdirSync(statePath("route", "7"))).toHaveLength(1);
    expect(calls).toEqual([]);
  });
  test("fails closed when a foreign route cannot be spooled", async () => {
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: { "7": { pid: process.pid, cwd: "/tmp/project", name: "project", claimedAt: 1 } },
    });
    writeFileSync(statePath("route"), "not a directory");
    const delivered: TgMessage[] = [];

    await handleUpdate(makeHost({ deliverLocal: async (msg) => void delivered.push(msg) }), {
      update_id: 101,
      message: message("must not fall back", 7),
    });

    expect(delivered).toEqual([]);
    expect(calls.some((call) => String(call.payload.text).includes("It was not delivered"))).toBe(true);
  });


  test("queues and starts resume for an unowned owner topic", async () => {
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: {
        "8": {
          pid: 2_000_000_000,
          cwd: "/tmp/project",
          name: "project",
          claimedAt: 1,
          sessionFile: "/tmp/session.jsonl",
          workspaceId: "workspace-1",
          workspaceLabel: "project",
          workspaceTerminalIds: ["pane-1"],
        },
      },
    });
    const resumed: number[] = [];

    await handleUpdate(makeHost({ resumeTopic: async (_msg, threadId) => void resumed.push(threadId) }), {
      update_id: 2,
      message: message("continue", 8),
    });

    expect(resumed).toEqual([8]);
    expect(readdirSync(statePath("route", "8"))).toHaveLength(1);
  });

  test("redirects deliverable untopiced messages in daemon mode", async () => {
    await handleUpdate(makeHost(), { update_id: 3, message: message("hello") });

    expect(calls.at(-1)?.method).toBe("sendMessage");
    expect(calls.at(-1)?.payload.text).toContain("routes conversations through session topics");
  });

  test("routes an untopiced DM through the pinned owner instead of the polling session", async () => {
    claimDmOwner({
      pid: process.pid,
      cwd: "/a",
      name: "fleet",
      claimedAt: Date.now(),
      sessionFile: "/tmp/fleet.jsonl",
    });
    const delivered: TgMessage[] = [];
    const incoming = message("yeah go ahead");

    await handleUpdate(
      makeHost({
        isDaemon: false,
        selfPid: process.pid + 1,
        sessionIdentity: () => ({ sessionFile: "/tmp/other.jsonl" }),
        deliverLocal: async (msg) => void delivered.push(msg),
      }),
      { update_id: 30, message: incoming },
    );

    expect(delivered).toHaveLength(0);
    expect(readdirSync(statePath("route", DM_ROUTE_KEY))).toHaveLength(1);
    const received: TgMessage[] = [];
    const stop = watchRoute(DM_ROUTE_KEY, (msg) => received.push(msg));
    stop();
    expect(received.map((msg) => msg.text)).toEqual([incoming.text]);
  });

  test("refuses a DM when its pinned owner is not running", async () => {
    claimDmOwner({
      pid: 2_000_000_000,
      cwd: "/a",
      name: "fleet",
      claimedAt: Date.now(),
      sessionFile: "/tmp/fleet.jsonl",
    });
    const delivered: TgMessage[] = [];

    await handleUpdate(
      makeHost({
        isDaemon: false,
        selfPid: process.pid,
        alive: () => false,
        deliverLocal: async (msg) => void delivered.push(msg),
      }),
      { update_id: 31, message: message("continue") },
    );

    expect(delivered).toHaveLength(0);
    expect(existsSync(statePath("route", DM_ROUTE_KEY))).toBe(false);
    expect(calls.at(-1)?.payload.text).toBe(
      'Direct messages are pinned to omp session "fleet" (/tmp/fleet.jsonl), which is not running. Resume it, or run /telegram own in the session that should receive DMs.',
    );
  });

  test("keeps single-session delivery when no DM owner is recorded", async () => {
    const delivered: TgMessage[] = [];
    await handleUpdate(
      makeHost({
        isDaemon: false,
        selfPid: process.pid,
        deliverLocal: async (msg) => void delivered.push(msg),
      }),
      { update_id: 32, message: message("hello") },
    );

    expect(delivered.map((msg) => msg.text)).toEqual(["hello"]);
  });

  test("recognizes a resumed DM owner by session file and still uses its durable route", async () => {
    claimDmOwner({
      pid: 2_000_000_000,
      cwd: "/a",
      name: "fleet",
      claimedAt: Date.now(),
      sessionFile: "/tmp/fleet.jsonl",
    });
    const delivered: TgMessage[] = [];

    await handleUpdate(
      makeHost({
        isDaemon: false,
        selfPid: process.pid,
        sessionIdentity: () => ({ sessionFile: "/tmp/fleet.jsonl" }),
        alive: () => false,
        deliverLocal: async (msg) => void delivered.push(msg),
      }),
      { update_id: 33, message: message("resumed") },
    );

    expect(delivered).toEqual([]);
    expect(readdirSync(statePath("route", DM_ROUTE_KEY))).toHaveLength(1);
  });


  test("spools session commands to a live foreign DM owner", async () => {
    claimDmOwner({
      pid: process.pid,
      cwd: "/a",
      name: "fleet",
      claimedAt: Date.now(),
      sessionFile: "/tmp/fleet.jsonl",
    });
    const sessionCommands: string[] = [];

    await handleUpdate(
      makeHost({
        isDaemon: false,
        selfPid: process.pid + 1,
        sessionIdentity: () => ({ sessionFile: "/tmp/other.jsonl" }),
        handleSessionCommand: async (_msg, parsed) => {
          sessionCommands.push(parsed.name);
          return true;
        },
      }),
      { update_id: 34, message: message("/stop") },
    );

    expect(sessionCommands).toEqual([]);
    expect(readdirSync(statePath("route", DM_ROUTE_KEY))).toHaveLength(1);
  });

  test("an identically resumed poller forwards /compact to the live DM owner with topics off", async () => {
    saveAccess({ ...defaultAccess(), enabled: true, allowFrom: ["42"] });
    const sessionFile = "/tmp/fleet.jsonl";
    claimDmOwner({ pid: process.pid, cwd: "/a", name: "fleet", claimedAt: 1, sessionFile });
    const local: string[] = [];
    const host = makeHost({
      isDaemon: false,
      selfPid: process.pid + 1,
      sessionIdentity: () => ({ sessionFile }),
      handleSessionCommand: async (_msg, parsed) => { local.push(parsed.name); return true; },
    });

    await handleUpdate(host, { update_id: 35, message: message("/compact") });

    expect(local).toEqual([]);
    const received: TgMessage[] = [];
    const stop = watchRoute(DM_ROUTE_KEY, (msg) => received.push(msg));
    stop();
    expect(received.map((msg) => msg.text)).toEqual(["/compact"]);
  });

  test("the daemon forwards untopiced DMs to a live owner", async () => {
    claimDmOwner({
      pid: process.pid,
      cwd: "/a",
      name: "fleet",
      claimedAt: Date.now(),
      sessionFile: "/tmp/fleet.jsonl",
    });

    await handleUpdate(makeHost(), { update_id: 35, message: message("hello") });

    expect(readdirSync(statePath("route", DM_ROUTE_KEY))).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test("handles global commands in the daemon", async () => {
    await handleUpdate(makeHost(), { update_id: 4, message: message("/whoami") });

    expect(calls.some((call) => String(call.payload.text).includes("user_id: 42"))).toBe(true);
  });

  test("a deleted omp control is recreated once and used for later command replies", async () => {
    const deleted = true; // #99 was removed by the owner in Telegram
    let created = 0;
    const host = makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method === "createForumTopic") return { message_thread_id: 500 + ++created };
        if (method === "sendMessage" && payload.message_thread_id === 99 && deleted) {
          throw new TgError("Bad Request: message thread not found", 400);
        }
        return { message_id: calls.length, date: 1, chat: { id: 42, type: "private" } };
      }) as TelegramCall,
    });

    // First command: the reply to deleted #99 fails, falls back to the origin, and forgets #99.
    await handleUpdate(host, { update_id: 60, message: message("/whoami", 7) });
    expect(loadAccess().controlThreadId).toBeUndefined();
    expect(calls.some((c) => c.method === "sendMessage" && c.payload.message_thread_id === 7 && String(c.payload.text).includes("user_id: 42"))).toBe(true);

    // Second command: one new control topic is created, persisted, and receives the reply.
    calls.length = 0;
    await handleUpdate(host, { update_id: 61, message: message("/whoami", 7) });
    await handleUpdate(host, { update_id: 62, message: message("/whoami", 7) });
    expect(created).toBe(1);
    expect(loadAccess().controlThreadId).toBe(501);
    const replies = calls.filter((c) => c.method === "sendMessage" && String(c.payload.text).includes("user_id: 42"));
    expect(replies.map((c) => c.payload.message_thread_id)).toEqual([501, 501]);
  });

  test("guides session commands entered outside a session topic", async () => {
    await handleUpdate(makeHost(), { update_id: 5, message: message("/stop") });

    expect(calls.at(-1)?.payload.text).toBe("Run /stop inside a session topic.");
  });

  test("delivers edited commands as agent turns instead of executing them", async () => {
    const sessionCommands: string[] = [];
    const delivered: TgMessage[] = [];
    const host = makeHost({
      isDaemon: false,
      selfPid: process.pid,
      handleSessionCommand: async (_msg, parsed) => {
        sessionCommands.push(parsed.name);
        return true;
      },
      deliverLocal: async (msg) => void delivered.push(msg),
    });

    await handleUpdate(host, { update_id: 6, edited_message: message("/stop") });

    expect(sessionCommands).toEqual([]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].edited_flag).toBe(true);
  });
  test("durably queues a local topic message and routed handling does not loop", async () => {
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: { "7": { pid: process.pid, cwd: "/tmp/project", name: "project", claimedAt: 1 } },
    });
    const delivered: TgMessage[] = [];
    const states: string[] = [];
    const incoming = message("local durable", 7);
    const host = makeHost({
      isDaemon: false,
      selfPid: process.pid,
      deliverLocal: async (msg) => void delivered.push(msg),
      reportDelivery: async (msg, state) => {
        states.push(state);
        if (state === "received") msg.bridge_status_id = 99;
      },
    });

    await handleUpdate(host, { update_id: 60, message: incoming });
    expect(delivered).toEqual([]);
    expect(states).toEqual(["received", "queued"]);
    expect(readdirSync(statePath("route", "7"))).toHaveLength(1);

    await handleUpdate(host, { update_id: 60, message: incoming }, { routed: true });
    expect(delivered.map((msg) => msg.text)).toEqual(["local durable"]);
    expect(readdirSync(statePath("route", "7"))).toHaveLength(1);
  });

  test("disabled DMs block private prompts but preserve group polling", async () => {
    saveAccess({
      ...defaultAccess(),
      enabled: true,
      dmPolicy: "disabled",
      allowFrom: ["42"],
      groups: { "-100": { requireMention: false, allowFrom: ["42"] } },
    });
    const promptCalls: string[] = [];
    const delivered: TgMessage[] = [];
    const deliveryStates: string[] = [];
    const reportDelivery: NonNullable<BridgeHost["reportDelivery"]> = async (_msg, state) => {
      deliveryStates.push(state);
    };
    const promptController = {
      handleCallback: async () => {
        promptCalls.push("callback");
        return false;
      },
      handleMessage: async () => {
        promptCalls.push("message");
        return false;
      },
    } as unknown as TelegramPromptController;
    const host = makeHost({
      isDaemon: false,
      promptController,
      reportDelivery,
      deliverLocal: async (msg) => {
        delivered.push(msg);
        await reportDelivery(msg, "accepted");
      },
    });

    await handleUpdate(host, { update_id: 61, message: message("private") });
    await handleUpdate(host, {
      update_id: 62,
      callback_query: { id: "private", from: { id: 42 }, message: { message_id: 1, chat: { id: 42, type: "private" } } },
    });
    expect(promptCalls).toEqual([]);
    // The button must stop spinning even though the action is refused.
    const answered = calls.find((call) => call.method === "answerCallbackQuery");
    expect(answered?.payload).toMatchObject({ callback_query_id: "private", show_alert: true });

    const groupMessage: TgMessage = {
      message_id: 2,
      date: 1,
      from: { id: 42 },
      chat: { id: -100, type: "supergroup" },
      text: "group still works",
    };
    await handleUpdate(host, { update_id: 63, message: groupMessage });
    await handleUpdate(host, {
      update_id: 64,
      callback_query: { id: "group", from: { id: 42 }, message: { message_id: 2, chat: { id: -100, type: "supergroup" } } },
    });

    expect(promptCalls).toEqual(["message", "callback"]);
    expect(delivered.map((msg) => msg.text)).toEqual(["group still works"]);
    expect(deliveryStates).toEqual(["received", "accepted"]);
  });

  test("a direct delivery rejection reports failed after received", async () => {
    saveAccess({
      ...defaultAccess(),
      enabled: true,
      allowFrom: ["42"],
      groups: { "-100": { requireMention: false, allowFrom: ["42"] } },
    });
    const states: string[] = [];
    const host = makeHost({
      isDaemon: false,
      reportDelivery: async (_msg, state) => void states.push(state),
      deliverLocal: async () => {
        throw new Error("submit failed");
      },
    });
    const groupMessage: TgMessage = {
      message_id: 3,
      date: 1,
      from: { id: 42 },
      chat: { id: -100, type: "supergroup" },
      text: "group fails closed",
    };

    await expect(handleUpdate(host, { update_id: 65, message: groupMessage })).rejects.toThrow("submit failed");
    expect(states).toEqual(["received", "failed"]);
  });


  test("only a revalidated routed card action bypasses group command policy", async () => {
    saveAccess({
      ...defaultAccess(),
      enabled: true,
      allowFrom: ["42"],
      topicsChat: "-100",
      groups: { "-100": { requireMention: true, allowFrom: ["42"] } },
    });
    saveRegistry({
      version: 1,
      chatId: "-100",
      threads: { "7": { pid: process.pid, cwd: "/tmp/project", name: "project", claimedAt: 1, sessionId: "session-a" } },
    });
    const cardActions: Array<boolean | undefined> = [];
    const host = makeHost({
      isDaemon: false,
      selfPid: process.pid,
      ownThreadId: () => 7,
      sessionIdentity: () => ({ sessionId: "session-a" }),
      handleSessionCommand: async (_msg, _parsed, options) => {
        cardActions.push(options?.cardAction);
        return true;
      },
    });
    const command: TgMessage = {
      message_id: 70,
      date: 1,
      from: { id: 42 },
      chat: { id: -100, type: "supergroup" },
      text: "/stop",
      is_topic_message: true,
      message_thread_id: 7,
      bridge_callback_id: sessionCardCallbackId({
        pid: process.pid,
        originPrivate: true,
        sessionId: "session-a",
        chatId: "-100",
        threadId: 7,
        queryId: "callback-70",
      }),
    };

    await handleUpdate(host, { update_id: 70, message: command }, { routed: true });
    await handleUpdate(host, { update_id: 71, message: { ...command, bridge_callback_id: undefined } });

    expect(cardActions).toEqual([true]);
  });

});

describe("cleanup command", () => {
  const seedStale = (chatId: string) =>
    saveRegistry({
      version: 1,
      chatId,
      threads: {
        "100": { pid: 999999, cwd: "/stale", name: "stale", claimedAt: 1 }, // dead pid → stale
        "101": { pid: process.pid, cwd: "/live", name: "live", claimedAt: 2 }, // alive → kept
        "99": { pid: 999999, cwd: "/ctl", name: "control", claimedAt: 3 }, // dead; excluded only in DM hosting (matches controlThreadId 99)
      },
    });

  test("bare /cleanup previews only stale topics, with tidy buttons, and acts on nothing", async () => {
    seedStale("42");
    await handleUpdate(makeHost(), { update_id: 10, message: message("/cleanup") });
    const preview = calls.find((c) => c.method === "sendMessage" && String(c.payload.text ?? "").includes("Delete these 1 topic"));
    expect(String(preview?.payload.text)).toContain("#100 stale — /stale");
    expect(String(preview?.payload.text)).not.toContain("#101");
    expect(String(preview?.payload.text)).not.toContain("#99");
    const keyboard = keyboardOf(preview);
    expect(keyboard[0][0].callback_data.startsWith("cl:go:")).toBe(true);
    expect(keyboard[0][0].text).toContain("Delete 1 topic");
    expect(keyboard[1][0].callback_data.startsWith("cl:x:")).toBe(true);
    expect(calls.some((c) => c.method === "deleteForumTopic" || c.method === "closeForumTopic")).toBe(false);
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["100", "101", "99"]);
  });

  test("/cleanup go deletes stale DM topics and drops their registry entries", async () => {
    seedStale("42");
    await handleUpdate(makeHost(), { update_id: 11, message: message("/cleanup go") });
    expect(calls.filter((c) => c.method === "deleteForumTopic").map((c) => c.payload.message_thread_id)).toEqual([100]);
    expect(calls.some((c) => c.method === "closeForumTopic")).toBe(false);
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["101", "99"]);
    expect(calls.some((c) => String(c.payload.text ?? "").includes("🧹 deleted 1 stale topic"))).toBe(true);
  });
  test("/cleanup go purges a DM topic Telegram reports gone via TOPIC_ID_INVALID", async () => {
    seedStale("42");
    const host = makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method === "deleteForumTopic") throw new TgError("Bad Request: TOPIC_ID_INVALID", 400);
        return undefined!;
      }) as TelegramCall,
    });
    await handleUpdate(host, { update_id: 13, message: message("/cleanup go") });
    // The remote topic is already gone; reconcile it locally instead of failing forever.
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["101", "99"]);
    const reply = calls.find((c) => String(c.payload.text ?? "").includes("🧹"));
    expect(String(reply?.payload.text)).toContain("🧹 deleted 1 stale topic");
    expect(String(reply?.payload.text)).not.toContain("failed");
  });

  test("/cleanup go closes stale group topics (control id is DM-scoped) and keeps entries", async () => {
    saveAccess({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "-100200", controlThreadId: 99 });
    seedStale("-100200");
    await handleUpdate(makeHost(), { update_id: 12, message: message("/cleanup go") });
    // controlThreadId 99 is an owner-DM thread; in a group host it must NOT protect
    // the numerically-matching stale group topic, so both 99 and 100 are closed.
    expect(calls.filter((c) => c.method === "closeForumTopic").map((c) => c.payload.message_thread_id)).toEqual([99, 100]);
    expect(calls.some((c) => c.method === "deleteForumTopic")).toBe(false);
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["100", "101", "99"]); // group entries kept, parked
    expect(calls.some((c) => String(c.payload.text ?? "").includes("🧹 closed 2 stale topics"))).toBe(true);
  });

  test("/cleanup go treats an already-closed group topic as success (idempotent)", async () => {
    saveAccess({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "-100200", controlThreadId: 5 });
    saveRegistry({ version: 1, chatId: "-100200", threads: { "100": { pid: 999999, cwd: "/stale", name: "stale", claimedAt: 1 } } });
    const host = makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method === "closeForumTopic") throw new TgError("Bad Request: TOPIC_NOT_MODIFIED", 400);
        return undefined!;
      }) as TelegramCall,
    });
    await handleUpdate(host, { update_id: 13, message: message("/cleanup go") });
    expect(calls.some((c) => c.method === "closeForumTopic")).toBe(true);
    expect(calls.some((c) => String(c.payload.text ?? "").includes("🧹 closed 1 stale topic"))).toBe(true);
    expect(calls.some((c) => String(c.payload.text ?? "").includes("failed"))).toBe(false);
    expect(Object.keys(loadRegistry().threads)).toEqual(["100"]); // parked entry kept
  });

  test("/cleanup go counts a non-idempotent close error as failed and keeps the entry", async () => {
    saveAccess({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "-100200", controlThreadId: 5 });
    saveRegistry({ version: 1, chatId: "-100200", threads: { "100": { pid: 999999, cwd: "/stale", name: "stale", claimedAt: 1 } } });
    const host = makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method === "closeForumTopic") throw new TgError("Bad Request: CHAT_ADMIN_REQUIRED", 400);
        return undefined!;
      }) as TelegramCall,
    });
    await handleUpdate(host, { update_id: 14, message: message("/cleanup go") });
    expect(calls.some((c) => String(c.payload.text ?? "").includes("🧹 closed 0 stale topics (1 failed"))).toBe(true);
    expect(Object.keys(loadRegistry().threads)).toEqual(["100"]);
  });

  // A host whose sendMessage echoes a real Message so the preview registers a picker.
  const previewHost = (messageId: number) =>
    makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method === "sendMessage") return { message_id: messageId, date: 1, chat: { id: 42, type: "private" } };
        return undefined;
      }) as unknown as TelegramCall, // test double: mixed return branches
    });
  const previewButton = (row: number) =>
    keyboardOf(calls.find((c) => c.method === "sendMessage" && c.payload.reply_markup != null))[row][0].callback_data;

  test("the confirm tap tidies the previewed topics", async () => {
    seedStale("42");
    const host = previewHost(555);
    await handleUpdate(host, { update_id: 30, message: message("/cleanup") });
    const confirm = previewButton(0);
    calls.length = 0;
    await handleUpdate(host, {
      update_id: 31,
      callback_query: { id: "cb1", from: { id: 42 }, data: confirm, message: { message_id: 555, chat: { id: 42, type: "private" } } },
    });
    expect(calls.filter((c) => c.method === "deleteForumTopic").map((c) => c.payload.message_thread_id)).toEqual([100]);
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["101", "99"]);
    expect(calls.some((c) => c.method === "editMessageText" && String(c.payload.text).includes("🧹 deleted 1 stale topic"))).toBe(true);
  });

  test("the confirm tap spares a topic that went stale after the preview", async () => {
    // Preview time: only 100 is stale; 101 is a live session.
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: {
        "100": { pid: 999999, cwd: "/stale", name: "stale", claimedAt: 1 },
        "101": { pid: process.pid, cwd: "/live", name: "live", claimedAt: 2 },
      },
    });
    const host = previewHost(600);
    await handleUpdate(host, { update_id: 40, message: message("/cleanup") });
    const confirm = previewButton(0);
    // 101 exits between preview and tap — it is now stale but was never previewed.
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: {
        "100": { pid: 999999, cwd: "/stale", name: "stale", claimedAt: 1 },
        "101": { pid: 999999, cwd: "/live", name: "live", claimedAt: 2 },
      },
    });
    calls.length = 0;
    await handleUpdate(host, {
      update_id: 41,
      callback_query: { id: "cb5", from: { id: 42 }, data: confirm, message: { message_id: 600, chat: { id: 42, type: "private" } } },
    });
    // Only the previewed topic 100 is deleted; the newly-stale, unpreviewed 101 survives.
    expect(calls.filter((c) => c.method === "deleteForumTopic").map((c) => c.payload.message_thread_id)).toEqual([100]);
    expect(Object.keys(loadRegistry().threads)).toEqual(["101"]);
    expect(calls.some((c) => c.method === "editMessageText" && String(c.payload.text).includes("🧹 deleted 1 stale topic"))).toBe(true);
  });

  test("the cancel tap dismisses the preview and touches nothing", async () => {
    seedStale("42");
    const host = previewHost(556);
    await handleUpdate(host, { update_id: 32, message: message("/cleanup") });
    const cancel = previewButton(1);
    calls.length = 0;
    await handleUpdate(host, {
      update_id: 33,
      callback_query: { id: "cb2", from: { id: 42 }, data: cancel, message: { message_id: 556, chat: { id: 42, type: "private" } } },
    });
    expect(calls.some((c) => c.method === "deleteForumTopic" || c.method === "closeForumTopic")).toBe(false);
    expect(calls.some((c) => c.method === "editMessageText" && String(c.payload.text).includes("Cleanup cancelled"))).toBe(true);
    expect(Object.keys(loadRegistry().threads).sort()).toEqual(["100", "101", "99"]);
  });

  test("rejects a cleanup tap from a non-owner", async () => {
    const host = previewHost(557);
    await handleUpdate(host, {
      update_id: 34,
      callback_query: { id: "cb3", from: { id: 99 }, data: "cl:go:whatever", message: { message_id: 557, chat: { id: 42, type: "private" } } },
    });
    expect(calls.some((c) => c.method === "answerCallbackQuery" && String(c.payload.text).includes("restricted to the paired owner"))).toBe(true);
    expect(calls.some((c) => c.method === "deleteForumTopic")).toBe(false);
  });

  test("reports an expired cleanup when the nonce is unknown", async () => {
    const host = previewHost(558);
    await handleUpdate(host, {
      update_id: 35,
      callback_query: { id: "cb4", from: { id: 42 }, data: "cl:go:missing", message: { message_id: 558, chat: { id: 42, type: "private" } } },
    });
    expect(calls.some((c) => c.method === "answerCallbackQuery" && String(c.payload.text).includes("This cleanup expired"))).toBe(true);
  });

  test("an oversized preview splits, keeps the keyboard on the last part, and stays tappable", async () => {
    // 200 stale topics is an ordinary long-lived bridge; the listing is unbounded.
    const threads: Record<string, { pid: number; cwd: string; name: string; claimedAt: number }> = {};
    for (let i = 0; i < 200; i++) {
      threads[String(200 + i)] = { pid: 999999, cwd: `/work/project-${i}`, name: `project-${i}`, claimedAt: 1 };
    }
    saveRegistry({ version: 1, chatId: "42", threads });

    const sends: Array<{ id: number; payload: Record<string, unknown> }> = [];
    const host = makeHost({
      callTelegram: (async (method: string, payload: Record<string, unknown>) => {
        calls.push({ method, payload });
        if (method !== "sendMessage") return undefined;
        const id = 700 + sends.length;
        sends.push({ id, payload });
        return { message_id: id, date: 1, chat: { id: 42, type: "private" } };
      }) as unknown as TelegramCall, // test double: mixed return branches
    });
    await handleUpdate(host, { update_id: 50, message: message("/cleanup") });

    // The reply lands in the control topic; the origin gets a one-line redirect notice.
    const parts = sends.filter((send) => Number(send.payload.message_thread_id) === 99);
    expect(parts.length).toBeGreaterThan(1); // a single sendMessage would have been rejected as too long
    expect(parts.every((send) => String(send.payload.text).length <= 4096)).toBe(true);
    expect(parts.slice(0, -1).every((send) => send.payload.reply_markup === undefined)).toBe(true);

    // The picker is bound to the part that carries the buttons, so the tap still works.
    const keyboardPart = parts.at(-1)!;
    const confirm = keyboardOf(keyboardPart)[0][0].callback_data;
    calls.length = 0;
    await handleUpdate(host, {
      update_id: 51,
      callback_query: { id: "cb6", from: { id: 42 }, data: confirm, message: { message_id: keyboardPart.id, chat: { id: 42, type: "private" } } },
    });
    expect(calls.filter((c) => c.method === "deleteForumTopic")).toHaveLength(200);
    expect(Object.keys(loadRegistry().threads)).toEqual([]);
  });
});

describe("bot command surface", () => {
  const names = (menu: ReadonlyArray<{ command: string }>): string[] => menu.map((c) => c.command);
  const recorder = () => {
    const recorded: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const call: TelegramCall = async <T>(method: string, payload: Record<string, unknown>): Promise<T> => {
      recorded.push({ method, payload });
      return undefined!;
    };
    return { recorded, call };
  };

  test("the full menu drops /switch and the public menu is the pairing essentials", () => {
    expect(names(BOT_COMMANDS)).toContain("model");
    expect(names(BOT_COMMANDS)).not.toContain("switch");
    expect(names(PUBLIC_BOT_COMMANDS)).toEqual(["start"]);
    for (const cmd of names(PUBLIC_BOT_COMMANDS)) expect(names(BOT_COMMANDS)).toContain(cmd);
  });

  test("syncBotCommands scopes the minimal menu to everyone and the full menu to the owner", async () => {
    const { recorded, call } = recorder();
    await syncBotCommands(call, "42");
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toEqual({ method: "setMyCommands", payload: { commands: PUBLIC_BOT_COMMANDS, scope: { type: "all_private_chats" } } });
    expect(recorded[1]).toEqual({ method: "setMyCommands", payload: { commands: BOT_COMMANDS, scope: { type: "chat", chat_id: 42 } } });
  });

  test("syncBotCommands skips the owner scope when unpaired", async () => {
    const { recorded, call } = recorder();
    await syncBotCommands(call, undefined);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].payload.scope).toEqual({ type: "all_private_chats" });
  });

  test("owner /help is derived from the table — renders session commands, drops /switch", async () => {
    await handleUpdate(makeHost(), { update_id: 20, message: message("/help") });
    const help = calls.find((c) => c.method === "sendMessage" && String(c.payload.text ?? "").includes("/model"))?.payload.text as string;
    expect(help).toContain("/spawn new <branch>");
    expect(help).toContain("/thinking [level]");
    expect(help).not.toContain("/switch");
  });
});

describe("status surfaces the DM user-topic-creation setting", () => {
  test("/status warns when the bot lets users create DM topics", async () => {
    await handleUpdate(makeHost({ botAllowsUserTopics: () => true }), { update_id: 40, message: message("/status") });
    const reply = calls.find((c) => c.method === "sendMessage" && String(c.payload.text ?? "").includes("Paired owner"));
    expect(String(reply?.payload.text)).toContain("Users can create DM topics");
  });

  test("/status omits the warning when users cannot create DM topics", async () => {
    await handleUpdate(makeHost({ botAllowsUserTopics: () => false }), { update_id: 41, message: message("/status") });
    const reply = calls.find((c) => c.method === "sendMessage" && String(c.payload.text ?? "").includes("Paired owner"));
    expect(String(reply?.payload.text)).not.toContain("Users can create DM topics");
  });
});

describe("cleanup selection (#67)", () => {
  const entry = (name: string, claimedAt: number, sessionFile?: string): ThreadEntry => ({
    pid: 4242,
    cwd: `/w/${name}`,
    name,
    claimedAt,
    ...(sessionFile === undefined ? {} : { sessionFile }),
  });

  test("bad input prints usage rather than cleaning everything", () => {
    // In a DM host `/cleanup go` deletes irreversibly, so an argument the
    // parser does not understand must never fall through to "all".
    expect(parseCleanupArgs("nonsense")).toBeUndefined();
    expect(parseCleanupArgs("go 10071 banana")).toBeUndefined();
    expect(parseCleanupArgs("go -5")).toBeUndefined();
    expect(parseCleanupArgs("go never-ran extra")).toBeUndefined();
  });

  test("the grammar", () => {
    expect(parseCleanupArgs("")).toEqual({ kind: "preview" });
    expect(parseCleanupArgs("  ")).toEqual({ kind: "preview" });
    expect(parseCleanupArgs("go")).toEqual({ kind: "all" });
    expect(parseCleanupArgs("go never-ran")).toEqual({ kind: "never-ran" });
    expect(parseCleanupArgs("go 10071 10073")).toEqual({ kind: "ids", ids: [10071, 10073] });
  });

  test("naming ids cleans only those — the case that forced a hand-written script", () => {
    // The incident: 83 topics minutes old alongside one project topic from eight
    // days earlier. `/cleanup go` would have deleted all of them, irreversibly,
    // so the only safe remedy was scripting the deletions by id outside the tool.
    const stale: Array<[number, ThreadEntry]> = [
      [9549, entry("veltrosecurity", 1_000)],
      [10071, entry("conductor", 2_000)],
      [10073, entry("conductor", 3_000)],
    ];
    const chosen = selectCleanupTargets(stale, { kind: "ids", ids: [10071, 10073] }, 10_000);
    expect(chosen.map(([id]) => id)).toEqual([10071, 10073]);
  });

  test("an id that is no longer stale selects nothing, never something else", () => {
    const stale: Array<[number, ThreadEntry]> = [[10071, entry("conductor", 2_000)]];
    expect(selectCleanupTargets(stale, { kind: "ids", ids: [99999] }, 10_000)).toEqual([]);
  });

  test("never-ran selects exactly the topics whose session wrote no transcript", () => {
    // The crash-loop signature: a recorded session file that does not exist.
    const stale: Array<[number, ThreadEntry]> = [
      [9549, entry("veltrosecurity", 1_000, join(dir, "real.jsonl"))],
      [10071, entry("conductor", 2_000, "/does/not/exist-1.jsonl")],
      [10073, entry("conductor", 3_000, "/does/not/exist-2.jsonl")],
      [10075, entry("legacy-no-sessionfile", 4_000)],
    ];
    writeFileSync(join(dir, "real.jsonl"), "{}\n");
    const chosen = selectCleanupTargets(stale, { kind: "never-ran" }, 10_000);
    expect(chosen.map(([id]) => id)).toEqual([10071, 10073]);
  });

  test("a claim with no recorded session file is history, not a crash", () => {
    // Older-format claims record no session file. Absence of evidence must not
    // become evidence of a crash, or a legacy topic gets swept up.
    const classified = classifyStale([[10075, entry("legacy", 1_000)]], 10_000);
    expect(classified[0]?.reason).toBe("ended");
  });

  test("the preview says which is which, and how old", () => {
    writeFileSync(join(dir, "real.jsonl"), "{}\n");
    const [ranTopic] = classifyStale([[9549, entry("veltrosecurity", 0, join(dir, "real.jsonl"))]], 8 * 24 * 3_600_000);
    const [neverRan] = classifyStale([[10071, entry("conductor", 0, "/nope.jsonl")]], 120_000);
    expect(cleanupPreviewLine(neverRan!)).toContain("session never ran");
    expect(cleanupPreviewLine(neverRan!)).toContain("recent");
    expect(cleanupPreviewLine(neverRan!)).toContain("2m ago");
    expect(cleanupPreviewLine(ranTopic!)).not.toContain("session never ran");
    expect(cleanupPreviewLine(ranTopic!)).toContain("h ago");
  });
});
