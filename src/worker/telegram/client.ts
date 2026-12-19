import type {
  Chat,
  ChatMember,
  InlineKeyboardMarkup,
  Message,
  User,
  WebhookInfo,
} from "grammy/types";
import { sanitizeBotErrorMessage } from "../../domain/notifications/reminders";

export type TelegramCallOutcome = "ok" | "retryable" | "permanent" | "unknown";

export type TelegramApiResponse<T> =
  | { ok: true; result: T }
  | {
      ok: false;
      outcome: Exclude<TelegramCallOutcome, "ok">;
      errorCode?: number;
      description: string;
      retryAfterSeconds?: number;
      fileIdInvalid?: boolean;
    };

export interface TelegramTransport {
  callMethod(
    botToken: string,
    method: string,
    body: Record<string, unknown> | FormData,
    baseUrl?: string,
  ): Promise<{
    httpStatus: number;
    json: {
      ok?: boolean;
      result?: unknown;
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
    } | null;
    networkError?: string;
  }>;
}

const DEFAULT_API_BASE = "https://api.telegram.org";

export const defaultTelegramTransport: TelegramTransport = {
  async callMethod(botToken, method, body, baseUrl = DEFAULT_API_BASE) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const url = `${cleanBase}/bot${botToken}/${method}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("Telegram API timeout"), 8000);
    try {
      const init: RequestInit =
        body instanceof FormData
          ? { method: "POST", body, signal: controller.signal }
          : {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
              signal: controller.signal,
            };
      const resp = await fetch(url, init);
      let json: {
        ok?: boolean;
        result?: unknown;
        error_code?: number;
        description?: string;
        parameters?: { retry_after?: number };
      } | null = null;
      try {
        json = (await resp.json()) as typeof json;
      } catch {
        json = null;
      }
      return { httpStatus: resp.status, json };
    } catch (err) {
      return {
        httpStatus: 0,
        json: null,
        networkError: err instanceof Error ? err.message : "Network request failed",
      };
    } finally {
      clearTimeout(timer);
    }
  },
};

export class TelegramApiClient {
  private readonly botToken: string;
  private readonly baseUrl: string;
  private readonly transport: TelegramTransport;

  constructor(params: {
    botToken: string;
    baseUrl?: string;
    transport?: TelegramTransport;
  }) {
    this.botToken = params.botToken;
    this.baseUrl = params.baseUrl?.trim() || DEFAULT_API_BASE;
    this.transport = params.transport ?? defaultTelegramTransport;
  }

  private async invoke<T>(
    method: string,
    payload: Record<string, unknown> | FormData,
    options: { isCreationSend?: boolean } = {},
  ): Promise<TelegramApiResponse<T>> {
    const res = await this.transport.callMethod(
      this.botToken,
      method,
      payload,
      this.baseUrl,
    );

    if (res.networkError || res.httpStatus === 0 || !res.json) {
      const rawDesc = res.networkError ?? `HTTP ${res.httpStatus} invalid response`;
      return {
        ok: false,
        // D273 / AC-M10: unknown delivery outcome on initial sends must be flagged for manual check, never blindly re-sent
        outcome: options.isCreationSend ? "unknown" : "retryable",
        description: sanitizeBotErrorMessage(rawDesc, this.botToken),
      };
    }

    if (res.json.ok) {
      return { ok: true, result: res.json.result as T };
    }

    const code = res.json.error_code ?? res.httpStatus;
    const desc = sanitizeBotErrorMessage(
      res.json.description ?? `Telegram error ${code}`,
      this.botToken,
    );
    const lowerDesc = desc.toLowerCase();

    if (
      method.startsWith("editMessage") &&
      lowerDesc.includes("message is not modified")
    ) {
      return { ok: true, result: res.json.result as T };
    }

    const fileIdInvalid =
      lowerDesc.includes("wrong file identifier") ||
      lowerDesc.includes("file_id") ||
      lowerDesc.includes("wrong remote file");

    if (code === 429) {
      return {
        ok: false,
        outcome: "retryable",
        errorCode: 429,
        description: desc,
        retryAfterSeconds: res.json.parameters?.retry_after ?? 30,
      };
    }

    if (code >= 500) {
      return {
        ok: false,
        outcome: options.isCreationSend ? "unknown" : "retryable",
        errorCode: code,
        description: desc,
      };
    }

    return {
      ok: false,
      outcome: "permanent",
      errorCode: code,
      description: desc,
      fileIdInvalid,
    };
  }

  getMe(): Promise<TelegramApiResponse<User>> {
    return this.invoke<User>("getMe", {});
  }

  getChat(chatId: string): Promise<TelegramApiResponse<Chat>> {
    return this.invoke<Chat>("getChat", { chat_id: chatId });
  }

  getChatMember(chatId: string, userId: string): Promise<TelegramApiResponse<ChatMember>> {
    return this.invoke<ChatMember>("getChatMember", {
      chat_id: chatId,
      user_id: Number(userId),
    });
  }

  getWebhookInfo(): Promise<TelegramApiResponse<WebhookInfo>> {
    return this.invoke<WebhookInfo>("getWebhookInfo", {});
  }

  setWebhook(params: {
    url: string;
    secretToken?: string | null;
    allowedUpdates?: string[];
  }): Promise<TelegramApiResponse<boolean>> {
    const payload: Record<string, unknown> = {
      url: params.url,
      allowed_updates: params.allowedUpdates ?? [
        "message",
        "callback_query",
        "my_chat_member",
        "chat_member",
      ],
    };
    if (params.secretToken) {
      payload.secret_token = params.secretToken;
    }
    return this.invoke<boolean>("setWebhook", payload);
  }

  sendMessage(params: {
    chatId: string;
    topicId?: string | null;
    text: string;
    replyMarkup?: InlineKeyboardMarkup;
    replyToMessageId?: string | null;
    disableNotification?: boolean;
  }): Promise<TelegramApiResponse<Message.TextMessage>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      text: params.text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    };
    if (params.topicId) body.message_thread_id = Number(params.topicId);
    if (params.replyMarkup) body.reply_markup = params.replyMarkup;
    if (params.replyToMessageId) body.reply_to_message_id = Number(params.replyToMessageId);
    if (params.disableNotification) body.disable_notification = true;
    return this.invoke<Message.TextMessage>("sendMessage", body, {
      isCreationSend: true,
    });
  }

  editMessageText(params: {
    chatId: string;
    messageId: string;
    text: string;
    replyMarkup?: InlineKeyboardMarkup;
  }): Promise<TelegramApiResponse<Message.TextMessage | boolean>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
      text: params.text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: params.replyMarkup ?? { inline_keyboard: [] },
    };
    return this.invoke("editMessageText", body);
  }

  sendPhotoByFileId(params: {
    chatId: string;
    topicId?: string | null;
    fileId: string;
    caption?: string;
    replyMarkup?: InlineKeyboardMarkup;
    replyToMessageId?: string | null;
  }): Promise<TelegramApiResponse<Message.PhotoMessage>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      photo: params.fileId,
      parse_mode: "HTML",
    };
    if (params.topicId) body.message_thread_id = Number(params.topicId);
    if (params.caption) body.caption = params.caption;
    if (params.replyMarkup) body.reply_markup = params.replyMarkup;
    if (params.replyToMessageId) body.reply_to_message_id = Number(params.replyToMessageId);
    return this.invoke<Message.PhotoMessage>("sendPhoto", body, {
      isCreationSend: true,
    });
  }

  sendPhotoByBytes(params: {
    chatId: string;
    topicId?: string | null;
    bytes: Uint8Array;
    contentType: string;
    filename: string;
    caption?: string;
    replyMarkup?: InlineKeyboardMarkup;
    replyToMessageId?: string | null;
  }): Promise<TelegramApiResponse<Message.PhotoMessage>> {
    const form = new FormData();
    form.set("chat_id", params.chatId);
    const copy = new Uint8Array(params.bytes.byteLength);
    copy.set(params.bytes);
    form.set(
      "photo",
      new Blob([copy], { type: params.contentType }),
      params.filename,
    );
    form.set("parse_mode", "HTML");
    if (params.topicId) form.set("message_thread_id", params.topicId);
    if (params.caption) form.set("caption", params.caption);
    if (params.replyMarkup) form.set("reply_markup", JSON.stringify(params.replyMarkup));
    if (params.replyToMessageId) form.set("reply_to_message_id", params.replyToMessageId);
    return this.invoke<Message.PhotoMessage>("sendPhoto", form, {
      isCreationSend: true,
    });
  }

  editMessageCaption(params: {
    chatId: string;
    messageId: string;
    caption: string;
    replyMarkup?: InlineKeyboardMarkup;
  }): Promise<TelegramApiResponse<Message.PhotoMessage | boolean>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
      caption: params.caption,
      parse_mode: "HTML",
      reply_markup: params.replyMarkup ?? { inline_keyboard: [] },
    };
    return this.invoke("editMessageCaption", body);
  }

  answerCallbackQuery(params: {
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
  }): Promise<TelegramApiResponse<boolean>> {
    return this.invoke<boolean>("answerCallbackQuery", {
      callback_query_id: params.callbackQueryId,
      text: params.text,
      show_alert: Boolean(params.showAlert),
    });
  }

  pinChatMessage(params: {
    chatId: string;
    messageId: string;
    disableNotification?: boolean;
  }): Promise<TelegramApiResponse<boolean>> {
    return this.invoke<boolean>("pinChatMessage", {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
      disable_notification: params.disableNotification ?? true,
    });
  }

  unpinChatMessage(params: {
    chatId: string;
    messageId: string;
  }): Promise<TelegramApiResponse<boolean>> {
    return this.invoke<boolean>("unpinChatMessage", {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
    });
  }

  sendDocumentByBytes(params: {
    chatId: string;
    bytes: Uint8Array;
    filename: string;
    caption?: string;
  }): Promise<TelegramApiResponse<Message.DocumentMessage>> {
    const form = new FormData();
    form.set("chat_id", params.chatId);
    const copy = new Uint8Array(params.bytes.byteLength);
    copy.set(params.bytes);
    form.set(
      "document",
      new Blob([copy], { type: "application/octet-stream" }),
      params.filename,
    );
    if (params.caption) {
      form.set("caption", params.caption);
    }
    return this.invoke<Message.DocumentMessage>("sendDocument", form, {
      isCreationSend: true,
    });
  }
}
