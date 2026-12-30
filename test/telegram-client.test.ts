import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  TelegramClient,
  TelegramClientError,
  TelegramTopicMissingError,
} from "../src/telegram-client";

const requestBodySchema = z.record(z.string(), z.unknown());

type FetchCall = {
  readonly url: string;
  readonly body: Readonly<Record<string, unknown>>;
};

type ChatResult = {
  readonly id: number;
  readonly type: "private" | "group" | "supergroup" | "channel";
  readonly first_name?: string;
};

type MessageResult = {
  readonly message_id: number;
  readonly date: number;
  readonly chat: ChatResult;
  readonly text?: string;
};

type FetchFunction = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function createFetch(responses: readonly (Response | Error)[], calls: FetchCall[]): FetchFunction {
  let index = 0;
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const parsedBody = requestBodySchema.parse(await request.clone().json());
    calls.push({ url: request.url, body: parsedBody });
    const response = responses[index];
    index += 1;
    if (response === undefined) throw new Error("Unexpected request");
    if (response instanceof Error) throw response;
    return response;
  };
}

const user = {
  id: 7,
  is_bot: true,
  first_name: "Notifier",
  username: "notify_bot",
};
const chat: ChatResult = {
  id: 42,
  type: "private",
  first_name: "Kim",
};
const message: MessageResult = {
  message_id: 9,
  date: 1_700_000_000,
  chat,
  text: "done",
};

describe("TelegramClient", () => {
  test("posts getMe, getChat, and sendMessage with exact bodies", async () => {
    const calls: FetchCall[] = [];
    const client = new TelegramClient({
      token: "synthetic-secret-token",
      baseUrl: "https://telegram.test",
      fetch: createFetch(
        [
          jsonResponse({ ok: true, result: user }),
          jsonResponse({ ok: true, result: chat }),
          jsonResponse({ ok: true, result: message }),
        ],
        calls,
      ),
    });

    expect(await client.getMe()).toEqual(user);
    expect(await client.getChat("-100001")).toEqual(chat);
    expect(await client.sendMessage("-100001", "done")).toEqual(message);
    expect(calls.map(({ body }) => body)).toEqual([
      {},
      { chat_id: "-100001" },
      { chat_id: "-100001", text: "done" },
    ]);
    expect(calls.every(({ url }) => url.startsWith("https://telegram.test/bot"))).toBe(true);
  });

  test("long polls getUpdates beyond the ordinary request timeout", async () => {
    const calls: FetchCall[] = [];
    const timeouts: number[] = [];
    const update = { update_id: 5, message: { ...message, reply_to_message: { message_id: 8 } } };
    const client = new TelegramClient({
      token: "secret",
      fetch: createFetch([jsonResponse({ ok: true, result: [update] })], calls),
      createTimeoutSignal: (milliseconds) => {
        timeouts.push(milliseconds);
        return new AbortController().signal;
      },
    });

    expect(await client.getUpdates(5, 25)).toEqual([update]);
    expect(calls[0]?.body).toEqual({ offset: 5, timeout: 25, allowed_updates: ["message"] });
    expect(timeouts).toEqual([40_000]);
  });

  test("creates a topic, sends into it, and identifies a deleted topic", async () => {
    const calls: FetchCall[] = [];
    const client = new TelegramClient({
      token: "secret",
      fetch: createFetch(
        [
          jsonResponse({ ok: true, result: { message_thread_id: 77, name: "work" } }),
          jsonResponse({ ok: true, result: message }),
          jsonResponse(
            { ok: false, error_code: 400, description: "Bad Request: message thread not found" },
            400,
          ),
        ],
        calls,
      ),
    });

    expect(await client.createForumTopic("42", "work")).toEqual({ message_thread_id: 77 });
    await client.sendMessage("42", "done", undefined, 77);
    await expect(client.sendMessage("42", "done", undefined, 77)).rejects.toBeInstanceOf(
      TelegramTopicMissingError,
    );
    expect(calls.map(({ body }) => body)).toEqual([
      { chat_id: "42", name: "work" },
      { chat_id: "42", text: "done", message_thread_id: 77 },
      { chat_id: "42", text: "done", message_thread_id: 77 },
    ]);
  });

  test("accepts 1 and 4096 Unicode code points", async () => {
    const calls: FetchCall[] = [];
    const client = new TelegramClient({
      token: "secret",
      fetch: createFetch(
        [jsonResponse({ ok: true, result: message }), jsonResponse({ ok: true, result: message })],
        calls,
      ),
    });

    await client.sendMessage("1", "🙂");
    await client.sendMessage("1", "🙂".repeat(4096));
    expect(calls).toHaveLength(2);
  });

  test.each(["", "x".repeat(4097)])("rejects invalid text boundary", async (text) => {
    const calls: FetchCall[] = [];
    const client = new TelegramClient({
      token: "secret",
      fetch: createFetch([], calls),
    });

    await expect(client.sendMessage("1", text)).rejects.toBeInstanceOf(TelegramClientError);
    expect(calls).toHaveLength(0);
  });

  test("uploads a file with its name, caption, and topic", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-telegram-upload-"));
    try {
      const path = join(directory, "보고서.pdf");
      await writeFile(path, "%PDF-test");
      const forms: FormData[] = [];
      const timeouts: number[] = [];
      const client = new TelegramClient({
        token: "secret",
        fetch: async (input, init) => {
          const request = input instanceof Request ? input : new Request(input, init);
          expect(request.url).toEndWith("/sendDocument");
          forms.push(await request.formData());
          return forms.length === 1
            ? jsonResponse({ ok: false, error_code: 500, description: "Unavailable" }, 500)
            : jsonResponse({ ok: true, result: message });
        },
        sleep: async () => undefined,
        createTimeoutSignal: (milliseconds) => {
          timeouts.push(milliseconds);
          return new AbortController().signal;
        },
      });

      expect(await client.sendDocument("42", path, "여기요", undefined, 77)).toEqual(message);
      expect(forms).toHaveLength(2);
      for (const form of forms) {
        expect(form.get("chat_id")).toBe("42");
        expect(form.get("caption")).toBe("여기요");
        expect(form.get("message_thread_id")).toBe("77");
        const document = form.get("document");
        if (!(document instanceof File)) throw new Error("Missing document");
        expect(document.name).toBe("보고서.pdf");
        expect(await document.text()).toBe("%PDF-test");
      }
      expect(timeouts).toEqual([120_000]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("rejects unusable files and captions before any request", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-telegram-upload-"));
    try {
      const calls: FetchCall[] = [];
      const client = new TelegramClient({ token: "secret", fetch: createFetch([], calls) });
      const [good, empty, large] = ["good", "empty", "large"].map((name) => join(directory, name));
      if (good === undefined || empty === undefined || large === undefined) throw new Error();
      await Promise.all([writeFile(good, "x"), writeFile(empty, ""), writeFile(large, "")]);
      await truncate(large, 50 * 1024 * 1024 + 1);

      await expect(client.sendDocument("1", join(directory, "none"), "a")).rejects.toThrow("exist");
      await expect(client.sendDocument("1", directory, "a")).rejects.toThrow("regular file");
      await expect(client.sendDocument("1", empty, "a")).rejects.toThrow("empty");
      await expect(client.sendDocument("1", large, "a")).rejects.toThrow("50 MB");
      await expect(client.sendDocument("1", good, "")).rejects.toThrow("1024");
      await expect(client.sendDocument("1", good, "x".repeat(1025))).rejects.toThrow("1024");
      expect(calls).toHaveLength(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("retries 429 once using retry_after", async () => {
    const calls: FetchCall[] = [];
    const delays: number[] = [];
    const client = new TelegramClient({
      token: "secret",
      fetch: createFetch(
        [
          jsonResponse(
            {
              ok: false,
              error_code: 429,
              description: "Too Many Requests",
              parameters: { retry_after: 2 },
            },
            429,
          ),
          jsonResponse({ ok: true, result: message }),
        ],
        calls,
      ),
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    });

    expect(await client.sendMessage("1", "done")).toEqual(message);
    expect(calls).toHaveLength(2);
    expect(delays).toEqual([2000]);
  });

  test("retries 5xx twice with exponential delays", async () => {
    const calls: FetchCall[] = [];
    const delays: number[] = [];
    const unavailable = { ok: false, error_code: 500, description: "Unavailable" };
    const client = new TelegramClient({
      token: "secret",
      fetch: createFetch(
        [
          jsonResponse(unavailable, 500),
          jsonResponse(unavailable, 503),
          jsonResponse({ ok: true, result: user }),
        ],
        calls,
      ),
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
    });

    expect(await client.getMe()).toEqual(user);
    expect(calls).toHaveLength(3);
    expect(delays).toEqual([100, 200]);
  });

  test("retries malformed 5xx responses before parsing", async () => {
    const calls: FetchCall[] = [];
    const delays: number[] = [];
    const client = new TelegramClient({
      token: "secret",
      fetch: createFetch(
        [
          new Response("<html>bad gateway</html>", { status: 502 }),
          new Response("upstream failure", { status: 503 }),
          jsonResponse({ ok: true, result: user }),
        ],
        calls,
      ),
      sleep: async (milliseconds: number) => {
        delays.push(milliseconds);
      },
    });

    expect(await client.getMe()).toEqual(user);
    expect(calls).toHaveLength(3);
    expect(delays).toEqual([100, 200]);
  });

  test("does not retry ordinary 4xx or malformed responses", async () => {
    const forbiddenCalls: FetchCall[] = [];
    const malformedCalls: FetchCall[] = [];
    const forbidden = new TelegramClient({
      token: "secret",
      fetch: createFetch(
        [jsonResponse({ ok: false, error_code: 403, description: "Forbidden" }, 403)],
        forbiddenCalls,
      ),
    });
    const malformed = new TelegramClient({
      token: "secret",
      fetch: createFetch([jsonResponse({ unexpected: true })], malformedCalls),
    });

    await expect(forbidden.getMe()).rejects.toBeInstanceOf(TelegramClientError);
    await expect(malformed.getMe()).rejects.toBeInstanceOf(TelegramClientError);
    expect(forbiddenCalls).toHaveLength(1);
    expect(malformedCalls).toHaveLength(1);
  });

  test("normalizes token whitespace and explains Telegram 404 rejection", async () => {
    const normalizedCalls: FetchCall[] = [];
    const normalized = new TelegramClient({
      token: " 123456:secret \n",
      baseUrl: "https://telegram.test",
      fetch: createFetch([jsonResponse({ ok: true, result: user })], normalizedCalls),
    });
    const rejected = new TelegramClient({
      token: "bot123456:secret",
      fetch: createFetch(
        [jsonResponse({ ok: false, error_code: 404, description: "Not Found" }, 404)],
        [],
      ),
    });

    expect(await normalized.getMe()).toEqual(user);
    expect(normalizedCalls[0]?.url).toBe("https://telegram.test/bot123456%3Asecret/getMe");
    await expect(rejected.getMe()).rejects.toThrow("BotFather");
  });

  test("propagates caller cancellation without retrying", async () => {
    const calls: FetchCall[] = [];
    const controller = new AbortController();
    controller.abort();
    const client = new TelegramClient({
      token: "secret",
      fetch: createFetch([jsonResponse({ ok: true, result: user })], calls),
    });

    await expect(client.getMe(controller.signal)).rejects.toThrow("cancelled");
    expect(calls.length).toBeLessThanOrEqual(1);
  });

  test("supports deterministic timeout injection", async () => {
    const calls: FetchCall[] = [];
    const timeout = new AbortController();
    timeout.abort();
    const client = new TelegramClient({
      token: "secret",
      fetch: createFetch([jsonResponse({ ok: true, result: user })], calls),
      createTimeoutSignal: () => timeout.signal,
    });

    await expect(client.getMe()).rejects.toThrow("timed out");
  });

  test("sanitizes transport errors", async () => {
    const token = "synthetic-secret-token";
    const client = new TelegramClient({
      token,
      fetch: createFetch([new Error(`failed https://api.telegram.org/bot${token}/getMe`)], []),
    });

    let caught: unknown;
    try {
      await client.getMe();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TelegramClientError);
    const messageText = caught instanceof Error ? caught.message : String(caught);
    expect(messageText).not.toContain(token);
    expect(messageText).not.toContain("https://");
  });
});
