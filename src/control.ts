// Owner-only Telegram control plane. Terminal management lives in the Herdr adapters.

import { randomBytes } from "node:crypto";
import { herdr, type ControlSpace, type HerdrBackend } from "./herdr";
import { validWorktreeBranch, workspaceDirectoryError } from "./herdr-cli";
import type { Access } from "./access";
import { controlTopicTarget, isPairedOwnerDm, messageLimit, pairedOwnerId, updateAccess } from "./access";
import { isMissingThreadError, type TgCallbackQuery, type TgMessage, withRateLimit } from "./api";
import { chunkLabeled } from "./markdown";
import type { ThreadRegistry } from "./topics";

export function formatSpaceButton(space: ControlSpace): string {
  const count = space.ompCount === 0 ? "no omp" : `${space.ompCount} omp · ${[...new Set(space.ompStatuses)].join("/")}`;
  const label = `${space.label} · ${count}`;
  return label.length <= 60 ? label : `${label.slice(0, 57)}...`;
}

/** Read-only owner view: herdr processes plus live and stale Telegram claims. */
export function formatSessions(spaces: readonly ControlSpace[], registry: ThreadRegistry, alive: (pid: number) => boolean): string {
  const liveTopics: Array<[string, ThreadRegistry["threads"][string]]> = [];
  const staleTopics: Array<[string, ThreadRegistry["threads"][string]]> = [];
  for (const entry of Object.entries(registry.threads)) {
    (alive(entry[1].pid) ? liveTopics : staleTopics).push(entry);
  }
  const lines = ["OMP sessions"];
  const shown = new Set<string>();

  for (const space of spaces) {
    if (space.sessions) {
      lines.push(`${space.label} — ${space.ompCount} omp`);
      for (const session of space.sessions) {
        const match = liveTopics.find(([, entry]) =>
          entry.core?.terminalId === session.terminalId && entry.core.createdMs === session.createdMs &&
          entry.pid === session.pid && entry.sessionFile === session.sessionFile && entry.sessionId === session.sessionId,
        );
        if (match) shown.add(match[0]);
        const topic = match ? `${match[1].name} · thread ${match[0]}` : "no Telegram topic";
        lines.push(`  ${session.terminalId} · ${session.status} · ${topic}`);
      }
      continue;
    }
    const topics = liveTopics.filter(([, entry]) => !entry.core && (entry.workspaceId
      ? entry.workspaceId === space.workspaceId
      : space.ompCwds.includes(entry.cwd)));
    if (space.ompCount === 0) continue;
    for (const [id] of topics) shown.add(id);
    const statuses = space.ompStatuses.length ? [...new Set(space.ompStatuses)].join("/") : space.status;
    const topicText = topics.length === 0 ? "no Telegram topic" : `${topics.length} topic${topics.length === 1 ? "" : "s"}`;
    lines.push(`${topics.length === 0 ? "[unattached] " : ""}${space.label} — ${space.ompCount} omp (${statuses}), ${topicText}`);
  }

  for (const [id, entry] of liveTopics) {
    if (shown.has(id)) continue;
    lines.push(entry.core
      ? `[unverified terminal] ${entry.name} — thread ${id}`
      : `[outside herdr] ${entry.name} — live topic owner pid ${entry.pid}`);
  }

  if (lines.length === 1) lines.push("No live omp sessions.");
  for (const [threadId, entry] of staleTopics) {
    lines.push(`[stale topic] ${entry.name} — thread ${threadId}, no live owner`);
  }

  return lines.join("\n");
}

type InlineKeyboard = { inline_keyboard: Array<Array<{ text: string; callback_data: string } | { text: string; url: string }>> };
export type TelegramCall = <T>(method: string, payload: Record<string, unknown>) => Promise<T>;

export interface CommandMessageOptions {
  access: Access;
  callTelegram: TelegramCall;
  msg: TgMessage;
  text: string;
  replyMarkup?: InlineKeyboard;
  useControlTopic?: boolean;
  redirectText?: string;
  warn?: (message: string) => void;
  /** Test seam for the rate-limit back-off; production waits for real. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Send a global command result home to omp control, with safe origin fallback.
 * A listing longer than one Telegram message (`/sessions`, `/cleanup` previews)
 * is split into numbered parts; the keyboard rides the last one, which is also
 * the message returned for picker bookkeeping.
 */
export async function sendCommandMessage(options: CommandMessageOptions): Promise<TgMessage | undefined> {
  const { access, callTelegram, msg, text, replyMarkup } = options;
  const warn = options.warn ?? (() => undefined);
  const origin = {
    chat_id: String(msg.chat.id),
    ...(msg.is_topic_message && msg.message_thread_id != null ? { message_thread_id: msg.message_thread_id } : {}),
  };
  const control = options.useControlTopic === false ? undefined : controlTopicTarget(access);
  const parts = chunkLabeled(text, messageLimit(access), access.chunkMode ?? "newline");
  if (parts.length === 0) return undefined;
  const deliver = async (target: Record<string, unknown>): Promise<TgMessage> => {
    let last: TgMessage | undefined;
    for (const [i, part] of parts.entries()) {
      last = await withRateLimit(
        () =>
          callTelegram<TgMessage>("sendMessage", {
            ...target,
            text: part,
            ...(replyMarkup && i === parts.length - 1 ? { reply_markup: replyMarkup } : {}),
          }),
        { sleep: options.sleep },
      );
    }
    return last as TgMessage; // parts is non-empty, so the loop always assigns
  };

  let sent: TgMessage;
  try {
    sent = await deliver(control ? { chat_id: control.chatId, message_thread_id: control.threadId } : origin);
  } catch (err) {
    warn(`command reply failed: ${String(err)}`);
    if (!control) return undefined;
    // The owner deleted omp control. Forget it so the next inbound update
    // creates a fresh one (handleUpdate recreates a missing control topic);
    // this reply falls back to where the command was typed.
    if (isMissingThreadError(err)) {
      updateAccess((fresh) => {
        if (fresh.controlThreadId === control.threadId) fresh.controlThreadId = undefined;
      }, warn);
    }
    try {
      return await deliver(origin);
    } catch (fallbackErr) {
      warn(`command reply fallback failed: ${String(fallbackErr)}`);
      return undefined;
    }
  }

  if (control && (String(msg.chat.id) !== control.chatId || msg.message_thread_id !== control.threadId)) {
    await callTelegram("sendMessage", {
      ...origin,
      text: options.redirectText ?? 'Handled in the "omp control" topic.',
    }).catch((err) => warn(`control-topic redirect notice failed: ${String(err)}`));
  }
  return sent;
}

interface SpawnPicker {
  ownerId: string;
  chatId: string;
  messageId: number;
  spaces: ControlSpace[];
  selected?: ControlSpace;
  mode: "space" | "worktree";
  branch?: string;
  directory?: string;
  expiresAt: number;
}

export interface SpawnControllerOptions {
  getAccess: () => Access;
  backend?: HerdrBackend;
  canLaunch?: (access: Access) => boolean;
  callTelegram: TelegramCall;
  warn?: (message: string) => void;
  listSpaces?: () => Promise<ControlSpace[]>;
  spawn?: HerdrBackend["spawn"];
  createWorktree?: HerdrBackend["createWorktree"];
  createWorkspace?: HerdrBackend["createWorkspace"];
  nonce?: () => string;
  now?: () => number;
}

/**
 * Stateful, owner-authenticated /spawn picker. Consumes a confirmation before
 * spawning, so callback redelivery and double taps cannot create two sessions.
 */
export class SpawnController {
  readonly #getAccess: () => Access;
  readonly #canLaunch: (access: Access) => boolean;
  readonly #call: TelegramCall;
  readonly #warn: (message: string) => void;
  readonly #listSpaces: () => Promise<ControlSpace[]>;
  readonly #spawn: HerdrBackend["spawn"];
  readonly #createWorktree: HerdrBackend["createWorktree"];
  readonly #createWorkspace: HerdrBackend["createWorkspace"];
  readonly #nonce: () => string;
  readonly #now: () => number;
  readonly #pickers = new Map<string, SpawnPicker>();

  constructor(options: SpawnControllerOptions) {
    this.#getAccess = options.getAccess;
    this.#canLaunch = options.canLaunch ?? ((access) => access.enabled);
    this.#call = options.callTelegram;
    this.#warn = options.warn ?? (() => undefined);
    const backend = options.backend ?? herdr();
    this.#listSpaces = options.listSpaces ?? backend.list;
    this.#spawn = options.spawn ?? backend.spawn;
    this.#createWorktree = options.createWorktree ?? backend.createWorktree;
    this.#createWorkspace = options.createWorkspace ?? backend.createWorkspace;
    this.#nonce = options.nonce ?? (() => randomBytes(6).toString("base64url"));
    this.#now = options.now ?? Date.now;
  }

  async start(msg: TgMessage, requestedLabel: string): Promise<void> {
    const access = this.#getAccess();
    const ownerId = pairedOwnerId(access);
    if (!isPairedOwnerDm(String(msg.from?.id ?? ""), String(msg.chat.id), msg.chat.type, access) || !ownerId || !this.#canLaunch(access)) return;

    const request = requestedLabel.trim();
    if (request === "dir" || request.startsWith("dir ")) {
      const directory = request.slice(3).trim();
      const invalid = workspaceDirectoryError(directory);
      if (invalid) {
        await this.#send(msg, `usage: /spawn dir <absolute-path> (${invalid})`);
        return;
      }
      this.#prune();
      const nonce = this.#nonce();
      const sent = await this.#send(msg, `Create workspace at ${directory} and start omp?`, this.#confirmationKeyboard(nonce));
      if (!sent) return;
      this.#pickers.set(nonce, {
        ownerId,
        chatId: String(msg.chat.id),
        messageId: sent.message_id,
        spaces: [],
        mode: "space",
        directory,
        expiresAt: this.#now() + 5 * 60_000,
      });
      return;
    }

    let mode: "space" | "worktree" = "space";
    let branch: string | undefined;
    let spaceLabel = request;
    if (request === "new" || request.startsWith("new ")) {
      mode = "worktree";
      const [requestedBranch, ...labelParts] = request.slice(3).trim().split(/\s+/);
      branch = requestedBranch;
      spaceLabel = labelParts.join(" ");
      if (!branch || !validWorktreeBranch(branch)) {
        await this.#send(msg, "usage: /spawn new <branch> [space-label]");
        return;
      }
    }

    let spaces: ControlSpace[];
    try {
      spaces = await this.#listSpaces();
    } catch (err) {
      await this.#send(msg, `Cannot list herdr spaces: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (spaces.length === 0) {
      await this.#send(msg, "No open herdr spaces.");
      return;
    }

    this.#prune();
    const nonce = this.#nonce();
    const exact = spaceLabel
      ? spaces.filter((space) => space.label.toLowerCase() === spaceLabel.toLowerCase())
      : [];
    const selected = exact.length === 1 ? exact[0] : undefined;
    const safeRequested = spaceLabel.replace(/[\r\n]/g, " ");
    const picker: SpawnPicker = {
      ownerId,
      chatId: String(msg.chat.id),
      messageId: 0,
      spaces,
      selected,
      mode,
      branch,
      expiresAt: this.#now() + 5 * 60_000,
    };
    const text = selected
      ? this.#confirmationText(picker, selected)
      : mode === "worktree"
        ? `Choose the source space for worktree ${branch}:`
        : spaceLabel
          ? `No unique open space named "${safeRequested}". Choose a herdr space:`
          : "Choose a herdr space:";
    const sent = await this.#send(
      msg,
      text,
      selected ? this.#confirmationKeyboard(nonce) : this.#pickerKeyboard(nonce, spaces, 0),
    );
    if (!sent) return;
    picker.messageId = sent.message_id;
    this.#pickers.set(nonce, picker);
  }

  /** Returns false only for callbacks not owned by this controller. */
  async handleCallback(query: TgCallbackQuery): Promise<boolean> {
    const data = query.data;
    if (!data?.startsWith("sp:")) return false;
    const access = this.#getAccess();
    const ownerId = pairedOwnerId(access);
    const message = query.message;
    if (
      !message ||
      !ownerId ||
      !isPairedOwnerDm(String(query.from.id), String(message.chat.id), message.chat.type, access)
    ) {
      await this.#answer(query.id, "This control is restricted to the paired owner.", true);
      return true;
    }

    const [, action, nonce, value] = data.split(":");
    this.#prune();
    const picker = this.#pickers.get(nonce);
    if (
      !picker ||
      !this.#canLaunch(access) ||
      picker.ownerId !== ownerId ||
      picker.chatId !== String(message.chat.id) ||
      picker.messageId !== message.message_id
    ) {
      await this.#answer(query.id, "This picker expired. Run /spawn again.", true);
      return true;
    }

    if (action === "x") {
      this.#pickers.delete(nonce);
      await this.#answer(query.id);
      await this.#edit(query, "Spawn cancelled.", { inline_keyboard: [] });
      return true;
    }
    // Freeze a selection before awaiting Telegram. A late tap must not
    // replace the destination behind an already visible confirmation.
    if ((action === "p" || action === "s") && (picker.selected || picker.directory)) {
      await this.#answer(query.id, "A destination was already selected. Cancel to choose again.", true);
      return true;
    }
    if (action === "p") {
      const page = Number.parseInt(value ?? "", 10);
      await this.#answer(query.id);
      await this.#edit(
        query,
        picker.mode === "worktree" ? `Choose the source space for worktree ${picker.branch}:` : "Choose a herdr space:",
        this.#pickerKeyboard(nonce, picker.spaces, Number.isFinite(page) ? page : 0),
      );
      return true;
    }
    if (action === "s") {
      const selected = picker.spaces[Number.parseInt(value ?? "", 10)];
      if (!selected) {
        await this.#answer(query.id, "That space is no longer available. Run /spawn again.", true);
        return true;
      }
      picker.selected = selected;
      await this.#answer(query.id);
      await this.#edit(query, this.#confirmationText(picker, selected), this.#confirmationKeyboard(nonce));
      return true;
    }
    if (action !== "y" || (!picker.selected && !picker.directory)) {
      await this.#answer(query.id);
      return true;
    }

    // Consume before the process side effect. Duplicate delivery sees an expired picker.
    this.#pickers.delete(nonce);
    const selected = picker.selected;
    const destination = picker.directory ?? selected?.label ?? "new workspace";
    const authorized = () => {
      const current = this.#getAccess();
      return this.#canLaunch(current) && isPairedOwnerDm(ownerId, picker.chatId, message.chat.type, current);
    };
    const guard = () => {
      if (!authorized() || this.#now() >= picker.expiresAt) throw new Error("Spawn authorization expired");
    };
    await this.#answer(query.id, `Starting omp in ${destination}`);
    await this.#edit(query, `Starting omp in ${destination}...`, { inline_keyboard: [] });
    try {
      guard();
      let result: { paneId: string };
      let label: string;
      if (picker.directory) {
        result = await this.#createWorkspace(picker.directory, guard);
        label = `new workspace ${picker.directory}`;
      } else if (!selected) {
        throw new Error("the selected herdr space is unavailable");
      } else if (picker.mode === "worktree") {
        if (!picker.branch) throw new Error("the worktree branch is missing");
        result = await this.#createWorktree(selected, picker.branch, guard);
        label = `new worktree ${picker.branch}`;
      } else {
        result = await this.#spawn(selected, guard);
        label = selected.label;
      }
      if (authorized()) await this.#edit(query,
        `Requested omp in ${label} (${result.paneId}). Check /sessions for registration.`, { inline_keyboard: [] });
    } catch (err) {
      if (!authorized()) return true;
      await this.#edit(
        query,
        `Could not start omp in ${destination}: ${err instanceof Error ? err.message : String(err)}`,
        { inline_keyboard: [] },
      );
    }
    return true;
  }

  #prune(): void {
    const now = this.#now();
    for (const [nonce, picker] of this.#pickers) {
      if (picker.expiresAt <= now) this.#pickers.delete(nonce);
    }
  }

  #pickerKeyboard(nonce: string, spaces: readonly ControlSpace[], page: number): InlineKeyboard {
    const pageCount = Math.max(1, Math.ceil(spaces.length / 8));
    const safePage = Math.max(0, Math.min(page, pageCount - 1));
    const start = safePage * 8;
    const rows = spaces.slice(start, start + 8).map((space, offset) => [
      { text: formatSpaceButton(space), callback_data: `sp:s:${nonce}:${start + offset}` },
    ]);
    if (pageCount > 1) {
      const nav: Array<{ text: string; callback_data: string }> = [];
      if (safePage > 0) nav.push({ text: "Previous", callback_data: `sp:p:${nonce}:${safePage - 1}` });
      if (safePage + 1 < pageCount) nav.push({ text: "Next", callback_data: `sp:p:${nonce}:${safePage + 1}` });
      rows.push(nav);
    }
    rows.push([{ text: "Cancel", callback_data: `sp:x:${nonce}` }]);
    return { inline_keyboard: rows };
  }

  #confirmationKeyboard(nonce: string): InlineKeyboard {
    return {
      inline_keyboard: [
        [{ text: "Start omp", callback_data: `sp:y:${nonce}` }],
        [{ text: "Cancel", callback_data: `sp:x:${nonce}` }],
      ],
    };
  }

  #confirmationText(picker: SpawnPicker, space: ControlSpace): string {
    if (picker.mode === "worktree") return `Create worktree ${picker.branch} from ${space.label} and start omp?`;
    if (space.ompCount === 0) return `Start omp in ${space.label}?`;
    return `${space.label} already has ${space.ompCount} live omp session${space.ompCount === 1 ? "" : "s"}.\n\nStarting another creates a parallel agent and another Telegram topic.`;
  }

  #send(msg: TgMessage, text: string, replyMarkup?: InlineKeyboard): Promise<TgMessage | undefined> {
    return sendCommandMessage({
      access: this.#getAccess(),
      callTelegram: this.#call,
      msg,
      text,
      replyMarkup,
      redirectText: 'Continue in the "omp control" topic.',
      warn: this.#warn,
    });
  }

  async #edit(query: TgCallbackQuery, text: string, replyMarkup: InlineKeyboard): Promise<void> {
    if (!query.message) return;
    await this.#call("editMessageText", {
      chat_id: String(query.message.chat.id),
      message_id: query.message.message_id,
      text,
      reply_markup: replyMarkup,
    }).catch((err) => this.#warn(`picker edit failed: ${String(err)}`));
  }

  async #answer(id: string, text?: string, showAlert = false): Promise<void> {
    await this.#call("answerCallbackQuery", {
      callback_query_id: id,
      ...(text ? { text } : {}),
      ...(showAlert ? { show_alert: true } : {}),
    }).catch(() => undefined);
  }
}
