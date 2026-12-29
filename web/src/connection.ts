import { Access, Health, api, accessPath, healthPath } from "../../shared/access.ts";

export type Connection =
  | { status: "offline" | "unauthorized" | "unavailable" }
  | { status: "ready"; csrfToken: string };

type Send = (path: string, init: RequestInit) => Promise<Response>;

export function createConnection(
  location: Pick<Location, "hash" | "pathname" | "search">,
  history: Pick<History, "replaceState">,
  send: Send = fetch,
): () => Promise<Connection> {
  const hash = location.hash;
  if (hash) history.replaceState(null, "", location.pathname + location.search);
  const tokens = new URLSearchParams(hash.slice(1)).getAll("token");
  let token = tokens.length === 1 ? tokens[0] : undefined;
  let pending: Promise<Connection> | undefined;

  function request(path: string, entry?: string) {
    return send(path, {
      mode: "same-origin",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
      ...(entry
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: entry }) }
        : { method: "GET" }),
    });
  }

  async function check(): Promise<Connection> {
    try {
      const health = await request(api + healthPath);
      if (!health.ok || !Health.safeParse(await health.json()).success) {
        return { status: "offline" };
      }
    } catch {
      return { status: "offline" };
    }
    // 即使交换响应丢失，后续检查也只凭已有 Cookie 恢复。
    const entry = token;
    token = undefined;
    try {
      const access = await request(api + accessPath, entry);
      if (access.status === 401 || access.status === 403) return { status: "unauthorized" };
      if (access.ok) {
        const data = Access.parse(await access.json());
        return { status: "ready", csrfToken: data.csrfToken };
      }
    } catch {
      // 仅显示本地文案，网络错误和响应正文均不回显。
    }
    return { status: "unavailable" };
  }

  return () => {
    pending ??= check().finally(() => { pending = undefined; });
    return pending;
  };
}
