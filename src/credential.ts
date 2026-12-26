import { writeSecret } from "./keychain";

const [kind, mailbox] = Bun.argv.slice(2);
if (
  process.stdin.isTTY ||
  !kind ||
  !["client-secret", "refresh"].includes(kind) ||
  !mailbox ||
  !/^[a-z0-9_-]{1,48}$/.test(mailbox)
) {
  throw Error("Pipe a single credential to bun src/credential.ts refresh|client-secret MAILBOX_ID");
}
const value = (await Bun.stdin.text()).trim();
if (!value || value.length > 65536 || /[\r\n]/.test(value)) throw Error("Expected a single credential");
try {
  await writeSecret(kind, mailbox, value);
} catch {
  throw Error("Could not save to the macOS Keychain");
}
