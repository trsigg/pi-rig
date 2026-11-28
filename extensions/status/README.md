# status

A width-aware footer with direct Claude and Codex quota readings, selected
by the conversation's active model. No companion app or local service is
required. Each provider has its own cache and backoff, shared by the footer,
`get_quotas` and `/quota`. No quota text is added to agent runs.

## Quota setup

1. For Claude, run `/login anthropic` using your Claude subscription account.
   For Codex, run `/login openai-codex` (**OpenAI Codex (legacy)**).
2. Run `/quota refresh` to check the logins and fetch current quotas.

Only OAuth subscription accounts expose these quotas; API keys do not.

This is separate from the newer **OpenAI / Sign in with ChatGPT** login
(`openai`). Keep your current model selection and login; the extension only
uses the legacy login to read **Codex** quota. Those readings are not a claim
about the newer direct-use OpenAI allowance, which currently has no supported
remaining-quota API. Check that allowance at <https://chatgpt.com/settings/usage>.
See [OpenAI's explanation](https://github.com/openai/sign-in-with-chatgpt-devkit/issues/3).

Credentials are resolved and refreshed by Pi, not read or written by this
extension. Requests go only to the fixed HTTPS Anthropic OAuth usage and
ChatGPT Codex usage endpoints; redirects are rejected. Each endpoint receives
only its own provider's OAuth token—never API keys or newer direct-use OpenAI
tokens. No tokens, account identities or raw response bodies are logged or
persisted. Both usage endpoints are undocumented and may change.

## Footer

TUI sessions only; it replaces Pi's footer. Both logical rows share one line
when wide enough; narrow terminals wrap between segments. A segment wider
than the terminal is truncated. Other extensions' `ctx.ui.setStatus` texts
follow the bottom row in key order, retaining colours but not control sequences
or line breaks.

```
model thinking  │  in 12k out 3.4k cache 81% $0.412  │  ctx [███░░░░░░░] 31%
~/repo main*  │  codex 5h:16%↻1h14m 7d:69%  │  TTFT 820ms · TPS 64.2
```

- Usage totals cover the current branch (replies, tool results, compactions)
  and update per message, not per draw. Tokens and cost also count every
  subagent once it finishes, its own children included.
- Context turns amber at 70% and red at 90%; a provider's quota turns amber
  below 50% left and red below 20% in its lowest bucket.
- `*` marks uncommitted changes. `git status` runs in the background at
  session start and 300 ms after the last tool call, one git at a time per
  process, only in trusted projects, and is stopped on shutdown. A git still
  running after 5 s gets SIGTERM, then SIGKILL 2 s later; a timed-out
  config read ends the check before `git status` starts. It never runs
  the repo's own code: fsmonitor, hooks and repo-configured clean filters are
  disabled, and submodules are compared by commit only.
- The footer follows the active model: `anthropic` shows Claude; `openai` and
  `openai-codex` show the separate legacy Codex account's quota (with the
  direct-use OpenAI limitation above). Other providers hide the quota segment.
  Switching models selects cached readings immediately, without resetting
  provider backoff. Claude's optional Sonnet/Opus weekly limits appear only for
  the matching model family. `/quota` includes all available windows.
- Quotas are **remaining**, with labels derived from the provider's window
  duration. A reset countdown appears only on a window with **less than 20%**
  remaining; `/quota` always includes available reset times. Countdown text
  updates on quota refresh, not on a separate display timer.
  Unavailable providers remain visible as
  `claude unavailable (/quota)` or `codex unavailable (/quota)`; `/quota`
  explains why. A provider's failure or throttling does not hide the other.
- After a network failure the last reading stays only while younger than
  `quotaRefreshSeconds`, then shows `Q unavailable`. Rejected credentials or
  malformed responses show unavailable rather than old percentages. HTTP 429
  responses back off for at least a minute, respecting `Retry-After` up to an
  hour (five minutes by default); `/quota refresh` does not bypass backoff.
  Switching models fetches only if cached readings have expired.
- TTFT and TPS are for the last reply.

## Tool

- `get_quotas({ provider? })`: compact percentages left per window, with reset
  times for low or depleted windows. Omit `provider` for both supported accounts;
  use `claude`/`anthropic` or `codex`/`openai-codex`/`openai` (display aliases,
  not credential interchange). Credits and other providers are not supported.

## Command

- `/quota`: both supported accounts and every window, reset time and status,
  or an actionable error. It is not limited to the active model.
- `/quota refresh`: fetch immediately, unless the service requested backoff.

## Polling

In TUI sessions the client refreshes the feed on `session_start` and every
`quotaRefreshSeconds`, and stops on shutdown, `/reload` and session switch.
Tool and command calls use a cached feed younger than the interval, else
fetch (8 s timeout; polling uses 5 s).

## `rig.json` settings (`status` section)

| Key | Default | Meaning |
|---|---|---|
| `quota` | `true` | Direct Claude/Codex quota integration; `false` drops `get_quotas`, `/quota`, polling and the footer's quota segment (applies on `/reload`) |
| `quotaRefreshSeconds` | `60` | Polling interval (5 to 3600) |

Changing the refresh interval with `/rig` restarts polling immediately.
The old `quotaPort` setting has been removed; remove any local override.
