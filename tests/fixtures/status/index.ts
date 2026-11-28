// Test-only wrapper for the status TUI tests: makes pi's cwd a clean git repo
// on branch main (before pi's footer looks for one), serves a fixed quota feed
// instead of loading live provider quotas, and replaces the status extension.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createFauxCore, createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import status from "../../../extensions/status/index.ts";

const FEED = {
  providers: [
    { id: "codex", status: "healthy", quotas: [{ label: "5h", percentRemaining: 78, status: "healthy" }, { label: "7d", percentRemaining: 12, status: "low" }] },
  ],
};

export default function (pi: ExtensionAPI) {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  if (!existsSync(".git")) {
    // Once: pi runs extension factories again on /new.
    git("init", "-q", "-b", "main");
    writeFileSync("a.txt", "a\n");
    git("add", "a.txt");
    git("commit", "-q", "-m", "init");
  }
  // The shared harness provider is deliberately unsupported by the footer.
  // Give these tests an offline OpenAI model without changing the shared helper
  // or mutating the real model's provider in an event handler.
  const replies: any[] = JSON.parse(readFileSync(process.env.PI_HARNESS_REPLIES!, "utf8"));
  const core = createFauxCore({ provider: "openai", models: [{ id: "harness-1" }] });
  core.setResponses(replies.map((r) => fauxAssistantMessage(r, {
    stopReason: Array.isArray(r) && r.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
  })));
  // Match the shared harness's deterministic usage accounting.
  const noSystem = (stream: typeof core.stream): typeof core.stream => (model, context, options) =>
    stream(model, { ...context, messages: context.messages.filter((m: any) => m.role !== "system") }, options);
  pi.registerProvider(createProvider({
    id: core.provider,
    auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
    models: core.models,
    api: { stream: noSystem(core.stream), streamSimple: noSystem(core.streamSimple) },
  }));
  status(pi, { load: async () => FEED });
}
