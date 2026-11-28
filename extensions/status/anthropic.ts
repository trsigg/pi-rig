// Read-only subscription usage; Pi resolves and refreshes OAuth credentials.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Bucket, Feed } from "./quota.ts";

export const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
type Registry = ExtensionContext["modelRegistry"];
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const unavailable = (reason: string): Feed => ({ providers: [{ id: "claude", name: "Claude", unavailable: reason, quotas: [] }] });

/** Keep only known display windows, never the raw account response. */
export function parseAnthropicQuota(value: unknown, now = Date.now()): Feed {
  if (!object(value)) throw new Error("Invalid quota response");
  const quotas: Bucket[] = [];
  for (const [key, label] of [["five_hour", "5h"], ["seven_day", "7d"], ["seven_day_sonnet", "7d Sonnet"], ["seven_day_opus", "7d Opus"]]) {
    const w = value[key];
    if (w == null) continue;
    if (!object(w) || !finite(w.utilization) || w.utilization < 0 || w.utilization > 100) throw new Error("Invalid quota window");
    let resetsAt: string | null = null;
    if (w.resets_at != null) {
      if (typeof w.resets_at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(w.resets_at) ||
          !Number.isFinite(Date.parse(w.resets_at))) throw new Error("Invalid quota reset");
      resetsAt = new Date(w.resets_at).toISOString();
    }
    const left = 100 - w.utilization;
    quotas.push({ label, percentRemaining: left, resetsAt, status: left <= 0 ? "depleted" : left < 20 ? "low" : "healthy" });
  }
  if (!quotas.length) throw new Error("No quota windows");
  return { generatedAt: new Date(now).toISOString(), providers: [{ id: "claude", name: "Claude", quotas }] };
}

/** Fixed origin, no redirects or error bodies; transport errors reach the coordinator. */
export async function fetchAnthropicQuota(registry: Registry | undefined, signal: AbortSignal, fetchFn = fetch, now = Date.now()): Promise<Feed> {
  if (!registry) return unavailable("Quota context is not ready; retry /quota refresh.");
  const model = registry.getAll().find((m) => m.provider === "anthropic");
  if (!model || !registry.isUsingOAuth(model)) return unavailable("Run /login anthropic for subscription quota access.");
  let result;
  try {
    result = await registry.getProviderAuth("anthropic");
  } catch {
    return unavailable("Could not refresh Anthropic credentials; retry /login anthropic.");
  }
  signal.throwIfAborted();
  const token = result?.auth?.apiKey;
  if (result?.source !== "OAuth" || typeof token !== "string" || !token || /[\x00-\x20\x7f]/.test(token)) {
    return unavailable("Anthropic OAuth login required: /login anthropic.");
  }
  const res = await fetchFn(ANTHROPIC_USAGE_URL, {
    headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "claude-code-20250219,oauth-2025-04-20", Accept: "application/json" },
    signal,
    redirect: "error",
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) return unavailable(`Anthropic quota access denied (HTTP ${res.status}); retry /login anthropic.`);
    if (res.status === 429) {
      const seconds = Number(res.headers.get("retry-after"));
      const date = Date.parse(res.headers.get("retry-after") ?? "");
      const delay = finite(seconds) && seconds > 0 ? seconds * 1000 : Number.isFinite(date) ? date - now : 300_000;
      return { ...unavailable("Quota requests throttled; retrying after backoff."), retryAt: now + Math.max(60_000, Math.min(3_600_000, delay)) };
    }
    return unavailable(`Anthropic quota service unavailable (HTTP ${res.status}).`);
  }
  try {
    return parseAnthropicQuota(await res.json(), now);
  } catch {
    return unavailable("Anthropic returned an unreadable quota response.");
  }
}
