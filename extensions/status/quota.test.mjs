import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import "../../tests/fixtures/tool-display/pi-tui.mjs"; // before quota.ts, which draws with pi-tui
const { compact, createQuotaClient, createQuotaGroup, full, registerQuota } = await import("./quota.ts");

const FEED = {
  providers: [
    { id: "claude", tier: "Max", status: "healthy", quotas: [
      { label: "Session", percentRemaining: 78, resetText: "Resets in 57m", resetsAt: null, status: "healthy" },
      { label: "Weekly", percentRemaining: 76.4, status: "healthy" },
    ] },
    { id: "cursor", tier: "PRO", status: "healthy", quotas: [
      { label: "Monthly", percentRemaining: 20.8, unitsUsed: 30320, unitsLimit: 38298, status: "healthy" },
    ] },
    { id: "go", status: "depleted", quotas: [
      { label: "Monthly", percentRemaining: 0, resetsAt: new Date(Date.now() + 90 * 60_000 + 30_000).toISOString(), status: "depleted" },
    ] },
    { id: "gemini", unavailable: "not signed in", quotas: [] },
  ],
};

// Loopback feed. `hold` parks requests until release() so tests control timing.
async function feedServer({ body = FEED, hold = false } = {}) {
  const parked = [];
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    const reply = () => res.end(JSON.stringify(body));
    hold ? parked.push(reply) : reply();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/quotas`;
  return {
    load: async (signal) => {
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error("feed request failed");
      return res.json();
    },
    hits: () => hits,
    release: () => parked.splice(0).forEach((f) => f()),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}

// Manual timers: nothing fires until the test says so.
function fakeTimers() {
  let id = 0;
  const timeouts = new Map(), intervals = new Map();
  return {
    timeouts, intervals,
    setTimeout: (f, ms) => (timeouts.set(++id, { f, ms }), id),
    clearTimeout: (i) => timeouts.delete(i),
    setInterval: (f, ms) => (intervals.set(++id, { f, ms }), id),
    clearInterval: (i) => intervals.delete(i),
    fireTimeouts: () => [...timeouts.values()].forEach((t) => t.f()),
    tick: () => [...intervals.values()].forEach((t) => t.f()),
  };
}

function client(srv, extra = {}) {
  return createQuotaClient({ load: srv.load, refreshMs: () => 60_000, timers: fakeTimers(), ...extra });
}

test("concurrent gets merge into one fetch", async (t) => {
  const srv = await feedServer({ hold: true });
  t.after(srv.close);
  const c = client(srv);
  const all = Promise.all([c.get(), c.get({ force: true }), c.get()]);
  await waitFor(() => srv.hits() === 1);
  srv.release();
  const [a, b, d] = await all;
  assert.equal(srv.hits(), 1);
  assert.equal(a.providers.length, 4);
  assert.equal(a, b);
  assert.equal(a, d);
});

test("cache-first: a fresh feed is served without fetching, a stale one refetches", async (t) => {
  const srv = await feedServer();
  t.after(srv.close);
  let now = 1_000;
  const c = client(srv, { now: () => now });
  await c.get();
  now += 59_000;
  await c.get();
  assert.equal(srv.hits(), 1);
  await c.get({ force: true });
  assert.equal(srv.hits(), 2);
  now += 60_000;
  await c.get();
  assert.equal(srv.hits(), 3);
});

test("a fetch that outlives its timeout resolves null", async (t) => {
  const srv = await feedServer({ hold: true });
  t.after(srv.close);
  const timers = fakeTimers();
  const c = client(srv, { timers });
  const p = c.get();
  await waitFor(() => srv.hits() === 1);
  assert.deepEqual([...timers.timeouts.values()].map((x) => x.ms), [8_000]);
  timers.fireTimeouts();
  assert.equal(await p, null);
  assert.equal(timers.timeouts.size, 0);
});

test("an unreachable server or a bad feed resolves null", async () => {
  const srv = await feedServer();
  await srv.close();
  assert.equal(await client(srv).get(), null);

  const bad = await feedServer({ body: { nope: 1 } });
  assert.equal(await client(bad).get(), null);
  await bad.close();
});

test("compact text: one line per provider, detail only where unhealthy", () => {
  assert.equal(
    compact(FEED.providers),
    [
      "claude (Max): session 78% · weekly 76%",
      "cursor (PRO): monthly 21% (30320/38298)",
      "go: monthly 0% (depleted, resets 1h30m)",
      "gemini: unavailable, not signed in",
    ].join("\n"),
  );
  assert.match(full(FEED), /Monthly: 0% left, resets in 1h30m, depleted/);
});

// Fake pi: records handlers, tools and commands the way the runtime would call them.
function fakePi() {
  const handlers = {}, tools = {}, commands = {};
  return {
    handlers, tools, commands,
    on: (e, h) => (handlers[e] ??= []).push(h),
    registerTool: (t) => (tools[t.name] = t),
    registerCommand: (n, c) => (commands[n] = c),
    emit: (e, ev = {}, ctx = {}) => (handlers[e] ?? []).forEach((h) => h(ev, ctx)),
  };
}
function settings() {
  const values = { quotaRefreshSeconds: 60 }, listeners = new Set();
  return {
    listeners,
    get: (k) => values[k],
    onChange: (l) => (listeners.add(l), () => listeners.delete(l)),
    set: (k, v) => ((values[k] = v), listeners.forEach((l) => l(k, v))),
  };
}

test("polling runs only while a TUI session is active, across reloads", async (t) => {
  const srv = await feedServer();
  t.after(srv.close);
  const timers = fakeTimers();

  const pi1 = fakePi();
  const c1 = registerQuota(pi1, settings(), { load: srv.load, timers });
  pi1.emit("session_start", { reason: "startup" }, { mode: "print" });
  assert.equal(timers.intervals.size, 0);
  pi1.emit("session_start", { reason: "startup" }, { mode: "tui" });
  pi1.emit("session_start", { reason: "startup" }, { mode: "tui" });
  assert.deepEqual([...timers.intervals.values()].map((x) => x.ms), [60_000]);
  await c1.get(); // joins the startup fetch; a tick while it is in flight would merge into it
  assert.equal(srv.hits(), 1);
  timers.tick();
  await waitFor(() => srv.hits() === 2);

  // /reload: old runtime shuts down, a fresh factory run starts.
  pi1.emit("session_shutdown", { reason: "reload" });
  assert.equal(timers.intervals.size, 0);
  const pi2 = fakePi();
  registerQuota(pi2, settings(), { load: srv.load, timers });
  pi2.emit("session_start", { reason: "reload" }, { mode: "tui" });
  assert.equal(timers.intervals.size, 1);

  // Session switch, then quit; a second shutdown is a no-op.
  pi2.emit("session_shutdown", { reason: "new" });
  pi2.emit("session_shutdown", { reason: "quit" });
  assert.equal(timers.intervals.size, 0);
});

test("shutdown aborts the in-flight fetch", async (t) => {
  const srv = await feedServer({ hold: true });
  t.after(srv.close);
  const pi = fakePi();
  const c = registerQuota(pi, settings(), { load: srv.load, timers: fakeTimers() });
  const p = c.get();
  await waitFor(() => srv.hits() === 1);
  pi.emit("session_shutdown", { reason: "quit" });
  assert.equal(await p, null);
});

test("get_quotas and /quota share one client and report plainly", async (t) => {
  const srv = await feedServer();
  t.after(srv.close);
  const pi = fakePi();
  registerQuota(pi, settings(), { load: srv.load, timers: fakeTimers() });
  const run = async (params) => (await pi.tools.get_quotas.execute("id", params)).content[0].text;

  assert.match(await run({}), /^claude \(Max\)[\s\S]*gemini/);
  assert.equal(await run({ provider: "cursor" }), "cursor (PRO): monthly 21% (30320/38298)");
  assert.match(await run({ provider: "nope" }), /Unknown provider nope; known: claude, cursor, go, gemini/);
  const notes = [];
  await pi.commands.quota.handler("", { ui: { notify: (m, type) => notes.push([m, type]) } });
  assert.equal(notes[0][1], "warning");
  assert.match(notes[0][0], /^claude \(Max\): healthy\n  Session: 78% left, healthy\n  Weekly: 76% left, healthy\n/);
  assert.equal(srv.hits(), 1);

  const deadPi = fakePi();
  registerQuota(deadPi, settings(), { load: srv.load, timers: fakeTimers() });
  await srv.close();
  assert.match((await deadPi.tools.get_quotas.execute("id", {})).content[0].text, /Quota unavailable/);
  await deadPi.commands.quota.handler("", { ui: { notify: (m, type) => notes.push([m, type]) } });
  assert.equal(notes[1][1], "warning");
});

test("stop clears the aborted fetch so the next get fetches again", async (t) => {
  const srv = await feedServer({ hold: true });
  t.after(srv.close);
  const c = client(srv);
  const first = c.get();
  await waitFor(() => srv.hits() === 1);
  c.stop();
  const next = c.get();
  await waitFor(() => srv.hits() === 2);
  srv.release();
  assert.equal(await first, null);
  assert.equal((await next).providers.length, 4);
});

test("joining a shorter in-flight fetch extends it to the caller's timeout", async (t) => {
  const srv = await feedServer({ hold: true });
  t.after(srv.close);
  const timers = fakeTimers();
  const c = client(srv, { timers });
  const poll = c.get({ force: true, timeoutMs: 5_000 });
  const tool = c.get();
  c.get({ timeoutMs: 1_000 });
  assert.deepEqual([...timers.timeouts.values()].map((x) => x.ms), [8_000]);
  await waitFor(() => srv.hits() === 1);
  srv.release();
  assert.equal(await poll, await tool);
});

test("a failed refresh keeps the last good feed while it is fresh", async (t) => {
  const srv = await feedServer();
  let now = 0;
  const c = client(srv, { now: () => now });
  const good = await c.get();
  await srv.close();
  now = 30_000;
  assert.equal(await c.get({ force: true }), good);
  assert.equal(await c.get(), good);
  now = 60_000;
  assert.equal(await c.get({ force: true }), null);
});

test("a balance-only bucket shows its balance instead of a percentage", () => {
  const codex = { id: "codex", status: "healthy", quotas: [
    { label: "Weekly", percentRemaining: 60, status: "healthy" },
    { label: "Credits", percentRemaining: null, balanceRemaining: 1234, balanceUnit: "credits", status: "healthy" },
  ] };
  const api = { id: "api", quotas: [{ label: "Spend", percentRemaining: 75, balanceRemaining: 12.3, balanceCap: 50, balanceUnit: "usd", status: "healthy" }] };
  assert.equal(compact([codex, api]), "codex: weekly 60% · credits 1,234 credits left\napi: spend 75% ($12.30 left)");
  assert.equal(full({ providers: [codex] }), "codex: healthy\n  Weekly: 60% left, healthy\n  Credits: 1,234 credits left, healthy");
});

test("legacy resetText is ignored when rendering a feed", () => {
  const cursor = { id: "cursor", quotas: [{ label: "Monthly", percentRemaining: 20.8, resetText: "30320/38298 requests", status: "healthy" }] };
  assert.equal(compact([cursor]), "cursor: monthly 21%");
  assert.equal(full({ providers: [cursor] }), "cursor\n  Monthly: 21% left, healthy");
});

test("an unhealthy bucket without a reset time shows only its status", () => {
  const p = { id: "x", quotas: [{ label: "Daily", percentRemaining: 10, status: "warning" }] };
  assert.equal(compact([p]), "x: daily 10% (warning)");
});

test("get_quotas text stays within ~100 tokens for any feed", async (t) => {
  const bucket = (i) => ({ label: `Bucket number ${i}`, percentRemaining: 50, unitsUsed: 12345, unitsLimit: 67890, status: "warning", resetsAt: null });
  const providers = Array.from({ length: 40 }, (_, i) => ({ id: `provider-${i}`, tier: "Enterprise", quotas: Array.from({ length: 5 }, (_, j) => bucket(j)) }));
  const big = compact(providers);
  assert.ok(big.length <= 400, `${big.length} chars`);
  assert.match(big, /^provider-0 [\s\S]*\n\+\d+ more; pass provider for one$/);
  const one = compact([{ id: "wide", quotas: Array.from({ length: 60 }, (_, j) => bucket(j)) }]);
  assert.ok(one.length <= 400 && one.endsWith("…"), `${one.length} chars`);

  const srv = await feedServer({ body: { providers } });
  t.after(srv.close);
  const pi = fakePi();
  registerQuota(pi, settings(), { load: srv.load, timers: fakeTimers() });
  for (const params of [{}, { provider: "provider-3" }, { provider: "nope" }]) {
    const text = (await pi.tools.get_quotas.execute("id", params)).content[0].text;
    assert.ok(text.length <= 400, `${JSON.stringify(params)}: ${text.length} chars`);
  }
});

test("a new quotaRefreshSeconds restarts polling at the new interval", async (t) => {
  const srv = await feedServer();
  t.after(srv.close);
  const timers = fakeTimers();
  const s = settings();
  const pi = fakePi();
  registerQuota(pi, s, { load: srv.load, timers });
  s.set("quotaRefreshSeconds", 30);
  assert.equal(timers.intervals.size, 0);
  pi.emit("session_start", { reason: "startup" }, { mode: "tui" });
  s.set("quotaRefreshSeconds", 120);
  assert.deepEqual([...timers.intervals.values()].map((x) => x.ms), [120_000]);
  pi.emit("session_shutdown", { reason: "quit" });
});

test("an unparseable reset time is left out, not shown as soon", () => {
  const q = { label: "Daily", percentRemaining: 10, status: "warning", resetsAt: "not a date" };
  assert.equal(compact([{ id: "x", throttledUntil: "junk", quotas: [q] }]), "x: daily 10% (warning) [throttled, last known]");
  assert.equal(full({ providers: [{ id: "x", quotas: [q] }] }), "x\n  Daily: 10% left, warning");
});

test("a provider without a status has no dangling colon in /quota", () => {
  assert.equal(full({ providers: [{ id: "x", quotas: [] }] }), "x");
});

test("the provider filter ignores case", async (t) => {
  const srv = await feedServer();
  t.after(srv.close);
  const pi = fakePi();
  registerQuota(pi, settings(), { load: srv.load, timers: fakeTimers() });
  const text = (await pi.tools.get_quotas.execute("id", { provider: "Claude" })).content[0].text;
  assert.equal(text, "claude (Max): session 78% · weekly 76%");
});

test("the provider filter accepts Claude aliases case-insensitively", async () => {
  const pi = fakePi();
  registerQuota(pi, settings(), { load: async () => FEED, timers: fakeTimers() });
  for (const provider of ["claude", "Claude", "anthropic", "ANTHROPIC"]) {
    const result = await pi.tools.get_quotas.execute("id", { provider });
    assert.equal(result.content[0].text, "claude (Max): session 78% · weekly 76%");
  }
});

test("the provider filter accepts OpenAI aliases for codex", async () => {
  const pi = fakePi();
  const feed = { providers: [{ id: "codex", quotas: [{ label: "Weekly", percentRemaining: 24, status: "healthy" }] }] };
  registerQuota(pi, settings(), { load: async () => feed, timers: fakeTimers() });
  for (const provider of ["codex", "openai", "openai-codex", "OpenAI"]) {
    const result = await pi.tools.get_quotas.execute("id", { provider });
    assert.equal(result.content[0].text, "codex: weekly 24%");
  }
});

test("invalidate drops a fresh cached feed and notifies listeners", async () => {
  let calls = 0;
  const c = createQuotaClient({ load: async () => (calls++, FEED), refreshMs: () => 60_000, timers: fakeTimers() });
  const heard = [];
  c.onFeed((feed) => heard.push(feed));
  await c.get();
  await c.get();
  assert.equal(calls, 1);
  c.invalidate();
  assert.deepEqual(heard, [FEED, undefined]);
  assert.equal(await c.get(), FEED);
  assert.equal(calls, 2);
});

test("/quota refresh bypasses a fresh cache", async () => {
  let calls = 0;
  const pi = fakePi();
  registerQuota(pi, settings(), { load: async () => (calls++, FEED), timers: fakeTimers() });
  const notes = [];
  const ctx = { ui: { notify: (message, type) => notes.push([message, type]) } };
  await pi.commands.quota.handler("", ctx);
  await pi.commands.quota.handler("", ctx);
  assert.equal(calls, 1);
  await pi.commands.quota.handler("refresh", ctx);
  assert.equal(calls, 2);
  assert.deepEqual(notes.map(([, type]) => type), ["warning", "warning", "warning"]);
});

test("service backoff prevents forced fetches until its deadline", async () => {
  let now = 0, calls = 0;
  const throttled = { providers: [{ id: "codex", unavailable: "throttled", quotas: [] }], retryAt: 300_000 };
  const c = createQuotaClient({
    load: async () => (++calls, throttled), refreshMs: () => 60_000,
    timers: fakeTimers(), now: () => now,
  });
  assert.equal(await c.get(), throttled);
  now = 120_000;
  assert.equal(await c.get({ force: true }), throttled);
  assert.equal(calls, 1);
  now = 300_000;
  await c.get({ force: true });
  assert.equal(calls, 2);
});

test("group emits partial success before get settles, preserves it on failure, and returns null when all fail", async () => {
  const fast = { providers: [{ id: "codex", quotas: [] }] };
  const slow = lateLoad();
  let failFast = false;
  const group = createQuotaGroup({
    codex: createQuotaClient({ load: async () => { if (failFast) throw new Error("offline"); return fast; }, refreshMs: () => 0, timers: fakeTimers() }),
    claude: client(slow),
  });
  const heard = [];
  group.onFeed((feed) => heard.push(feed));
  let settled = false;
  const pending = group.get().then((feed) => (settled = true, feed));
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  assert.deepEqual(heard.at(-1), fast);
  slow.settle(new Error("offline"));
  const partial = await pending;
  assert.deepEqual(partial.providers[0], fast.providers[0]);
  assert.equal(partial.providers[1].id, "claude");
  assert.match(partial.providers[1].unavailable, /Could not fetch/);
  failFast = true;
  const failed = group.get({ force: true });
  slow.settle(new Error("still offline"));
  assert.equal(await failed, null);
  group.stop();
});

test("group caches and forced-refresh backoff are independent in either provider", async () => {
  for (const blocked of ["codex", "claude"]) {
    let now = 0;
    const calls = { codex: 0, claude: 0 };
    const other = blocked === "codex" ? "claude" : "codex";
    const group = createQuotaGroup(Object.fromEntries(Object.keys(calls).map((id) => [id, createQuotaClient({
      load: async () => (++calls[id], { providers: [{ id, quotas: [] }], ...(id === blocked ? { retryAt: 300_000 } : {}) }),
      refreshMs: () => 60_000, now: () => now, timers: fakeTimers(),
    })])));
    await group.get();
    await group.get();
    assert.deepEqual(calls, { codex: 1, claude: 1 });
    now = 120_000;
    await group.get({ force: true });
    assert.equal(calls[blocked], 1);
    assert.equal(calls[other], 2);
    now = 300_000;
    await group.get({ force: true });
    assert.equal(calls[blocked], 2);
    assert.equal(calls[other], 3);
    group.stop();
  }
});

test("group ignores late results after invalidate and stop, and removes child listeners", async () => {
  const loader = lateLoad();
  const child = client(loader);
  const original = child.onFeed;
  let subscriptions = 0;
  child.onFeed = (listener) => {
    subscriptions++;
    const off = original(listener);
    return () => { subscriptions--; off(); };
  };
  const group = createQuotaGroup({ claude: child });
  const heard = [];
  group.onFeed((feed) => heard.push(feed));
  const old = group.get();
  const settleOld = loader.settle;
  group.invalidate();
  const fresh = group.get();
  const feed = { providers: [{ id: "claude", quotas: [] }] };
  loader.settle(feed);
  await fresh;
  settleOld({ providers: [{ id: "stale", quotas: [] }] });
  await old;
  assert.deepEqual(await group.get(), feed);
  const pending = group.get({ force: true });
  group.stop();
  group.stop();
  assert.equal(subscriptions, 0);
  const before = heard.length;
  loader.settle({ providers: [{ id: "late", quotas: [] }] });
  await pending;
  await new Promise((r) => setImmediate(r));
  assert.equal(heard.length, before);
  assert.deepEqual(await group.get(), feed);
  assert.equal(subscriptions, 1);
  group.stop();
});

test("real registration uses both endpoints, reports every window, and retains caches on model selection", async () => {
  const pi = fakePi(), s = settings(), timers = fakeTimers();
  const hits = [], auth = [];
  const token = `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } })).toString("base64url")}.x`;
  const registry = {
    getAll: () => [{ provider: "openai-codex" }, { provider: "anthropic" }],
    isUsingOAuth: () => true,
    getProviderAuth: async (id) => (auth.push(id), { source: "OAuth", auth: { apiKey: id === "anthropic" ? "claude-token" : token } }),
  };
  let throttleClaude = false;
  const c = registerQuota(pi, s, { timers, now: () => 0, fetch: async (url, options) => {
    hits.push(url);
    assert.equal(options.redirect, "error");
    if (url === "https://api.anthropic.com/api/oauth/usage") {
      assert.equal(options.headers.Authorization, "Bearer claude-token");
      return throttleClaude ? new Response(null, { status: 429, headers: { "retry-after": "300" } }) : Response.json({ five_hour: { utilization: 10 }, seven_day: { utilization: 20 }, seven_day_sonnet: { utilization: 30 }, seven_day_opus: { utilization: 40 } });
    }
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    return Response.json({ rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 }, secondary_window: { used_percent: 50, limit_window_seconds: 604800 } } });
  } });
  const notes = [];
  const ctx = { mode: "tui", modelRegistry: registry, ui: { notify: (text) => notes.push(text) } };
  await pi.commands.quota.handler("", ctx);
  assert.equal(hits.length, 2);
  assert.deepEqual(auth.sort(), ["anthropic", "openai-codex"]);
  assert.match(notes[0], /Codex[\s\S]*5h: 75%[\s\S]*7d: 50%[\s\S]*Claude[\s\S]*5h: 90%[\s\S]*7d: 80%[\s\S]*7d Sonnet: 70%[\s\S]*7d Opus: 60%/);
  pi.emit("model_select", {}, ctx);
  await c.get();
  assert.equal(hits.length, 2, "model selection does not invalidate fresh caches");
  throttleClaude = true;
  await pi.commands.quota.handler("refresh", ctx);
  assert.equal(hits.length, 4, "refresh forces both children");
  await pi.commands.quota.handler("refresh", ctx);
  assert.equal(hits.length, 5, "Claude backoff does not block Codex refresh");
  pi.emit("session_start", {}, ctx);
  assert.equal(timers.intervals.size, 2);
  s.set("quotaRefreshSeconds", 120);
  assert.deepEqual([...timers.intervals.values()].map((t) => t.ms), [120_000, 120_000]);
  pi.emit("session_shutdown");
  pi.emit("session_shutdown");
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.intervals.size, 0);
  assert.equal(timers.timeouts.size, 0);
  assert.equal(s.listeners.size, 0);
});

// Polls the event loop for loopback I/O; returns as soon as cond holds.
async function waitFor(cond) {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setTimeout(r, 2));
  assert.ok(cond(), "condition never held");
}

test("a fetch aborted by invalidate never repopulates the cache", async () => {
  // A loader that ignores its abort signal: the invalidated reply lands late.
  let releaseOld;
  const old = { providers: [{ id: "old", quotas: [] }] }, fresh = { providers: [{ id: "new", quotas: [] }] };
  const replies = [new Promise((r) => (releaseOld = () => r(old))), Promise.resolve(fresh)];
  const load = () => replies.shift();
  const c = createQuotaClient({ load, refreshMs: () => 60_000, timers: fakeTimers() });
  const stale = c.get();
  c.invalidate();
  assert.equal((await c.get()).providers[0].id, "new");
  releaseOld();
  await stale;
  assert.equal((await c.get()).providers[0].id, "new");
});

// A loader that ignores its abort signal; settle(value) replies, settle(error) fails.
function lateLoad() {
  const f = { calls: 0 };
  f.load = () => (f.calls++, new Promise((resolve, reject) => (f.settle = (v) => (v instanceof Error ? reject(v) : resolve(v)))));
  return f;
}

test("a fetch that settles after stop never touches the cache or its listeners", async () => {
  for (const reply of [new Error("fetch failed"), { providers: [{ id: "late", quotas: [] }] }]) {
    const f = lateLoad();
    const c = createQuotaClient({ load: f.load, refreshMs: () => 60_000, timers: fakeTimers() });
    const heard = [];
    c.onFeed((feed) => heard.push(feed));
    const p = c.get();
    c.stop();
    f.settle(reply);
    assert.equal(await p, null);
    assert.deepEqual(heard, [], "no settle after stop");
  }
});

test("timeout bounds the caller even if credential resolution ignores cancellation", async () => {
  const timers = fakeTimers();
  let resolveLoad;
  const fresh = { providers: [{ id: "fresh", quotas: [] }] };
  let calls = 0;
  const load = () => ++calls === 1 ? new Promise((r) => (resolveLoad = () => r(fresh))) : Promise.resolve(fresh);
  const c = createQuotaClient({ load, refreshMs: () => 60_000, timers });
  const heard = [];
  c.onFeed((feed) => heard.push(feed));
  const p = c.get();
  await waitFor(() => resolveLoad);
  timers.fireTimeouts();
  assert.equal(await p, null, "settles before the uncancellable loader does");
  assert.deepEqual(heard, [null]);
  resolveLoad();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(heard, [null], "a late result cannot repopulate the cache");
  assert.equal(await c.get(), fresh, "the next call starts a new load");
  assert.equal(calls, 2);
});
