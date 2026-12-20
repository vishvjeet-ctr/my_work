import { openAsBlob } from 'node:fs';
import path from 'node:path';
import { recordActiveBoundaryCall } from '../controlTower/telemetryHooks.js';

/**
 * Documented Telegram Bot API constraints for default api.telegram.org cloud endpoints:
 * - Multipart upload (`sendVideo`): 50 MB max
 * - HTTPS URL fetch (`sendVideo` via URL): 20 MB max
 * - Video caption: 1024 characters max
 * - Text message: 4096 characters max
 */
export const TELEGRAM_BOT_API_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const TELEGRAM_BOT_API_SAFE_UPLOAD_BYTES = 48 * 1024 * 1024;
export const TELEGRAM_BOT_API_MAX_URL_BYTES = 20 * 1024 * 1024;
export const TELEGRAM_MAX_CAPTION_LENGTH = 1024;
export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface TelegramSendResult {
  ok: boolean;
  messageId?: number;
  chatId?: string;
  rawError?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
  username?: string;
  first_name?: string;
  title?: string;
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date?: number;
  text?: string;
  caption?: string;
  reply_to_message?: {
    message_id: number;
    from?: TelegramUser;
    text?: string;
    caption?: string;
  };
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
  edited_channel_post?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface WebhookInfo {
  url: string;
  has_custom_certificate: boolean;
  pending_update_count: number;
  ip_address?: string;
  last_error_date?: number;
  last_error_message?: string;
  last_synchronization_error_date?: number;
  max_connections?: number;
  allowed_updates?: string[];
}

export interface TelegramBotIdentity {
  id: number;
  username?: string;
  first_name?: string;
  can_join_groups?: boolean;
  can_read_all_group_messages?: boolean;
  supports_inline_queries?: boolean;
}

export interface TelegramClient {
  sendMessage(params: {
    chatId: string;
    text: string;
    parseMode?: 'HTML' | 'Markdown';
    inlineKeyboard?: InlineKeyboardButton[][];
    replyToMessageId?: number;
  }): Promise<TelegramSendResult>;
  sendVideo(params: {
    chatId: string;
    videoPath?: string;
    videoUrl?: string;
    caption: string;
    parseMode?: 'HTML' | 'Markdown';
    inlineKeyboard?: InlineKeyboardButton[][];
    width?: number;
    height?: number;
    durationSec?: number;
  }): Promise<TelegramSendResult>;
  answerCallbackQuery(callbackQueryId: string, text?: string, showAlert?: boolean): Promise<void>;
  editMessageReplyMarkup(chatId: string, messageId: number, inlineKeyboard?: InlineKeyboardButton[][]): Promise<void>;
  editMessageText(params: {
    chatId: string;
    messageId: number;
    text: string;
    parseMode?: 'HTML' | 'Markdown';
    inlineKeyboard?: InlineKeyboardButton[][];
  }): Promise<void>;
  editMessageCaption(params: {
    chatId: string;
    messageId: number;
    caption: string;
    parseMode?: 'HTML' | 'Markdown';
    inlineKeyboard?: InlineKeyboardButton[][];
  }): Promise<void>;
  setWebhook(url: string, secretToken?: string): Promise<{ ok: boolean; description?: string }>;
  getWebhookInfo(): Promise<WebhookInfo>;
  deleteWebhook(dropPendingUpdates?: boolean): Promise<{ ok: boolean; description?: string }>;
  getUpdates(offset?: number, timeoutSec?: number): Promise<TelegramUpdate[]>;
  getMe(): Promise<TelegramBotIdentity>;
}

/**
 * Redacts bot tokens from any error string so secrets never appear in logs or exceptions.
 */
export function sanitizeTelegramErrorMessage(message: string): string {
  return message.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]');
}

/**
 * Official Telegram Bot HTTP API client. Never logs or leaks the bot token.
 */
export class HttpTelegramClient implements TelegramClient {
  private readonly baseUrl: string;

  constructor(token: string) {
    if (!token.trim()) {
      throw new Error('TELEGRAM_BOT_TOKEN is required for HttpTelegramClient.');
    }
    this.baseUrl = `https://api.telegram.org/bot${token.trim()}`;
  }

  private async safeFetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(sanitizeTelegramErrorMessage(`Telegram HTTP request error: ${msg}`));
    }
  }

  private async postJson<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    const startedAt = new Date();
    try {
      const res = await this.safeFetch(`${this.baseUrl}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const rawText = await res.text();
      let data: { ok: boolean; result?: T; description?: string; error_code?: number };
      try {
        data = JSON.parse(rawText) as { ok: boolean; result?: T; description?: string; error_code?: number };
      } catch {
        throw new Error(`Telegram ${method} returned non-JSON response (${res.status})`);
      }

      if (!res.ok || !data.ok) {
        const code = data.error_code ?? res.status;
        const desc = sanitizeTelegramErrorMessage(data.description ?? 'unknown error');
        throw new Error(`Telegram ${method} failed (${code}): ${desc}`);
      }

      await recordActiveBoundaryCall({
        provider: 'telegram',
        modelName: 'bot-api',
        toolName: method,
        startedAt,
        status: 'completed',
        inputSummary: `Telegram.${method}`,
        outputSummary: `Telegram.${method} succeeded`,
        sanitizedInput: { method },
        costUsd: 0,
        costAvailable: true,
      }).catch(() => undefined);

      return data.result as T;
    } catch (err) {
      await recordActiveBoundaryCall({
        provider: 'telegram',
        modelName: 'bot-api',
        toolName: method,
        startedAt,
        status: 'failed',
        inputSummary: `Telegram.${method}`,
        outputSummary: `Telegram.${method} failed`,
        costUsd: null,
        costAvailable: false,
        error: err,
      }).catch(() => undefined);
      throw err;
    }
  }

  async sendMessage(params: {
    chatId: string;
    text: string;
    parseMode?: 'HTML' | 'Markdown';
    inlineKeyboard?: InlineKeyboardButton[][];
    replyToMessageId?: number;
  }): Promise<TelegramSendResult> {
    const result = await this.postJson<{ message_id: number; chat: { id: number } }>('sendMessage', {
      chat_id: params.chatId,
      text: params.text.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH),
      ...(params.parseMode ? { parse_mode: params.parseMode } : {}),
      ...(params.replyToMessageId ? { reply_to_message_id: params.replyToMessageId } : {}),
      ...(params.inlineKeyboard ? { reply_markup: { inline_keyboard: params.inlineKeyboard } } : {}),
    });
    return {
      ok: true,
      messageId: result.message_id,
      chatId: String(result.chat.id),
    };
  }

  async sendVideo(params: {
    chatId: string;
    videoPath?: string;
    videoUrl?: string;
    caption: string;
    parseMode?: 'HTML' | 'Markdown';
    inlineKeyboard?: InlineKeyboardButton[][];
    width?: number;
    height?: number;
    durationSec?: number;
  }): Promise<TelegramSendResult> {
    const safeCaption = params.caption.slice(0, TELEGRAM_MAX_CAPTION_LENGTH);

    if (params.videoPath) {
      const startedAt = new Date();
      try {
        const form = new FormData();
        form.append('chat_id', params.chatId);
        form.append('caption', safeCaption);
        form.append('supports_streaming', 'true');
        if (params.width) form.append('width', String(params.width));
        if (params.height) form.append('height', String(params.height));
        if (params.durationSec) form.append('duration', String(Math.round(params.durationSec)));
        if (params.parseMode) form.append('parse_mode', params.parseMode);
        if (params.inlineKeyboard) {
          form.append('reply_markup', JSON.stringify({ inline_keyboard: params.inlineKeyboard }));
        }
        const blob = await openAsBlob(params.videoPath, { type: 'video/mp4' });
        form.append('video', blob, path.basename(params.videoPath));

        const res = await this.safeFetch(`${this.baseUrl}/sendVideo`, { method: 'POST', body: form });
        const rawText = await res.text();
        let data: {
          ok: boolean;
          result?: { message_id: number; chat: { id: number } };
          description?: string;
          error_code?: number;
        };
        try {
          data = JSON.parse(rawText) as typeof data;
        } catch {
          throw new Error(`Telegram sendVideo returned non-JSON response (${res.status})`);
        }

        if (!res.ok || !data.ok) {
          const code = data.error_code ?? res.status;
          const desc = sanitizeTelegramErrorMessage(data.description ?? 'upload failed');
          throw new Error(`Telegram sendVideo failed (${code}): ${desc}`);
        }
        await recordActiveBoundaryCall({
          provider: 'telegram',
          modelName: 'bot-api',
          toolName: 'sendVideo',
          startedAt,
          status: 'completed',
          inputSummary: `sendVideo (${path.basename(params.videoPath)})`,
          outputSummary: `Delivered messageId=${data.result!.message_id}`,
          usage: { bytes: blob.size },
          costUsd: 0,
          costAvailable: true,
        }).catch(() => undefined);
        return {
          ok: true,
          messageId: data.result!.message_id,
          chatId: String(data.result!.chat.id),
        };
      } catch (err) {
        await recordActiveBoundaryCall({
          provider: 'telegram',
          modelName: 'bot-api',
          toolName: 'sendVideo',
          startedAt,
          status: 'failed',
          inputSummary: `sendVideo (${path.basename(params.videoPath)})`,
          outputSummary: 'Telegram sendVideo multipart upload failed',
          costUsd: null,
          costAvailable: false,
          error: err,
        }).catch(() => undefined);
        throw err;
      }
    }

    if (params.videoUrl) {
      const result = await this.postJson<{ message_id: number; chat: { id: number } }>('sendVideo', {
        chat_id: params.chatId,
        video: params.videoUrl,
        caption: safeCaption,
        supports_streaming: true,
        ...(params.width ? { width: params.width } : {}),
        ...(params.height ? { height: params.height } : {}),
        ...(params.durationSec ? { duration: Math.round(params.durationSec) } : {}),
        ...(params.parseMode ? { parse_mode: params.parseMode } : {}),
        ...(params.inlineKeyboard ? { reply_markup: { inline_keyboard: params.inlineKeyboard } } : {}),
      });
      return {
        ok: true,
        messageId: result.message_id,
        chatId: String(result.chat.id),
      };
    }

    throw new Error('sendVideo requires either videoPath or videoUrl.');
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string, showAlert = false): Promise<void> {
    await this.postJson('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text ? { text: text.slice(0, 200) } : {}),
      ...(showAlert ? { show_alert: true } : {}),
    });
  }

  async editMessageReplyMarkup(
    chatId: string,
    messageId: number,
    inlineKeyboard?: InlineKeyboardButton[][]
  ): Promise<void> {
    await this.postJson('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: inlineKeyboard ?? [] },
    });
  }

  async editMessageText(params: {
    chatId: string;
    messageId: number;
    text: string;
    parseMode?: 'HTML' | 'Markdown';
    inlineKeyboard?: InlineKeyboardButton[][];
  }): Promise<void> {
    await this.postJson('editMessageText', {
      chat_id: params.chatId,
      message_id: params.messageId,
      text: params.text.slice(0, TELEGRAM_MAX_MESSAGE_LENGTH),
      ...(params.parseMode ? { parse_mode: params.parseMode } : {}),
      reply_markup: { inline_keyboard: params.inlineKeyboard ?? [] },
    });
  }

  async editMessageCaption(params: {
    chatId: string;
    messageId: number;
    caption: string;
    parseMode?: 'HTML' | 'Markdown';
    inlineKeyboard?: InlineKeyboardButton[][];
  }): Promise<void> {
    await this.postJson('editMessageCaption', {
      chat_id: params.chatId,
      message_id: params.messageId,
      caption: params.caption.slice(0, TELEGRAM_MAX_CAPTION_LENGTH),
      ...(params.parseMode ? { parse_mode: params.parseMode } : {}),
      reply_markup: { inline_keyboard: params.inlineKeyboard ?? [] },
    });
  }

  async setWebhook(url: string, secretToken?: string): Promise<{ ok: boolean; description?: string }> {
    const res = await this.safeFetch(`${this.baseUrl}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        ...(secretToken ? { secret_token: secretToken } : {}),
        allowed_updates: ['message', 'callback_query'],
      }),
    });
    return (await res.json()) as { ok: boolean; description?: string };
  }

  async getWebhookInfo(): Promise<WebhookInfo> {
    return this.postJson<WebhookInfo>('getWebhookInfo', {});
  }

  async deleteWebhook(dropPendingUpdates = false): Promise<{ ok: boolean; description?: string }> {
    const res = await this.safeFetch(`${this.baseUrl}/deleteWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ drop_pending_updates: dropPendingUpdates }),
    });
    return (await res.json()) as { ok: boolean; description?: string };
  }

  async getUpdates(offset?: number, timeoutSec = 20): Promise<TelegramUpdate[]> {
    return this.postJson<TelegramUpdate[]>('getUpdates', {
      ...(offset !== undefined ? { offset } : {}),
      timeout: timeoutSec,
      allowed_updates: ['message', 'callback_query'],
    });
  }

  async getMe(): Promise<TelegramBotIdentity> {
    return this.postJson<TelegramBotIdentity>('getMe', {});
  }
}
