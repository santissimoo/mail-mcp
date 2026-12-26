// New-mail webhooks that wake a T3 thread, the same pattern as the Slack app's watches.
// The T3 webhook URL is a secret and lives in the keychain; the store keeps only the watch's filters and health.

import { createHash } from "node:crypto";
import { accountById, accounts } from "./accounts";
import type { NewMailEvent } from "./imap-watch";
import { deleteSecret, readSecret, writeSecret } from "./keychain";
import { agentName } from "./service";
import type { DeliveryCounts, MessageMeta, Store, Watch } from "./store";

const t3WebhookHost = "relay.t3.codes";
const webhookGoneStatuses = [404, 409, 410];
const retryDelaysMs = [30_000, 120_000, 600_000, 3_600_000, 3_600_000, 6 * 3_600_000];
const minute = 60_000;
const ackWaitDelaysMs = [15 * minute, 30 * minute, 60 * minute, 120 * minute, 240 * minute, 480 * minute];
export const maxAckModeAttempts = 8;
export const maxAckKeys = 200;

export const maxWatches = 100;
export const maxAddressesPerWatch = 200;
export const maxThreadIdsPerWatch = 500;
export const maxFromFiltersPerWatch = 100;
export const maxSubjectFiltersPerWatch = 100;

const MAX_UINT64 = 0xffffffffffffffffn;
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
  const s = raw.trim();
  if (!s) return s;
  if (source === "imap" && /^\d+$/.test(s)) {
    return BigInt(s).toString(16);
  }
  if (/^\d{17,20}$/.test(s)) {
    const value = BigInt(s);
    if (value <= MAX_UINT64) return value.toString(16);
  }
  if (/^[0-9a-fA-F]{1,16}$/.test(s)) {
    return s.toLowerCase();
  }
  return s;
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

function stringArray(input: unknown): string[] {
  if (
    !Array.isArray(input) ||
    input.some((item) => typeof item !== "string" || !item.trim() || /[\x00-\x1f\x7f]/.test(item))
  )
    throw new Error("Expected an array of nonempty strings");
  return input;
}

function normalizeStringList(input: StringOrList | undefined): string[] {
  if (input === undefined) return [];
  const items = stringArray(typeof input === "string" ? [input] : input);
  return [...new Set(items.map((item) => item.trim().toLowerCase()))];
}

function normalizeAddressList(input: string[] | undefined): string[] {
  if (input === undefined) return [];
  const items = stringArray(input).map((raw) => {
    const pattern = raw
      .trim()
      .replace(/^<(.+)>$/, "$1")
      .toLowerCase();
    if (
      /[\s<>,;]/.test(pattern) ||
      (pattern.includes("@") &&
        !/^[^@]*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(pattern))
    )
      throw new Error("Invalid address filter");
    return pattern;
  });
  return [...new Set(items)];
}

function normalizeThreadIdList(input: string[] | undefined, accountIds: string[]): string[] {
  if (input === undefined) return [];
  return [...new Set(stringArray(input).map((raw) => normalizeThreadIdForAccounts(raw, accountIds)))];
}

function validateFlags(...values: unknown[]) {
  if (values.some((value) => value !== undefined && typeof value !== "boolean")) throw new Error("Expected a boolean");
}

function requireScope(matchAll: boolean, ...filters: string[][]) {
  const filtered = filters.some((list) => list.length > 0);
  if (matchAll && filtered) throw new Error("matchAll cannot be combined with filters");
  if (!matchAll && !filtered) throw new Error("Keep at least one filter or create a watch with matchAll:true");
}

function normalizeLabel(label: string | null | undefined): string | null {
  if (label === null || label === undefined) return null;
  const trimmed = label.trim().slice(0, 80);
  return trimmed || null;
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (raw == null) return [];
  return stringArray(JSON.parse(raw));
}

export function parseWatchFilters(watch: WatchLike) {
  const watchAccounts = parseJsonArray(watch.accounts);
  const addresses = parseJsonArray(watch.addresses);
  const threadIds = parseJsonArray(watch.thread_ids);
  const fromContains =
    watch.from_filters !== null && watch.from_filters !== undefined
      ? parseJsonArray(watch.from_filters)
      : watch.from_filter
        ? [watch.from_filter]
        : [];
  const subjectContains =
    watch.subject_filters !== null && watch.subject_filters !== undefined
      ? parseJsonArray(watch.subject_filters)
      : watch.subject_filter
        ? [watch.subject_filter]
        : [];
  const hasContentFilters = addresses.length > 0 || fromContains.length > 0 || subjectContains.length > 0;
  const autoFollowThreads =
    watch.auto_follow_threads !== null && watch.auto_follow_threads !== undefined
      ? watch.auto_follow_threads === 1
      : hasContentFilters;
  const ignoreSelf = watch.ignore_self !== undefined && watch.ignore_self !== null ? watch.ignore_self === 1 : true;
  return {
    accounts: watchAccounts,
    matchAll: watch.match_all === 1,
    addresses,
    threadIds,
    fromContains,
    subjectContains,
    hasContentFilters,
    autoFollowThreads,
    ignoreSelf,
  };
}

function enforceLimits(filters: {
  addresses: string[];
  threadIds: string[];
  fromContains: string[];
  subjectContains: string[];
}) {
  if (filters.addresses.length > maxAddressesPerWatch)
    throw new Error(`addresses may have at most ${maxAddressesPerWatch} entries`);
  if (filters.threadIds.length > maxThreadIdsPerWatch)
    throw new Error(`threadIds may have at most ${maxThreadIdsPerWatch} entries`);
  if (filters.fromContains.length > maxFromFiltersPerWatch)
    throw new Error(`fromContains may have at most ${maxFromFiltersPerWatch} entries`);
  if (filters.subjectContains.length > maxSubjectFiltersPerWatch)
    throw new Error(`subjectContains may have at most ${maxSubjectFiltersPerWatch} entries`);
}

function validateAccounts(accountIds: string[]) {
  const ids = stringArray(accountIds);
  if (!ids.length) throw new Error("accounts needs at least one account");
  return [...new Set(ids.map((id) => accountById(id).id))];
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
  `${meta.account}:${meta.mailbox}:${meta.uid}`;

export const deliveryEventKey = (event: Pick<MessageMeta, "account" | "mailbox" | "uid" | "provider_id">) =>
  event.provider_id ? `${event.account}:pid:${event.provider_id}` : messageRef(event);

export const isEventFromSelf = (event: Pick<NewMailEvent, "from_addr" | "address">) =>
  Boolean(event.from_addr && event.from_addr.trim().toLowerCase() === event.address.trim().toLowerCase());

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
      const filters = parseWatchFilters(watch);
      validateAccounts(filters.accounts);
      requireScope(
        filters.matchAll,
        filters.addresses,
        filters.threadIds,
        filters.fromContains,
        filters.subjectContains,
      );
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
  validateFlags(input.matchAll, input.requireAck, input.autoFollowThreads, input.ignoreSelf);
  const selected = validateAccounts(input.accounts);
  const addresses = normalizeAddressList(input.addresses);
  const threadIds = normalizeThreadIdList(input.threadIds, selected);
  const fromContains = normalizeStringList(input.fromContains);
  const subjectContains = normalizeStringList(input.subjectContains);
  enforceLimits({ addresses, threadIds, fromContains, subjectContains });

  requireScope(input.matchAll === true, addresses, threadIds, fromContains, subjectContains);
  const hasContentFilters = addresses.length > 0 || fromContains.length > 0 || subjectContains.length > 0;
  const autoFollowThreads = input.autoFollowThreads ?? hasContentFilters;
  const ignoreSelf = input.ignoreSelf ?? true;
  const requireAck = input.requireAck ?? true;
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const fingerprint = createFingerprint({
    t3Thread,
    accounts: selected,
    addresses,
    threadIds,
    fromContains,
    subjectContains,
    autoFollowThreads,
    ignoreSelf,
    requireAck,
  });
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
    accounts: JSON.stringify(selected),
    match_all: input.matchAll ? 1 : 0,
    addresses: JSON.stringify(addresses),
    thread_ids: JSON.stringify(threadIds),
    from_filter: fromContains[0] ?? null,
    from_filters: JSON.stringify(fromContains),
    subject_filter: subjectContains[0] ?? null,
    subject_filters: JSON.stringify(subjectContains),
    auto_follow_threads: autoFollowThreads ? 1 : 0,
    ignore_self: ignoreSelf ? 1 : 0,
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
  const keys = [...new Set(stringArray(input.keys).map((key) => key.trim()))];
  if (keys.length === 0) throw new Error("keys is required: the eventKey of each wake you handled");
  if (keys.length > maxAckKeys) throw new Error(`keys may have at most ${maxAckKeys} entries`);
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

export function updateWatch(store: Store, input: WatchUpdateInput, agent: string) {
  if (!input.id?.trim()) throw new Error("id is required");
  agentName(agent);
  const existing = store.watchById(input.id.trim());
  if (!existing) throw new WatchNotFoundError(`watch "${input.id}" not found`);

  const current = parseWatchFilters(existing);
  validateFlags(input.enabled, input.ignoreSelf, input.autoFollowThreads);
  const nextAccounts = validateAccounts(input.accounts === undefined ? current.accounts : input.accounts);
  const addresses = input.addresses !== undefined ? normalizeAddressList(input.addresses) : current.addresses;
  const rawThreadIds = input.threadIds !== undefined ? input.threadIds : current.threadIds;
  const threadIds = normalizeThreadIdList(rawThreadIds, nextAccounts);
  const fromContains =
    input.fromContains !== undefined ? normalizeStringList(input.fromContains) : current.fromContains;
  const subjectContains =
    input.subjectContains !== undefined ? normalizeStringList(input.subjectContains) : current.subjectContains;
  enforceLimits({ addresses, threadIds, fromContains, subjectContains });

  const matchAll =
    current.matchAll && !addresses.length && !threadIds.length && !fromContains.length && !subjectContains.length;
  requireScope(matchAll, addresses, threadIds, fromContains, subjectContains);
  const label = input.label !== undefined ? normalizeLabel(input.label) : existing.label;
  const autoFollowThreads =
    input.autoFollowThreads !== undefined ? (input.autoFollowThreads ? 1 : 0) : existing.auto_follow_threads;
  const ignoreSelf = input.ignoreSelf !== undefined ? (input.ignoreSelf ? 1 : 0) : existing.ignore_self;
  const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing.enabled;

  const updated = store.updateWatch(existing.id, {
    label,
    accounts: JSON.stringify(nextAccounts),
    match_all: matchAll ? 1 : 0,
    addresses: JSON.stringify(addresses),
    thread_ids: JSON.stringify(threadIds),
    from_filter: fromContains[0] ?? null,
    from_filters: JSON.stringify(fromContains),
    subject_filter: subjectContains[0] ?? null,
    subject_filters: JSON.stringify(subjectContains),
    auto_follow_threads: autoFollowThreads,
    ignore_self: ignoreSelf,
    enabled,
  });
  return summarizeWatch(updated!);
}

export function subscribeWatch(store: Store, input: WatchSubscribeInput, agent: string) {
  if (!input.id?.trim()) throw new Error("id is required");
  agentName(agent);
  const existing = store.watchById(input.id.trim());
  if (!existing) throw new WatchNotFoundError(`watch "${input.id}" not found`);

  const current = parseWatchFilters(existing);
  validateAccounts(current.accounts);

  const addAddresses = normalizeAddressList(input.addresses);
  const addThreads = normalizeThreadIdList(input.threadIds, current.accounts);
  const addFrom = normalizeStringList(input.fromContains);
  const addSubject = normalizeStringList(input.subjectContains);

  requireScope(false, addAddresses, addThreads, addFrom, addSubject);
  const addresses = [...new Set([...current.addresses, ...addAddresses])];
  // Move newly subscribed / re-subscribed threads to the end (most recently used).
  const addThreadSet = new Set(addThreads);
  const threadIds = [...current.threadIds.filter((id) => !addThreadSet.has(id)), ...addThreads];
  const fromContains = [...new Set([...current.fromContains, ...addFrom])];
  const subjectContains = [...new Set([...current.subjectContains, ...addSubject])];
  enforceLimits({ addresses, threadIds, fromContains, subjectContains });

  const updated = store.updateWatch(existing.id, {
    match_all: 0,
    addresses: JSON.stringify(addresses),
    thread_ids: JSON.stringify(threadIds),
    from_filter: fromContains[0] ?? null,
    from_filters: JSON.stringify(fromContains),
    subject_filter: subjectContains[0] ?? null,
    subject_filters: JSON.stringify(subjectContains),
  });
  return summarizeWatch(updated!);
}

export function unsubscribeWatch(store: Store, input: WatchSubscribeInput, agent: string) {
  if (!input.id?.trim()) throw new Error("id is required");
  agentName(agent);
  const existing = store.watchById(input.id.trim());
  if (!existing) throw new WatchNotFoundError(`watch "${input.id}" not found`);

  const current = parseWatchFilters(existing);
  validateAccounts(current.accounts);

  const removeAddresses = new Set(normalizeAddressList(input.addresses));
  const removeThreads = new Set(normalizeThreadIdList(input.threadIds, current.accounts));
  const removeFrom = new Set(normalizeStringList(input.fromContains));
  const removeSubject = new Set(normalizeStringList(input.subjectContains));

  const addresses = current.addresses.filter((a) => !removeAddresses.has(a));
  const threadIds = current.threadIds.filter(
    (t) => !removeThreads.has(normalizeThreadIdForAccounts(t, current.accounts)),
  );
  const fromContains = current.fromContains.filter((f) => !removeFrom.has(f));
  const subjectContains = current.subjectContains.filter((s) => !removeSubject.has(s));
  requireScope(false, addresses, threadIds, fromContains, subjectContains);

  const updated = store.updateWatch(existing.id, {
    addresses: JSON.stringify(addresses),
    thread_ids: JSON.stringify(threadIds),
    from_filter: fromContains[0] ?? null,
    from_filters: JSON.stringify(fromContains),
    subject_filter: subjectContains[0] ?? null,
    subject_filters: JSON.stringify(subjectContains),
  });
  return summarizeWatch(updated!);
}

export async function removeWatch(store: Store, id: string) {
  await deleteSecret(webhookKey(id), "webhook");
  return store.deleteWatch(id);
}

export function addressMatches(participant: string, pattern: string): boolean {
  const p = participant.trim().toLowerCase();
  const pat = pattern.trim().toLowerCase();
  if (!p || !pat) return false;
  // Exact email address (has @ and does not start with @)
  if (pat.includes("@") && !pat.startsWith("@")) return p === pat;
  // Domain with leading @ (e.g. "@example.test")
  if (pat.startsWith("@")) return p.endsWith(pat);
  // Bare domains and other substrings match anywhere in the address.
  return p.includes(pat);
}

export type MatchResult = {
  matched: boolean;
  reason: "thread" | "filter" | "all" | null;
  normalizedThreadId: string | null;
};

export function evaluateMatch(watch: WatchLike, event: NewMailEvent): MatchResult {
  const filters = parseWatchFilters(watch);
  if (!filters.accounts.includes(event.account)) return { matched: false, reason: null, normalizedThreadId: null };
  if (filters.ignoreSelf && isEventFromSelf(event)) return { matched: false, reason: null, normalizedThreadId: null };

  const account = accounts.find((candidate) => candidate.id === event.account);
  const isGoogle = account?.provider === "google";
  const normalizedThreadId = normalizeEventThreadId(event.account, event.thread_id);

  const hasThreads = filters.threadIds.length > 0;
  const hasContentFilters = filters.hasContentFilters;

  if (!hasThreads && !hasContentFilters) {
    return { matched: filters.matchAll, reason: filters.matchAll ? "all" : null, normalizedThreadId };
  }

  const threadMatched =
    normalizedThreadId !== null &&
    filters.threadIds.some((id) => (isGoogle ? normalizeGoogleId(id, "any") : id.trim()) === normalizedThreadId);

  if (threadMatched) {
    return { matched: true, reason: "thread", normalizedThreadId };
  }

  if (!hasContentFilters) {
    return { matched: false, reason: null, normalizedThreadId };
  }

  if (filters.addresses.length > 0) {
    const participants = [event.from_addr, ...(event.to_addrs ?? []), ...(event.cc_addrs ?? [])]
      .filter((addr): addr is string => Boolean(addr && addr.trim()))
      .map((addr) => addr.trim().toLowerCase());
    const anyParticipantMatches = participants.some((participant) =>
      filters.addresses.some((pattern) => addressMatches(participant, pattern)),
    );
    if (!anyParticipantMatches) return { matched: false, reason: null, normalizedThreadId };
  }

  if (filters.fromContains.length > 0) {
    const from = (event.from_addr ?? "").toLowerCase();
    if (!filters.fromContains.some((needle) => from.includes(needle))) {
      return { matched: false, reason: null, normalizedThreadId };
    }
  }

  if (filters.subjectContains.length > 0) {
    const subject = (event.subject ?? "").toLowerCase();
    if (!filters.subjectContains.some((needle) => subject.includes(needle))) {
      return { matched: false, reason: null, normalizedThreadId };
    }
  }

  return { matched: true, reason: "filter", normalizedThreadId };
}

export function matches(watch: WatchLike, event: NewMailEvent) {
  return evaluateMatch(watch, event).matched;
}

function appendThreadLru(current: string[], threadId: string, limit = maxThreadIdsPerWatch): string[] {
  const next = [...current.filter((id) => id !== threadId), threadId];
  return next.length > limit ? next.slice(next.length - limit) : next;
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
    const result = evaluateMatch(watch, event);
    if (!result.matched) continue;
    const filters = parseWatchFilters(watch);
    if (result.normalizedThreadId) {
      if (result.reason === "filter" && filters.autoFollowThreads) {
        const nextThreads = appendThreadLru(filters.threadIds, result.normalizedThreadId, threadLimit);
        store.updateWatch(watch.id, { thread_ids: JSON.stringify(nextThreads) });
      } else if (
        result.reason === "thread" &&
        filters.threadIds[filters.threadIds.length - 1] !== result.normalizedThreadId
      ) {
        const nextThreads = appendThreadLru(filters.threadIds, result.normalizedThreadId, threadLimit);
        store.updateWatch(watch.id, { thread_ids: JSON.stringify(nextThreads) });
      }
    }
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

async function deliverOnce(store: Store, log: (line: string) => void, fetcher: typeof fetch) {
  for (const delivery of store.dueDeliveries()) {
    if (store.watchById(delivery.watch_id)?.enabled !== 1) continue;
    const attempt = delivery.attempts + 1;
    const requireAck = delivery.require_ack === 1;
    const exhaust = (reason: string) => {
      if (!store.exhaustDelivery(delivery.watch_id, delivery.event_key)) return;
      store.markWatch(delivery.watch_id, {
        last_error: `a wake was not acknowledged (${reason}); see watches.pending`,
      });
      log(`watch ${delivery.watch_id.slice(0, 8)}: wake exhausted (${reason})`);
    };
    try {
      if (requireAck && delivery.attempts >= maxAckModeAttempts) {
        exhaust(`${delivery.attempts} attempts without an ack`);
        continue;
      }
      const url = await readSecret(webhookKey(delivery.watch_id), "webhook");
      if (store.watchById(delivery.watch_id)?.enabled !== 1) continue;
      if (!url) {
        if (requireAck) exhaust("no webhook in the keychain");
        else store.finishDelivery(delivery.watch_id, delivery.event_key, { delivered: false, retryAt: null });
        continue;
      }
      const body = {
        ...JSON.parse(delivery.payload),
        eventKey: delivery.event_key,
        attempt,
        deliveryKey: `${delivery.event_key}#${attempt}`,
        requireAck,
      };
      requireT3WebhookUrl(url);
      const response = await fetcher(url, {
        redirect: "error",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      if (response.ok) {
        if (requireAck)
          store.markPostedAwaitingAck(
            delivery.watch_id,
            delivery.event_key,
            Date.now() + ackWaitDelaysMs[Math.min(attempt - 1, ackWaitDelaysMs.length - 1)]!,
          );
        else store.finishDelivery(delivery.watch_id, delivery.event_key, { delivered: true });
        const watch = store.watchById(delivery.watch_id);
        store.markWatch(delivery.watch_id, {
          wakes: (watch?.wakes ?? 0) + 1,
          last_wake_at: Date.now(),
          last_error: null,
        });
        continue;
      }
      if (webhookGoneStatuses.includes(response.status)) {
        store.markWatch(delivery.watch_id, {
          enabled: 0,
          last_error: `T3 webhook gone (HTTP ${response.status}); replace the webhook and re-enable the watch`,
        });
        if (requireAck) store.exhaustDelivery(delivery.watch_id, delivery.event_key);
        else store.finishDelivery(delivery.watch_id, delivery.event_key, { delivered: false, retryAt: null });
        log(`watch ${delivery.watch_id.slice(0, 8)} disabled: webhook gone`);
        continue;
      }
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (store.watchById(delivery.watch_id)?.enabled !== 1) continue;
      const delay = retryDelaysMs[delivery.attempts];
      const retryAt = requireAck
        ? Date.now() + (delay ?? retryDelaysMs.at(-1)!)
        : delay === undefined
          ? null
          : Date.now() + delay;
      store.finishDelivery(delivery.watch_id, delivery.event_key, { delivered: false, retryAt });
      store.markWatch(delivery.watch_id, {
        last_error: `delivery failed: ${error instanceof Error && /^HTTP [0-9]{3}$/.test(error.message) ? error.message : "transport unavailable"}`,
      });
    }
  }
}
