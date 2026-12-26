// IMAP IDLE watchers per account: INBOX plus a secondary mailbox ([Gmail]/All Mail on Google, or Sent) so skip-inbox
// and sent messages are captured too, deduplicated by provider_id in Store.recordMessage.
// Reconnects with jittered exponential backoff; every (re)connect first catches up from the last seen UID, so nothing is missed.
// OAuth IMAP sessions end with the access token (~1 hour), so the session is closed and reopened just before the token expires.

import { ImapFlow, type FetchMessageObject, type ListResponse } from "imapflow";
import { imapHost, type Account } from "./accounts";
import type { MessageMeta, Store } from "./store";
import type { TokenManager } from "./tokens";
import { normalizeGoogleId } from "./watches";

export type NewMailEvent = MessageMeta & { address: string };

export type MailHandlers = {
  enqueue(event: NewMailEvent): number;
  afterCommit(event: NewMailEvent, queued: number): void;
};

export type WatcherState = "stopped" | "connecting" | "idle" | "backoff" | "auth_blocked";

export type MailboxLoopStatus = {
  mailbox: string;
  state: WatcherState;
  connectedAt: number | null;
  lastEventAt: number | null;
  lastError: string | null;
  reconnects: number;
  failingSince: number | null;
  lastOkAt: number | null;
  errorCount: number;
};

export type WatcherStatus = {
  account: string;
  state: WatcherState;
  connectedAt: number | null;
  lastEventAt: number | null;
  lastError: string | null;
  reconnects: number;
  // Set on the first failure, cleared once a session has stayed up for a while; drives the IMAP-down alert.
  failingSince: number | null;
  lastOkAt: number | null;
  errorCount: number;
  mailboxes: MailboxLoopStatus[];
};

const maxBackoffMs = 5 * 60_000;
const firstSyncLookback = 50;
// Short, so a half-open socket (Wi-Fi change, sleep) is noticed in minutes, not hours.
const idleRestartMs = 9 * 60_000;
const heartbeatMs = 2 * 60_000;
const sessionLeadMs = 2 * 60_000;
const stableSessionMs = 10 * 60_000;

const backoffFor = (attempt: number) =>
  Math.min(maxBackoffMs, 2_000 * 2 ** Math.min(attempt, 8)) * (0.75 + Math.random() * 0.5);

const firstAddress = (list: { address?: string; name?: string }[] | undefined) =>
  list?.[0]?.address?.trim().toLowerCase() ?? null;

export function extractAddresses(list: { address?: string; name?: string }[] | undefined): string[] {
  if (!list?.length) return [];
  const seen = new Set<string>();
  for (const entry of list) {
    const addr = entry?.address?.trim().toLowerCase();
    if (addr) seen.add(addr);
  }
  return [...seen];
}

export function isDraftMessage(mailbox: string, flags?: Iterable<string>, labels?: Iterable<string>): boolean {
  if (/\bdrafts?\b/i.test(mailbox)) return true;
  if (flags) {
    for (const flag of flags) {
      if (flag.toLowerCase() === "\\draft") return true;
    }
  }
  if (labels) {
    for (const label of labels) {
      const lower = label.toLowerCase();
      if (lower === "\\draft" || lower === "\\drafts" || lower === "[gmail]/drafts") return true;
    }
  }
  return false;
}

export function isIgnoredMessage(mailbox: string, flags?: Iterable<string>, labels?: Iterable<string>): boolean {
  if (isDraftMessage(mailbox, flags, labels)) return true;
  if (flags) {
    for (const flag of flags) {
      if (flag.toLowerCase() === "\\deleted") return true;
    }
  }
  if (labels) {
    for (const label of labels) {
      const lower = label.toLowerCase();
      if (
        lower === "\\trash" ||
        lower === "\\junk" ||
        lower === "\\spam" ||
        lower === "[gmail]/trash" ||
        lower === "[gmail]/spam"
      )
        return true;
    }
  }
  return false;
}

export function selectSecondaryMailbox(
  account: Account,
  boxes: Pick<ListResponse, "path" | "specialUse" | "flags">[],
): string | null {
  const usable = boxes.filter((box) => box.path.toUpperCase() !== "INBOX" && !box.flags?.has("\\Noselect"));
  if (account.provider === "google") {
    const allMail =
      usable.find((box) => box.specialUse === "\\All" || box.flags?.has("\\All")) ??
      usable.find((box) => box.path === "[Gmail]/All Mail");
    if (allMail) return allMail.path;
  }
  const sent =
    usable.find((box) => box.specialUse === "\\Sent" || box.flags?.has("\\Sent")) ??
    usable.find((box) => box.path === "[Gmail]/Sent Mail" || box.path === "Sent Items");
  return sent?.path ?? null;
}

type MailboxTarget = { kind: "fixed"; mailbox: string } | { kind: "secondary" };

class SingleMailboxLoop {
  readonly status: MailboxLoopStatus;
  private client: ImapFlow | null = null;
  private running = false;
  private attempt = 0;
  private wake: (() => void) | null = null;

  constructor(
    private readonly account: Account,
    private readonly target: MailboxTarget,
    private readonly store: Store,
    private readonly tokens: TokenManager,
    private readonly onMail: MailHandlers,
    private readonly log: (line: string) => void,
    private readonly onStatusChange: () => void,
  ) {
    this.status = {
      mailbox: target.kind === "fixed" ? target.mailbox : account.provider === "google" ? "[Gmail]/All Mail" : "Sent",
      state: "stopped",
      connectedAt: null,
      lastEventAt: null,
      lastError: null,
      reconnects: 0,
      failingSince: null,
      lastOkAt: null,
      errorCount: 0,
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  async stop() {
    this.running = false;
    this.wake?.();
    await this.client?.logout().catch(() => undefined);
    this.client?.close();
    this.status.state = "stopped";
    this.onStatusChange();
  }

  kick() {
    this.attempt = 0;
    this.client?.close();
    this.wake?.();
  }

  private async sleep(ms: number) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.wake = null;
  }

  private async loop() {
    while (this.running) {
      try {
        const result = await this.session();
        this.attempt = 0;
        if (result === "unavailable") {
          // Account does not expose All Mail / Sent in IMAP; check again in an hour instead of spinning.
          this.status.state = "stopped";
          this.onStatusChange();
          await this.sleep(60 * 60_000);
          continue;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.status.lastError = "IMAP session ended";
        this.status.errorCount++;
        const sessionLasted = this.status.connectedAt ? Date.now() - this.status.connectedAt : 0;
        if (sessionLasted > stableSessionMs) this.status.failingSince = null;
        this.status.failingSince ??= Date.now();
        const authState = this.store.authState(this.account.id);
        if (authState.status === "needs_reauth" || authState.status === "not_connected") {
          // Retrying cannot fix a revoked or missing grant; wait for a new sign-in (kick) and check again hourly.
          this.status.state = "auth_blocked";
          this.onStatusChange();
          await this.sleep(60 * 60_000);
          continue;
        }
        this.status.state = "backoff";
        this.onStatusChange();
        const delay = backoffFor(this.attempt++);
        this.log("IMAP session interrupted");
        await this.sleep(delay);
      }
      if (this.running) {
        this.status.reconnects++;
        this.onStatusChange();
      }
    }
  }

  private async session(): Promise<"closed" | "unavailable"> {
    this.status.state = "connecting";
    this.onStatusChange();
    const token = await this.tokens.accessToken(this.account, "imap");
    const client = new ImapFlow({
      host: imapHost(this.account),
      port: 993,
      secure: true,
      auth: { user: this.account.address, accessToken: token.token },
      logger: false,
      maxIdleTime: idleRestartMs,
      // Re-enter IDLE one second after any command, so new mail is pushed instead of waiting out the 15 s default.
      autoIdleDelay: 1_000,
      socketTimeout: 12 * 60_000,
      sessionExpires: token.expiresAt,
      sessionExpiryLead: sessionLeadMs,
    } as ConstructorParameters<typeof ImapFlow>[0]);
    this.client = client;
    const closed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    client.on("error", (error: Error) => this.log("IMAP session interrupted"));

    try {
      await client.connect();
      let mailbox: string;
      if (this.target.kind === "fixed") {
        mailbox = this.target.mailbox;
      } else {
        const discovered = selectSecondaryMailbox(this.account, await client.list());
        if (!discovered) {
          this.log(
            `${this.account.id}: no secondary mailbox (All Mail/Sent) exposed in IMAP; skipping secondary watcher`,
          );
          await client.logout().catch(() => undefined);
          client.close();
          this.client = null;
          return "unavailable";
        }
        mailbox = discovered;
        this.status.mailbox = mailbox;
      }
      const lock = await client.getMailboxLock(mailbox, { readOnly: true });
      try {
        const opened = client.mailbox;
        if (!opened) throw new Error(`${mailbox} did not open`);
        const uidValidity = String(opened.uidValidity);
        this.status.connectedAt = Date.now();
        // Listening before the first catch-up, serialized through one chain, so mail arriving during it is not missed.
        let draining = Promise.resolve();
        client.on("exists", () => {
          this.status.lastOkAt = Date.now();
          draining = draining
            .then(() => this.catchUp(client, mailbox, uidValidity))
            .catch((error) => this.log("IMAP session interrupted"));
        });
        await this.catchUp(client, mailbox, uidValidity);
        this.status.state = "idle";
        this.attempt = 0;
        this.status.lastOkAt = Date.now();
        this.status.errorCount = 0;
        this.onStatusChange();
      } finally {
        lock.release();
      }
    } catch (error) {
      // A half-set-up session would otherwise stay connected and count against the provider's connection limit.
      client.close();
      this.client = null;
      throw error;
    }
    // A session that has held for stableSessionMs ends the failure streak, so a later routine reconnect does not count as an outage.
    const sessionStartedAt = this.status.connectedAt;
    const stableTimer = setTimeout(() => {
      if (this.status.connectedAt === sessionStartedAt) {
        this.status.failingSince = null;
        this.onStatusChange();
      }
    }, stableSessionMs);
    // A NOOP answer proves the connection is alive; a socket that died silently fails it and the session ends.
    const heartbeat = setInterval(() => {
      void client
        .noop()
        .then(() => (this.status.lastOkAt = Date.now()))
        .catch(() => undefined);
    }, heartbeatMs);
    // ImapFlow idles automatically while nothing else runs; the session lasts until the socket or the token ends.
    await closed;
    clearTimeout(stableTimer);
    clearInterval(heartbeat);
    this.client = null;
    return "closed";
  }

  private async catchUp(client: ImapFlow, mailbox: string, uidValidity: string) {
    const saved = this.store.syncState(this.account.id, mailbox);
    const sameMailbox = saved && saved.uid_validity === uidValidity;
    const mailboxObj = client.mailbox && typeof client.mailbox === "object" ? client.mailbox : null;
    const nextUid = mailboxObj ? Number(mailboxObj.uidNext ?? 0) : 0;
    const exists = mailboxObj ? Number(mailboxObj.exists ?? 0) : 0;
    // First run or UIDVALIDITY change: start from the newest few without announcing them, so a fresh install does not wake anyone for old mail.
    if (!sameMailbox) {
      if (saved) this.store.forgetMailbox(this.account.id, mailbox);
      if (exists > 0) {
        const floor = Math.max(1, nextUid - firstSyncLookback);
        await this.fetchRange(client, mailbox, `${floor}:*`, false);
      }
      this.store.saveSyncState(this.account.id, mailbox, uidValidity, Math.max(0, nextUid - 1));
      return;
    }
    if (exists === 0) return;
    // uidNext comes from SELECT and is not updated by EXISTS, so it cannot tell whether new mail arrived; always ask from the last seen UID.
    const highest = await this.fetchRange(client, mailbox, `${saved.last_uid + 1}:*`, true);
    this.store.saveSyncState(this.account.id, mailbox, uidValidity, Math.max(saved.last_uid, highest));
  }

  private async fetchRange(client: ImapFlow, mailbox: string, range: string, announce: boolean) {
    let highest = 0;
    const query = {
      uid: true,
      flags: true,
      envelope: true,
      internalDate: true,
      ...(this.account.provider === "google" ? { threadId: true, emailId: true, labels: true } : {}),
    };
    for await (const message of client.fetch(range, query as never, {
      uid: true,
    }) as AsyncIterable<FetchMessageObject>) {
      // "n:*" always returns the newest message even when it is below n.
      const lastSeen = this.store.syncState(this.account.id, mailbox)?.last_uid ?? 0;
      if (announce && message.uid <= lastSeen) continue;
      highest = Math.max(highest, message.uid);
      if (isIgnoredMessage(mailbox, message.flags, message.labels)) continue;
      const rawThreadId = (message as { threadId?: string }).threadId ?? null;
      const normalizedThreadId =
        rawThreadId && this.account.provider === "google" ? normalizeGoogleId(rawThreadId, "imap") : rawThreadId;
      const meta: MessageMeta = {
        account: this.account.id,
        mailbox,
        uid: message.uid,
        message_id: message.envelope?.messageId ?? null,
        provider_id: (message as { emailId?: string }).emailId ?? null,
        thread_id: normalizedThreadId,
        from_addr: firstAddress(message.envelope?.from as never),
        to_addrs: extractAddresses(message.envelope?.to as never),
        cc_addrs: extractAddresses(message.envelope?.cc as never),
        subject: message.envelope?.subject?.slice(0, 300) ?? null,
        received_at: message.internalDate ? new Date(message.internalDate).getTime() : Date.now(),
        seen_at: Date.now(),
      };
      const event: NewMailEvent = { ...meta, address: this.account.address };
      let queued = 0;
      const fresh = this.store.recordMessage(
        meta,
        announce ? () => void (queued = this.onMail.enqueue(event)) : undefined,
      );
      if (fresh && announce) {
        this.status.lastEventAt = Date.now();
        this.onStatusChange();
        this.onMail.afterCommit(event, queued);
      }
    }
    return highest;
  }
}

export class MailboxWatcher {
  readonly status: WatcherStatus;
  private readonly primary: SingleMailboxLoop;
  private readonly secondary: SingleMailboxLoop | null;

  constructor(
    readonly account: Account,
    store: Store,
    tokens: TokenManager,
    onMail: MailHandlers,
    log: (line: string) => void,
  ) {
    this.status = {
      account: account.id,
      state: "stopped",
      connectedAt: null,
      lastEventAt: null,
      lastError: null,
      reconnects: 0,
      failingSince: null,
      lastOkAt: null,
      errorCount: 0,
      mailboxes: [],
    };
    const syncStatus = () => this.refreshStatus();
    this.primary = new SingleMailboxLoop(
      account,
      { kind: "fixed", mailbox: "INBOX" },
      store,
      tokens,
      onMail,
      log,
      syncStatus,
    );
    this.secondary = new SingleMailboxLoop(account, { kind: "secondary" }, store, tokens, onMail, log, syncStatus);
    this.refreshStatus();
  }

  private refreshStatus() {
    const loops = this.secondary ? [this.primary, this.secondary] : [this.primary];
    const p = this.primary.status;
    this.status.state = p.state;
    this.status.connectedAt = p.connectedAt;
    const events = loops.map((l) => l.status.lastEventAt).filter((v): v is number => v !== null);
    this.status.lastEventAt = events.length ? Math.max(...events) : null;
    this.status.lastError = p.lastError;
    this.status.reconnects = p.reconnects;
    this.status.failingSince = p.failingSince;
    const live = loops.filter((l) => l.status.state !== "stopped");
    const okTimes = live.map((l) => l.status.lastOkAt);
    this.status.lastOkAt = live.length && okTimes.every((t) => t !== null) ? Math.min(...(okTimes as number[])) : null;
    this.status.errorCount = loops.reduce((sum, l) => sum + l.status.errorCount, 0);
    this.status.mailboxes = loops.map((l) => ({ ...l.status }));
  }

  start() {
    this.primary.start();
    this.secondary?.start();
  }

  async stop() {
    await Promise.all([this.primary.stop(), this.secondary?.stop() ?? Promise.resolve()]);
    this.refreshStatus();
  }

  // Ends the current sessions early, for example after a fresh sign-in.
  kick() {
    this.primary.kick();
    this.secondary?.kick();
  }
}
