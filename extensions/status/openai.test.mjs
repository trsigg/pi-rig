import { test } from "node:test";
import assert from "node:assert/strict";
import "../../tests/fixtures/tool-display/pi-tui.mjs"; // Install fixture before importing extension code.
const { parseOpenAIQuota, fetchOpenAIQuota } = await import("./openai.ts");

const NOW = Date.UTC(2026, 0, 2, 12);
const PRIVATE = "private-account-email@example.invalid";
const ACCOUNT = "fake-account-id";
const jwt = (payload) => `fake.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fake`;
const TOKEN = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: ACCOUNT } });
const auth = (apiKey = TOKEN) => ({ source: "OAuth", auth: { apiKey } });
const window = (extra = {}) => ({ used_percent: 25, limit_window_seconds: 18_000, ...extra });
const body = (primary = window()) => ({ rate_limit: { primary_window: primary } });
const signal = () => new AbortController().signal;
const noFetch = async () => assert.fail("must not make a request");

function registry({ models = [{ provider: "openai-codex", id: "fake-model" }], oauth = true, resolve = async () => auth() } = {}) {
  const calls = { auth: [], oauth: [] };
  return {
    calls,
    getAll: () => models,
    isUsingOAuth(model) { calls.oauth.push(model); return oauth; },
    getProviderAuth(provider) { calls.auth.push(provider); return resolve(); },
  };
}

function unavailable(feed, pattern) {
  assert.equal(feed.providers.length, 1);
  const provider = feed.providers[0];
  assert.equal(provider.id, "codex");
  assert.deepEqual(provider.quotas, []);
  assert.match(provider.unavailable, pattern);
  const text = JSON.stringify(feed);
  for (const secret of [PRIVATE, TOKEN, ACCOUNT]) assert.ok(!text.includes(secret), `leaked ${secret}`);
}

test("parse: 5h/7d used percentages become remaining, with normalized output only", () => {
  const input = {
    plan_type: "pro",
    email: PRIVATE,
    account_id: ACCOUNT,
    access_token: TOKEN,
    rate_limit: {
      primary_window: window({ used_percent: 81, reset_at: NOW / 1000 + 60, email: PRIVATE }),
      secondary_window: window({ used_percent: 100, limit_window_seconds: 604_800, reset_at: NOW / 1000 + 3600 }),
    },
  };
  assert.deepEqual(parseOpenAIQuota(input, NOW), {
    generatedAt: new Date(NOW).toISOString(),
    providers: [{ id: "codex", name: "Codex (legacy OAuth)", tier: "pro", quotas: [
      { label: "5h", percentRemaining: 19, resetsAt: new Date(NOW + 60_000).toISOString(), status: "low" },
      { label: "7d", percentRemaining: 0, resetsAt: new Date(NOW + 3_600_000).toISOString(), status: "depleted" },
    ] }],
  });
});

test("parse: optional reset/tier, reset-after fallback and reset-at precedence", () => {
  const quota = (w) => parseOpenAIQuota(body(w), NOW).providers[0].quotas[0];
  assert.deepEqual(quota(window()), { label: "5h", percentRemaining: 75, resetsAt: null, status: "healthy" });
  assert.equal(quota(window({ reset_after_seconds: 0 })).resetsAt, new Date(NOW).toISOString());
  assert.equal(quota(window({ reset_after_seconds: 120 })).resetsAt, new Date(NOW + 120_000).toISOString());
  assert.equal(quota(window({ reset_at: NOW / 1000, reset_after_seconds: 120 })).resetsAt, new Date(NOW).toISOString());
  for (const reset of [-1, NaN, Infinity, "120"]) {
    assert.equal(quota(window({ reset_after_seconds: reset })).resetsAt, null);
  }
  assert.equal(quota(window({ reset_at: Infinity, reset_after_seconds: 60 })).resetsAt, new Date(NOW + 60_000).toISOString());
  assert.equal(quota(window({ reset_at: 1e100 })).resetsAt, null);
  assert.equal(quota(window({ used_percent: 80 })).status, "healthy");
  assert.equal(quota(window({ used_percent: 0 })).percentRemaining, 100);
  assert.equal(quota(window({ limit_window_seconds: 90 })).label, "2m");
  for (const plan_type of [undefined, null, 42, PRIVATE, "x".repeat(41), "<script>"]) {
    assert.equal(parseOpenAIQuota({ ...body(), plan_type }, NOW).providers[0].tier, undefined);
  }
});

test("parse: malformed schema, nonfinite numbers and out-of-range windows rejected", () => {
  for (const value of [null, [], "raw", {}, { rate_limit: null }, { rate_limit: [] }, { rate_limit: {} }, body(null), body([]), body("raw")]) {
    assert.throws(() => parseOpenAIQuota(value, NOW), /Invalid quota|No quota windows/);
  }
  for (const used_percent of [undefined, null, "25", NaN, Infinity, -Infinity, -0.01, 100.01]) {
    assert.throws(() => parseOpenAIQuota(body(window({ used_percent })), NOW), /Invalid quota window/);
  }
  for (const limit_window_seconds of [undefined, null, "18000", NaN, Infinity, -Infinity, 0, -1]) {
    assert.throws(() => parseOpenAIQuota(body(window({ limit_window_seconds })), NOW), /Invalid quota window/);
  }
});

test("parse: absent windows are not invented; malformed present secondary is not ignored", () => {
  for (const key of ["primary_window", "secondary_window"]) {
    const feed = parseOpenAIQuota({ rate_limit: { [key]: window() } }, NOW);
    assert.equal(feed.providers[0].quotas.length, 1);
    assert.equal(feed.providers[0].quotas[0].label, "5h");
  }
  assert.throws(() => parseOpenAIQuota({ rate_limit: { primary_window: window(), secondary_window: {} } }, NOW), /Invalid quota window/);
});

test("fetch: exact fixed URL, OAuth/account headers, redirect error and original signal", async () => {
  const r = registry();
  const abortSignal = signal();
  let requests = 0;
  const feed = await fetchOpenAIQuota(r, abortSignal, async (url, options) => {
    requests++;
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    assert.deepEqual(options, {
      headers: { Authorization: `Bearer ${TOKEN}`, "ChatGPT-Account-Id": ACCOUNT, Accept: "application/json" },
      signal: abortSignal,
      redirect: "error",
    });
    return new Response(JSON.stringify(body()), { status: 200 });
  }, NOW);
  assert.equal(requests, 1);
  assert.deepEqual(r.calls.auth, ["openai-codex"]);
  assert.deepEqual(r.calls.oauth, r.getAll());
  assert.deepEqual(feed, parseOpenAIQuota(body(), NOW));
});

test("fetch: unavailable registry, no legacy model, new openai-only and non-OAuth gates never resolve credentials or fetch", async () => {
  unavailable(await fetchOpenAIQuota(undefined, signal(), noFetch, NOW), /not ready/);
  for (const options of [
    { models: [] },
    { models: [{ provider: "openai", id: "new-oauth-model" }] },
    { oauth: false },
  ]) {
    const r = registry({ ...options, resolve: () => assert.fail("must not resolve credentials") });
    unavailable(await fetchOpenAIQuota(r, signal(), noFetch, NOW), /login openai-codex/);
    assert.deepEqual(r.calls.auth, []);
    if (options.models) assert.deepEqual(r.calls.oauth, []);
  }
});

test("fetch: resolved non-OAuth/API-key credentials never reach the endpoint or output", async () => {
  for (const result of [undefined, { source: "Env", auth: { apiKey: PRIVATE } }, { source: "API key", auth: { apiKey: TOKEN } }, auth("")]) {
    unavailable(await fetchOpenAIQuota(registry({ resolve: async () => result }), signal(), noFetch, NOW), /OAuth login required/);
  }
});

test("fetch: malformed or missing account claims never make a request", async () => {
  const tokens = ["opaque", "fake.%%%.fake", jwt(null), jwt({}), jwt({ "https://api.openai.com/auth": {} })];
  for (const chatgpt_account_id of [undefined, null, 42, {}, "", "has space", "line\nbreak", "tab\tvalue", "control\x7f"]) {
    tokens.push(jwt({ "https://api.openai.com/auth": { chatgpt_account_id } }));
  }
  for (const token of tokens) {
    unavailable(await fetchOpenAIQuota(registry({ resolve: async () => auth(token) }), signal(), noFetch, NOW), /no valid account identity/);
  }
});

for (const status of [401, 403, 500]) {
  test(`fetch: HTTP ${status} is sanitized and response body cancelled without reading`, async () => {
    let cancelled = 0;
    const feed = await fetchOpenAIQuota(registry(), signal(), async () => ({
      ok: false, status,
      body: { async cancel() { cancelled++; } },
      async json() { assert.fail("must not read error JSON"); },
      async text() { assert.fail(`must not read ${PRIVATE}`); },
    }), NOW);
    unavailable(feed, new RegExp(`HTTP ${status}`));
    assert.equal(cancelled, 1);
  });
}

test("fetch: 429 retry-after seconds/date, default and bounded backoff", async () => {
  for (const [header, delay] of [
    ["120", 120_000], [new Date(NOW + 180_000).toUTCString(), 180_000],
    [null, 300_000], ["invalid", 300_000], ["1", 60_000], ["7200", 3_600_000],
    [new Date(NOW - 60_000).toUTCString(), 60_000],
  ]) {
    const response = new Response(PRIVATE, { status: 429, headers: header === null ? {} : { "retry-after": header } });
    const feed = await fetchOpenAIQuota(registry(), signal(), async () => response, NOW);
    unavailable(feed, /throttled/);
    assert.equal(feed.retryAt, NOW + delay, `retry-after ${header}`);
    assert.equal(response.bodyUsed, true);
  }
});

test("fetch: malformed 200 JSON and invalid schema are sanitized", async () => {
  for (const raw of [PRIVATE, JSON.stringify({ email: PRIVATE, token: TOKEN }), JSON.stringify(body({ used_percent: PRIVATE }))]) {
    unavailable(await fetchOpenAIQuota(registry(), signal(), async () => new Response(raw), NOW), /unreadable quota response/);
  }
});

test("fetch: credential resolution exceptions are sanitized", async () => {
  const r = registry({ resolve: async () => { throw new Error(`${PRIVATE} ${TOKEN}`); } });
  unavailable(await fetchOpenAIQuota(r, signal(), noFetch, NOW), /Could not refresh Codex credentials/);
});

test("fetch: abort while credential resolution is pending prevents a request", async () => {
  let release;
  const pendingAuth = new Promise((resolve) => { release = resolve; });
  const controller = new AbortController();
  const r = registry({ resolve: () => pendingAuth });
  const pending = fetchOpenAIQuota(r, controller.signal, noFetch, NOW);
  assert.deepEqual(r.calls.auth, ["openai-codex"]);
  controller.abort();
  release(auth());
  await assert.rejects(pending, { name: "AbortError" });
});
