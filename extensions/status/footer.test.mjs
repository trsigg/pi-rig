// Footer module tests: colours, text safety, usage and context bookkeeping,
// TTFT/TPS, the git dirty check's debounce, overlap and shutdown, per-instance
// state, and the quota mirror. Fake pi, fake timers, fake git; no sleeps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "../../tests/fixtures/tool-display/pi-tui.mjs"; // before modules that draw with pi-tui

// Settings are a process-wide singleton rooted at the agent dir: keep it off ~/.pi.
const agentDir = mkdtempSync(join(tmpdir(), "pi-rig-status-footer-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => rmSync(agentDir, { recursive: true, force: true }));

const { footerLines, layoutFooter, registerFooter, tokens, GIT_DEBOUNCE_MS } = await import("./footer.ts");
const { default: status } = await import("./index.ts");
const { rigSettings } = await import("../../shared/settings/index.ts");

// Colours show as <role>text</role>; dim stays plain so the text reads as on screen.
const THEME = { fg: (role, s) => (role === "dim" ? s : `<${role}>${s}</${role}>`) };
const flush = () => new Promise((r) => setImmediate(r));
const isQuota = (segment) => segment === "Q unavailable" || /^(?:<[^>]+>)?(?:codex|claude) /.test(segment);
// Waits a bounded number of event-loop turns for a condition (no timers involved).
async function settle(ok, what) {
  for (let i = 0; i < 100 && !ok(); i++) await flush();
  assert.ok(ok(), what);
}
const usage = (input, output, cacheRead = 0, cost = 0) => ({ input, output, cacheRead, cacheWrite: 0, cost: { total: cost } });
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
const FEED = {
  providers: [
    { id: "claude", quotas: [{ label: "Session", percentRemaining: 78, status: "healthy" }] },
    { id: "codex", quotas: [{ label: "Weekly", percentRemaining: 30, status: "healthy" }, { label: "Credits", percentRemaining: null, balanceRemaining: 0, balanceUnit: "credits", status: "healthy" }] },
    { id: "cursor", quotas: [{ label: "Month", percentRemaining: 10, status: "low" }] },
    { id: "gone", unavailable: "logged out", quotas: [] },
  ],
};

function fakeTimers() {
  const pending = new Map();
  let id = 0;
  return {
    pending,
    setTimeout: (fn, ms) => (pending.set(++id, { fn, ms }), id),
    clearTimeout: (i) => pending.delete(i),
    fire() {
      const due = [...pending.values()];
      pending.clear();
      for (const t of due) t.fn();
    },
  };
}

function fakePi() {
  const handlers = {};
  const commands = {};
  return {
    handlers,
    commands,
    thinking: "high",
    on: (name, fn) => (handlers[name] ??= []).push(fn),
    events: {
      bus: {},
      on(channel, fn) {
        const list = (this.bus[channel] ??= new Set()).add(fn);
        return () => list.delete(fn);
      },
      emit(channel, data) {
        for (const fn of this.bus[channel] ?? []) fn(data);
      },
    },
    getThinkingLevel() {
      return this.thinking;
    },
    registerTool() {},
    registerCommand: (name, c) => (commands[name] = c),
  };
}

// A session driving the handlers `register(pi)` installed. ctx.cwd differs from
// the session's cwd on purpose: the footer must use the session's.
function session(pi, { trusted = true, mode = "tui", branch = [], gitBranch = "main", cwd = "/repo", model = "m1", provider = "anthropic" } = {}) {
  const s = { renders: 0, getBranch: 0, contextUsage: 0, percent: 5, component: undefined, notes: [], gitBranch, statuses: new Map() };
  const ctx = {
    mode,
    cwd: "/launched-here",
    isProjectTrusted: () => trusted,
    model: { id: model, provider },
    getContextUsage: () => (s.contextUsage++, { percent: s.percent }),
    sessionManager: { getBranch: () => (s.getBranch++, branch), getCwd: () => cwd },
    ui: {
      notify: (text) => s.notes.push(text),
      setFooter: (factory) => (s.component = s.mount(factory)),
    },
  };
  s.ctx = ctx;
  // Fires the same callback the footer subscribes with footerData.onBranchChange,
  // so tests can simulate a branch change the way pi-tui's footer data provider does.
  s.fireBranchChange = () => s.onBranchChange?.();
  s.mount = (factory) => {
    const tui = { requestRender: () => s.renders++ };
    return factory(tui, THEME, {
      getGitBranch: () => s.gitBranch,
      getExtensionStatuses: () => s.statuses,
      onBranchChange: (cb) => ((s.onBranchChange = cb), () => {}),
    });
  };
  s.emit = async (type, event = {}) => {
    for (const fn of pi.handlers[type] ?? []) await fn({ type, ...event }, ctx);
  };
  s.lines = () => s.component.render(1000);
  return s;
}

function gitHarness(options) {
  const pi = fakePi();
  const timers = fakeTimers();
  const gits = [];
  registerFooter(pi, { timers, gitDirty: (cwd, signal) => new Promise((resolve) => gits.push({ cwd, signal, resolve })) });
  return { pi, timers, gits, s: session(pi, options) };
}

test("colours: quota headroom, context fill, thinking level and the dirty mark", () => {
  const snap = (over) => ({ model: "m1", thinking: "xhigh", totals: ZERO, contextPercent: 5, cwd: "~/r", branch: "main", dirty: true, feed: FEED, ...over });
  const [top, bottom] = footerLines(snap({}), THEME);
  assert.equal(top, "<accent>m1</accent> <thinkingXhigh>xhigh</thinkingXhigh>  │  in 0 out 0 cache -- $0.000  │  <accent>ctx [█░░░░░░░░░] 5%</accent>");
  assert.equal(bottom, "~/r <accent>main</accent><warning>*</warning>  │  <text>claude Session:78%</text> · <warning>codex Weekly:30%</warning> · <error>cursor Month:10%</error> · gone unavailable (/quota)  │  TTFT -- · TPS --");
  assert.match(footerLines(snap({ contextPercent: 70 }), THEME)[0], /<warning>ctx \[███████░░░\] 70%<\/warning>$/);
  assert.match(footerLines(snap({ contextPercent: 90 }), THEME)[0], /<error>ctx \[█████████░\] 90%<\/error>$/);
  assert.match(footerLines(snap({ contextPercent: null }), THEME)[0], /│  ctx --$/);
  assert.equal(footerLines(snap({ feed: null, dirty: false }), THEME)[1], "~/r <accent>main</accent>  │  Q unavailable  │  TTFT -- · TPS --");
  assert.equal(footerLines(snap({ feed: undefined, branch: null }), THEME)[1], "~/r  │  TTFT -- · TPS --");
});

test("quota display follows the active provider, including unsupported providers and failures", () => {
  const snap = { totals: ZERO, contextPercent: 0, cwd: "~", branch: null, dirty: null, feed: FEED };
  const bottom = (provider, feed = FEED) => footerLines({ ...snap, provider, feed }, THEME)[1];
  for (const provider of ["openai", "openai-codex"]) {
    assert.equal(bottom(provider), "~  │  <warning>codex Weekly:30%</warning>  │  TTFT -- · TPS --", provider);
    assert.match(bottom(provider, null), /Q unavailable/);
  }
  assert.equal(bottom("anthropic"), "~  │  <text>claude Session:78%</text>  │  TTFT -- · TPS --");
  assert.match(bottom("anthropic", null), /Q unavailable/);
  for (const provider of ["unsupported", "faux", "", null]) {
    for (const feed of [FEED, null, undefined, { providers: [{ id: "claude", quotas: [], unavailable: "failed" }] }]) {
      const rendered = footerLines({ ...snap, provider, feed }, THEME)[1];
      assert.equal(rendered, "~  │  TTFT -- · TPS --", `${provider}: ${JSON.stringify(feed)}`);
    }
  }
  const failures = { providers: [{ id: "codex", quotas: [], unavailable: "failed" }, { id: "claude", quotas: [], unavailable: "failed" }] };
  assert.equal(bottom("openai", failures), "~  │  codex unavailable (/quota)  │  TTFT -- · TPS --");
  assert.equal(bottom("anthropic", failures), "~  │  claude unavailable (/quota)  │  TTFT -- · TPS --");
  assert.match(bottom(undefined), /claude.*codex.*cursor.*gone/, "omitted provider preserves standalone formatting");
});

test("Claude family buckets only appear for the selected model; generic windows always remain", () => {
  const feed = { providers: [{ id: "claude", quotas: [
    { label: "5h", percentRemaining: 80, status: "healthy" },
    { label: "7d", percentRemaining: 70, status: "healthy" },
    { label: "7d Sonnet", percentRemaining: 40, status: "healthy" },
    { label: "7d Opus", percentRemaining: 5, status: "low", resetsAt: "2026-06-01T13:00:00Z" },
  ] }] };
  const snap = { totals: ZERO, contextPercent: 0, cwd: "~", branch: null, dirty: null, feed, now: Date.parse("2026-06-01T12:00:00Z") };
  for (const [model, quota] of [
    ["claude-sonnet-4-6", "<warning>claude 5h:80% 7d:70% 7d Sonnet:40%</warning>"],
    ["Claude-Opus-4-6", "<error>claude 5h:80% 7d:70% 7d Opus:5%↻1h</error>"],
    ["claude-haiku-4-5", "<text>claude 5h:80% 7d:70%</text>"],
    [undefined, "<text>claude 5h:80% 7d:70%</text>"],
  ]) {
    assert.equal(footerLines({ ...snap, provider: "anthropic", model }, THEME)[1], `~  │  ${quota}  │  TTFT -- · TPS --`, model);
  }
  assert.match(footerLines({ ...snap, model: "claude-sonnet-4-6" }, THEME)[1], /7d Sonnet:40% 7d Opus:5%↻1h/, "standalone formatting still shows every bucket");
  assert.doesNotMatch(footerLines({ ...snap, provider: "openai", model: "sonnet" }, THEME)[1], /claude|7d Sonnet|7d Opus/);
});

test("quota colour and resets use exact percentages, not rounded text", () => {
  const now = Date.parse("2026-06-01T12:00:00Z");
  const resetsAt = "2026-06-01T13:14:00Z";
  const feed = { providers: [
    { id: "a", quotas: [{ label: "x", percentRemaining: 19.6, resetsAt, status: "low" }] },
    { id: "b", quotas: [{ label: "x", percentRemaining: 49.7, resetsAt, status: "healthy" }] },
    { id: "c", quotas: [{ label: "x", percentRemaining: 20, resetsAt, status: "healthy" }] },
  ] };
  const bottom = footerLines({ totals: ZERO, contextPercent: 0, cwd: "~", branch: null, dirty: null, feed, now }, THEME)[1];
  assert.equal(bottom, "~  │  <error>a x:20%↻1h14m</error> · <warning>b x:50%</warning> · <warning>c x:20%</warning>  │  TTFT -- · TPS --");
});

test("quota buckets show labels, remaining amounts and deterministic resets; unavailable and no-data providers stay visible", () => {
  const now = Date.parse("2026-06-01T12:00:00Z");
  const feed = {
    providers: [
      { id: "claude", quotas: [
        { label: "Session", percentRemaining: 78, resetsAt: "2026-06-01T13:30:00Z", status: "healthy" },
        { label: "Weekly", percentRemaining: 41, resetsAt: "2026-06-03T15:00:00Z", status: "healthy" },
      ] },
      { id: "codex", quotas: [
        { label: "5h", percentRemaining: 16, resetsAt: "2026-06-01T13:14:00Z", status: "low" },
        { label: "7d", percentRemaining: 12, resetsAt: "2026-06-03T15:00:00Z", status: "low" },
      ] },
      { id: "soon", quotas: [{ label: "Session", percentRemaining: 0, resetsAt: "2026-06-01T11:59:00Z", status: "depleted" }] },
      { id: "gone", unavailable: "logged out", quotas: [{ label: "Old", percentRemaining: 99, status: "healthy" }] },
      { id: "balance", quotas: [{ label: "Credits", percentRemaining: null, balanceRemaining: 12, balanceUnit: "credits", status: "healthy" }] },
      { id: "empty", quotas: [] },
    ],
  };
  const bottom = footerLines({ totals: ZERO, contextPercent: 0, cwd: "~", branch: null, dirty: null, feed, now }, THEME)[1];
  assert.equal(bottom, "~  │  <warning>claude Session:78% Weekly:41%</warning> · <error>codex 5h:16%↻1h14m 7d:12%↻2d3h</error> · <error>soon Session:0%↻soon</error> · gone unavailable (/quota) · balance no data · empty no data  │  TTFT -- · TPS --");
});

test("an unknown thinking level draws in the off colour instead of throwing", () => {
  const known = /^thinking(Off|Minimal|Low|Medium|High|Xhigh|Max)$/;
  const strict = { fg: (role, s) => (role.startsWith("thinking") && !known.test(role) ? assert.fail(`unknown role ${role}`) : THEME.fg(role, s)) };
  const top = footerLines({ thinking: "turbo", totals: ZERO, contextPercent: 0, cwd: "~", branch: null, dirty: null }, strict)[0];
  assert.match(top, /^<thinkingOff>turbo<\/thinkingOff>/);
});

test("cwd, branch, model and provider ids are drawn as plain text", () => {
  const evil = "\x1b[31mred\x1b]0;title\x07\nx";
  const feed = { providers: [{ id: evil, quotas: [{ label: "x", percentRemaining: 90, status: "healthy" }] }] };
  const [top, bottom] = footerLines({ model: evil, totals: ZERO, contextPercent: 0, cwd: `~/${evil}`, branch: evil, dirty: null, feed }, THEME);
  assert.equal(top.split("  │  ")[0], "<accent>red x</accent>");
  assert.equal(bottom.split("  │  ").slice(0, 2).join("  │  "), "~/red x <accent>red x</accent>  │  <text>red x x:90%</text>");
});

test("token counts switch unit where the rounded text does", () => {
  assert.deepEqual(
    [999, 1000, 9949, 9950, 9999, 10_000, 999_499, 999_500, 9_949_999, 9_950_000].map(tokens),
    ["999", "1.0k", "9.9k", "10k", "10k", "10k", "999k", "1.0M", "9.9M", "10M"],
  );
});

test("usage and context: counted at start, on compaction and per message, never per draw", async () => {
  const branch = [
    { type: "message", message: { role: "user" } },
    { type: "message", message: { role: "assistant", usage: usage(1000, 200, 3000, 0.5) } },
    { type: "compaction", usage: usage(500, 100) },
  ];
  const { s } = gitHarness({ branch, trusted: false });
  await s.emit("session_start");
  assert.match(s.lines()[0], /in 1\.5k out 300 cache 67% \$0\.500  │  <accent>ctx \[█░░░░░░░░░\] 5%/);
  s.lines();
  s.lines();
  assert.equal(s.getBranch, 1, "draws do not rescan the session");
  assert.equal(s.contextUsage, 1, "draws do not rebuild the context");

  s.percent = 72;
  await s.emit("message_end", { message: { role: "toolResult", usage: usage(2000, 0, 0, 0.25) } });
  await s.emit("message_end", { message: { role: "user" } });
  assert.match(s.lines()[0], /in 3\.5k out 300 cache 46% \$0\.750  │  <warning>ctx \[███████░░░\] 72%/);
  assert.equal(s.getBranch, 1);
  assert.equal(s.contextUsage, 3);

  await s.emit("session_compact");
  assert.match(s.lines()[0], /in 1\.5k out 300/, "a recount replaces the running totals");
  assert.equal(s.getBranch, 2);
});

test("usage: a finished subagent's saved tokens and cost count, and its end event recounts; shutdown stops listening", async () => {
  const branch = [
    { type: "message", message: { role: "assistant", usage: usage(1000, 200, 0, 0.5) } },
    { type: "custom", customType: "rig.subagent.usage", data: { tokens: 4200, cost: 0.25, input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0 } },
    // Saved before the split was kept: its cost still counts.
    { type: "custom", customType: "rig.subagent.usage", data: { tokens: 9000, cost: 0 } },
  ];
  const { pi, s } = gitHarness({ branch, trusted: false });
  await s.emit("session_start");
  assert.match(s.lines()[0], /in 2\.0k out 400 cache 60% \$0\.750/);

  branch.push({ type: "custom", customType: "rig.subagent.usage", data: { tokens: 10, cost: 0.125 } });
  pi.events.emit("subagents:completed", { id: "a" });
  assert.match(s.lines()[0], /\$0\.875/);
  branch.push({ type: "custom", customType: "rig.subagent.usage", data: { tokens: 10, cost: 0.125 } });
  pi.events.emit("subagents:failed", { id: "b" });
  assert.match(s.lines()[0], /\$1\.000/);

  await s.emit("session_shutdown");
  assert.equal([...Object.values(pi.events.bus)].reduce((n, l) => n + l.size, 0), 0);
});

test("the per-width render cache never serves a stale line: model, thinking, branch, quota and usage each invalidate it", async () => {
  const pi = fakePi();
  const footer = registerFooter(pi, { gitDirty: async () => null });
  const s = session(pi, { trusted: false, model: "m1" });
  await s.emit("session_start");
  // s.lines() always renders at width 1000 (see the helper above): same width every
  // call, so only the cache key (width + version) can explain any change below.

  let before = s.lines()[0];
  s.ctx.model.id = "m2";
  await s.emit("model_select");
  assert.notEqual(s.lines()[0], before, "model");

  before = s.lines()[0];
  pi.thinking = "low";
  await s.emit("thinking_level_select");
  assert.notEqual(s.lines()[0], before, "thinking level");

  before = s.lines()[0];
  s.gitBranch = "feature";
  s.fireBranchChange();
  assert.notEqual(s.lines()[0], before, "branch");

  before = s.lines()[0];
  footer.quotas({ providers: [{ id: "claude", quotas: [{ label: "x", percentRemaining: 5, status: "low" }] }] });
  assert.notEqual(s.lines()[0], before, "quota");

  before = s.lines()[0];
  await s.emit("message_end", { message: { role: "assistant", usage: usage(10, 5) } });
  assert.notEqual(s.lines()[0], before, "usage");

  // Same width, nothing changed since: the cache serves the identical array back.
  const same = s.lines();
  assert.equal(s.lines(), same);
});

test("registered footer snapshots model values at events and switches Claude family buckets at the same width", async () => {
  const pi = fakePi();
  const footer = registerFooter(pi, { gitDirty: async () => null });
  const s = session(pi, { trusted: false, model: "claude-sonnet-4" });
  await s.emit("session_start");
  footer.quotas({ providers: [{ id: "claude", quotas: [
    { label: "5h", percentRemaining: 80, status: "healthy" },
    { label: "7d Sonnet", percentRemaining: 60, status: "healthy" },
    { label: "7d Opus", percentRemaining: 30, status: "healthy" },
  ] }] });
  assert.match(s.lines()[0], /claude 5h:80% 7d Sonnet:60%/);
  assert.doesNotMatch(s.lines()[0], /7d Opus/);
  s.ctx.model.id = "claude-opus-4";
  s.component.invalidate(); // bypass the render cache without measuring again
  assert.match(s.lines()[0], /^<accent>claude-sonnet-4<\/accent>/, "render does not read live context");
  assert.doesNotMatch(s.lines()[0], /7d Opus/);
  await s.emit("model_select");
  assert.match(s.lines()[0], /^<accent>claude-opus-4<\/accent>/);
  assert.match(s.lines()[0], /claude 5h:80% 7d Opus:30%/);
  assert.doesNotMatch(s.lines()[0], /7d Sonnet/);
  s.ctx.model.id = "claude-haiku-4";
  await s.emit("model_select");
  assert.match(s.lines()[0], /claude 5h:80%/);
  assert.doesNotMatch(s.lines()[0], /7d Sonnet|7d Opus/);
  await s.emit("session_shutdown");
});

test("footer combines wide rows and wraps narrow rows only between segments", () => {
  const rows = [["alpha", "beta"], ["gamma", "delta"]];
  assert.deepEqual(layoutFooter(rows, 40, " | ", (s) => s.length), ["alpha | beta | gamma | delta"]);
  assert.deepEqual(layoutFooter(rows, 13, " | ", (s) => s.length), ["alpha | beta", "gamma | delta"]);
  assert.deepEqual(layoutFooter(rows, 8, " | ", (s) => s.length), ["alpha", "beta", "gamma", "delta"]);
  assert.deepEqual(layoutFooter([["oversized"]], 2, " | ", (s) => s.length), ["oversized"]);
});

test("extension statuses are sorted by key, sanitized with colours retained and bypass stale caches", async () => {
  const pi = fakePi();
  registerFooter(pi, { gitDirty: async () => null });
  const s = session(pi, { trusted: false });
  await s.emit("session_start");
  const initial = s.component.render(1000);
  assert.equal(initial.length, 1);
  s.statuses.set("zeta", "Z\nlast");
  s.statuses.set("alpha", "\x1b[2mA\x1b[22m \x1b]8;;x\x07first\t ");
  const changed = s.component.render(1000);
  assert.notEqual(changed, initial);
  assert.ok(changed[0].endsWith("  │  \x1b[2mA\x1b[22m first  │  Z last"));
  assert.equal(s.component.render(1000), changed);
  s.statuses.delete("zeta");
  assert.ok(s.component.render(1000)[0].endsWith("first"));
});

test("TTFT and TPS come from the last reply's timing", async () => {
  const pi = fakePi();
  let now = 0;
  registerFooter(pi, { now: () => now, gitDirty: async () => null });
  const s = session(pi, { trusted: false });
  await s.emit("session_start");
  now = 1000;
  await s.emit("before_provider_request", { payload: {} });
  now = 1250;
  await s.emit("message_update");
  assert.match(s.lines()[0], /TTFT 250ms · TPS --$/);
  now = 3250;
  await s.emit("message_update");
  await s.emit("message_end", { message: { role: "assistant", usage: usage(10, 100) } });
  assert.match(s.lines()[0], /TTFT 250ms · TPS 50\.0$/);
});

test("git: debounced after tool calls, never two at once, stopped by shutdown", async () => {
  const { timers, gits, s } = gitHarness();
  await s.emit("session_start");
  await settle(() => gits.length === 1, "checked once at start");
  gits[0].resolve(false);
  await flush();
  assert.doesNotMatch(s.lines()[0], /\*/);

  for (let i = 0; i < 3; i++) await s.emit("tool_execution_end");
  assert.equal(gits.length, 1, "nothing runs before the debounce");
  assert.deepEqual([...timers.pending.values()].map((t) => t.ms), [GIT_DEBOUNCE_MS], "one timer for a burst");
  timers.fire();
  await settle(() => gits.length === 2);

  await s.emit("tool_execution_end");
  timers.fire();
  await flush();
  assert.equal(gits.length, 2, "no second git while one runs");
  const before = s.renders;
  gits[1].resolve(true);
  await settle(() => gits.length === 3, "the request made during the run runs after it");
  assert.match(s.lines()[0], /main<\/accent><warning>\*<\/warning>/);
  assert.ok(s.renders > before, "a result redraws the footer");

  await s.emit("tool_execution_end");
  assert.equal(timers.pending.size, 1);
  await s.emit("session_shutdown");
  assert.equal(timers.pending.size, 0, "shutdown clears the debounce timer");
  assert.ok(gits[2].signal.aborted, "shutdown aborts the running git");
  gits[2].resolve(false);
  await flush();
  assert.match(s.lines()[0], /\*/, "an aborted result is dropped");
  await s.emit("tool_execution_end");
  await s.emit("session_shutdown");
  assert.equal(timers.pending.size, 0);
  assert.equal(gits.length, 3);
});

test("git runs in the session's cwd, the one the footer shows", async () => {
  const { gits, s } = gitHarness({ cwd: "/work/tree" });
  await s.emit("session_start");
  await settle(() => gits.length === 1);
  assert.equal(gits[0].cwd, "/work/tree");
  assert.match(s.lines()[0], /│  \/work\/tree <accent>main/);
  gits[0].resolve(false);
  await s.emit("session_shutdown");
});

test("a new session's git waits until the old git has exited, in this footer and in another", async () => {
  const { gits, s } = gitHarness();
  await s.emit("session_start");
  await settle(() => gits.length === 1);
  await s.emit("session_start"); // session replaced: the old git is aborted but may still be exiting
  assert.ok(gits[0].signal.aborted);
  const other = gitHarness(); // another instance, e.g. after /new or /reload
  await other.s.emit("session_start");
  await flush();
  await flush();
  assert.equal(gits.length + other.gits.length, 1, "no git starts while the old one runs");
  gits[0].resolve(null);
  await settle(() => other.gits.length === 1, "the other footer, queued first, runs once the old git exits");
  await flush();
  assert.equal(gits.length, 1, "and the replacement session waits its turn");
  other.gits[0].resolve(false);
  await settle(() => gits.length === 2, "then the replacement session checks");
  gits[1].resolve(false);
  await s.emit("session_shutdown");
  await other.s.emit("session_shutdown");
});

test("git never runs in an untrusted project or outside the TUI", async () => {
  for (const options of [{ trusted: false }, { mode: "print" }]) {
    const { timers, gits, s } = gitHarness(options);
    await s.emit("session_start");
    await s.emit("tool_execution_end");
    await flush();
    assert.equal(timers.pending.size, 0);
    assert.equal(gits.length, 0);
  }
  const { s } = gitHarness({ mode: "print" });
  await s.emit("session_start");
  assert.equal(s.component, undefined, "no footer outside the TUI");
});

test("a non-TUI session start stops the previous session's git", async () => {
  const { pi, timers, gits, s } = gitHarness();
  await s.emit("session_start");
  await settle(() => gits.length === 1);
  await s.emit("tool_execution_end");
  assert.equal(timers.pending.size, 1);
  const print = session(pi, { mode: "print" });
  await print.emit("session_start");
  assert.equal(timers.pending.size, 0, "the debounce timer is cleared");
  assert.ok(gits[0].signal.aborted, "the running git is aborted");
  gits[0].resolve(true);
  await print.emit("tool_execution_end");
  await flush();
  assert.equal(timers.pending.size, 0);
  assert.equal(gits.length, 1);
});

test("disposing an old footer component does not silence the new one", async () => {
  const pi = fakePi();
  const footer = registerFooter(pi, { gitDirty: async () => null });
  const s = session(pi, { trusted: false });
  await s.emit("session_start");
  const first = s.component;
  await s.emit("session_start"); // Pi mounts the new footer, then disposes the old one
  first.dispose();
  const before = s.renders;
  footer.quotas(FEED);
  assert.ok(s.renders > before, "the new footer still redraws");
});

test("two sessions in one process keep their own timing and usage", async () => {
  let now = 0;
  const [a, b] = [fakePi(), fakePi()];
  registerFooter(a, { now: () => now, gitDirty: async () => null });
  registerFooter(b, { now: () => now, gitDirty: async () => null });
  const [sa, sb] = [session(a, { trusted: false }), session(b, { trusted: false })];
  await sa.emit("session_start");
  await sb.emit("session_start");
  now = 1000;
  await sa.emit("before_provider_request");
  now = 5000;
  await sb.emit("before_provider_request");
  now = 5100;
  await sa.emit("message_update");
  await sb.emit("message_update");
  await sa.emit("message_end", { message: { role: "assistant", usage: usage(7, 1) } });
  assert.match(sa.lines()[0], /TTFT 4\.1s/);
  assert.match(sb.lines()[0], /TTFT 100ms/);
  assert.match(sa.lines()[0], /in 7 out 1/);
  assert.match(sb.lines()[0], /in 0 out 0/);
});

test("the footer mirrors quota feeds, failures and stale drops; model selection preserves cached feeds and in-flight loads", async () => {
  let clock = 0;
  let reply = () => FEED;
  let fetches = 0;
  let tick;
  const quotaTimers = { ...fakeTimers(), setInterval: (fn) => ((tick = fn), 1), clearInterval() {} };
  const pi = fakePi();
  status(pi, { load: async (signal) => (fetches++, reply(signal)), now: () => clock, quotaTimers, gitDirty: async () => null });
  const s = session(pi, { trusted: false });
  const quotas = () => s.lines()[0].split("  │  ").find(isQuota);
  const poll = async () => {
    const n = fetches;
    tick ? tick() : await s.emit("session_start"); // a TUI session start polls, then every tick
    await settle(() => fetches === n + 1);
    await flush();
    await flush();
  };
  const quota = async () => {
    await pi.commands.quota.handler("", s.ctx);
    return s.notes.at(-1);
  };
  try {
    await poll();
    const shown = "<text>claude Session:78%</text>";
    assert.equal(quotas(), shown);

    reply = () => {
      throw new TypeError("fetch failed");
    };
    clock = 30_000;
    await poll();
    assert.equal(quotas(), shown, "a failure inside the refresh interval keeps the feed, as the client does");
    assert.match(await quota(), /^claude/, "/quota agrees");

    clock = 61_000;
    await poll();
    assert.equal(quotas(), "Q unavailable");
    assert.match(await quota(), /unavailable/, "/quota agrees");

    reply = () => FEED;
    await poll();
    assert.equal(quotas(), shown);
    const cachedFetches = fetches;
    s.ctx.model.id = "gpt-5";
    s.ctx.model.provider = "openai-codex";
    await s.emit("model_select");
    assert.equal(quotas(), "<warning>codex Weekly:30%</warning>", "the newly selected provider's cached quota is visible immediately");
    assert.match(s.lines()[0], /^<accent>gpt-5<\/accent>/, "the model label updates at the same width");
    assert.doesNotMatch(s.lines()[0], /claude/, "the old provider is hidden");
    assert.equal(fetches, cachedFetches, "a switch does not refetch a fresh feed");

    s.ctx.model = { id: "other-model", provider: "unsupported" };
    await s.emit("model_select");
    assert.equal(quotas(), undefined, "unsupported models hide cached quotas");
    s.ctx.model = undefined;
    await s.emit("model_select");
    assert.equal(quotas(), undefined, "no selected model hides quotas too");
    assert.doesNotMatch(s.lines()[0], /gpt-5|other-model/, "no model label leaks from the previous selection");
    s.ctx.model = { id: "claude-sonnet-4", provider: "anthropic" };
    await s.emit("model_select");
    assert.equal(quotas(), shown, "switching back reuses the feed");
    assert.equal(fetches, cachedFetches);

    let oldSignal, finishOld;
    reply = (signal) => new Promise((resolve) => ((oldSignal = signal), (finishOld = resolve)));
    tick();
    await settle(() => fetches === cachedFetches + 1, "a load is in flight");
    clock += 61_000; // stale cache: a switch must join, not restart, the request
    s.ctx.model = { id: "gpt-5", provider: "openai" };
    await s.emit("model_select");
    assert.equal(oldSignal.aborted, false, "model selection leaves the old load running");
    assert.equal(fetches, cachedFetches + 1, "model selection joins the in-flight request");
    assert.equal(quotas(), "<warning>codex Weekly:30%</warning>", "cached data stays visible while refreshing");
    finishOld({ providers: [{ id: "codex", quotas: [{ label: "7d", percentRemaining: 88, status: "healthy" }] }] });
    await settle(() => quotas() === "<text>codex 7d:88%</text>", "the shared load updates the selected provider");
  } finally {
    await s.emit("session_shutdown");
  }
  // Quotas cost prompt tokens only through get_quotas: nothing shapes the prompt or context.
  for (const name of ["before_agent_start", "context", "input"]) assert.equal(pi.handlers[name], undefined, name);
});

test("a hung quota fetch that times out drops a stale feed from the footer, as the client does", async () => {
  let clock = 0;
  let mode = "ok";
  let fetches = 0;
  let tick;
  const timers = { ...fakeTimers(), setInterval: (fn) => ((tick = fn), 1), clearInterval() {} };
  const load = (signal) => {
    fetches++;
    if (mode === "ok") return Promise.resolve(FEED);
    if (mode === "fail") return Promise.reject(new TypeError("load failed"));
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  };
  const pi = fakePi();
  status(pi, { load, now: () => clock, quotaTimers: timers, gitDirty: async () => null });
  const s = session(pi, { trusted: false });
  const quotas = () => s.lines()[0].split("  │  ").find(isQuota);
  try {
    await s.emit("session_start");
    await settle(() => quotas()?.startsWith("<text>claude"), "first feed shown");

    mode = "hang";
    clock = 61_000; // the feed is now stale
    tick();
    await settle(() => fetches === 2);
    assert.match(quotas(), /^<text>claude/, "still shown while the fetch hangs");
    timers.fire(); // the client's 5 s timeout aborts the fetch
    await settle(() => quotas() === "Q unavailable", "the stale feed is dropped on timeout");
    mode = "fail";
    await pi.commands.quota.handler("", s.ctx);
    assert.match(s.notes.at(-1), /unavailable/, "/quota agrees");
  } finally {
    await s.emit("session_shutdown");
  }
});

test("a shut-down footer stops mirroring the quota client", async () => {
  let reply = () => FEED;
  let clock = 0;
  const pi = fakePi();
  status(pi, { load: async () => reply(), now: () => clock, quotaTimers: { ...fakeTimers(), setInterval: () => 1, clearInterval() {} }, gitDirty: async () => null });
  const s = session(pi, { trusted: false });
  const quotas = () => s.lines()[0].split("  │  ").find(isQuota);
  await s.emit("session_start");
  await settle(() => quotas()?.startsWith("<text>claude"), "first feed shown");
  const shown = quotas();
  await s.emit("session_shutdown");
  await s.emit("session_shutdown"); // idempotent
  reply = () => Promise.reject(new TypeError("fetch failed"));
  clock = 61_000;
  const renders = s.renders;
  await pi.commands.quota.handler("", s.ctx); // the client still fetches; the footer must not hear it
  assert.match(s.notes.at(-1), /unavailable/);
  assert.equal(quotas(), shown);
  assert.equal(s.renders, renders);
});

test("quota off: no tool, command, fetch or footer segment", async () => {
  status(fakePi(), { gitDirty: async () => null }); // declares the section
  const section = rigSettings(agentDir).sections().find((x) => x.name === "status");
  section.set("quota", false);
  try {
    let fetches = 0;
    const tools = [];
    const pi = { ...fakePi(), registerTool: (t) => tools.push(t.name) };
    status(pi, { load: async () => (fetches++, FEED), quotaTimers: { ...fakeTimers(), setInterval: () => 1, clearInterval() {} }, gitDirty: async () => null });
    const s = session(pi, { trusted: false });
    await s.emit("session_start");
    await flush();
    assert.deepEqual([tools, Object.keys(pi.commands), fetches], [[], [], 0]);
    assert.ok(!s.lines()[0].split("  │  ").some(isQuota), "no quota segment");
    await s.emit("session_shutdown");
  } finally {
    section.reset("quota");
  }
});
