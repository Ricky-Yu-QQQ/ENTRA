import { WebSocket } from "undici";
import { z } from "zod";
import { ConnectorRepositorySchema } from "@entra/contracts";

const event = z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/u),
  data: z.object({ repository: z.object({ full_name: ConnectorRepositorySchema }).passthrough() }).passthrough() });
type Receive = (account: string, data: unknown, digest: string) => void;
type Open = (url: string, token: string) => Pick<WebSocket, "close" | "onopen" | "onmessage" | "onerror" | "onclose">;

export class GitHubStreams {
  private readonly live = new Map<string, AbortController>();

  constructor(private readonly origin: string, private readonly token: (id: string) => Promise<string>,
    private readonly receive: Receive, private readonly open: Open = (url, token) =>
      new WebSocket(url, { headers: { Authorization: "Bearer " + token } })) {}

  sync(routes: { connectionId: string; repositories: string[] }[]) {
    const wanted = new Set<string>();
    for (const { connectionId, repositories } of routes) for (const repo of repositories) {
      const key = connectionId + ":" + repo;
      wanted.add(key);
      if (this.live.has(key)) continue;
      const controller = new AbortController();
      this.live.set(key, controller);
      void this.subscribe(connectionId, repo, controller.signal);
    }
    for (const [key, controller] of this.live) if (!wanted.has(key)) {
      this.live.delete(key);
      controller.abort();
    }
  }

  private async subscribe(id: string, repo: string, signal: AbortSignal, failures = 0) {
    let socket: ReturnType<Open> | undefined;
    let timer: NodeJS.Timeout;
    let done = false;
    const end = (renew = false) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", stop);
      clearTimeout(timer);
      socket?.close();
      if (signal.aborted) return;
      const wait = renew ? 0 : Math.min(120000, 2000 * 2 ** Math.min(failures, 6)) + Math.random() * 1000;
      const retry = setTimeout(() => {
        signal.removeEventListener("abort", cancel);
        void this.subscribe(id, repo, signal, renew ? 0 : failures + 1);
      }, wait).unref();
      const cancel = () => clearTimeout(retry);
      signal.addEventListener("abort", cancel, { once: true });
    };
    const stop = () => end();
    signal.addEventListener("abort", stop, { once: true });
    try {
      const token = await this.token(id);
      if (signal.aborted) return;
      const url = new URL("/github/stream", this.origin);
      url.protocol = "wss:";
      url.searchParams.set("repository", repo);
      socket = this.open(url.href, token);
      timer = setTimeout(stop, 30_000).unref();
      socket.onopen = () => {
        if (done) return;
        failures = 0;
        clearTimeout(timer);
        timer = setTimeout(() => end(true), 9 * 60_000).unref();
      };
      socket.onmessage = message => {
        if (done || signal.aborted || typeof message.data !== "string" || message.data.length > 3 * 1024 * 1024) return;
        try {
          const envelope = event.parse(JSON.parse(message.data));
          if (envelope.data.repository.full_name === repo) this.receive(id, envelope.data, envelope.digest);
        } catch { /* Never log untrusted repository data. */ }
      };
      socket.onerror = stop;
      socket.onclose = stop;
    } catch { stop(); }
  }
}
