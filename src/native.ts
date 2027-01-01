import { dlopen, suffix } from "bun:ffi";

const { symbols } = dlopen(`${import.meta.dir}/../build/mail.${suffix}`, {
  mail_call: { args: ["ptr", "usize", "ptr", "usize"], returns: "u64" },
});

export function mail<T>(op: string, data: object): T {
  const input = Buffer.from(JSON.stringify({ ...data, op }));
  let output = Buffer.allocUnsafe(Math.max(1024, input.length));
  for (;;) {
    const size = Number(symbols.mail_call(input, input.length, output, output.length));
    if (!size) throw Error("Mail core rejected request");
    if (size > output.length) {
      output = Buffer.allocUnsafe(size);
      continue;
    }
    const result = JSON.parse(output.toString("utf8", 0, size));
    if (result?.mailError) throw Error(result.mailError);
    return result;
  }
}

type MessageIdentity = {
  account: string;
  mailbox: string;
  uid: number;
  provider_id?: string | null;
  message_id?: string | null;
};

export function identify({ account, mailbox, uid, provider_id, message_id }: MessageIdentity) {
  return mail<{ ref: string; eventKey: string; column: "provider_id" | "message_id"; value: string }>(
    "identity", { event: { account, mailbox, uid, provider_id, message_id } },
  );
}
