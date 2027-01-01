import { mail } from "./native";
import { accountById, accounts, type Account } from "./accounts";
import { GmailOps } from "./providers/gmail";
import { GraphOps } from "./providers/graph";
import type { MailOps } from "./providers/types";
import type { Store } from "./store";
import type { TokenManager } from "./tokens";

export class PolicyError extends Error {}

export function agentName(agent: string) {
  const trimmed = agent.trim().replace(/\s+/g, " ");
  if (!/^[A-Za-z][A-Za-z0-9 .-]{0,23}$/.test(trimmed))
    throw new PolicyError(
      `agent must be the bare name of the coding tool you run in, such as "Claude" or "Codex", got "${agent}".`,
    );

  return trimmed;
}

export class MailService {
  private ops = new Map<string, MailOps>();

  constructor(
    private readonly store: Store,
    private readonly tokens: TokenManager,
  ) {}

  opsFor(accountId: string) {
    const account = accountById(accountId);
    let ops = this.ops.get(account.id);
    if (!ops) {
      ops = account.provider === "google" ? new GmailOps(account, this.tokens) : new GraphOps(account, this.tokens);
      this.ops.set(account.id, ops);
    }
    return { account, ops };
  }

  connectedAccounts() {
    return accounts.map((account) => {
      const state = this.store.authState(account.id);
      return mail<Pick<Account, "id" | "address" | "label" | "provider"> & { status: typeof state.status }>("account", {
        id: account.id,
        address: account.address,
        label: account.label,
        provider: account.provider,
        status: state.status,
      });
    });
  }

  async read<T>(accountId: string, agent: string, run: (ops: MailOps) => Promise<T>) {
    const { account, ops } = this.opsFor(accountId);
    agentName(agent);
    return run(ops);
  }
}
