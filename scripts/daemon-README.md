# Glass Atrium launchd Jobs

> The scheduled and resident `com.glass-atrium.*` launchd jobs: the monitor server, plus the daily maintenance, AutoAgent and Wiki cycles.

## Jobs

- Roster SoT: `lib/ga-env.sh` → `LAUNCHD_JOBS`; `scripts/render-launchd-plists.sh` → `JOBS` mirrors it
- Lifecycle: `config.toml` → `[daemon.<job>]` — `mode = "keepalive"` or a daily `time = "HH:MM"`; the times below are the `config.toml.example` defaults
- Switch: `[daemon.autoagent-cycle]` and `[daemon.wiki-compile]` (the two jobs that call Claude) take `enabled = false` → not loaded, deployed plist removed; set it with `glass-atrium daemons off|on <name>` (saves, then reloads), see all with `glass-atrium daemons list`

| Label | Lifecycle | Runs | Log |
|---|---|---|---|
| `com.glass-atrium.monitor` | keepalive | `node <monitor>/dist/server/main.js` | `<log_root>/monitor.out.log`, `<log_root>/monitor.err.log` |
| `com.glass-atrium.monitor-log-rotate` | daily 02:30 | `scripts/monitor-log-rotate.sh` | `~/.glass-atrium/logs/monitor-log-rotate.out.log`, `~/.glass-atrium/logs/monitor-log-rotate.err.log` |
| `com.glass-atrium.pg-backup` | daily 02:30 | `scripts/pg-backup.sh` | `~/.glass-atrium/logs/pg-backup.log` |
| `com.glass-atrium.autoagent-cycle` | daily 04:30 | `autoagent/daemon-cycle.sh` | `~/.glass-atrium/logs/autoagent-daemon-loop.log` |
| `com.glass-atrium.wiki-compile` | daily 04:50 | `scripts/wiki-daily-compile.sh`, then `scripts/wiki-daemon-cycle.sh` | `~/.glass-atrium/logs/wiki-compile.log`, `~/.glass-atrium/logs/wiki-daemon-loop.log` |

- `<root>`, `<monitor>`, `<log_root>` = `config.toml` → `[paths].root`, `[paths].monitor`, `[paths].log_root`
- A daily `time` is read on the machine's own clock: launchd and systemd start the job at that time in the system zone. `[meta].timezone` does not move it — it sets the zone of the monitor's day buckets and of the next-run times it shows, and the `TZ` the autoagent cycle runs under. `auto` (the default) is the detected host zone; a host whose zone cannot be read gets UTC.
- The daemon logs sit in the owner-only `~/.glass-atrium/logs` (0700), never `/tmp`; install, `--load-launchd` and `reload-launchd` create the dir before a job loads. Plists and systemd units rendered before this move keep writing to `/tmp` until they are reloaded

## AutoAgent Cycle Limits

- File: `daemon-config.json` under the data root (`~/.glass-atrium/data/`; override: `DAEMON_CONFIG`), read once per cycle by `hooks/daemon_config.py`
- `cycle_max_agents` — how many agents one cycle starts a generator call for; set by hand, and the monitor's Save keeps it
  - Default `5` when the key is absent · `"0"` = no cap · otherwise a whole number up to 999, as a string or a bare number
  - Counted after the cycle's own gates, so an agent a gate holds back takes no slot; the agents past the cap keep their patterns and wait for the next cycle, named in one `INFO: agent cap N reached` log line
  - One-run override: `daemon-cycle.sh --limit N`, or `AUTOAGENT_DAEMON_LIMIT=N` in its environment (`AUTOAGENT_AGENT_LIMIT=N` when `daemon_cycle.py` is run directly); `0` = no cap for that run
- `cycle_max_budget_usd` — spend ceiling of one cycle, a 2-decimal string such as `"40.00"`; absent = no ceiling; set on the monitor's Models & budgets screen or by hand. Each call counts at its per-call budget cap, and an agent that would not fit waits for the next cycle
- A value that is not valid fails the cycle (exit 9) with a `FATAL: daemon-config.json …` line until it is fixed
- Every cycle report (`data/daemon-reports/autoagent-<date>.json` → `cost_guard`) records the cap in force (`agent_cap`), the agents started and left waiting, the calls made and the spend charged at the per-call caps
- The monitor's Learning page shows the latest stored report's figures under Loop output: the spend as an upper bound ("At most …", because each call counts at its per-call cap and no metered cost is read), the calls, the agents started and left for the next cycle, and the budget and agent cap that cycle ran under (`None` when not in force)

## Retired Jobs

- `com.glass-atrium.autoagent-daemon`, `com.glass-atrium.wiki-daemon`, `com.glass-atrium.daemon-daily-restart` and the `claude-autoagent-daemon` / `claude-wiki-daemon` tmux sessions are no longer rendered or loaded
- SoT: `lib/ga-env.sh` → `LAUNCHD_RETIRED_JOBS`, `GA_DAEMON_SESSIONS`
- Cleared on any install that still carries them by `lib/ga-launchd.sh` → `retire_launchd_jobs`, reached from:
  - the `autoagent-cycle` job's retire stage
  - Install, and `--load-launchd`
- Uninstall tears down the active and the retired labels alike

## Manual Operations

### Inspect

```bash
launchctl list | awk '$3 ~ /^com\.glass-atrium\./'
launchctl print gui/$(id -u)/com.glass-atrium.autoagent-cycle
```

- Column 2 = last exit status; `0` = clean

### Run a scheduled job now

```bash
launchctl kickstart gui/$(id -u)/com.glass-atrium.autoagent-cycle
```

### View logs

```bash
tail -50 ~/.glass-atrium/logs/autoagent-daemon-loop.log
tail -50 ~/.glass-atrium/logs/wiki-daemon-loop.log
```

## Loading the launchd Plists

> [!IMPORTANT]
> Install from the interactive menu loads the jobs itself, after its health gate; the non-interactive bootstrap path loads them only with `--load-launchd`. Opt out of the menu load with `GA_NO_LOAD_LAUNCHD=1` (or `--no-load-launchd`), then review the plists and load them with the commands below.

> [!NOTE]
> The plist FILES are generated from the rendered `config.toml` by `glass-atrium render-plists` (or `scripts/render-launchd-plists.sh` directly) into `rendered/launchd/` — review them, copy into `~/Library/LaunchAgents`, then load below. The renderer never touches `launchctl`.

### Load (modern syntax — macOS 10.10+)

```bash
for job in monitor monitor-log-rotate pg-backup autoagent-cycle wiki-compile; do
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.glass-atrium.${job}.plist
done
```

### Load (legacy fallback if `bootstrap` fails)

```bash
launchctl load -w ~/Library/LaunchAgents/com.glass-atrium.<job>.plist
```

### Verify

```bash
launchctl list | awk '$3 ~ /^com\.glass-atrium\./'
# expect 5 lines
```

## Unloading / Rollback

```bash
launchctl bootout gui/$(id -u)/com.glass-atrium.<job>

# Trash the deployed copy (the rendered SoT in rendered/launchd/ stays)
mv ~/Library/LaunchAgents/com.glass-atrium.<job>.plist ~/.Trash/
```

## Linux: systemd User Units

On Linux the same five jobs run as systemd **user** units instead of launchd jobs. The scheduler is chosen automatically: a Linux host without `launchctl` on `PATH` uses systemd, every other host uses launchd. `GA_SCHEDULER=systemd` or `GA_SCHEDULER=launchd` pins it.

- Render: `glass-atrium render-plists` (and every Install) also writes `glass-atrium-<job>.service`, plus `glass-atrium-<job>.timer` for each daily job, into `rendered/systemd/` (override: `GA_SYSTEMD_OUT`). Source: `scripts/render-systemd-units.sh`, filling `scripts/systemd/glass-atrium.service.in` and `glass-atrium.timer.in`
- Load: Install from the menu, `--load-launchd`, `glass-atrium reload-launchd` and `glass-atrium daemons on|off <name>` copy the units into `${XDG_CONFIG_HOME:-~/.config}/systemd/user`, run `systemctl --user daemon-reload`, then `enable` + `restart` each job's timer (daily jobs) or service (the monitor)
- Switch: `[daemon.<job>] enabled = false` disables and stops the job's timer and service and removes its deployed units, exactly as on launchd
- Uninstall: disables and stops every job, removes the deployed units (the rendered ones stay) and reloads the user manager
- Lifecycle mapping: `mode = "keepalive"` → `Type=simple`, `Restart=on-failure`, `RestartSec=30`, `WantedBy=default.target` · `time = "HH:MM"` → a `Type=oneshot` service started by a timer with `OnCalendar=*-*-* HH:MM:00` and `Persistent=true` (a run missed while the machine was off or asleep starts once it is back, close to launchd's catch-up after sleep). Times are host local time, as with launchd
- Commands, working directories, environment and log files are the same as in `## Jobs`

> [!NOTE]
> A systemd user manager runs only while you are logged in. To keep the monitor and the daily jobs running after logout or across reboots without a login, enable lingering once: `sudo loginctl enable-linger "$USER"`. Glass Atrium never does this for you.

> [!NOTE]
> `glass-atrium update` and the dashboard's update badge redeploy launchd jobs only. After an update on Linux, run `glass-atrium reload-launchd` to redeploy the units. The doctor's launchd checks find nothing deployed on a systemd host and skip; they do not inspect the systemd units yet.

### Inspect

```bash
systemctl --user list-timers 'glass-atrium-*'
systemctl --user status glass-atrium-monitor.service
```

### Run a scheduled job now

```bash
systemctl --user start glass-atrium-autoagent-cycle.service
```

### Unload by hand

```bash
systemctl --user disable --now glass-atrium-<job>.timer   # the monitor: glass-atrium-monitor.service
rm ~/.config/systemd/user/glass-atrium-<job>.{service,timer}
systemctl --user daemon-reload
```

## Plist Key Reference

| Key | Value | Why |
|---|---|---|
| `Label` | `com.glass-atrium.<job>` | unique launchd job ID |
| `ProgramArguments` | absolute paths only | launchd does NOT expand `$HOME` |
| `RunAtLoad` | `true` (keepalive) · `false` (daily) | the resident monitor starts at load and every login |
| `KeepAlive.SuccessfulExit` | `false` (keepalive) | only respawn on failure |
| `ThrottleInterval` | `30` (keepalive) | minimum gap between respawns |
| `StartCalendarInterval` | `Hour` / `Minute` (daily) | from `[daemon.<job>].time` |
| `WorkingDirectory` | `$HOME` (monitor: `<monitor>`) | absolute path |
| `EnvironmentVariables.PATH` | rendered tool PATH | launchd's default PATH lacks Homebrew tools |
| `EnvironmentVariables.HOME` | target user's home | config lookup |
| `StandardOutPath` / `StandardErrorPath` | see `## Jobs` | debugging visibility |
