// Rig status (spec #38): one quota client behind get_quotas, /quota and the
// two-line footer. No quota text is added to agent runs.
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { rigSettings } from "../../shared/settings/index.ts";
import { registerFooter, type FooterDeps } from "./footer.ts";
import { registerQuota, type ClientOptions } from "./quota.ts";

type StatusDeps = FooterDeps & { fetch?: typeof fetch; load?: ClientOptions["load"]; quotaTimers?: ClientOptions["timers"] };

export default function (pi: ExtensionAPI, deps: StatusDeps = {}) {
  const rig = rigSettings(getAgentDir());
  const settings = rig.declare("status", [
    { key: "quota", type: "boolean", default: true, description: "Direct Codex quotas: get_quotas, /quota and footer (applies on /reload)" },
    { key: "quotaRefreshSeconds", type: "integer", min: 5, max: 3600, default: 60, description: "Quota polling interval" },
  ]);
  const footer = registerFooter(pi, deps);
  // Read once: disabling quotas removes the tool, command, polling and footer segment.
  if (!settings.get("quota")) return;
  const off = registerQuota(pi, settings, { fetch: deps.fetch, load: deps.load, now: deps.now, timers: deps.quotaTimers }).onFeed(footer.quotas);
  pi.on("session_shutdown", () => void off()); // idempotent: a second delete is a no-op
}
