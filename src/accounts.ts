export type Account = {
  id: string;
  provider: "google" | "microsoft";
  address: string;
  clientId: string;
  label?: string;
};
export const accounts: Account[] = [];
export const accountIdPattern = /^[a-z0-9_-]{1,48}$/;

export function configure(entries: Account[]) {
  if (!Array.isArray(entries) || !entries.length) throw Error("No mailboxes configured");
  for (const a of entries) {
    if (
      !a ||
      typeof a.id !== "string" ||
      !accountIdPattern.test(a.id) ||
      accounts.some((b) => b.id === a.id) ||
      !["google", "microsoft"].includes(a.provider) ||
      typeof a.address !== "string" ||
      !/^\S+@\S+$/.test(a.address) ||
      typeof a.clientId !== "string" ||
      !a.clientId
    )
      throw Error("Invalid or repeated mailbox configuration");
    accounts.push({ id: a.id, provider: a.provider, address: a.address, clientId: a.clientId });
  }
}

export function accountById(id: string): Account {
  const a = accounts.find((a) => a.id === id);
  if (!a) throw Error("Unknown mailbox");
  return a;
}

export const imapHost = (a: Account) => (a.provider === "google" ? "imap.gmail.com" : "outlook.office365.com");
