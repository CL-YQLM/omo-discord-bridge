# omo-discord-bridge

`omo-discord-bridge` lets an authorized Discord user send tasks to OMO running on another machine.

It is designed for personal deployments on:

- Linux servers and VPS hosts
- Raspberry Pi systems
- shared Linux workstations
- Windows PCs

The bridge listens through Discord's outbound Gateway connection, so the host does not need a public HTTP port.

## How it works

```text
Discord message
    ↓
owner / server / channel allowlist
    ↓
OMO process on the host
    ↓
reply edited back into Discord
```

Each Discord channel maps to a stable OMO session ID. Messages in one channel run sequentially and preserve session context. Different allowed channels can run concurrently.

The prompt is passed to OMO through stdin rather than process arguments, so it does not appear in `ps` command lines.

## Requirements

- [OMO](https://github.com/code-yeongyu/oh-my-openagent) installed and authenticated
- Bun 1.5 or newer
- Git
- a Discord application with a bot
- a private Discord server for initial testing

OMO performs model inference through its configured provider. The bridge machine does not need a GPU unless the task itself needs one.

## Install

```bash
git clone https://github.com/CL-YQLM/omo-discord-bridge.git
cd omo-discord-bridge
bun install
cp .env.example .env
```

On Windows PowerShell:

```powershell
Copy-Item .env.example .env
bun install
```

Edit `.env`, then test in a foreground terminal:

```bash
bun run start
```

Do not install a background service until the foreground process prints `READY` and responds to `!ping`.

## Create the Discord bot

1. Open the Discord Developer Portal.
2. Create an application.
3. Open **Bot** and create the bot.
4. Select **Reset Token** and save the token in a private file.
5. Enable **Message Content Intent**.
6. Open **OAuth2 → URL Generator**.
7. Select the `bot` scope.
8. Grant only:
   - View Channels
   - Send Messages
   - Read Message History
   - Add Reactions
9. Open the generated URL and add the bot to the private server.

Enable Discord Developer Mode, then copy the numeric IDs for:

- your Discord user
- the server
- each allowed channel

Usernames and display names are not authorization identifiers.

## Configuration

Copy `.env.example` to `.env`.

| Variable | Required | Description |
|---|---:|---|
| `DISCORD_BOT_TOKEN_FILE` | One token source | Path to the bot token file. Required to be owner-only on Linux. |
| `DISCORD_BOT_TOKEN` | One token source | Inline token. Easier on Windows, but a token file is safer. |
| `DISCORD_OWNER_IDS` | Yes | Comma-separated Discord user IDs allowed to submit tasks. |
| `DISCORD_GUILD_ID` | Yes | Allowed Discord server ID. |
| `DISCORD_CHANNEL_IDS` | Yes | Comma-separated channel IDs, or `*`. |
| `REQUIRE_BOT_MENTION` | Conditional | Must be `true` when channels are `*`. |
| `WORKSPACE` | No | Working directory for OMO. Defaults to the bridge process directory. |
| `HOST_LABEL` | No | Human-readable host name included in the OMO prompt. |
| `OMO_COMMAND` | No | OMO executable or absolute path. Defaults to `omo`. |
| `OMO_MODEL` | No | Optional provider/model override. |
| `OMO_THINKING` | No | OMO thinking level. Defaults to `low`. |
| `OMO_PERMISSION_PRESET` | No | OMO permission policy. Defaults to `workspace`; `full-access` is an explicit opt-in. |
| `OMO_PERMISSION_RULES` | No | Comma-separated OMO overrides such as `eval=allow,bash=ask`. They reach OMO as one `--permission` flag, because OMO keeps only the last `--permission` flag it receives. |
| `OMO_TIMEOUT_MS` | No | Maximum task runtime. Defaults to 30 minutes. |
| `OMO_MAX_INPUT_CHARS` | No | Maximum accepted request length. Defaults to 12,000 characters. |
| `OMO_MAX_OUTPUT_BYTES` | No | Per-stream output limit before the process tree is killed. |
| `OMO_SESSION_DIR` | No | Optional dedicated OMO session directory. |
| `OMO_ENV_ALLOWLIST` | No | Extra environment variable names explicitly passed to OMO. |
| `MAX_QUEUE_PER_CHANNEL` | No | Active plus queued request limit per channel. |
| `MAX_TOTAL_QUEUE` | No | Active plus queued request limit across the deployment. |
| `MAX_CONCURRENT_TASKS` | No | Global OMO process limit. Defaults to one. |
| `MAX_RESPONSE_MESSAGES` | No | Maximum Discord messages per response. |
| `INSTANCE_LOCK_FILE` | No | Cross-process single-instance lock path. |
| `REQUIRE_EXTERNAL_WRITE_APPROVAL` | No | Adds the external-write approval rule to the OMO prompt. Defaults to `true`. |
| `NOTIFY_CHANNEL_ID` | No | Channel for outbox notices. Defaults to the first ID in `DISCORD_CHANNEL_IDS`; needed for notices when channels are `*`. |
| `OUTBOX_POLL_MS` | No | How often the outbox is checked. Defaults to 5,000 ms. |
| `OMO_ACTIVITY_DIR` | No | Activity records read by `!jobs`. Defaults to `~/.local/state/omo-activity` (`%LOCALAPPDATA%\omo-activity` on Windows). The extension and the job runner read the same variable. |
| `OMO_ACTIVITY_OUTBOX_DIR` | No | Notice outbox. Defaults to `~/.local/state/omo-discord-bridge/outbox` (`%LOCALAPPDATA%\omo-discord-bridge\outbox` on Windows). |

### Allow all channels

Use:

```dotenv
DISCORD_CHANNEL_IDS=*
REQUIRE_BOT_MENTION=true
```

The bridge then responds only when an allowed owner mentions the bot. This prevents ordinary conversation from becoming an OMO task.

On Linux the default instance lock is always under `$HOME/.local/state/omo-discord-bridge`, so a systemd user service and a foreground process running as the same account share the same lock even when their `XDG_STATE_HOME` values differ.

## Commands

### `!ping`

Returns host and time without calling a model.

### `!status`

Returns host uptime, memory, and OMO version without calling a model.

### `!cancel`

Requests termination of the OMO process tree currently running for that channel.

### `!jobs`

Lists running OMO sessions, jobs waiting for a usage-limit reset, and recently finished sessions on the host, from the activity records described below. It does not call a model and answers even while a task is running in the channel.

### Ordinary text

Any other allowed message starts or resumes the OMO session mapped to that Discord channel. The prompt starts with a short host activity block (running sessions, waiting jobs, the last five finished sessions, and where their records live), so questions such as "what is running right now" are answered from real data.

```text
Check the current repository and explain why the tests fail.
```

The bridge first posts an acknowledgement, then edits it with OMO's final output. Long output is split across Discord messages.

## Host activity and notices

The bridge can report on OMO sessions it did not start.

### Activity extension

`extensions/omo-activity.ts` is an OMO extension. Install it globally so every OMO session of the account loads it:

```bash
install -m 600 extensions/omo-activity.ts ~/.omo/agent/extensions/omo-activity.ts
```

When an agent run starts or settles, it writes one JSON record per session to `<activity dir>/sessions/<session-id>.json`: name, working directory, PID, model, status (`running`, `settled` or `stopped`), start and settle times, an excerpt of the last assistant message, any error, and `fallbackExhausted.resumeAt` when a usage limit stopped the run.

When a session settles, the extension also drops a notice into the outbox, except for:

- the bridge's own sessions (names starting with `discord-`), which reply in the channel anyway;
- interactive terminal sessions;
- sub-agent sessions;
- sessions started by the job runner, which posts its own notices (it sets `OMO_ACTIVITY_NOTIFY=0`).

The extension never throws into OMO: each handler catches its own errors, files are small and written atomically, and nothing waits on the network.

### Outbox

The bridge checks the outbox every few seconds and posts each `*.json` notice to `NOTIFY_CHANNEL_ID`, or to the first channel in `DISCORD_CHANNEL_IDS`. Mentions are neutralized and long text is split. Delivered files are deleted, unreadable files move to `outbox/failed/`, and a file whose send fails stays for the next check.

Any local tool can post through the outbox. Write the file under a temporary name, then rename it to `*.json`:

```json
{ "version": 1, "kind": "backup", "source": "backup-script", "createdAt": "2026-12-23T20:00:00Z", "title": "Backup finished", "text": "3.2 GB in 4 minutes" }
```

### Long jobs that survive usage limits

`src/run-job.ts` runs one headless OMO session and resumes it after a usage limit resets:

```bash
bun src/run-job.ts --session-id my-job-1 --name my-job --cwd ~/project \
  --prompt-file brief.md --log-file ~/logs/my-job.out
```

When an attempt ends on a usage limit, the runner waits for the reset time the activity extension recorded (`fallbackExhausted.resumeAt`), falling back to the latest exhausted window in `~/.omo/agent/subscription-usage.json` and then to 20 minutes, plus a three-minute margin. It then resumes the same session with a short continue prompt. It keeps a job registry in `<activity dir>/jobs/` and posts start, limit-wait, resumed and finished notices through the outbox. `bun src/run-job.ts --help` lists every option; the five positional arguments `SESSION_ID NAME CWD PROMPT_FILE LOG_FILE` also work.

The runner appends `=== <local time> ...` marker lines to the log (`attempt N prompt=...`, `usage limit (rc=N); sleeping Ss, then resuming`, `finished rc=N`, `gave up after N attempts`), the same markers as a plain shell retry loop, so existing log watchers keep working. `--notify off` keeps the registry and the log but posts no notices, for jobs that another watcher already reports.

Start long jobs as their own systemd user unit so they outlive the shell or the Discord task that started them:

```bash
systemd-run --user --unit=my-job --collect ~/.bun/bin/bun ~/omo-discord-bridge/src/run-job.ts ...
```

## Linux, VPS, and Raspberry Pi service

After foreground testing:

```bash
chmod +x scripts/install-linux.sh
./scripts/install-linux.sh
```

The script installs a user service:

```text
~/.config/systemd/user/omo-discord-bridge.service
```

For predictable systemd parsing, keep the Linux checkout and configuration paths free of whitespace.

Check it:

```bash
systemctl --user status omo-discord-bridge
journalctl --user -u omo-discord-bridge -f
```

It attempts to enable login lingering so the service survives SSH logout. Some systems require an administrator to run:

```bash
sudo loginctl enable-linger "$USER"
```

Raspberry Pi uses the same installer. Confirm that the installed OMO and Bun builds support the Pi's architecture.

The repository has not yet been exercised on physical Raspberry Pi hardware. Treat Linux ARM64 as an explicit validation item rather than a guaranteed target.

## Windows Task Scheduler

Run the bridge in PowerShell first:

```powershell
bun --env-file=.env src\bridge.ts
```

Then install the current-user scheduled task:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\install-windows.ps1
```

The task starts at user logon. A sleeping, hibernating, or powered-off Windows PC cannot receive tasks.

Remove it with:

```powershell
.\scripts\uninstall-windows.ps1
```

## Security boundary

Treat the bridge as remote access to the operating-system account running OMO.

- Use numeric Discord owner, server, and channel allowlists.
- Keep the Discord server and channels private.
- Keep the token file mode `600` and the bridge account's home mode `700` on Linux.
- Use a dedicated Unix account on shared machines.
- Do not give the service account Docker, LXD, sudo, browser profiles, or unrelated SSH/cloud credentials.
- Do not put unrelated credentials in the bridge account.
- Rotate the bot token if it appears in chat, logs, shell history, or version control.
- Do not run the bridge as root.

The external-write rule is a model instruction, not an operating-system sandbox. If the OMO account can modify or publish something, the bridge process technically has the same ability.

Root can read or modify the bridge's files, sessions, configuration, and process memory. Anyone using the same Unix account can read the same OMO sessions and token. This project cannot hide tasks from root or from another person sharing the service account.

On a shared server, ask the administrator for a separate account with a private home directory and your own SSH key. If the administrator is not trusted, run the bridge on your own VPS, Raspberry Pi, or computer.

See [SECURITY.md](SECURITY.md) for the threat model.

## Limits

- Discord is not a full terminal; interactive TUIs are not forwarded.
- OMO provider usage limits still apply.
- The default OMO permission preset is `workspace`, which is a confirmation policy rather than a sandbox.
- The host must remain powered on and connected.
- The bridge does not expose files from another computer.
- Tasks in one channel are queued; separate allowed channels can run concurrently.
- Input, queue, runtime, concurrency, and output have finite limits.
- Gateway replayed message IDs are deduplicated for a bounded period, and one deployment lock prevents two local bridge instances.
- OMO receives a minimal environment. API-key variables must be named explicitly in `OMO_ENV_ALLOWLIST`.
- Restarting during a running `omo --print` process interrupts that turn, but the persisted session remains available.
- Sessions started before the activity extension was installed have no activity record until their next run.
- Windows Task Scheduler starts this project at logon, not while the PC is powered off.

## Development

```bash
bun install
bun test
bun run typecheck
bun run check
```

Never commit `.env`, token files, OMO sessions, or Dori state.

## License

MIT
