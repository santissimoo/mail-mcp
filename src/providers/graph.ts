// Microsoft Graph mail operations (outlook.com and Microsoft 365) with the account's OAuth token.
// Graph has no labels: "labels" map to categories, archive moves to the Archive folder.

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
const summaryFields =
  "id,conversationId,subject,bodyPreview,receivedDateTime,isRead,categories,from,toRecipients,parentFolderId";

const toAddress = (recipient: GraphRecipient | undefined): Address | null =>
  recipient?.emailAddress?.address
    ? { name: recipient.emailAddress.name ?? null, address: recipient.emailAddress.address.toLowerCase() }
    : null;

function summarize(message: GraphMessage): MessageSummary {
  return {
    id: message.id,
    threadId: message.conversationId,
    from: toAddress(message.from),
    to: (message.toRecipients ?? []).map(toAddress).filter((a): a is Address => a !== null),
    subject: message.subject ?? "",
    date: message.receivedDateTime ?? "",
    snippet: message.bodyPreview ?? "",
    unread: message.isRead === false,
    labels: message.categories ?? [],
  };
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
    // $search cannot be combined with $orderby; results come back by relevance and date.
    const params = new URLSearchParams({
      $search: `"${query.replace(/"/g, "")}"`,
      $top: String(Math.min(limit, 50)),
      $select: summaryFields,
    });
    const listed = await this.request<{ value: GraphMessage[] }>(`/messages?${params}`);
    return listed.value.map(summarize);
  }

  async listUnread(limit: number) {
    const params = new URLSearchParams({
      // Graph needs the $orderby property to lead the $filter, or it rejects the query as too complex.
      $filter: "receivedDateTime ge 1900-01-01T00:00:00Z and isRead eq false",
      $top: String(Math.min(limit, 50)),
      $select: summaryFields,
      $orderby: "receivedDateTime desc",
    });
    const listed = await this.request<{ value: GraphMessage[] }>(`/mailFolders/inbox/messages?${params}`);
    return listed.value.map(summarize);
  }

  private async full(message: GraphMessage): Promise<FullMessage> {
    const raw = message.body?.content ?? "";
    const text = message.body?.contentType === "html" ? htmlToText(raw) : raw;
    const attachments = message.hasAttachments
      ? (
          (
            await this.request<{ value: { name: string; contentType: string; size: number }[] }>(
              `/messages/${message.id}/attachments?$select=name,contentType,size`,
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
      cc: (message.ccRecipients ?? []).map(toAddress).filter((a): a is Address => a !== null),
      messageIdHeader: message.internetMessageId ?? null,
      references: null,
      text: text.slice(0, maxBodyChars),
      truncated: text.length > maxBodyChars,
      attachments,
    };
  }

  async readMessage(id: string) {
    return this.full(
      await this.request<GraphMessage>(
        `/messages/${encodeURIComponent(id)}?$select=${summaryFields},ccRecipients,internetMessageId,body,hasAttachments`,
      ),
    );
  }

  async readThread(threadId: string): Promise<Thread> {
    const params = new URLSearchParams({
      $filter: `conversationId eq '${threadId.replace(/'/g, "''")}'`,
      $select: `${summaryFields},ccRecipients,internetMessageId,body,hasAttachments`,
      $top: "50",
    });
    const listed = await this.request<{ value: GraphMessage[] }>(`/messages?${params}`);
    const ordered = listed.value.sort((a, b) => (a.receivedDateTime ?? "").localeCompare(b.receivedDateTime ?? ""));
    const messages = await Promise.all(ordered.map((message) => this.full(message)));
    return { id: threadId, subject: messages[0]?.subject ?? "", messages };
  }

  async listLabels() {
    const listed = await this.request<{ value: { id: string; displayName: string }[] }>("/outlook/masterCategories");
    return listed.value.map((category) => ({ id: category.displayName, name: category.displayName }));
  }

  async resolve(hint: { messageIdHeader?: string | null }) {
    if (!hint.messageIdHeader) return null;
    const params = new URLSearchParams({
      $filter: `internetMessageId eq '${hint.messageIdHeader.replace(/'/g, "''")}'`,
      $select: "id",
      $top: "1",
    });
    const found = await this.request<{ value: { id: string }[] }>(`/messages?${params}`);
    return found.value[0]?.id ?? null;
  }
}
