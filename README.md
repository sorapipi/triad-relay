# Triad Relay

**English** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/sorapipi/triad-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/sorapipi/triad-relay/actions/workflows/ci.yml)
[![Zero Dependencies · Node >= 18](https://img.shields.io/badge/Zero_Dependencies-Node_%3E%3D_18-43853d)](package.json)
![Localhost Only · 127.0.0.1](https://img.shields.io/badge/Localhost_Only-127.0.0.1-2563eb)
[![Official Companion of Triad Protocol](https://img.shields.io/badge/Official_Companion_of-Triad_Protocol-7c3aed)](https://github.com/sorapipi/triad-protocol)
[![MIT License](https://img.shields.io/badge/License-MIT-0f766e)](LICENSE)

**A local task board for people coordinating several AI agents across projects and chat windows.**

When three agents finish in different windows, which report belongs to which task? Which result still needs to go back to the planner? Triad Relay watches your Markdown report boxes, matches finished reports to running tasks, and keeps each handoff visible until you mark it relayed.

[Triad Protocol](https://github.com/sorapipi/triad-protocol) defines who may plan, implement, review and approve a change. Triad Relay helps you move instructions and results between those roles. You choose what to paste and where. The board never sends a chat message, grants permission or approves a review.

---

## How a handoff works

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> RUNNING: Copy instructions and dispatch
    RUNNING --> READY_TO_RELAY: Match a complete report or finish manually
    READY_TO_RELAY --> RELAYED: Copy the relay or confirm a manual paste
    RELAYED --> READY_TO_RELAY: Confirm reopen
```

You can also create and dispatch in one click. The three active columns show the queue, work in progress and results waiting for you. Expand history to see the closure time and relay count.

**Copying and sending are separate actions.** In the two copy modes, the board records `RELAYED` after copying the payload. Paste it in the destination thread yourself. If a paste was interrupted, check the destination first. A second relay returns `409 ALREADY_RELAYED` until you explicitly reopen the task. The previous relay count stays visible.

## 3-Step Quickstart

You need Node.js 18 or newer. There are no packages to install.

### 1. Clone

```sh
git clone https://github.com/sorapipi/triad-relay.git
cd triad-relay
```

### 2. Configure the report boxes

Copy [config.example.json](config.example.json) once. Keep an existing local configuration.

```powershell
# Windows
copy config.example.json config.json
```

```sh
# macOS / Linux
cp config.example.json config.json
```

Edit `config.json`. Keep at least one project, set each `reportsDir` to its own existing report box and remove unused examples. Relative paths resolve from the configuration file. Keep `stateFile` outside all watched directories. A missing directory shows `MISSING_DIR` without stopping other projects. Correct the path and restart.

### 3. Start the board

On Windows, double-click [scripts/start-windows.bat](scripts/start-windows.bat). It checks the configuration, reuses a healthy instance on the configured port, or launches one and waits up to ten seconds before opening your browser.

On any platform, run the following from the project root.

```sh
npm start
```

Open the URL printed in the terminal, normally [http://127.0.0.1:4173](http://127.0.0.1:4173). Keep the terminal open. Stop the service with `Ctrl+C`. Use a fixed port for repeat launches and only one server per state file.

---

## Try a routing card

Paste a three- or four-line card into the routing box. Use a blank line before the instruction body. Both English and Chinese field names work. Change the example project to match your configuration.

```text
To: Runner / demo-run
Project: demo-solver
Expected Report: *_runner_check.md
Relay To: Planner

Run the sample checks and write a Markdown report to the agreed report box.
```

Check the parsed fields, choose a relay mode, then queue or dispatch. Paste the copied instructions into the named agent thread. The board uses the project, filename and dispatch time to match a report. Exact filenames outrank `*` and `?` patterns. Agent or session matches break ties before dispatch order.

| Mode | What you take back |
| --- | --- |
| Ack Only | One line with task, path and session health or verdict. |
| Summary + Path | Four lines with session, health, key findings and report path. Review any thread rotation warning. |
| Full Paste | Use `Expected Report: NONE` for chat-only work. Finish manually, paste the original response yourself and confirm on the board. |

## What the watcher checks

- **Read-only monitoring.** Windows write bursts are debounced. Two file checks must agree on size and modification time. A bounded poll catches delayed footers even when the last event is lost. Reports over 512 KiB are rejected.
- **Two filename formats.** Current reports such as `2026-04-12_01_runner_check.md` use a `## Session Health` section. Timestamped reports such as `20260412-120000_demo_runner_pass.md` use `Session Health: OK` or `SUGGEST_ROTATE`. A Tier 2 strict blind review can finish with a `Blind Isolation Declaration` and an explicit verdict without a health footer.
- **Recovery.** Startup scanning recovers matching offline results and quietly records unrelated completed files. New unmatched reports go into a tray for manual binding to a running task in the same project. You can also copy the path or dismiss a report.
- **Notifications.** Automatic matches can trigger a Windows Toast with a tray balloon fallback, macOS `osascript` or Linux `notify-send`. Manual completion skips the desktop notification. If the OS tool is unavailable, the board still updates over SSE.

In `notifications`, `enabled` controls automatic desktop alerts, `sound` requests sound on Windows and macOS, and `browserAudio` sets the initial browser chime preference. Linux sound follows the desktop notification service. Interact with the page to unlock browser audio. The test button explicitly requests a notification even when automatic alerts are disabled. Notification previews can expose project and task names on a shared screen.

## Security & Privacy

| Boundary | Behavior |
| --- | --- |
| Network | The server binds only to `127.0.0.1`. The dashboard loads local assets and makes same-origin requests only. No external runtime requests or telemetry. |
| Browser requests | Every request checks `Host` against the actual port. Writes check `Origin` and `Sec-Fetch-Site` when present. The JSON limit is 256 KiB. |
| Rendering | Strict CSP, a fixed asset allowlist and DOM text nodes. No `innerHTML` or inline scripts. |
| Desktop alerts | `execFile` with `shell: false`. Fixed PowerShell reads environment variables and escapes XML. macOS and Linux receive text as separate arguments after `--`. |
| Storage | Report boxes stay read-only. Local state can contain prompts, paths and summaries. Keep configuration, state, backups and logs out of version control. |

Use the board on a trusted machine. Loopback access does not authenticate other local processes. Keep blind review materials isolated and check the destination before sharing a report path or summary.

## Verification

```sh
node --test
node bin/triad-relay.mjs --check-config --config config.example.json
node scripts/privacy-scan.mjs --root .
```

The scanner flags tracked runtime files and checks text up to 2 MiB for user paths, email addresses and common credentials. Findings show the file, line and rule without the matching text. Review the changes manually before publishing.

## License

[MIT](LICENSE) © 2026 sorapipi
