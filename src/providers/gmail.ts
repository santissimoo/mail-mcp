// Gmail REST API (v1) operations with the account's OAuth token.

import { mail } from "../native";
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

const pathFor = (method: string, args: object = {}) => mail<string>("gmailPath", { method, ...args });

type Headers = Omit<MessageSummary, "from" | "to"> & {
  from: string | null;
  to: string | null;
  cc: string | null;
  messageIdHeader: string | null;
  references: string | null;
};

function project(message: GmailMessage) {
  const { payload, ...meta } = message;
  const { from, to, cc, messageIdHeader, references, ...fields } = mail<Headers>("gmailSummary", {
    message: { ...meta, payload: { headers: payload?.headers } },
  });
  const summary: MessageSummary = {
    ...fields,
    from: parseAddressList(from)[0] ?? null,
    to: parseAddressList(to),
    date: message.internalDate ? new Date(Number(message.internalDate)).toISOString() : fields.date,
  };
  return { summary, cc, messageIdHeader, references };
}

function full(message: GmailMessage): FullMessage {
  const { summary, cc, messageIdHeader, references } = project(message);
  const { encoded, html, attachments } = mail<{ encoded: string; html: boolean; attachments: FullMessage["attachments"] }>(
    "gmailBody", { payload: message.payload },
  );
  const decoded = Buffer.from(encoded, "base64url").toString("utf8");
  const text = html ? htmlToText(decoded) : decoded;
  return {
    ...summary,
    cc: parseAddressList(cc),
    messageIdHeader,
    references,
    text: text.slice(0, maxBodyChars),
    truncated: text.length > maxBodyChars,
    attachments,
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

  private async list(method: "search" | "unread", limit: number, query = "") {
    const listed = await this.request<{ messages?: { id: string }[] }>(pathFor(method, { query, limit }));
    return Promise.all((listed.messages ?? []).map(async ({ id }) =>
      project(await this.request<GmailMessage>(pathFor("metadata", { id }))).summary,
    ));
  }

  search(query: string, limit: number) {
    return this.list("search", limit, query);
  }

  listUnread(limit: number) {
    return this.list("unread", limit);
  }

  async readMessage(id: string) {
    return full(await this.request<GmailMessage>(pathFor("read", { id })));
  }

  async readThread(threadId: string): Promise<Thread> {
    const thread = await this.request<{ id: string; messages?: GmailMessage[] }>(pathFor("thread", { id: threadId }));
    const messages = (thread.messages ?? []).map(full);
    return { id: thread.id, subject: messages[0]?.subject ?? "", messages };
  }

  async listLabels() {
    if (!this.labelCache) {
      const listed = await this.request<{ labels?: { id: string; name: string }[] }>(pathFor("labels"));
      this.labelCache = mail<{ id: string; name: string }[]>("labels", { google: true, items: listed.labels });
    }
    return this.labelCache;
  }

  async resolve(hint: { messageIdHeader?: string | null; gmailMessageId?: string | null }) {
    // IMAP's X-GM-MSGID is the decimal form of the API's hex message id.
    if (hint.gmailMessageId) return mail<string>("google", { raw: hint.gmailMessageId, imap: true });
    if (hint.messageIdHeader) {
      const found = await this.request<{ messages?: { id: string }[] }>(pathFor("resolve", { id: hint.messageIdHeader }));
      return found.messages?.[0]?.id ?? null;
    }
    return null;
  }
}
