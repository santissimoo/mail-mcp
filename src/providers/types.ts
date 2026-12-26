// Provider-neutral mail operations the API and the Executor app expose. Bodies are returned to the caller only, never stored or logged.

export type Address = { name: string | null; address: string };

export type MessageSummary = {
  id: string;
  threadId: string;
  from: Address | null;
  to: Address[];
  subject: string;
  date: string;
  snippet: string;
  unread: boolean;
  labels: string[];
};

export type FullMessage = MessageSummary & {
  cc: Address[];
  messageIdHeader: string | null;
  references: string | null;
  text: string;
  truncated: boolean;
  attachments: { filename: string; mimeType: string; size: number }[];
};

export type Thread = { id: string; subject: string; messages: FullMessage[] };

export interface MailOps {
  search(query: string, limit: number): Promise<MessageSummary[]>;
  listUnread(limit: number): Promise<MessageSummary[]>;
  readMessage(id: string): Promise<FullMessage>;
  readThread(threadId: string): Promise<Thread>;
  listLabels(): Promise<{ id: string; name: string }[]>;
  // Maps an IMAP-side identity (Message-ID header, Gmail X-GM-MSGID) to this provider's message id.
  resolve(hint: { messageIdHeader?: string | null; gmailMessageId?: string | null }): Promise<string | null>;
}

export const maxBodyChars = 40_000;

export class ProviderHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
