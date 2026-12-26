import { createHash } from "node:crypto";
import { accounts, configure } from "./accounts";
import { routes, startApi } from "./api";
import { MailboxWatcher } from "./imap-watch";
import { MailService } from "./service";
import { Store } from "./store";
import { TokenManager } from "./tokens";
import { backfillCreateFingerprints, deliverDue, enqueueWakes, validateStoredWatches } from "./watches";
import { chmodSync, mkdirSync } from "node:fs";

if (!process.env.HOME) throw Error("HOME is required");
process.umask(0o077);
const path = process.env.HOME + "/.local/share/mail-mcp";
mkdirSync(path, { recursive: true, mode: 0o700 });
chmodSync(path, 0o700);
configure(await Bun.file(path + "/accounts.json").json());
const store = new Store();
// Existing watch filters and OAuth grants must never follow an ID to a different mailbox.
function identity(address: string, provider: string) {
  return createHash("sha256")
    .update(JSON.stringify([provider, address]))
    .digest("hex");
}
store.db.transaction(() => {
  store.db.exec("CREATE TABLE IF NOT EXISTS mailbox_ids (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL)");
  const insert = store.db.query("INSERT OR IGNORE INTO mailbox_ids (id, fingerprint) VALUES (?, ?)");
  if (store.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='identities'").get()) {
    const legacy = store.db
      .query<{ id: string; provider: string; address: string }, []>("SELECT * FROM identities")
      .all();
    for (const row of legacy) insert.run(row.id, identity(row.address, row.provider));
    store.db.exec("DROP TABLE identities");
  }
  for (const account of accounts) {
    const fingerprint = identity(account.address, account.provider);
    insert.run(account.id, fingerprint);
    if (!store.db.query("SELECT 1 FROM mailbox_ids WHERE id=? AND fingerprint=?").get(account.id, fingerprint))
      throw Error("Mailbox identity changed. Configure this mailbox under a new ID.");
  }
})();
validateStoredWatches(store);
backfillCreateFingerprints(store);
const tokens = new TokenManager(store);
const service = new MailService(store, tokens);
function flush() {
  void deliverDue(store, () => {}).catch(() => console.error("Queue processing failed"));
}
const watchers = accounts.map(
  (account) =>
    new MailboxWatcher(
      account,
      store,
      tokens,
      {
        enqueue: (event) => enqueueWakes(store, event),
        afterCommit: (_, count) => {
          if (count) flush();
        },
      },
      () => {},
    ),
);
await startApi(
  routes(
    service,
    store,
    () => ({ mailboxes: watchers.map((w) => w.status) }),
    () => new Map(watchers.map((w) => [w.account.id, w.status])),
  ),
);
for (const watcher of watchers) watcher.start();
flush();
setInterval(flush, 30_000);
function prune() {
  const month = 30 * 86_400_000;
  store.pruneMessages(month);
  store.pruneDeliveries(month);
}
prune();
setInterval(prune, 86_400_000);
console.log("Mail MCP listening on 127.0.0.1:4791");
