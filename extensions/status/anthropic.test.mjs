import { test } from "node:test";
import assert from "node:assert/strict";
import "../../tests/fixtures/tool-display/pi-tui.mjs";
const { parseAnthropicQuota, fetchAnthropicQuota } = await import("./anthropic.ts");

const NOW = Date.UTC(2026, 0, 2, 12);
const TOKEN = "fake-private-oauth-token";
const PRIVATE = "private-email@example.invalid";
const auth = (apiKey = TOKEN) => ({ source: "OAuth", auth: { apiKey } });
const window = (extra = {}) => ({ utilization: 25, ...extra });
const body = (w = window()) => ({ five_hour: w });
const signal = () => new AbortController().signal;
const noFetch = async () => assert.fail("must not fetch");
function registry({ models = [{ provider: "anthropic", id: "fake-model" }], oauth = true, resolve = async () => auth() } = {}) {
  const calls = { auth: [], oauth: [] };
  return {
    calls, getAll: () => models,
    isUsingOAuth(model) { calls.oauth.push(model); return oauth; },
    getProviderAuth(provider) { calls.auth.push(provider); return resolve(); },
  };
}
function unavailable(feed, pattern) {
  assert.equal(feed.providers.length, 1);
  assert.equal(feed.providers[0].id, "claude");
  assert.deepEqual(feed.providers[0].quotas, []);
  assert.match(feed.providers[0].unavailable, pattern);
  for (const secret of [TOKEN, PRIVATE]) assert.ok(!JSON.stringify(feed).includes(secret));
}

test("parse: all four known windows, used percentages and normalized resets, no raw data", () => {
  const reset = "2026-01-02T14:00:00+02:00";
  assert.deepEqual(parseAnthropicQuota({
    five_hour: window({ utilization: 81, resets_at: reset, email: PRIVATE }),
    seven_day: window({ utilization: 100 }),
    seven_day_sonnet: window({ utilization: 80 }),
    seven_day_opus: window({ utilization: 0 }),
    experimental: { token: TOKEN }, email: PRIVATE,
  }, NOW), {
    generatedAt: new Date(NOW).toISOString(),
    providers: [{ id: "claude", name: "Claude", quotas: [
      { label: "5h", percentRemaining: 19, resetsAt: new Date(NOW).toISOString(), status: "low" },
      { label: "7d", percentRemaining: 0, resetsAt: null, status: "depleted" },
      { label: "7d Sonnet", percentRemaining: 20, resetsAt: null, status: "healthy" },
      { label: "7d Opus", percentRemaining: 100, resetsAt: null, status: "healthy" },
    ] }],
  });
});

test("parse: absent/null windows are not zero, each optional known window works alone", () => {
  for (const [key, label] of [["five_hour", "5h"], ["seven_day", "7d"], ["seven_day_sonnet", "7d Sonnet"], ["seven_day_opus", "7d Opus"]]) {
    const input = { five_hour: null, seven_day: null, seven_day_sonnet: null, seven_day_opus: null, [key]: window({ resets_at: null }) };
    assert.deepEqual(parseAnthropicQuota(input, NOW).providers[0].quotas, [
      { label, percentRemaining: 75, resetsAt: null, status: "healthy" },
    ]);
    assert.throws(() => parseAnthropicQuota({ five_hour: window(), [key]: {} }, NOW), /Invalid quota window/);
  }
  for (const input of [{}, { five_hour: null, seven_day: null }, { seven_day_experimental: window() }]) {
    assert.throws(() => parseAnthropicQuota(input, NOW), /No quota windows/);
  }
});

test("parse: malformed objects and percentages rejected without reflecting data", () => {
  for (const value of [null, [], PRIVATE, 42]) assert.throws(() => parseAnthropicQuota(value, NOW), /Invalid quota response/);
  for (const w of [[], PRIVATE, 42, {}, ...[undefined, null, "25", NaN, Infinity, -Infinity, -0.01, 100.01].map((utilization) => ({ utilization }))]) {
    assert.throws(() => parseAnthropicQuota(body(w), NOW), { message: "Invalid quota window" });
  }
  assert.equal(parseAnthropicQuota(body(window({ utilization: 12.5 })), NOW).providers[0].quotas[0].percentRemaining, 87.5);
});

test("parse: resets must be valid timestamp strings or absent/null", () => {
  for (const resets_at of ["", PRIVATE, "2026-01-02", "2026-01-02T12:00:00", "2026-99-02T12:00:00Z", 0, NaN, Infinity, {}, []]) {
    assert.throws(() => parseAnthropicQuota(body(window({ resets_at })), NOW), { message: "Invalid quota reset" });
  }
  for (const resets_at of [undefined, null]) assert.equal(parseAnthropicQuota(body(window({ resets_at })), NOW).providers[0].quotas[0].resetsAt, null);
});

test("fetch: exact trusted URL, reference beta/header, original signal, no redirects", async () => {
  const r = registry();
  const abortSignal = signal();
  let requests = 0;
  const feed = await fetchAnthropicQuota(r, abortSignal, async (url, options) => {
    requests++;
    assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
    assert.deepEqual(options, {
      headers: { Authorization: `Bearer ${TOKEN}`, "anthropic-beta": "claude-code-20250219,oauth-2025-04-20", Accept: "application/json" },
      signal: abortSignal, redirect: "error",
    });
    return new Response(JSON.stringify(body()));
  }, NOW);
  assert.equal(requests, 1);
  assert.deepEqual(r.calls.auth, ["anthropic"]);
  assert.deepEqual(r.calls.oauth, r.getAll());
  assert.deepEqual(feed, parseAnthropicQuota(body(), NOW));
});

test("fetch: registry/model/provider/OAuth gates do not resolve credentials or fetch", async () => {
  unavailable(await fetchAnthropicQuota(undefined, signal(), noFetch, NOW), /not ready/);
  for (const options of [{ models: [] }, { models: [{ provider: "openai-codex" }] }, { models: [{ provider: "custom-anthropic" }] }, { oauth: false }]) {
    const r = registry({ ...options, resolve: () => assert.fail("must not resolve auth") });
    unavailable(await fetchAnthropicQuota(r, signal(), noFetch, NOW), /login anthropic/);
    assert.deepEqual(r.calls.auth, []);
    if (options.models) assert.deepEqual(r.calls.oauth, []);
  }
});

test("fetch: only resolved OAuth apiKey is accepted; no header/env fallback", async () => {
  for (const result of [undefined, { source: "Env", auth: { apiKey: PRIVATE } }, { source: "API key", auth: { apiKey: TOKEN } },
    { source: "OAuth", auth: { headers: { Authorization: PRIVATE } } }, { source: "OAuth" },
    ...["", null, 42, {}, "token\nsecret", "token secret", "token\x7f"].map(auth)]) {
    unavailable(await fetchAnthropicQuota(registry({ resolve: async () => result }), signal(), noFetch, NOW), /OAuth login required/);
  }
});

for (const status of [401, 403, 302, 500]) {
  test(`fetch: HTTP ${status} sanitized, body cancelled and never read`, async () => {
    let cancelled = 0;
    const feed = await fetchAnthropicQuota(registry(), signal(), async () => ({
      ok: false, status, body: { async cancel() { cancelled++; } },
      async json() { assert.fail("must not read error JSON"); },
      async text() { assert.fail("must not read error body"); },
    }), NOW);
    unavailable(feed, new RegExp(`HTTP ${status}`));
    assert.equal(cancelled, 1);
  });
}

test("fetch: 429 retry-after seconds/date, fallback and bounded per-feed retryAt", async () => {
  for (const [header, delay] of [["120", 120_000], [new Date(NOW + 180_000).toUTCString(), 180_000],
    [null, 300_000], ["invalid", 300_000], ["1", 60_000], ["7200", 3_600_000], [new Date(NOW - 60_000).toUTCString(), 60_000]]) {
    const response = new Response(PRIVATE, { status: 429, headers: header === null ? {} : { "retry-after": header } });
    const feed = await fetchAnthropicQuota(registry(), signal(), async () => response, NOW);
    unavailable(feed, /throttled/);
    assert.equal(feed.retryAt, NOW + delay);
    assert.equal(response.bodyUsed, true);
  }
});

test("fetch: malformed JSON/schema/reset responses sanitized", async () => {
  for (const raw of [PRIVATE, JSON.stringify({ email: PRIVATE, token: TOKEN }), JSON.stringify(body({ utilization: PRIVATE })), JSON.stringify(body(window({ resets_at: PRIVATE })))]) {
    unavailable(await fetchAnthropicQuota(registry(), signal(), async () => new Response(raw), NOW), /unreadable quota response/);
  }
});

test("fetch: Pi refresh exceptions sanitized, no independent refresh request", async () => {
  unavailable(await fetchAnthropicQuota(registry({ resolve: async () => { throw new Error(`${PRIVATE} ${TOKEN}`); } }), signal(), noFetch, NOW), /Could not refresh Anthropic credentials/);
});

test("fetch: abort during Pi auth resolution prevents request", async () => {
  let release;
  const pendingAuth = new Promise((resolve) => { release = resolve; });
  const controller = new AbortController();
  const r = registry({ resolve: () => pendingAuth });
  const pending = fetchAnthropicQuota(r, controller.signal, noFetch, NOW);
  controller.abort();
  release(auth());
  await assert.rejects(pending, { name: "AbortError" });
});

test("fetch: independent transport failures propagate unchanged to coordinator", async () => {
  for (const error of [new TypeError("network failure"), new DOMException("Aborted", "AbortError")]) {
    await assert.rejects(fetchAnthropicQuota(registry(), signal(), async () => { throw error; }, NOW), (actual) => actual === error);
  }
});
