import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultAccess, loadAccess, saveAccess, statePath } from "./access";
import type { TgCallbackQuery, TgMessage } from "./api";
import type { TelegramCall } from "./control";
import { claimThread, loadRegistry, saveRegistry } from "./topics";
import {
  SessionCardController,
  type SessionStatusSnapshot,
  parseSessionCardCallbackId,
  publishSessionStatus,
} from "./session-status";
const previousStateDir = process.env.OMP_TELEGRAM_STATE_DIR;
let dir: string;

const snapshot = (overrides: Partial<SessionStatusSnapshot> = {}): SessionStatusSnapshot => ({
  pid: process.pid,
  sessionId: "session-a",
  sessionFile: "/tmp/session-a.jsonl",
  name: "project-a",
  cwd: "/work/project-a",
  chatId: "42",
  threadId: 7,
  state: "idle",
  model: "openai/gpt",
  thinking: "medium",
  contextPercent: 25,
  pending: false,
  lastActivityAt: 1_000,
  ...overrides,
});

const controlMessage: TgMessage = {
  message_id: 9,
  date: 1,
  from: { id: 42 },
  chat: { id: 42, type: "private" },
  is_topic_message: true,
  message_thread_id: 99,
  text: "/sessions",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omp-tg-status-"));
  process.env.OMP_TELEGRAM_STATE_DIR = dir;
  claimThread("42", 7, { ...snapshot(), claimedAt: 1 });
  claimThread("42", 8, { ...snapshot({ pid: process.pid + 1, sessionId: "session-b" }), claimedAt: 2 });
  saveAccess({
    ...defaultAccess(),
    enabled: true,
    allowFrom: ["42"],
    topicsChat: "42",
    controlThreadId: 99,
  });
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.OMP_TELEGRAM_STATE_DIR;
  else process.env.OMP_TELEGRAM_STATE_DIR = previousStateDir;
  rmSync(dir, { recursive: true, force: true });
});

interface RecordedCall {
  method: string;
  payload: Record<string, unknown>;
}

function recorder(calls: RecordedCall[]): TelegramCall {
  return async <T>(method: string, payload: Record<string, unknown>): Promise<T> => {
    calls.push({ method, payload });
    if (method === "sendMessage") {
      return {
        message_id: 100 + calls.filter((call) => call.method === "sendMessage").length - 1,
        date: 1,
        chat: { id: Number(payload.chat_id), type: "private" },
        ...(payload.message_thread_id == null ? {} : { is_topic_message: true, message_thread_id: payload.message_thread_id }),
      } as T;
    }
    return true as T;
  };
}

function callbackData(call: RecordedCall, row: number, column = 0): string {
  const markup = call.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
  return markup.inline_keyboard[row][column].callback_data;
}

async function openCard(
  controller: SessionCardController,
  calls: RecordedCall[],
): Promise<{ cardMessageId: number; cardData: string }> {
  await controller.sendList(controlMessage, "OMP sessions");
  const listCall = calls.find((call) => call.method === "sendMessage")!;
  const openData = callbackData(listCall, 0);
  await controller.handleCallback({
    id: "open-callback",
    from: { id: 42 },
    data: openData,
    message: { message_id: 100, chat: controlMessage.chat, is_topic_message: true, message_thread_id: 99 },
  });
  const cardCall = calls.filter((call) => call.method === "sendMessage").at(-1)!;
  return { cardMessageId: 101, cardData: callbackData(cardCall, 0, 1) };
}

function listQuery(data: string): TgCallbackQuery {
  return {
    id: "list-callback",
    from: { id: 42 },
    data,
    message: { message_id: 100, chat: controlMessage.chat, is_topic_message: true, message_thread_id: 99 },
  };
}

describe("session topic navigation", () => {
  test("sends an interactive card to the selected DM topic before confirming delivery", async () => {
    await publishSessionStatus(snapshot());
    await publishSessionStatus(snapshot({ pid: process.pid + 1, sessionId: "session-b", name: "project-b", threadId: 8 }));
    const calls: RecordedCall[] = [];
    const controller = new SessionCardController({ getAccess: loadAccess, callTelegram: recorder(calls), alive: () => true });
    await controller.sendList(controlMessage, "OMP sessions");

    expect(calls[0].payload.reply_markup).toMatchObject({
      inline_keyboard: [
        [{ text: "Idle · project-a" }, { text: "Send card to topic" }],
        [{ text: "Idle · project-b" }, { text: "Send card to topic" }],
      ],
    });
    expect(JSON.stringify(calls[0].payload.reply_markup)).not.toContain("https://");
    await controller.handleCallback(listQuery(callbackData(calls[0], 1, 1)));
    expect(calls[1]).toMatchObject({ method: "sendMessage", payload: { chat_id: "42", message_thread_id: 8 } });
    expect(calls[1].payload.text).toContain("Session: session-b");
    expect(calls[2]).toMatchObject({ method: "answerCallbackQuery", payload: { text: "Card sent to the session topic." } });

    await controller.handleCallback({
      ...listQuery(callbackData(calls[1], 0)),
      message: { message_id: 101, chat: controlMessage.chat, is_topic_message: true, message_thread_id: 8 },
    });
    expect(calls.at(-1)).toMatchObject({ method: "editMessageText", payload: { chat_id: "42", message_thread_id: 8, message_id: 101 } });
  });

  test("a configured supergroup gets a topic URL, but the card and refresh stay in the owner DM", async () => {
    const chatId = "-1000000000123";
    saveAccess({ ...loadAccess(), topicsChat: chatId, groups: { [chatId]: { requireMention: false, allowFrom: [] } } });
    const status = snapshot({ chatId, threadId: 1 });
    claimThread(chatId, 1, { ...status, claimedAt: 3 });
    await publishSessionStatus(status);
    const calls: RecordedCall[] = [];
    const callTelegram = recorder(calls);
    const controller = new SessionCardController({ getAccess: loadAccess, callTelegram, alive: () => true });
    await openCard(controller, calls);
    expect(calls[0].payload.reply_markup).toEqual({
      inline_keyboard: [[
        { text: "Idle · project-a", callback_data: callbackData(calls[0], 0) },
        { text: "Open topic", url: "https://t.me/c/123/1" },
      ]],
    });
    await publishSessionStatus({ ...status, state: "running" }, callTelegram);
    const forged = callbackData(calls[0], 0).replace("sl:o:", "sl:t:");
    await controller.handleCallback(listQuery(forged));
    expect(calls.at(-1)?.payload.show_alert).toBe(true);
    const deliveries = calls.filter((call) => call.method !== "answerCallbackQuery");
    expect(deliveries.map((call) => call.method)).toEqual(["sendMessage", "sendMessage", "editMessageText"]);
    for (const call of deliveries) expect(call.payload.chat_id).toBe("42");
    expect(deliveries[1].payload.text).toContain("Session: session-a");
  });

  test("no navigation for unconfigured, malformed, missing or non-topic destinations", async () => {
    const group = "-1000000000123";
    for (const [chatId, threadId, allowed] of [
      [group, 7, false], ["-123", 7, true], ["-1997852516353", 7, true], [group, 0, true],
      [group, 1.5, true], ["42", undefined, false], ["42", -1, false],
    ] as const) {
      saveAccess({
        ...loadAccess(),
        topicsChat: chatId,
        groups: allowed ? { [chatId]: { requireMention: false, allowFrom: [] } } : {},
      });
      const status = snapshot({ chatId, threadId });
      if (threadId != null) claimThread(chatId, threadId, { ...status, claimedAt: 1 });
      await publishSessionStatus(status);
      const calls: RecordedCall[] = [];
      const controller = new SessionCardController({ getAccess: loadAccess, callTelegram: recorder(calls), alive: () => true });

      await controller.sendList(controlMessage, "OMP sessions");

      expect(JSON.stringify(calls[0].payload)).not.toMatch(/Open topic|Send card to topic/);
    }
  });

  test("refuses foreign, misplaced, expired, dead, revoked, replaced or moved DM topic selections", async () => {
    await publishSessionStatus(snapshot());
    const calls: RecordedCall[] = [];
    let now = 0;
    let alive = true;
    const controller = new SessionCardController({ getAccess: loadAccess, callTelegram: recorder(calls), alive: () => alive, now: () => now });
    await controller.sendList(controlMessage, "OMP sessions");
    const query = listQuery(callbackData(calls[0], 0, 1));
    const reject = async (changed: Partial<TgCallbackQuery> = {}) => {
      const start = calls.length;
      await controller.handleCallback({ ...query, ...changed });
      expect(calls.slice(start)).toMatchObject([{ method: "answerCallbackQuery", payload: { show_alert: true } }]);
    };
    await reject({ from: { id: 21 } });
    await reject({ message: { ...query.message!, message_id: 101 } });
    await reject({ message: { ...query.message!, message_thread_id: 8 } });
    await reject({ message: { ...query.message!, chat: { id: -1000000000123, type: "supergroup" } } });
    await reject({ data: `${query.data}:extra` });
    alive = false;
    await reject();
    alive = true;
    const access = loadAccess();
    saveAccess({ ...access, topicsChat: undefined });
    await reject();
    saveAccess(access);
    await publishSessionStatus(snapshot({ sessionId: "replacement" }));
    await reject();
    await publishSessionStatus(snapshot({ threadId: 8 }));
    await reject();
    await publishSessionStatus(snapshot());
    now = 5 * 60_000;
    await reject();
  });

  test("a live PID and an unchanged status cannot authorize a detached, reused or control topic", async () => {
    await publishSessionStatus(snapshot());
    const calls: RecordedCall[] = [];
    const controller = new SessionCardController({ getAccess: loadAccess, callTelegram: recorder(calls) });
    await controller.sendList(controlMessage, "OMP sessions");
    const query = listQuery(callbackData(calls[0], 0, 1));
    const registry = loadRegistry();
    const entry = registry.threads["7"];
    for (const change of [{ pid: 0 }, { sessionId: "switched" }, { sessionFile: "/other" }]) {
      claimThread("42", 7, { ...entry, ...change });

      await controller.handleCallback(query);

      expect(calls.at(-1)).toMatchObject({ method: "answerCallbackQuery", payload: { show_alert: true } });
    }
    saveRegistry(registry);
    saveAccess({ ...loadAccess(), controlThreadId: 7 });

    await controller.handleCallback(query);

    expect(calls.filter((call) => call.method === "sendMessage")).toHaveLength(1);
  });

  test("a session with no route can be inspected but cannot receive commands", async () => {
    await publishSessionStatus(snapshot({ chatId: undefined, threadId: undefined }));
    const calls: RecordedCall[] = [];
    const controller = new SessionCardController({ getAccess: loadAccess, callTelegram: recorder(calls) });
    await controller.sendList(controlMessage, "OMP sessions");

    await controller.handleCallback(listQuery(callbackData(calls[0], 0)));

    expect(calls[1].payload.text).toContain("Session: session-a");
    expect(calls[1].payload.reply_markup).toMatchObject({ inline_keyboard: [[{ text: "Refresh" }]] });
    expect(JSON.stringify(calls[1].payload.reply_markup)).not.toContain("Stop");
  });

  test("a failed topic send alerts the owner without fallback or a success notification", async () => {
    await publishSessionStatus(snapshot());
    const calls: RecordedCall[] = [];
    const record = recorder(calls);
    const controller = new SessionCardController({
      getAccess: loadAccess,
      alive: () => true,
      callTelegram: async (method, payload) => {
        if (method === "sendMessage" && payload.message_thread_id === 7) throw new Error("topic deleted");
        return record(method, payload);
      },
    });
    await controller.sendList(controlMessage, "OMP sessions");
    await controller.handleCallback(listQuery(callbackData(calls[0], 0, 1)));
    expect(calls.map((call) => call.method)).toEqual(["sendMessage", "answerCallbackQuery"]);
    expect(calls[1].payload).toMatchObject({ text: "Could not send the session card.", show_alert: true });
    expect(() => readdirSync(statePath("session-cards"))).toThrow();
  });

  test("does not confirm or bind a card reported in another topic", async () => {
    await publishSessionStatus(snapshot());
    const calls: RecordedCall[] = [];
    const record = recorder(calls);
    const controller = new SessionCardController({
      getAccess: loadAccess,
      alive: () => true,
      callTelegram: async <T>(method: string, payload: Record<string, unknown>): Promise<T> => {
        if (method === "sendMessage" && payload.message_thread_id === 7) {
          return { message_id: 101, message_thread_id: 8, chat: controlMessage.chat } as T;
        }
        return record<T>(method, payload);
      },
    });
    await controller.sendList(controlMessage, "OMP sessions");
    await controller.handleCallback(listQuery(callbackData(calls[0], 0, 1)));
    expect(calls.at(-1)).toMatchObject({ method: "answerCallbackQuery", payload: { show_alert: true } });
    expect(() => readdirSync(statePath("session-cards"))).toThrow();
  });

  test("control fallback binds the picker to the DM root, never to the failed control thread", async () => {
    await publishSessionStatus(snapshot());
    const calls: RecordedCall[] = [];
    const record = recorder(calls);
    const controller = new SessionCardController({
      getAccess: loadAccess,
      alive: () => true,
      callTelegram: async (method, payload) => {
        if (payload.message_thread_id === 99) throw new Error("control unavailable");
        return record(method, payload);
      },
    });
    await controller.sendList({ ...controlMessage, is_topic_message: false, message_thread_id: undefined }, "OMP sessions");
    const query = listQuery(callbackData(calls[0], 0, 1));
    await controller.handleCallback(query);
    expect(calls[1].payload.show_alert).toBe(true);
    await controller.handleCallback({ ...query, message: { message_id: 100, chat: controlMessage.chat } });
    expect(calls[2]).toMatchObject({ method: "sendMessage", payload: { chat_id: "42", message_thread_id: 7 } });
  });

  test("never sends private lists or cards to a group, even if the owner issued the command", async () => {
    const chatId = "-1000000000123";
    await publishSessionStatus(snapshot({ chatId, threadId: 99 }));
    const calls: RecordedCall[] = [];
    const controller = new SessionCardController({ getAccess: loadAccess, callTelegram: recorder(calls), alive: () => true });
    const msg = { ...controlMessage, chat: { id: Number(chatId), type: "supergroup" } };
    await controller.sendList(msg, "private workspace");
    saveAccess({ ...loadAccess(), topicsChat: chatId, groups: { [chatId]: { requireMention: false, allowFrom: [] } } });
    await controller.sendList(msg, "private workspace");
    await controller.handleMessage(msg, { name: "session", args: "" });
    expect(calls).toEqual([]);
  });
});

describe("session cards", () => {
  test("a published snapshot refreshes the same card message", async () => {
    await publishSessionStatus(snapshot());
    const calls: RecordedCall[] = [];
    const callTelegram = recorder(calls);
    const nonces = ["listnonce", "cardnonce"];
    const controller = new SessionCardController({
      getAccess: () => ({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "42", controlThreadId: 99 }),
      callTelegram,
      nonce: () => nonces.shift()!,
      alive: () => true,
      now: () => 2_000,
    });
    await openCard(controller, calls);

    await publishSessionStatus(snapshot({ state: "running", pending: true, lastActivityAt: 1_900 }), callTelegram);

    expect(calls.filter((call) => call.method === "sendMessage")).toHaveLength(2);
    const refresh = calls.find((call) => call.method === "editMessageText")!;
    expect(refresh.payload.message_id).toBe(101);
    expect(String(refresh.payload.text)).toContain("State: running");
    expect(String(refresh.payload.text)).toContain("Pending message: yes");
  });

  test("minimal sendMessage results use the known command target", async () => {
    await publishSessionStatus(snapshot());
    const calls: RecordedCall[] = [];
    let messageId = 100;
    const callTelegram: TelegramCall = async <T>(method: string, payload: Record<string, unknown>): Promise<T> => {
      calls.push({ method, payload });
      if (method === "sendMessage") return { message_id: messageId++ } as T;
      return true as T;
    };
    const nonces = ["listnonce", "cardnonce"];
    const controller = new SessionCardController({
      getAccess: () => ({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "42", controlThreadId: 99 }),
      callTelegram,
      nonce: () => nonces.shift()!,
      alive: () => true,
      now: () => 2_000,
    });

    await expect(openCard(controller, calls)).resolves.toEqual({
      cardMessageId: 101,
      cardData: "sc:s:cardnonce",
    });
    expect(calls.filter((call) => call.method === "sendMessage")).toHaveLength(2);
  });

  test("card actions spool the exact target with callback identity", async () => {
    await publishSessionStatus(snapshot());
    await publishSessionStatus(snapshot({ pid: process.pid + 1, sessionId: "session-b", name: "project-b", threadId: 8 }));
    const calls: RecordedCall[] = [];
    const controller = new SessionCardController({
      getAccess: () => ({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "42", controlThreadId: 99 }),
      callTelegram: recorder(calls),
      nonce: (() => {
        const nonces = ["listnonce", "cardnonce"];
        return () => nonces.shift()!;
      })(),
      alive: () => true,
      now: () => 2_000,
    });
    const { cardMessageId, cardData } = await openCard(controller, calls);

    await controller.handleCallback({
      id: "unique-action-id",
      from: { id: 42 },
      data: cardData,
      message: { message_id: cardMessageId, chat: controlMessage.chat, is_topic_message: true, message_thread_id: 99 },
    });

    const names = readdirSync(statePath("route", "7")).filter((name) => name.endsWith(".json"));
    expect(names).toHaveLength(1);
    const payload = JSON.parse(readFileSync(statePath("route", "7", names[0]), "utf8")) as { msg: TgMessage };
    expect(payload.msg).toMatchObject({
      text: "/stop",
      message_thread_id: 7,
      chat: { id: 42 },
    });
    expect(parseSessionCardCallbackId(payload.msg.bridge_callback_id)).toEqual({
      pid: process.pid,
      sessionId: "session-a",
      chatId: "42",
      originPrivate: true,
      threadId: 7,
      queryId: "unique-action-id",
    });
    expect(() => readdirSync(statePath("route", "8"))).toThrow();
  });

  test("rejects foreign, wrong-message, and changed-session callbacks", async () => {
    await publishSessionStatus(snapshot());
    const calls: RecordedCall[] = [];
    const controller = new SessionCardController({
      getAccess: () => ({ ...defaultAccess(), enabled: true, allowFrom: ["42"], topicsChat: "42", controlThreadId: 99 }),
      callTelegram: recorder(calls),
      nonce: (() => {
        const nonces = ["listnonce", "cardnonce"];
        return () => nonces.shift()!;
      })(),
      alive: () => true,
      now: () => 2_000,
    });
    const { cardMessageId, cardData } = await openCard(controller, calls);
    const cardQuery = (overrides: Partial<TgCallbackQuery>): TgCallbackQuery => ({
      id: "card-action",
      from: { id: 42 },
      data: cardData,
      message: { message_id: cardMessageId, chat: controlMessage.chat, is_topic_message: true, message_thread_id: 99 },
      ...overrides,
    });

    await controller.handleCallback(cardQuery({ from: { id: 99 } }));
    await controller.handleCallback(cardQuery({ message: { message_id: 999, chat: controlMessage.chat, is_topic_message: true, message_thread_id: 99 } }));
    await publishSessionStatus(snapshot({ sessionId: "replacement-session" }));
    await controller.handleCallback(cardQuery({ id: "changed-session" }));

    expect(() => readdirSync(statePath("route", "7"))).toThrow();
    const answers = calls.filter((call) => call.method === "answerCallbackQuery");
    expect(answers.some((call) => String(call.payload.text).includes("restricted"))).toBe(true);
    expect(answers.some((call) => String(call.payload.text).includes("stale"))).toBe(true);
    expect(answers.some((call) => String(call.payload.text).includes("exact session"))).toBe(true);
  });
});
