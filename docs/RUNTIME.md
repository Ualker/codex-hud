# Runtime and recovery / 运行与恢复

[Codex HUD v2.0.1](../CHANGELOG.md)

The native footer receives Codex status line snapshots for the displayed thread. `rollout-discovery.ts` finds canonical files and metadata, `session-finder.ts` resolves ownership, and the observer reads JSONL for panel activity. SQLite supplies discovery and binding evidence. Directory-scoped commands share `session_matches_current_directory`.

JSONL revision checks read a bounded header and the previous append boundary, including same-inode growing rewrites and same-size rewrites with unchanged timestamps. Unchanged files read at most 1 KiB of guard bytes; append checks read at most 1.5 KiB. Consumed token/quota numbers must be finite and non-negative; malformed records preserve the last valid state and are counted.

## English

### What the HUD verifies

- `binding.evidence` distinguishes a direct TUI connect line (`connect-line`), a unique resume after restart (`reconnect`), a process-time match (`startup-timing`) and an unavailable start time (`unverified-start`). A later conflicting resume can revoke a match. Reconnect history advances up to five pages of 2,000 records per refresh. The cursor survives refreshes and the HUD reports catch-up until it reaches the watermark.
- The main pane shell starts Codex and the HUD supervisor. The supervisor starts the observer. Diagnostics verify this process chain, and a replacement observer must confirm the same thread or ready prompt before taking over.
- A unique, verified window can supply an activity endpoint and style to a shared provider. With several verified owners of one thread, the footer uses the minimum width and height across those windows and compatible display settings, with a multi-window badge. It excludes pane-specific activity, titles, details files, and shortcuts. Embedded clients never supply shared routes. While waiting for a verified route, the provider renders one ASCII row with the new snapshot’s usage and `Binding`. It never looks up a private log by directory. New requests can refresh the route every 225 ms during the first 30 seconds and every 750 ms thereafter. After 30 seconds it suggests `codex-hud --doctor`. The deadline alone cannot establish a broken link. Working frames may prepare the next pane inventory up to 30 ms early. All threads on the provider share one pending read, with no repeating idle timer.
- `runtime.binding.awaitingFirstTurn` marks a selected `thread/start` with an ID, only log evidence and no observed turn. The observer checks ownership and the exact thread and TUI before returning empty activity (`{}`). This keeps the footer connected while Codex waits to create the JSONL. Scanning, catching up and incomplete lines return `null`. The provider shows `Syncing` and can retain the same verified owner’s activity for up to six seconds. An explicit binding refusal immediately removes the details file, cancels its delayed write and resets measured output speed and activity. Further connection errors keep `Binding` until the observer accepts the request. A failed collection shows `Log error`. Transport failures show `Unlinked`. Only two consecutive transport failures start an independent, cancellable read for that verified thread. A successful reply retires it. An unknown owner never starts a second scan.
- The first panel lease loads rendering and input modules and starts full Git and project inventory. Input received during loading remains ordered. A closed observer still follows the session and publishes binding changes promptly. The open panel and a detected external viewer coalesce numeric updates over 250 ms. With a closed shared panel the interval is 1,250 ms. The last change is flushed even if requests stop. Thread, privacy-sensitive identity, activity state, permissions and style changes bypass that delay.
- Observer replacement stages the Node path, environment and settings on the main pane. The candidate must reproduce the thread, TUI generation, connection, build and proposed settings, and answer a private IPC check. The controller commits the new channel and preferences in the same guarded tmux command block. If handoff fails the supervisor can restart the observer from the committed values. `settingsStatus` compares a settings fingerprint and title privacy with the live observer.
- The observer records the last matching footer request and its provider build. Probes and panel visits do not count. On demand, `--list`, `--doctor` and the window inspection view read up to ten bottom rows of the managed pane. Only the footer classification enters diagnostics. These checks leave the Codex input and tmux status line untouched.
- A large agent scan (at least 8 MiB unread) validates every committed JSONL line in a worker. Only tracking evidence crosses back into the renderer. A damaged root withdraws active rows and counts while the collector retries. A reopened long history restores recorded command failures even when a later outer call reports completion.
- Overview scheduling preserves in-progress cursors, rotates changed logs and limits parser residency. A TTY receives a full repaint after resize and changed rows between resizes. Pipe consumers receive whole frames. Project health allows for the five-minute deep-idle interval. Quota freshness starts at the beginning of a scheduled scan.
- `--doctor --share` includes only aggregate counters, fixed probe names and version fields. No raw diagnostics are copied. Keep detailed JSON reports local. See [Troubleshooting](TROUBLESHOOTING.md) and [Configuration](CONFIGURATION.md).

### Binding, privacy and recovery

The SQLite scan splits old and new daemon evidence at the precise known process birth, including connections in the same second. With no birth timestamp, conflicting process identities stay pending. A single unverified candidate remains inferred. Each lookup retains its pagination cursors until it finishes. The inspection panel keeps four recent binding changes in memory.

Before a destructive command, the launcher requests a liveness proof over the private socket and rechecks the exact session ID, pane PID, supervisor and channel in the tmux command queue. A replaced process cannot inherit that proof. Older split registrations are checked against their own command and pane. A failed check leaves the target alone.

`--kill` and `--kill --all` check the exact session name against the tmux session ID captured during selection. A renamed or replaced session fails the check. If a build swap is interrupted, the installer checks the staged directories and backups before restoring the previous build. Failed restores leave the backups available for recovery.

Codex 0.180 can write the TUI connect line to `$CODEX_HOME/log/tui/<uuid>.1.log` while daemon requests remain in SQLite. The HUD checks each TUI’s writable descriptor with `lsof` on macOS or `/proc` on Linux, verifies the file identity and reads at most 64 KiB from the first segment. It caches only the startup timestamp for that home, PID and process birth. Older SQLite connect lines still work. After a daemon replacement, the original timestamp helps identify the previous connection before matching its thread to a new resume.

The TUI connect line must match within one second of the first daemon request, an explicit initial `startup-thread-start-*` selection, or the first `thread/resume` for the UUID in the launch command. Both directions must be unique. The command alone cannot claim a connection or override a later selection. A regular `/new` cannot supply startup evidence. Stable unresolved lookups back off from 4 to 12 seconds in normal operation. Relevant PID or connection changes can wake them sooner. A partial cold scan waits until the log cursor has caught up before publishing a selection. An inferred startup match cannot permanently claim the connection. Explicit evidence may reassign it later. For a resume picker or `resume --last`, a unique set of startup timestamps and the live TUI's own log can confirm a delayed selection. Overlapping candidates remain pending.

When native thread writer locks are enabled, a missing lock rules out a retired thread even if SQLite still has its original resume. If both SQLite and the shared ledger have lost the newer selection, the HUD waits for fresh evidence. A lock alone cannot identify a pane.

Press `i` to inspect the binding, last check, pane, TUI and connection. In `runtime.binding.reliability`, `verified` means direct evidence, `inferred` means indirect evidence and `pending` means unresolved, catching up or a failed query. See `waitingReason` and `error` for context. On macOS and Linux, strict diagnostics compare available process start times and check the reported daemon. A stale ready flag cannot override an explicit wait for ownership. A renderer catching up on connection history may keep showing the last known thread. Strict diagnostics report `binding-pending` until it is verified again. If the log query fails, the panel waits for verification. Losing an existing rollout invalidates the binding until a matching file is found again. An empty, newly verified prompt can still wait for its first file.

A standalone footer checks its file path on index changes and every 30 seconds. If several windows share one daemon thread, an ambiguous feed cannot identify the foreground window. After a switch the panel can check the live inventory every four seconds, then verify the TUI, thread and screen again. When quota, pane or Git scans overlap, a late result cannot replace a more recent sample. Quota freshness starts when the scan begins. Detail writers and lock owners keep a file descriptor open through handoff, so rapid reuse of an inode cannot give a retired process ownership of the new file.

An explicit sessions directory outside the default tree limits discovery and binding to its real path. A symlink to the default tree retains the normal archive lookup. Agent metadata and parent links in any available state database keep child threads out of root selection. A file rotation or thread ID mismatch invalidates the parser snapshot. SQLite cursor checks compare a bounded set of historical rows to recognize an in-place restore. An edit confined to unsampled rows can escape detection.

If publishing the current binding fails, the HUD tries to withdraw its previous value, marks `binding.publicationPending` and retries the latest selection after 300 ms, doubling the delay up to 8 seconds. A jump validates the live owner, selected thread and matching diagnostics when available. A log-only row has no live destination. An expired main pane cannot be replaced by an unrelated sibling during reattachment.

The launcher validates dependencies with the selected Node during startup, staged installation, strict diagnostics and reload. A batch validates imports and launcher syntax before replacing any observer. The supervisor uses the absolute executable in `@codex_hud_node` and records its PID in the pane option `@codex_hud_supervisor`. Build identity covers `bin/codex-hud-observer` and `bin/lib/native-codex.sh`. The wrapper strips cmux credentials and bootstrap variables from child processes. A private attach checks the running observer's settings. A plain reload retains title privacy and the machine's polling choice unless overridden.

The launcher captures the immutable session and pane IDs in the original `new-session` command and uses them through setup and attach. Native publications target the registered main pane. The same tmux command queue checks session ID, live main process, supervisor, channel and data namespace before setting options. A rename updates the display name. A replacement with the old name receives no updates. Preference and read status changes to the same option are coalesced. If writing that option fails, the HUD retries the latest value once after 180 ms.

Opening the panel starts an ownership check and samples at most ten rows of its own terminal. A wrapped or clipped startup message, copy mode, a failed capture or a changed pane leaves the panel waiting. When the screen is clear, a slow lookup gets a waiting view after 200 ms. The panel retries with backoff. Pressing `r` requests a fresh check, coalescing a burst with the running lookup. The CLI’s own `Initializing status line…` and the provisional `Binding` footer both suppress details, navigation and edits until the marker clears and the observer verifies a new thread or a matching request from the current TUI. Text on screen can only withhold access. It cannot identify a thread. No screen text is persisted. Both reattachment and same-pane relaunch verify explicitly requested title and tool privacy with the running observer.

### Activity and quotas

Reconnecting the same thread preserves its quota pool. A different thread invalidates old lookups, trends and pending publications. The new thread needs its own log signal or a fresh, verified native `codex` pool before account data can supplement the display. A credit balance alone cannot identify the pool of previously observed windows.

The verified footer feed records the last four history state changes. Only the current TUI generation may supply its rounded native 5h and 7d values and reset times. Inspection labels these separately. When logs have no live allowance or alert, the panel can use a fresh named `codex` reading for the same pool. It cannot merge pools, issue notifications or infer trends from those rounded values.

Cold and incremental reads retain up to five confirmed tool failures, including a bounded command summary, time, turn and exit code when available. A terminal record predating the active turn cannot close it, even if the ID was reused. A background agent scan stops at the captured file boundary and a truncated cursor triggers a new read. Agent trees retain the connecting ancestors of visible agents.

Tool elapsed time is the union of observed intervals. Missing history is marked as partial. Approval time begins when this renderer observes the prompt and may overlap a tool call. Other time includes waits. The HUD cannot determine exact model computation time from a rollout.

A named exhaustion can be cleared only by its own reset or updated evidence. An exact record at the 256 KiB tail boundary is included. Quota scans check file attributes on every pass and resample content in the newest batch, active files and changed files. Unchanged inactive files can reuse a previous check for up to five minutes. At 8,192 metadata entries, hot callers can evict the least recently accessed entry. A cold sweep reads overflow without displacing recently checked data. Quota notification claims overlap for resets up to two seconds apart across renderers using the same destination.

The bound rollout drains complete backlog batches with an event-loop yield between batches. Partial records wait for more bytes. Pending forks keep their parent and child cursors and track turn IDs for the lifetime of the tracked thread. Both `task_started` and `turn_started` open a turn. A yielded script stays active while polling its cell. Nested MCP `isError` results count as failures. A non-null turn error with an unknown shape prevents success notifications. Tagged progress cannot reopen a finished turn. Tool acknowledgements update the matching call ID in place. Plan proposals wait for successful completion, including a yielded cell, or an authoritative plan update.

An agent keeps its original spawn time for file discovery across archive moves. Each turn has its own elapsed timer. A provisional start expires after two minutes or a matching parent completion or interruption. A child’s local turn and its live descendants take precedence. Inactive and expired children keep their file watches with a five-second fallback. Until a replacement root has its first complete record, the previous tree is withdrawn. A new child file can wait for its first complete header without a tracking error. A damaged fork source uses bounded retries while its revision is unchanged. A new revision triggers a new read.

Each quota window keeps its own observation time, reset and trend. A credits-only update cannot make an older window look new. Match by pool and duration even if a window moves between slots. The summary uses the newest live window. Details show each live window’s age, also available in `runtime.quota.windows` as `minutes` and `observedAtMs`. When a named pool lacks a window or an explicit spending decision, the search can continue in batches through eight days of logs. An unscoped search checks up to 24 eligible files.

Each file keeps up to four independent pool cursors, advancing only past complete lines. Tool output preserves earlier observations and their timestamps. A cold read normally covers the last 256 KiB. For the six newest files and active files, an empty page or a cut line occupying at least half the page allows one more 256 KiB read. A first reading buried deeper can remain unknown until a new event arrives.

### Operations and diagnostics

The first successful attach starts the CLI and the observer. A failed attach can remove only its own unfinished, unattached session. Reattachment keeps the original checkout and CLI. The observer starts without terminal input, retains the verified session state while the panel is closed and emits frames only while a popup is connected. New sessions do not install split resize hooks or send keys to the Codex prompt.

The tmux prefix followed by H or S opens the lightweight client on the requesting terminal. The observer owns the view, input parser and state. Its private socket has a unique generation in a user-owned directory. A second client can see a busy notice but cannot send input to the open view. Closing the popup releases the view, search, selection and peer subscriptions. Panel commands with multiple attached clients require the keyboard shortcut. Existing personal bindings always take priority in automatic mode.

`--reload --all-dirs` scopes work to this checkout, Codex data namespace and tmux server. It restores the saved working directory, Node, PATH and observer settings. Targeted and same-directory reloads use the caller's Node and PATH, retaining each window's omitted display settings and polling interval. `--dry-run` reports preflight state without changing the build or running processes. `--outdated` requires a proven build difference. With an explicit `--target`, an outdated shared observer that has lost its binding can recover if the new code independently verifies the foreground thread, rollout and live daemon connection. The replacement must confirm the same connection, TUI generation and thread before publishing. A stale or conflicting publication still blocks the reload. A cross-directory sweep skips old split sessions and foreign installations. A failed native target still makes the batch fail after trying the remaining sessions. `--reload-native` separately verifies the shared MCP provider per thread. See [configuration](CONFIGURATION.md) for updates and session recovery.

`npm run build` validates the package and lockfile versions and records `hudVersion` and the input and output fingerprints in `dist/.codex-hud-build.json`. Its `version` field describes the manifest schema. Keep this file when moving `dist`. The observer and MCP provider capture their release at startup. On launch a version-only change can reuse installed dependencies after verifying the lock, installed packages and imports. Any change in the locked dependency graph still requires installation. `--list`, `--reload`, `--doctor` and the update reminder compare runtime code and the dependency lock. Identical code with different timestamps or declaration files does not require a reload.

The first completed binding check publishes diagnostics promptly, followed by a ten-second interval or twenty seconds in deep idle. `--doctor --json` reports `diagnosticsAgeMs` and `diagnosticsStatus`. A report older than 30 seconds is stale. For new renderers the pane PID must match the renderer or its supervisor. A missing, dead, replaced or unverified owner cannot certify a fresh HUD.

`hud.provider.registration` compares the local user file with the expected shared registration. Possible values are `current`, `update-needed`, `different`, `missing`, `unreadable` and `unknown`. The check is passive, so `hud.provider.running` is `not-probed`. Compare each pane’s `footer.requestBuild` and observer `buildStatus` separately. Only a live activation probes the provider resource.

In JSON, `hud.version` identifies the source release, `hud.buildVersion` the installed release, and `panes[].runtime.build.version` the observer at startup. `hud.buildPending` reports whether the source needs a build. `hud.buildId` identifies the installed code, even while source edits are pending. The `summary` aggregates fresh snapshots. Each pane has a `buildStatus`. Runtime fields include `binding.lastChange` (time and evidence source), `cadence.idleReason`, `resources` (RSS, SQLite worker and subscription counts), `probes.psTable`, `probes.psStart` and native `sqlite.slowQueries` categories. `probes.ps` already includes both ps subtypes. The first snapshot and attention changes publish outside the periodic interval.

`panes[].footer` identifies the launch type, provider, visible footer and age of the most recent real request. After 30 seconds the current request expires. `lastSeenBuild` retains the earlier comparison, while `requestBuild` and `requestFresh` describe the current frame. Strict mode flags a recognized default, failed or recently outdated footer. A menu or draft can leave visibility unknown. `--share` exports aggregate counts. `--watch` skips screen captures.

`--doctor --strict [--json]` verifies the current checkout and Codex data scope on the current tmux server, across project directories. It checks installed dependencies, the build, required executables and SQLite backend, the registered main pane, observer ownership or an existing split renderer, fresh diagnostics, published binding and exclusive process or connection identities. The Codex check looks for a usable executable on PATH and makes no authenticated call. A ready prompt is allowed, as are independent clients on the same thread. A missing process table, an unverified renderer, two consecutive unresolved reads of the same database, no matching HUD or another failed check returns 1. The JSON result adds `strict.ok`, `strict.checked`, `strict.processScan` and `strict.issues` with machine-readable codes. The ordinary `panes` and `summary` retain their original scope. Plain `--doctor --json` returns 0 when a report is produced.

`--doctor --share` and `--doctor --json` include activity groups, refresh reasons, skipped frames, painted rows, synchronous input counters and the 60-second maximum delay of the existing one-second collector timer. CPU totals are milliseconds. Renderer CPU includes SQLite worker threads. Worker CPU covers only the current worker lifetime on supported Node runtimes. On macOS and Linux, reports and `--watch` optionally sample reaped children with Python 3 outside the renderer. Check sample counts before interpreting a zero.

`--doctor --watch [SECONDS]` starts with a baseline and compares newer fresh samples with the same pane, PID and renderer start time about every ten seconds. Missing or reset counters do not create work. Check `summary.busiest` for the largest measured CPU share, `processHistory` for scans, reasons, rechecks and pruning recovery, `ledgerTail` for shared log-tail work and `sqliteWorker` for worker starts and retirements. A mixed fleet can have fewer measurements than panes. See `samples` and `distribution.count` for coverage. `resources.cpu` covers up to five minutes as a percentage of one core. On Linux the doctor and inspection panel read RSS and PSS from the same `smaps_rollup` on demand. If unavailable, RSS falls back to Node. Watch compares RSS only across the same sample source and process generation.

`probes.*.distribution` reports p50 and p95 upper bounds from fixed latency buckets. A null bound means over 8,000 ms. `rolloutPaint` measures a change notification for the bound rollout through parsing changed data and the next render call. This excludes time before notification and terminal display latency. Several changes can share one frame.

`sqlite.statements` counts native SQL statements. `sqlite.access` separates backend requests, cache hits, coalesced reads and failure stages (`open`, `init`, `statement`, `cli`, `timeout`, `worker`). One incident that cancels several queued reads counts once. `sqlite.failures` covers those same incidents, including CLI failures. `resources.recentSqlite` covers 60 seconds. `lastFailure` records a stage, safe code and time. A successful read of the affected database clears its streak and sets `lastRecoveryAt`. The renderer publishes no database filename or SQL in these fields.

Single view reads a short `@codex_hud_attention` signal on the same tmux call that publishes diagnostics. Signals require a matching pane and live owner, namespace and age under 30 seconds. A thread counts once, excluding the current one. No peer logs are opened by this check. The overview saves up to 128 hashed thread/turn receipts for seven days in `@codex_hud_read` on its own tmux session. Startup reads preferences and receipts together in one tmux call. Each is decoded separately so a corrupt value cannot reset the other. Search text stays local to the renderer.

Clicking the `[me]` row or pressing `Enter` on it opens single view in the same HUD. For another session in cmux 2, the target tmux client must match the terminal ID recorded on attach. The HUD focuses its only live tab. A missing or ambiguous match leaves both clients in place.

`b` returns to the previous live session. `B` shows the client’s recent destinations (up to eight, less than 24 hours old). Search keeps the previewed target across refreshes. If it changes or disappears, select again before jumping. Help and inspection preserve the previous page and history selection. Navigation verifies the source client and destination before switching. If a pane disappears, choose again. `z` is temporary and clears on entering overview or restarting the renderer.

In a managed popup `f` toggles the list of other live HUDs needing attention. Dismiss it to restore the normal search, selection and filter. In Overview, `n/N` also see log-only issues. The older standalone overview uses `f` for all issues. `u` filters unread rows, `m` toggles a mark and `n/N` cycle through actionable rows within the current filter and search. The receipt limit applies after merging previous records. Manual marks and unread completions take priority over working and read rows.

A TUI's in-process evidence is scoped to its PID and birth time when available. Discovery retries while the daemon is still starting. A startup time match cannot take a connection with a known or disputed owner. A malformed tool input increments the invalid-record count and parsing continues. A new turn retires unfinished calls, and completion items identified as belonging to an earlier turn cannot complete the new turn's calls.

When connection ownership is uncertain, the single-session info panel (`i`) and `runtime.binding.waitingReason` explain why binding is pending. Simultaneous binding and liveness probes share one pane PID lookup and one process table request. The table is discarded after the request. Background polling starts with a per-process offset under 250 ms. Initial collection, file events and keys remain immediate.

On macOS, concurrent requests share process birth times per PID. A 12 ms window groups overlapping cold requests. For 4–24 PIDs, macOS uses up to four concurrent single-PID `ps` calls under a shared eight-second deadline. Other group sizes use a single query. A new PID can be probed while an unrelated lookup is running. Readers back off for up to 500 ms if the shared cache writer holds the lock. An unavailable cache falls back to a local query. Up to 512 participants remain eligible for batching for one minute. Birth evidence for other processes expires after 750 ms. Only PIDs, timing and coordination data are shared. Linux uses `/proc` when available.

For in-process server detection, up to 64 indexed threadless checks share one query. For the remaining PIDs, start with the latest 2,048 IDs, then search up to 24 hours of history. HUDs with matching commits, process generations and compatible time windows can share historical results for up to 30 seconds. On append, recheck the first row and up to five points near the previous tail. If pruning removed the tip, replay from the newest matching point only when at least two points survive and one is within 2,048 IDs of the old tip. Rewind, changed anchors or insufficient evidence require a fresh lookup. A historical rewrite outside the samples can temporarily escape detection when committed with an append. The first incremental miss starts a 60-second deadline. The next poll after that deadline rechecks the negative even if further writes have stopped.

A warm binding can use an index of the last 64 log IDs. For up to three seconds, HUDs in the same namespace can share the watermark and matching numeric process IDs for the exact database version. A matching request, daemon connection, cursor gap or unreliable index falls back to the normal log reader. No log bodies are shared. A passive checkpoint or a change only to WAL inode status time (ctime) on Linux preserves the process history result. The WAL headers still identify new commits, including updates to existing IDs.

On Unix, closing a second descriptor for an SQLite file can release another thread’s locks in the same process. See [SQLite’s locking notes](https://www.sqlite.org/howtocorrupt.html#posix_advisory_locks_canceled_by_a_separate_thread_doing_close_). Header readers keep up to 24 descriptors by file identity until the native worker exits. When that limit is reached, additional files use uncached SQL until the worker retires.

The state index keeps at most four snapshots of up to 256 rows each, keyed by database and result limit. A later cutoff can filter an unchanged snapshot in memory. A wider time window, a new database or a WAL commit requires a fresh read. The process fallback reuses a single thread candidate only while its database version, PID list and time window still match. Each pane trims old thread metadata to 128 entries, preserving its current binding and candidates. After 30 seconds, confirmed metadata can be reused if the sole state database has the same revision and its rollout still exists. This check also applies before deep idle.

While a verified thread awaits its first turn, keep the two-second lifecycle poll. Unchanged index revisions can skip SQL and let full discovery back off to once a minute. Check the first state change immediately. Continuous unrelated writes can reuse a negative lookup for five seconds. A file event, first turn or forced check bypasses that delay.

After 30 seconds outside Overview, drop its inventory, parsers, snapshot and decorated rows. Read receipts survive. A closed panel releases its project and Git snapshots after the same interval and retains its last good configuration. Deep idle also releases completed overview parsers, drops local query results and releases native SQLite handles. If another session keeps the database busy, new idle handles use a 256 KiB page-cache target each. Waking restores normal defaults. These settings apply only to HUD read-only connections.

The normal worker timeout is 30 seconds after the last completed read. In deep idle a quiet worker can retire after 8 seconds. An early restart restores the normal timeout to avoid cycling. Pending queries always finish before idle retirement. Only stable, verified connections can slow down full discovery. The ceiling rises to 18, 30, 45 and 60 seconds after 30 seconds, 2 minutes, 5 minutes and 10 minutes of quiet respectively. The two-second connection checks, explicit refreshes and file events remain active.

Codex 0.164.0 `additional_tools` records are recognized as tool definitions. They do not trigger compatibility warnings or count as tool executions; other unknown record types still produce diagnostics.

Codex `configuration_update` records update the displayed reasoning effort without changing tool or turn activity. For a `persistent` turn, Codex 0.180 can also report `disabled` on a response. The HUD keeps the selected mode until the thread or turn changes it. A regular `disabled` selection remains visible. These settings survive a reload with a large session log.

Codex 0.172.0 supports a `granular` approval policy with separate switches for different approvals. The HUD reads this form from global configuration, explicit CLI config overrides, `turn_context` and `thread_settings_applied`. Effective granular policies appear as `Approval: granular`. An unrecognized policy in a session record displays as unknown while the same record still updates its model and sandbox. A repeated managed permission profile keeps the explicit sandbox name last recorded for that exact filesystem and network policy.

On a cold read of a long session, the history scan restores context usage and quota independently. A recent token-only record can coexist with an earlier exhausted quota window, and a recent quota-only record can coexist with earlier token usage. A windowless quota reading keeps its own observation time and the previous window's unexpired reset.

Rollout reads discard stale work after rebinding, validate record envelopes, and replay large backlogs in bounded batches. `Catching up` identifies pending data. Cold reads retain outstanding tool calls for the active turn even when they began before the fully replayed tail. An explicit call ID must match before a command can update a tool. Notifications wait for the bound log to catch up. Each event takes its first observation as its baseline. A late quota read cannot replay an old limit alert or delay a new approval. Progress and reasoning records carrying an older turn ID leave the current turn intact. Turn events are scoped by session/turn; quota alerts are scoped by data scope/window, so a new turn cannot repeat an unchanged quota alert. An explicit unavailable `CODEX_HOME` reports an error instead of reading another profile.

Daemon binding preserves identified connections of surviving TUI processes even after hours without request logs. Connect-line evidence takes priority; overlapping startup evidence stays unbound instead of guessing by launch order. When pairing by startup time, both the client and the connection must have a unique match. The binder reads candidate log databases with the fields needed for the query and notices schema changes committed through the WAL. Shell snapshots match the tmux server’s socket and PID as well as the pane ID. Conflicting evidence leaves the HUD waiting. Unchanged snapshots reuse their parsed ownership. Replacing the SQLite log file invalidates the ledger offset and its shared snapshot. An idle in-process client can reuse a fully consumed database revision, including its WAL commit state. A new commit still triggers a lifecycle check. Shared history retains connections belonging to live clients.

The foreground selection skips temporary forks, persisted `tui_side_chat` threads and subagents. File watchers use the same role check before requesting full discovery. After the latest request is excluded, the finder checks up to 32 adjacent forks together. A start or resume ends that batch. Codex can archive a side chat without emitting a new resume event. The main pane then keeps its previous selection, including a branch opened with `/fork`. A normal `/fork`, `/new` or `/resume` changes the selected thread. A shared footer can show `Side` with the side chat’s own usage once the state index confirms its role. This label grants no access to the parent’s activity or private details.

Codex 0.178 can start a temporary thread on the same connection as the foreground task. The HUD recognizes quoted and unquoted `temporary-structured-*` request IDs in the outer RPC span. These requests update connection timing without changing the selected task or clearing its activity. The shared ledger retains the identified temporary thread IDs per connection so an old snapshot cannot restore them after log rotation. A missing rollout alone is still valid for a new prompt.

Automatic reattachment, bindings, overview and shared quota use one data scope derived from canonical `CODEX_HOME` and `CODEX_SESSIONS_PATH` directories. Symlink aliases share a scope; different accounts in the same project do not. The overview shows session and attention counts plus the current filter; the scope identifier remains in diagnostics. Enter on a selection that disappeared reports it unavailable instead of opening another task. Legacy HUDs without scope metadata stay out of the overview until reloaded; `--doctor --json` marks their scope as unverified.

The shared daemon ledger records the TUI PID and birth time for each confirmed connection. After a daemon replacement, a surviving TUI recovers through its previous selection and a unique initial resume observed within 30 seconds of daemon startup. The first HUD to reconnect retains the predecessor ledger for its siblings. Each refresh matches that evidence against current requests, including a resume that arrived after initialization. Reconnection follows the foreground thread across side conversations. A reused PID with a different start time cannot inherit the old connection. For older ledgers without process births, the binder checks the TUI’s connect line against its live generation. If that line has rotated away, recovery also requires a unique connection at process birth and the TUI’s own matching transcript log.

A confirmed `binding` in `@codex_hud_diagnostics` identifies the foreground TUI with `tuiPid` and `tuiStartedAt`, and the server connection with `daemonProcessUuid`, `daemonStartedAt` and `daemonConnectionId`. Birth times are epoch milliseconds. The selected thread and `daemonLogRowId` describe the same scan of `daemonLogPath`. Consumers can check for later selections before acting on that thread. A successful new prompt with a pending UUID carries the same evidence and a null session ID.

Overview counts each session once. A pending question and approval on the same thread count as one waiting session. When names collide, the destination uses the full pane number. On wide terminals `@branch` distinguishes same-named projects by their initial branch. Hiding titles also hides that branch.

On a narrow overview, clipped titles that look alike reveal their first differing text when space permits. A three-row search combines health and quota alerts on one row to keep the selection visible.

The overview retains at most 20 parsers and advances at most 8 per refresh, with a 100 ms scheduling budget (an already-started bounded batch finishes). Current, selected and actionable sessions receive priority; other rows rotate at a slower cadence and retain their last snapshot. A fully parsed row keeps its file revision after its parser is evicted. An unchanged row can reuse that result. A Fleet receipt for an outstanding question triggers a refresh of the affected row. Rows waiting for log data show `Updating`. A confirmed approval, failure or interruption takes priority during catch-up. HUDs on the same data scope and tmux server share short-lived snapshots. Native and CLI SQLite probes are timed; native statements exceeding 50 ms log a query digest, row count and query plan without SQL literals.

A changed file must match the shared revision before its row can be reused. Other verified, complete rows survive a peer append. On waking from deep idle, both the renderer and the overview data cache refresh. A refresh superseded by a binding change discards its rows and their file revisions together. An older local parser cannot overwrite a newer adopted snapshot; existing backlogs and newly appended files share an age-based queue so continuously busy peers cannot starve catch-up work.

Session discovery records existing names, starts directory watches and scans again for files created during startup. This applies to both native and polling modes. It also checks for missed additions and releases old date directories at local midnight. The bound rollout, active agents and tracked overview rows retain exact file subscriptions. Without a usable session index, or with a separate sessions root, each overview refresh checks at most 256 additional historical files. HUDs in the same data scope share the cursor and recently active paths. An unindexed, unbound session resumed in an old directory can appear on a later page. Retries of malformed agent records check the failing bytes, including invalid field values, and pick up an in-place repair.

An up-to-date bound parse can immediately repaint its own row for the same thread and file. Shared-thread rows use the merged pane state. Peer events coalesce within a one-second refresh interval. Concurrent readers on the same tmux server and data and privacy scope can share a refresh. A reader waits up to 120 ms before collecting independently. The periodic fallback runs every five seconds, or every thirty in deep idle.

Changes arriving during a refresh stay queued for the next pass. If more than eight files change together, readers can share progress and mark the remaining unverified rows as `Updating`. Collector results arriving within 16 ms can share a frame. Input and resize events paint immediately.

Shared SQLite results require an explicit metadata-only query. Log bodies remain in process memory. File fingerprints use digests. On snapshot writes each process checks up to 64 disposable cache entries every 15 minutes, removing its user's regular files older than one day. The sweep excludes symlinks, ledgers, notification claims and trend history. Common Cookie and Authorization headers are redacted before truncating display text. Keep arbitrary secrets out of prompts and labels.

In full details, `Skills enabled: enabled/discovered` describes filesystem inventory and inspected configuration, **not skills loaded in the current turn**. Sources include repository and user `~/.agents/skills`, `/etc/codex/skills`, legacy `.codex/skills`, and explicit system/admin roots. Canonical `SKILL.md` paths deduplicate symlinks; `[[skills.config]] enabled=false` in `CODEX_HOME/config.toml` disables entries. The HUD does not reproduce Codex's project trust or complete profile merge; runtime loaded count remains unknown.

A local install or sync preserves files tracked under `node_modules` or `dist` when the build does not emit them. The staged renderer must still provide its required entry points before activation.

Unexpected global exceptions stop the observer. Its supervisor makes up to three attempts per crash burst, with increasing delays. Codex stays running. Ordinary exits and startup configuration errors stay stopped. Uninstall removes owned aliases and verified management markers while keeping foreground programs. Alias recovery checks the source path and preserves newer or multiline declarations and incomplete backups for review.

The offline [performance benchmark](./PERFORMANCE.md) covers frame rendering and four concurrent long-log readers. `npm run bench:runtime` defaults to 1/5/20 native observers, one shared MCP provider per run, private tmux, synthetic Codex connections and real SQLite, Git and file watchers. It measures startup, thread switches, panel opening, steady reads, idle and wake. `--mode single`, `--mode mixed` and `--mode overview` exercise the standalone renderer. `--active 1 --background-logs` adds one busy client and unrelated log traffic. `--reconnect` replaces the simulated daemon and renumbers its connections. Failed runs retain bounded logs and measurements in the printed directory.

## 中文

### 归属、重载与状态恢复

- `binding.evidence` 分为终端直接连接记录（`connect-line`）、重启后的唯一恢复记录（`reconnect`）、启动时间推测（`startup-timing`）和启动时间不可用（`unverified-start`）。后续出现矛盾时会撤销推导的匹配。每轮最多读取 5 页重连历史，每页 2,000 条，保留游标，追赶期间显示等待状态。
- 主窗格的 shell 启动 Codex 和 HUD 监督进程，监督进程再启动观察进程。诊断会核验这条进程链。重载时，新的观察进程须确认原线程或就绪状态后才能接管。
- 共享服务仅从归属唯一且已核验的窗口获取活动数据。同一线程有多个已核验窗口时，底栏显示“多窗口”，采用各窗口的最小宽度、最小高度和共用样式，不引用任何单个窗口的活动端点、标题、详情文件或快捷键。内嵌客户端不参与共享路由。确认归属前，底栏只用一行 ASCII 显示新快照的用量和 `Binding`。前 30 秒收到请求时最短每 225 毫秒查一次，之后使用 750 毫秒的常规间隔，并提示 `codex-hud --doctor`。等待时间本身不能证明连接异常。工作中的请求可提前 30 毫秒准备下一份窗格列表，服务内所有会话共用一次预读，空闲时没有额外周期定时器。
- `runtime.binding.awaitingFirstTurn` 表示已确认新会话，尚无首轮消息。身份核验通过后返回空活动 `{}`。读取、追赶历史和等待日志写完时返回 `null`，底栏显示 `Syncing`，同一已核实来源的旧活动最多保留 6 秒。观察进程明确拒绝归属时，立即撤销详情文件与排队写入，清空活动和输出速率。若随后连接失败，继续保留 `Binding`，直到重新核实。日志读取失败显示 `Log error`（读取失败）。通信失败显示 `Unlinked`（未连接），连续两次通信失败才独立读取该线程。观察进程恢复后立即取消备用读取。归属不明时不启动备用读取。
- 首次打开面板时加载渲染和输入模块，按原顺序处理加载时到达的按键，同时启动完整 Git、技能和规则采集。面板关闭时继续跟踪会话，绑定变更立即触发诊断发布。面板打开或检测到外部查看器时，详情文件在 250 毫秒内合并数值更新。共享面板关闭时延长到 1,250 毫秒，并保证写入最后一帧。线程、标题、工作目录、活动状态、权限、样式等改变时立即发布。
- 观察进程重载时先把新 Node 路径、环境和设置暂存在主窗格。候选进程必须核对原线程、TUI 进程代次、连接、构建及拟应用设置，并响应私有通道检查。控制端在同一个带条件的 tmux 命令块内提交新通道与偏好。交接失败时，监督进程可从原有设置重新启动观察进程。`settingsStatus` 核对保存的设置指纹、标题隐私与运行状态。
- 观察进程记录最近一次匹配的真实底栏请求和服务构建，探针、面板访问均不计入。`--list`、`--doctor` 和窗口检查页按需读取主窗格底部最多 10 行，只在诊断中记录底栏类型。检查时保留 Codex 输入内容和 tmux 状态栏设置。
- 未读部分达到 8 MiB 时，子代理扫描在后台线程逐行验证完整 JSONL 记录，只把跟踪所需的证据交给渲染进程。根日志损坏时撤下活跃行和计数，修复后自动重试。重开长日志会恢复已有的命令失败记录，外层脚本结束也不会覆盖退出码。
- 总览保留仍在追赶的解析进度，轮换处理发生变化的文件。终端在尺寸变化后完整绘制，平时仅更新变化的行。管道输出保持完整画面。项目扫描告警考虑 5 分钟的深度空闲间隔，额度刷新从采集开始时计时。
- `--doctor --share` 只导出汇总计数、固定探针数据和版本字段，逐窗格详情保留在本地。参见[排障](TROUBLESHOOTING.md)和[配置](CONFIGURATION.md)。

### 绑定、隐私与恢复

SQLite 按已知进程启动时刻区分前后两代，即使连接日志落在同一秒也分别判断。缺少进程启动时间时，证据冲突会等待复核，单一的未核实候选只标记为推断。历史分页进度保留到本次查找结束。`i` 在内存中保留最近 4 次归属变化，显示时间、线程短 ID 或状态及依据。

关闭会话前，先用私有套接字确认观察进程仍在运行，再在 tmux 命令队列内核对原会话 ID、主窗格进程、监督进程和通道。窗格换过进程后，原来的凭据失效。旧分屏按其启动命令与窗格核验。核验失败则保留现场。

Codex 0.180 可将 TUI 的连接记录写到 `$CODEX_HOME/log/tui/<uuid>.1.log`，daemon 的请求仍留在 SQLite。HUD 在 macOS 上通过 `lsof`、Linux 上通过 `/proc` 核对每个 TUI 正在写入的文件，确认文件身份后最多读取第一段日志开头的 64 KiB。缓存按数据目录、PID 和进程启动时间区分，只保留连接时间。旧版 SQLite 连接记录仍可用。daemon 重启时，先用原始连接时间找到上代连接，再根据会话匹配新的恢复请求。

TUI 的连接时间与 daemon 首条请求、首次明确的 `startup-thread-start-*` 选择，或与启动命令中 UUID 一致的首次 `thread/resume` 请求相差不超过 1 秒时，仍须双向唯一匹配。启动命令不能单独决定归属，也不会覆盖后续切换。普通 `/new` 不提供启动证据。进程和日志稳定但归属未明时，正常模式的完整检查间隔从 4 秒逐步延长到 12 秒。相关进程或连接的新证据可以提前唤醒检查。冷启动分批读取连接历史，追平后才发布选择。按启动时间推断的结果不会固化为永久归属，后到的明确证据可纠正它。 对选择器恢复及 `resume --last`，可结合唯一匹配的启动时间和该 TUI 正在写入的日志确认较晚出现的选择。多个候选重叠时继续等待。

启用原生线程写锁时，即使 SQLite 还保留旧的恢复请求，HUD 也会排除已释放写锁的会话。如果 SQLite 和共享记录都丢失了后续切换信息，HUD 会等待新的证据。写锁本身不能确定会话属于哪个窗格。

用 `i` 查看绑定、上次检查、窗格、TUI 和连接。诊断中的 `runtime.binding.reliability` 分为直接证据 `verified`、间接证据 `inferred` 和待确认 `pending`。追赶历史或查询失败时，可结合 `waitingReason` 和 `error` 定位原因。macOS 和 Linux 的严格诊断会核对可用的进程启动时间和已上报的 daemon。明确等待归属时，旧的就绪标记无法通过验收。追赶连接历史时可以继续显示上次确认的线程，严格诊断会报告 `binding-pending`，直到再次核实。日志查询失败时，面板等待重新确认。曾经存在的会话文件消失后会撤销验证，直到再次找到匹配的文件。刚核验过的新会话仍可等待首次落盘。

独立底栏在索引变化时重新定位日志，另有 30 秒兜底复查。多个窗口共享同一个 daemon 线程时，共享活动无法唯一指向某个窗口。切换后面板最多每 4 秒查一次在线窗格，再核对 TUI、线程和屏幕。额度、窗格或 Git 采集重叠时，按采样开始时间判断新旧，慢请求不能冲掉更新的结果。额度缓存从扫描开始计时。详情文件和锁在交接期间保留已打开的文件描述符，避免系统快速复用文件编号时，旧进程误删新文件。

显式指定独立的 sessions 目录后，候选文件的真实路径必须在该目录内。指向默认目录的符号链接仍可使用默认归档。日志元数据或任一可用 state 库确认的子代理都不会接管主会话。日志轮换或线程 ID 不符时，解析器会丢弃旧快照。SQLite 游标通过有限的历史行抽样识别原地恢复，仅修改未采样行时可能无法检出。

发布绑定失败时，HUD 会尝试撤销自己之前的公告，标记 `binding.publicationPending`，300 毫秒后重试最新选择，间隔逐次翻倍，最长 8 秒。跳转时重新核对在线进程、选中线程及可用的诊断信息。仅有日志的行没有在线目标。原主窗格退出后，重连不会把旁边的窗格认成主窗格。

`--kill` 和 `--kill --all` 在关闭前核对完整会话名和选取时记录的 tmux 会话 ID。会话改名或被替换时停止关闭该项。安装时若构建目录切换中断，安装器根据候选目录的身份和备份位置恢复旧版本。自动恢复失败时保留备份供手动处理。

新建会话、安装候选版本、严格诊断和重载都用选定的 Node 加载运行依赖。批量重载在首次替换前检查依赖和启动脚本语法。监督进程使用 `@codex_hud_node` 中的绝对路径，PID 写入窗格选项 `@codex_hud_supervisor`。构建标识覆盖 `bin/codex-hud-observer` 和 `bin/lib/native-codex.sh`。子进程不继承 cmux 原始凭据与启动变量。按隐私要求复连时核对观察进程的实际设置，普通重载保留隐藏标题和轮询选择，除非显式覆盖。

启动器在创建会话的同一条 `new-session` 命令中获取会话和主窗格 ID，初始化和连接时始终使用这些 ID。原生观察进程向登记的主窗格发布状态，同一条 tmux 命令队列内检查会话 ID、主进程、监督进程、通道和数据范围。改名只影响显示名，复用旧名字的会话不会收到写入。偏好和已读状态按选项合并连续变更，写入失败后等 180 毫秒，用最新值重试一次。

打开面板时同时核验会话归属和本窗格底部最多十行。折行或裁切的初始化提示、复制模式、采样失败和窗格不匹配都会进入等待状态。即使屏幕正常，核验超过 200 毫秒也先显示等待页。自动复核逐步放慢，按 `r` 可主动核验，连续按键合并处理。从 Codex 显示 `Initializing status line…` 到共享底栏显示 `Binding` 期间，隐藏旧详情并暂停跳转和编辑。标记消失后，还要核实新线程，或收到当前终端发来的匹配请求，才恢复原视图。屏幕文字只能用来暂停显示，归属仍须独立验证。检查过程不保存屏幕文字。带隐私要求复连或在原主窗格重新启动时，会向运行中的观察进程核实标题和工具详情设置。

### 活动与额度

同一会话重连可保留额度池。切换到其他会话后，旧查询、趋势和待发布的额度结果立即失效。只有新日志证据或近期已核验的原生 `codex` 额度池能恢复对应的账户查询。仅有余额变动不足以判断之前额度窗口的归属。

底栏保留最近四次历史状态变化。检查页分别显示原生快照的 5 小时和 7 天剩余额度、更新时间以及日志读数。只有同一终端进程确认的近期 `codex` 额度池，且日志没有有效额度窗口、告警或其他明确额度池时，才用快照补充面板。快照不参与跨池合并、趋势预测和通知。

冷读与增量解析都保留最近 5 条已确认的工具失败，包括有记录的时间、脱敏命令头、退出码和所属回合。即使复用同一回合 ID，早于本轮开始的旧终态也不能结束当前任务。子代理后台读取以本批开始时的文件末尾为界，截断导致游标失效时重新读取。子代理树保留可见节点及连接它们的祖先。

工具时间按观测到的执行区间取并集，历史缺失时标记为部分统计。审批计时从当前 HUD 观察到提示开始，与工具时间可能重叠。其余时间还包含等待，无法从日志精确推算模型计算时间。

明确的额度告警按对应窗口的重置时间或新读数解除。文件尾部 256 KiB 边界恰好是行首时保留完整记录。每轮检查候选文件属性，优先核验最新一批、活跃和变化文件的内容。未变化的非活跃文件最多复用五分钟。元数据缓存达到 8,192 项时，活跃调用逐项淘汰最久未访问的记录，冷扫描仍会读取超出容量的文件，但不会挤掉近期核验的条目。相同通知目标对同一额度窗口容忍两秒重置时间偏差，跨进程去重。

主会话对完整的积压记录连续分批读取，每批之间让出事件循环，末尾不完整的记录等后续写入。尚未开始新回合的 fork 会保留父子日志游标。跟踪中的线程保留其回合 ID 集合。`task_started` 和 `turn_started` 都能开启新回合。脚本让出执行后，轮询 cell 时仍标为进行中。嵌套的 MCP `isError` 也计入失败。即使无法提取错误摘要，非空的回合错误也会阻止成功通知。带回合 ID 的迟到进度无法重启已结束的回合。工具确认按调用 ID 更新，计划在工具成功返回或收到权威更新后生效，脚本让出执行时继续等相应 cell 的结果。

子代理归档移动后按原始创建时间查找文件，耗时按本轮开始时间计算。等待首次启动最多两分钟，父级确认完成或中断时可提前结束等待。子代理自己的回合和活跃后代仍以各自记录为准。空闲或超时隐藏后保留文件监听，每五秒复查，文件有变化时立即唤醒。根日志重写时先撤下旧树，首行完整提交后再核验。新建的子代理文件首行尚未写完时，继续等待，不报跟踪失败。fork 来源日志损坏后，在文件版本不变时逐步延长重试间隔，检测到文件修复后立即重读。

各额度窗口独立保留观测时间、重置时间和趋势。只更新 credits 不会刷新旧窗口的时间。同池窗口按时长匹配，交换位置时仍保留各自的告警和重置时间。摘要采用有效窗口的最新观测时间，详情逐个显示数据年龄。诊断的 `runtime.quota.windows` 列出各窗口的 `minutes` 和 `observedAtMs`。指定额度池缺少窗口或明确的支出控制状态时，采集器可在最近 8 天的候选日志中分批补查。未指定池时最多检查 24 份符合条件的文件。

每份文件最多为四个额度池分别缓存读取位置，只推进到完整行的末尾。追加工具输出会保留先前的读数和原始时间。首次读取通常检查末尾 256 KiB。最新六份文件和活跃文件如果没有完整记录，或首行截断片段占了至少半页，最多再向前读取 256 KiB。更早且从未被读到的额度可能要等下一次更新才会显示。

### 操作与诊断

首次接入成功后才启动 Codex 和观察进程。接入失败仅清理本次未完成且无人连接的会话。复连沿用原安装和原 CLI。观察进程不读取终端输入，面板关闭时继续维护已确认的会话状态，仅在面板打开时输出画面。新会话不安装分屏调整钩子，不向 Codex 输入框发送按键。

在目标终端按 tmux 前缀键，再按 H 或 S 打开弹窗。观察进程管理视图、输入和状态。每次启动都在仅当前用户可访问的目录创建独立的私有套接字。第二个客户端可以看到占用提示，不能操作已经打开的面板。关闭面板会释放视图、搜索、选择及其他会话的文件订阅。多个终端连接同一会话时，用目标终端的快捷键打开。默认保留用户自己的绑定。

`--reload --all-dirs` 限定在当前安装、Codex 数据范围和 tmux 服务，沿用各自保存的目录、Node、PATH 和观察进程设置。定向和同目录重载使用调用方的 Node、PATH，保留各窗口未显式覆盖的显示偏好和轮询间隔。`--dry-run` 预检时不构建、不替换进程。`--outdated` 只处理确认过期的构建。对使用共享底栏且已失去绑定的旧版观察进程，显式指定 `--target` 可尝试恢复。新版须先独立核实前台会话、日志文件和当前 daemon 连接，接替进程须再次确认同一连接、TUI 进程及其启动时间和会话，才能发布绑定。已有绑定过期或冲突时仍会拒绝重载。跨目录批量重载跳过旧分屏和其他安装，单项失败仍会继续尝试剩余目标并最终返回失败。`--reload-native` 独立核验共享底栏服务，逐个检查线程的构建。升级和会话恢复方式见[配置](CONFIGURATION.md)。

`npm run build` 核对包清单和锁文件的版本，把 `hudVersion`、输入和产物指纹写入 `dist/.codex-hud-build.json`。其中 `version` 表示清单格式版本。复制 `dist` 时要包含此文件。观察进程和 MCP 底栏服务保留启动时的版本。仅升版时，启动器核实锁文件中除项目版本外的全部内容、已安装的包和运行依赖能否加载后，可复用原依赖。锁定的依赖发生变化时仍会重新安装。`--list`、`--reload`、`--doctor` 和更新提醒都按运行代码及依赖锁文件判断是否有更新。只有时间或类型声明变化时，无需重载。

首次完成绑定检查后会立即补发诊断，之后通常约 10 秒发布一次，深度空闲时约 20 秒一次。`--doctor --json` 用 `diagnosticsAgeMs` 和 `diagnosticsStatus` 表示诊断时间与状态。超过 30 秒的样本视为过期。新版渲染器还会核对 pane 的 PID 是否与渲染器或其父进程相符，避免把替换前的记录当作当前状态。

`hud.provider.registration` 比较用户配置文件与当前安装的共享注册，区分一致（`current`）、待更新（`update-needed`）、其他配置（`different`）、缺失、无法读取和未知。被动检查不会启动服务，`hud.provider.running` 为 `not-probed`。可分别查看每个窗格的最近底栏请求 `footer.requestBuild` 和观察进程 `buildStatus`。实际重载时才探测服务。

`hud.version` 对应源码版本，`hud.buildVersion` 对应磁盘构建版本，`panes[].runtime.build.version` 对应观察进程启动时的版本。`hud.buildPending` 表示源码是否待构建，`hud.buildId` 标识磁盘上现有的运行代码。`summary` 只汇总有效期内且归属可信的诊断，`buildStatus` 标识各 pane 的构建状态。运行时新增 `binding.lastChange`（时间与绑定依据）、`cadence.idleReason`、`resources`（RSS、SQLite Worker、订阅目标数量）、`probes.psTable`、`probes.psStart` 和原生 `sqlite.slowQueries` 分类计数。`probes.ps` 已包含两类子计数，不应重复相加。首次检查和待处理状态改变时会提前发布。

`panes[].footer` 分别报告启动方式、底栏服务、实际可见样式和最近真实请求时间。请求满 30 秒后过期。`lastSeenBuild` 保留上次构建比对结果，`requestBuild` 和 `requestFresh` 单独表示当前请求状态。严格模式报告已识别的默认底栏、显示失败和近期过期构建，菜单或草稿状态下可能无法判断。`--share` 只汇总计数，`--watch` 不抓取屏幕。

`--doctor --strict [--json]` 遍历当前 tmux 服务器上属于本安装目录和 Codex 数据范围的所有项目。验收项包括依赖、构建、可执行文件、SQLite 后端、主窗格与 HUD 窗格、渲染进程归属、诊断时效、绑定公告及进程和连接的唯一性。Codex 只检查 PATH 中的可执行文件，不发起带身份的请求。等待首条消息的就绪会话、各自独立连接同一线程的客户端都可以通过。无法读取进程表、无法核验渲染器、同一数据库连续两次访问失败且尚未恢复、没有匹配的 HUD 或其他检查失败时返回 1。JSON 新增 `strict.ok`、`strict.checked`、`strict.processScan` 和带错误码的 `strict.issues`。`panes`、`summary` 保持普通报告的统计范围。普通 `--doctor --json` 成功输出报告时仍返回 0。

`--doctor --share` 与 `--doctor --json` 提供工作中、近期活动和深度空闲分组，含刷新原因、跳过的相同帧、绘制行数、同步打开文件次数和读取字节数。事件循环延迟复用每秒采集定时器，取最近 60 秒最大偏差。CPU 累计时间单位为毫秒。渲染进程 CPU 已包含 SQLite 线程，不能相加。支持线程计量时只统计当前工作线程生命周期。macOS 和 Linux 上，诊断与 `--watch` 可通过 Python 3 从渲染器外部采样已回收子进程。请先核对各项采样数，零份样本表示缺少数据。

`--doctor --watch [秒数]` 先显示基线，之后约每 10 秒比较同一窗格、同一 PID、同一渲染器启动时间的新鲜样本。乱序样本和计数回退不会产生虚增。`summary.busiest` 标出 CPU 占用最高的窗格。`processHistory` 区分历史扫描、原因、到期复查和日志裁剪恢复，`ledgerTail` 统计尾部索引与共享命中，`sqliteWorker` 统计启动和回收。混合版本下可从 `samples` 和 `distribution.count` 确认采样覆盖量。`resources.cpu` 为最近至多 5 分钟占用的单核百分比，Linux 诊断与检查页按需从同一份 `smaps_rollup` 读取 RSS 和 PSS。无法读取时，RSS 回退到 Node 采样。`--watch` 只比较相同采样来源、同一进程代次的 RSS。

`probes.*.distribution` 按固定区间统计 p50、p95 耗时上界。上界为 `null` 表示超过 8,000 毫秒。`rolloutPaint` 从收到当前会话文件的变更通知算起，包含解析出新内容到下一次渲染调用结束的时间。通知前的等待、终端实际显示的耗时均不计入，多次变更可以合并到一帧。

`sqlite.statements` 统计原生语句。`sqlite.access` 区分后端访问、缓存命中、并发请求合并以及 `open`、`init`、`statement`、`cli`、`timeout`、`worker` 各阶段故障。一次故障导致多个排队请求取消时只计一次。`sqlite.failures` 统计同一批故障，包含 CLI 回退失败。`resources.recentSqlite` 统计近 60 秒。`lastFailure` 只记录阶段、脱敏错误码和时间，相关数据库恢复读取后清除对应的连续失败次数并更新 `lastRecoveryAt`。这些字段不包含数据库路径或 SQL。

单会话复用发布诊断的 tmux 调用读取 `@codex_hud_attention`。只有 pane、存活进程和数据范围匹配，且年龄不到 30 秒的信号会进入汇总。排除自身，同一线程只计一次。这项检查不读取其他会话日志。总览在当前 tmux 会话的 `@codex_hud_read` 中最多保留 128 份会话和回合摘要、读状态与时间，7 天有效。启动时一次读取偏好与回执，分别解码，单项损坏不影响另一项。搜索词仅留在进程内。

点击 `[当前]` 所在行或选中后按 `Enter`，当前 HUD 就会打开单会话页。在 cmux 2 中打开其他会话时，HUD 先核对目标 tmux 客户端与连接时记录的终端标识。只有目标终端正在运行且能确定唯一标签时才切换到该标签。匹配失败时，两个客户端均保持原来的连接。

`b` 返回上一在线会话，`B` 列出本客户端最近 24 小时内访问的在线目标，最多 8 条。搜索期间刷新会保留预览目标，跳转前核对来源客户端和目标，目标变化或消失时要求重新选择。退出帮助和检查页会恢复原页码与历史选项。`z` 专注状态不写入偏好，进入总览或重载后自动清除。

在托管面板按 `f` 临时查看其他需要处理的在线 HUD，退出后恢复普通总览的搜索、选中项和筛选。总览中的 `n/N` 也会检查只有日志的待办。旧独立总览的 `f` 显示全部待办。`u` 只看未读，`m` 切换读状态，`n/N` 在当前搜索和筛选范围内循环选择下一项或上一项待处理会话。先合并历史回执再限制数量，优先保留手动标记和新完成的未读项。

能获取进程启动时间时，进程内服务端的证据同时按 TUI 的 PID 和启动时间筛选。daemon 尚未出现时继续探测。启动时间近似匹配无法抢占归属已确认或存在冲突的连接。工具输入格式异常会计入坏记录并继续解析。新回合开始时清理上一轮未结束的调用，带旧回合 ID 的完成事件不会结束本轮调用。

连接归属尚未确认时，在单会话按 `i` 或查看 `runtime.binding.waitingReason` 可了解原因。会话绑定和存活检查同时发起时，共用一次 pane PID 查询和一次进程表扫描，扫描结束即释放完整进程表。不同 HUD 的后台轮询起点错开不到 250 毫秒，首次采集、文件事件和按键立即处理。

macOS 按 PID 共享进程启动时间。冷查询预留 12 毫秒合并重叠请求。macOS 对 4 至 24 个 PID 分别查询，最多并行 4 个 `ps`，共用 8 秒超时。其他规模的请求合并查询。新 PID 无需等待无关的慢查询。共享缓存写入锁被占用时，读取方逐步延长重试间隔，最多等待 500 毫秒。缓存不可用时改为本地查询。最近一分钟最多保留 512 个参与者供组批，其他进程的启动时间证据在 750 毫秒后过期。共享文件只保存 PID、时间和协调信息。Linux 优先使用 `/proc`。

识别进程内服务端时，每批最多合并 64 个 PID 的无线程日志索引查询。其余 PID 先查最近 2,048 个 ID，再回溯最多 24 小时。数据库提交、进程代次一致且时间范围相容时，最多共享 30 秒的历史结果。追加时同时核对首行和旧尾部附近最多 5 个点。若末行已被裁剪，至少要有两个旧点仍然一致，且最近的点距原末行不超过 2,048 个 ID，才能从该点补读。游标回退、采样点改写或证据不足时重新查找。若同一次提交还改写了未采样的历史行，首次增量查询仍可能漏判。首次增量未命中后满 60 秒，下一次轮询会完整复查。持续追加或停止写入都不会推迟这个期限。

已有绑定先检查最后 64 个日志 ID。同一数据范围的 HUD 在数据库版本完全一致时，可共享最多 3 秒的水位和匹配的数字 PID，不共享日志正文。涉及当前进程、daemon 连接、游标超出覆盖范围或索引不可靠时，仍走常规读取。被动 checkpoint 或 Linux 上仅 WAL 文件状态时间（ctime）变化时，进程历史查找仍可复用上一次结果。同一日志 ID 的更新会改变 WAL 提交记录，仍会触发复查。

Unix 上关闭同一文件的另一个描述符，可能释放进程内其他线程持有的 SQLite 锁。探测文件头时按文件身份复用描述符，直到原生 Worker 退出后才关闭。上限为 24 个，达到上限后，其他文件暂时走无缓存查询。

状态索引按数据库和查询条数分开缓存，最多保留 4 份快照，每份最多 256 行。版本未变且查询时间范围缩小时，直接过滤已有结果。扩大时间范围、替换数据库或提交 WAL 后重新查询。按进程查找的备用路径只复用单库中的唯一候选，并核对数据库版本、PID 列表和时间范围。每个窗格的线程信息超过 128 条时优先清理旧记录，保留当前绑定和候选。已确认的线程信息在 30 秒后会复查，若只有一份状态数据库、版本未变且对应日志仍存在，就可以复用。进入深度空闲前也适用。

已核验的空白会话仍每 2 秒检查生命周期。索引版本不变时可跳过 SQL，完整发现最慢每分钟执行一次。首次变更立即核验。若变化与当前会话无关且其他窗口持续写入，未查到记录的结果可以复用 5 秒。首轮活动、文件事件和主动核验会绕过这段等待。

退出总览 30 秒后释放文件清单、解析器、快照与渲染行，保留已读记录。面板关闭 30 秒后释放项目与 Git 快照，保留上次成功读到的配置。进入深度空闲时释放总览已读完的解析器，清理本地查询缓存并释放 SQLite 连接。若其他会话持续写入，空闲时重新打开的各连接以 256 KiB 为页缓存目标，唤醒后恢复默认值。仅影响 HUD 的只读连接。

原生 Worker 通常在最后一次查询完成 30 秒后回收。进入深度空闲后，安静的 Worker 可在 8 秒后退出。若短时间内重启，就恢复 30 秒等待，避免频繁启停。空闲回收不会打断待处理查询。仅归属稳定且已核实的连接可以放慢完整重查。安静 30 秒、2 分钟、5 分钟、10 分钟后，间隔上限分别为 18、30、45、60 秒。每 2 秒的连接检查、显式刷新和文件事件仍会执行。

Codex 0.164.0 的 `additional_tools` 记录已按工具定义识别，不触发兼容警告，也不计为工具执行；其他未知记录类型仍保留诊断提示。

Codex 的 `configuration_update` 记录会更新显示的推理强度，不改变工具或任务状态。Codex 0.180 在 `persistent` 回合中可能另外记录响应级的 `disabled`。HUD 保留用户选中的 `persistent`，直到线程或回合切换档位。明确选择的 `disabled` 仍照常显示。重载后也能从长日志恢复这些设置。

Codex 0.172.0 的 `granular` 策略可以按审批类别设置开关。HUD 支持读取全局配置、CLI 显式配置参数、`turn_context` 和 `thread_settings_applied` 中的这种写法。生效的细粒度策略显示为 `Approval: granular`。会话记录遇到未知审批策略时，审批栏显示未知，模型与沙箱仍按该条记录更新。后续记录重复相同的托管权限配置时，HUD 会保留与该文件系统和网络策略对应的明确沙箱名称。

长会话重载时，从历史记录分别恢复上下文用量和额度。末尾只有 token 用量时，仍可找回更早的额度耗尽记录；末尾只有额度时，也能找回更早的 token 用量和窗口大小。缺少窗口的额度记录沿用上一窗口仍然有效的重置时间，观测时间仍取自该条记录。

日志解析会丢弃重绑定之前的旧读取，校验记录结构，并分批追赶大段积压。冷读会找回当前回合在完整回放区之前发起、仍未结束的工具调用。命令带有调用 ID 时只更新匹配的工具。`Catching up` 表示仍在读取历史，积压追平前暂停通知。每类事件按各自首次读到的状态建立基线。额度数据晚到时不会重放历史限额提醒，也不会推迟新审批提醒。带有旧回合 ID 的进度或推理记录不会覆盖当前回合。任务通知按会话／回合隔离，额度通知按数据范围／额度窗口去重，切换回合不会重复提醒同一个额度告警。显式 `CODEX_HOME` 不可用时报告该目录错误，避免串到默认账号目录。


已知主 pane 时，缺少进程、连接或有效 pane snapshot 的证据就保持未绑定。多个启动候选有歧义时继续等待。当前 rollout 的普通追加直接解析，不等待绑定查询；新文件、删除和周期检查仍处理换绑。跨文件额度采集保留最新耗尽状态及尚未重置的有效窗口。

连接 span 已被裁剪时，TUI 自身进程的 app-server 消息处理／发送模块日志仍可证明其运行的是进程内服务端；其他进程的服务端日志和客户端消息不算归属证据。长会话因此能在 HUD 重载后重新绑定，不依赖旧渲染器的内存状态。

daemon 绑定会保留仍存活 TUI 的已确认连接，即使数小时没有请求日志。重连时复用上一代的连接证据，每次都核对最新请求，能识别初始化后才到达的恢复请求和 `/side` 之前的主任务。PID 相同但启动时间不同的进程无法继承旧连接。优先使用明确的连接证据；启动时间重叠且证据不足时保持未绑定，不按启动顺序猜配。按启动时间配对时，客户端与连接必须互为唯一候选。绑定会按查询所需字段选取日志库，也能识别通过 WAL 提交的结构变化。Shell 快照同时核对 tmux 服务的 socket、PID 和 pane 编号，信息冲突时等待后续证据。未变化的快照复用已解析的归属。SQLite 日志文件被替换时，旧的行号和共享快照同时失效。进程内客户端已消费完整个数据库版本时，空闲检查会复用它，同时检查 WAL 的提交状态，有新提交仍会检查会话生命周期。共享历史也会保留存活客户端所属的连接。

选择前台会话时会跳过临时分支、已写入磁盘的 `tui_side_chat` 旁路会话和子代理。文件监听在触发完整扫描前按相同规则判断。排除最新请求后，每批最多核查 32 条相邻的分支记录，遇到新建或恢复会话的请求就结束该批次。Codex 归档 `/side` 后可能没有新的恢复事件，主窗格仍跟随打开旁栏前的会话，包括用 `/fork` 创建的分支。普通 `/fork`、`/new` 和 `/resume` 都会更新绑定。状态索引确认旁路会话身份后，共享底栏在侧栏显示 `Side` 和该会话自身的用量。这个标记不会授予读取主会话活动或私有详情的权限。

Codex 0.178 可以在前台任务的连接上创建临时线程。HUD 从最外层 RPC 请求中识别带引号或不带引号的 `temporary-structured-*` 请求 ID。这类请求只更新连接的活动时间，主会话和任务进度保持不变。共享缓存按连接记录已确认的临时线程 ID，防止日志轮转后旧缓存再次选中它们。真正的新会话在首条消息前也可能没有会话文件，HUD 仍会正常跟随。

自动重连、绑定公告、总览和额度共享统一使用 `CODEX_HOME` 与 `CODEX_SESSIONS_PATH` 的规范化目录作为数据范围；符号链接指向同一目录时视为同一范围。相同项目下的不同账号不会串接，总览顶部显示会话总数、待处理数与当前筛选；范围标识保留在诊断中。选择的会话已结束时，Enter 会提示不可用，不会自动跳到其他任务。旧 HUD 没有范围标识时不会被混入总览，重载后会自动发布新标识；`--doctor --json` 将其标为 `scopeVerified: false`。

总览按会话 ID 去重。同一会话既有待答问题又在等审批时，只算一个等待会话。名称截断后冲突时优先显示完整窗格编号，宽窗可用启动时的 `@分支` 区分同名项目。隐藏标题时同时隐藏分支。总览以活跃 pane 的已验证绑定为准；子代理在进入解析队列前排除，避免缓存淘汰后出现占位残影。

窄总览中，截断后重名的标题优先显示有差异的部分。3 行窗口里搜索时，健康和额度告警共用一行，保留选中项。

总览最多保留 20 个日志解析器，每轮最多推进 8 个，解析调度预算 100 ms（已开始的单批读取会完成）。当前、选中和需处理的会话优先；其他行按较慢节奏轮换，保留最近快照。已读完的行在解析器被淘汰后保留文件版本，静止行可直接复用。已有待答问题收到 Fleet 回执时，仅对应行需要重验。新文件待解析或有积压的行显示 `Updating`，已确认的审批、失败或中断优先显示。同范围、同 tmux server 的 HUD 可复用短期总览快照。原生 SQLite 在独立 Worker 中执行，兼容旧 Node 的 CLI 查询仍异步执行；查询最多等待 8 秒，超时后重建 Worker。小型查询结果按数据库与 WAL 版本复用最多 750 ms，进程启动时间也只短暂共享，不缓存完整进程命令。原生 SQLite 与 CLI 查询都计时，原生单条查询超过 50 ms 时记录查询摘要、行数和查询计划，不写入原 SQL 参数。

日志变化后，只有文件指纹与当前版本一致时才可复用相应的共享行。其他已完整读取、版本一致的行可继续复用。深度空闲后的唤醒同时刷新画面和数据缓存；刷新途中换绑时，该轮的行数据和文件版本一起丢弃。已接收的新快照不会再被旧的本地解析结果覆盖。已有积压与新追加日志按等待时间一起调度，持续繁忙的其他会话不会让积压一直排不到解析机会。

原生和轮询模式启动时先记录已有文件名，开始监听目录后立即补查一次，避免漏掉启动期间新增的会话。本地午夜会补查遗漏的新文件并释放过期目录；已绑定的根日志、活跃子代理和总览正在跟踪的日志继续独立监听。缺少可用索引或单独指定会话目录时，每次总览刷新最多额外检查 256 份历史文件，同一数据范围内的 HUD 共享进度和近期活跃路径。旧目录里重新写入的会话如果没有索引或在线绑定，可能到后续一批才出现。子代理日志的语法或字段错误会记录具体位置，重试时核对出错字节，可识别原地修复。

当前绑定解析完成后，同一会话、同一文件的较新记录可直接更新自己的行。多个 pane 共享同一会话时，沿用合并后的探测状态。其他会话的事件按一秒间隔合并。tmux 服务、数据范围和隐私设置均相同时，可以共用一次采集，等候同伴最多 120 毫秒后自行采集。定时兜底间隔为五秒，深度空闲时为三十秒。

刷新过程中收到的日志变化留到下一轮处理。超过八份日志同时变化时，各个 HUD 可以复用已经完成的结果，仍待核对的行会标为 `Updating`。16 毫秒内陆续到达的采集结果可合并绘制，按键和窗口缩放立即重绘。

SQLite 查询默认只在进程内缓存，仅明确标记为元数据的结果可以写入共享文件，文件指纹只存摘要。写快照时，每个进程每十五分钟最多检查 64 份可丢弃的临时缓存，仅移除当前用户拥有且超过一天的普通文件。符号链接、连接账本、通知记录和趋势历史均不参与清理。显示文本在截断前遮盖 Cookie 和 Authorization 等常见敏感头，提示词和标签仍应避免包含秘密。

JSONL 版本检查会读取有界文件头与上次追加边界，覆盖同一 inode 上变长的重写，以及容器内时间戳完全不变的等长改写。未变化文件的校验读取最多 1 KiB，追加时最多 1.5 KiB。实际消费的 token／额度数值必须有限且非负；坏记录计入诊断并保留上一次有效状态。

完整详情里的 `Skills enabled: 已启用/已发现` 是文件与已检查配置的清单，**不是本轮已加载数**。包括项目各级与用户 `~/.agents/skills`、管理目录 `/etc/codex/skills`、旧 `.codex/skills` 和显式系统/管理目录；按真实 `SKILL.md` 路径去重，遵循 `CODEX_HOME/config.toml` 的 `[[skills.config]] enabled=false`。HUD 不模拟 Codex 的项目信任和完整 profile 合并；实际运行时加载数未知。

本地安装或同步时，如果 Git 已跟踪 `node_modules` 或 `dist` 中的附加文件，而本次构建未生成它们，切换时会保留工作树里的版本。暂存构建仍须独立产出运行必需的入口文件。

未捕获的全局异常会结束观察进程。监督进程对连续崩溃最多重试三次，逐次增加等待时间，Codex 保持运行。正常退出与启动配置错误不自动重启。卸载移除本安装管理的别名和可核验的会话登记，保留前台程序。别名恢复会检查来源路径，保留较新的声明、跨行声明和不完整备份，提示用户核对。

离线[性能基准](./PERFORMANCE.md)覆盖多种高度、总览和四个并发长日志读取器。`npm run bench:runtime` 默认使用 1、5、20 个原生观察进程，每组共用一个 MCP 服务，使用隔离 tmux、模拟 Codex 连接和实际的 SQLite、Git 与文件监听，测量启动、切换线程、面板首帧、持续请求、空闲及唤醒。`--mode single`、`--mode mixed` 和 `--mode overview` 用于独立渲染器。`--active 1 --background-logs` 同时模拟一个忙碌会话和无关日志写入。`--reconnect` 模拟 daemon 换代并重排连接号。失败时保留日志与指标并打印诊断目录。

## Long idle validation / 长时间空闲验证

Run `npm run bench:runtime -- --instances 5 --seconds 12 --idle-seconds 750 --wake-seconds 8` to cross the real ten-minute idle threshold and observe worker retirement after cadence backoff. Use `--idle-seconds 3600` for a one-hour run. The benchmark asserts deep-idle cadence, fresh activity for each client, binding identity and zero SQL failures, and reports idle resources separately. It uses synthetic logs and a private tmux server. Failed runs preserve the idle phase and final runtime diagnostics.
