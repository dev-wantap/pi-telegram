import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTelegramExtension, type ExtensionDependencies } from "../src/index";
import { ReplyStore } from "../src/replies";
import {
  TelegramClientError,
  TelegramTopicMissingError,
  type TelegramUpdate,
} from "../src/telegram-client";
import type {
  ResolvedConfiguration,
  SessionContext,
  SessionEventHandler,
  TelegramSendInput,
  TelegramSendResult,
  ToolDefinition,
} from "../src/types";

class Queue<T> {
  readonly #items: T[] = [];
  readonly #waiters: Array<(item: T) => void> = [];

  push(item: T): void {
    const waiter = this.#waiters.shift();
    if (waiter === undefined) this.#items.push(item);
    else waiter(item);
  }

  next(): Promise<T> {
    const item = this.#items.shift();
    return item === undefined
      ? new Promise((resolve) => this.#waiters.push(resolve))
      : Promise.resolve(item);
  }

  get size(): number {
    return this.#items.length;
  }
}

type Poll = {
  readonly offset: number;
  readonly answer: (updates: readonly TelegramUpdate[]) => void;
  readonly fail: (error: Error) => void;
};

class FakeTelegram {
  readonly polls = new Queue<Poll>();
  readonly topics = new Map<number, string>();
  readonly sentTopics: Array<number | undefined> = [];
  #lastMessageId = 100;

  constructor(readonly topicsEnabled = false) {}

  createForumTopic = async (_chatId: string, name: string) => {
    this.#lastMessageId += 1;
    this.topics.set(this.#lastMessageId, name);
    return { message_thread_id: this.#lastMessageId };
  };

  sendMessage = async (_chatId: string, _text: string, _signal?: AbortSignal, topicId?: number) => {
    if (topicId !== undefined && !this.topics.has(topicId)) {
      throw new TelegramTopicMissingError("Telegram topic no longer exists");
    }
    this.sentTopics.push(topicId);
    this.#lastMessageId += 1;
    return { message_id: this.#lastMessageId };
  };

  sendDocument = (
    chatId: string,
    _path: string,
    caption: string,
    signal?: AbortSignal,
    topicId?: number,
  ) => this.sendMessage(chatId, caption, signal, topicId);

  getUpdates = (offset: number, _waitSeconds: number, signal?: AbortSignal) =>
    new Promise<readonly TelegramUpdate[]>((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new TelegramClientError("cancelled")));
      this.polls.push({ offset, answer: resolve, fail: reject });
    });
}

function reply(
  updateId: number,
  messageId: number,
  text: string,
  options: { readonly to?: number; readonly chatId?: number; readonly topic?: number } = {},
): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      date: 1_700_000_000,
      chat: { id: options.chatId ?? 42, type: "private" },
      text,
      ...(options.topic === undefined ? {} : { message_thread_id: options.topic }),
      ...(options.to === undefined ? {} : { reply_to_message: { message_id: options.to } }),
    },
  };
}

let directory: string;
let path: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pi-telegram-replies-"));
  path = join(directory, "replies.sqlite");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function createSession(
  telegram: FakeTelegram,
  sessionId: string,
  options: { readonly chatId?: string; readonly mode?: "tui" | "print" } = {},
) {
  let configuration: ResolvedConfiguration | undefined = {
    botToken: "synthetic-secret-token",
    chatId: options.chatId ?? "42",
    source: "file",
  };
  const received = new Queue<string>();
  const sleeps = new Queue<{ readonly milliseconds: number; readonly wake: () => void }>();
  const notifications: string[] = [];
  const handlers = new Map<string, SessionEventHandler>();
  let tool: ToolDefinition<TelegramSendInput, TelegramSendResult> | undefined;
  const dependencies: ExtensionDependencies = {
    environment: {},
    now: () => new Date("2026-08-04T00:00:00.000Z"),
    resolveConfiguration: async () => configuration,
    saveConfiguration: async () => undefined,
    logoutConfiguration: async () => undefined,
    promptSecret: async () => undefined,
    createClient: () => ({
      getMe: async () => ({ first_name: "Notifier", has_topics_enabled: telegram.topicsEnabled }),
      createForumTopic: telegram.createForumTopic,
      getChat: async () => ({ id: 42 }),
      sendMessage: telegram.sendMessage,
      sendDocument: telegram.sendDocument,
      getUpdates: telegram.getUpdates,
    }),
    openReplyStore: () => new ReplyStore(path),
    sleep: (milliseconds, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
        sleeps.push({ milliseconds, wake: resolve });
      }),
  };
  const context: SessionContext = {
    cwd: "/tmp/project",
    mode: options.mode ?? "tui",
    sessionManager: { getSessionId: () => sessionId, getSessionName: () => `session ${sessionId}` },
    ui: {
      input: async () => undefined,
      confirm: async () => false,
      notify: (message) => notifications.push(message),
      custom: async () => {
        throw new Error("Unexpected custom UI call");
      },
    },
  };
  createTelegramExtension(
    {
      registerCommand: () => undefined,
      registerTool: (definition) => {
        tool = definition;
      },
      on: (event: string, handler: SessionEventHandler) => {
        handlers.set(event, handler);
      },
      sendUserMessage: (content, delivery) => {
        expect(delivery).toEqual({ deliverAs: "steer" });
        received.push(content);
      },
    },
    dependencies,
  );
  return {
    received,
    sleeps,
    notifications,
    logout: () => {
      configuration = undefined;
    },
    send: async (attachment: { readonly file?: string } = {}) => {
      const input = { text: "done", ...attachment };
      const result = await tool?.execute("call", input, undefined, undefined, context);
      expect(result?.details.sent).toBe(true);
      return result?.details.messageId ?? 0;
    },
    start: async () => handlers.get("session_start")?.({}, context),
    shutdown: async () => handlers.get("session_shutdown")?.({}, context),
  };
}

describe("Telegram replies", () => {
  test("a reply reaches the session that sent the message and is confirmed", async () => {
    const telegram = new FakeTelegram();
    const session = createSession(telegram, "a");
    await session.start();
    expect(telegram.polls.size).toBe(0);

    const sent = await session.send();
    const poll = await telegram.polls.next();
    expect(poll.offset).toBe(0);
    poll.answer([reply(7, sent + 1, "/deploy it", { to: sent })]);

    expect(await session.received.next()).toBe("[Telegram] /deploy it");
    expect((await telegram.polls.next()).offset).toBe(8);
    await session.shutdown();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test("one session polls and files replies for the others", async () => {
    const telegram = new FakeTelegram();
    const leader = createSession(telegram, "a");
    const follower = createSession(telegram, "b");
    const leaderMessage = await leader.send();
    const poll = await telegram.polls.next();
    const followerMessage = await follower.send();
    const waiting = await follower.sleeps.next();
    expect(telegram.polls.size).toBe(0);

    poll.answer([
      reply(1, 201, "for a", { to: leaderMessage }),
      reply(2, 202, "for b", { to: followerMessage }),
      reply(3, 203, "latest"),
    ]);
    expect(await leader.received.next()).toBe("[Telegram] for a");
    waiting.wake();
    expect(await follower.received.next()).toBe("[Telegram] for b");
    expect(await follower.received.next()).toBe("[Telegram] latest");

    await telegram.polls.next();
    const takeover = await follower.sleeps.next();
    await leader.shutdown();
    takeover.wake();
    expect((await telegram.polls.next()).offset).toBe(4);
    await follower.shutdown();
    expect(leader.received.size + follower.received.size).toBe(0);
  });

  test("a resumed session receives replies that arrived while it was closed", async () => {
    const telegram = new FakeTelegram();
    const closed = createSession(telegram, "a");
    const sent = await closed.send();
    await telegram.polls.next();
    await closed.shutdown();

    const other = createSession(telegram, "b");
    await other.send();
    (await telegram.polls.next()).answer([reply(1, 201, "while away", { to: sent })]);
    await telegram.polls.next();

    const resumed = createSession(telegram, "a");
    await resumed.start();
    expect(await resumed.received.next()).toBe("[Telegram] while away");
    await resumed.shutdown();
    await other.shutdown();
  });

  test("each session gets one topic, and text in a topic reaches its session", async () => {
    const telegram = new FakeTelegram(true);
    const first = createSession(telegram, "a");
    const second = createSession(telegram, "b");
    await Promise.all([first.send(), first.send()]);
    const poll = await telegram.polls.next();
    await second.send();
    const waiting = await second.sleeps.next();
    expect([...telegram.topics.values()]).toEqual(["project · session a", "project · session b"]);
    const [topicA = 0, topicB = 0] = telegram.topics.keys();
    expect(telegram.sentTopics).toEqual([topicA, topicA, topicB]);

    poll.answer([
      reply(1, 201, "plain in a", { topic: topicA }),
      reply(2, 202, "plain in b", { topic: topicB, to: topicB }),
    ]);
    expect(await first.received.next()).toBe("[Telegram] plain in a");
    waiting.wake();
    expect(await second.received.next()).toBe("[Telegram] plain in b");
    await first.shutdown();
    await second.shutdown();
  });

  test("a reply to a sent file reaches the session through its topic", async () => {
    const telegram = new FakeTelegram(true);
    const session = createSession(telegram, "a");
    const sent = await session.send({ file: "report.pdf" });
    const [topic = 0] = telegram.topics.keys();
    expect(telegram.sentTopics).toEqual([topic]);
    (await telegram.polls.next()).answer([reply(1, sent + 1, "got it", { to: sent })]);
    expect(await session.received.next()).toBe("[Telegram] got it");
    await telegram.polls.next();
    await session.shutdown();
  });

  test("a deleted topic is replaced on the next send", async () => {
    const telegram = new FakeTelegram(true);
    const session = createSession(telegram, "a");
    await session.send();
    const [deleted = 0] = telegram.topics.keys();
    telegram.topics.delete(deleted);
    await session.send();
    const [replacement] = telegram.topics.keys();
    expect(replacement).not.toBe(deleted);
    expect(telegram.sentTopics).toEqual([deleted, replacement]);
    await session.shutdown();
  });

  test("ignores other chats, unknown quotes, and messages older than any send", () => {
    const store = new ReplyStore(path);
    store.recordSent(101, "a");
    store.ingest(
      [
        reply(1, 200, "other chat", { to: 101, chatId: 43 }),
        reply(2, 201, "unknown quote", { to: 99 }),
        reply(3, 100, "before the send"),
        { update_id: 4 },
        reply(5, 202, "kept"),
      ],
      "42",
    );
    expect(store.take("a")).toEqual(["kept"]);
    store.ingest([reply(5, 202, "kept")], "42");
    expect(store.take("a")).toEqual([]);
    expect(store.nextOffset()).toBe(6);
    store.close();
  });

  test("an expired lease can be taken over", () => {
    const store = new ReplyStore(path);
    expect(store.acquireLease("a", 0)).toBe(true);
    expect(store.acquireLease("b", 59_999)).toBe(false);
    expect(store.acquireLease("b", 60_000)).toBe(true);
    store.close();
  });

  test("never polls for group chats or one-shot sessions", async () => {
    const telegram = new FakeTelegram();
    const group = createSession(telegram, "a", { chatId: "-100001" });
    const print = createSession(telegram, "b", { mode: "print" });
    for (const session of [group, print]) {
      await session.send();
      await session.start();
      await session.shutdown();
    }
    expect(telegram.polls.size).toBe(0);
  });

  test("reports an outage once, retries, and stops after logout", async () => {
    const telegram = new FakeTelegram();
    const session = createSession(telegram, "a");
    await session.send();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      (await telegram.polls.next()).fail(new TelegramClientError("Telegram request failed"));
      (await session.sleeps.next()).wake();
    }
    expect(session.notifications).toEqual(["Telegram replies: Telegram request failed"]);

    const poll = await telegram.polls.next();
    session.logout();
    poll.answer([]);
    await session.shutdown();
    expect(telegram.polls.size).toBe(0);
  });
});
