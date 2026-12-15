# pi-vcc

[![npm](https://img.shields.io/npm/v/@sting8k/pi-vcc)](https://www.npmjs.com/package/@sting8k/pi-vcc)

Algorithmic conversation compactor for [Pi](https://github.com/badlogic/pi-mono). No LLM calls: it builds the summary by extraction and formatting.

Inspired by [VCC](https://github.com/lllyasviel/VCC) (View-oriented Conversation Compiler).

## Demo

![pi-vcc demo](https://raw.githubusercontent.com/sting8k/pi-vcc/master/demo.gif)

## Why pi-vcc

|  | Pi default | pi-vcc |
|---|---|---|
| **Method** | LLM-generated summary | Algorithmic extraction, no LLM |
| **Determinism** | Non-deterministic, can hallucinate | Same input, same output |
| **Size reduction** | Varies | 97.6% median, 89% at p10 |
| **Compaction latency** | Waits for an LLM call | 1 ms median, 11 ms p90, 348 ms worst |
| **Cost** | Burns tokens on the summarization call | None |
| **History after compaction** | Gone, the agent only sees the summary | Searchable with `vcc_recall` |
| **Repeated compactions** | Each rewrite risks losing more | Sections merge and stay capped |
| **Structure** | Free-form prose | Up to 6 sections + a brief transcript |

Size and latency measured over 1,884 real sessions (summary chars vs the summarized conversation). How much of a session's facts survive is measured in [`benchmarks/README.md`](./benchmarks/README.md).

pi-vcc also takes over `/compact` and automatic compactions, makes its own cut when Pi's cut leaves nothing to summarize, and adds `/pi-vcc` for compacting on demand.

## Install

```bash
pi install npm:@sting8k/pi-vcc
```

Or from GitHub:

```bash
pi install https://github.com/sting8k/pi-vcc
```

Or try without installing:

```bash
pi -e https://github.com/sting8k/pi-vcc
```

### This fork: v0.14.5

The reply-count feature is released on [viosonlee/pi-vcc](https://github.com/viosonlee/pi-vcc/tree/v0.14.5) as a Git tag, not as a new version of the upstream npm package:

```bash
pi install git:github.com/viosonlee/pi-vcc@v0.14.5
```

Before loading it, remove any other compaction extension (for example `pi remove npm:pi-smart-compact`) to avoid competing hooks. After installing in an existing Pi instance, use `/reload` or start a new session.

## Usage

pi-vcc runs automatically when your context window fills up, or on demand:

- `/pi-vcc` compacts now, keeping `defaultKeepTurns` (1 by default).
- `/pi-vcc keep:N [prompt]` keeps the last `N` user turns (`keep:0` compacts everything) and sends the optional prompt to the agent afterwards.

With the default kept tail, a small tail is grown automatically (see `smartKeepTail`). To leave `/compact` and context-window automatic compactions to Pi core, set `overrideDefaultCompaction: false`.

### Reply-count auto-compaction

Opt in to compacting after a number of assistant replies, using the same deterministic VCC pipeline. Each trigger keeps the configured number of most recent completed model replies (default **1**), capped at the trigger threshold. Configure `replyCompactKeepReplies` to change the raw reply tail; `smartKeepTail` does not grow it. Tool results following a retained tool-call reply stay with that reply.

The retention boundary is the oldest assistant reply in the selected tail. Earlier context, including the user prompts for those replies, is summarized; the most recent replies remain as raw messages. At threshold 75 with `replyCompactKeepReplies: 20`, the compaction keeps the most recent 20 completed model replies. If the configured keep count is greater than the threshold, it is capped to the threshold. The decision uses the live session snapshot, including the triggering reply and excluding already-compacted or context-edited-away messages. The notification shows the actual and requested reply counts.

If there is no useful prefix before the requested raw reply tail, skip compaction rather than discarding the requested replies. For example, when a session consists of only one model reply and the keep count is 1, there is nothing older to summarize; a later reply gives VCC an earlier prefix to compact.

- `/pi-vcc-auto` toggles ON/OFF; `/pi-vcc-auto on` and `off` set it explicitly.
- `/pi-vcc-auto 50` sets the threshold to 50 replies and enables it (positive integers only).
- `/pi-vcc-update` checks the latest stable GitHub release, installs it, and reloads the extensions when Pi is idle.
- `/pi-vcc-auto reset` recounts live assistant replies without changing the controls.

While enabled, the status line shows `VCC-Auto: 18/100`. OFF hides it and pauses counting. ON resumes it. Completed assistant replies count, including tool calls. Aborted, failed and length-truncated responses are left to Pi’s recovery logic. The count follows the live context sent to the model: replies retained by compaction remain counted, and session start/resume/reload/fork, `/tree` navigation and `/pi-vcc-auto reset` recount the active branch.

Commands save the switch and threshold in custom entries on the active session branch, overriding file config when that branch is restored. The counter is not persisted. This trigger always uses VCC, even with `overrideDefaultCompaction: false` or a skipped provider.

When the counter reaches the threshold, VCC waits for the current tools to finish and submits a summary at Pi’s `turn_end` boundary. The next model request uses the updated context. A final answer stays final, and a user cancellation never triggers a restart. Pending context edits or injected messages from other extensions defer compaction to a later completed turn.

When you switch branches in `/tree` and select **Summarize**, pi-vcc writes the branch summary without a model call. Pi still requires a selected model to start summarization, and **Summarize with custom prompt** uses that model. Set `summarizeBranches: false` to leave branch summaries to Pi.

On a short session `/pi-vcc` can answer "Nothing to compact yet" whatever `keep:N` says: Pi stops before any extension runs while the whole session still fits in the recent part it always keeps (`compaction.keepRecentTokens` in Pi's settings).

### Compacted message structure

```
[Files And Changes]
- Modified: src/auth/session.ts
- Created: tests/auth-refresh.test.ts

[Commits]
- a1b2c3d: fix(auth): refresh token after password reset

[Tracked Commands]
- docker: docker compose restart api 2>&1

[User Messages]
- Fix the auth bug, users can't log in after password reset
- Always run tests before committing
- Also update the session token refresh logic

---

...(28 earlier lines omitted)

[user]
Fix the auth bug, users can't log in after password reset

[assistant]
Root cause is a missing token refresh after password reset... (#11)
* bash "bun test tests/auth.test.ts" (#12)
* edit "src/auth/session.ts" (#14)
* bash "docker compose restart api 2>&1" (#15)
* bash "bun test tests/auth.test.ts" (#16)

---

Use `vcc_recall` to search for prior work, decisions, and context from before this summary. Do not redo work already completed.
```

A section only appears when it has something to say; a session with no git commits has no `[Commits]`.

| Section | Contents |
|---|---|
| `[Files And Changes]` | Files modified, created or read (capped, paths trimmed to a common root) |
| `[Commits]` | Last 8 commits made in the session (hash + subject) |
| `[Tracked Commands]` | Recent runs of only the commands listed in `trackCommands` (off by default) |
| `[User Messages]` | The 15 newest user messages, as written (one line each, up to 300 characters) |
| Brief transcript | The conversation in order, about 120 recent lines, each tool call shortened to one line with a `(#N)` ref |

A tool call that makes calls of its own, such as a codemode script, is still one line, and it names the calls that ran: `* codemode: read "src/auth/session.ts", bash "bun test" (#17)`. Those calls count for the sections like any other.

On the next compaction, the sections are merged with the previous summary and re-capped, and the transcript rolls forward. None of the sections depend on wording, so they work the same in every language.

## Recall

Pi's default compaction drops old messages for good. `vcc_recall` reads the raw session file instead, so anything compacted away stays reachable. It searches the active conversation lineage by default; `scope:"all"` also covers edited or retried branches. Only the current session is searchable.

Plain keywords work best. Multi-word queries are OR-matched and ranked, rare terms weigh more, and a regex is accepted (falling back to keywords if it matches nothing). Chinese, Japanese, Korean and Thai text in a query is split into smaller pieces, so the wording does not have to match exactly:

```
vcc_recall({ query: "auth token" })                  // ranked OR search
vcc_recall({ query: "auth token", page: 2 })         // 5 results per page
vcc_recall({ query: "hook|inject" })                 // regex
vcc_recall({ query: "auth token", scope: "all" })    // all lineages
```

The `#N` refs in a summary, such as `(#1253)`, are the same numbers recall uses, so the agent can go straight to them:

```
vcc_recall({ range: [1250, 1290] })                  // entries in order, 20 per page
vcc_recall({ expand: [1253] })                       // full text
vcc_recall({ mode: "touched" })                      // files worked on, with #N
vcc_recall({ query: "#1253:auth.ts" })               // a file's content from #1253
```

Each call does one of these. `page` and `scope` work with all of them, and a param the call cannot use is named in the output instead of dropped silently. One result is capped at 50 KB; a clipped one starts with a warning.

A message an extension added to the session (a background job result, a relayed chat message) is searchable too. It has no `#N` of its own, so the numbers of the entries around it never change: a result marked `[ext:<type>]` carries the `#N` of the entry it came after, and `expand` or `range` of that entry shows both. A message that opens a session (a handoff note) carries the `#N` of the first entry after it.

The same search as a slash command, with results shown in the chat and passed to the agent:

```
/pi-vcc-recall auth token scope:all
```

## How it works

1. Pick the cut: everything before the kept tail is summarized, the tail stays as is.
2. Normalize Pi messages into uniform blocks and drop noise (system messages, empty blocks).
3. Extract the sections and the brief transcript, and format them.
4. If there is a previous summary, merge into it.

No step calls a model, and token counts are estimated from the session's own numbers.

## Config

Config lives at `pi-vcc-config.json` in Pi's agent directory (`~/.pi/agent`, or `$PI_CODING_AGENT_DIR` if set) and is created with these defaults on first load. You can also put options under `"pi-vcc"` in agent `settings.json` or project `.pi/settings.json`: project overrides agent settings, which override the dedicated config. Project settings are honored only when Pi trusts the project. Existing Pi settings files are never rewritten.

```json
{
  "overrideDefaultCompaction": true,
  "summarizeBranches": true,
  "smartKeepTail": true,
  "defaultKeepTurns": 1,
  "replyCompactEnabled": false,
  "replyCompactThreshold": 100,
  "replyCompactKeepReplies": 1,
  "debug": false,
  "skipForProviders": [],
  "skipCustomTypes": [],
  "trackCommands": []
}
```

- **`overrideDefaultCompaction`** *(default `true`)*: pi-vcc handles `/pi-vcc`, `/compact` and context-window automatic compactions. With `false` it only handles explicit VCC requests (`/pi-vcc` and enabled reply-count triggers). Existing config files keep their value.
- **`summarizeBranches`** *(default `true`)*: pi-vcc writes the summary for the plain **Summarize** choice in `/tree`. With `false` Pi's model writes it.
- **`smartKeepTail`** *(default `true`)*: if the default kept tail is under 5k tokens, keep as many turns as fit in 25k. This is pi-vcc's own limit; Pi's `compaction.keepRecentTokens` does not change it. An explicit `keep:N` is always respected.
- **`defaultKeepTurns`** *(default `1`)*: nonnegative integer, the base kept turns without explicit `keep:N`; smart keep can grow it. `0` compacts everything.
- **`replyCompactEnabled`** *(default `false`)*: enable reply-count auto-compaction.
- **`replyCompactThreshold`** *(default `100`)*: positive safe integer, assistant replies per trigger.
- **`replyCompactKeepReplies`** *(default `1`)*: nonnegative safe integer, maximum completed model replies kept raw after a reply-count trigger (`0` compacts everything), capped at `replyCompactThreshold` and bypassing smart keep. The retained tail starts at the oldest selected assistant reply, so its preceding context is included in the summary. Normal VCC compactions still use `defaultKeepTurns` and `smartKeepTail`, and manual `keep:N` remains turn-based. Existing `replyCompactKeepTurns` values are migrated to this setting with the same number.
- **`debug`** *(default `false`)*: write details of each compaction (message counts, cut, sections, token calibration) to `/tmp/pi-vcc-debug.json`.
- **`skipForProviders`** *(default `[]`)*: providers for which pi-vcc steps aside, so another compaction extension can handle them. Compared case-insensitively with Pi's provider id (see `/model`; Grok is `xai`). Checked on every compaction; `/pi-vcc` always runs.
- **`skipCustomTypes`** *(default `[]`)*: `customType` values of `custom_message` entries to leave out of the summary and of `vcc_recall`, for per-turn boilerplate other extensions inject (skill cards, guidance blocks). Exact, case-sensitive match; look for `"type":"custom_message"` in your session file to find the value. Only the summary input changes, not the cut.
- **`trackCommands`** *(default `[]`)*: commands to remember across compactions, listed in a `[Tracked Commands]` section. Any command or prefix works: `["ssh", "kubectl", "docker"]`, `["psql", "./deploy.sh"]`, or `"gh pr"` (matches `gh pr merge`, not `gh run`). Each entry is the command as written, up to the next shell separator outside quotes, with any `sudo`/`env`/`VAR=` prefix kept; the 10 most recent per command are kept. Only `bash` calls are read, and only `ssh` remote commands are looked into, not `sh -c` or `docker exec`. Empty = off.

For example, in `~/.pi/agent/settings.json` or `.pi/settings.json` (merge this block with your existing settings):

```json
{
  "pi-vcc": {
    "replyCompactEnabled": true,
    "replyCompactThreshold": 100,
    "replyCompactKeepReplies": 1
  }
}
```

To test a local checkout without installing, run `pi -e ./index.ts` from the repository, then `/pi-vcc-auto 50`. Avoid loading the installed package and local checkout together; use `/reload` after changing local code.

## Benchmarks

Benchmarks comparing the ranked brief with the 0.3.18 baseline (recall, fact density, precision, size) are in [`benchmarks/README.md`](./benchmarks/README.md).

## Acknowledgments

- [VCC](https://github.com/lllyasviel/VCC), the original transcript-preserving conversation compiler.
- Recall `mode:"touched"` and `#N:path` drill-down ported from [pi-blackhole](https://github.com/k0valik/pi-blackhole) by [@k0valik](https://github.com/k0valik), who also suggested the feature.
- Invisible auto-continue pattern ported from [monotykamary/pi-vcc](https://github.com/monotykamary/pi-vcc) (`tom` branch) by [@monotykamary](https://github.com/monotykamary).

## License

MIT
