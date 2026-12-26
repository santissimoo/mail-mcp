import type { Account } from "./accounts";
import { readSecret, writeSecret } from "./keychain";
import type { Store } from "./store";

type Access = { token: string; expiresAt: number };
type Audience = "imap" | "api";

export class TokenManager {
  private cache = new Map<string, Access>();
  private pending = new Map<string, Promise<void>>();
  constructor(private store: Store) {}

  async accessToken(account: Account, audience: Audience): Promise<Access> {
    const key = account.id + ":" + (account.provider === "google" ? "google" : audience);
    // Both Microsoft resources share one rotating refresh token.
    for (;;) {
      const current = this.cache.get(key);
      if (current && current.expiresAt > Date.now() + 180_000) return current;
      const pending = this.pending.get(account.id);
      if (pending) {
        await pending;
        continue;
      }
      const next = this.refresh(account, audience).then((token) => {
        this.cache.set(key, token);
      });
      this.pending.set(account.id, next);
      try {
        await next;
      } finally {
        this.pending.delete(account.id);
      }
    }
  }

  private async refresh(account: Account, audience: Audience) {
    const google = account.provider === "google";
    const url = google
      ? "https://oauth2.googleapis.com/token"
      : "https://login.microsoftonline.com/common/oauth2/v2.0/token";
    const refresh = await readSecret("refresh", account.id);
    if (!refresh) throw Error("Missing grant");
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: account.clientId,
      refresh_token: refresh,
    });
    const secret = await readSecret("client-secret", account.id);
    if (secret) body.set("client_secret", secret);
    if (!google)
      body.set(
        "scope",
        "offline_access " +
          (audience === "imap"
            ? "https://outlook.office.com/IMAP.AccessAsUser.All"
            : "https://graph.microsoft.com/Mail.Read"),
      );
    const response = await fetch(url, { method: "POST", redirect: "error", body, signal: AbortSignal.timeout(20_000) });
    const data = (await response.json()) as Record<string, unknown>;
    if (!response.ok || typeof data.access_token !== "string" || !(Number(data.expires_in) > 180)) {
      if (data.error === "invalid_grant") this.store.updateAuth(account.id, { status: "needs_reauth" });
      throw Error("Unable to renew mail access");
    }
    if (typeof data.refresh_token === "string" && data.refresh_token !== refresh) {
      await writeSecret("refresh", account.id, data.refresh_token);
    }
    this.store.updateAuth(account.id, { status: "connected", last_refresh_ok_at: Date.now() });
    return { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in) * 1000 };
  }
}
