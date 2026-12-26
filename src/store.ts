// Local state: metadata only. No message bodies, no tokens, no webhook URLs.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const defaultDatabasePath = `${process.env.HOME}/.local/share/mail-mcp/data/mail.sqlite`;

export type AuthStatus = "not_connected" | "connected" | "needs_reauth";

export type AuthState = {
  account: string;
  status: AuthStatus;
  connected_at: number | null;
  last_interactive_at: number | null;
  last_refresh_ok_at: number | null;
  last_refresh_error: string | null;
  last_refresh_error_at: number | null;
  reauth_due_at: number | null;
  observed_reauth_period_ms: number | null;
  method: string | null;
};

export type MessageMeta = {
  account: string;
  mailbox: string;
  uid: number;
  message_id: string | null;
  provider_id: string | null;
  thread_id: string | null;
  from_addr: string | null;
  to_addrs?: string[] | null;
  cc_addrs?: string[] | null;
  subject: string | null;
  received_at: number;
  seen_at: number;
};

type MessageRow = Omit<MessageMeta, "from_addr" | "to_addrs" | "cc_addrs" | "subject">;

export type Watch = {
  id: string;
  label: string | null;
  t3_thread: string;
  accounts: string;
  match_all: number;
  addresses: string | null;
  thread_ids: string | null;
  from_filter: string | null;
  from_filters: string | null;
  subject_filter: string | null;
  subject_filters: string | null;
  auto_follow_threads: number | null;
  ignore_self: number;
  created_at: number;
  wakes: number;
  last_wake_at: number | null;
  last_error: string | null;
  enabled: number;
  require_ack: number;
  idempotency_key: string | null;
  create_fingerprint: string | null;
};

export type DeliveryState = "pending" | "awaiting_ack" | "delivered" | "exhausted";

export type DueDelivery = {
  watch_id: string;
  event_key: string;
  payload: string;
  attempts: number;
  require_ack: number;
};

export type PendingDelivery = {
  event_key: string;
  state: Exclude<DeliveryState, "delivered">;
  attempts: number;
  next_attempt_at: number;
  last_posted_at: number | null;
  exhausted_at: number | null;
};

export type DeliveryCounts = { pending: number; awaitingAck: number; exhausted: number; lastAckAt: number | null };

export type AckResult = { acked: string[]; alreadyAcked: string[]; unknown: string[] };

const schema = `
CREATE TABLE IF NOT EXISTS auth_state (
  account TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'not_connected',
  connected_at INTEGER,
  last_interactive_at INTEGER,
  last_refresh_ok_at INTEGER,
  last_refresh_error TEXT,
  last_refresh_error_at INTEGER,
  reauth_due_at INTEGER,
  observed_reauth_period_ms INTEGER,
  method TEXT
);
CREATE TABLE IF NOT EXISTS sync_state (
  account TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  uid_validity TEXT NOT NULL,
  last_uid INTEGER NOT NULL,
  last_sync_at INTEGER NOT NULL,
  PRIMARY KEY (account, mailbox)
);
CREATE TABLE IF NOT EXISTS messages (
  account TEXT NOT NULL,
  mailbox TEXT NOT NULL,
  uid INTEGER NOT NULL,
  message_id TEXT,
  provider_id TEXT,
  thread_id TEXT,
  received_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (account, mailbox, uid)
);
CREATE INDEX IF NOT EXISTS messages_seen ON messages (seen_at);
CREATE TABLE IF NOT EXISTS watches (
  id TEXT PRIMARY KEY,
  t3_thread TEXT NOT NULL,
  accounts TEXT NOT NULL,
  from_filter TEXT,
  subject_filter TEXT,
  created_at INTEGER NOT NULL,
  wakes INTEGER NOT NULL DEFAULT 0,
  last_wake_at INTEGER,
  last_error TEXT,
  enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS deliveries (
  watch_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  delivered_at INTEGER,
  PRIMARY KEY (watch_id, event_key)
);
`;

export class Store {
  readonly db: Database;

  constructor(path = defaultDatabasePath) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA secure_delete = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.db.exec(schema);
    this.migrate();
  }

  private ensureColumn(table: string, column: string, definition: string) {
    const columns = this.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
    if (!columns.some((col) => col.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private migrate() {
    const columns = this.db.query<{ name: string }, []>("PRAGMA table_info(messages)").all();
    for (const column of ["from_addr", "to_addrs", "cc_addrs", "subject"]) {
      if (columns.some((c) => c.name === column)) this.db.exec(`ALTER TABLE messages DROP COLUMN ${column}`);
    }
    this.ensureColumn("watches", "match_all", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("watches", "label", "TEXT");
    this.ensureColumn("watches", "addresses", "TEXT");
    this.ensureColumn("watches", "thread_ids", "TEXT");
    this.ensureColumn("watches", "from_filters", "TEXT");
    this.ensureColumn("watches", "subject_filters", "TEXT");
    this.ensureColumn("watches", "auto_follow_threads", "INTEGER");
    this.ensureColumn("watches", "ignore_self", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("watches", "require_ack", "INTEGER NOT NULL DEFAULT 1");
    this.ensureColumn("watches", "idempotency_key", "TEXT");
    this.ensureColumn("watches", "create_fingerprint", "TEXT");
    this.ensureColumn(
      "deliveries",
      "state",
      "TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'awaiting_ack', 'delivered', 'exhausted'))",
    );
    this.ensureColumn("deliveries", "last_posted_at", "INTEGER");
    this.ensureColumn("deliveries", "acked_at", "INTEGER");
    this.ensureColumn("deliveries", "exhausted_at", "INTEGER");
    this.db.exec("UPDATE deliveries SET state = 'delivered' WHERE delivered_at IS NOT NULL AND state <> 'delivered';");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS messages_provider ON messages (account, provider_id) WHERE provider_id IS NOT NULL;",
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS messages_rfc_id ON messages (account, message_id) WHERE message_id IS NOT NULL;",
    );
  }

  authState(account: string): AuthState {
    const row = this.db.query<AuthState, [string]>("SELECT * FROM auth_state WHERE account = ?").get(account);
    return (
      row ?? {
        account,
        status: "not_connected",
        connected_at: null,
        last_interactive_at: null,
        last_refresh_ok_at: null,
        last_refresh_error: null,
        last_refresh_error_at: null,
        reauth_due_at: null,
        observed_reauth_period_ms: null,
        method: null,
      }
    );
  }

  updateAuth(account: string, changes: Partial<Omit<AuthState, "account">>) {
    const merged = { ...this.authState(account), ...changes, account };
    this.db
      .query(
        `INSERT INTO auth_state (account, status, connected_at, last_interactive_at, last_refresh_ok_at, last_refresh_error, last_refresh_error_at, reauth_due_at, observed_reauth_period_ms, method)
         VALUES ($account, $status, $connected_at, $last_interactive_at, $last_refresh_ok_at, $last_refresh_error, $last_refresh_error_at, $reauth_due_at, $observed_reauth_period_ms, $method)
         ON CONFLICT (account) DO UPDATE SET status = excluded.status, connected_at = excluded.connected_at, last_interactive_at = excluded.last_interactive_at,
           last_refresh_ok_at = excluded.last_refresh_ok_at, last_refresh_error = excluded.last_refresh_error, last_refresh_error_at = excluded.last_refresh_error_at,
           reauth_due_at = excluded.reauth_due_at, observed_reauth_period_ms = excluded.observed_reauth_period_ms, method = excluded.method`,
      )
      .run(Object.fromEntries(Object.entries(merged).map(([key, value]) => [`$${key}`, value])) as never);
    return merged;
  }

  syncState(account: string, mailbox: string) {
    return this.db
      .query<{ uid_validity: string; last_uid: number; last_sync_at: number }, [string, string]>(
        "SELECT uid_validity, last_uid, last_sync_at FROM sync_state WHERE account = ? AND mailbox = ?",
      )
      .get(account, mailbox);
  }

  saveSyncState(account: string, mailbox: string, uidValidity: string, lastUid: number) {
    this.db
      .query(
        `INSERT INTO sync_state (account, mailbox, uid_validity, last_uid, last_sync_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (account, mailbox) DO UPDATE SET uid_validity = excluded.uid_validity, last_uid = excluded.last_uid, last_sync_at = excluded.last_sync_at`,
      )
      .run(account, mailbox, uidValidity, lastUid, Date.now());
  }

  // Returns false when the message was already recorded (in this mailbox or another mailbox for the same logical message),
  // so reconnect catch-up and multi-mailbox watchers (e.g. INBOX + [Gmail]/All Mail) never emit it twice.
  // onFresh runs inside the same transaction, so a fresh message and the wakes it queues commit together or not at all.
  recordMessage(meta: MessageMeta, onFresh?: () => void) {
    const tx = this.db.transaction(() => {
      const alreadySeen =
        (meta.provider_id
          ? Boolean(
              this.db
                .query("SELECT 1 FROM messages WHERE account = ? AND provider_id = ? LIMIT 1")
                .get(meta.account, meta.provider_id),
            )
          : false) ||
        (!meta.provider_id && meta.message_id
          ? Boolean(
              this.db
                .query("SELECT 1 FROM messages WHERE account = ? AND message_id = ? LIMIT 1")
                .get(meta.account, meta.message_id),
            )
          : false);
      const result = this.db
        .query(
          `INSERT OR IGNORE INTO messages (account, mailbox, uid, message_id, provider_id, thread_id, received_at, seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          meta.account,
          meta.mailbox,
          meta.uid,
          meta.message_id,
          meta.provider_id,
          meta.thread_id,
          meta.received_at,
          meta.seen_at,
        );
      const fresh = result.changes > 0 && !alreadySeen;
      if (fresh) onFresh?.();
      return fresh;
    });
    return tx();
  }

  recentMessages(account: string | null, limit: number) {
    return account
      ? this.db
          .query<MessageRow, [string, number]>("SELECT * FROM messages WHERE account = ? ORDER BY seen_at DESC LIMIT ?")
          .all(account, limit)
      : this.db.query<MessageRow, [number]>("SELECT * FROM messages ORDER BY seen_at DESC LIMIT ?").all(limit);
  }

  messageByRef(ref: string) {
    const first = ref.indexOf(":");
    const last = ref.lastIndexOf(":");
    if (first <= 0 || last <= first + 1 || last >= ref.length - 1) return null;
    const account = ref.slice(0, first);
    const mailbox = ref.slice(first + 1, last);
    const uid = Number(ref.slice(last + 1));
    if (!Number.isFinite(uid)) return null;
    return this.db
      .query<MessageRow, [string, string, number]>(
        "SELECT * FROM messages WHERE account = ? AND mailbox = ? AND uid = ?",
      )
      .get(account, mailbox, uid);
  }

  // After a UIDVALIDITY change the old UIDs mean nothing and would collide with new ones.
  forgetMailbox(account: string, mailbox: string) {
    this.db.query("DELETE FROM messages WHERE account = ? AND mailbox = ?").run(account, mailbox);
  }

  pruneMessages(olderThanMs: number) {
    this.db.query("DELETE FROM messages WHERE seen_at < ?").run(Date.now() - olderThanMs);
  }

  watches(onlyEnabled = true) {
    return this.db
      .query<Watch, []>(`SELECT * FROM watches ${onlyEnabled ? "WHERE enabled = 1" : ""} ORDER BY created_at`)
      .all();
  }

  watchById(id: string) {
    return this.db.query<Watch, [string]>("SELECT * FROM watches WHERE id = ?").get(id) ?? null;
  }

  // False when a watcher with this id already exists: ids derive from the create key, so a retried create lands here.
  insertWatch(watch: Omit<Watch, "wakes" | "last_wake_at" | "last_error" | "enabled">) {
    return (
      this.db
        .query(
          `INSERT INTO watches (id, label, t3_thread, accounts, match_all, addresses, thread_ids, from_filter, from_filters, subject_filter, subject_filters, auto_follow_threads, ignore_self, created_at, require_ack, idempotency_key, create_fingerprint)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
        )
        .run(
          watch.id,
          watch.label,
          watch.t3_thread,
          watch.accounts,
          watch.match_all,
          watch.addresses,
          watch.thread_ids,
          watch.from_filter,
          watch.from_filters,
          watch.subject_filter,
          watch.subject_filters,
          watch.auto_follow_threads,
          watch.ignore_self,
          watch.created_at,
          watch.require_ack,
          watch.idempotency_key,
          watch.create_fingerprint,
        ).changes > 0
    );
  }

  watchByFingerprint(fingerprint: string) {
    return (
      this.db
        .query<Watch, [string]>("SELECT * FROM watches WHERE create_fingerprint = ? ORDER BY created_at LIMIT 1")
        .get(fingerprint) ?? null
    );
  }

  watchesWithoutFingerprint() {
    return this.db.query<Watch, []>("SELECT * FROM watches WHERE create_fingerprint IS NULL").all();
  }

  setCreateFingerprint(id: string, fingerprint: string) {
    this.db
      .query("UPDATE watches SET create_fingerprint = ? WHERE id = ? AND create_fingerprint IS NULL")
      .run(fingerprint, id);
  }

  updateWatch(
    id: string,
    changes: Partial<
      Pick<
        Watch,
        | "label"
        | "accounts"
        | "match_all"
        | "addresses"
        | "thread_ids"
        | "from_filter"
        | "from_filters"
        | "subject_filter"
        | "subject_filters"
        | "auto_follow_threads"
        | "ignore_self"
        | "enabled"
      >
    >,
  ) {
    const watch = this.watchById(id);
    if (!watch) return null;
    const next = { ...watch, ...changes };
    this.db
      .query(
        `UPDATE watches
         SET label = ?, accounts = ?, match_all = ?, addresses = ?, thread_ids = ?, from_filter = ?, from_filters = ?, subject_filter = ?, subject_filters = ?, auto_follow_threads = ?, ignore_self = ?, enabled = ?
         WHERE id = ?`,
      )
      .run(
        next.label,
        next.accounts,
        next.match_all,
        next.addresses,
        next.thread_ids,
        next.from_filter,
        next.from_filters,
        next.subject_filter,
        next.subject_filters,
        next.auto_follow_threads,
        next.ignore_self,
        next.enabled,
        id,
      );
    return this.watchById(id);
  }

  deleteWatch(id: string) {
    this.db.query("DELETE FROM deliveries WHERE watch_id = ?").run(id);
    return this.db.query("DELETE FROM watches WHERE id = ?").run(id).changes > 0;
  }

  markWatch(
    id: string,
    changes: { wakes?: number; last_wake_at?: number; last_error?: string | null; enabled?: number },
  ) {
    const watch = this.db.query<Watch, [string]>("SELECT * FROM watches WHERE id = ?").get(id);
    if (!watch) return;
    const next = { ...watch, ...changes };
    this.db
      .query("UPDATE watches SET wakes = ?, last_wake_at = ?, last_error = ?, enabled = ? WHERE id = ?")
      .run(next.wakes, next.last_wake_at, next.last_error, next.enabled, id);
  }

  enqueueDelivery(watchId: string, eventKey: string, payload: unknown) {
    this.db
      .query(
        "INSERT OR IGNORE INTO deliveries (watch_id, event_key, payload, attempts, next_attempt_at) VALUES (?, ?, ?, 0, ?)",
      )
      .run(watchId, eventKey, JSON.stringify(payload), Date.now());
  }

  dueDeliveries(now = Date.now()) {
    return this.db
      .query<DueDelivery, [number]>(
        `SELECT d.watch_id, d.event_key, d.payload, d.attempts, w.require_ack
           FROM deliveries d JOIN watches w ON w.id = d.watch_id AND w.enabled = 1
          WHERE d.state IN ('pending', 'awaiting_ack') AND d.next_attempt_at <= ? ORDER BY d.next_attempt_at LIMIT 50`,
      )
      .all(now);
  }

  // Every transition is conditional on the row still being open, so a POST that finishes after an ack never reopens it.
  finishDelivery(
    watchId: string,
    eventKey: string,
    outcome: { delivered: true } | { delivered: false; retryAt: number | null },
  ) {
    if (outcome.delivered) {
      this.db
        .query(
          "UPDATE deliveries SET state = 'delivered', delivered_at = ?, attempts = attempts + 1 WHERE watch_id = ? AND event_key = ? AND state IN ('pending', 'awaiting_ack')",
        )
        .run(Date.now(), watchId, eventKey);
    } else if (outcome.retryAt === null) {
      this.db
        .query("DELETE FROM deliveries WHERE watch_id = ? AND event_key = ? AND state IN ('pending', 'awaiting_ack')")
        .run(watchId, eventKey);
    } else {
      this.db
        .query(
          "UPDATE deliveries SET attempts = attempts + 1, next_attempt_at = ? WHERE watch_id = ? AND event_key = ? AND state IN ('pending', 'awaiting_ack')",
        )
        .run(outcome.retryAt, watchId, eventKey);
    }
  }

  markPostedAwaitingAck(watchId: string, eventKey: string, nextAttemptAt: number) {
    const now = Date.now();
    this.db
      .query(
        `UPDATE deliveries SET state = 'awaiting_ack', attempts = attempts + 1, last_posted_at = ?, next_attempt_at = ?
          WHERE watch_id = ? AND event_key = ? AND state IN ('pending', 'awaiting_ack')`,
      )
      .run(now, nextAttemptAt, watchId, eventKey);
  }

  exhaustDelivery(watchId: string, eventKey: string) {
    return (
      this.db
        .query(
          "UPDATE deliveries SET state = 'exhausted', exhausted_at = ? WHERE watch_id = ? AND event_key = ? AND state IN ('pending', 'awaiting_ack')",
        )
        .run(Date.now(), watchId, eventKey).changes > 0
    );
  }

  // An ack closes the row whatever its state, including after exhaustion; a repeated ack changes nothing.
  ackDeliveries(watchIds: string[], keys: string[]): AckResult {
    const result: AckResult = { acked: [], alreadyAcked: [], unknown: [] };
    if (watchIds.length === 0) return { ...result, unknown: [...keys] };
    const placeholders = watchIds.map(() => "?").join(", ");
    const now = Date.now();
    const tx = this.db.transaction(() => {
      for (const key of keys) {
        const rows = this.db
          .query<{ acked_at: number | null }, string[]>(
            `SELECT acked_at FROM deliveries WHERE event_key = ? AND watch_id IN (${placeholders})`,
          )
          .all(key, ...watchIds);
        if (rows.length === 0) result.unknown.push(key);
        else if (rows.every((row) => row.acked_at !== null)) result.alreadyAcked.push(key);
        else {
          this.db
            .query(
              `UPDATE deliveries SET state = 'delivered', acked_at = ?, delivered_at = coalesce(delivered_at, ?)
                WHERE event_key = ? AND acked_at IS NULL AND watch_id IN (${placeholders})`,
            )
            .run(now, now, key, ...watchIds);
          result.acked.push(key);
        }
      }
    });
    tx();
    return result;
  }

  openDeliveries(watchId: string, limit: number) {
    return this.db
      .query<PendingDelivery, [string, number]>(
        `SELECT event_key, state, attempts, next_attempt_at, last_posted_at, exhausted_at FROM deliveries
          WHERE watch_id = ? AND state <> 'delivered' ORDER BY next_attempt_at LIMIT ?`,
      )
      .all(watchId, limit);
  }

  deliveryCounts() {
    const rows = this.db
      .query<
        { watch_id: string; pending: number; awaiting: number; exhausted: number; last_ack_at: number | null },
        []
      >(
        `SELECT watch_id, sum(state = 'pending') AS pending, sum(state = 'awaiting_ack') AS awaiting, sum(state = 'exhausted') AS exhausted, max(acked_at) AS last_ack_at
           FROM deliveries GROUP BY watch_id`,
      )
      .all();
    return new Map<string, DeliveryCounts>(
      rows.map((row) => [
        row.watch_id,
        { pending: row.pending, awaitingAck: row.awaiting, exhausted: row.exhausted, lastAckAt: row.last_ack_at },
      ]),
    );
  }

  pruneDeliveries(olderThanMs: number) {
    const cutoff = Date.now() - olderThanMs;
    this.db
      .query(
        "DELETE FROM deliveries WHERE (state = 'delivered' AND delivered_at < ?) OR (state = 'exhausted' AND exhausted_at < ?)",
      )
      .run(cutoff, cutoff);
  }
}
