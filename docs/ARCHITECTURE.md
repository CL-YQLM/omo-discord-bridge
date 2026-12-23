# Architecture

## Runtime path

```text
Discord Gateway
      │
      ▼
DiscordBotListener
      │
      ├── owner allowlist
      ├── guild allowlist
      ├── channel allowlist
      └── optional bot-mention requirement
      │
      ▼
per-channel promise queue
      │
global concurrency semaphore
      │
      ▼
omo --print --session-id <stable UUID> -
      │                           ▲
      └──────── prompt on stdin ──┘
```

The bot uses an outbound Discord Gateway WebSocket. No inbound HTTP listener is opened.

## Session mapping

The bridge derives a deterministic UUID from the Discord channel ID. OMO stores the conversation using that session ID, so later messages in the same channel resume the same context.

Different channels have different session IDs and independent queues.

## Authorization

Access requires all configured checks:

1. author ID is listed in `DISCORD_OWNER_IDS`;
2. guild ID equals `DISCORD_GUILD_ID`;
3. channel is listed, or channels are `*`;
4. when required, the message mentions the connected bot ID.

Display names, usernames, Discord roles, and message text are not authorization inputs.

## Process execution

The OMO executable receives configuration flags in argv. The task prompt is sent through stdin and argv contains only `-` in its place.

Standard output and standard error are captured. A timeout kills the OMO child process. The bridge edits its acknowledgement with the result and splits long output into Discord-safe chunks.

The runner uses a minimal child environment, finite input/queue/runtime/output limits, and a detached process group so timeout handling can terminate descendants.

## Host activity and notices

```text
any OMO session ──(omo-activity extension)──► <activity dir>/sessions/<id>.json
      │                                              ▲
      └── settles (headless, root, not discord-*) ──┐ │ read by !jobs and the
                                                    ▼ │ prompt's host activity block
run-job.ts ── start / limit-wait / resumed / finished ─► outbox/*.json ──► bridge poll ──► Discord
      │                                                                  (failed/ for unreadable files)
      └── <activity dir>/jobs/<job>.json (registry)
```

The extension and the job runner only write files; the bridge is the single process that talks to Discord. File writes go through a temporary name and a rename, so the bridge never reads a partial notice or record.

A `running` record whose PID no longer exists is shown as gone, and a waiting job whose runner PID no longer exists is not listed, so a killed process never looks alive.

## Persistence

OMO session persistence is separate from process persistence:

- OMO session files preserve conversation state.
- systemd user service or Windows Task Scheduler keeps the bridge running.
- a running OMO turn is interrupted if the bridge process is restarted.

## Dori

Dori and herdr-core can be installed alongside this bridge for multi-lane orchestration. They are not required by the direct message-to-OMO path in this repository.
