// Loopback HTTP API for the Executor app. Bearer token from the keychain; browser-originated requests are refused
// (Origin header present, or a Host other than the loopback literal), which blocks web pages and DNS rebinding.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { accountById } from "./accounts";
import { readSecret, writeSecret } from "./keychain";
import { ProviderHttpError } from "./providers/types";
import { MailService, PolicyError } from "./service";
import type { Store } from "./store";
import {
  ackWatch,
  createWatch,
  messageRef,
  normalizeEventThreadId,
  pendingForWatch,
  removeWatch,
  subscribeWatch,
  summarizeWatch,
  unsubscribeWatch,
  updateWatch,
  WatchConflictError,
  WatchNotFoundError,
  type AccountLiveness,
} from "./watches";

const tokenKey = "api-token";

export async function apiToken() {
  const existing = await readSecret(tokenKey, "executor");
  if (existing) return existing;
  const fresh = randomBytes(32).toString("base64url");
  await writeSecret(tokenKey, "executor", fresh);
  return fresh;
}

type Body = Record<string, any>;
type Handler = (body: Body) => Promise<unknown>;

const json = (status: number, value: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });

const clampLimit = (value: unknown, fallback = 20) => Math.max(1, Math.min(Number(value) || fallback, 100));

export function routes(
  service: MailService,
  store: Store,
  health: () => object,
  liveness: () => Map<string, AccountLiveness> = () => new Map(),
): Record<string, Handler> {
  // Keep the SQLite watch and its asynchronous Keychain updates in the same order.
  let pending = Promise.resolve();
  const changeWatch = (handler: Handler): Handler => (body) => {
    const result = pending.then(() => handler(body));
    pending = result.then(() => {}, () => {});
    return result;
  };
  return {
    "accounts.list": async () => ({ accounts: service.connectedAccounts() }),
    health: async () => health(),
    search: async (b) => ({
      messages: await service.read(b.account, b.agent, (ops) => ops.search(String(b.query ?? ""), clampLimit(b.limit))),
    }),
    unread: async (b) => ({
      messages: await service.read(b.account, b.agent, (ops) => ops.listUnread(clampLimit(b.limit))),
    }),
    "messages.read": async (b) =>
      service.read(b.account, b.agent, async (ops) => {
        const row = b.messageRef ? store.messageByRef(String(b.messageRef)) : null;
        if (b.messageRef && (!row || row.account !== b.account)) throw new PolicyError("Unknown message reference");
        const id =
          b.messageId ??
          (await ops.resolve({
            gmailMessageId: row?.provider_id ?? null,
            messageIdHeader: row?.message_id ?? b.messageIdHeader ?? null,
          }));
        if (!id)
          throw new PolicyError("message not found; pass messageId or a messageIdHeader that exists in this mailbox");
        return ops.readMessage(String(id));
      }),
    "threads.read": async (b) => service.read(b.account, b.agent, (ops) => ops.readThread(String(b.threadId))),
    "labels.list": async (b) => ({ labels: await service.read(b.account, b.agent, (ops) => ops.listLabels()) }),
    "recent.list": async (b) => {
      const account = b.account ? accountById(b.account) : null;
      return {
        messages: store.recentMessages(account?.id ?? null, clampLimit(b.limit, 30)).map((m) => {
          return {
            account: m.account,
            mailbox: m.mailbox,
            messageRef: messageRef(m),
            threadId: normalizeEventThreadId(m.account, m.thread_id),
            receivedAt: new Date(m.received_at).toISOString(),
          };
        }),
      };
    },
    "watches.list": async () => {
      const deliveries = store.deliveryCounts();
      const listening = liveness();
      return {
        watches: store.watches(false).map((watch) => summarizeWatch(watch, deliveries.get(watch.id), listening)),
      };
    },
    "watches.create": changeWatch(async (b) => createWatch(store, b as any, String(b.agent ?? ""))),
    "watches.update": changeWatch(async (b) => updateWatch(store, b as any, String(b.agent ?? ""))),
    "watches.subscribe": changeWatch(async (b) => subscribeWatch(store, b as any, String(b.agent ?? ""))),
    "watches.unsubscribe": changeWatch(async (b) => unsubscribeWatch(store, b as any, String(b.agent ?? ""))),
    "watches.delete": changeWatch(async (b) => ({ deleted: await removeWatch(store, String(b.id)) })),
    "watches.ack": async (b) => ackWatch(store, b as any, String(b.agent ?? "")),
    "watches.pending": async (b) => pendingForWatch(store, b as any, String(b.agent ?? "")),
  };
}

export async function startApi(handlers: Record<string, Handler>) {
  const bearer = Buffer.from("Bearer " + (await apiToken()));
  return Bun.serve({
    port: 4791,
    hostname: "127.0.0.1",
    development: false,
    idleTimeout: 65,
    maxRequestBodySize: 128 * 1024,
    async fetch(request) {
      const h = request.headers;
      if (h.has("origin") || h.has("sec-fetch-site") || h.get("host") !== "127.0.0.1:4791") return json(403, {});
      const auth = Buffer.from(h.get("authorization") ?? "");
      if (auth.length !== bearer.length || !timingSafeEqual(auth, bearer)) return json(401, {});
      if (request.method !== "POST") return json(405, {});
      const op = /^\/v1\/([a-z.]+)$/.exec(new URL(request.url).pathname)?.[1];
      if (!op || !Object.hasOwn(handlers, op)) return json(404, {});
      try {
        const body = await request.json();
        if (!body || typeof body !== "object" || Array.isArray(body)) return json(400, {});
        return json(200, await handlers[op]!(body));
      } catch (error) {
        if (error instanceof WatchConflictError) return json(409, { error: "watch_conflict" });
        if (error instanceof WatchNotFoundError) return json(404, { error: "unknown_watch" });
        if (error instanceof ProviderHttpError) return json(502, { error: "mail_provider", status: error.status });
        return json(400, { error: "check_input_and_mailbox_health" });
      }
    },
    error() {
      return json(500, {});
    },
  });
}
