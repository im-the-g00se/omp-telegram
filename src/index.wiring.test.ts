import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { type Access, defaultAccess, loadAccess, saveAccess } from "./access";
import telegramExtension from "./index";
import * as bridgeModule from "./bridge";
import * as herdrModule from "./herdr";
import { resumeKey } from "./herdr-cli";
import { InboundDelivery, type ContentBlock } from "./inbound";
import { TelegramPromptController, type PromptTarget } from "./prompts";
import { listSessionStatuses, sessionCardCallbackId } from "./session-status";
import { claimDmOwner, DM_ROUTE_KEY, loadDmOwner, loadRegistry, readInboundReceipt, saveRegistry, writeInboundReceipt, writeRouted } from "./topics";

type EventHandler = (event: unknown, ctx: unknown) => unknown;
type CommandHandler = (args: string, ctx: unknown) => unknown;
type ToolResult = { content: { type: string; text: string }[]; isError?: true };
type ToolShape = {
  name: string;
  execute(id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: undefined, ctx: unknown): Promise<ToolResult>;
  defaultInactive?: boolean;
};
type Harness = {
  tools: Map<string, ToolShape>;
  commands: Map<string, { handler: CommandHandler }>;
  handlers: Map<string, EventHandler[]>;
  setActiveCalls: string[][];
  submitted: ContentBlock[][];
  active: () => string[];
  sessionName: () => string | undefined;
  rename: (name: string) => void;
};

// A structural fake ExtensionAPI that captures registrations and tool-set
// mutations so we can drive the real extension handlers without a live bridge.
// These are runtime-populated collections keyed dynamically, hence Map.
function harness(initialTools: string[], activateRegisteredTools = false): Harness {
  const tools = new Map<string, ToolShape>();
  const commands = new Map<string, { handler: CommandHandler }>();
  const handlers = new Map<string, EventHandler[]>();
  const setActiveCalls: string[][] = [];
  const submitted: ContentBlock[][] = [];
  let active = [...initialTools];
  let sessionName: string | undefined;
  // Every `T.Xxx(...)` access returns a callable that yields the same stand-in,
  // so schema construction at registration time never throws.
  const anyType: unknown = new Proxy(() => anyType, { get: () => () => anyType });
  const pi = {
    typebox: { Type: anyType },
    logger: { warn() {}, debug() {}, info() {}, error() {} },
    registerTool: (tool: ToolShape) => {
      tools.set(tool.name, tool);
      if (activateRegisteredTools && tool.defaultInactive !== true && !active.includes(tool.name)) active.push(tool.name);
    },
    registerCommand: (name: string, opts: { handler: CommandHandler }) => commands.set(name, opts),
    registerFlag: () => {},
    registerShortcut: () => {},
    on: (event: string, handler: EventHandler) => {
      const list = handlers.get(event) ?? [];
      list.push((value, ctx) => handler(value, {
        hasUI: true,
        isIdle: () => true,
        hasPendingMessages: () => false,
        getContextUsage: () => undefined,
        ui: { notify() {} },
        sessionManager: {
          getSessionId: () => "session-1",
          getSessionFile: () => "/tmp/session-1.jsonl",
        },
        ...(ctx && typeof ctx === "object" ? ctx : {}),
      }));
      handlers.set(event, list);
    },
    getFlag: () => undefined,
    getActiveTools: () => [...active],
    setActiveTools: async (names: string[]) => {
      active = [...names];
      setActiveCalls.push([...names]);
    },
    setLabel: () => {},
    sendUserMessage: (content: ContentBlock[]) => { submitted.push(content); },
    setModel: async () => true,
    getThinkingLevel: () => undefined,
    setThinkingLevel: () => {},
    getSessionName: () => sessionName,
    setSessionName: (name: string) => { sessionName = name; },
  };
  // Structural stand-in for the injected API; the extension only touches the
  // members mocked above during registration and the handlers under test.
  telegramExtension(pi as unknown as ExtensionAPI);
  return { tools, commands, handlers, setActiveCalls, submitted, active: () => active, sessionName: () => sessionName, rename: (name) => { sessionName = name; } };
}

const previousStateDir = process.env.OMP_TELEGRAM_STATE_DIR;
const previousToken = process.env.TELEGRAM_BOT_TOKEN;
const inherited = new Map<string, string>();
const packageJson: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
if (!packageJson || typeof packageJson !== "object" || !("version" in packageJson) || typeof packageJson.version !== "string") {
  throw new Error("package.json has no string version");
}
const packageVersion = packageJson.version;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omp-tg-wiring-"));
  process.env.OMP_TELEGRAM_STATE_DIR = dir;
  delete process.env.TELEGRAM_BOT_TOKEN; // a real token in the dev environment must never leak into these tests
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith("HC_") && !["HERDR_ENV", "OMP_TELEGRAM", "OMP_TELEGRAM_RESUME", "OMP_TELEGRAM_SPAWN", "OMP_TELEGRAM_DAEMON_CHILD", "OMP_TELEGRAM_DM_OWNER"].includes(key)) continue;
    inherited.set(key, process.env[key]!);
    delete process.env[key];
  }
});
afterEach(() => {
  if (previousStateDir === undefined) delete process.env.OMP_TELEGRAM_STATE_DIR;
  else process.env.OMP_TELEGRAM_STATE_DIR = previousStateDir;
  if (previousToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = previousToken;
  delete process.env.OMP_TELEGRAM;
  delete process.env.OMP_TELEGRAM_RESUME;
  delete process.env.OMP_TELEGRAM_SPAWN;
  for (const [key, value] of inherited) process.env[key] = value;
  inherited.clear();
  rmSync(dir, { recursive: true, force: true });
});

function writeAccess(over: Partial<Access>): void {
  writeFileSync(join(dir, "access.json"), JSON.stringify({ ...defaultAccess(), ...over }));
}

/**
 * Bring the extension's in-session bot token online — the gate that decides
 * whether telegram_ask can be mounted — without touching the network: a
 * daemon record for this (live) pid makes startBot skip both the daemon spawn
 * and the getMe/poll launch.
 */
async function startBridge(h: Harness, ctx: object = {}): Promise<void> {
  writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=111:wiring-test\n");
  writeFileSync(join(dir, "daemon.json"), JSON.stringify({ pid: process.pid, version: packageVersion, startedAt: Date.now() }));
  await h.handlers.get("session_start")?.[0]?.(
    { type: "session_start" },
    {
      hasUI: true,
      ui: { notify() {} },
      sessionManager: {
        getSessionId: () => "session-1",
        getSessionFile: () => "/tmp/session-1.jsonl",
      },
      ...ctx,
    },
  );
}

describe("bridge eligibility", () => {
  test("OMP_TELEGRAM=0 overrides autostart, the CLI flag and subagent opt-in", () => {
    process.env.OMP_TELEGRAM = "0";
    writeAccess({ enabled: true, profile: "daemon", filterSubagents: false });

    const disabled = harness([], true);

    expect(disabled.handlers.size).toBe(0);
    expect(disabled.tools.size).toBe(0);
    expect(disabled.commands.size).toBe(0);
  });

  test("filterSubagents can be changed without excluding the main session", async () => {
    writeAccess({});
    const command = harness([]).commands.get("telegram")!;
    const ctx = { ui: { notify() {} } };

    await command.handler("set filterSubagents off", ctx);

    expect(loadAccess().filterSubagents).toBe(false);

    await command.handler("set filterSubagents on", ctx);

    expect(loadAccess().filterSubagents).toBe(true);
    expect(harness([]).handlers.has("session_start")).toBe(true);
  });

  test.each(["session_start", "before_agent_start"])("rejects a redirected resume at %s before polling or publishing", async (event) => {
    process.env.OMP_TELEGRAM_RESUME = resumeKey("/tmp/session-1.jsonl", "different-id");
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42", profile: "daemon" });
    writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=111:wiring-test\n");
    writeFileSync(join(dir, "daemon.json"), JSON.stringify({ pid: process.pid, version: packageVersion, startedAt: Date.now() }));
    const h = harness(["ask"], true);
    const notices: string[] = [];
    const ctx = { ui: { notify: (message: string) => notices.push(message) } };
    const previousFetch = globalThis.fetch;
    const methods: string[] = [];
    globalThis.fetch = (async (input) => {
      methods.push(String(input).split("/").pop()!);
      return Response.json({ ok: true, result: { message_thread_id: 99 } });
    }) as typeof fetch;
    try {
      await h.handlers.get(event)![0]({ prompt: "local", systemPrompt: [] }, ctx);
      await h.handlers.get("before_agent_start")![0]({
        prompt: '<telegram-message from_id="42" chat_id="42" chat_type="private">hi</telegram-message>', systemPrompt: [],
      }, ctx);
      expect(notices).toEqual([expect.stringContaining("does not match")]);
      expect(h.active()).not.toContain("telegram_ask");
      expect(loadRegistry().threads).toEqual({});
      expect(loadDmOwner()).toBeUndefined();
      expect(listSessionStatuses()).toEqual([]);
      expect(methods).toEqual([]);
    } finally {
      await h.handlers.get("session_shutdown")![0]({}, ctx);
      globalThis.fetch = previousFetch;
    }
  });

  test.each(["sub", "yield"])("%s hooks cannot disturb the parent's prompt, blocked state or routing", async (kind) => {
    writeAccess({ enabled: true, allowFrom: ["42"], notifyMode: "away", notifyChat: "42" });
    const h = harness(kind === "yield" ? ["ask", "yield"] : ["ask"]);
    await startBridge(h);
    const child = {
      hasUI: false,
      ...(kind === "sub" ? { agent: { kind: "sub" } } : {}),
      sessionManager: { getSessionId: () => "child", getSessionFile: () => "/tmp/child.jsonl" },
    };
    const previousFetch = globalThis.fetch;
    const messages: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      messages.push(String(init?.body));
      return Response.json({ ok: true, result: { message_id: 1 } });
    }) as typeof fetch;
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const turn = { prompt: "parent", systemPrompt: [] };
      await h.handlers.get("before_agent_start")![0](turn, {});
      expect(h.active()).toContain("telegram_ask");
      await h.handlers.get("before_agent_start")![0](turn, child);
      await h.handlers.get("input")![0]({ source: "interactive", text: "child" }, child);
      const ask = { toolName: "ask", toolCallId: "child-ask", args: {} };
      await h.handlers.get("tool_execution_start")![0](ask, child);
      await h.handlers.get("tool_approval_requested")![0]({ toolName: "bash", toolCallId: "child-write" }, child);
      for (const [callback, delay] of timers.mock.calls) if (delay === 2_000) callback();
      for (const event of ["session_switch", "session_branch", "session_tree", "session_shutdown"]) {
        await h.handlers.get(event)![0]({}, child);
      }
      expect(h.active()).toContain("telegram_ask");
      expect(loadAccess().notifyMode).toBe("away");
      expect(loadDmOwner()?.sessionId).toBe("session-1");
      expect(listSessionStatuses()).toMatchObject([{ sessionId: "session-1", state: "running" }]);
      const result = await h.tools.get("telegram_send")!.execute("send", { chat_id: "42", text: "child" }, undefined, undefined, child);
      expect(result.isError).toBe(true);
      expect(messages).toEqual([]);
    } finally {
      timers.mockRestore();
      await h.handlers.get("session_shutdown")![0]({}, {});
      globalThis.fetch = previousFetch;
    }
  });

  test("filterSubagents off includes a headless task session", async () => {
    writeAccess({ enabled: true, filterSubagents: false });
    const h = harness(["yield"]);
    const ctx = { hasUI: false, agent: { kind: "sub" } };
    try {
      await startBridge(h, ctx);
      expect(loadDmOwner()?.sessionId).toBe("session-1");
      expect(listSessionStatuses()).toMatchObject([{ sessionId: "session-1" }]);
    } finally {
      await h.handlers.get("session_shutdown")![0]({}, ctx);
    }
  });
});

describe("durable session placement", () => {
  let previousFetch: typeof fetch;
  let calls: { method: string; chatId: string; name?: string; threadId?: number; text?: string }[];
  let onMessage: ((text: string) => void) | undefined;
  beforeEach(() => {
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42", controlThreadId: 98 });
    calls = [];
    let nextThreadId = 99;
    onMessage = undefined;
    previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const method = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ method, chatId: body.chat_id, name: body.name, threadId: body.message_thread_id, text: body.text });
      if (method === "sendMessage") onMessage?.(body.text);
      const result = method === "createForumTopic" ? { message_thread_id: nextThreadId++ } : { message_id: 7 };
      return Response.json({ ok: true, result });
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = previousFetch; });

  describe("on-demand session topics", () => {
    const notices: string[] = [];
    const ctx = {
      ui: { notify: (text: string) => { notices.push(text); } },
      sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
    };
    const other = { ...ctx, sessionManager: { getSessionId: () => "B", getSessionFile: () => "/tmp/B.jsonl" } };

    beforeEach(() => {
      notices.length = 0;
      writeAccess({ ...loadAccess(), topicsAuto: false });
    });

    test("local turns stay visible without creating a topic; /away attaches once and survives local input and resume", async () => {
      let h = harness([]);
      try {
        await startBridge(h);
        await h.handlers.get("before_agent_start")![0]({ prompt: "local", systemPrompt: [] }, ctx);
        await h.handlers.get("agent_end")![0]({ messages: [] }, ctx);

        expect(calls).toEqual([]);
        expect(listSessionStatuses()).toMatchObject([{ sessionId: "session-1", state: "idle" }]);
        expect(listSessionStatuses()[0].threadId).toBeUndefined();

        const away = h.commands.get("away")!;
        await away.handler("", ctx);

        expect(loadAccess().notifyMode).toBe("away");
        expect(listSessionStatuses()[0].threadId).toBe(99);
        expect(calls.at(-1)).toMatchObject({ method: "sendMessage", threadId: 99 });

        await h.handlers.get("input")![0]({ source: "interactive", text: "back" }, ctx);

        expect(loadAccess().notifyMode).toBeUndefined();
        expect(loadRegistry().threads["99"]).toMatchObject({ sessionId: "session-1", pid: process.pid });

        await away.handler("", ctx);
        await away.handler("", ctx);
        await h.handlers.get("session_shutdown")![0]({}, ctx);
        process.env.OMP_TELEGRAM_RESUME = resumeKey("/tmp/session-1.jsonl", "session-1");
        h = harness([]);
        await startBridge(h);

        expect(loadAccess().notifyMode).toBeUndefined();
        expect(calls.filter(({ method }) => method === "createForumTopic")).toHaveLength(1);
        expect(calls.at(-1)).toMatchObject({ method: "sendMessage", threadId: 99 });
        expect(listSessionStatuses()[0].threadId).toBe(99);
      } finally {
        await h.handlers.get("session_shutdown")![0]({}, ctx);
      }
    });

    test("auto defaults to on; manual mode can be set before enabling topics and switched back live", async () => {
      writeAccess({ enabled: true, allowFrom: ["42"], controlThreadId: 98 });
      const h = harness([]);
      const command = h.commands.get("telegram")!;
      try {
        await startBridge(h);
        await command.handler("topics auto status", ctx);
        expect(notices.at(-1)).toBe("telegram: topics auto on");

        await command.handler("topics auto off", ctx);
        await command.handler("topics on", ctx);
        await command.handler("topics auto invalid", ctx);

        expect(notices.at(-1)).toContain("usage:");
        expect(loadAccess()).toMatchObject({ topicsAuto: false, topicsChat: "42" });
        expect(calls.some(({ method }) => method === "createForumTopic")).toBe(false);

        await command.handler("topics auto on", ctx);
        await command.handler("topics auto off", ctx);

        expect(listSessionStatuses()[0].threadId).toBe(99);
        expect(loadRegistry().threads["99"].pid).toBe(process.pid);
        expect(calls.filter(({ method }) => method === "createForumTopic")).toHaveLength(1);
      } finally {
        await h.handlers.get("session_shutdown")![0]({}, ctx);
      }
    });

    test("/spawn requests only the initial thread; /away in another conversation preserves shared mirroring", async () => {
      process.env.OMP_TELEGRAM_SPAWN = "1";
      writeAccess({ ...loadAccess(), notifyMode: "always" });
      const h = harness([]);
      try {
        await startBridge(h);
        await h.handlers.get("session_switch")![0]({}, other);

        expect(loadRegistry().threads["99"]).toMatchObject({ sessionId: "session-1", pid: 0 });
        expect(listSessionStatuses()[0].threadId).toBeUndefined();
        expect(calls.filter(({ method }) => method === "createForumTopic")).toHaveLength(1);

        await h.commands.get("away")!.handler("", other);

        expect(loadAccess().notifyMode).toBe("always");
        expect(loadRegistry().threads["100"]).toMatchObject({ sessionId: "B", pid: process.pid });
        expect(listSessionStatuses()[0].threadId).toBe(100);
      } finally {
        await h.handlers.get("session_shutdown")![0]({}, other);
      }
    });

    test("a deleted topic is detached, not silently recreated by an outbound message", async () => {
      const h = harness([]);
      const respond = globalThis.fetch;
      try {
        await startBridge(h);
        await h.commands.get("away")!.handler("", ctx);
        globalThis.fetch = (async (input, init) => String(input).endsWith("/sendMessage")
          ? Response.json({ ok: false, error_code: 400, description: "TOPIC_ID_INVALID" }, { status: 400 })
          : respond(input, init)) as typeof fetch;

        const result = await h.tools.get("telegram_send")!.execute("send", { text: "gone" }, undefined, undefined, ctx);

        expect(result.isError).toBe(true);
        expect(loadRegistry().threads).toEqual({});
        expect(listSessionStatuses()[0].threadId).toBeUndefined();
        expect(calls.filter(({ method }) => method === "createForumTopic")).toHaveLength(1);
      } finally {
        globalThis.fetch = respond;
        await h.handlers.get("session_shutdown")![0]({}, ctx);
      }
    });

    test("/away during Core startup upgrades the pending lookup to one topic request", async () => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const core = { terminalId: "t1", createdMs: 1 };
      const factory = spyOn(herdrModule, "herdr").mockReturnValue({
        ...herdrModule.herdr({}), kind: "core",
        current: async () => {
          entered.resolve();
          await release.promise;
          return { workspaceId: "w1", label: "Alpha", terminalIds: ["t1"], core };
        },
      });
      const h = harness([]);
      const starting = startBridge(h);
      try {
        await entered.promise;

        const attaching = h.commands.get("away")!.handler("", ctx);
        release.resolve();
        await Promise.all([starting, attaching]);

        expect(calls.filter(({ method }) => method === "createForumTopic")).toMatchObject([{ name: "Alpha" }]);
        expect(loadAccess().notifyMode).toBe("away");
        expect(listSessionStatuses()[0]).toMatchObject({ threadId: 99, core });
      } finally {
        release.resolve();
        await starting;
        await h.handlers.get("session_shutdown")![0]({}, ctx);
        factory.mockRestore();
      }
    });

    test("a failed /away does not arm a fallback chat or prevent a later retry", async () => {
      writeAccess({ ...loadAccess(), notifyChat: "42" });
      const h = harness([]);
      const respond = globalThis.fetch;
      try {
        await startBridge(h);
        globalThis.fetch = (async () => Response.json({ ok: false, error_code: 403, description: "forbidden" }, { status: 403 })) as typeof fetch;

        await h.commands.get("away")!.handler("", ctx);

        expect(loadAccess().notifyMode).toBeUndefined();
        expect(notices.at(-1)).toContain("/away was not enabled");
        expect(loadRegistry().threads).toEqual({});

        globalThis.fetch = respond;
        await h.commands.get("away")!.handler("", ctx);

        expect(loadAccess().notifyMode).toBe("away");
        expect(listSessionStatuses()[0].threadId).toBe(99);
      } finally {
        globalThis.fetch = respond;
        await h.handlers.get("session_shutdown")![0]({}, ctx);
      }
    });

    test("a delayed /away response cannot attach to or arm the next conversation", async () => {
      const h = harness([]);
      const creating = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const respond = globalThis.fetch;
      await startBridge(h);
      globalThis.fetch = (async (input, init) => {
        if (String(input).endsWith("/createForumTopic")) {
          creating.resolve();
          await release.promise;
        }
        return respond(input, init);
      }) as typeof fetch;
      const pending = h.commands.get("away")!.handler("", ctx);
      try {
        await creating.promise;
        await h.handlers.get("session_switch")![0]({}, other);
        release.resolve();
        await pending;

        expect(loadAccess().notifyMode).toBeUndefined();
        expect(loadRegistry().threads).toEqual({});
        expect(listSessionStatuses()[0].sessionId).toBe("B");
        expect(listSessionStatuses()[0].threadId).toBeUndefined();
        expect(calls.some(({ method }) => method === "sendMessage")).toBe(false);
      } finally {
        release.resolve();
        await pending;
        await h.handlers.get("session_shutdown")![0]({}, other);
      }
    });
  });

  test("local navigation after a matching resume parks the old conversation; restart reclaims only its own thread", async () => {
    process.env.OMP_TELEGRAM_RESUME = resumeKey("/tmp/session-1.jsonl", "session-1");
    const first = harness([]);
    const other = { sessionManager: { getSessionId: () => "session-2", getSessionFile: () => "/tmp/session-2.jsonl" } };
    try {
      await startBridge(first);
      const initial = loadRegistry().threads["99"];
      await first.handlers.get("session_switch")![0]({}, {});
      expect(loadRegistry().threads["99"]).toEqual(initial);
      await first.handlers.get("message_start")![0]({
        message: { role: "user", content: '<telegram-message from_id="42" chat_id="42" chat_type="private" thread_id="77">prior turn</telegram-message>' },
      }, {});
      await first.handlers.get("agent_end")![0]({ messages: [] }, {});
      await first.tools.get("telegram_send")!.execute("send", { text: "same conversation" }, undefined, undefined, {});
      expect(calls.at(-1)).toMatchObject({ method: "sendMessage", threadId: 77 });
      await first.handlers.get("session_switch")![0]({}, other);
      expect(loadRegistry().threads["99"]).toEqual({ ...initial, pid: 0 });
      expect(loadRegistry().threads["100"]).toMatchObject({ pid: process.pid, sessionId: "session-2" });
      expect(loadDmOwner()?.sessionId).toBe("session-2");
      expect(listSessionStatuses()).toMatchObject([{ sessionId: "session-2", threadId: 100 }]);
      await first.tools.get("telegram_send")!.execute("send", { text: "second" }, undefined, undefined, other);
      expect(calls.at(-1)).toMatchObject({ method: "sendMessage", threadId: 100 });
    } finally {
      await first.handlers.get("session_shutdown")![0]({}, other);
    }
    expect(loadRegistry().threads["100"]).toMatchObject({ pid: 0, sessionId: "session-2" });
    expect(loadDmOwner()).toMatchObject({ pid: 0, sessionId: "session-2", sessionFile: "/tmp/session-2.jsonl" });
    expect(listSessionStatuses()).toEqual([]);
    const restarted = harness([]);
    try {
      await startBridge(restarted);
      expect(loadRegistry().threads["99"]).toMatchObject({ pid: process.pid, sessionId: "session-1" });
      expect(loadDmOwner()).toMatchObject({ pid: 0, sessionId: "session-2" });
      expect(calls.filter(({ method }) => method === "createForumTopic")).toHaveLength(2);
    } finally {
      await restarted.handlers.get("session_shutdown")![0]({}, {});
    }
  });

  test.each(["shutdown", "off"])("%s cannot be undone by a late welcome post", async (action) => {
    const greeting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const respond = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      if (String(input).endsWith("/sendMessage")) {
        greeting.resolve();
        await release.promise;
      }
      return respond(input, init);
    }) as typeof fetch;
    const h = harness([]);
    const starting = startBridge(h);
    try {
      await greeting.promise;

      if (action === "shutdown") await h.handlers.get("session_shutdown")![0]({}, {});
      else await h.commands.get("telegram")!.handler("off", { ui: { notify() {} } });
      release.resolve();
      await starting;

      expect(loadRegistry().threads["99"]).toMatchObject({ pid: 0, sessionId: "session-1" });
      expect(loadDmOwner()?.pid).not.toBe(process.pid);
      expect(listSessionStatuses()).toEqual([]);
      expect(existsSync(join(dir, "bot.lock"))).toBe(false);
    } finally {
      release.resolve();
      await starting;
      await h.handlers.get("session_shutdown")![0]({}, {});
    }
  });

  test("switch detaches the old topic, DM and status before the new topic is created", async () => {
    const h = harness([]);
    const creating = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const other = { sessionManager: { getSessionId: () => "B", getSessionFile: () => "/tmp/B.jsonl" } };
    await startBridge(h);
    const respond = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      if (String(input).endsWith("/createForumTopic")) {
        creating.resolve();
        await release.promise;
      }
      return respond(input, init);
    }) as typeof fetch;
    const switching = h.handlers.get("session_switch")![0]({}, other);
    try {
      await creating.promise;

      expect(loadRegistry().threads["99"]).toMatchObject({ pid: 0, sessionId: "session-1" });
      expect(loadDmOwner()).toMatchObject({ pid: process.pid, sessionId: "B" });
      expect(listSessionStatuses()).toEqual([]);
      release.resolve();
      await switching;
      expect(listSessionStatuses()).toMatchObject([{ sessionId: "B", threadId: 100 }]);
    } finally {
      release.resolve();
      await switching;
      await h.handlers.get("session_shutdown")![0]({}, other);
    }
  });

  test.each(["startup", "topics off", "restart"])("switch during Core lookup at %s keeps the new DM and status", async (action) => {
    if (action !== "topics off") writeAccess({ enabled: true, allowFrom: ["42"] });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let delay = action === "startup";
    const factory = spyOn(herdrModule, "herdr").mockReturnValue({
      ...herdrModule.herdr({}), kind: "core",
      current: async (file) => {
        if (delay && file === "/tmp/session-1.jsonl") {
          entered.resolve();
          await release.promise;
        }
        const id = file === "/tmp/B.jsonl" ? "B" : "A";
        return { workspaceId: id, label: id, terminalIds: ["t1"] };
      },
    });
    const h = harness([]);
    const a = {
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
    };
    const b = { ui: a.ui, sessionManager: { getSessionId: () => "B", getSessionFile: () => "/tmp/B.jsonl" } };
    const command = h.commands.get("telegram")!;
    let pending: unknown;
    try {
      if (action === "topics off") await startBridge(h);
      if (action === "restart") {
        await startBridge(h, b);
        await command.handler("own clear", b);
        await command.handler("off", b);
        await h.handlers.get("session_switch")![0]({}, a);
      }
      delay = true;

      pending = action === "startup" ? startBridge(h) : command.handler(action === "restart" ? "on" : "topics off", a);
      await entered.promise;
      await h.handlers.get("session_switch")![0]({}, b);
      release.resolve();
      await pending;

      expect(loadDmOwner()).toMatchObject({ pid: process.pid, sessionId: "B", workspaceId: "B" });
      expect(listSessionStatuses()).toMatchObject([{ sessionId: "B", chatId: "42" }]);
      expect(listSessionStatuses()[0].threadId).toBeUndefined();
    } finally {
      release.resolve();
      await pending;
      await h.handlers.get("session_shutdown")![0]({}, b);
      factory.mockRestore();
    }
  });

  test("a delayed, rate-limited reattachment notice cannot strand the waiting turn", async () => {
    const saved = {
      pid: 0, name: "Saved", cwd: process.cwd(), claimedAt: 1, sessionId: "session-1", sessionFile: "/tmp/session-1.jsonl",
    };
    saveRegistry({ version: 1, chatId: "42", threads: { "7": saved } });
    writeRouted(7, {
      message_id: 501, date: 1, chat: { id: 42, type: "private" }, from: { id: 42 },
      is_topic_message: true, message_thread_id: 7, text: "/rename Ready",
    });
    const notice = Promise.withResolvers<void>();
    const renamed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const respond = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.text?.includes("session reattached")) {
        notice.resolve();
        await release.promise;
        return Response.json({ ok: false, error_code: 429, description: "Too Many Requests" });
      }
      if (body.text?.startsWith("Session renamed:")) renamed.resolve();
      return respond(input, init);
    }) as typeof fetch;
    const h = harness([]);
    const starting = startBridge(h);
    try {
      await notice.promise;
      await renamed.promise;
      release.resolve();
      await starting;

      expect(h.sessionName()).toBe("Ready");
      expect(loadRegistry().threads["7"]).toMatchObject({ pid: process.pid, sessionId: "session-1" });
      expect(calls.some(({ method }) => method === "createForumTopic")).toBe(false);
    } finally {
      release.resolve();
      await starting;
      await h.handlers.get("session_shutdown")![0]({}, {});
    }
  });

  test("a live process owning the same file keeps its topic and DM pin", async () => {
    const owner = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    const live = {
      pid: owner.pid, name: "Live", cwd: process.cwd(), claimedAt: 1, sessionId: "previous", sessionFile: "/tmp/session-1.jsonl",
    };
    saveRegistry({ version: 1, chatId: "42", threads: { "7": live } });
    claimDmOwner(live);
    const h = harness([]);
    try {
      await startBridge(h);

      const result = await h.tools.get("telegram_send")!.execute("send", { text: "not mine" }, undefined, undefined, {
        sessionManager: { getSessionId: () => "session-1", getSessionFile: () => live.sessionFile },
      });

      expect(result.isError).toBe(true);
      expect(loadRegistry().threads).toEqual({ "7": live });
      expect(loadDmOwner()).toEqual(live);
      expect(listSessionStatuses()[0]?.threadId).toBeUndefined();
      expect(calls).toEqual([]);
    } finally {
      await h.handlers.get("session_shutdown")![0]({}, {});
      owner.kill();
      await owner.exited;
    }
  });

  test("session poll recovery remains fenced after stopping and reacquiring the same PID's lock", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=111:wiring-test\n");
    const recover = spyOn(bridgeModule, "recoverPendingResumes");
    const h = harness([]);
    const ctx = {
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
    };
    globalThis.fetch = (async (input, init) => {
      const method = String(input).split("/").pop();
      if (method === "getUpdates") {
        const pending = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () => pending.reject(init.signal?.reason), { once: true });
        return pending.promise;
      }
      return Response.json({ ok: true, result: method === "getMe" ? { username: "test_bot" } : true });
    }) as typeof fetch;
    try {
      await h.handlers.get("session_start")![0]({}, ctx);
      const oldEpoch = recover.mock.calls[0][1];
      expect(oldEpoch()).toBe(true);
      await h.commands.get("telegram")!.handler("on", ctx);
      expect(recover.mock.calls).toHaveLength(1);
      await h.commands.get("telegram")!.handler("off", ctx);
      expect(oldEpoch()).toBe(false);
      await h.commands.get("telegram")!.handler("on", ctx);
      expect(recover.mock.calls[1][1]()).toBe(true);
      expect(oldEpoch()).toBe(false);
    } finally {
      await h.handlers.get("session_shutdown")![0]({}, ctx);
      recover.mockRestore();
    }
  });

  test.each(["missing", "throw"])("Classic keeps a separately resolved agent name and profile when space is %s", async (failure) => {
    const prior = process.env.OMP_PROFILE;
    process.env.OMP_PROFILE = "work";
    const backend = herdrModule.herdr({});
    const factory = spyOn(herdrModule, "herdr").mockReturnValue({
      ...backend,
      kind: "classic",
      current: async () => {
        if (failure === "throw") throw new Error("workspace unavailable");
        return undefined;
      },
      fallbackAgentName: async (file) => file === "/tmp/session-1.jsonl" ? "Agent A" : undefined,
    });
    const h = harness([]);
    try {
      await startBridge(h);
      expect(calls[0]).toMatchObject({ method: "createForumTopic", name: "Agent A" });
      expect(loadRegistry().threads["99"]).toMatchObject({ profile: "work", name: "Agent A" });
      expect(loadDmOwner()?.profile).toBe("work");
    } finally {
      await h.handlers.get("session_shutdown")![0]({}, {});
      factory.mockRestore();
      if (prior === undefined) delete process.env.OMP_PROFILE;
      else process.env.OMP_PROFILE = prior;
    }
  });

  test("off parks the topic, DM and status and cannot reconnect on navigation", async () => {
    const h = harness([]);
    await startBridge(h);
    const existing = loadRegistry().threads["99"];
    await h.commands.get("telegram")!.handler("off", { ui: { notify() {} } });
    calls.length = 0;
    const other = { sessionManager: { getSessionId: () => "B", getSessionFile: () => "/tmp/B.jsonl" } };
    await h.handlers.get("session_switch")![0]({}, other);
    await h.handlers.get("before_agent_start")![0]({ prompt: "new turn", systemPrompt: [] }, other);
    expect(loadRegistry().threads).toEqual({ "99": { ...existing, pid: 0 } });
    expect(loadDmOwner()?.pid).not.toBe(process.pid);
    expect(listSessionStatuses()).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("shutdown detaches every route before waiting for Telegram to tidy a topic", async () => {
    writeAccess({ ...loadAccess(), topicsTidy: true });
    const h = harness([]);
    await startBridge(h);
    const deleting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    globalThis.fetch = (async () => {
      deleting.resolve();
      await release.promise;
      return Response.json({ ok: true, result: true });
    }) as typeof fetch;

    const shutdown = h.handlers.get("session_shutdown")![0]({}, {});
    try {
      await deleting.promise;

      expect(loadRegistry().threads["99"]).toMatchObject({ pid: 0, tidyingPid: process.pid });
      expect(loadDmOwner()?.pid).toBe(0);
      expect(listSessionStatuses()).toEqual([]);
    } finally {
      release.resolve();
      await shutdown;
    }
    expect(loadRegistry().threads).toEqual({});
  });

  test("a host change while Telegram tidies a DM preserves the new owner's claim and spool", async () => {
    writeAccess({ ...loadAccess(), topicsTidy: true });
    const h = harness([]);
    await startBridge(h);
    const foreign = { pid: process.pid, sessionId: "new", name: "new owner", cwd: "/other", claimedAt: 123 };
    globalThis.fetch = (async (input) => {
      if (String(input).endsWith("/deleteForumTopic")) {
        saveRegistry({ version: 1, chatId: "43", threads: { "99": foreign } });
        writeInboundReceipt(99, { message_id: 501, date: 1, chat: { id: 43, type: "private" }, message_thread_id: 99 });
      }
      return Response.json({ ok: true, result: true });
    }) as typeof fetch;
    await h.handlers.get("session_shutdown")![0]({}, {});
    expect(loadRegistry().threads["99"]).toEqual(foreign);
    expect(readInboundReceipt(99)?.chatId).toBe(43);
  });

  test.each(["local", "external"])("a %s host change never addresses the previous number in the new chat", async (source) => {
    const group = "-1000123456789";
    writeAccess({ ...loadAccess(), groups: { [group]: { requireMention: false, allowFrom: [] } } });
    const h = harness([]);
    const ctx = {
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
    };
    try {
      await startBridge(h);
      const attached = Promise.withResolvers<string>();
      onMessage = attached.resolve;
      if (source === "local") await h.commands.get("telegram")!.handler(`topics ${group}`, ctx);
      else saveAccess({ ...loadAccess(), topicsChat: group });
      await attached.promise;
      await nextTurn();
      await h.tools.get("telegram_send")!.execute("send", { text: "new host" }, undefined, undefined, ctx);
      expect(loadRegistry()).toMatchObject({ chatId: group, threads: { "100": { sessionId: "session-1" } } });
      expect(listSessionStatuses()[0]).toMatchObject({ chatId: group, threadId: 100 });
      expect(calls.at(-1)).toMatchObject({ method: "sendMessage", chatId: group, threadId: 100, text: "new host" });
      expect(calls.some(({ chatId, threadId }) => chatId === group && threadId === 99)).toBe(false);
    } finally {
      await h.handlers.get("session_shutdown")![0]({}, ctx);
    }
  });

  test.each(["local", "external"])("a %s switch to DM no longer defaults to the still-allowed previous group", async (source) => {
    const group = "-1000123456789";
    writeAccess({ ...loadAccess(), topicsChat: group, groups: { [group]: { requireMention: false, allowFrom: [] } } });
    const h = harness([]);
    const ctx = {
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
    };
    const send = (text: string) => h.tools.get("telegram_send")!.execute("send", { text }, undefined, undefined, ctx);
    try {
      await startBridge(h);
      await h.handlers.get("message_start")![0]({
        message: { role: "user", content: `<telegram-message from_id="42" chat_id="${group}" chat_type="supergroup" thread_id="99">hello</telegram-message>` },
      }, ctx);
      await h.handlers.get("agent_end")![0]({ messages: [] }, ctx);
      await send("same host");
      expect(calls.at(-1)).toMatchObject({ chatId: group, threadId: 99 });
      calls.length = 0;
      const attached = Promise.withResolvers<void>();
      onMessage = (text) => { if (text.includes("omp session attached")) attached.resolve(); };
      if (source === "local") {
        await h.commands.get("telegram")!.handler("topics on", ctx);
      } else {
        saveAccess({ ...loadAccess(), topicsChat: "42" });
        // The next tool call can precede the access.json watcher.
        await send("private immediately");
      }
      await attached.promise;
      await nextTurn();
      await send("private after attachment");
      expect(calls.some(({ chatId }) => chatId === group)).toBe(false);
      expect(calls.at(-1)).toMatchObject({ method: "sendMessage", chatId: "42", threadId: 100, text: "private after attachment" });
    } finally {
      await h.handlers.get("session_shutdown")![0]({}, ctx);
    }
  });

  test("same-file tree navigation during a new host's welcome post still installs the route watcher", async () => {
    const group = "-1000123456789";
    writeAccess({ ...loadAccess(), topicsChat: group, groups: { [group]: { requireMention: false, allowFrom: [] } } });
    const h = harness([]);
    const greeting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const renamed = Promise.withResolvers<void>();
    try {
      await startBridge(h);
      const respond = globalThis.fetch;
      globalThis.fetch = (async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (String(input).endsWith("/sendMessage") && body.message_thread_id === 100 && body.text.includes("omp session attached")) {
          greeting.resolve();
          await release.promise;
        }
        return respond(input, init);
      }) as typeof fetch;
      onMessage = (text) => { if (text.startsWith("Session renamed:")) renamed.resolve(); };
      saveAccess({ ...loadAccess(), topicsChat: "42" });
      await greeting.promise;
      await h.handlers.get("session_tree")![0]({}, {});
      writeRouted(100, {
        message_id: 501, date: 1, chat: { id: 42, type: "private" }, from: { id: 42 },
        is_topic_message: true, message_thread_id: 100, text: "/rename Still connected",
      });
      release.resolve();
      await renamed.promise;
      expect(h.sessionName()).toBe("Still connected");
      expect(calls.filter(({ method }) => method === "createForumTopic")).toHaveLength(2);
    } finally {
      release.resolve();
      await h.handlers.get("session_shutdown")![0]({}, {});
    }
  });

  test.each(["switch", "transfer", "revoke"])("a DM pending at %s revalidates the live owner and authorization", async (action) => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness([]);
    await startBridge(h);
    const admitted = Promise.withResolvers<InboundDelivery>();
    const deliver = InboundDelivery.prototype.deliver;
    const intercepted = spyOn(InboundDelivery.prototype, "deliver").mockImplementation(function (this: InboundDelivery, message) {
      const pending = deliver.call(this, message);
      admitted.resolve(this);
      return pending;
    });
    try {
      writeRouted(DM_ROUTE_KEY, {
        message_id: 501, date: 1, chat: { id: 42, type: "private" }, from: { id: 42 }, text: "intended for A",
      });
      const incoming = await admitted.promise;
      if (action === "switch") {
        await h.handlers.get("session_switch")![0]({}, {
          sessionManager: { getSessionId: () => "B", getSessionFile: () => "/tmp/B.jsonl" },
        });
      } else if (action === "transfer") {
        claimDmOwner({ ...loadDmOwner()!, pid: 123456, sessionId: "foreign", sessionFile: "/tmp/foreign.jsonl" }, { force: true });
      } else {
        writeAccess({ enabled: true, allowFrom: [] });
      }
      await expect(incoming.flush()).rejects.toThrow("authorization changed");
      expect(h.submitted).toEqual([]);
      expect(calls.some(({ method }) => method === "sendChatAction")).toBe(false);
      await nextTurn();
    } finally {
      intercepted.mockRestore();
      await h.handlers.get("session_shutdown")![0]({}, {});
    }
  });

  test("a session without a thread or DM ownership publishes no route", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    claimDmOwner({ pid: 123456, cwd: "/tmp", name: "foreign", claimedAt: 1, sessionId: "other" });
    const h = harness([]);
    try {
      await startBridge(h);
      const status = listSessionStatuses()[0];
      expect(status.sessionId).toBe("session-1");
      expect(status.chatId).toBeUndefined();
      expect(status.threadId).toBeUndefined();
    } finally {
      await h.handlers.get("session_shutdown")![0]({}, {});
    }
  });

  test.each(["group", "dm"])("owner card %s executes against the routed session but only replies in private", async (route) => {
    const group = "-1000123456789";
    const chatId = route === "group" ? group : "42";
    const threadId = route === "group" ? 99 : undefined;
    writeAccess({
      enabled: true, allowFrom: ["42"], topicsChat: route === "group" ? group : undefined,
      groups: { [group]: { requireMention: true, allowFrom: [] } },
    });
    const h = harness([]);
    let busy = false;
    let stopped = false;
    const prompts: PromptTarget[] = [];
    const picker = spyOn(TelegramPromptController.prototype, "ask").mockImplementation(async (target, questions) => {
      prompts.push(target);
      const question = questions[0];
      return { status: "answered", answers: [{ id: question.id, question: question.question, selectedOptions: [question.options[0].label] }] };
    });
    const model = { provider: "test", id: "operator-only" };
    try {
      await startBridge(h, {
        isIdle: () => !busy,
        abort: () => { stopped = true; },
        compact: async () => { throw new Error("private compact detail"); },
        models: { current: () => model, list: () => [model], resolve: () => model },
      });
      const status = listSessionStatuses()[0];
      expect(status.chatId).toBe(chatId);
      expect(status.threadId).toBe(threadId);
      calls.length = 0;
      const send = async (command: string, id: number) => {
        const response = Promise.withResolvers<string>();
        onMessage = response.resolve;
        writeRouted(threadId ?? DM_ROUTE_KEY, {
          message_id: id, date: 1, from: { id: 42 },
          chat: { id: Number(chatId), type: route === "group" ? "supergroup" : "private" },
          ...(threadId == null ? {} : { is_topic_message: true, message_thread_id: threadId }),
          text: `/${command}`,
          bridge_callback_id: sessionCardCallbackId({
            pid: process.pid, sessionId: status.sessionId, chatId, threadId, originPrivate: true, queryId: String(id),
          }),
        });
        return await response.promise;
      };
      expect(await send("model", 1)).toContain("Model set to test/operator-only");
      expect(await send("thinking", 2)).toContain("Thinking level set to");
      expect(await send("compact", 3)).toContain("private compact detail");
      busy = true;
      expect(await send("stop", 4)).toBe("Stopped.");
      expect(stopped).toBe(true);
      expect(prompts).toEqual([
        { responderId: "42", chatId: "42", chatType: "private" },
        { responderId: "42", chatId: "42", chatType: "private" },
      ]);
      expect(calls.every((call) => call.chatId === "42" && call.threadId == null)).toBe(true);
      expect(h.submitted).toEqual([]);
    } finally {
      picker.mockRestore();
      await h.handlers.get("session_shutdown")![0]({}, {});
    }
  });

  test("Core follows idle renames, avoids live collisions and preserves confirmed placement through failure and restart", async () => {
    const initial = {
      workspaceId: "w1", label: "Alpha", terminalIds: ["t1", "t2"],
      core: { terminalId: "t1", tabId: "a1", folder: "/project", createdMs: 1 },
    };
    const renamed = { ...initial, label: "Beta", core: { ...initial.core, tabId: "a2" } };
    let placement: herdrModule.CurrentSpace | undefined = initial;
    const backend = herdrModule.herdr({});
    const factory = spyOn(herdrModule, "herdr").mockReturnValue({
      ...backend, kind: "core", current: async () => placement, doctor: async () => ["Core diagnostic"],
    });
    const intervals = spyOn(globalThis, "setInterval");
    const tick = async () => {
      for (const [callback, delay] of intervals.mock.calls) if (delay === 30_000) callback();
      await nextTurn();
    };
    saveRegistry({ version: 1, chatId: "42", threads: {
      "7": { pid: process.pid, cwd: "/foreign", name: "Alpha", claimedAt: 1 },
      "8": { pid: process.pid, cwd: "/other", name: "Beta", claimedAt: 2 },
    } });
    let h = harness([]);
    try {
      await startBridge(h);
      expect(calls[0]).toMatchObject({ method: "createForumTopic", name: `Alpha-${process.pid}` });
      expect(loadRegistry().threads["99"]).toMatchObject({
        workspaceId: "w1", workspaceLabel: "Alpha", workspaceTerminalIds: ["t1", "t2"], core: initial.core,
      });
      placement = renamed;
      await tick();
      const confirmed = loadRegistry().threads["99"];
      expect(confirmed).toMatchObject({ workspaceLabel: "Beta", core: renamed.core, name: `Beta-${process.pid}` });
      expect(loadDmOwner()?.core).toEqual(renamed.core);
      expect(listSessionStatuses()[0]?.core).toEqual(renamed.core);
      await tick();
      placement = undefined;
      await tick();
      expect(loadRegistry().threads["99"]).toEqual(confirmed);
      const partial = {
        workspaceId: "w1", label: "fallback", terminalIds: ["t1"], partial: true as const,
        core: { terminalId: "t1", createdMs: 1 },
      };
      placement = partial;
      await tick();
      expect(loadRegistry().threads["99"]).toEqual(confirmed);
      for (const incomplete of [undefined, partial]) {
        placement = incomplete;
        await h.handlers.get("session_shutdown")![0]({}, {});
        h = harness([]);
        await startBridge(h);
        expect(loadRegistry().threads["99"]).toEqual(confirmed);
      }
      expect(calls.filter(({ method }) => method === "editForumTopic").map((call) => call.name)).toEqual([`Beta-${process.pid}`]);
      writeFileSync(join(dir, "daemon.json"), JSON.stringify({
        pid: process.pid, version: packageVersion, startedAt: Date.now(), backend: "classic",
      }));
      const notices: string[] = [];
      await h.commands.get("telegram")!.handler("doctor", { ui: { notify: (message: string) => notices.push(message) } });
      expect(notices.join(" ")).toContain("Core diagnostic");
      expect(notices.join(" ")).toContain("Herdr backend: classic (this session: core)");
      writeFileSync(join(dir, "daemon.json"), JSON.stringify({
        pid: process.pid, version: packageVersion, startedAt: Date.now(), backend: "core", coreVerified: false,
      }));
      await h.commands.get("telegram")!.handler("doctor", { ui: { notify: (message: string) => notices.push(message) } });
      expect(notices.at(-1)).toContain("terminal control unavailable");
      expect(notices.at(-1)).toContain("live Herdr App terminal with /telegram daemon restart");
    } finally {
      intervals.mockRestore();
      await h.handlers.get("session_shutdown")![0]({}, {});
      factory.mockRestore();
    }
  });

  test("turning topics off keeps idle Core placement updates for the DM owner", async () => {
    const intervals = spyOn(globalThis, "setInterval");
    let tabId = "a";
    const factory = spyOn(herdrModule, "herdr").mockReturnValue({
      ...herdrModule.herdr({}), kind: "core",
      current: async () => ({
        workspaceId: "w1", label: "Alpha", terminalIds: ["t1"],
        core: { terminalId: "t1", createdMs: 1, serverId: "server", profile: "default", tabId },
      }),
    });
    const ctx = {
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
    };
    const h = harness([]);
    try {
      await startBridge(h);
      const before = intervals.mock.calls.length;
      await h.commands.get("telegram")!.handler("topics off", ctx);
      tabId = "b";
      for (const [callback, delay] of intervals.mock.calls.slice(before)) if (delay === 30_000) callback();
      await nextTurn();

      expect(loadRegistry().threads["99"].pid).toBe(0);
      expect(loadDmOwner()?.core?.tabId).toBe("b");
      expect(listSessionStatuses()[0]).toMatchObject({ core: { tabId: "b" }, chatId: "42" });
    } finally {
      intervals.mockRestore();
      await h.handlers.get("session_shutdown")![0]({}, ctx);
      factory.mockRestore();
    }
  });

  test.each([false, true])("a topic-less Core session publishes its terminal for discovery (manual topics: %s)", async (manual) => {
    writeAccess({ enabled: true, allowFrom: ["42"], ...(manual ? { topicsChat: "42", topicsAuto: false } : {}) });
    const core = { terminalId: "t1", createdMs: 123 };
    const backend = herdrModule.herdr({});
    const factory = spyOn(herdrModule, "herdr").mockReturnValue({
      ...backend, kind: "core", current: async () => ({ workspaceId: "w1", label: "Alpha", terminalIds: ["t1"], core }),
    });
    const h = harness([]);
    try {
      await startBridge(h);
      expect(listSessionStatuses()[0]?.core).toEqual(core);
      expect(loadDmOwner()?.core).toEqual(core);
      expect(calls).toEqual([]);
    } finally {
      await h.handlers.get("session_shutdown")![0]({}, {});
      factory.mockRestore();
    }
  });
});

describe("topic-name settings wiring", () => {
  test.each(["session", "space"] as const)("%s mode controls creation and edits; enabling session works without restart", async (mode) => {
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42", controlThreadId: 98, topicsNames: mode });
    const h = harness(["read"]);
    h.rename("Session title");
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const edited = Promise.withResolvers<Record<string, unknown>>();
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const method = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ method, body });
      if (method === "editForumTopic") edited.resolve(body);
      const result = method === "createForumTopic" ? { message_thread_id: 99 } : { message_id: 7 };
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }) as typeof fetch;
    try {
      await startBridge(h);
      expect(calls.find((call) => call.method === "createForumTopic")?.body.name).toBe(
        mode === "session" ? "Session title" : basename(process.cwd()),
      );
      h.rename("Renamed session");
      await h.handlers.get("agent_end")?.[0]?.({ type: "agent_end", willContinue: true }, {});
      if (mode === "space") {
        expect(calls.filter((call) => call.method === "editForumTopic")).toEqual([]);
        await h.commands.get("telegram")!.handler("topics names session", { ui: { notify() {} } });
      }
      expect(await edited.promise).toMatchObject({ chat_id: "42", message_thread_id: 99, name: "Renamed session" });
    } finally {
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, {});
      globalThis.fetch = previousFetch;
    }
  });
  test("mode changes from another session restore space once and wake an idle space session", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42", controlThreadId: 98, topicsNames: "session" });
    const h = harness(["read"]);
    h.rename("Session title");
    const restored = Promise.withResolvers<Record<string, unknown>>();
    const resumed = Promise.withResolvers<Record<string, unknown>>();
    const edits: Record<string, unknown>[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const method = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (method === "editForumTopic") {
        edits.push(body);
        if (body.name === basename(process.cwd())) restored.resolve(body);
        else resumed.resolve(body);
      }
      const result = method === "createForumTopic" ? { message_thread_id: 99 } : { message_id: 7 };
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }) as typeof fetch;
    try {
      await startBridge(h);
      saveAccess({ ...loadAccess(), topicsNames: "space" });
      expect((await restored.promise).name).toBe(basename(process.cwd()));
      h.rename("Changed while in space");
      await h.handlers.get("agent_end")?.[0]?.({ type: "agent_end", willContinue: true }, {});
      saveAccess({ ...loadAccess(), topicsNames: "session" });
      expect((await resumed.promise).name).toBe("Changed while in space");
      expect(edits.map((edit) => edit.name)).toEqual([basename(process.cwd()), "Changed while in space"]);
    } finally {
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, {});
      globalThis.fetch = previousFetch;
    }
  });

  test("topics names validates and persists the mode, reports it beside tidy, and rejects the retired set key", async () => {
    writeAccess({ topicsChat: "42" });
    const h = harness(["read"]);
    const notices: string[] = [];
    const ctx = { ui: { notify: (text: string) => { notices.push(text); } } };
    await h.commands.get("telegram")!.handler("topics names", ctx);
    expect(notices.at(-1)).toBe("telegram: topics names space");
    await h.commands.get("telegram")!.handler("topics names session", ctx);
    expect(loadAccess().topicsNames).toBe("session");
    await h.commands.get("telegram")!.handler("topics status", ctx);
    expect(notices.at(-1)).toContain("tidy: off · names: session");
    await h.commands.get("telegram")!.handler("topics names project", ctx);
    expect(notices.at(-1)).toBe("usage: /telegram topics names session | space");
    expect(loadAccess().topicsNames).toBe("session");
    await h.commands.get("telegram")!.handler("set topicNames space", ctx);
    expect(notices.at(-1)).toContain('set: unknown key "topicNames"');
    expect(loadAccess().topicsNames).toBe("session");
    await h.commands.get("telegram")!.handler("topics names space", ctx);
    expect(loadAccess().topicsNames).toBe("space");
  });
});

describe("session rename wiring", () => {
  test.each(["session", "space"] as const)("/rename in %s mode calls the real session API", async (mode) => {
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42", controlThreadId: 98, topicsNames: mode });
    const h = harness(["read"]);
    const replied = Promise.withResolvers<string>();
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const method = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ method, body });
      if (method === "sendMessage" && String(body.text).startsWith("Session renamed:")) replied.resolve(String(body.text));
      const result = method === "createForumTopic" ? { message_thread_id: 99 } : { message_id: 7 };
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }) as typeof fetch;
    try {
      await startBridge(h);
      calls.length = 0;
      writeRouted(99, {
        message_id: 1, date: 1, from: { id: 42 }, chat: { id: 42, type: "private" },
        is_topic_message: true, message_thread_id: 99, text: "/rename@omp_bot New session name",
      });
      expect(await replied.promise).toBe(
        `Session renamed: New session name${mode === "space" ? "\nTopic keeps the space name. Use /telegram topics names session to follow session names." : ""}`,
      );
      expect(h.sessionName()).toBe("New session name");
      if (mode === "space") expect(calls.filter((call) => call.method === "editForumTopic")).toEqual([]);
    } finally {
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, {});
      globalThis.fetch = previousFetch;
    }
  });
});

describe("extension wiring", () => {
  test.each(["on", "off"])("%s preserves settings changed by another session", async (command) => {
    writeAccess({ enabled: false, allowFrom: ["42"] });
    const h = harness(["read"]);
    const ctx = { ui: { notify() {} } };
    await h.commands.get("telegram")!.handler("status", ctx);
    writeAccess({
      enabled: false,
      allowFrom: ["43"],
      groups: { "-100123": { requireMention: true, allowFrom: ["43"] } },
      richMessages: "auto",
    });
    await h.commands.get("telegram")!.handler(command, ctx);
    expect(loadAccess()).toMatchObject({
      enabled: command === "on",
      allowFrom: ["43"],
      groups: { "-100123": { requireMention: true, allowFrom: ["43"] } },
      richMessages: "auto",
    });
  });
  test("status and doctor read the real poll lock instead of guessing from liveness", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42" });
    const h = harness(["read"]);
    const notices: string[] = [];
    const ctx = { ui: { notify: (message: string) => notices.push(message) } };
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const method = String(input).split("/").pop();
      const result = method === "getMe" ? { username: "tbomp_bot", has_topics_enabled: true } : {};
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }) as typeof fetch;
    // A real daemon is a separate process, so the lock owner must not be this pid.
    const daemon = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      await startBridge(h);
      writeFileSync(
        join(dir, "daemon.json"),
        JSON.stringify({ pid: daemon.pid, version: packageVersion, startedAt: Date.now() }),
      );
      // A live daemon holding the lock is the healthy arrangement: this session
      // polls nothing and must not be reported as an outage.
      writeFileSync(
        join(dir, "bot.lock"),
        `${daemon.pid}\n${JSON.stringify({ name: "telegram-daemon", pid: daemon.pid, startedAt: Date.now(), nonce: "n" })}\n`,
      );
      notices.length = 0;
      await h.commands.get("telegram")!.handler("status", ctx);
      expect(notices[0]).toContain("Bridge: running · the daemon polls");
      expect(notices[0]).toContain("Session poller: stopped");

      notices.length = 0;
      await h.commands.get("telegram")!.handler("doctor", ctx);
      expect(notices[0]).toContain(`Poll lock: pid ${daemon.pid} (telegram-daemon) · alive`);
      expect(notices[0]).not.toContain("malformed");
      // getMe during doctor hydrates the flag status reported as unknown before.
      notices.length = 0;
      await h.commands.get("telegram")!.handler("status", ctx);
      expect(notices[0]).toContain("DM topic-mode: on");

      // A daemon alive but backing off holds no lock, so nothing is polling.
      rmSync(join(dir, "bot.lock"), { force: true });
      notices.length = 0;
      await h.commands.get("telegram")!.handler("status", ctx);
      expect(notices[0]).toContain("Bridge: stopped · nothing holds the poll lock");
    } finally {
      daemon.kill();
      globalThis.fetch = previousFetch;
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, {});
    }
  });


  test("rich formatting survives command reload, rejects invalid input, and respects literal/file sends", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], profile: "daemon" });
    const first = harness(["read"]);
    const ctx = { ui: { notify() {} } };
    await first.commands.get("telegram")!.handler("set richMessages auto", ctx);
    await first.commands.get("telegram")!.handler("set richMessages AUTO", ctx);
    expect(loadAccess().richMessages).toBe("auto");

    const h = harness(["read"]);
    const calls: Array<{ method: string; payload?: Record<string, unknown> }> = [];
    const filesDir = mkdtempSync(join(tmpdir(), "omp-tg-rich-files-"));
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const method = String(input).split("/").pop()!;
      calls.push({ method, payload: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }));
    }) as typeof fetch;
    try {
      await startBridge(h);
      const source = "| Name | State |\n| --- | --- |\n| build | ready |";
      calls.length = 0;
      const tool = h.tools.get("telegram_send")!;
      await tool.execute("rich", { chat_id: "42", text: source }, undefined, undefined, {});
      expect(calls).toEqual([{ method: "sendRichMessage", payload: { chat_id: "42", rich_message: { markdown: source } } }]);
      await h.commands.get("telegram")!.handler("set richMessages on", ctx);
      calls.length = 0;
      await tool.execute("literal", { chat_id: "42", text: source, format: "text" }, undefined, undefined, {});
      expect(calls).toEqual([{ method: "sendMessage", payload: { chat_id: "42", text: source } }]);

      writeFileSync(join(dir, "access.json"), JSON.stringify({ ...loadAccess(), richMessages: "corrupt" }));
      await h.commands.get("telegram")!.handler("status", ctx); // Reload hand-edited policy.
      calls.length = 0;
      await tool.execute("corrupt", { chat_id: "42", text: source }, undefined, undefined, {});
      expect(calls[0].method).toBe("sendMessage");
      expect(calls[0].payload?.parse_mode).toBe("MarkdownV2");

      const file = join(filesDir, "report.txt");
      writeFileSync(file, "report");
      calls.length = 0;
      const result = await tool.execute("file", { chat_id: "42", text: "", files: [file] }, undefined, undefined, {});
      expect(result.isError).toBeUndefined();
      expect(calls.map((c) => c.method)).toEqual(["sendDocument"]);
      calls.length = 0;
      const denied = await tool.execute("denied", { chat_id: "43", text: source }, undefined, undefined, {});
      expect(denied.isError).toBe(true);
      expect(calls).toEqual([]);
    } finally {
      rmSync(filesDir, { recursive: true, force: true });
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, {
        sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
      });
      globalThis.fetch = previousFetch;
    }
  });

  test("registers telegram_ask and the /away command", () => {
    const h = harness(["ask", "read"]);
    expect(h.tools.has("telegram_ask")).toBe(true);
    expect(h.commands.has("away")).toBe(true);
  });

  test("startup auto-claims DM ownership and refreshes it without topics enabled", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask"]);
    await startBridge(h);
    expect(loadDmOwner()).toMatchObject({
      pid: process.pid,
      sessionId: "session-1",
      sessionFile: "/tmp/session-1.jsonl",
    });

    const switchedCtx = {
      hasUI: true,
      ui: { notify() {} },
      sessionManager: {
        getSessionId: () => "session-2",
        getSessionFile: () => "/tmp/session-2.jsonl",
      },
    };
    await h.handlers.get("session_switch")?.[0]?.({ type: "session_switch" }, switchedCtx);
    expect(loadDmOwner()).toMatchObject({
      pid: process.pid,
      sessionId: "session-2",
      sessionFile: "/tmp/session-2.jsonl",
    });
    await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, switchedCtx);
  });

  test("task subagent completion cannot replace the parent routing identity", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42" });
    const h = harness(["read", "yield"]);
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const method = String(input).split("/").pop();
      const result = method === "createForumTopic" ? { message_thread_id: 99 } : { message_id: 7 };
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }) as typeof fetch;
    try {
      await startBridge(h);
      expect(loadRegistry().threads["99"]?.sessionFile).toBe("/tmp/session-1.jsonl");
      expect(loadDmOwner()?.sessionFile).toBe("/tmp/session-1.jsonl");

      await h.handlers.get("agent_end")?.[0]?.(
        { type: "agent_end", messages: [] },
        {
          hasUI: false,
          isIdle: () => true,
          sessionManager: {
            getSessionId: () => "child-session",
            getSessionFile: () => "/tmp/child-session.jsonl",
          },
        },
      );

      expect(loadRegistry().threads["99"]?.sessionFile).toBe("/tmp/session-1.jsonl");
      expect(loadDmOwner()?.sessionFile).toBe("/tmp/session-1.jsonl");
    } finally {
      await h.handlers.get("session_shutdown")?.[0]?.(
        { type: "session_shutdown" },
        { sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" } },
      );
      globalThis.fetch = previousFetch;
    }
  });

  test("a subagent without the yield tool never claims a topic", async () => {
    // omp 18.10.2 dropped yield from task subagents; each one got its own topic.
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42" });
    writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=111:wiring-test\n");
    writeFileSync(join(dir, "daemon.json"), JSON.stringify({ pid: process.pid, version: packageVersion, startedAt: Date.now() }));
    const h = harness(["read", "bash"]);
    const methods: string[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const method = String(input).split("/").pop()!;
      methods.push(method);
      const result = method === "createForumTopic" ? { message_thread_id: 99 } : { message_id: 7 };
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }) as typeof fetch;
    const childCtx = {
      hasUI: false,
      agent: { kind: "sub", id: "0-Explore", name: "explore", depth: 1, parentId: "Main" },
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "child-session", getSessionFile: () => "/tmp/child-session.jsonl" },
    };
    try {
      await h.handlers.get("session_start")?.[0]?.({ type: "session_start" }, childCtx);
      await h.handlers.get("before_agent_start")?.[0]?.(
        { type: "before_agent_start", prompt: "subagent turn", systemPrompt: [] },
        childCtx,
      );
      expect(methods).not.toContain("createForumTopic");
      expect(loadRegistry().threads).toEqual({});
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test("task subagent shutdown leaves the parent's poll lock and DM owner alone (#83)", async () => {
    // Session-poller path: no topics chat, so no daemon.
    writeAccess({ enabled: true, allowFrom: ["42"] });
    writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=111:wiring-test\n");
    // Two real factories in one process, as omp loads them for parent and task child.
    const parent = harness(["ask"]);
    const child = harness(["read", "yield"]);
    const parentCtx = {
      sessionManager: { getSessionId: () => "parent-session", getSessionFile: () => "/tmp/parent-session.jsonl" },
    };
    const childCtx = {
      hasUI: false,
      sessionManager: { getSessionId: () => "child-session", getSessionFile: () => "/tmp/child-session.jsonl" },
    };
    const lockPath = join(dir, "bot.lock");
    let pollSignal: AbortSignal | undefined;
    let polling!: () => void;
    const pollStarted = new Promise<void>((resolve) => (polling = resolve));
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const method = String(input).split("/").pop();
      if (method === "getUpdates") {
        const signal = init?.signal ?? undefined;
        pollSignal = signal;
        polling();
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      const result = method === "getMe" ? { username: "tbomp_bot" } : true;
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }) as typeof fetch;
    try {
      await parent.handlers.get("session_start")?.[0]?.({ type: "session_start" }, parentCtx);
      await pollStarted;
      expect(existsSync(lockPath)).toBe(true);
      expect(loadDmOwner()?.sessionFile).toBe("/tmp/parent-session.jsonl");

      await child.handlers.get("session_start")?.[0]?.({ type: "session_start" }, childCtx);
      await child.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, childCtx);

      expect(existsSync(lockPath)).toBe(true);
      expect(loadDmOwner()?.sessionFile).toBe("/tmp/parent-session.jsonl");
      expect(pollSignal?.aborted).toBe(false);
    } finally {
      await parent.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, parentCtx);
      globalThis.fetch = previousFetch;
    }
    expect(pollSignal?.aborted).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  test("/telegram own pins, reports, and clears this session", async () => {
    const h = harness(["ask"]);
    const notices: string[] = [];
    const ctx = {
      ui: { notify: (message: string) => notices.push(message) },
      sessionManager: {
        getSessionId: () => "session-own",
        getSessionFile: () => "/tmp/session-own.jsonl",
      },
    };
    const command = h.commands.get("telegram");

    await command?.handler("own", ctx);
    expect(loadDmOwner()).toMatchObject({
      pid: process.pid,
      sessionId: "session-own",
      sessionFile: "/tmp/session-own.jsonl",
    });
    await command?.handler("own status", ctx);
    expect(notices.at(-1)).toContain(`DM owner: "${basename(process.cwd())}"`);
    await command?.handler("own clear", ctx);
    expect(loadDmOwner()).toBeUndefined();
    expect(notices.at(-1)).toContain("DM owner cleared");
  });

  test("a resumed Telegram turn resolves its token, swaps ask, and reaches the originating owner", async () => {
    writeAccess({ enabled: false, allowFrom: ["42"] });
    writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=111:wiring-test\n");
    const h = harness(["ask", "read", "bash"]);
    const beforeStart = h.handlers.get("before_agent_start")?.[0];
    expect(beforeStart).toBeDefined();
    const result = (await beforeStart?.(
      { type: "before_agent_start", prompt: '<telegram-message from_id="42" chat_id="42" chat_type="private">hi</telegram-message>', systemPrompt: [] },
      { hasUI: false },
    )) as { systemPrompt: string[] } | undefined;
    const swapped = h.setActiveCalls.at(-1);
    expect(swapped).toContain("telegram_ask");
    expect(swapped).not.toContain("ask");
    expect(swapped).toContain("read");
    expect(result?.systemPrompt.at(-1)).toContain("Telegram");

    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const stop = new AbortController();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
      if (calls.length === 2) stop.abort();
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const sendResult = await h.tools.get("telegram_send")!.execute(
        "send",
        { chat_id: "42", text: "reply from resumed turn" },
        undefined,
        undefined,
        { hasUI: false },
      );
      expect(sendResult.isError).toBeUndefined();
      const askResult = await h.tools.get("telegram_ask")!.execute(
        "ask",
        { questions: [{ id: "q", question: "Pick one", options: [{ label: "A" }, { label: "B" }] }] },
        stop.signal,
        undefined,
        { hasUI: false },
      );
      expect(askResult.isError).toBe(true);
      expect(askResult.content[0].text).not.toContain("no surface available");
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls[0]).toMatchObject({
      url: expect.stringContaining("/bot111:wiring-test/sendMessage"),
      body: { chat_id: "42" },
    });
    expect(calls[1]?.url).toContain("/bot111:wiring-test/sendMessage");
  });

  test("telegram_send uses this session's topic without a prior inbound message", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42" });
    const h = harness(["ask"]);
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const method = String(input).split("/").pop()!;
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ method, body });
      const result = method === "createForumTopic" ? { message_thread_id: 99 } : { message_id: 8 };
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }) as typeof fetch;
    try {
      await startBridge(h);
      calls.length = 0;
      const result = await h.tools.get("telegram_send")!.execute(
        "t",
        { text: "done" },
        undefined,
        undefined,
        { sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" } },
      );
      expect(result.isError).toBeUndefined();
      expect(calls.find((call) => call.method === "sendMessage")?.body).toMatchObject({
        chat_id: "42",
        message_thread_id: 99,
        text: "done",
      });
      const react = await h.tools.get("telegram_react")!.execute(
        "r",
        { message_id: "55", emoji: "👍" },
        undefined,
        undefined,
        { sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" } },
      );
      expect(react.isError).toBeUndefined();
      expect(calls.find((call) => call.method === "setMessageReaction")?.body).toMatchObject({
        chat_id: "42",
        message_id: 55,
      });
    } finally {
      await h.handlers.get("session_shutdown")?.[0]?.(
        { type: "session_shutdown" },
        { sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" } },
      );
      globalThis.fetch = previousFetch;
    }
  });

  test("a Telegram steering message gives telegram_send its default chat", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask"]);
    await startBridge(h);
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      calls.push({
        method: String(input).split("/").pop()!,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 8 } }), { status: 200 });
    }) as typeof fetch;
    try {
      await h.handlers.get("message_start")?.[0]?.(
        {
          type: "message_start",
          message: {
            role: "user",
            content: [{ type: "text", text: '<telegram-message from_id="42" chat_id="42" chat_type="private">go ahead</telegram-message>' }],
            steering: true,
          },
        },
        {},
      );
      const result = await h.tools.get("telegram_send")!.execute("t", { text: "done" }, undefined, undefined, {});
      expect(result.isError).toBeUndefined();
    } finally {
      await h.handlers.get("session_shutdown")?.[0]?.(
        { type: "session_shutdown" },
        { sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" } },
      );
      globalThis.fetch = previousFetch;
    }
    expect(calls).toEqual([
      { method: "sendChatAction", body: { chat_id: "42", action: "typing" } },
      { method: "sendMessage", body: { chat_id: "42", text: "done", parse_mode: "MarkdownV2" } },
    ]);
  });

  test("telegram_send uses this session's pinned DM owner without a prior inbound message", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask"]);
    await startBridge(h);
    const calls: Record<string, unknown>[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (_input, init) => {
      calls.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 8 } }), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await h.tools.get("telegram_send")!.execute(
        "t",
        { text: "done" },
        undefined,
        undefined,
        { sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" } },
      );
      expect(result.isError).toBeUndefined();
      expect(calls.find((body) => body.text === "done")).toMatchObject({ chat_id: "42", text: "done" });
    } finally {
      await h.handlers.get("session_shutdown")?.[0]?.(
        { type: "session_shutdown" },
        { sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" } },
      );
      globalThis.fetch = previousFetch;
    }
  });

  test("telegram_send refuses a foreign pinned DM owner", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    claimDmOwner({
      pid: 999_999,
      cwd: "/foreign",
      name: "foreign",
      claimedAt: 1,
      sessionId: "foreign",
      sessionFile: "/tmp/foreign.jsonl",
    });
    const h = harness(["ask"]);
    await startBridge(h);
    const result = await h.tools.get("telegram_send")!.execute(
      "t",
      { text: "done" },
      undefined,
      undefined,
      { sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" } },
    );
    expect(result.isError).toBe(true);
    // The refusal still leads with the actionable instruction, and now names the
    // rungs (#72). This case is "a DM owner exists but is somebody else" —
    // distinct wording from "none pinned", which is the whole point: the two
    // want opposite responses and used to read identically.
    expect(result.content[0].text).toContain("no active telegram chat — pass chat_id");
    expect(result.content[0].text).toContain("DM owner is another session");
    expect(result.content[0].text).not.toContain("no DM owner pinned");
  });

  test("telegram_send still refuses when no bridge session has claimed a target", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask"]);
    const result = await h.tools.get("telegram_send")!.execute("t", { text: "done" }, undefined, undefined, {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("no active telegram chat — pass chat_id");
    expect(result.content[0].text).toContain("no DM owner pinned");
  });

  test("a live claim that is not this session's names the identity mismatch, and leaks no ids (#72)", async () => {
    // The case conductor#882 could not diagnose. Claims are present, so the
    // registry is fine and the bridge has run — the mismatch is identity, which
    // points at a resumed session or a plugin too old to compare session files.
    // Before this, it read exactly like "no claims at all".
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42" });
    saveRegistry({
      version: 1,
      chatId: "42",
      threads: {
        "8801": { pid: 999_999, cwd: "/foreign", name: "foreign", claimedAt: 1, sessionId: "foreign-a", sessionFile: "/tmp/foreign-a.jsonl" },
        "8802": { pid: 999_998, cwd: "/other", name: "other", claimedAt: 2, sessionId: "foreign-b", sessionFile: "/tmp/foreign-b.jsonl" },
      },
    });
    const h = harness(["ask"]);
    const result = await h.tools.get("telegram_send")!.execute("t", { text: "done" }, undefined, undefined, {
      sessionManager: { getSessionId: () => "mine", getSessionFile: () => "/tmp/mine.jsonl" },
    });
    expect(result.isError).toBe(true);
    const text = result.content[0].text as string;
    expect(text).toContain("no active telegram chat — pass chat_id");
    // Distinguishable from an empty registry, and it says how many exist.
    expect(text).toContain("topic registry has 2 claim(s), none matching this session's identity");
    expect(text).not.toContain("carries no claims");
    // Every rung, one line.
    expect(text).toContain("nothing inbound this turn");
    expect(text).toContain("this session owns no topic");
    expect(text.split("\n")).toHaveLength(1);
    // Counts, never ids: the precedent is resolveProjectTopicId's rule that a
    // log line is a place ids leak from.
    for (const id of ["8801", "8802", "999999", "999998", "/tmp/foreign-a.jsonl", "/tmp/mine.jsonl"]) {
      expect(text).not.toContain(id);
    }
  });

  test("an empty registry says so, rather than blaming identity (#72)", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42" });
    saveRegistry({ version: 1, chatId: "42", threads: {} });
    const h = harness(["ask"]);
    const result = await h.tools.get("telegram_send")!.execute("t", { text: "done" }, undefined, undefined, {
      sessionManager: { getSessionId: () => "mine", getSessionFile: () => "/tmp/mine.jsonl" },
    });
    expect(result.content[0].text).toContain("topic registry carries no claims");
    expect(result.content[0].text).not.toContain("none matching");
  });

  test("a registry for another chat is named as such, not as an identity problem (#72)", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], topicsChat: "42" });
    saveRegistry({
      version: 1,
      chatId: "999",
      threads: { "8801": { pid: process.pid, cwd: "/here", name: "here", claimedAt: 1 } },
    });
    const h = harness(["ask"]);
    const result = await h.tools.get("telegram_send")!.execute("t", { text: "done" }, undefined, undefined, {});
    expect(result.content[0].text).toContain("topic registry names a different chat");
    expect(result.content[0].text).not.toContain("999");
  });

  test("before_agent_start leaves ask untouched for a plain terminal turn with notify off", async () => {
    writeAccess({ allowFrom: ["42"], notifyChat: "42" }); // notifyMode undefined => off
    const h = harness(["ask", "read"]);
    const beforeStart = h.handlers.get("before_agent_start")?.[0];
    await beforeStart?.({ type: "before_agent_start", prompt: "just do the thing", systemPrompt: [] }, {});
    expect(h.setActiveCalls.every((call) => !call.includes("telegram_ask"))).toBe(true);
    expect(h.active()).toContain("ask");
  });

  test("before_agent_start mounts telegram_ask alongside ask on a locally injected turn once the bridge is live", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] }); // notifyMode off, no notifyChat — the reported conductor state
    const h = harness(["ask", "read"]);
    await startBridge(h);
    await h.handlers.get("before_agent_start")?.[0]?.({ type: "before_agent_start", prompt: "scheduled tick", systemPrompt: [] }, {});
    const mounted = h.setActiveCalls.at(-1);
    expect(mounted).toContain("telegram_ask"); // discovery: the tool's own no-surface guard replaces `No such tool`
    expect(mounted).toContain("ask"); // ...but a local turn keeps the native ask; only away/always and Telegram turns swap
  });

  test("daemon profile mounts telegram_ask at registration and preserves it across agent_end", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], notifyChat: "42", profile: "daemon" });
    const h = harness(["ask", "read"], true);
    expect(h.active()).toContain("telegram_ask");
    await startBridge(h);
    const ctx = {
      hasUI: false,
      isIdle: () => true,
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
    };

    await h.handlers.get("before_agent_start")?.[0]?.(
      { type: "before_agent_start", prompt: "operator turn", systemPrompt: [] },
      ctx,
    );
    await h.handlers.get("agent_end")?.[0]?.(
      { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] },
      ctx,
    );
    // Agent-initiated custom turns inherit this surface; they do not run
    // before_agent_start and no Telegram turn_start handler remounts it.

    expect(h.active()).toContain("telegram_ask");
  });

  test("daemon profile removes telegram_ask from task subagents", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], notifyChat: "42", profile: "daemon" });
    const h = harness(["ask", "read", "yield"], true);
    expect(h.active()).toContain("telegram_ask");

    await h.handlers.get("session_start")?.[0]?.({ type: "session_start" }, { hasUI: false });

    expect(h.active()).not.toContain("telegram_ask");
  });

  test("changing the profile updates the persistent telegram_ask mount", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], notifyChat: "42" });
    const h = harness(["ask", "read"]);
    const ctx = { ui: { notify() {} } };
    expect(h.active()).not.toContain("telegram_ask");

    await h.commands.get("telegram")?.handler("set profile daemon", ctx);
    expect(h.active()).toContain("telegram_ask");

    await h.commands.get("telegram")?.handler("set profile default", ctx);
    expect(h.active()).not.toContain("telegram_ask");
  });

  test("a resumed daemon turn hydrates the bridge, mounts telegram_ask, and reaches its paired owner", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], notifyChat: "42", profile: "daemon" });
    writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=111:wiring-test\n");
    // Match startBridge(): a live standalone daemon means startBot hydrates the
    // session lifecycle without issuing getMe or starting a second poller.
    writeFileSync(join(dir, "daemon.json"), JSON.stringify({ pid: process.pid, version: "test", startedAt: Date.now() }));
    const h = harness(["ask", "read"]);
    const ctx = {
      hasUI: false,
      ui: { notify() {} },
      sessionManager: {
        getSessionId: () => "resumed-session",
        getSessionFile: () => "/tmp/resumed-session.jsonl",
      },
    };
    const result = (await h.handlers.get("before_agent_start")?.[0]?.(
      { type: "before_agent_start", prompt: "resumed scheduled tick", systemPrompt: [] },
      ctx,
    )) as { systemPrompt: string[] } | undefined;

    expect(h.active()).toContain("telegram_ask");
    expect(h.active()).not.toContain("ask");
    expect(result?.systemPrompt.at(-1)).toContain("headless");
    expect(loadDmOwner()).toMatchObject({
      pid: process.pid,
      sessionId: "resumed-session",
      sessionFile: "/tmp/resumed-session.jsonl",
    });

    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const stop = new AbortController();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ method: String(input).split("/").pop()!, body: JSON.parse(String(init?.body ?? "{}")) });
      if (calls.length === 2) stop.abort();
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const sendResult = await h.tools.get("telegram_send")!.execute(
        "send",
        { chat_id: "42", text: "bridge hydrated" },
        undefined,
        undefined,
        { hasUI: false },
      );
      expect(sendResult.isError).toBeUndefined();
      const askResult = await h.tools.get("telegram_ask")!.execute(
        "ask",
        { questions: [{ id: "q", question: "Pick one", options: [{ label: "A" }, { label: "B" }] }] },
        stop.signal,
        undefined,
        { hasUI: false },
      );
      expect(askResult.isError).toBe(true);
      expect(askResult.content[0].text).not.toContain("no surface available");
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls[0]).toMatchObject({ method: "sendMessage", body: { chat_id: "42", text: "bridge hydrated" } });
    expect(calls[1]).toMatchObject({ method: "sendMessage", body: { chat_id: "42" } });
  });

  test("a resumed local turn keeps telegram_ask unmounted when the bridge is disabled despite a saved token", async () => {
    writeAccess({ enabled: false, allowFrom: ["42"], notifyChat: "42", profile: "daemon" });
    writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=111:wiring-test\n");
    const h = harness(["ask", "read"], true);

    await h.handlers.get("before_agent_start")?.[0]?.(
      { type: "before_agent_start", prompt: "resumed scheduled tick", systemPrompt: [] },
      { hasUI: false },
    );

    expect(h.active()).not.toContain("telegram_ask");
    expect(h.setActiveCalls).toEqual([]);
  });

  test("a resumed task subagent stays detached from the enabled Telegram bridge", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], notifyChat: "42", profile: "daemon" });
    writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=111:wiring-test\n");
    const h = harness(["read", "yield"]);

    await h.handlers.get("before_agent_start")?.[0]?.(
      { type: "before_agent_start", prompt: "subagent turn", systemPrompt: [] },
      { hasUI: false },
    );

    expect(h.active()).toEqual(["read", "yield"]);
    expect(h.setActiveCalls).toEqual([]);
  });

  test("before_agent_start adds no away nudge when telegram_ask is merely mounted", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask"]);
    await startBridge(h);
    const result = await h.handlers.get("before_agent_start")?.[0]?.({ type: "before_agent_start", prompt: "scheduled tick", systemPrompt: [] }, {});
    expect(result).toBeUndefined();
  });

  test("before_agent_start still leaves telegram_ask unmounted when no owner is paired", async () => {
    writeAccess({ enabled: true, allowFrom: [] });
    const h = harness(["ask", "read"]);
    await startBridge(h);
    await h.handlers.get("before_agent_start")?.[0]?.({ type: "before_agent_start", prompt: "scheduled tick", systemPrompt: [] }, {});
    expect(h.setActiveCalls.every((call) => !call.includes("telegram_ask"))).toBe(true);
  });

  test("before_agent_start swaps ask -> telegram_ask on a scheduled tick under a daemon profile", async () => {
    // The fleet state the profile exists for: a paired owner, a notify chat to
    // reach them, and deliberately no notifyMode — which used to be required
    // purely to keep telegram_ask answerable, arming the idle notify post as a
    // side effect.
    writeAccess({ enabled: true, allowFrom: ["42"], notifyChat: "42", profile: "daemon" });
    const h = harness(["ask", "read"]);
    await startBridge(h);
    const result = (await h.handlers.get("before_agent_start")?.[0]?.(
      { type: "before_agent_start", prompt: "scheduled tick", systemPrompt: [] },
      {},
    )) as { systemPrompt: string[] } | undefined;
    const mounted = h.setActiveCalls.at(-1);
    expect(mounted).toContain("telegram_ask");
    expect(mounted).not.toContain("ask"); // headless: there is no terminal to answer a native ask
    expect(result?.systemPrompt.at(-1)).toContain("headless");
  });

  test("agent_end posts no idle notify text under a daemon profile", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], notifyChat: "42", profile: "daemon" });
    const h = harness(["ask"]);
    await startBridge(h);
    const sent: string[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (url, init) => {
      const method = String(url).split("/").pop()!;
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (method === "sendMessage") sent.push(String(payload.text));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 60 } }), { status: 200 });
    }) as typeof fetch;
    try {
      await h.handlers.get("agent_end")?.[0]?.(
        { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "tick complete" }] }] },
        {
          isIdle: () => true,
          ui: { notify() {} },
          sessionManager: { getSessionId: () => "session-1", getSessionFile: () => undefined },
        },
      );
    } finally {
      globalThis.fetch = previousFetch;
    }
    expect(sent).toEqual([]);
  });

  test("/away toggles away mode on and off in access.json", async () => {
    writeAccess({ allowFrom: ["42"], notifyChat: "42" });
    const h = harness(["ask"]);
    const away = h.commands.get("away");
    expect(away).toBeDefined();
    const ctx = { ui: { notify() {} } };

    await away?.handler("", ctx);
    expect(loadAccess().notifyMode).toBe("away");
    await away?.handler("", ctx);
    expect(loadAccess().notifyMode).toBeUndefined();
  });

  test("/away turns off `always` without downgrading it to `away`", async () => {
    writeAccess({ allowFrom: ["42"], notifyChat: "42", notifyMode: "always" });
    const h = harness(["ask"]);
    await h.commands.get("away")?.handler("", { ui: { notify() {} } });
    expect(loadAccess().notifyMode).toBeUndefined();
  });

  test("/away refuses to arm without a destination", async () => {
    writeAccess({ allowFrom: ["42"] }); // no notifyChat, no topics
    const h = harness(["ask"]);
    let warned = false;
    await h.commands.get("away")?.handler("", { ui: { notify: (_message: string, level?: string) => (warned ||= level === "warning") } });
    expect(warned).toBe(true);
    expect(loadAccess().notifyMode).toBeUndefined();
  });
});

describe("away auto-clear (input handler)", () => {
  const fire = (
    h: { handlers: Map<string, EventHandler[]> },
    text: string,
    source: "interactive" | "rpc" | "extension",
    notify: (m: string, l?: string) => void = () => {},
  ) => h.handlers.get("input")?.[0]?.({ type: "input", text, source }, { ui: { notify } });

  test("an interactive local prompt clears `away` and announces it", async () => {
    writeAccess({ allowFrom: ["42"], notifyChat: "42", notifyMode: "away" });
    const h = harness(["ask"]);
    let announced = false;
    await fire(h, "keep working on the parser", "interactive", (m) => (announced ||= /away off/.test(m)));
    expect(loadAccess().notifyMode).toBeUndefined();
    expect(announced).toBe(true);
  });

  test("a phone reply (extension) and an rpc turn never count as presence", async () => {
    for (const source of ["extension", "rpc"] as const) {
      writeAccess({ allowFrom: ["42"], notifyChat: "42", notifyMode: "away" });
      const h = harness(["ask"]);
      await fire(h, "answer from the couch", source);
      expect(loadAccess().notifyMode).toBe("away");
    }
  });

  test("`always` never auto-clears on interactive input", async () => {
    writeAccess({ allowFrom: ["42"], notifyChat: "42", notifyMode: "always" });
    const h = harness(["ask"]);
    await fire(h, "do the next thing", "interactive");
    expect(loadAccess().notifyMode).toBe("always");
  });

  test("another interactive slash command is still presence and clears `away`", async () => {
    writeAccess({ allowFrom: ["42"], notifyChat: "42", notifyMode: "away" });
    const h = harness(["ask"]);
    await fire(h, "/sessions", "interactive");
    expect(loadAccess().notifyMode).toBeUndefined();
  });

  test("the `/away` toggle is not raced: input(`/away`) then the command lands OFF", async () => {
    writeAccess({ allowFrom: ["42"], notifyChat: "42", notifyMode: "away" });
    const h = harness(["ask"]);
    await fire(h, "/away", "interactive"); // guard: must NOT clear, or the toggle below re-arms
    expect(loadAccess().notifyMode).toBe("away");
    await h.commands.get("away")?.handler("", { ui: { notify() {} } });
    expect(loadAccess().notifyMode).toBeUndefined();
  });

  test("interactive input with notify off is a no-op", async () => {
    writeAccess({ allowFrom: ["42"], notifyChat: "42" }); // notifyMode undefined
    const h = harness(["ask"]);
    await fire(h, "just do it", "interactive");
    expect(loadAccess().notifyMode).toBeUndefined();
  });
});

type DialogQuestion = { id: string; question: string; options: { label: string }[]; multi?: boolean };

describe("telegram_ask execute (dual-surface)", () => {
  const questions = [{ id: "q", question: "Pick one", options: [{ label: "A" }, { label: "B" }] }];
  const submit = async (qs: DialogQuestion[], selected: string[] = ["A"], note?: string) => ({
    kind: "submit",
    results: qs.map((q) => ({
      id: q.id,
      question: q.question,
      options: q.options.map((o) => o.label),
      multi: false,
      selectedOptions: selected,
      ...(note == null ? {} : { note }),
    })),
  });

  const activateDualSurfaces = async (h: Harness): Promise<void> => {
    writeAccess({ enabled: false, allowFrom: ["42"] });
    writeFileSync(join(dir, ".env"), "TELEGRAM_BOT_TOKEN=111:wiring-test\n");
    await h.handlers.get("before_agent_start")?.[0]?.(
      {
        type: "before_agent_start",
        prompt:
          '<telegram-message from_id="42" chat_id="42" chat_type="private">hi</telegram-message>',
        systemPrompt: [],
      },
      { hasUI: true },
    );
  };

  test("maps a terminal submit to the answer", async () => {
    const h = harness(["ask"]);
    const res = await h.tools.get("telegram_ask")!.execute("t", { questions }, undefined, undefined, {
      hasUI: true,
      ui: { askDialog: (qs: DialogQuestion[]) => submit(qs) },
    });
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toBe(
      'Ask provenance: {"posted":["terminal"],"answeredBy":"terminal","errors":{}}\nUser selected: A',
    );
  });

  test("resumed daemon UI ask falls back to the paired owner", async () => {
    writeAccess({
      enabled: true,
      allowFrom: ["42"],
      notifyChat: "42",
      notifyMode: "always",
      profile: "daemon",
    });
    const h = harness(["ask", "read"]);
    await startBridge(h);
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        method: String(input).split("/").pop()!,
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const res = await h.tools.get("telegram_ask")!.execute(
        "t",
        { questions },
        undefined,
        undefined,
        {
          hasUI: true,
          ui: { askDialog: (qs: DialogQuestion[]) => submit(qs) },
        },
      );
      expect(res.content[0].text).toBe(
        'Ask provenance: {"posted":["terminal","telegram"],"answeredBy":"terminal","errors":{}}\nUser selected: A',
      );
      expect(calls[0]).toMatchObject({ method: "sendMessage", body: { chat_id: "42" } });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("terminal answer waits for a deferred Telegram post before reporting provenance", async () => {
    const h = harness(["ask", "read"]);
    await activateDualSurfaces(h);
    const telegramStarted = Promise.withResolvers<void>();
    const telegramResponse = Promise.withResolvers<Response>();
    const telegramClosed = Promise.withResolvers<void>();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const method = String(input).split("/").pop();
      if (method === "sendMessage") {
        telegramStarted.resolve();
        return telegramResponse.promise;
      }
      if (method === "editMessageText") telegramClosed.resolve();
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      let settled = false;
      const result = h.tools.get("telegram_ask")!.execute(
        "t",
        { questions },
        undefined,
        undefined,
        {
          hasUI: true,
          ui: { askDialog: (qs: DialogQuestion[]) => submit(qs) },
        },
      );
      void result.then(() => {
        settled = true;
      });
      await telegramStarted.promise;
      await Bun.sleep(0);
      expect(settled).toBe(false);
      telegramResponse.resolve(
        new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
          headers: { "content-type": "application/json" },
        }),
      );
      const res = await result;
      expect(res.content[0].text).toBe(
        'Ask provenance: {"posted":["terminal","telegram"],"answeredBy":"terminal","errors":{}}\nUser selected: A',
      );
      await telegramClosed.promise;
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("parent cancellation does not wait for a deferred Telegram post", async () => {
    const h = harness(["ask", "read"]);
    await activateDualSurfaces(h);
    const telegramStarted = Promise.withResolvers<void>();
    const telegramResponse = Promise.withResolvers<Response>();
    const telegramClosed = Promise.withResolvers<void>();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const method = String(input).split("/").pop();
      if (method === "sendMessage") {
        telegramStarted.resolve();
        return telegramResponse.promise;
      }
      if (method === "editMessageText") telegramClosed.resolve();
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const stop = new AbortController();
      const result = h.tools.get("telegram_ask")!.execute(
        "t",
        { questions },
        stop.signal,
        undefined,
        {
          hasUI: true,
          ui: {
            askDialog: (
              _qs: DialogQuestion[],
              opts: { signal: AbortSignal },
            ) =>
              new Promise<undefined>((resolve) => {
                if (opts.signal.aborted) resolve(undefined);
                else opts.signal.addEventListener("abort", () => resolve(undefined), { once: true });
              }),
          },
        },
      );
      await telegramStarted.promise;
      stop.abort();
      const res = await result;
      expect(res.content[0].text).toBe(
        'Ask provenance: {"posted":["terminal"],"errors":{}}\nThe question was cancelled because the task stopped.',
      );
      telegramResponse.resolve(
        new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
          headers: { "content-type": "application/json" },
        }),
      );
      await telegramClosed.promise;
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("dual-surface Telegram answer reports both posts and Telegram origin", async () => {
    const h = harness(["ask", "read"]);
    await activateDualSurfaces(h);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      const result = h.tools.get("telegram_ask")!.execute(
        "t",
        { questions },
        undefined,
        undefined,
        {
          hasUI: true,
          ui: {
            askDialog: (
              _qs: DialogQuestion[],
              opts: { signal: AbortSignal },
            ) =>
              new Promise<undefined>((resolve) => {
                if (opts.signal.aborted) resolve(undefined);
                else opts.signal.addEventListener("abort", () => resolve(undefined), { once: true });
              }),
          },
        },
      );
      const answer = (async (): Promise<void> => {
        const prompts = join(dir, "prompts");
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const requestName = existsSync(prompts)
            ? readdirSync(prompts).find(
                (name) => name.endsWith(".json") && !name.endsWith(".answer.json"),
              )
            : undefined;
          if (requestName !== undefined) {
            const request = JSON.parse(
              readFileSync(join(prompts, requestName), "utf8"),
            ) as { nonce: string };
            writeFileSync(
              join(prompts, `${request.nonce}.answer.json`),
              JSON.stringify({
                expiresAt: Date.now() + 60_000,
                outcome: {
                  status: "answered",
                  answers: [
                    {
                      id: "q",
                      question: "Pick one",
                      selectedOptions: ["B"],
                    },
                  ],
                },
              }),
            );
            return;
          }
          await Bun.sleep(5);
        }
        throw new Error("Telegram prompt request was not persisted");
      })();
      const [res] = await Promise.all([result, answer]);
      expect(res.content[0].text).toBe(
        'Ask provenance: {"posted":["terminal","telegram"],"answeredBy":"telegram","errors":{}}\nUser selected: B',
      );
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("preserves a terminal note", async () => {
    const h = harness(["ask"]);
    const res = await h.tools.get("telegram_ask")!.execute("t", { questions }, undefined, undefined, {
      hasUI: true,
      ui: { askDialog: (qs: DialogQuestion[]) => submit(qs, ["A"], "double-check") },
    });
    expect(res.content[0].text).toContain("User added a note: double-check");
  });

  test("returns an error result on terminal cancel", async () => {
    const h = harness(["ask"]);
    const res = await h.tools.get("telegram_ask")!.execute("t", { questions }, undefined, undefined, {
      hasUI: true,
      ui: { askDialog: async () => undefined },
    });
    expect(res.isError).toBe(true);
  });

  test("passes through a terminal chat redirect", async () => {
    const h = harness(["ask"]);
    const res = await h.tools.get("telegram_ask")!.execute("t", { questions }, undefined, undefined, {
      hasUI: true,
      ui: { askDialog: async () => ({ kind: "chat" }) },
    });
    expect(res.content[0].text.toLowerCase()).toContain("chat about this");
  });

  test("Telegram post failure remains explicit beside a terminal answer", async () => {
    const h = harness(["ask", "read"]);
    await activateDualSurfaces(h);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("sendMessage unavailable");
    }) as typeof fetch;
    try {
      const res = await h.tools.get("telegram_ask")!.execute(
        "t",
        { questions },
        undefined,
        undefined,
        {
          hasUI: true,
          ui: { askDialog: (qs: DialogQuestion[]) => submit(qs, ["B"]) },
        },
      );
      expect(res.isError).toBeUndefined();
      expect(res.content[0].text).toBe(
        'Ask provenance: {"posted":["terminal"],"answeredBy":"terminal","errors":{"telegram":"sendMessage unavailable"}}\n' +
          "SURFACE ERROR [telegram]: sendMessage unavailable\n" +
          "User selected: B",
      );
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("normalizes an omitted-options question into a free-text terminal dialog", async () => {
    const h = harness(["ask"]);
    let receivedOptions: unknown;
    const res = await h.tools.get("telegram_ask")!.execute(
      "t",
      { questions: [{ id: "open", question: "What's your call?" }] }, // options omitted → free text
      undefined,
      undefined,
      {
        hasUI: true,
        ui: {
          askDialog: (qs: DialogQuestion[]) => {
            receivedOptions = qs[0].options;
            return Promise.resolve({
              kind: "submit",
              results: [{ id: "open", question: "What's your call?", options: [], multi: false, selectedOptions: [], customInput: "go with A" }],
            });
          },
        },
      },
    );
    expect(receivedOptions).toEqual([]); // normalized to [], never undefined, at the tool boundary
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("go with A");
  });

  test("a headless turn with no resolved target asks the paired owner's DM", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] }); // notify off: nothing pre-resolves a target
    const h = harness(["ask"]);
    await startBridge(h);
    await h.handlers.get("before_agent_start")?.[0]?.({ type: "before_agent_start", prompt: "scheduled tick", systemPrompt: [] }, {});
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const stop = new AbortController();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ method: String(input).split("/").pop()!, body: JSON.parse(String(init?.body ?? "{}")) });
      stop.abort(); // the question is posted, then the turn stops — enough to prove where it went
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const res = await h.tools.get("telegram_ask")!.execute("t", { questions }, stop.signal, undefined, { hasUI: false });
      expect(res.isError).toBe(true); // aborted, not "no surface available"
      expect(res.content[0].text).not.toContain("no surface available");
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls[0]?.method).toBe("sendMessage");
    expect(calls[0]?.body.chat_id).toBe("42");
  });

  test("a headless turn with no paired owner still reports the no-surface diagnostic", async () => {
    writeAccess({ enabled: true, allowFrom: [] });
    const h = harness(["ask"]);
    await startBridge(h);
    const res = await h.tools.get("telegram_ask")!.execute("t", { questions }, undefined, undefined, { hasUI: false });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("no surface available");
  });
});

describe("run failure notices", () => {
  const noticeCtx = (sessionId: string) => ({
    hasUI: true,
    ui: { notify() {} },
    isIdle: () => true,
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => `/tmp/${sessionId}.jsonl` },
  });

  function captureSend(): { calls: { method: string; body: Record<string, unknown> }[]; restore: () => void } {
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const method = String(input).split("/").pop()!;
      if (method === "sendMessage") calls.push({ method, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 60 } }), { status: 200 });
    }) as typeof fetch;
    return { calls, restore: () => { globalThis.fetch = previousFetch; } };
  }

  async function activateTelegramTurn(h: Harness): Promise<void> {
    const prompt = '<telegram-message from_id="42" chat_id="42" chat_type="private" thread_id="9">hi</telegram-message>';
    await h.handlers.get("before_agent_start")?.[0]?.(
      { type: "before_agent_start", prompt, systemPrompt: [] },
      noticeCtx("session-1"),
    );
    await h.handlers.get("message_start")?.[0]?.(
      { type: "message_start", message: { role: "user", content: prompt } },
      noticeCtx("session-1"),
    );
  }

  const failedRun = (message: string) => [
    { role: "assistant", content: [], stopReason: "error", errorStatus: 429, errorMessage: message },
  ];

  test("a retry saga narrates its first retry and the recovery", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask"]);
    await startBridge(h);
    const { calls, restore } = captureSend();
    try {
      await activateTelegramTurn(h);
      const retryStart = h.handlers.get("auto_retry_start")?.[0];
      await retryStart?.(
        { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 62000, errorMessage: "429 boom" },
        noticeCtx("session-1"),
      );
      expect(calls.length).toBe(1);
      expect(String(calls[0].body.text)).toContain("429 boom");
      await h.handlers.get("agent_end")?.[0]?.(
        { type: "agent_end", willContinue: true, messages: failedRun("429 boom") },
        noticeCtx("session-1"),
      );
      await retryStart?.(
        { type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 120000, errorMessage: "429 boom" },
        noticeCtx("session-1"),
      );
      expect(calls.length).toBe(1);
      await h.handlers.get("auto_retry_end")?.[0]?.(
        { type: "auto_retry_end", success: true, attempt: 2 },
        noticeCtx("session-1"),
      );
      expect(calls.length).toBe(2);
      const answer = { role: "assistant", content: [{ type: "text", text: "Recovered answer" }], stopReason: "stop" };
      await h.handlers.get("turn_end")?.[0]?.({ type: "turn_end", message: answer }, noticeCtx("session-1"));
      await h.handlers.get("agent_end")?.[0]?.({ type: "agent_end", messages: [...failedRun("429 boom"), answer] }, noticeCtx("session-1"));
      expect(calls).toHaveLength(3);
      expect(calls[2].body.text).toBe("Recovered answer");
      expect(calls.every((call) => call.body.chat_id === "42" && call.body.message_thread_id === 9)).toBe(true);
    } finally {
      restore();
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, noticeCtx("session-1"));
    }
  });

  test("exhausted retries announce the failure once, agent_end stays silent after", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask"]);
    await startBridge(h);
    const { calls, restore } = captureSend();
    try {
      await activateTelegramTurn(h);
      await h.handlers.get("auto_retry_start")?.[0]?.(
        { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "429 temporary" },
        noticeCtx("session-1"),
      );
      await h.handlers.get("agent_end")?.[0]?.(
        { type: "agent_end", willContinue: true, messages: failedRun("429 temporary") },
        noticeCtx("session-1"),
      );
      await h.handlers.get("auto_retry_end")?.[0]?.(
        { type: "auto_retry_end", success: false, attempt: 3, finalError: "429 no more" },
        noticeCtx("session-1"),
      );
      expect(calls).toHaveLength(2);
      expect(String(calls[1].body.text)).toContain("429 no more");
      await h.handlers.get("agent_end")?.[0]?.(
        { type: "agent_end", messages: failedRun("429 no more") },
        noticeCtx("session-1"),
      );
      expect(calls).toHaveLength(2);
      expect(calls.every((call) => call.body.chat_id === "42" && call.body.message_thread_id === 9)).toBe(true);
      expect(calls.every((call) => call.body.parse_mode === undefined)).toBe(true);
    } finally {
      restore();
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, noticeCtx("session-1"));
    }
  });

  test("agent_end without a retry cycle announces the terminal error with status", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask"]);
    await startBridge(h);
    const { calls, restore } = captureSend();
    try {
      await activateTelegramTurn(h);
      await h.handlers.get("agent_end")?.[0]?.(
        { type: "agent_end", messages: failedRun("429 boom") },
        noticeCtx("session-1"),
      );
      expect(calls.length).toBe(1);
      expect(String(calls[0].body.text)).toContain("429 boom");
    } finally {
      restore();
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, noticeCtx("session-1"));
    }
  });

  test("continuations preserve the Telegram prompt surface until terminal settlement", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask", "read"]);
    await startBridge(h);
    const { calls, restore } = captureSend();
    try {
      await activateTelegramTurn(h);
      await h.handlers.get("agent_end")?.[0]?.(
        { type: "agent_end", willContinue: true, messages: failedRun("429 boom") },
        noticeCtx("session-1"),
      );
      expect(calls).toEqual([]);
      expect(h.active()).toContain("telegram_ask");
      expect(h.active()).not.toContain("ask");
      await h.handlers.get("agent_end")?.[0]?.(
        { type: "agent_end", messages: failedRun("429 boom") },
        noticeCtx("session-1"),
      );
      expect(calls).toHaveLength(1);
      expect(h.active()).toContain("ask");
    } finally {
      restore();
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, noticeCtx("session-1"));
    }
  });

  test("a healthy run does not announce a historical provider failure", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask"]);
    await startBridge(h);
    const { calls, restore } = captureSend();
    try {
      await activateTelegramTurn(h);
      const answer = { role: "assistant", content: [{ type: "text", text: "Healthy answer" }], stopReason: "stop" };
      await h.handlers.get("turn_end")?.[0]?.({ type: "turn_end", message: answer }, noticeCtx("session-1"));
      await h.handlers.get("agent_end")?.[0]?.(
        { type: "agent_end", messages: [...failedRun("old failure"), { role: "user", content: "new request" }, answer] },
        noticeCtx("session-1"),
      );
      expect(calls.map((call) => call.body.text)).toEqual(["Healthy answer"]);
    } finally {
      restore();
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, noticeCtx("session-1"));
    }
  });

  test("explicit mode opts out of failure notices", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"], streaming: "explicit" });
    const h = harness(["ask"]);
    await startBridge(h);
    const { calls, restore } = captureSend();
    try {
      await activateTelegramTurn(h);
      await h.handlers.get("auto_retry_end")?.[0]?.(
        { type: "auto_retry_end", success: false, attempt: 1, finalError: "429 boom" },
        noticeCtx("session-1"),
      );
      await h.handlers.get("agent_end")?.[0]?.(
        { type: "agent_end", messages: failedRun("429 boom") },
        noticeCtx("session-1"),
      );
      expect(calls).toEqual([]);
    } finally {
      restore();
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, noticeCtx("session-1"));
    }
  });

  test("a model fallback is announced to the active chat", async () => {
    writeAccess({ enabled: true, allowFrom: ["42"] });
    const h = harness(["ask"]);
    await startBridge(h);
    const { calls, restore } = captureSend();
    try {
      await activateTelegramTurn(h);
      await h.handlers.get("retry_fallback_applied")?.[0]?.(
        { type: "retry_fallback_applied", from: "a/model", to: "b/model", role: "default" },
        noticeCtx("session-1"),
      );
      expect(calls.length).toBe(1);
      expect(String(calls[0].body.text)).toContain("a/model");
    } finally {
      restore();
      await h.handlers.get("session_shutdown")?.[0]?.({ type: "session_shutdown" }, noticeCtx("session-1"));
    }
  });
});
