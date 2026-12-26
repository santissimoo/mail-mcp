import { describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  extractAddresses,
  isDraftMessage,
  isIgnoredMessage,
  selectSecondaryMailbox,
  type NewMailEvent,
} from "../src/imap-watch";

const secrets = new Map<string, string>();
mock.module("../src/keychain", () => ({
  writeSecret: async (name: string, account: string, value: string) => void secrets.set(`${name}/${account}`, value),
  readSecret: async (name: string, account: string) => secrets.get(`${name}/${account}`) ?? null,
  deleteSecret: async (name: string, account: string) => secrets.delete(`${name}/${account}`),
}));

const { accountById, configure } = await import("../src/accounts");
configure(
  ["personal", "outlook", "work"].map((id) => ({
    id,
    provider: id === "outlook" ? ("microsoft" as const) : ("google" as const),
    address: id + "@example.test",
    clientId: "test",
  })),
);
const { Store } = await import("../src/store");
const {
  ackWatch,
  addressMatches,
  createWatch,
  maxAckModeAttempts,
  pendingForWatch,
  WatchConflictError,
  deliverDue,
  enqueueWakes,
  matches,
  normalizeGoogleId,
  subscribeWatch,
  summarizeWatch,
  unsubscribeWatch,
  updateWatch,
  wakePayload,
  WatchNotFoundError,
} = await import("../src/watches");

const baseEvent: NewMailEvent = {
  account: "personal",
  address: "test0@example.test",
  mailbox: "INBOX",
  uid: 7,
  message_id: "<test1@example.test>",
  provider_id: null,
  thread_id: null,
  from_addr: "test2@example.test",
  to_addrs: ["test0@example.test"],
  cc_addrs: [],
  subject: "Lunch",
  received_at: 0,
  seen_at: 0,
};

describe("webhook delivery", () => {
  test("delivers once, keeps the URL out of the store, and retries on failure", async () => {
    const store = new Store(":memory:");
    const watch = await createWatch(
      store,
      {
        t3Thread: "thread-1",
        webhookUrl: "https://relay.t3.codes/hooks/secret-token",
        accounts: ["personal"],
        matchAll: true,
        requireAck: false,
      },
      "Claude",
    );
    expect(JSON.stringify(store.watches())).not.toContain("secret-token");
    expect(JSON.stringify(watch)).not.toContain("secret-token");

    expect(enqueueWakes(store, baseEvent)).toBe(1);
    expect(enqueueWakes(store, baseEvent)).toBe(1);
    const calls: string[] = [];
    let status = 500;
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push(`${url} ${JSON.parse(String(init.body)).deliveryKey}`);
      return new Response("", { status });
    }) as unknown as typeof fetch;

    await deliverDue(store, () => undefined, fetcher);
    expect(calls).toHaveLength(1);
    expect(store.watches()[0]!.last_error).toContain("HTTP 500");

    store.db.query("UPDATE deliveries SET next_attempt_at = 0").run();
    status = 200;
    await deliverDue(store, () => undefined, fetcher);
    expect(calls[1]).toContain("#2");
    expect(store.watches()[0]!.wakes).toBe(1);

    await deliverDue(store, () => undefined, fetcher);
    expect(calls).toHaveLength(2);
    expect(watch.accounts).toEqual(["personal"]);
    expect(watch.autoFollowThreads).toBe(false);
    expect(watch.ignoreSelf).toBe(true);
  });

  test("a gone webhook disables the watch", async () => {
    const store = new Store(":memory:");
    await createWatch(
      store,
      { t3Thread: "thread-2", webhookUrl: "https://relay.t3.codes/hooks/gone", accounts: ["personal"], matchAll: true },
      "Claude",
    );
    enqueueWakes(store, baseEvent);
    await deliverDue(
      store,
      () => undefined,
      (async () => new Response("", { status: 410 })) as unknown as typeof fetch,
    );
    expect(store.watches(false)[0]!.enabled).toBe(0);
  });
});

describe("threadId normalization and matching", () => {
  test("normalizes Google decimal X-GM-THRID and hex threadId identically, preserves Microsoft conversationId", () => {
    expect(normalizeGoogleId("1926659863286666872", "imap")).toBe("1abcdef012345678");
    expect(normalizeGoogleId("1926659863286666872", "any")).toBe("1abcdef012345678");
    expect(normalizeGoogleId(BigInt("0x1abcdef000000017").toString(10), "any")).toBe("1abcdef000000017");
    expect(normalizeGoogleId("1ABCDEF012345678", "any")).toBe("1abcdef012345678");
    // 16-char all-digit Gmail hex ID stays hex rather than being mis-converted as decimal
    expect(normalizeGoogleId("1920123456789012", "any")).toBe("1920123456789012");
    // Microsoft base64 conversationId stays exact case-sensitive string
    expect(normalizeGoogleId("U2FtcGxlIElkZW50aWZpZXI=", "any")).toBe("U2FtcGxlIElkZW50aWZpZXI=");
  });

  test("matches Gmail threads across hex and decimal inputs and emits canonical hex in payload", async () => {
    const store = new Store(":memory:");
    const hexWatch = await createWatch(
      store,
      {
        t3Thread: "t1",
        label: "Vendor",
        webhookUrl: "https://relay.t3.codes/hooks/h1",
        accounts: ["personal"],
        threadIds: ["1abcdef012345678"],
      },
      "Claude",
    );
    const decWatch = await createWatch(
      store,
      {
        t3Thread: "t2",
        webhookUrl: "https://relay.t3.codes/hooks/h2",
        accounts: ["personal"],
        threadIds: ["1926659863286666872"],
      },
      "Claude",
    );
    expect(hexWatch.threadIds).toEqual(["1abcdef012345678"]);
    expect(decWatch.threadIds).toEqual(["1abcdef012345678"]);

    const decimalEvent: NewMailEvent = { ...baseEvent, thread_id: "1926659863286666872" };
    const hexEvent: NewMailEvent = { ...baseEvent, thread_id: "1abcdef012345678" };
    expect(matches(store.watchById(hexWatch.id)!, decimalEvent)).toBe(true);
    expect(matches(store.watchById(decWatch.id)!, hexEvent)).toBe(true);

    const payload = wakePayload(decimalEvent, store.watchById(hexWatch.id)!) as Record<string, unknown>;
    expect(payload.threadId).toBe("1abcdef012345678");
    expect(payload.watchId).toBe(hexWatch.id);
    expect(payload.label).toBe("Vendor");
    expect(payload.mailbox).toBe("INBOX");
    expect(payload.isFromSelf).toBe(false);
  });

  test("matches Microsoft conversationId with exact case sensitivity", async () => {
    const store = new Store(":memory:");
    const msWatch = await createWatch(
      store,
      {
        t3Thread: "t-ms",
        webhookUrl: "https://relay.t3.codes/hooks/ms",
        accounts: ["outlook"],
        threadIds: ["U2FtcGxlIElkZW50aWZpZXI="],
      },
      "Claude",
    );
    expect(msWatch.threadIds).toEqual(["U2FtcGxlIElkZW50aWZpZXI="]);
    const msEvent: NewMailEvent = {
      ...baseEvent,
      account: "outlook",
      address: "test0@example.test",
      thread_id: "U2FtcGxlIElkZW50aWZpZXI=",
    };
    expect(matches(store.watchById(msWatch.id)!, msEvent)).toBe(true);
    expect(matches(store.watchById(msWatch.id)!, { ...msEvent, thread_id: "u2ftcgxliElkZW50aWZpZXI=" })).toBe(false);
  });
});

describe("rich address, to/cc, autoFollowThreads, and ignoreSelf matching", () => {
  test("matches exact emails, @domain, and bare domain/substring across from, to, and cc", async () => {
    expect(addressMatches("test3@vendor.test", "test3@vendor.test")).toBe(true);
    expect(addressMatches("test4@vendor.test", "test3@vendor.test")).toBe(false);
    expect(addressMatches("test3@vendor.test", "@vendor.test")).toBe(true);
    expect(addressMatches("test3@example.test", "@vendor.test")).toBe(false);
    expect(addressMatches("test5@second.test", "second.test")).toBe(true);

    const store = new Store(":memory:");
    const watch = await createWatch(
      store,
      {
        t3Thread: "t-vendor",
        label: "Vendor",
        webhookUrl: "https://relay.t3.codes/hooks/vendor",
        accounts: ["personal"],
        addresses: ["test3@vendor.test", "@second.test", "third.test"],
      },
      "Claude",
    );
    const row = store.watchById(watch.id)!;

    // Matches via `from`
    expect(matches(row, { ...baseEvent, from_addr: "test3@vendor.test" })).toBe(true);
    // Matches via `to`
    expect(
      matches(row, {
        ...baseEvent,
        from_addr: "test6@example.test",
        to_addrs: ["test0@example.test", "test5@second.test"],
      }),
    ).toBe(true);
    // Matches via `cc`
    expect(
      matches(row, {
        ...baseEvent,
        from_addr: "test6@example.test",
        to_addrs: ["test0@example.test"],
        cc_addrs: ["test7@sub.third.test"],
      }),
    ).toBe(true);
    // Does not match unrelated participants
    expect(
      matches(row, {
        ...baseEvent,
        from_addr: "test6@example.test",
        to_addrs: ["test0@example.test"],
        cc_addrs: ["test8@example.test"],
      }),
    ).toBe(false);
  });

  test("autoFollowThreads persists matched threadId and wakes on unrelated sender reply in the same thread", async () => {
    const store = new Store(":memory:");
    const watch = await createWatch(
      store,
      {
        t3Thread: "t-follow",
        label: "Vendor",
        webhookUrl: "https://relay.t3.codes/hooks/follow",
        accounts: ["personal"],
        addresses: ["@vendor.test"],
      },
      "Claude",
    );
    expect(watch.autoFollowThreads).toBe(true);
    expect(watch.threadIds).toEqual([]);

    // First message matches by address and auto-follows the thread
    const first: NewMailEvent = {
      ...baseEvent,
      uid: 101,
      provider_id: "1234567890123456701",
      thread_id: "1926659863286666872",
      from_addr: "test3@vendor.test",
      subject: "ERP kickoff",
    };
    expect(enqueueWakes(store, first)).toBe(1);
    expect(summarizeWatch(store.watchById(watch.id)!).threadIds).toEqual(["1abcdef012345678"]);

    // Subsequent reply from a brand-new external vendor on the same thread (different subject, no vendor in from/to/cc)
    const replyFromNewVendor: NewMailEvent = {
      ...baseEvent,
      uid: 102,
      provider_id: "1234567890123456702",
      thread_id: "1abcdef012345678",
      from_addr: "test9@example.test",
      to_addrs: ["test0@example.test"],
      cc_addrs: [],
      subject: "Completely changed subject",
    };
    expect(enqueueWakes(store, replyFromNewVendor)).toBe(1);
    expect(store.dueDeliveries()).toHaveLength(2);
  });

  test("autoFollowThreads respects opt-out and LRU-trims when exceeding cap", async () => {
    const store = new Store(":memory:");
    const noFollow = await createWatch(
      store,
      {
        t3Thread: "t-nf",
        webhookUrl: "https://relay.t3.codes/hooks/nf",
        accounts: ["personal"],
        addresses: ["@vendor.test"],
        autoFollowThreads: false,
      },
      "Claude",
    );
    expect(noFollow.autoFollowThreads).toBe(false);
    enqueueWakes(store, {
      ...baseEvent,
      uid: 1,
      provider_id: "1001",
      thread_id: "1abcdef000000001",
      from_addr: "test10@vendor.test",
    });
    expect(summarizeWatch(store.watchById(noFollow.id)!).threadIds).toEqual([]);

    const lruWatch = await createWatch(
      store,
      {
        t3Thread: "t-lru",
        webhookUrl: "https://relay.t3.codes/hooks/lru",
        accounts: ["personal"],
        addresses: ["@vendor.test"],
      },
      "Claude",
    );
    // Pass small cap (3) to test LRU eviction
    enqueueWakes(
      store,
      { ...baseEvent, uid: 10, provider_id: "2010", thread_id: "1abcdef000000001", from_addr: "test10@vendor.test" },
      3,
    );
    enqueueWakes(
      store,
      { ...baseEvent, uid: 11, provider_id: "2011", thread_id: "1abcdef000000002", from_addr: "test10@vendor.test" },
      3,
    );
    enqueueWakes(
      store,
      { ...baseEvent, uid: 12, provider_id: "2012", thread_id: "1abcdef000000003", from_addr: "test10@vendor.test" },
      3,
    );
    // Touch thread 1 so thread 2 becomes least recently used
    enqueueWakes(
      store,
      { ...baseEvent, uid: 13, provider_id: "2013", thread_id: "1abcdef000000001", from_addr: "test11@example.test" },
      3,
    );
    // Adding thread 4 evicts thread 2, keeping [3, 1, 4]
    enqueueWakes(
      store,
      { ...baseEvent, uid: 14, provider_id: "2014", thread_id: "1abcdef000000004", from_addr: "test10@vendor.test" },
      3,
    );
    expect(summarizeWatch(store.watchById(lruWatch.id)!).threadIds).toEqual([
      "1abcdef000000003",
      "1abcdef000000001",
      "1abcdef000000004",
    ]);
  });

  test("ignoreSelf suppresses self-sent mail by default and wakes when ignoreSelf is false", async () => {
    const store = new Store(":memory:");
    const defaultWatch = await createWatch(
      store,
      {
        t3Thread: "t-self1",
        webhookUrl: "https://relay.t3.codes/hooks/s1",
        accounts: ["personal"],
        addresses: ["@vendor.test"],
      },
      "Claude",
    );
    const trackSelfWatch = await createWatch(
      store,
      {
        t3Thread: "t-self2",
        webhookUrl: "https://relay.t3.codes/hooks/s2",
        accounts: ["personal"],
        addresses: ["@vendor.test"],
        ignoreSelf: false,
      },
      "Claude",
    );

    const sentEvent: NewMailEvent = {
      ...baseEvent,
      mailbox: "[Gmail]/All Mail",
      uid: 50,
      provider_id: "99001",
      thread_id: "1abcdef0000000ff",
      from_addr: "test0@example.test",
      to_addrs: ["test3@vendor.test"],
      subject: "Following up",
    };

    expect(matches(store.watchById(defaultWatch.id)!, sentEvent)).toBe(false);
    expect(matches(store.watchById(trackSelfWatch.id)!, sentEvent)).toBe(true);
    expect(enqueueWakes(store, sentEvent)).toBe(1);

    const payload = JSON.parse(store.dueDeliveries()[0]!.payload) as Record<string, unknown>;
    expect(payload.isFromSelf).toBe(true);
    expect(payload.mailbox).toBe("[Gmail]/All Mail");
  });
});

describe("dynamic subscription management", () => {
  test("subscribe, unsubscribe, and update mutate filters atomically without touching keychain webhookUrl", async () => {
    const store = new Store(":memory:");
    const created = await createWatch(
      store,
      {
        t3Thread: "t-dyn",
        label: "Vendor",
        webhookUrl: "https://relay.t3.codes/hooks/keep-me-intact",
        accounts: ["personal"],
        addresses: ["test3@vendor.test"],
        fromContains: ["vendor.test"],
      },
      "Claude",
    );

    const sub = subscribeWatch(
      store,
      {
        id: created.id,
        addresses: ["test5@second.test", "test3@vendor.test"],
        threadIds: ["1926659863286666872", "1abcdef000000018"],
        subjectContains: "ERP",
      },
      "Claude",
    );
    expect(sub.addresses).toEqual(["test3@vendor.test", "test5@second.test"]);
    expect(sub.threadIds).toEqual(["1abcdef012345678", "1abcdef000000018"]);
    expect(sub.subjectContains).toEqual(["erp"]);

    // Unsubscribe using hex or decimal removes normalized match
    const unsub = unsubscribeWatch(
      store,
      {
        id: created.id,
        addresses: ["test3@vendor.test"],
        threadIds: ["1abcdef012345678"],
        fromContains: ["vendor.test"],
      },
      "Claude",
    );
    expect(unsub.addresses).toEqual(["test5@second.test"]);
    expect(unsub.threadIds).toEqual(["1abcdef000000018"]);
    expect(unsub.fromContains).toEqual([]);

    // Update label, enabled, ignoreSelf, autoFollowThreads without touching webhookUrl
    const updated = updateWatch(
      store,
      { id: created.id, label: "Vendor-v2", enabled: false, ignoreSelf: false, autoFollowThreads: false },
      "Claude",
    );
    expect(updated.label).toBe("Vendor-v2");
    expect(updated.enabled).toBe(false);
    expect(updated.ignoreSelf).toBe(false);
    expect(updated.autoFollowThreads).toBe(false);
    expect(secrets.get(`watch.${created.id}/webhook`)).toBe("https://relay.t3.codes/hooks/keep-me-intact");
    expect(JSON.stringify(updated)).not.toContain("keep-me-intact");

    // Unknown watch throws WatchNotFoundError
    expect(() => updateWatch(store, { id: "does-not-exist", label: "x" }, "Claude")).toThrow(WatchNotFoundError);
    expect(() => subscribeWatch(store, { id: "does-not-exist", addresses: ["test10@example.test"] }, "Claude")).toThrow(
      WatchNotFoundError,
    );
  });

  test("migrates legacy watches table without losing existing rows or filters", () => {
    const tmpPath = `/tmp/mail-mcp-migration-test-${crypto.randomUUID()}.sqlite`;
    try {
      const legacy = new Database(tmpPath, { create: true });
      legacy.exec(`
        CREATE TABLE watches (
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
        INSERT INTO watches (id, t3_thread, accounts, from_filter, subject_filter, created_at, wakes, enabled)
        VALUES ('legacy-1', 't3-thread://example', '["work"]', 'vendor.test', NULL, 1700000000000, 6, 1);
      `);
      legacy.close();

      const store = new Store(tmpPath);
      const rows = store.watches(false);
      expect(rows).toHaveLength(1);
      const summary = summarizeWatch(rows[0]!);
      expect(summary.id).toBe("legacy-1");
      expect(summary.fromContains).toEqual(["vendor.test"]);
      expect(summary.addresses).toEqual([]);
      expect(summary.threadIds).toEqual([]);
      expect(summary.autoFollowThreads).toBe(true);
      expect(summary.ignoreSelf).toBe(true);
      expect(summary.wakes).toBe(6);

      // Legacy watch still matches incoming mail and auto-follows its thread
      const workEvent: NewMailEvent = {
        ...baseEvent,
        account: "work",
        address: "test12@example.test",
        provider_id: "9001",
        thread_id: "1926659863286666872",
        from_addr: "test3@vendor.test",
        subject: "Update",
      };
      expect(enqueueWakes(store, workEvent)).toBe(1);
      expect(summarizeWatch(store.watchById("legacy-1")!).threadIds).toEqual(["1abcdef012345678"]);
      store.db.close();
    } finally {
      Bun.spawnSync(["rm", "-f", tmpPath, `${tmpPath}-wal`, `${tmpPath}-shm`]);
    }
  });
});

describe("cross-mailbox dedupe, address extraction, and draft exclusion", () => {
  test("deduplicates same provider_id across INBOX and [Gmail]/All Mail in store and delivery queue", async () => {
    const store = new Store(":memory:");
    await createWatch(
      store,
      { t3Thread: "t-dedupe", webhookUrl: "https://relay.t3.codes/hooks/d", accounts: ["personal"], matchAll: true },
      "Claude",
    );

    const inboxCopy: NewMailEvent = {
      ...baseEvent,
      mailbox: "INBOX",
      uid: 300,
      provider_id: "1234567890123456724",
      thread_id: "1abcdef000000017",
      to_addrs: ["test0@example.test"],
      cc_addrs: ["test13@example.test"],
    };
    const allMailCopy: NewMailEvent = {
      ...inboxCopy,
      mailbox: "[Gmail]/All Mail",
      uid: 91234,
    };

    expect(store.recordMessage(inboxCopy)).toBe(true);
    // Second mailbox sees the same provider_id: stored for messageRef lookup, but NOT fresh
    expect(store.recordMessage(allMailCopy)).toBe(false);
    expect(store.messageByRef("personal:[Gmail]/All Mail:91234")?.provider_id).toBe("1234567890123456724");
    expect(store.messageByRef("personal:INBOX:300")).not.toHaveProperty("cc_addrs");

    // Even if both events reach enqueueWakes directly, deliveries dedupes by provider_id
    enqueueWakes(store, inboxCopy);
    enqueueWakes(store, allMailCopy);
    expect(store.dueDeliveries()).toHaveLength(1);
  });

  test("excludes drafts, deleted, trash, and spam messages", () => {
    expect(isDraftMessage("[Gmail]/Drafts")).toBe(true);
    expect(isDraftMessage("[Gmail]/All Mail", new Set(["\\Draft"]))).toBe(true);
    expect(isDraftMessage("[Gmail]/All Mail", new Set(["\\Seen"]), new Set(["\\Draft"]))).toBe(true);
    expect(isDraftMessage("[Gmail]/All Mail", new Set(["\\Seen"]), new Set(["\\Sent"]))).toBe(false);

    expect(isIgnoredMessage("[Gmail]/All Mail", new Set(["\\Deleted"]))).toBe(true);
    expect(isIgnoredMessage("[Gmail]/All Mail", new Set(), new Set(["\\Trash"]))).toBe(true);
    expect(isIgnoredMessage("[Gmail]/All Mail", new Set(), new Set(["\\Junk"]))).toBe(true);
    expect(isIgnoredMessage("[Gmail]/All Mail", new Set(["\\Seen"]), new Set(["\\Inbox"]))).toBe(false);
  });

  test("extracts normalized unique addresses and selects [Gmail]/All Mail or Sent", () => {
    expect(
      extractAddresses([
        { name: "Will", address: "test3@vendor.test" },
        { name: "Dup", address: " test3@vendor.test " },
        { name: "Empty" },
      ]),
    ).toEqual(["test3@vendor.test"]);

    expect(
      selectSecondaryMailbox(accountById("personal"), [
        { path: "INBOX", flags: new Set() },
        { path: "[Gmail]", flags: new Set(["\\Noselect"]) },
        { path: "[Gmail]/All Mail", specialUse: "\\All", flags: new Set(["\\All"]) },
        { path: "[Gmail]/Sent Mail", specialUse: "\\Sent", flags: new Set(["\\Sent"]) },
      ]),
    ).toBe("[Gmail]/All Mail");

    expect(
      selectSecondaryMailbox(accountById("outlook"), [
        { path: "INBOX", flags: new Set() },
        { path: "Sent Items", specialUse: "\\Sent", flags: new Set(["\\Sent"]) },
      ]),
    ).toBe("Sent Items");
  });
});

describe("watcher create retries, atomic record, and acknowledged delivery", () => {
  const hook = "https://relay.t3.codes/hooks/ack-token";
  const deliveryRow = (store: InstanceType<typeof Store>) =>
    store.db
      .query<{ state: string; attempts: number; delivered_at: number | null; acked_at: number | null }, []>(
        "SELECT state, attempts, delivered_at, acked_at FROM deliveries",
      )
      .get()!;

  test("concurrent retries of one create make one watcher; a reused key with other filters is refused", async () => {
    const store = new Store(":memory:");
    const input = {
      t3Thread: "thread-retry",
      webhookUrl: hook,
      accounts: ["personal"],
      subjectContains: "first",
      idempotencyKey: "setup-1",
    };
    const [first, second] = await Promise.all([
      createWatch(store, input, "Claude"),
      createWatch(store, input, "Claude"),
    ]);
    expect(first.id).toBe(second.id);
    expect([first.created, second.created].sort()).toEqual([false, true]);
    expect(store.watches(false)).toHaveLength(1);

    await expect(createWatch(store, { ...input, subjectContains: "other" }, "Claude")).rejects.toThrow(
      WatchConflictError,
    );

    const unkeyed = await createWatch(
      store,
      { t3Thread: "thread-retry", webhookUrl: hook, accounts: ["work"], matchAll: true },
      "Claude",
    );
    expect(
      (
        await createWatch(
          store,
          { t3Thread: "thread-retry", webhookUrl: hook, accounts: ["work"], matchAll: true },
          "Claude",
        )
      ).id,
    ).toBe(unkeyed.id);
    expect(
      (
        await createWatch(
          store,
          { t3Thread: "thread-retry", webhookUrl: hook, accounts: ["work"], subjectContains: "invoice" },
          "Claude",
        )
      ).id,
    ).not.toBe(unkeyed.id);
    expect(store.watches(false)).toHaveLength(3);
  });

  test("a throw while queueing wakes rolls back the message row, so catch-up announces it again", async () => {
    const store = new Store(":memory:");
    await createWatch(
      store,
      { t3Thread: "thread-atomic", webhookUrl: hook, accounts: ["personal"], matchAll: true },
      "Claude",
    );
    const event = { ...baseEvent, uid: 900 };
    expect(() =>
      store.recordMessage(event, () => {
        enqueueWakes(store, event);
        throw new Error("crash between record and enqueue");
      }),
    ).toThrow("crash between record and enqueue");
    expect(store.messageByRef("personal:INBOX:900")).toBeNull();
    expect(store.dueDeliveries()).toHaveLength(0);

    expect(store.recordMessage(event, () => void enqueueWakes(store, event))).toBe(true);
    expect(store.dueDeliveries()).toHaveLength(1);
  });

  test("ack mode keeps a 2xx wake open, re-posts it until acked, and exhausts it after the cap", async () => {
    const store = new Store(":memory:");
    const watch = await createWatch(
      store,
      { t3Thread: "thread-ack", webhookUrl: hook, accounts: ["personal"], matchAll: true, requireAck: true },
      "Claude",
    );
    const bodies: Record<string, unknown>[] = [];
    let status = 200;
    const fetcher = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response("", { status });
    }) as unknown as typeof fetch;

    enqueueWakes(store, baseEvent);
    await deliverDue(store, () => undefined, fetcher);
    expect(deliveryRow(store)).toMatchObject({ state: "awaiting_ack", attempts: 1, delivered_at: null });
    const eventKey = bodies[0]!.eventKey as string;
    expect(bodies[0]).toMatchObject({ requireAck: true, attempt: 1, deliveryKey: `${eventKey}#1`, watchId: watch.id });

    await deliverDue(store, () => undefined, fetcher);
    expect(bodies).toHaveLength(1);

    store.db.query("UPDATE deliveries SET next_attempt_at = 0").run();
    status = 500;
    await deliverDue(store, () => undefined, fetcher);
    store.db.query("UPDATE deliveries SET next_attempt_at = 0").run();
    status = 200;
    await deliverDue(store, () => undefined, fetcher);
    expect(bodies.map((body) => body.deliveryKey)).toEqual([`${eventKey}#1`, `${eventKey}#2`, `${eventKey}#3`]);
    expect(new Set(bodies.map((body) => body.eventKey))).toEqual(new Set([eventKey]));

    expect(() => ackWatch(store, { id: watch.id, keys: [eventKey] }, "Codex")).not.toThrow();
    expect(ackWatch(store, { t3Thread: "thread-ack", keys: [eventKey, "personal:INBOX:404"] }, "Claude")).toEqual({
      acked: [],
      alreadyAcked: [eventKey],
      unknown: ["personal:INBOX:404"],
    });
    expect(deliveryRow(store).state).toBe("delivered");
    store.db.query("UPDATE deliveries SET next_attempt_at = 0").run();
    await deliverDue(store, () => undefined, fetcher);
    expect(bodies).toHaveLength(3);

    store.db.query("DELETE FROM deliveries").run();
    enqueueWakes(store, { ...baseEvent, uid: 8, message_id: "<test14@example.test>" });
    store.db.query("UPDATE deliveries SET attempts = ?, next_attempt_at = 0").run(maxAckModeAttempts);
    await deliverDue(store, () => undefined, fetcher);
    expect(bodies).toHaveLength(3);
    expect(deliveryRow(store).state).toBe("exhausted");
    expect(store.watchById(watch.id)!.last_error).toContain("not acknowledged");
    const pending = pendingForWatch(store, { id: watch.id }, "Claude");
    expect(pending.events).toEqual([expect.objectContaining({ state: "exhausted", nextAttemptAt: null })]);
    expect(JSON.stringify(pending)).not.toContain("Lunch");
    expect(ackWatch(store, { id: watch.id, keys: [pending.events[0]!.eventKey] }, "Claude").acked).toHaveLength(1);
  });

  test("an ack that lands while a post is in flight is not reopened by that post", async () => {
    const store = new Store(":memory:");
    const watch = await createWatch(
      store,
      { t3Thread: "thread-race", webhookUrl: hook, accounts: ["personal"], matchAll: true, requireAck: true },
      "Claude",
    );
    let release!: () => void;
    const posted = new Promise<void>((resolve) => (release = resolve));
    let eventKey = "";
    const fetcher = (async (_url: string, init: RequestInit) => {
      eventKey = JSON.parse(String(init.body)).eventKey;
      await posted;
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;

    enqueueWakes(store, baseEvent);
    const delivering = deliverDue(store, () => undefined, fetcher);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ackWatch(store, { id: watch.id, keys: [eventKey] }, "Claude").acked).toEqual([eventKey]);
    release();
    await delivering;
    expect(deliveryRow(store)).toMatchObject({ state: "delivered" });
  });
});
