import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TelegramUpdate } from "./telegram-client";
import type { ResolvedConfiguration } from "./types";

const LONG_POLL_SECONDS = 25;
// Must outlast one long poll plus the client's own request timeout.
const LEASE_MS = 60_000;
const FOLLOWER_POLL_MS = 2_000;
const ERROR_RETRY_MS = 10_000;

export function getReplyStorePath(
  configPath: string,
  configuration: Pick<ResolvedConfiguration, "botToken" | "chatId">,
): string {
  const key = createHash("sha256")
    .update(`${configuration.botToken}\n${configuration.chatId}`)
    .digest("hex")
    .slice(0, 16);
  return join(dirname(configPath), `replies-${key}.sqlite`);
}

/**
 * State shared by every agent session on this machine. Telegram allows one getUpdates consumer per
 * bot, so one session polls under a lease and files each reply for the session that sent the
 * message being answered.
 */
export class ReplyStore {
  readonly #database: Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#database = new Database(path, { create: true, strict: true });
    chmodSync(path, 0o600);
    this.#database.run("PRAGMA busy_timeout = 5000");
    this.#database.run(
      "CREATE TABLE IF NOT EXISTS sent (message_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL)",
    );
    this.#database.run(
      "CREATE TABLE IF NOT EXISTS topics (topic_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL)",
    );
    this.#database.run(
      "CREATE TABLE IF NOT EXISTS inbox (update_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL)",
    );
    this.#database.run(
      "CREATE TABLE IF NOT EXISTS poller (id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT, expires_at INTEGER NOT NULL, next_offset INTEGER NOT NULL)",
    );
    this.#database.run(
      "INSERT OR IGNORE INTO poller (id, owner, expires_at, next_offset) VALUES (1, NULL, 0, 0)",
    );
  }

  recordSent(messageId: number, sessionId: string): void {
    this.#database
      .query("INSERT OR REPLACE INTO sent (message_id, session_id) VALUES (?, ?)")
      .run(messageId, sessionId);
  }

  hasSent(sessionId: string): boolean {
    return (
      this.#database.query("SELECT 1 FROM sent WHERE session_id = ? LIMIT 1").get(sessionId) !==
      null
    );
  }

  recordTopic(topicId: number, sessionId: string): void {
    this.#database
      .query("INSERT OR REPLACE INTO topics (topic_id, session_id) VALUES (?, ?)")
      .run(topicId, sessionId);
  }

  forgetTopic(topicId: number): void {
    this.#database.query("DELETE FROM topics WHERE topic_id = ?").run(topicId);
  }

  topicOf(sessionId: string): number | undefined {
    return this.#database
      .query<{ topic_id: number }, [string]>("SELECT topic_id FROM topics WHERE session_id = ?")
      .get(sessionId)?.topic_id;
  }

  acquireLease(owner: string, now: number): boolean {
    return (
      this.#database
        .query(
          "UPDATE poller SET owner = $owner, expires_at = $expires WHERE owner IS NULL OR owner = $owner OR expires_at <= $now",
        )
        .run({ owner, now, expires: now + LEASE_MS }).changes === 1
    );
  }

  releaseLease(owner: string): void {
    this.#database.query("UPDATE poller SET owner = NULL WHERE owner = ?").run(owner);
  }

  nextOffset(): number {
    return (
      this.#database.query<{ next_offset: number }, []>("SELECT next_offset FROM poller").get()
        ?.next_offset ?? 0
    );
  }

  ingest(updates: readonly TelegramUpdate[], chatId: string): void {
    this.#database
      .transaction(() => {
        let nextOffset = this.nextOffset();
        for (const { update_id: updateId, message } of updates) {
          if (updateId < nextOffset) continue;
          nextOffset = updateId + 1;
          if (message?.text === undefined || String(message.chat.id) !== chatId) continue;
          const sessionId = this.#recipient(message);
          if (sessionId === undefined) continue;
          this.#database
            .query("INSERT INTO inbox (update_id, session_id, text) VALUES (?, ?, ?)")
            .run(updateId, sessionId, message.text);
        }
        this.#database.query("UPDATE poller SET next_offset = ?").run(nextOffset);
      })
      .immediate();
  }

  take(sessionId: string): string[] {
    return this.#database
      .query<{ update_id: number; text: string }, [string]>(
        "DELETE FROM inbox WHERE session_id = ? RETURNING update_id, text",
      )
      .all(sessionId)
      .sort((left, right) => left.update_id - right.update_id)
      .map(({ text }) => text);
  }

  close(): void {
    this.#database.close();
  }

  /**
   * A session's topic names it, then a quoted message names its sender; anything else answers the
   * latest send before it.
   */
  #recipient(message: NonNullable<TelegramUpdate["message"]>): string | undefined {
    const topic = this.#database
      .query<{ session_id: string }, [number]>("SELECT session_id FROM topics WHERE topic_id = ?")
      .get(message.message_thread_id ?? 0);
    if (topic !== null) return topic.session_id;
    const repliedTo = message.reply_to_message?.message_id;
    const row =
      repliedTo === undefined
        ? this.#database
            .query<{ session_id: string }, [number]>(
              "SELECT session_id FROM sent WHERE message_id < ? ORDER BY message_id DESC LIMIT 1",
            )
            .get(message.message_id)
        : this.#database
            .query<{ session_id: string }, [number]>(
              "SELECT session_id FROM sent WHERE message_id = ?",
            )
            .get(repliedTo);
    return row?.session_id;
  }
}

export interface ReplyListenerOptions {
  readonly store: ReplyStore;
  readonly sessionId: string;
  readonly chatId: string;
  readonly getUpdates: (
    offset: number,
    waitSeconds: number,
    signal: AbortSignal,
  ) => Promise<readonly TelegramUpdate[]>;
  /** False once the credentials this listener was started with are replaced or removed. */
  readonly isCurrent: () => Promise<boolean>;
  readonly deliver: (text: string) => void;
  readonly onError: (error: unknown) => void;
  readonly now: () => Date;
  readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

/** Runs until aborted or no longer current, then releases the lease and closes the store. */
export async function listenForReplies(
  options: ReplyListenerOptions,
  signal: AbortSignal,
): Promise<void> {
  const { store } = options;
  const owner = randomUUID();
  const pause = async (milliseconds: number) => {
    try {
      await options.sleep(milliseconds, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  };
  let failing = false;
  try {
    while (!signal.aborted) {
      try {
        for (const text of store.take(options.sessionId)) options.deliver(text);
        if (!(await options.isCurrent())) return;
        if (!store.acquireLease(owner, options.now().getTime())) {
          await pause(FOLLOWER_POLL_MS);
          continue;
        }
        store.ingest(
          await options.getUpdates(store.nextOffset(), LONG_POLL_SECONDS, signal),
          options.chatId,
        );
        failing = false;
      } catch (error) {
        if (signal.aborted) return;
        // Report an outage once, not on every retry.
        if (!failing) options.onError(error);
        failing = true;
        await pause(ERROR_RETRY_MS);
      }
    }
  } finally {
    store.releaseLease(owner);
    store.close();
  }
}
