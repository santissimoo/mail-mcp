// Microsoft Graph mail operations (outlook.com and Microsoft 365) with the account's OAuth token.
// Graph has no labels: "labels" map to categories, archive moves to the Archive folder.

import { mail } from "../native";
import type { Account } from "../accounts";
import type { TokenManager } from "../tokens";
import { htmlToText } from "./mime";
import {
  maxBodyChars,
  ProviderHttpError,
  type Address,
  type FullMessage,
  type MailOps,
  type MessageSummary,
  type Thread,
} from "./types";

type GraphRecipient = { emailAddress?: { name?: string; address?: string } };
type GraphMessage = {
  id: string;
  conversationId: string;
  subject?: string;
  bodyPreview?: string;
  receivedDateTime?: string;
  isRead?: boolean;
  categories?: string[];
  parentFolderId?: string;
  from?: GraphRecipient;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  internetMessageId?: string;
  body?: { contentType?: string; content?: string };
  hasAttachments?: boolean;
};

const api = "https://graph.microsoft.com/v1.0/me";
const pathFor = (method: string, args: object = {}) => mail<string>("graphPath", { method, ...args });

function summarize({ body, ...message }: GraphMessage) {
  return mail<MessageSummary>("graphSummary", { message });
}

export class GraphOps implements MailOps {
  constructor(
    private readonly account: Account,
    private readonly tokens: TokenManager,
  ) {}

  private async request<T>(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<T> {
    const { token } = await this.tokens.accessToken(this.account, "api");
    const response = await fetch(`${api}${path}`, {
      ...init,
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        prefer: 'outlook.body-content-type="text"',
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new ProviderHttpError(
        response.status,
        `graph ${response.status}: ${(detail.error?.message ?? response.statusText).slice(0, 200)}`,
      );
    }
    return (response.status === 202 || response.status === 204 ? null : await response.json()) as T;
  }

  async search(query: string, limit: number) {
    const listed = await this.request<{ value: GraphMessage[] }>(pathFor("search", { query, limit }));
    return listed.value.map(summarize);
  }

  async listUnread(limit: number) {
    const listed = await this.request<{ value: GraphMessage[] }>(pathFor("unread", { limit }));
    return listed.value.map(summarize);
  }

  private async full(message: GraphMessage): Promise<FullMessage> {
    const raw = message.body?.content ?? "";
    const text = message.body?.contentType === "html" ? htmlToText(raw) : raw;
    const attachments = message.hasAttachments
      ? (
          (
            await this.request<{ value: { name: string; contentType: string; size: number }[] }>(
              pathFor("attachments", { id: message.id }),
            )
          ).value ?? []
        ).map((a) => ({
          filename: a.name,
          mimeType: a.contentType,
          size: a.size,
        }))
      : [];
    return {
      ...summarize(message),
      cc: mail<Address[]>("recipients", { people: message.ccRecipients }),
      messageIdHeader: message.internetMessageId ?? null,
      references: null,
      text: text.slice(0, maxBodyChars),
      truncated: text.length > maxBodyChars,
      attachments,
    };
  }

  async readMessage(id: string) {
    return this.full(await this.request<GraphMessage>(pathFor("read", { id })));
  }

  async readThread(threadId: string): Promise<Thread> {
    const listed = await this.request<{ value: GraphMessage[] }>(pathFor("thread", { id: threadId }));
    const ordered = listed.value.sort((a, b) => (a.receivedDateTime ?? "").localeCompare(b.receivedDateTime ?? ""));
    const messages = await Promise.all(ordered.map((message) => this.full(message)));
    return { id: threadId, subject: messages[0]?.subject ?? "", messages };
  }

  async listLabels() {
    const listed = await this.request<{ value: { id: string; displayName: string }[] }>(pathFor("labels"));
    return listed.value.map((category) => ({ id: category.displayName, name: category.displayName }));
  }

  async resolve(hint: { messageIdHeader?: string | null }) {
    if (!hint.messageIdHeader) return null;
    const found = await this.request<{ value: { id: string }[] }>(pathFor("resolve", { id: hint.messageIdHeader }));
    return found.value[0]?.id ?? null;
  }
}
