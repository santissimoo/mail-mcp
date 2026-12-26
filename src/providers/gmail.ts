// Gmail REST API (v1) operations with the account's OAuth token.

import type { Account } from "../accounts";
import type { TokenManager } from "../tokens";
import { htmlToText, parseAddressList } from "./mime";
import {
  maxBodyChars,
  ProviderHttpError,
  type FullMessage,
  type MailOps,
  type MessageSummary,
  type Thread,
} from "./types";

type GmailHeader = { name: string; value: string };
type GmailPart = {
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailPart[];
};
type GmailMessage = {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart;
};

const api = "https://gmail.googleapis.com/gmail/v1/users/me";

const header = (message: GmailMessage, name: string) =>
  message.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;

const decodeBody = (data: string | undefined) => (data ? Buffer.from(data, "base64url").toString("utf8") : "");

function collectParts(part: GmailPart | undefined, into: GmailPart[] = []) {
  if (!part) return into;
  into.push(part);
  for (const child of part.parts ?? []) collectParts(child, into);
  return into;
}

function bodyText(message: GmailMessage) {
  const parts = collectParts(message.payload);
  const plain = parts.find((part) => part.mimeType === "text/plain" && !part.filename);
  if (plain?.body?.data) return decodeBody(plain.body.data);
  const html = parts.find((part) => part.mimeType === "text/html" && !part.filename);
  return html?.body?.data ? htmlToText(decodeBody(html.body.data)) : "";
}

function summarize(message: GmailMessage): MessageSummary {
  const labels = message.labelIds ?? [];
  return {
    id: message.id,
    threadId: message.threadId,
    from: parseAddressList(header(message, "From"))[0] ?? null,
    to: parseAddressList(header(message, "To")),
    subject: header(message, "Subject") ?? "",
    date: message.internalDate ? new Date(Number(message.internalDate)).toISOString() : (header(message, "Date") ?? ""),
    snippet: message.snippet ?? "",
    unread: labels.includes("UNREAD"),
    labels,
  };
}

function full(message: GmailMessage): FullMessage {
  const text = bodyText(message);
  return {
    ...summarize(message),
    cc: parseAddressList(header(message, "Cc")),
    messageIdHeader: header(message, "Message-ID"),
    references: header(message, "References"),
    text: text.slice(0, maxBodyChars),
    truncated: text.length > maxBodyChars,
    attachments: collectParts(message.payload)
      .filter((part) => part.filename)
      .map((part) => ({
        filename: part.filename!,
        mimeType: part.mimeType ?? "application/octet-stream",
        size: part.body?.size ?? 0,
      })),
  };
}

export class GmailOps implements MailOps {
  private labelCache: { id: string; name: string }[] | null = null;

  constructor(
    private readonly account: Account,
    private readonly tokens: TokenManager,
  ) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const { token } = await this.tokens.accessToken(this.account, "api");
    const response = await fetch(`${api}${path}`, {
      ...init,
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new ProviderHttpError(
        response.status,
        `gmail ${response.status}: ${(detail.error?.message ?? response.statusText).slice(0, 200)}`,
      );
    }
    return (response.status === 204 ? null : await response.json()) as T;
  }

  private async metadataBatch(ids: string[]) {
    const params =
      "format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date";
    return Promise.all(ids.map((id) => this.request<GmailMessage>(`/messages/${id}?${params}`)));
  }

  async search(query: string, limit: number) {
    const listed = await this.request<{ messages?: { id: string }[] }>(
      `/messages?${new URLSearchParams({ q: query, maxResults: String(Math.min(limit, 100)) })}`,
    );
    return (await this.metadataBatch((listed.messages ?? []).map((m) => m.id))).map(summarize);
  }

  listUnread(limit: number) {
    return this.search("is:unread in:inbox", limit);
  }

  async readMessage(id: string) {
    return full(await this.request<GmailMessage>(`/messages/${encodeURIComponent(id)}?format=full`));
  }

  async readThread(threadId: string): Promise<Thread> {
    const normalized = /^\d{17,20}$/.test(threadId.trim()) ? BigInt(threadId.trim()).toString(16) : threadId.trim();
    const thread = await this.request<{ id: string; messages?: GmailMessage[] }>(
      `/threads/${encodeURIComponent(normalized)}?format=full`,
    );
    const messages = (thread.messages ?? []).map(full);
    return { id: thread.id, subject: messages[0]?.subject ?? "", messages };
  }

  async listLabels() {
    if (!this.labelCache) {
      const listed = await this.request<{ labels?: { id: string; name: string }[] }>("/labels");
      this.labelCache = (listed.labels ?? []).map(({ id, name }) => ({ id, name }));
    }
    return this.labelCache;
  }

  async resolve(hint: { messageIdHeader?: string | null; gmailMessageId?: string | null }) {
    // IMAP's X-GM-MSGID is the decimal form of the API's hex message id.
    if (hint.gmailMessageId && /^\d+$/.test(hint.gmailMessageId)) return BigInt(hint.gmailMessageId).toString(16);
    if (hint.gmailMessageId) return hint.gmailMessageId;
    if (hint.messageIdHeader) {
      const found = await this.request<{ messages?: { id: string }[] }>(
        `/messages?${new URLSearchParams({ q: `in:anywhere rfc822msgid:${hint.messageIdHeader}`, maxResults: "1" })}`,
      );
      return found.messages?.[0]?.id ?? null;
    }
    return null;
  }
}
