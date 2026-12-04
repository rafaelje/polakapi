# Conversation view landscape

Projects that, like polakapi's tab conversations, show a coding agent's terminal UI (TUI) as a
readable chat. Use this to compare approaches, borrow proven ideas, and repeat the search when
the field moves.

Last surveyed: 2026-12-03. Star counts and activity are from that day. "Verified" means the
mechanism was read in the project's code or docs; "Claimed" means only marketing copy says so.

## What polakapi does

polakapi keeps the agent's real, interactive TUI running in a PTY (xterm.js) and builds a chat
view on top of it. `⌘E` switches between the two at any time.

| Concern | Source |
| --- | --- |
| Live text while the agent writes | The terminal screen (`conversation-screen.ts`) |
| Exact history, Markdown, tool results | The agent's transcript: Claude `~/.claude/projects/<slug>/<id>.jsonl`, Codex rollout files (`agent_conversation`) |
| Working, blocked, idle | Claude/Codex hooks through `polakapi capture` (`agent-state.ts`), screen as fallback |
| Model, effort, access | Driving the CLI's own commands and pickers (`conversation-driver.ts`) |
| Full-screen history | Screen stitching with unique-anchor alignment (`ConversationViewport`) |

The two signals are merged by `withLiveTurns`: the transcript is the base and the screen supplies
the reply that is still being written.

Why the screen layer exists: hooks, the Agent SDK, `stream-json`, transcripts and OpenTelemetry
only deliver a step after it finishes. None of them stream live output for an interactive
session. Codex's `app-server` does stream deltas, but only for threads it runs itself.

## The four families

1. **Headless drivers.** They never show the TUI. They run the agent through the Agent SDK,
   `claude -p --output-format stream-json`, the Agent Client Protocol (ACP) or `codex app-server`,
   and render its structured events. The chat is exact and live, but `/` commands, native pickers
   and the terminal are gone.
2. **Real TUI plus transcript.** The agent runs in a terminal; a chat is drawn from its transcript
   files, with hooks for state. This is the most common design and the one closest to polakapi.
3. **Terminal only.** Agent-aware terminals and multiplexers with tabs, status and notifications,
   but no chat view.
4. **Log viewers.** They read transcripts after the fact and never run the agent.

## Closest projects

| Project | Real TUI + chat | Live text | Settings from the chat | Notes |
| --- | --- | --- | --- | --- |
| [herdr-chat (XD-Open-Jarvis)](https://github.com/XD-Open-Jarvis/herdr-chat), fork of [naruse/herdr-chat](https://github.com/naruse/herdr-chat) | Yes, Claude + Codex | Screen (verified, `mods/chat/stream.js`) | Model and effort by slash command (verified, `mods/chat/models.js`) | herdr mod, MIT. The nearest match to polakapi. Codex session identity from the terminal title, like ours. |
| [Terminess](https://github.com/Terminess/terminess) | Chat, Terminal or Split | Transcript (claimed) | Approvals from iPhone | Native Mac, Apache-2.0. Transcripts for chat, documented hooks for status. |
| [Moshi](https://getmoshi.app/docs/chat-view) | Over tmux or herdr, 18 agents | Transcript streamed by a gateway (verified in docs) | Approve/Deny; Rewind drives Claude's `/rewind` and checks each screen | Commercial (Pro). Holds a prompt while a question is pending. |
| [Goatty](https://goatty.xyz/) | Yes, `⌘E` toggle | Unknown | Unknown | Native macOS herdr client, closed source. Same interaction model as polakapi. |
| [Mr Mak Workspace](https://github.com/witnesstodark/mr-mak-workspace) | Conversation or Terminal | Transcript (verified in README) | Shows model/effort/permissions; `/model` switches to Terminal | Python, MIT, 897 stars. |
| [Ovis](https://github.com/devswha/ovis) | Chat and live terminal, browser and phone | Transcript | Approvals and questions as cards | herdr client, MIT, 2.3k stars. |
| [claude-view](https://github.com/Quantum-vik/claude-view) | Terminal beside a trace panel (not a chat) | Transcript tailed ~0.2 s behind | No | Tauri + Rust `portable-pty` + xterm.js + hooks, the same stack as polakapi. |
| [Happy](https://github.com/slopus/happy) | Local mode: real TUI; remote mode: SDK | Transcript (local), SDK stream (remote) | Through the SDK in remote mode | 25k stars. Finds the session with a `SessionStart` hook ([protocol doc](https://github.com/slopus/happy/blob/main/docs/session-protocol-claude.md)). |
| [mulmoterminal](https://github.com/receptron/mulmoterminal) | Chat over the terminal, Claude only | Transcript | No | tmux grid, MIT, 287 stars. |
| [AgentsRoom](https://agentsroom.dev/videos/conversation-view), [ccdeck](https://ccdeck.dev/) | Conversation/Terminal toggle (claimed) | Not stated | Not stated | Not verified. |

## Other projects worth knowing

Headless drivers:

- [CodexMonitor](https://github.com/Dimillian/CodexMonitor) (4.4k stars, Tauri, MIT): Codex only,
  one `codex app-server` per workspace. Live deltas (`item/agentMessage/delta`), approvals as
  requests, `turn/steer`, Queue vs Steer follow-ups. Keeps a protocol coverage list pinned to a
  Codex commit (`docs/app-server-events.md`).
- [opcode](https://github.com/winfunc/opcode) (22k): `stream-json`.
  [CloudCLI / claudecodeui](https://github.com/siteboon/claudecodeui) (15k): Agent SDK, separate
  shell tab. [AionUi](https://github.com/iOfficeAI/AionUi) (35k): ACP.
  [Nimbalyst](https://github.com/nimbalyst/nimbalyst) (2k): Agent SDK.
  [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp): ACP adapter used by Zed.

Runtimes and terminals:

- [herdr](https://github.com/herdrdev/herdr) (54k) and
  [herdr-core](https://github.com/herdrdev/herdr-core) (1k): a terminal runtime that keeps agents
  alive and draws nothing. Many of the clients above are built on it.
- [cmux](https://github.com/manaflow-ai/cmux) (29k): Ghostty-based macOS terminal with vertical
  tabs and agent notifications, no chat.
- [VibeTunnel](https://github.com/amantus-ai/vibetunnel) (4.7k): terminal in the browser; reads
  Claude's spinner line for status, according to its docs.
- Superset: PTY in a separate daemon with headless xterm and backpressure, described in
  [Happy's analysis](https://github.com/slopus/happy/blob/main/docs/competition/superset/terminal-sync.md).

Log viewers: [claude-code-trace](https://github.com/delexw/claude-code-trace),
[Omnilogue](https://github.com/jhlee0409/claude-code-history-viewer),
[Sessions Viewer](https://sessions-viewer.js-bridge.com/).

## Ideas taken from these projects

Adopted:

- **State from the program, not the screen** (herdr-core's OSC 7501 rule). The chat's working and
  blocked state comes from hooks; the screen remains a fallback and the detector of an interrupted
  turn, because Claude does not fire `Stop` on Esc.
- **Unique-anchor stitching** (herdr-core `stitch.rs`). A scroll only counts when a row unique on
  both screens proves it and at least 30% of comparable rows match; ambiguous scrolls add nothing.

Not yet done:

- **Detection rules as versioned data** (herdr `distribution/agent-detection/*.toml`). Each rule has
  a priority, a screen region, positive and negative patterns, and the agent version that
  introduced it. A CLI text change becomes a data change instead of a release.
- **Session discovery through the `SessionStart` hook** (Happy, Moshi). Claude's hook payload
  carries `session_id` and `transcript_path`, which could replace the PID registry lookup. If
  Codex's hook carries the same, the forced `tui.terminal_title` could go.
- **Codex model and effort in one command**: `/model <model> --reasoning=<effort>`, session only
  according to herdr-chat. It would replace navigating the picker. Not yet verified on our
  Codex version.
- **Session-only Claude model change**: herdr-chat backs up `~/.claude/settings.json`, sends
  `/model` and `/effort`, then restores the file. Unverified risk: Claude may reload the file and
  revert the session.
- **Codex `app-server` beside the TUI**: `codex --remote unix://PATH` connects the TUI to an
  app-server. If a second client can subscribe to the same thread, polakapi would get structured
  live events for Codex without screen reading. Needs a spike.
- **Backpressure on PTY output** (herdr-core credits, Superset's 1 MB / 250 KB watermarks).
- **Turn end with a reason** (completed, cancelled, failed), as Happy's session protocol does.
- **Follow-up queue or steer** while the agent works (CodexMonitor, herdr-chat).

## How to search

### Queries

Search the web and GitHub with the vocabulary these projects use for themselves:

- `"conversation view" terminal Claude Code Codex`
- `"chat view" agent terminal toggle`
- `"chat lens" herdr`
- `Claude Code GUI real terminal underneath`
- `agent terminal conversation mode open source`
- `herdr client`, `tmux coding agents chat view`
- `codex app-server client`, `Agent Client Protocol desktop`

The herdr ecosystem is the densest source: most new "chat over the real terminal" apps are herdr
clients. Check the issues of herdr clients (for example
[herdr-gpui #595](https://github.com/penso/herdr-gpui/issues/595)) and roundups such as
[SmartScope's comparison of 22 tools](https://smartscope.blog/en/blog/claude-code-codex-running-multiple-agents-simultaneously-official-2026/).

### GitHub CLI

```sh
gh search repos "claude code gui" --sort stars --limit 20 \
  --json fullName,stargazersCount,description,updatedAt
gh search repos "herdr" --sort stars --limit 30 --json fullName,stargazersCount,description

# Activity and licence for a candidate
gh api repos/OWNER/REPO --jq '"\(.stargazers_count) \(.pushed_at[:10]) \(.license.spdx_id)"'

# Read a file without cloning
gh api repos/OWNER/REPO/contents/PATH --jq .content | base64 -d
gh api 'repos/OWNER/REPO/git/trees/HEAD?recursive=1' --jq '.tree[].path'
```

### Classify by mechanism, not by screenshot

Every project's landing page looks the same. Search its code for these markers to place it in a
family:

| Marker | Means |
| --- | --- |
| `claude-agent-sdk`, `stream-json`, `agent-client-protocol`, `app-server`, `turn/start` | Headless driver |
| `.claude/projects`, `jsonl`, `rollout`, `sessionScanner`, `transcript` | Reads transcripts |
| `SessionStart`, `hook_event_name`, `UserPromptSubmit` | Uses hooks for state or session discovery |
| `node-pty`, `portable-pty`, `xterm`, `tmux`, `herdr` | Keeps a real terminal |
| `esc to interrupt`, spinner glyphs (`✻ ✶ ⏺ •`), `translateToString` | Reads the screen |
| `/model`, `/effort`, `--reasoning`, arrow-key sequences | Drives the CLI's own commands |

Questions to answer for each candidate:

1. Does the real TUI stay interactive, and can the user switch to it mid-turn?
2. Where does live text come from: screen, transcript tail, or a protocol stream?
3. How does it find the session: PID, hook, terminal title, or its own launch?
4. Can it change model, effort and access, and do those changes persist globally?
5. Which agents does it support, and is the code open?

### Probing a CLI safely

To see how a CLI behaves before automating it:

- Back up `~/.claude/settings.json` and `~/.codex/config.toml` first, and compare them afterwards.
  `/model` and `/effort` in Claude, and Enter in Codex's model picker, save the choice as the
  global default.
- Read the startup screen before sending any key. An update prompt can take the first Enter.
- Never send digits to a Codex picker: a digit selects that item immediately.
- Render captured output with a real terminal emulator (xterm.js or `@xterm/headless`) instead of
  stripping escape codes; layout such as Claude's effort slider only makes sense rendered.
