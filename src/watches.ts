// New-mail webhooks that wake a T3 thread, the same pattern as the Slack app's watches.
// The T3 webhook URL is a secret and lives in the keychain; the store keeps only the watch's filters and health.

import { mail, identify } from "./native";
import { createHash } from "node:crypto";
import { accountById, accounts } from "./accounts";
import type { NewMailEvent } from "./imap-watch";
import { deleteSecret, readSecret, writeSecret } from "./keychain";
import { agentName } from "./service";
import type { DeliveryCounts, MessageMeta, Store, Watch } from "./store";

const t3WebhookHost = "relay.t3.codes";
export const maxAckModeAttempts = 8;
export const maxAckKeys = 200;

export const maxWatches = 100;
export const maxAddressesPerWatch = 200;
export const maxThreadIdsPerWatch = 500;
export const maxFromFiltersPerWatch = 100;
export const maxSubjectFiltersPerWatch = 100;

const webhookKey = (id: string) => `watch.${id}`;

export class WatchNotFoundError extends Error {}
export class WatchConflictError extends Error {}

export type StringOrList = string | string[];

export type T3ThreadInput = string | { environmentId: string; threadId: string };

export type AccountLiveness = { state: string; lastOkAt: number | null; errorCount: number };

export function normalizeT3ThreadInput(value: unknown): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  const ref = value as { environmentId?: unknown; threadId?: unknown } | null;
  if (
    ref &&
    typeof ref.environmentId === "string" &&
    typeof ref.threadId === "string" &&
    /^[\w-]{1,80}$/.test(ref.environmentId) &&
    /^[\w:%.-]{1,300}$/.test(ref.threadId)
  ) {
    return `t3-thread://v2/${ref.environmentId}/${ref.threadId}`;
  }
  throw new Error("t3Thread is required: your thread link, or {environmentId, threadId}");
}

export type WatchInput = {
  t3Thread: T3ThreadInput;
  webhookUrl: string;
  label?: string;
  accounts: string[];
  matchAll?: boolean;
  addresses?: string[];
  threadIds?: string[];
  fromContains?: StringOrList;
  subjectContains?: StringOrList;
  autoFollowThreads?: boolean;
  ignoreSelf?: boolean;
  requireAck?: boolean;
  idempotencyKey?: string | null;
};

export type WatchAckInput = { id?: string; t3Thread?: T3ThreadInput; keys?: unknown };

export type WatchPendingInput = { id: string; limit?: number };

export type WatchUpdateInput = {
  id: string;
  label?: string | null;
  enabled?: boolean;
  accounts?: string[];
  addresses?: string[];
  threadIds?: string[];
  fromContains?: StringOrList;
  subjectContains?: StringOrList;
  autoFollowThreads?: boolean;
  ignoreSelf?: boolean;
};

export type WatchSubscribeInput = {
  id: string;
  addresses?: string[];
  threadIds?: string[];
  fromContains?: StringOrList;
  subjectContains?: StringOrList;
};

export type WatchLike = Pick<Watch, "accounts" | "from_filter" | "subject_filter"> &
  Partial<
    Pick<
      Watch,
      | "id"
      | "match_all"
      | "label"
      | "addresses"
      | "thread_ids"
      | "from_filters"
      | "subject_filters"
      | "auto_follow_threads"
      | "ignore_self"
    >
  >;

/**
 * Normalize a Google/Gmail thread or message ID to canonical lowercase hex.
 * - From IMAP (`source = "imap"`), X-GM-THRID is always a 64-bit decimal string.
 * - From user/API input (`source = "any"`), 17-20 digit uint64 decimals are converted to lowercase hex,
 *   and 1-16 char hex strings (Gmail REST API / URL IDs) are lowercased.
 * - Other strings (e.g. Microsoft base64 conversationIds) are returned trimmed unchanged.
 */
export function normalizeGoogleId(raw: string, source: "imap" | "any" = "any"): string {
  return mail<string>("google", { raw, imap: source === "imap" });
}

export function normalizeEventThreadId(accountId: string, raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  const account = accounts.find((candidate) => candidate.id === accountId);
  if (account?.provider === "google") return normalizeGoogleId(raw, "any");
  return raw.trim();
}

export function normalizeThreadIdForAccounts(raw: string, accountIds: string[]): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const includesGoogle = accountIds.some(
    (id) => accounts.find((candidate) => candidate.id === id)?.provider === "google",
  );
  return includesGoogle ? normalizeGoogleId(trimmed, "any") : trimmed;
}

type Filters = {
  accounts: string[];
  matchAll: boolean;
  addresses: string[];
  threadIds: string[];
  fromContains: string[];
  subjectContains: string[];
  hasContentFilters: boolean;
  autoFollowThreads: boolean;
  ignoreSelf: boolean;
};

const providers = () => Object.fromEntries(accounts.map(({ id, provider }) => [id, provider]));

export function parseWatchFilters(watch: WatchLike) {
  return mail<Filters>("parse", { watch });
}

function filterColumns(filters: Filters) {
  return {
    accounts: JSON.stringify(filters.accounts),
    match_all: Number(filters.matchAll),
    addresses: JSON.stringify(filters.addresses),
    thread_ids: JSON.stringify(filters.threadIds),
    from_filter: filters.fromContains[0] ?? null,
    from_filters: JSON.stringify(filters.fromContains),
    subject_filter: filters.subjectContains[0] ?? null,
    subject_filters: JSON.stringify(filters.subjectContains),
  };
}

function normalizeLabel(label: string | null | undefined): string | null {
  if (label === null || label === undefined) return null;
  const trimmed = label.trim().slice(0, 80);
  return trimmed || null;
}

function validateAccounts(ids: string[]) {
  if (!ids.length) throw new Error("accounts needs at least one account");
  for (const id of ids) accountById(id);
}

const bareThreadLink = /^t3-thread:\/\/v2\/([a-f\d-]{36})\/([\w:%.-]+)$/i;
const titledThreadLink = /^\[(.+)\]\((t3-thread:\/\/[^()\s]+)\)$/;

export type ThreadLink = { stored: string; bare: string; environmentId: string; threadId: string };

export function parseThreadLink(stored: string): ThreadLink | null {
  const titled = titledThreadLink.exec(stored);
  const bare = titled ? titled[2]! : stored;
  const match = bareThreadLink.exec(bare);
  return match ? { stored, bare, environmentId: match[1]!, threadId: match[2]! } : null;
}

export function requireT3WebhookUrl(webhookUrl: string) {
  const url = URL.canParse(webhookUrl) ? new URL(webhookUrl) : null;
  if (url?.protocol !== "https:" || url.host !== t3WebhookHost || url.username || url.password || url.pathname === "/")
    throw new Error(`webhookUrl must be a T3 webhook URL on https://${t3WebhookHost}.`);
}

const noDeliveries: DeliveryCounts = { pending: 0, awaitingAck: 0, exhausted: 0, lastAckAt: null };

export const summarizeWatch = (
  watch: Watch,
  deliveries: DeliveryCounts = noDeliveries,
  liveness: Map<string, AccountLiveness> = new Map(),
) => {
  const filters = parseWatchFilters(watch);
  const listening = filters.accounts
    .filter((account) => liveness.has(account))
    .map((account) => ({ account, ...liveness.get(account)! }));
  const okTimes = listening.map((entry) => entry.lastOkAt);
  return {
    id: watch.id,
    label: watch.label ?? null,
    t3Thread: watch.t3_thread,
    accounts: filters.accounts,
    matchAll: filters.matchAll,
    addresses: filters.addresses,
    threadIds: filters.threadIds,
    fromContains: filters.fromContains,
    subjectContains: filters.subjectContains,
    autoFollowThreads: filters.autoFollowThreads,
    ignoreSelf: filters.ignoreSelf,
    createdAt: new Date(watch.created_at).toISOString(),
    wakes: watch.wakes,
    lastWakeAt: watch.last_wake_at ? new Date(watch.last_wake_at).toISOString() : null,
    lastError: watch.last_error,
    enabled: watch.enabled === 1,
    requireAck: watch.require_ack === 1,
    idempotencyKey: watch.idempotency_key,
    lastOkAt:
      listening.length && okTimes.every((t) => t !== null)
        ? new Date(Math.min(...(okTimes as number[]))).toISOString()
        : null,
    errorCount: listening.reduce((sum, entry) => sum + entry.errorCount, 0),
    listening: listening.map((entry) => ({
      account: entry.account,
      state: entry.state,
      lastOkAt: entry.lastOkAt ? new Date(entry.lastOkAt).toISOString() : null,
      errorCount: entry.errorCount,
    })),
    deliveries: {
      pending: deliveries.pending,
      awaitingAck: deliveries.awaitingAck,
      exhausted: deliveries.exhausted,
      lastAckAt: deliveries.lastAckAt ? new Date(deliveries.lastAckAt).toISOString() : null,
    },
  };
};

// An opaque handle for a message the daemon has seen; it carries none of the message's content.
export const messageRef = (meta: Pick<MessageMeta, "account" | "mailbox" | "uid">) =>
  identify(meta).ref;

export const deliveryEventKey = (event: Pick<MessageMeta, "account" | "mailbox" | "uid" | "provider_id">) =>
  identify(event).eventKey;

export const isEventFromSelf = (event: Pick<NewMailEvent, "from_addr" | "address">) =>
  mail<boolean>("self", { event });

const canonicalThread = (t3Thread: string) => parseThreadLink(t3Thread.trim())?.bare ?? t3Thread.trim();

function normalizeIdempotencyKey(raw: string | null | undefined) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || !/^[\w.:@\/-]{1,128}$/.test(raw.trim())) {
    throw new Error("idempotencyKey must be 1-128 characters of letters, digits and . _ : @ / -");
  }
  return raw.trim();
}

type CreateShape = {
  t3Thread: string;
  accounts: string[];
  addresses: string[];
  threadIds: string[];
  fromContains: string[];
  subjectContains: string[];
  autoFollowThreads: boolean;
  ignoreSelf: boolean;
  requireAck: boolean;
};

export function createFingerprint(shape: CreateShape) {
  const sorted = (items: string[]) => [...items].sort();
  return createHash("sha256")
    .update(
      JSON.stringify([
        canonicalThread(shape.t3Thread),
        sorted(shape.accounts),
        sorted(shape.addresses),
        sorted(shape.threadIds),
        sorted(shape.fromContains),
        sorted(shape.subjectContains),
        shape.autoFollowThreads,
        shape.ignoreSelf,
        shape.requireAck,
      ]),
    )
    .digest("hex");
}

// Watcher ids derive from the create key, so the primary key makes a retried create land on the watcher it already made.
function watcherIdFor(t3Thread: string, createKey: string) {
  const hex = createHash("sha256")
    .update(`${canonicalThread(t3Thread)}\u0000${createKey}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function fingerprintOfStored(watch: Watch) {
  const filters = parseWatchFilters(watch);
  return createFingerprint({ t3Thread: watch.t3_thread, ...filters, requireAck: watch.require_ack === 1 });
}

export function validateStoredWatches(store: Store) {
  for (const watch of store.watches()) {
    try {
      mail("update", { input: {}, watch, providers: providers() });
    } catch {
      store.markWatch(watch.id, { enabled: 0, last_error: "Invalid or missing scope. Delete and recreate the watch." });
    }
  }
}

export function backfillCreateFingerprints(store: Store) {
  for (const watch of store.watchesWithoutFingerprint())
    store.setCreateFingerprint(watch.id, fingerprintOfStored(watch));
}

async function reuseWatch(
  store: Store,
  existing: Watch,
  fingerprint: string,
  webhookUrl: string,
  idempotencyKey: string | null,
) {
  if (idempotencyKey && existing.create_fingerprint !== fingerprint) {
    throw new WatchConflictError(
      `idempotencyKey "${idempotencyKey}" already made watcher ${existing.id} with different settings; pick a new key or change it with watches.update`,
    );
  }
  const key = webhookKey(existing.id);
  if ((await readSecret(key, "webhook")) !== webhookUrl) {
    if (store.watchById(existing.id)?.enabled !== 0)
      throw new WatchConflictError("Pause the watch before replacing its webhook URL");
    await writeSecret(key, "webhook", webhookUrl);
  }
  return { ...summarizeWatch(store.watchById(existing.id)!), created: false };
}

export async function createWatch(store: Store, input: WatchInput, agent: string) {
  requireT3WebhookUrl(input.webhookUrl);
  const label = normalizeLabel(input.label);
  const t3Thread = normalizeT3ThreadInput(input.t3Thread);
  agentName(agent);
  const { webhookUrl: _, ...settings } = input;
  const filters = mail<Filters>("create", { input: settings, providers: providers() });
  const requireAck = input.requireAck ?? true;
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const fingerprint = createFingerprint({ t3Thread, ...filters, requireAck });
  const id = watcherIdFor(t3Thread, idempotencyKey ? `key:${idempotencyKey}` : `fingerprint:${fingerprint}`);

  backfillCreateFingerprints(store);
  const existing = store.watchById(id) ?? (idempotencyKey ? null : store.watchByFingerprint(fingerprint));
  if (existing) return reuseWatch(store, existing, fingerprint, input.webhookUrl, idempotencyKey);
  if (store.watches().length >= maxWatches) throw new Error(`already ${maxWatches} mail watches; delete one first`);

  await writeSecret(webhookKey(id), "webhook", input.webhookUrl);
  const inserted = store.insertWatch({
    id,
    label,
    t3_thread: t3Thread,
    ...filterColumns(filters),
    auto_follow_threads: Number(filters.autoFollowThreads),
    ignore_self: Number(filters.ignoreSelf),
    created_at: Date.now(),
    require_ack: requireAck ? 1 : 0,
    idempotency_key: idempotencyKey,
    create_fingerprint: fingerprint,
  });
  if (!inserted) return reuseWatch(store, store.watchById(id)!, fingerprint, input.webhookUrl, idempotencyKey);
  return { ...summarizeWatch(store.watchById(id)!), created: true };
}

const threadKey = (t3Thread: string) => parseThreadLink(t3Thread.trim())?.threadId ?? t3Thread.trim();

function sameThread(stored: string, requested: string) {
  return threadKey(stored) === threadKey(requested);
}

function watchersInScope(store: Store, input: { id?: string; t3Thread?: T3ThreadInput }) {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const t3Thread = input.t3Thread === undefined || input.t3Thread === "" ? "" : normalizeT3ThreadInput(input.t3Thread);
  if (Boolean(id) === Boolean(t3Thread)) throw new Error("exactly one of id or t3Thread is required");
  if (id) {
    const watch = store.watchById(id);
    if (!watch) throw new WatchNotFoundError(`watch "${id}" not found`);
    return [watch];
  }
  const scoped = store.watches(false).filter((watch) => sameThread(watch.t3_thread, t3Thread));
  if (scoped.length === 0) throw new WatchNotFoundError(`no watchers for t3Thread "${t3Thread}"`);
  return scoped;
}

export function ackWatch(store: Store, input: WatchAckInput, agent: string) {
  agentName(agent);
  const keys = mail<string[]>("ack", { keys: input.keys });
  const scope = watchersInScope(store, input);
  for (const watch of scope) validateAccounts(parseWatchFilters(watch).accounts);
  return store.ackDeliveries(
    scope.map((watch) => watch.id),
    keys,
  );
}

export function pendingForWatch(store: Store, input: WatchPendingInput, agent: string) {
  agentName(agent);
  const [watch] = watchersInScope(store, { id: input.id });
  validateAccounts(parseWatchFilters(watch!).accounts);
  const limit = Math.max(1, Math.min(Number(input.limit) || 50, 200));
  return {
    watchId: watch!.id,
    requireAck: watch!.require_ack === 1,
    events: store.openDeliveries(watch!.id, limit).map((row) => ({
      eventKey: row.event_key,
      state: row.state,
      attempts: row.attempts,
      nextAttemptAt: row.state === "exhausted" ? null : new Date(row.next_attempt_at).toISOString(),
      lastPostedAt: row.last_posted_at ? new Date(row.last_posted_at).toISOString() : null,
      exhaustedAt: row.exhausted_at ? new Date(row.exhausted_at).toISOString() : null,
    })),
  };
}

function editWatch(
  store: Store,
  op: "update" | "subscribe" | "unsubscribe",
  input: WatchUpdateInput,
  agent: string,
) {
  if (!input.id?.trim()) throw new Error("id is required");
  agentName(agent);
  const watch = store.watchById(input.id.trim());
  if (!watch) throw new WatchNotFoundError(`watch "${input.id}" not found`);
  const filters = mail<Filters>(op, { input, watch, providers: providers() });
  const updated = store.updateWatch(watch.id, {
    ...filterColumns(filters),
    ...(op === "update" && {
      label: input.label !== undefined ? normalizeLabel(input.label) : watch.label,
      auto_follow_threads: input.autoFollowThreads === undefined ? watch.auto_follow_threads : Number(filters.autoFollowThreads),
      ignore_self: Number(filters.ignoreSelf),
      enabled: input.enabled === undefined ? watch.enabled : Number(input.enabled),
    }),
  });
  return summarizeWatch(updated!);
}

export const updateWatch = (store: Store, input: WatchUpdateInput, agent: string) =>
  editWatch(store, "update", input, agent);
export const subscribeWatch = (store: Store, input: WatchSubscribeInput, agent: string) =>
  editWatch(store, "subscribe", input, agent);
export const unsubscribeWatch = (store: Store, input: WatchSubscribeInput, agent: string) =>
  editWatch(store, "unsubscribe", input, agent);

export async function removeWatch(store: Store, id: string) {
  await deleteSecret(webhookKey(id), "webhook");
  return store.deleteWatch(id);
}

export function addressMatches(participant: string, pattern: string): boolean {
  return mail<boolean>("address", { participant, pattern });
}

export type MatchResult = {
  matched: boolean;
  reason: "thread" | "filter" | "all" | null;
  normalizedThreadId: string | null;
};

function decide(watch: WatchLike, event: NewMailEvent, limit: number) {
  const google = accounts.some((account) => account.id === event.account && account.provider === "google");
  return mail<MatchResult & { next: string[] | null }>("match", { watch, event, google, limit });
}

export function evaluateMatch(watch: WatchLike, event: NewMailEvent): MatchResult {
  const { next, ...result } = decide(watch, event, maxThreadIdsPerWatch);
  return result;
}

export function matches(watch: WatchLike, event: NewMailEvent) {
  return evaluateMatch(watch, event).matched;
}

export function wakePayload(event: NewMailEvent, watch?: Pick<Watch, "id" | "label">) {
  const threadId = normalizeEventThreadId(event.account, event.thread_id);
  const isFromSelf = isEventFromSelf(event);
  return {
    source: "mail-mcp",
    key: messageRef(event),
    messageRef: messageRef(event),
    account: event.account,
    mailbox: event.mailbox,
    threadId,
    isFromSelf,
    ...(watch ? { watchId: watch.id, ...(watch.label ? { label: watch.label } : {}) } : {}),
    receivedAt: new Date(event.received_at).toISOString(),
  };
}

export function enqueueWakes(store: Store, event: NewMailEvent, threadLimit = maxThreadIdsPerWatch) {
  let queued = 0;
  const eventKey = deliveryEventKey(event);
  for (const watch of store.watches()) {
    const result = decide(watch, event, threadLimit);
    if (!result.matched) continue;
    if (result.next) store.updateWatch(watch.id, { thread_ids: JSON.stringify(result.next) });
    store.enqueueDelivery(watch.id, eventKey, wakePayload(event, watch));
    queued++;
  }
  return queued;
}

// Single flight: overlapping runs would read the same due rows and POST them twice. A call during a run schedules one more pass.
let running: Promise<void> | null = null;
let again = false;

export async function deliverDue(
  store: Store,
  log: (line: string) => void,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      await deliverOnce(store, log, fetcher);
    } while (again);
  })().finally(() => (running = null));
  return running;
}

type Transition = {
  action: "post" | "done" | "await" | "drop" | "exhaust" | "retry";
  disable: boolean;
  delay: number | null;
  error: string | null;
};

async function deliverOnce(store: Store, log: (line: string) => void, fetcher: typeof fetch) {
  for (const delivery of store.dueDeliveries()) {
    const { watch_id: id, event_key: eventKey, attempts } = delivery;
    const requireAck = delivery.require_ack === 1;
    const enabled = () => store.watchById(id)?.enabled === 1;
    if (!enabled()) continue;
    const transition = (input: object) => mail<Transition>("delivery", { attempts, ack: requireAck, ...input });
    let outcome = transition({});
    if (outcome.action === "post") {
      try {
        const url = await readSecret(webhookKey(id), "webhook");
        if (!enabled()) continue;
        if (!url) outcome = transition({ missing: true });
        else {
          requireT3WebhookUrl(url);
          const attempt = attempts + 1;
          const response = await fetcher(url, {
            redirect: "error",
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              ...JSON.parse(delivery.payload),
              eventKey,
              attempt,
              deliveryKey: `${eventKey}#${attempt}`,
              requireAck,
            }),
            signal: AbortSignal.timeout(20_000),
          });
          outcome = transition({ status: response.status, success: response.ok, failed: !response.ok });
        }
      } catch {
        if (!enabled()) continue;
        outcome = transition({ failed: true });
      }
    }
    const { action, delay, error, disable } = outcome;
    if (action === "done" || action === "await") {
      if (action === "await") store.markPostedAwaitingAck(id, eventKey, Date.now() + delay!);
      else store.finishDelivery(id, eventKey, { delivered: true });
      store.markWatch(id, { wakes: (store.watchById(id)?.wakes ?? 0) + 1, last_wake_at: Date.now(), last_error: null });
    } else {
      if (action === "exhaust") {
        if (!store.exhaustDelivery(id, eventKey) && !disable) continue;
      } else {
        store.finishDelivery(id, eventKey, { delivered: false, retryAt: delay === null ? null : Date.now() + delay });
      }
      if (error) store.markWatch(id, { last_error: error, ...(disable && { enabled: 0 }) });
      if (disable || action === "exhaust") log(`watch ${id.slice(0, 8)}: ${error}`);
    }
  }
}
