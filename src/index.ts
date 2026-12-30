import { basename, resolve } from "node:path";
import type { ExtensionAPI as SenpiExtensionAPI } from "@code-yeongyu/senpi";
import type { ExtensionAPI as PiExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";
import {
  getConfigPath,
  logoutConfiguration,
  resolveConfiguration,
  saveConfiguration,
} from "./config";
import { getReplyStorePath, listenForReplies, ReplyStore } from "./replies";
import { promptSecretInput } from "./secret-input";
import {
  abortableSleep,
  TelegramClient,
  TelegramClientError,
  TelegramTopicMissingError,
  type TelegramUpdate,
} from "./telegram-client";
import type {
  CommandContext,
  CommandDefinition,
  ExtensionAPI,
  ResolvedConfiguration,
  SessionContext,
  TelegramConfig,
  TelegramSendInput,
  TelegramSendResult,
  ToolDefinition,
} from "./types";

const TEST_MESSAGE = "pi-telegram test message";
const NON_INTERACTIVE_GUIDANCE =
  "Interactive UI is required for /telegram-login. Configure PI_TELEGRAM_BOT_TOKEN and PI_TELEGRAM_CHAT_ID instead.";

interface BotInfo {
  readonly first_name: string;
  readonly username?: string | undefined;
  readonly has_topics_enabled?: boolean | undefined;
}

interface ChatInfo {
  readonly id: number;
  readonly title?: string | undefined;
  readonly first_name?: string | undefined;
  readonly username?: string | undefined;
}

interface MessageInfo {
  readonly message_id: number;
}

export interface TelegramClientPort {
  getMe(signal?: AbortSignal): Promise<BotInfo>;
  getChat(chatId: string, signal?: AbortSignal): Promise<ChatInfo>;
  createForumTopic(
    chatId: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<{ readonly message_thread_id: number }>;
  sendMessage(
    chatId: string,
    text: string,
    signal?: AbortSignal,
    topicId?: number,
  ): Promise<MessageInfo>;
  sendDocument(
    chatId: string,
    path: string,
    caption: string,
    signal?: AbortSignal,
    topicId?: number,
  ): Promise<MessageInfo>;
  getUpdates(
    offset: number,
    waitSeconds: number,
    signal?: AbortSignal,
  ): Promise<readonly TelegramUpdate[]>;
}

export interface ExtensionDependencies {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly now: () => Date;
  readonly resolveConfiguration: (
    environment: Readonly<Record<string, string | undefined>>,
  ) => Promise<ResolvedConfiguration | undefined>;
  readonly saveConfiguration: (configuration: TelegramConfig) => Promise<void>;
  readonly logoutConfiguration: () => Promise<void>;
  readonly promptSecret: (ui: NonNullable<CommandContext["ui"]>) => Promise<string | undefined>;
  readonly createClient: (token: string) => TelegramClientPort;
  readonly openReplyStore: (configuration: ResolvedConfiguration) => ReplyStore;
  readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

const productionDependencies: ExtensionDependencies = {
  environment: process.env,
  now: () => new Date(),
  resolveConfiguration,
  saveConfiguration: async (configuration) => saveConfiguration(configuration),
  logoutConfiguration: async () => logoutConfiguration(),
  promptSecret: promptSecretInput,
  createClient: (token) => new TelegramClient({ token }),
  openReplyStore: (configuration) =>
    new ReplyStore(getReplyStorePath(getConfigPath(), configuration)),
  sleep: abortableSleep,
};

function errorMessage(error: unknown): string {
  return error instanceof TelegramClientError ? error.message : "Telegram operation failed";
}

function notify(
  context: CommandContext,
  message: string,
  level: "info" | "warning" | "error" = "info",
): void {
  context.ui?.notify(message, level);
}

function acceptsNoArguments(
  arguments_: string,
  context: CommandContext,
  commandName: string,
): boolean {
  if (arguments_.trim().length === 0) return true;
  notify(context, `Usage: /${commandName}`, "error");
  return false;
}

async function configured(
  dependencies: ExtensionDependencies,
  context: CommandContext,
): Promise<ResolvedConfiguration | undefined> {
  const configuration = await dependencies.resolveConfiguration(dependencies.environment);
  if (configuration === undefined) {
    notify(
      context,
      "Telegram is not configured. Run /telegram-login or set PI_TELEGRAM_BOT_TOKEN and PI_TELEGRAM_CHAT_ID.",
      "error",
    );
  }
  return configuration;
}

function chatLabel(chat: ChatInfo): string {
  if (chat.title !== undefined) return chat.title;
  if (chat.username !== undefined) return `@${chat.username}`;
  if (chat.first_name !== undefined) return chat.first_name;
  return String(chat.id);
}

function topicName(context: SessionContext, now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const label =
    context.sessionManager.getSessionName() ??
    `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return [...`${basename(context.cwd)} · ${label}`].slice(0, 128).join("");
}

function post(
  client: TelegramClientPort,
  chatId: string,
  { text, file }: TelegramSendInput,
  signal: AbortSignal | undefined,
  topicId?: number,
): Promise<MessageInfo> {
  return file === undefined
    ? client.sendMessage(chatId, text, signal, topicId)
    : client.sendDocument(chatId, file, text, signal, topicId);
}

export interface ReplyBridge {
  /** Resumes listening when this session has sent messages that may still be answered. */
  start(context: SessionContext): Promise<void>;
  /** Sends into this session's topic when the bot has topics, then listens for replies. */
  send(
    input: TelegramSendInput,
    configuration: ResolvedConfiguration,
    context: SessionContext,
    signal: AbortSignal | undefined,
  ): Promise<MessageInfo>;
  stop(): Promise<void>;
}

export function createReplyBridge(
  dependencies: ExtensionDependencies,
  deliver: (text: string) => void,
): ReplyBridge {
  let active:
    | {
        readonly configuration: ResolvedConfiguration;
        readonly controller: AbortController;
        readonly finished: Promise<void>;
      }
    | undefined;
  let lastSend: Promise<unknown> = Promise.resolve();

  const sameTarget = (left: ResolvedConfiguration, right: ResolvedConfiguration | undefined) =>
    left.botToken === right?.botToken && left.chatId === right.chatId;

  const canReceive = (configuration: ResolvedConfiguration, context: SessionContext) =>
    // Anyone in a group could steer the agent, so only a private chat (positive ID) is read.
    !configuration.chatId.startsWith("-") && context.mode !== "print" && context.mode !== "json";

  const warn = (context: SessionContext, error: unknown) =>
    context.ui?.notify(`Telegram replies: ${errorMessage(error)}`, "warning");

  const listen = (configuration: ResolvedConfiguration, context: SessionContext) => {
    if (active !== undefined && sameTarget(active.configuration, configuration)) return;
    active?.controller.abort();
    const controller = new AbortController();
    const client = dependencies.createClient(configuration.botToken);
    const finished = listenForReplies(
      {
        store: dependencies.openReplyStore(configuration),
        sessionId: context.sessionManager.getSessionId(),
        chatId: configuration.chatId,
        getUpdates: (offset, waitSeconds, signal) => client.getUpdates(offset, waitSeconds, signal),
        isCurrent: async () =>
          sameTarget(
            configuration,
            await dependencies.resolveConfiguration(dependencies.environment),
          ),
        deliver,
        onError: (error) => warn(context, error),
        now: dependencies.now,
        sleep: dependencies.sleep,
      },
      controller.signal,
    )
      .catch((error) => warn(context, error))
      .finally(() => {
        if (active?.controller === controller) active = undefined;
      });
    active = { configuration, controller, finished };
  };

  const sendFromSession: ReplyBridge["send"] = async (input, configuration, context, signal) => {
    const { chatId } = configuration;
    const client = dependencies.createClient(configuration.botToken);
    if (!canReceive(configuration, context)) return post(client, chatId, input, signal);

    const sessionId = context.sessionManager.getSessionId();
    const store = dependencies.openReplyStore(configuration);
    try {
      const openTopic = async () => {
        if ((await client.getMe(signal)).has_topics_enabled !== true) return undefined;
        const name = topicName(context, dependencies.now());
        const topic = await client.createForumTopic(chatId, name, signal);
        store.recordTopic(topic.message_thread_id, sessionId);
        return topic.message_thread_id;
      };
      const topicId = store.topicOf(sessionId) ?? (await openTopic());
      let message: MessageInfo;
      try {
        message = await post(client, chatId, input, signal, topicId);
      } catch (error) {
        if (!(error instanceof TelegramTopicMissingError) || topicId === undefined) throw error;
        store.forgetTopic(topicId);
        message = await post(client, chatId, input, signal, await openTopic());
      }
      try {
        store.recordSent(message.message_id, sessionId);
        listen(configuration, context);
      } catch (error) {
        // The message is already out, so a tracking failure must not report the send as failed.
        warn(context, error);
      }
      return message;
    } finally {
      store.close();
    }
  };

  return {
    start: async (context) => {
      try {
        const configuration = await dependencies.resolveConfiguration(dependencies.environment);
        if (configuration === undefined || !canReceive(configuration, context)) return;
        const store = dependencies.openReplyStore(configuration);
        const resuming = store.hasSent(context.sessionManager.getSessionId());
        store.close();
        if (resuming) listen(configuration, context);
      } catch (error) {
        warn(context, error);
      }
    },
    send: (...message) => {
      // One at a time, so parallel tool calls share the session's topic and keep their order.
      const sending = lastSend.then(() => sendFromSession(...message));
      lastSend = sending.catch(() => undefined);
      return sending;
    },
    stop: async () => {
      const stopping = active;
      stopping?.controller.abort();
      await stopping?.finished;
    },
  };
}

export function createTelegramTool(
  dependencies: ExtensionDependencies,
  send: ReplyBridge["send"] = (input, configuration, _context, signal) =>
    post(dependencies.createClient(configuration.botToken), configuration.chatId, input, signal),
): ToolDefinition<TelegramSendInput, TelegramSendResult> {
  return {
    name: "telegram_send",
    label: "Send Telegram message",
    description:
      "Send a Telegram message only when the user explicitly requests it, project instructions require a completion notification, or you are answering a user message that starts with [Telegram], which the user sent from Telegram. Attach a file only when the user asked for that file. The configured recipient cannot be overridden.",
    parameters: Type.Object(
      {
        text: Type.String({
          description:
            "Message text, 1 to 4096 Unicode code points after entity parsing; this extension sends no entities. With a file, at most 1024.",
          minLength: 1,
          maxLength: 4096,
        }),
        file: Type.Optional(
          Type.String({
            description:
              "Path of one local file to attach, up to 50 MB. Relative paths start at the working directory.",
            minLength: 1,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (_toolCallId, input, signal, _onUpdate, context) => {
      try {
        const configuration = await dependencies.resolveConfiguration(dependencies.environment);
        if (configuration === undefined) {
          return {
            content: [{ type: "text", text: "Telegram send failed: Telegram is not configured." }],
            details: { sent: false, error: "Telegram is not configured." },
          };
        }
        const file = input.file === undefined ? {} : { file: resolve(context.cwd, input.file) };
        const message = await send({ text: input.text, ...file }, configuration, context, signal);
        return {
          content: [{ type: "text", text: "Telegram message sent." }],
          details: { sent: true, messageId: message.message_id },
        };
      } catch (error) {
        const message = errorMessage(error);
        return {
          content: [{ type: "text", text: `Telegram send failed: ${message}` }],
          details: { sent: false, error: message },
        };
      }
    },
  };
}

export function createTelegramCommands(
  dependencies: ExtensionDependencies,
): Readonly<Record<string, CommandDefinition>> {
  return {
    "telegram-login": {
      description: "Configure a Telegram bot and target chat",
      handler: async (arguments_, context) => {
        if (!acceptsNoArguments(arguments_, context, "telegram-login")) return;
        if (
          (context.mode !== undefined && context.mode !== "tui") ||
          context.hasUI === false ||
          context.ui === undefined
        ) {
          notify(context, NON_INTERACTIVE_GUIDANCE, "error");
          return;
        }
        const token = await dependencies.promptSecret(context.ui);
        if (token === undefined) {
          notify(context, "Telegram login cancelled.", "warning");
          return;
        }
        try {
          const client = dependencies.createClient(token);
          const bot = await client.getMe();
          const botUsername = bot.username ?? bot.first_name;
          notify(
            context,
            `Connected bot: ${bot.username === undefined ? bot.first_name : `@${bot.username}`}`,
          );
          const chatId = await context.ui.input("Telegram Chat ID", "123456789 or @channel");
          if (chatId === undefined || chatId.length === 0) {
            notify(context, "Telegram login cancelled.", "warning");
            return;
          }
          const target = await client.getChat(chatId);
          notify(context, `Target: ${chatLabel(target)}`);
          const confirmed = await context.ui.confirm(
            "Confirm Telegram target",
            `Use ${bot.username === undefined ? bot.first_name : `@${bot.username}`} with ${chatLabel(target)}?`,
          );
          if (!confirmed) {
            notify(context, "Telegram login cancelled.", "warning");
            return;
          }
          if (await context.ui.confirm("Telegram", "Send a test message?")) {
            await client.sendMessage(String(target.id), TEST_MESSAGE);
          }
          await dependencies.saveConfiguration({
            version: 1,
            botToken: token,
            chatId: String(target.id),
            botUsername,
            updatedAt: dependencies.now().toISOString(),
          });
          notify(context, "Telegram configuration saved.");
        } catch (error) {
          notify(context, errorMessage(error), "error");
        }
      },
    },
    "telegram-status": {
      description: "Show Telegram configuration status",
      handler: async (arguments_, context) => {
        if (!acceptsNoArguments(arguments_, context, "telegram-status")) return;
        const configuration = await configured(dependencies, context);
        if (configuration === undefined) return;
        try {
          const client = dependencies.createClient(configuration.botToken);
          const bot = await client.getMe();
          const target = await client.getChat(configuration.chatId);
          const botLabel = bot.username === undefined ? bot.first_name : `@${bot.username}`;
          notify(
            context,
            `Telegram connected: ${botLabel} -> ${chatLabel(target)} (chat ${configuration.chatId}) via ${configuration.source}.`,
          );
        } catch (error) {
          notify(context, errorMessage(error), "error");
        }
      },
    },
    "telegram-test": {
      description: "Send a Telegram test message",
      handler: async (arguments_, context) => {
        if (!acceptsNoArguments(arguments_, context, "telegram-test")) return;
        const configuration = await configured(dependencies, context);
        if (configuration === undefined) return;
        try {
          await dependencies
            .createClient(configuration.botToken)
            .sendMessage(configuration.chatId, TEST_MESSAGE);
          notify(context, "Telegram test message sent.");
        } catch (error) {
          notify(context, errorMessage(error), "error");
        }
      },
    },
    "telegram-logout": {
      description: "Remove the local Telegram configuration file",
      handler: async (arguments_, context) => {
        if (!acceptsNoArguments(arguments_, context, "telegram-logout")) return;
        await dependencies.logoutConfiguration();
        notify(
          context,
          "Telegram configuration file removed. Environment variables are unchanged.",
        );
      },
    },
  };
}

export function createTelegramExtension(
  api: ExtensionAPI,
  dependencies: ExtensionDependencies = productionDependencies,
): void {
  for (const [name, definition] of Object.entries(createTelegramCommands(dependencies))) {
    api.registerCommand(name, definition);
  }
  const replies = createReplyBridge(dependencies, (text) =>
    api.sendUserMessage(`[Telegram] ${text}`, { deliverAs: "steer" }),
  );
  api.registerTool(createTelegramTool(dependencies, replies.send));
  api.on("session_start", (_event, context) => replies.start(context));
  api.on("session_shutdown", () => replies.stop());
}

function telegramExtension(api: PiExtensionAPI): void;
function telegramExtension(api: SenpiExtensionAPI): void;
function telegramExtension(api: PiExtensionAPI | SenpiExtensionAPI): void {
  createTelegramExtension(api);
}

export default telegramExtension;
