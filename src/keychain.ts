const key = (name: string, account: string) => ({ service: "io.github.santissimoo.mail-mcp." + name, name: account });
export const readSecret = (name: string, account: string) => Bun.secrets.get(key(name, account));
export const writeSecret = (name: string, account: string, value: string) =>
  Bun.secrets.set({ ...key(name, account), value });
export const deleteSecret = (name: string, account: string) => Bun.secrets.delete(key(name, account));

const daemonKey = ["api-token", "executor"] as const;
export const readDaemonToken = () => readSecret(...daemonKey);
export const writeDaemonToken = (token: string) => writeSecret(...daemonKey, token);
