// Read-only Codex quota requests. New direct-use ChatGPT OAuth does not expose
// quota; never send its token (or an API key) to the legacy ChatGPT endpoint.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Bucket, Feed } from "./quota.ts";

export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const CODEX_PROVIDER = "openai-codex";
type Registry = ExtensionContext["modelRegistry"];
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const unavailable = (reason: string): Feed => ({ providers: [{ id: "codex", name: "Codex (legacy OAuth)", unavailable: reason, quotas: [] }] });

function windowLabel(seconds: number): string {
  if (seconds % 86400 === 0) return `${seconds / 86400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  return `${Math.ceil(seconds / 60)}m`;
}

/** Validate only the fields we display; never retain the raw account response. */
export function parseOpenAIQuota(value: unknown, now = Date.now()): Feed {
  if (!object(value) || !object(value.rate_limit)) throw new Error("Invalid quota response");
  const quotas: Bucket[] = [];
  for (const key of ["primary_window", "secondary_window"]) {
    const w = value.rate_limit[key];
    if (w == null) continue;
    if (!object(w) || !finite(w.used_percent) || w.used_percent < 0 || w.used_percent > 100 ||
        !finite(w.limit_window_seconds) || w.limit_window_seconds <= 0) throw new Error("Invalid quota window");
    const reset = finite(w.reset_at) ? w.reset_at * 1000 :
      finite(w.reset_after_seconds) && w.reset_after_seconds >= 0 ? now + w.reset_after_seconds * 1000 : NaN;
    const date = new Date(reset);
    const left = 100 - w.used_percent;
    quotas.push({
      label: windowLabel(w.limit_window_seconds),
      percentRemaining: left,
      resetsAt: Number.isNaN(date.getTime()) ? null : date.toISOString(),
      status: left <= 0 ? "depleted" : left < 20 ? "low" : "healthy",
    });
  }
  if (!quotas.length) throw new Error("No quota windows");
  const tier = typeof value.plan_type === "string" && /^[\w -]{1,40}$/.test(value.plan_type) ? value.plan_type : undefined;
  return { generatedAt: new Date(now).toISOString(), providers: [{ id: "codex", name: "Codex (legacy OAuth)", tier, quotas }] };
}

/** Fixed origin, no redirects, no raw error bodies, and Pi owns token refresh. */
export async function fetchOpenAIQuota(registry: Registry | undefined, signal: AbortSignal, fetchFn = fetch, now = Date.now()): Promise<Feed> {
  if (!registry) return unavailable("Quota context is not ready; retry /quota refresh.");
  const model = registry.getAll().find((m) => m.provider === CODEX_PROVIDER);
  if (!model || !registry.isUsingOAuth(model)) {
    return unavailable("Run /login openai-codex for quota access. New openai OAuth quotas are not exposed; see https://chatgpt.com/settings/usage.");
  }
  let result;
  try {
    result = await registry.getProviderAuth(CODEX_PROVIDER);
  } catch {
    return unavailable("Could not refresh Codex credentials; retry /login openai-codex.");
  }
  signal.throwIfAborted();
  if (result?.source !== "OAuth" || !result.auth.apiKey) return unavailable("Codex OAuth login required: /login openai-codex.");
  const token = result.auth.apiKey;
  let accountId: unknown;
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    accountId = payload["https://api.openai.com/auth"]?.chatgpt_account_id;
  } catch { /* malformed or opaque credentials are not sent */ }
  if (typeof accountId !== "string" || !accountId || /[\x00-\x20\x7f]/.test(accountId)) return unavailable("Codex token has no valid account identity; retry /login openai-codex.");
  const res = await fetchFn(CODEX_USAGE_URL, {
    headers: { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": accountId, Accept: "application/json" },
    signal,
    redirect: "error",
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) return unavailable(`Codex quota access denied (HTTP ${res.status}); retry /login openai-codex.`);
    if (res.status === 429) {
      const seconds = Number(res.headers.get("retry-after"));
      const date = Date.parse(res.headers.get("retry-after") ?? "");
      const delay = finite(seconds) && seconds > 0 ? seconds * 1000 : Number.isFinite(date) ? date - now : 300_000;
      return { ...unavailable("Quota requests throttled; retrying after backoff."), retryAt: now + Math.max(60_000, Math.min(3_600_000, delay)) };
    }
    return unavailable(`Codex quota service unavailable (HTTP ${res.status}).`);
  }
  try {
    return parseOpenAIQuota(await res.json(), now);
  } catch {
    return unavailable("Codex returned an unreadable quota response.");
  }
}
