// One direct quota client shared by get_quotas, /quota and the footer.
// Concurrent requests merge; polling runs only in TUI sessions.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fetchOpenAIQuota } from "./openai.ts";
import { fetchAnthropicQuota } from "./anthropic.ts";
import { resultText, toolRenderers } from "../../shared/tool-display/index.ts";

export const FOOTER_TIMEOUT_MS = 5_000;
export const CALL_TIMEOUT_MS = 8_000;

// Normalized display data; credentials and raw provider replies never enter it.
export type Bucket = {
  label: string;
  percentRemaining: number | null; // null (or absent) for a balance-only bucket
  resetsAt?: string | null;
  status: string;
  balanceRemaining?: number | null;
  balanceUsed?: number | null;
  balanceCap?: number | null;
  balanceUnit?: "usd" | "credits" | null;
  unitsUsed?: number | null;
  unitsLimit?: number | null;
};
export type Provider = {
  id: string;
  name?: string;
  tier?: string | null;
  status?: string;
  unavailable?: string | null;
  throttledUntil?: string | null;
  quotas: Bucket[];
};
export type Feed = { generatedAt?: string; providers: Provider[]; retryAt?: number };

type Timers = Pick<typeof globalThis, "setTimeout" | "clearTimeout" | "setInterval" | "clearInterval">;

export interface ClientOptions {
  load: (signal: AbortSignal) => Promise<Feed>;
  refreshMs: () => number;
  timers?: Timers;
  now?: () => number;
}

export type QuotaClient = ReturnType<typeof createQuotaClient>;

export function createQuotaClient({ load, refreshMs, timers = globalThis, now = Date.now }: ClientOptions) {
  type Pending = { promise: Promise<Feed | null>; controller: AbortController; timer?: ReturnType<typeof setTimeout>; deadline: number };
  let feed: Feed | null | undefined; // undefined: nothing fetched since creation or the last invalidate
  let fetchedAt = -Infinity;
  let epoch = 0; // bumped by invalidate and stop, so a fetch they abort never touches the cache
  let inFlight: Pending | null = null;
  let poll: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<(feed: Feed | null | undefined) => void>();
  const cache = (next: Feed | null | undefined) => {
    feed = next;
    for (const l of listeners) l(next);
  };

  async function run(p: Pending): Promise<Feed | null> {
    const at = epoch;
    const signal = p.controller.signal;
    let abort: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      signal.throwIfAborted();
      // Bound the caller's wait even when Pi's credential refresh cannot be
      // cancelled safely. Pi still finishes and persists any rotated token.
      const json = await Promise.race([load(signal), cancelled]);
      if (!Array.isArray(json?.providers)) throw new Error("bad feed");
      if (at !== epoch || signal.aborted) return feed ?? null;
      fetchedAt = now();
      cache(json as Feed);
    } catch {
      // A failed refresh keeps the last good feed while it is still fresh.
      if (at === epoch) cache(now() - fetchedAt < refreshMs() ? feed : null);
    } finally {
      signal.removeEventListener("abort", abort!);
      timers.clearTimeout(p.timer);
      if (inFlight === p) inFlight = null;
    }
    return feed ?? null;
  }

  // Joiners extend the shared fetch's deadline to the longest caller timeout.
  function arm(p: Pending, timeoutMs: number) {
    const deadline = now() + timeoutMs;
    if (deadline <= p.deadline) return;
    p.deadline = deadline;
    timers.clearTimeout(p.timer);
    p.timer = timers.setTimeout(() => p.controller.abort(), timeoutMs);
  }

  const refresh = () => void client.get({ force: true, timeoutMs: FOOTER_TIMEOUT_MS });

  const client = {
    /** Fresh cached data, else one shared fetch. Null when fetching fails. */
    get({ force = false, timeoutMs = CALL_TIMEOUT_MS } = {}): Promise<Feed | null> {
      if (feed && (now() < (feed.retryAt ?? 0) || (!force && now() - fetchedAt < refreshMs()))) return Promise.resolve(feed);
      let p = inFlight;
      if (!p) {
        p = inFlight = { controller: new AbortController(), deadline: -Infinity } as Pending;
        arm(p, timeoutMs);
        p.promise = run(p);
      } else arm(p, timeoutMs);
      return p.promise;
    },
    start() {
      if (poll) return;
      refresh();
      poll = timers.setInterval(refresh, refreshMs());
    },
    /** Re-reads the refresh interval; a no-op unless polling. */
    retime() {
      if (!poll) return;
      timers.clearInterval(poll);
      poll = timers.setInterval(refresh, refreshMs());
    },
    /** Drops the cached feed and aborts the in-flight fetch, so the next get fetches afresh. */
    invalidate() {
      epoch++;
      timers.clearTimeout(inFlight?.timer);
      inFlight?.controller.abort();
      inFlight = null;
      fetchedAt = -Infinity;
      cache(undefined);
    },
    /** Calls `listener` with the cached feed each time a fetch settles or invalidate clears it (undefined). */
    onFeed(listener: (feed: Feed | null | undefined) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Idempotent: stops polling and aborts the in-flight fetch, which then never touches the cache. */
    stop() {
      epoch++;
      if (poll) timers.clearInterval(poll);
      poll = undefined;
      timers.clearTimeout(inFlight?.timer);
      inFlight?.controller.abort();
      inFlight = null;
    },
  };
  return client;
}

/** Separate caches and backoff per provider; one failure cannot hide another. */
export function createQuotaGroup(clients: Record<string, QuotaClient>): QuotaClient {
  const entries = Object.entries(clients);
  const feeds = new Map<string, Feed | null | undefined>();
  const listeners = new Set<(feed: Feed | null | undefined) => void>();
  let off: (() => void)[] = [];
  const merged = (): Feed | null | undefined => {
    if (entries.every(([id]) => feeds.get(id) === undefined)) return undefined;
    if (entries.every(([id]) => feeds.get(id) === null)) return null;
    return { providers: entries.flatMap(([id]) => {
      const feed = feeds.get(id);
      return feed?.providers ?? (feed === null ? [{ id, quotas: [], unavailable: "Could not fetch quotas; retry /quota refresh." }] : []);
    }) };
  };
  const subscribe = () => {
    if (off.length) return;
    off = entries.map(([id, client]) => client.onFeed((feed) => {
      feeds.set(id, feed);
      const next = merged();
      for (const listener of listeners) listener(next);
    }));
  };
  return {
    async get(options) {
      subscribe();
      await Promise.all(entries.map(async ([id, client]) => feeds.set(id, await client.get(options))));
      return merged() ?? null;
    },
    start() { subscribe(); for (const [, client] of entries) client.start(); },
    retime() { for (const [, client] of entries) client.retime(); },
    invalidate() { for (const [, client] of entries) client.invalidate(); },
    onFeed(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    stop() {
      for (const [, client] of entries) client.stop();
      off.splice(0).forEach((unsubscribe) => unsubscribe());
    },
  };
}

/** Display aliases only; credentials are always resolved under their real ids. */
export const quotaProvider = (provider: string): string | undefined => {
  if (["openai", "openai-codex", "codex"].includes(provider)) return "codex";
  if (["anthropic", "claude"].includes(provider)) return "claude";
  return undefined;
};

export const unavailableText = "Quota unavailable; use /quota refresh to retry or /login to check the account.";

export function until(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const at = new Date(iso).getTime();
  if (Number.isNaN(at)) return null;
  const min = Math.floor((at - now) / 60_000);
  if (min <= 0) return "soon";
  const d = Math.floor(min / 1440), h = Math.floor((min % 1440) / 60), m = min % 60;
  return d ? `${d}d${h ? `${h}h` : ""}` : h ? `${h}h${m ? `${m}m` : ""}` : `${m}m`;
}

const num = (n: number, digits: number) => n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: 2 });

/** "$12.34 left" or "1,234 credits left". */
const balance = (q: Bucket) => {
  const n = q.balanceRemaining;
  if (typeof n !== "number") return null;
  return `${q.balanceUnit === "credits" ? `${num(n, 0)} credits` : `$${num(n, 2)}`} left`;
};

const hasPercent = (q: Bucket) => typeof q.percentRemaining === "number";

/** "78%", or the balance when the bucket has no percentage. */
const amount = (q: Bucket) => (hasPercent(q) ? `${Math.round(q.percentRemaining!)}%` : balance(q) ?? "?");

/** Counts ("412/500"), or the balance left beside a percentage. */
const extra = (q: Bucket) =>
  typeof q.unitsUsed === "number" && q.unitsLimit ? `${q.unitsUsed}/${q.unitsLimit}` : hasPercent(q) ? balance(q) : null;

const head = (p: Provider) => `${p.id}${p.tier ? ` (${p.tier})` : ""}`;

// get_quotas output stays within ~100 tokens (the audit's char/4 estimate).
export const MAX_TOOL_CHARS = 400;

const clip = (s: string, max = MAX_TOOL_CHARS) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** Keeps whole lines while they fit in MAX_TOOL_CHARS, then says how many providers were left out. */
function fit(lines: string[]): string {
  if (lines.join("\n").length <= MAX_TOOL_CHARS) return lines.join("\n");
  const more = (n: number) => `\n+${n} more; pass provider for one`;
  const kept: string[] = [];
  for (const line of lines) {
    if ([...kept, line].join("\n").length + more(lines.length - kept.length - 1).length > MAX_TOOL_CHARS) break;
    kept.push(line);
  }
  if (!kept.length) kept.push(clip(lines[0], MAX_TOOL_CHARS - more(lines.length - 1).length));
  const left = lines.length - kept.length;
  return kept.join("\n") + (left ? more(left) : "");
}

/** One line per provider, reset times only for unhealthy buckets, within MAX_TOOL_CHARS. */
export function compact(providers: Provider[], now = Date.now()): string {
  const lines = providers
    .map((p) => {
      if (p.unavailable) return `${head(p)}: unavailable, ${p.unavailable}`;
      if (!p.quotas.length) return `${head(p)}: no data`;
      const buckets = p.quotas
        .map((q) => {
          const reset = until(q.resetsAt, now);
          const notes = [extra(q), q.status !== "healthy" && (reset ? `${q.status}, resets ${reset}` : q.status)].filter(Boolean);
          return `${q.label.toLowerCase()} ${amount(q)}${notes.length ? ` (${notes.join("; ")})` : ""}`;
        })
        .join(" · ");
      const t = until(p.throttledUntil, now);
      const throttled = p.throttledUntil ? ` [throttled${t ? ` ${t}` : ""}, last known]` : "";
      return `${head(p)}: ${buckets}${throttled}`;
    });
  return fit(lines);
}

/** Every provider and bucket with reset times and status, for /quota. */
export function full(feed: Feed, now = Date.now()): string {
  const lines: string[] = [];
  for (const p of feed.providers) {
    const state = p.unavailable ? `unavailable, ${p.unavailable}` : p.status;
    lines.push(`${p.name ?? p.id}${p.tier ? ` (${p.tier})` : ""}${state ? `: ${state}` : ""}`);
    const t = until(p.throttledUntil, now);
    if (p.throttledUntil) lines.push(`  throttled${t ? ` for ${t}` : ""}, showing last-known data`);
    for (const q of p.quotas) {
      const at = until(q.resetsAt, now);
      const parts = [hasPercent(q) ? `${amount(q)} left` : amount(q), extra(q), at && `resets in ${at}`, q.status];
      lines.push(`  ${q.label}: ${parts.filter(Boolean).join(", ")}`);
    }
  }
  return lines.join("\n");
}

type Settings = { get(key: string): unknown; onChange?(listener: (key: string) => void): () => void };

export type QuotaDeps = Partial<ClientOptions> & { fetch?: typeof fetch };

/** Registers get_quotas and /quota on one client and ties polling to the session. */
export function registerQuota(pi: ExtensionAPI, settings: Settings, deps: QuotaDeps = {}): QuotaClient {
  let registry: ExtensionContext["modelRegistry"] | undefined;
  const bind = (ctx: ExtensionContext) => { registry = ctx.modelRegistry; };
  const options = {
    refreshMs: () => (settings.get("quotaRefreshSeconds") as number) * 1000,
    timers: deps.timers,
    now: deps.now,
  };
  const client = deps.load ? createQuotaClient({ ...options, load: deps.load }) : createQuotaGroup({
    codex: createQuotaClient({ ...options, load: (signal) => fetchOpenAIQuota(registry, signal, deps.fetch, deps.now?.()) }),
    claude: createQuotaClient({ ...options, load: (signal) => fetchAnthropicQuota(registry, signal, deps.fetch, deps.now?.()) }),
  });

  pi.on("session_start", (_event, ctx) => {
    bind(ctx);
    if (ctx.mode === "tui") client.start();
  });
  pi.on("model_select", (_event, ctx) => {
    bind(ctx);
    if (ctx.mode === "tui") void client.get();
  });
  // Sections are shared across sessions (#95): unsubscribe, or every ended session leaves a listener.
  const off = settings.onChange?.((key) => {
    if (key === "quotaRefreshSeconds") client.retime();
  });
  // Also fires on session switch (reason new/resume/fork) and /reload. Idempotent.
  pi.on("session_shutdown", () => {
    client.stop();
    off?.();
  });

  pi.registerTool({
    name: "get_quotas",
    label: "Get Quotas",
    description:
      "Claude and Codex subscription quotas via Pi OAuth: percent left per window, resets when low or depleted. New OpenAI OAuth quotas are not exposed.",
    parameters: {
      type: "object",
      properties: { provider: { type: "string", description: "claude/anthropic or codex/openai-codex/openai. Omit for all." } },
    } as never,
    ...toolRenderers({
      title: "GetQuotas",
      arg: (a: { provider?: string }) => a.provider ?? "",
      result: (r, _a, _e, theme) => ({ summary: "Checked quotas", body: resultText(r).split("\n").map((l) => theme.fg("toolOutput", l)) }),
      summary: { verb: "checked", many: "quotas" },
    }),
    async execute(_id, params: { provider?: string }, _signal, _update, ctx) {
      if (ctx) bind(ctx);
      const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });
      const feed = await client.get();
      if (!feed) return text(unavailableText);
      const supplied = params.provider?.toLowerCase();
      const id = supplied && (quotaProvider(supplied) ?? supplied);
      const selected = id ? feed.providers.filter((p) => p.id.toLowerCase() === id) : feed.providers;
      if (!selected.length) return text(clip(`Unknown provider ${params.provider}; known: ${feed.providers.map((p) => p.id).join(", ")}`));
      return text(compact(selected));
    },
  });

  pi.registerCommand("quota", {
    description: "Show subscription quotas; /quota refresh fetches now",
    handler: async (args, ctx) => {
      bind(ctx);
      const feed = await client.get({ force: args.trim() === "refresh" });
      if (feed) ctx.ui.notify(full(feed), feed.providers.some((p) => p.unavailable) ? "warning" : "info");
      else ctx.ui.notify(unavailableText, "warning");
    },
  });

  return client;
}
