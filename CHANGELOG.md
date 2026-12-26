# Changelog

## Unreleased — Use the normal cold install for warm pools

Warm preinstallation now uses npm's exact global CLI selector and the CLI's official runtime installer path, matching cold bootstrap. Removed pinned runtime preparation requirements and pool-only supply-chain and egress machinery while retaining tenant-free warm-up and single-use adoption.



This changelog tracks notable user-facing Clawdi releases. It is written for
people using or upgrading Clawdi, so it intentionally omits internal deployment,
database migration, CI, and implementation details.

- Clawdi app/backend/web releases use `clawdi-YYYY-MM-DD` for the first UTC
  release of a day, then `clawdi-YYYY-MM-DD-2`, `-3`, and so on for
  additional releases that same day. Older releases may use the previous dotted
  `clawdi-v...` CalVer tag format.
- CLI/npm releases use `clawdi-cli-vX.Y.Z`.

## Unreleased

- When a shared WhatsApp bot is offline, the dashboard says so and stops issuing
  pair codes and links that cannot work. Chats that are already paired stay linked.

- Darkened the light-theme brand orange so primary button labels and links meet
  the WCAG AA 4.5:1 contrast minimum, including on the sign-in and sign-up
  pages.

- Keyboard focus rings on buttons, badges, form fields, checkboxes, switches,
  toggles and tabs are now solid and meet the 3:1 contrast minimum in both
  themes, including on destructive and invalid controls. Buttons, badges,
  checkboxes and switches also show a gap between the control and its ring.

- Hovered primary buttons, selected filter chips, the Context label on memories
  and the step numbers in agent setup now also meet the 4.5:1 contrast minimum in
  both themes, including on the sign-in and sign-up pages.

- Live chat on the web opens and stays open when it is chosen before the chat
  widget has finished loading. A chat session left in the browser by another
  account is cleared before the widget loads. If the widget cannot load, a message
  says so and offers email support, and choosing Live chat again retries.

- Session uploads keep the API and runtime configuration available during slow
  object storage calls. Uploads release database connections while writing,
  recheck authorization and content ordering before publishing, and return a
  retryable error when storage exceeds its deadline. Immutable snapshot objects
  protect previously committed content; bounded background cleanup retains live
  snapshots and shares. Owner content, message pages, and Markdown exports also
  release database capacity while reading object storage.

- PostgreSQL drills preserve recovery-sensitive settings from the restored
  control file and reserve scratch space plus a 25% filesystem free-space floor.
  Large WAL archives no longer impose an extra repository-size disk requirement.
  Docker regressions cover above-default settings, invalid/missing control fields
  and the capacity boundary; root must reinstall scripts and repeat the live gate.

- PostgreSQL restore drills now accept quiet application tables while retaining
  nonempty-table and replay-recency checks. Failures report fixed check phases
  without data or diagnostics. Docker regressions cover old activity and all six
  check failures; root must reinstall scripts/sanity SQL and repeat the live gate.

- Fixed PostgreSQL drill preflight running pgBackRest as root. Repository reads,
  restores and WAL fetch now run as postgres, with separate scratch ownership
  setup. Docker regression coverage uses the production image's default user
  and the runner's actual container commands; root must repeat the live gate.

- Added gated monthly PostgreSQL PITR/integrity drills with RTO/RPO metadata
  consumed by Hosted fleet health; repo1 now retains four weekly fulls. See the
  [root rollout gate](docs/ops/postgres-backup-restore.md). Hermetic verification
  covers PITR and missing-WAL failure; production rollout remains root-owned.

- Discord Gateway session invalidations now log a warning without a traceback
  while the worker reconnects using the existing session and retry behavior.
- Unified current OSS dashboard, CLI, and documentation copy under the Clawdi
  name while keeping Cloud and Connected Agent distinctions intact.

### Analytics

The unmerged product-metrics change now extends the existing PostHog and
Prometheus systems. Existing published Prometheus names remain stable; the
three removed legacy definitions never emitted samples. No compatibility
aliases are introduced for names added only by this PR.

| Before | Action / after | Reason |
| --- | --- | --- |
| `clawdi_backend_api_requests_total` | Rename to `clawdi_backend_http_requests_total` | Standard HTTP request counter name; unmerged PR addition. |
| `clawdi_backend_api_duration_seconds` | Rename to `clawdi_backend_http_request_duration_seconds` | Standard HTTP duration histogram name; unmerged PR addition. |
| `clawdi_backend_sync_failures_total` | Merge into HTTP request counter, filtering `route_group=sessions` and `status_class=4xx\|5xx` | Duplicate failed-request counter; session-route errors now share RED. |
| `msg_router_discord_command_fanout_runs_total`, `msg_router_ingress_errors_total`, `msg_router_active_polls` | Remove | No producers or emitted samples; unused bot-ID label eliminated. |
| Other `msg_router_*`, authentication, connector authentication, event-loop, database and embedding metrics | Keep | Existing operational consumers retain names and semantics. |
| `product_viewed`, `signup_viewed`, `signin_viewed`, `onboarding_viewed` | Merge views into existing `$pageview` by `feature`; dialog intent becomes `agent_setup_opened` | One authoritative view producer, no duplicate client view events. |
| `cli_command_completed`, `cli_command_failed`, CLI PostHog SDK/configuration hooks | Remove | Server authentication and HTTP RED measure CLI traffic; no client analytics producer. |
| Cloud business events | Keep; sessions capture first sync only; connector list polling does not capture | Server owns outcomes; stable Session UUID/timestamp protects retries without revision-driven volume. |
| Web `enrichHostedUser`, `buildHostedPersonProperties` and their unused types/tests | Remove | No application callers; existing identify already supplies the opaque Clerk subject. |
| SDK `$pageleave` | Disable | Time-on-page is unused; keep initial/history-change pageviews. |
| Sentry and structured diagnostics | Keep | Existing operational diagnostics. |

Analytics: removed properties — the duplicate UI events' `step` and CLI outcome
properties are retired with their PR-only events. Existing event properties are
not removed. `$host` is retained only as a hostname; URL/path fields stay
filtered. External dashboards and insights were not inspected; this migration
only renames unmerged PR series and never-emitted definitions. See
[metric and event definitions](docs/backend-development.md#product-analytics-and-operational-metrics).

### CLI 0.16.41

- Hosted Hermes agents now work with saved Gemini keys on current Hermes versions.

### CLI 0.16.40

- Hosted Hermes agents now work with saved Together AI, Groq and Mistral keys. Choosing one no longer stops the agent from starting.

### CLI 0.16.39

- One disconnected agent, or one with a rejected key, no longer stops background sync for the other agents on the same machine.

### CLI 0.16.38

- Removing a managed model catalog from a hosted Hermes agent no longer leaves its model selection pointing at the deleted provider.
- Hosted Hermes agents report when the provider rejects the API key Clawdi delivered, so the agent page can suggest replacing the key or configuring the provider inside the agent.

### CLI 0.16.37

- Custom OpenAI-compatible providers whose base URL has no path, such as `https://api.deepseek.com`, no longer keep a hosted runtime from becoming ready.

### CLI 0.16.36

- The hosted Hermes Webapp stays available during unrelated configuration changes and reconnects sooner after gateway restarts.

### CLI 0.16.35

- Hermes installs and updates use upstream's light web build, which lowers peak memory.

### CLI 0.16.34

- Hosted Hermes now downloads and verifies the official prebuilt Webapp and no longer builds it on your instance.

### CLI 0.16.33

- Hosted Hermes can use the gateway Webapp in place of the deprecated Web Dashboard. Instances whose Hermes version or installation cannot serve the Webapp yet stay on the Dashboard.

### CLI 0.16.32

- After upgrading, Hermes activity reporting rebuilds its cached state so the 0.16.31 filter takes effect immediately (previously a cached timestamp from a now-filtered row could hide the 7-day count).

### CLI 0.16.31

- Hermes activity reporting no longer counts runtime-generated user-role rows (model-switch notices, cron delivery mirrors, compaction handoffs, background notices) as human input.

### CLI 0.16.30

- **Hosted storage errors:** when a full disk or exhausted quota (`EDQUOT`,
  `ENOSPC`) blocks CLI verification or runtime snapshot persistence, the runtime
  now reports that cause instead of a generic verification failure, so the
  deployment is shown as out of storage.
- Dependency updates, including `tar` 8.1.5 (parser and stream fixes).

### CLI 0.16.29

- Hosted runtimes now store the CLI's Node compile cache under
  `/var/cache/clawdi` and remove the legacy root-owned cache from the tenant's
  `/tmp`. The management sidecar restarts once when this update is applied,
  while the agent gateway stays running. The runtime watcher moves to the new
  cache path at its next CLI handoff.

### CLI 0.16.28

- **Hosted OpenClaw mobile pairing:** pairing QR codes now use the deployment's
  public `wss://` address, including its path prefix, instead of an internal
  container address. Existing deployments pick this up on their next sync
  without a gateway restart. On path-prefixed deployments, use `openclaw qr`;
  the `/pair` chat command still returns an origin-only URL.

### CLI 0.16.27

- Self-managed OpenClaw sync reports why workspace discovery failed. On macOS
  and Linux, `clawdi daemon install` captures OpenClaw and Node locations for
  background sync. The dashboard shows how to refresh an existing installation
  or resolve conflicting local skills.

### CLI 0.16.26

- **Self-managed sync:** skip oversized or blocked OpenClaw session sources
  and log the skip once per change while other sessions continue syncing.
- **Daemon status:** show a `clawdi update` hint for self-managed agents with
  CLI compatibility errors.

### CLI 0.16.25

- **OpenClaw compatibility:** support managed provider sign-in inspection and
  transcript sync on OpenClaw 2026.10.10+. Read sign-in state asynchronously and
  prepare runtime configuration before reading transcripts on system Node.
- **OpenClaw activity:** read zstd-compressed deleted/reset transcript archives
  to avoid unknown activity and repeated transcript reads on every cycle.
  Report a reason code when an activity scan remains incomplete.
- **OpenClaw skills:** resolve the workspace once per daemon reconcile cycle
  instead of on every skills poll. Recheck the current workspace before skill
  deletion, removal or ownership changes.

### CLI 0.16.24

- **Hermes:** recognize fresh, requested restart drains while Hermes finishes
  active work. Keep the gateway healthy during this bounded restart window and
  report its restart progress separately from messaging channel health.

### CLI 0.16.23

- **Files:** wait up to 60 seconds for startup readiness before failing an
  upgrade. This fixes the 0.16.22 canary rollback when FileBrowser needed
  6–8 seconds to initialize and generate PWA icons on a large home directory.

### CLI 0.16.22

- **Files:** disabled background indexing after synchronized full scans caused
  shared-disk write bursts and stalled neighboring agents. Files search and
  indexed folder sizes are unavailable; browsing, uploading, editing, deleting,
  single-file downloading, and sidebar disk usage remain available.
- **Files security:** disabled previews and thumbnails to mitigate source-root
  escapes through symlinks ([GHSA-g2q5-r6ch-v25f](https://github.com/gtsteffaniak/filebrowser/security/advisories/GHSA-g2q5-r6ch-v25f)).
  Thumbnails become icons and image previews are unavailable. Archive downloads
  following file symlinks ([GHSA-qqf3-2wvq-q4w9](https://github.com/gtsteffaniak/filebrowser/security/advisories/GHSA-qqf3-2wvq-q4w9))
  remain an open risk pending FileBrowser 2.1 stable.

### CLI 0.16.21

- **Session sync:** Hermes and OpenClaw bound retained batch content by bytes.
  Event uploads avoid redundant chunk copies while preserving the existing wire
  format. An unreadable Hermes session or failed session upload plan is reported
  individually, allowing other sessions to retain their incremental sync receipts.

### CLI 0.16.20

- **Managed Hermes:** messaging channel reconnects and channel failures no longer
  make a running gateway unready. Heartbeats report each configured Telegram,
  Discord, and WhatsApp channel's native connection state separately.

### CLI 0.16.18

- **Managed gateways:** repairing a partial or drifted Clawdi drop-in or
  environment file to the committed activation no longer restarts a running
  Hermes or OpenClaw gateway. Real desired changes still activate, and restart
  diagnostics now record revision fingerprints, changed file paths, and changed
  environment key names without values. Durable activation intent preserves
  rollback and crash recovery when a service loaded an uncommitted candidate.

### CLI 0.16.17

- **Managed runtime services:** official gateway base-unit refreshes no longer
  trigger a Clawdi restart; Clawdi drop-in, environment, and owned-unit changes
  retain their normal activation behavior.

### CLI 0.16.16

- **Runtime installation:** Git transfers below 100 KiB/s for 60 seconds now
  abort so upstream installers can retry on a fresh connection. Existing
  `GIT_HTTP_LOW_SPEED_LIMIT` and `GIT_HTTP_LOW_SPEED_TIME` overrides are preserved.

### CLI 0.16.15

- **Managed runtime diagnostics:** transient runtime manifest transport failures
  keep a healthy committed runtime healthy across watch applies, and network
  error cause codes are included in the reported failure message when available.

### CLI 0.16.14

- **Provider reactivation:** Clawdi-owned custom connections automatically adopt a
  reactivated incarnation of the same provider, so restarting the agent can converge.
- **Managed MCP:** a same-name native server is preserved and reported as a local
  conflict while other servers reconcile and the agent continues starting.

### CLI 0.16.13

- **OpenClaw startup:** allow up to two minutes for workspace discovery, including
  gateway transition retries, so a slow cold start after reboot can finish.

### CLI 0.16.12

- **Managed locale:** malformed or duplicated locale markers in Hermes or
  OpenClaw `SOUL.md` are now auto-repaired using only known Clawdi-owned lines,
  preserving all other text and blank lines. If repair cannot validate, the file
  stays untouched and the runtime reports a non-fatal advisory. Healthy locale
  blocks need no rewrite or gateway restart; Hermes managed settings still reconcile.

### CLI 0.16.11

- **Hermes channels:** unlinking Telegram or Discord no longer leaves a platform
  enabled without credentials, which could stop the gateway with exit 78.
  Convergence repairs stale enable flags while preserving user-owned tokens and
  explicit local disables.

### CLI 0.16.10

- **Hermes startup:** runtime initialization gives Hermes config and version
  launches the runtime install timeout (30 minutes by default, configurable with
  `CLAWDI_RUNTIME_INSTALL_TIMEOUT`) so interrupted updates and first-launch
  maintenance can finish before convergence continues. Async config discovery
  uses graceful termination when this timeout expires.

### CLI 0.16.9

- **Cloud Agent startup:** warm preparation can cache the pinned egress engine
  and Files binary before claim. Anonymous warm-up prepares the instance-local
  egress CA and sidecar so matching claims can reuse them and overlap Hermes
  dashboard startup. Existing agents keep their gateway and dashboard revisions.
- **Anonymous managed egress:** intercepted HTTPS requests without SNI now
  receive HTTP 503 before claim. Claimed agents retain their existing selective
  TLS interception and default-allow behavior.
- **OpenClaw warm preparation:** when hot apply is disabled, warm-up stops the
  anonymous gateway after first-run initialization. Claim starts it once through
  normal service activation. Hot apply still supports running gateway adoption.

### CLI 0.16.8

- **Native CLI releases:** macOS native CLI releases are signed with Clawdi's Apple Developer ID and notarized.
- **Desktop native CLI:** Desktop can bootstrap and safely activate the shared native CLI while preserving user-owned launchers and existing installations.

### CLI 0.16.7

- **Hermes skill sync:** Skills Guard refusals are reported as `guard_blocked`,
  with the refusal reason, instead of `reconcile_failed`.

### CLI 0.16.6

- **Skill sync:** reconcile continues after a Skill directory disappears during
  hashing, queues claimed absences, and clears stale per-key scan errors after a
  successful inventory.

### CLI 0.16.5

- **Hosted authentication:** systemd daemon units bind token-file credentials to
  the Cloud API origin with `CLAWDI_AUTH_TOKEN_ORIGIN`, fixing hosted-daemon
  sign-in binding; environment tokens without that variable are rejected with an
  error naming the missing variable.
- **Authentication:** all sign-in-required failures exit 4, including
  `inbox accept`, `daemon run`, and empty-body API 401 responses, with
  `clawdi auth login` guidance.
- **Commands:** `ai-provider rm` and `channel rm` replace the `remove` and
  `delete` verbs.
- **Project invites:** `project invites --cancel --json` reports `declined`
  (exit 1) when confirmation is declined and `canceled` on success.
- **Session sharing:** existing live Session links are retired; CLI shares are
  immutable snapshots.

### CLI 0.16.4

- **Hermes session sync:** Empty tool call identifiers now use a deterministic
  fallback so valid sessions are accepted by Cloud.

### CLI 0.16.3

- **Session sync:** Pi and Claude Code re-read history once after upgrading so
  future parser updates can refresh unchanged sessions' metadata. Codex keeps
  its existing confirmations and does not re-read history for this upgrade.
- **Sessions:** `clawdi session list --uploaded` works again (it sent an invalid sort value and failed with an API error).

### CLI 0.16.2

- **Session sync:** Bound attachment metadata to the server contract so long
  filenames, media types, and remote references cannot block session uploads.

### CLI 0.16.1

- **Codex session sync:** fork and sub-agent threads now sync as their own
  sessions. Previously misattributed parent sessions are corrected on the next
  sync.

### CLI 0.16.0

- **Breaking scripting contract:** human output stays human-readable when piped;
  machine output requires explicit `--json`. JSON is one versioned object with a
  `schemaVersion` and named arrays. The `doctor`, `session list/search`,
  `memory list/search`, `project list`, `deploy`, `wallet status/transactions/usage`,
  and `ai-provider list/export` envelopes are now v2 with the documented fields
  (`checks`, `sessions`, `memories`, split project arrays, deployment/payment
  fields, wallet transactions and daily usage, and provider/default arrays).
- **Confirmations:** destructive and revoking commands require `--yes` in
  non-interactive shells. `--json` never confirms a mutation.
- **Removed compatibility:** `vault unlink`, `agent projects attach/detach`,
  `serve`, `ai-provider test --probe/--no-probe`,
  `project list --include-envs`, and `inbox accept/join --use-as` are gone; use
  the current command names and flags. Legacy device-code endpoints and the
  OAuth `redirect_uri` config field are also removed.
- **Local state:** legacy migrations are no longer attempted. Very old installs
  may re-register the machine and re-upload some sessions or Skills; per-agent
  daemons installed before 2026-06-04 need `clawdi daemon install`.
- **Native updates:** releases publish only the v2 manifest. Native installs at
  or below 0.15.8 cannot self-update; reinstall with
  `curl -fsSL https://clawdi.ai/install.sh | sh`.

### CLI 0.15.18

- **Session sync:** Codex, Claude Code, and Pi skip confirmed, unchanged JSONL
  history during background scans, reducing repeated file reads while preserving
  updates, deletions, archived Codex sessions, and Claude resume-chain deduplication.
- **Windows session sync:** Release SQLite statements before closing session
  indexes so temporary database cleanup no longer fails with a busy file handle.

### CLI 0.15.17

- **Hermes dashboard:** fresh and warm installs use the web UI built by the
  official installer, so claiming a warm Hermes no longer rebuilds its web UI.

### CLI 0.15.16

- **Hosted Hermes:** native environment conflict warnings are logged only when
  the conflicting keys change or reappear after clearing, avoiding repeated
  warnings on the five-minute runtime watch repair cycle.

### CLI 0.15.15

- **Hosted Hermes:** native values in `~/.hermes/.env` remain user-owned when
  they conflict with a Clawdi-managed profile field. Conflicts are reported as
  applied runtime state instead of health errors, so runtime watch does not
  retry a healthy deployment.

### CLI 0.15.14

- **Hosted Hermes:** fresh installs use the official installer's latest release
  again. Upstream fixed the install regressions, so the temporary fresh-install
  pin is removed. The install policy is unchanged from 0.15.9, so upgrading does
  not restart running Hermes gateways.

### CLI 0.15.13

- Hermes Skill guard refusals now report applied status without repeated error
  retries. Refusals never delete existing copies: locally modified Skills,
  ownership receipts, and Hermes Hub records remain unchanged.
- **Sign-in:** the device code flow is the only interactive sign-in. Clawdi Desktop opens the approval page with the code filled in and shows the code so you can check it; the browser sign-in with a local callback used in 0.15.10–0.15.12 is removed. Desktop and the CLI share the same sign-in on a machine.

### CLI 0.15.12

- **Hosted Hermes:** the fresh-install pin now applies only when the CLI runs
  the installer for an absent executable. The manifest install policy matches
  0.15.9 again, so upgrading from 0.15.9 does not restart running Hermes
  gateways. Do not roll out 0.15.10 or 0.15.11 to Hosted Hermes tenants.

### CLI 0.15.11

- **Automatic updates (since 0.15.10):** daemon and background updates wait
  at least 24 hours after this machine first sees a version as npm `latest`,
  then skip to the newest eligible version. `clawdi update` can still install
  the latest immediately. Update checks use less data, and native installers
  are available on GitHub before npm publication.
- **Credentials (since 0.15.10):** background services use a private token
  file instead of storing credentials in the service definition. Existing
  services migrate on the next `clawdi daemon install` or `clawdi setup`.
  Sign-in-required errors consistently exit 4; permission errors no longer
  ask you to sign in again. The legacy device-approval sign-in is retired.
- **Setup (since 0.15.10):** `clawdi setup --exclude-project <path>` excludes
  projects before the first upload. Unsupported background-service hosts
  get a reason and exit 0; real failures exit 1. Linux shows the
  `loginctl enable-linger` hint when needed, including on headless machines;
  macOS uses `launchctl bootstrap/bootout` for background services.
- **Desktop (since 0.15.10):** Clawdi Desktop signs in through the system
  browser with OAuth PKCE and opens the dashboard in your browser.
  `clawdi auth login --desktop` uses PKCE; terminal `clawdi auth login`
  keeps the device-code flow.
- **Command names:** use `clawdi vault detach` and
  `clawdi agent projects unlink`. The old `vault unlink` and
  `agent projects detach` aliases still work.

### CLI 0.15.10

- Warm runtime preparation now uses the ordinary exact npm CLI selector and
  official runtime installers, so pool fills follow the same install path as
  fresh deployments.
- Fresh Hermes installs use the verified upstream v2026.9.24 (0.21.5) commit
  until the documented upstream regressions are fixed and a fresh install is
  verified again. Existing tenants keep their normal self-update behavior.


### CLI 0.15.9

- **Hosted Hermes profiles:** managed Clawdi MCP now converges in every profile,
  including newly created profiles on the existing five-minute repair cycle.
  User-authored entries remain intact; named profile failures are reported
  without blocking convergence or restarting the gateway.

### CLI 0.15.8

- **Hermes profiles:** Hosted daemons leave MCP ownership to the runtime
  manifest. Local MCP failures now retain session scanning, retry on refresh,
  and report a deduplicated profile and failure reason.

### CLI 0.15.7

- **Same access as the dashboard:** after `clawdi auth login`, the CLI can do what the Cloud dashboard can, except managing API keys and approving device sign-ins. New commands: `clawdi agent list`, `agent rm`, `agent start|stop|restart`, `agent plugins`, `session list --uploaded`, `session rm`, and `project rm`. Deleting a Cloud Agent with a renewing subscription asks whether to cancel or keep it (`--cancel-subscription` / `--keep-subscription`).
- **Cloud resources:** `ai-provider list/edit/remove` work with your Cloud AI providers (the local catalog remains for import and export). New: `wallet transactions`, `wallet usage --days`, `wallet portal`, `channel unlink`, `channel unpair`, `skill show`, and `vault request`, which asks the user for a secret in the browser without the CLI reading it.
- **Scripting and agents:** write commands accept `--json` and print one versioned object. Tables print full IDs. Deletions and revocations ask for confirmation and accept `--yes` (required in non-interactive shells starting in 0.16). Exit code 4 means sign-in is required. Network errors say what to do next.
- **Windows:** reinstalling the same version works, activation retries transient file locks, and stopping the background task no longer fails if the process already exited.

### CLI 0.15.6

- Managed OpenClaw credentials now discard obsolete files after successful
  applies, retaining current configuration, native rollback snapshots, and two
  successful credential generations. Cleanup shares OpenClaw's config writer
  lock and rechecks newly saved references before deleting credential files.

- Runtime preparation executes verified private installer and CLI archive
  copies; CLI verification also uses a private copy so replaced paths cannot
  change the code executed between checks.

- Opt-in warm hosted agents report readiness promptly after becoming healthy
  and start without reinstalling prepared software.

### CLI 0.15.5

- **Profiles:** Hermes renames reconcile before inventory sync. Incomplete discovery and unreadable named profiles leave the Cloud inventory intact while other profiles continue syncing.

### CLI 0.15.4

- **OpenClaw security:** Skills workspace discovery and installation run as the configured agent user, preventing root execution of the agent-owned CLI and root-owned installed Skills.

### CLI 0.15.3

- **Hermes:** Named profiles sync on Hermes builds that predate `hermes_cli.profiles.list_profile_names` using their upstream profile API. Incomplete profile discovery reports a fixed failure reason without exposing local paths or subprocess output.

### CLI 0.15.2

- **OpenClaw:** Profile discovery, session reads, and Skills workspace resolution find the installed CLI when running as the agent user with a restricted PATH. Transcript SDK reads also use an absolute runtime executable.
- **Windows:** native install with `irm https://clawdi.ai/install.ps1 | iex` (no Node.js needed); `clawdi update` updates it in place.

### CLI 0.15.1

- **Session history:** Codex tool names follow upstream namespace rules. Claude meta messages stay hidden and compact summaries appear as events. OpenCode synthetic text stays hidden.
- **Claude Code:** Custom and AI session titles sync, including renames, and tool results no longer become fallback titles. Subagent transcripts sync as independent sessions.
- **OpenClaw:** Official session entries sync reliably even when the SDK logs output, preserving entry IDs and the agent user's environment.
- **Sync reliability:** Oversized transcript files report a sync error while other sessions continue. Incremental scans retain unresolved file errors without exposing absolute local paths.
- **Upgrade:** Sessions are re-projected once after upgrading; only sessions whose projected content changes are re-uploaded.

### CLI 0.15.0

- **Sign-in:** `clawdi auth login` uses device authorization everywhere: it prints a link and a short code (and opens the browser in a terminal), then finishes on its own after you approve. Agents can run it end to end; `clawdi auth complete` resumes waiting. The local callback and paste-back flows are removed; `--manual` remains for existing API keys.
- **Setup:** `clawdi setup` reports what it enabled, how to opt out, and links to your dashboard. MCP servers are registered with the absolute CLI path (Codex falls back to `~/.codex/config.toml`), registration commands time out instead of hanging, and `clawdi doctor` skips agents that aren't installed.
- **Sync:** `clawdi config set excludeProjects <path>[,<path>]` keeps projects out of background sync and `clawdi push`. `clawdi push --json` and `clawdi pull --json` return versioned results (`clawdi.push.v1`, `clawdi.pull.v1`). The daemon now receives `CLAWDI_AUTH_TOKEN_ORIGIN` when credentials come from the environment.
- **Install and update:** the installer adds `~/.local/bin` to your shell profile (opt out with `CLAWDI_NO_MODIFY_PATH=1`). Releases include native Windows x64/arm64 archives and GitHub build attestations. `clawdi update --yes` installs non-interactively, and an unreachable registry is now an error.
- **Scripting:** results go to stdout and errors to stderr; prompts that need confirmation fail with a clear message without a TTY unless you pass `--yes`; progress is plain text without a TTY; `NO_COLOR` and `--no-color` disable color; numeric flags are validated; `clawdi config get/list` show effective values and their source.
- **Clarity:** network and sign-in errors say what to do next, and `clawdi --help` groups commands by task.
- **Agents:** Pi gains MCP registration and directory Skills, DeepSeek Harness (`dsh`) Skills are supported, and Hermes named profiles and OpenClaw agents sync as profiles.

### CLI 0.14.109

- Hermes rewound, superseded, and duplicate compaction rows no longer appear in Cloud transcripts.
- OpenClaw delivery mirrors and other bookkeeping messages no longer appear as session models, and hidden OpenClaw messages stay hidden.
- Pi and OpenClaw preserve redacted thinking and gateway tool calls. Hermes session metadata records all models used in chronological order.
- Sessions are re-projected once after upgrading; only sessions whose projected content changes are re-uploaded.

### CLI 0.14.108

- Hermes and OpenClaw sessions are re-projected once after upgrading. Unchanged session content is not re-uploaded.
- Pi and OpenClaw consistently sync reasoning and tool messages, and omit hidden signature fields from tool arguments.
- Hermes and OpenCode message counts reflect projected messages, and Claude Code token totals count shared message IDs once. Already synced message counts and token metadata refresh only when a session's content changes.
- Short Claude Code conversations sync correctly, and duplicate predecessors are omitted even for short forks.
- Session previews handle empty text parts consistently, and Claude Code summaries include the full first projected user message.

### CLI 0.14.107

- `clawdi push --project` includes Pi and OpenCode sessions in subdirectories while excluding similarly named sibling directories.
- Shared Skill writes respect managed reservations across Claude Code, Codex, Hermes, and OpenClaw, preserving managed targets.

### CLI 0.14.106

- Rejected sessions retry after CLI upgrades or within a day, and concurrent pushes preserve newer session history while allowing confirmed local truncation.
- Background sync reconnects promptly after stable connections drop, reports bounded errors and queue drops, and keeps session backlogs from displacing Skills.
- Linked Project Skills continue reconciling around local conflicts, and large Skill and session uploads have enough time to transfer over slower connections.

### CLI 0.14.105

- Invalid local Skill keys report their shape without exposing names, and old queued invalid Skills no longer leave sync permanently errored while other Skills continue syncing.
- Session snapshot uploads always include their Agent origin, keeping equal local session IDs isolated across Agents.

### CLI 0.14.104

- Codex sessions with oversized or invalid attachment names sync successfully, preserving available filenames and attachment metadata.

### CLI 0.14.103

- CLI-only updates from 0.14.101 and 0.14.102 keep unchanged gateways running, including updates that add OOM protection and subsequent runtime reconciliations.

### CLI 0.14.102

- OpenClaw gateways no longer restart during CLI-only handoffs when their managed runtime settings are unchanged, and required provider credentials are published before configuration reloads.
- Gateway services now survive tool-child OOM kills, while Hermes bounds local tool memory to half of the instance's visible memory budget.

### CLI 0.14.101

- Hermes sessions with inline images sync successfully, including previously
  stuck histories, after upgrading the CLI.
- Sessions rejected for invalid events report the failure and stop retrying until
  their content changes, while other sessions continue syncing.

### CLI 0.14.100

- Large session histories sync without loading the entire history into memory,
  keeping connected agents responsive while preserving every uploaded event.
- Managed CLI updates prepare the required CLI before reading new runtime
  settings, allowing compatible upgrades to keep agent services running.

### CLI 0.14.96

- Chatting with a Hermes Cloud Agent through Telegram or another channel now always
  counts as activity, so an Agent in active use is no longer stopped as idle.

### CLI 0.14.95

- When the Hermes dashboard cannot start, Clawdi now reports that clearly
  instead of guessing, and the report clears once the dashboard works again.

### CLI 0.14.94

- A custom provider you selected in Clawdi is set up again if it was removed from
  the agent's own settings, instead of stopping the Agent from starting.

### CLI 0.14.93

- If a custom model provider you add in Clawdi overlaps with one you already set
  up directly in Hermes or OpenClaw, your Agent keeps running. Your own
  provider stays as it is, Clawdi skips the overlapping one, and the rest of
  your changes still apply.
- Custom model providers added before a recent update no longer stop an Agent
  from applying new settings.
- If the Hermes dashboard cannot start, the Hermes Agent itself still starts
  and keeps working.

### CLI 0.14.92

- New Hermes Cloud Agents start again. Hermes now keeps its Python environment
  in a new location, which stopped fresh Agents from finishing setup.

### CLI 0.14.91

- Switching your Cloud Agent's model, or adding new models, now takes effect
  without restarting the Agent, so conversations in progress keep running.
- OpenClaw Agents also keep running when you change Channels, tools, or your
  time zone.

### CLI 0.14.90

- OpenClaw Agents with WhatsApp connected start reliably again.
- If one Channel has a problem, your other Channels and the Agent keep working.
- Skills stored in linked folders are now found and loaded.

### CLI 0.14.89

- Open your Hermes dashboard with your Clawdi account. The separate dashboard
  password is no longer needed.

### CLI 0.14.87

- Clawdi installed with Homebrew now updates through Homebrew.
- Background sync on Windows no longer needs administrator rights.

### CLI 0.14.85

- If an AI Provider change can't be applied, your Agent keeps working with its
  previous settings.

### CLI 0.14.84

- Vault files in your Agent's workspace keep syncing reliably.

### CLI 0.14.83

- Cloud Agents keep their settings through system updates.

### CLI 0.14.82

- Unlinking WhatsApp from a Hermes Agent no longer leaves the Agent restarting
  repeatedly.

### CLI 0.14.81

- Vault request pages support added fields and pasted or uploaded `.env` imports,
  with an explicit preview before one save. Requested fields stay required; up to
  32 fields can be saved together.
- Bundled agent guidance recognizes user-added fields and their saved Vault references.
- The accompanying Vault update expires older pending request links. Ask your agent
  for a new link; saved credentials and request history are preserved.

### CLI 0.14.80

- Hermes dashboard readiness proves both inline and file-backed credentials and
  invalidates stale proof when either configuration changes.

### CLI 0.14.79

- Managed channel changes preserve native accounts, access policies, and independent
  Hermes platform settings. Conflicting updates fail without replacing user credentials.
- OpenClaw managed chat-provider changes preserve existing memory search providers,
  models, and options, including during supported configuration migrations.

### CLI 0.14.78

- Session and Skill synchronization recover independently after startup or watcher
  failures, keeping queued changes while unaffected synchronization continues.
- Recovery and Project changes wait for in-flight work to finish before restarting
  synchronization, preventing cancelled work from confirming stale changes.
- Managed runtimes report Files, Hermes UI, and OpenClaw UI readiness independently,
  allowing healthy components to remain accessible during unrelated failures when
  supported by the server. Existing runtimes need a successful configuration apply
  before independent readiness is available.
- Hermes UI readiness recognizes its native login page even when the gateway is
  unavailable; inconclusive component checks no longer imply a definite failure.

### Fixed

- CLI 0.14.77 restores missing managed OpenClaw service environment files before
  config repair after a restart, preserving provider and egress settings.

- CLI 0.14.76 gives managed OpenClaw MCP discovery and slow tool calls an
  explicit timeout budget so tools remain available when discovery takes longer
  than OpenClaw’s default 1.5 seconds.

### Changed

- CLI 0.14.77 leaves legacy OpenClaw identity migration and failure reporting to
  normal native startup. Retained identity files no longer trigger proactive
  Doctor runs or automatic conflict archival; remaining native warnings may
  require owner action. Explicit config repair remains subject to native Doctor
  limitations.

- Request new credentials and updates to existing keys through the same Vault link.
  Existing Vault values are kept until saving; intervening changes reject the whole batch.
  Local delivery checks the content version so existing key names cannot mask stale values.
  This update expires existing pending request links; saved credentials are preserved.
- CLI 0.14.75 teaches Connected and Hosted agents to create, list, and revoke
  Session shares through MCP. Connected agents retain the CLI fallback; Hosted
  agents use MCP only.
- CLI 0.14.74 recognizes credential tasks in the Clawdi skill and reuses ready,
  authorized integrations, including connected Composio services, without
  requiring duplicate credentials or account migration.

### Added

- CLI 0.14.73 keeps readable Vault credentials synchronized as JSON files under
  the native workspace’s `.clawdi/vaults`, with a metadata index. Hosted runtimes
  use their managed workspace; connected agents on macOS and Linux use the
  workspace selected during setup. Updates and confirmed access removals sync
  automatically.

- Collect related missing credentials through one expiring, no-login Vault link.
  After saving, copy a message to the agent to verify the request and continue the task.
- Optionally materialize Vault credentials into a local env file with the CLI and
  refresh it later without overwriting unrelated settings or local edits.

- Custom providers need only a name, endpoint, API format, and key; supported agents
  initialize the connection without a Clawdi model catalog and preserve native model
  choices across key changes and rebinding. Requires a supporting CLI release.
- Provider names are editable for native API-key, OAuth, and Custom connections.
  Clawdi Managed configures its model automatically.

- Agent Skills can be installed from Library or public GitHub repositories,
  with source details, updates, and removal from the Agent page.
- Session search now matches visible user and assistant message text in addition to summaries, folders, and IDs. CLI and Web results show the best matching message excerpt; private reasoning, tool payloads, system messages, and hidden events remain excluded.
- Session detail pages can search the current transcript directly, move between matches, and highlight matching text without loading the whole conversation.

### Changed

- CLI 0.14.70 installs Codex through its official npm default and preserves existing user installations.

- CLI 0.14.67 reduces repeated local state reads when scanning large session histories.
- Project details fetch related owner and membership information together.

- CLI 0.14.66 skips unnecessary content processing when filtering local Codex
  sessions by project and reduces repeated comparisons in Claude Code resume histories.

- CLI 0.14.65 reduces local processing during session synchronization and avoids
  repeated session-list scans when pushing large local histories.

- Discord messages reach connected agents sooner, especially after idle periods.
- Telegram agents receive available updates sooner when earlier updates have
  already been acknowledged or excluded by their requested update types.

- CLI 0.14.60 updates bundled and Hosted Skill guidance to manage connector
  accounts through Composio with explicit list, add, rename, and remove actions.
- Resources opened from an Agent stay in that Agent, including unlinked Projects,
  newly created Projects, and resource source links. Agent and Library entry points
  use the same Project detail page and controls.

- Agent Projects show Linked and Available groups with direct Link or Unlink
  actions. Agent Vaults show the keys available through those Projects and the
  existing Workspace, with their sources; Vaults are configured in Projects.
- Project sharing uses a compact invitation and access view, with inactive
  links and bulk sharing controls tucked away. Invitation previews explain access
  once, and Session sharing prioritizes the latest link while keeping older
  links available on demand.
- CLI 0.14.56 installs sourced Skills through Hermes and OpenClaw native
  capabilities, preserving supporting files and recovering interrupted changes.
- CLI 0.14.54 delivers native BYOK credentials through OpenClaw configuration
  commands and Hermes authentication APIs while preserving agent model choices.

- Native BYOK now also supports NVIDIA NIM, Fireworks, Hugging Face, DeepInfra,
  OpenCode Zen/Go, Xiaomi MiMo API, and Tencent TokenHub/TokenPlan, with official
  provider icons and product-specific credential prompts.

- Hosted BYOK can connect a provider key or ChatGPT account without configuring
  a model catalog or default model. Choose models in Hermes or OpenClaw;
  existing model choices and other saved credentials are preserved.

- Hosted plan selection now explains the single 7-day trial shared by an
  account's first Basic or Performance subscription, while grandfathered Basic
  capacity is labeled Included.
- Newest-first Session detail pages now paginate from the actual visible transcript instead of relying on separately reported message counts, including for incrementally appended event chunks.
- Session search keeps its controls visible in long conversations, supports keyboard match navigation, shows clearer loading feedback, and gives message matches more context in result cards.
- The public README now focuses on the two run paths, current product capabilities, quickstart, and self-hosting entry points.
- The product tour now shows messaging Channels and explains the separate bot, Agent link, and paired-chat boundaries.

### Fixed

- Existing native credential environment identities can be restored through an
  audited operator CAS without changing provider keys or native model choices.

- Restore previously applied custom connections after a failed selection without
  overwriting native model choices, and preserve credential environment names
  when replacing or restoring saved connections.
- Hermes accepts a model credential environment that matches its selected
  connection, including after repeated synchronization.

- CLI 0.14.69 keeps ready OpenClaw gateways and dashboards available when a
  downstream channel is unhealthy, while still checking startup and shutdown.
- Native and custom chat connections retain managed embeddings without replacing
  the model selected in the agent.

- CLI 0.14.68 reports agents as ready only after their gateway and dashboard
  are serving, so startup and service failures no longer appear ready.
- Deploying an Agent opens its deployment progress reliably, without briefly
  showing the overview. Empty session lists use the standard inset empty state.

- Signing in keeps the dashboard frame visible while account data loads, instead
  of replacing the page with a full-screen loading indicator.
- CLI 0.14.64 allows more time for Hermes version checks so slow native update
  checks do not interrupt agent setup or reconnection.
- CLI 0.14.63 lets Hermes wait up to 20 minutes for Clawdi AI Responses calls,
  preserving explicit timeout settings and withdrawing the default when switching
  to a self-managed provider.
- Native Hermes API-key connections now support older credential-pool APIs while
  preserving personal credentials and native key-rotation behavior.

- CLI 0.14.53 ships only the Python egress addon source in npm and native packages,
  rejecting generated Python caches and bytecode before publication.
- CLI 0.14.52 avoids redundant managed service restarts when the watcher inherits
  a PATH already prepared during startup.
- CLI 0.14.50 avoids a misleading missing-database warning when Files starts
  with its existing database; genuine missing-database warnings remain enabled.
- Managed CLI installations now create protected directories independently of
  the parent process's umask, without relaxing verification of existing paths.
- Managed runtime egress no longer emits raw request URLs or WebSocket control
  payloads in routine logs; certificate validation and warnings remain enabled.
- Managed runtimes accept released images' initial CLI bootstrap receipts
  without a spurious invalid-status warning. Adoption revalidates the installed
  CLI; malformed or unsafe state now stops instead of being overwritten.
- Ending a hosted trial now shows subscription updates while the agent stops,
  rather than waiting for payment. Expired checkouts can be retried, while
  uncertain payment results retain the original request and provide support guidance.

- OpenClaw sync serializes asynchronous discovery commands to reduce overlapping
  memory use. Skill polling survives inventory failures without reporting false
  deletions, and skill synchronization performs fewer workspace lookups.
- CLI health reporting no longer stalls during OpenClaw session scans, sends
  compatible sync heartbeats, and promptly refreshes observations after delayed
  acknowledgements while retaining bounded retries.
- Hosted runtime reconciliation now reloads user systemd services after an
  official runtime installer replaces their unit definitions, even when the
  restored managed drop-in is byte-for-byte unchanged.
- Managed Discord connections now reset reconnect backoff after a successful
  Gateway session and resume immediately when Discord requests a reconnect,
  avoiding minute-long offline windows after earlier transient failures.
- Managed Discord reconnects now discard expired interaction events after their
  short-lived response tokens have been scrubbed, instead of repeatedly
  crashing upgraded clients before later messages can be delivered.
- Session detail search now preserves spaces while typing multi-word queries.
- Session search now indexes very large messages in bounded chunks, so long
  transcripts remain fully searchable without exceeding PostgreSQL full-text
  limits; results and match navigation still point to the original message.
- Managed OpenClaw WhatsApp now installs the exact plugin version compatible with the runtime.
- Hosted OpenClaw upgrades now retire the legacy Clawdi provider plugin even
  when OpenClaw requires capability consent before it can inspect the plugin.

## Clawdi CLI v0.14.57

Package: `clawdi@0.14.57`

### Added

- Share a whole Session, a conversation up to a chosen message, or one response
  from the CLI. Review and turn off active links, or export without sharing.
- `clawdi memory update` edits one Memory while preserving its category and source.
- `clawdi agent skills` inspects, installs, and removes supported Cloud Agent
  Skills from public GitHub or Library, with installation status and failures.

### Fixed

- Deploy with native saved AI Providers without supplying a model. Existing
  scripts that pass `--model` still work and receive a warning; choose models
  inside the Agent.

## Clawdi CLI v0.14.51

Package: `clawdi@0.14.51`

### Fixed

- Restore managed Telegram photo and other media downloads when clients encode
  the bot routing token in the file URL, avoiding misleading `InvalidToken`
  errors while preserving channel authorization boundaries.
- Preserve encoded credentials, file paths, and query parameters when managed
  egress replaces credentials in request URLs.

## Clawdi CLI v0.14.48

Package: `clawdi@0.14.48`

### Fixed

- Reuse existing Hermes and OpenClaw background services instead of reinstalling
  them when version displays or native service definitions change.
- Prepare Hermes service configuration before starting the gateway, and reload
  systemd when native service changes precede reconciliation.
- Preserve the latest failed installer log after successful recovery, and avoid
  treating failed inspections or stale cached versions as a repair request.
- Reduce overlapping OpenClaw discovery processes and keep skill polling alive
  through inventory failures without reporting false deletions.

## Clawdi CLI v0.14.35

Package: `clawdi@0.14.35`

### Added

- Connected Agents now use a stable local installation identity instead of
  deriving identity from the hostname, platform, and architecture.
- `clawdi agent reconnect` can restore a lost local binding to an existing
  Connected Agent without creating a second Cloud identity.

### Changed

- Logging out preserves local Agent registrations with an account binding, so
  signing back into the same account remains stable without exposing those
  registrations after an account switch.

### Fixed

- Damaged installation identity state now fails safely instead of silently
  rotating identity and risking a duplicate Agent registration.

## Clawdi CLI v0.14.34

Package: `clawdi@0.14.34`

### Fixed

- Hosted runtime reconciliation now restarts a failed systemd service when the
  current transaction changed that service or still needs to activate its
  latest definition. This lets managed environment drop-ins recover after an
  official runtime installer replaces the base unit.

## Clawdi CLI v0.14.33

Package: `clawdi@0.14.33`

### Changed

- Hosted OpenClaw now negotiates native plugin capabilities across the supported
  `2026.7.1-2` and `2026.8.1` releases.
- Hosted OpenClaw uses its native environment-backed provider authentication
  without the historical `clawdi-managed-provider` metadata plugin. Existing
  Clawdi-owned installations are removed automatically during convergence.

### Fixed

- OpenClaw session sync now scans sessions in bounded batches, skips unchanged
  transcripts by revision, and uses the release-appropriate native transcript
  API or JSONL fallback without breaking incremental updates.

## Clawdi CLI v0.14.32

Package: `clawdi@0.14.32`

### Changed

- CLI help and package metadata now use the approved “best home” positioning and
  concise run-path supporting copy.

## Clawdi CLI v0.14.31

Package: `clawdi@0.14.31`

### Changed

- CLI help and package metadata now describe Clawdi's released run paths and
  shared Agent resources without listing roadmap features.

## Clawdi CLI v0.14.30

Package: `clawdi@0.14.30`

### Changed

- CLI help and package metadata were updated to the product positioning used for
  this release.

## Clawdi CLI v0.14.29

Package: `clawdi@0.14.29`

### Fixed

- Hosted Hermes session sync now scans large history stores in bounded batches
  and avoids reloading unchanged transcripts, preventing daemon restart loops
  on large state databases without dropping queued sessions.

## Clawdi CLI v0.14.28

Package: `clawdi@0.14.28`

### Added

- Hosted OpenClaw can receive a separate manifest-declared embedding provider
  without changing its primary chat provider.

## Clawdi CLI v0.14.27

Package: `clawdi@0.14.27`

### Fixed

- Managed OpenClaw embedding settings now follow the installed config schema,
  repair the incompatible legacy path, and clear when the managed provider is removed.

## Clawdi CLI v0.14.26

Package: `clawdi@0.14.26`

### Fixed

- Hosted Hermes WhatsApp gateways now keep the explicit allow-all safety opt-in required by their managed open access policy after CLI upgrades.

## Clawdi CLI v0.14.25

Package: `clawdi@0.14.25`

### Added

- Hosted OpenClaw can use the embedding model declared by its runtime provider
  for managed memory search without exposing that model as a chat option.

## Clawdi CLI v0.14.24

Package: `clawdi@0.14.24`

### Fixed

- Hosted OpenClaw and Hermes channel reconciliation now preserves user-authored
  access policies, allowlists, and channel experience preferences.

## Clawdi CLI v0.14.23

Package: `clawdi@0.14.23`

### Fixed

- Hosted Hermes channel reconciliation now preserves user-authored channel
  preferences, including Discord free-response channels.

## Clawdi CLI v0.14.22

Package: `clawdi@0.14.22`

### Added

- OpenCode is available as a Connected sessions-only adapter. It reads the official SQLite store and incrementally syncs messages, hidden text, private reasoning, tool calls/results, safe attachment metadata, and lifecycle markers.
- Rich Session events now preserve owner-private reasoning and continuation state while ordinary content, sharing, search, and memory projections remain limited to useful visible messages.

## Clawdi CLI v0.14.21

Package: `clawdi@0.14.21`

### Fixed

- Hosted runtimes now enable generated system services in the volatile systemd unit tree, so immutable images no longer fail by trying to write persistent links under `/etc`.

## Clawdi CLI v0.14.20

Package: `clawdi@0.14.20`

### Added

- Pi is now available as a Connected sessions-only adapter, including active-branch and compaction-aware JSONL ingestion.
- Rich Session upload preserves visible messages and structured tool calls/results through an incremental, retry-safe event protocol when the server supports it. Attachments are explicit external references or metadata-only records in this release; attachment bytes, local paths, hidden reasoning, and encrypted continuation state are never uploaded.

### Changed

- Local adapters now advertise complete Sessions and Skills modules. Setup, sync, commands, and Connected dashboard routes only start or show modules the adapter actually supports.
- Session uploads are fenced by Cloud origin, Agent origin, adapter, source identity, and exact stored-content receipts. Oversized legacy Sessions now enter durable blocked health instead of retrying indefinitely.

## Clawdi CLI v0.14.19

Package: `clawdi@0.14.19`

### Changed

- The manifest fallback polling interval is now uniformly jittered around its 15-second average. Fleets no longer phase-align into synchronized request bursts after rollouts, which removes the shared ~1s latency floor those bursts imposed on the control plane.

## Clawdi CLI v0.14.18

Package: `clawdi@0.14.18`

### Changed

- Steady-state converge now completes in about a second with single-digit process spawns (previously ~25s and dozens of spawns): Hermes config reconciliation reads and writes the config once per round, OpenClaw probes are cached against manifest revisions with on-disk verification, and systemd state is read in batch.
- Successful convergence is reported to the control plane immediately instead of waiting for the next heartbeat, so plugin and skill installs show as applied right away.
- The per-round recursive ownership sweep of the tenant home was removed; every write path now creates files under the correct owner (requires upgrading from 0.14.17).

### Removed

- Expired migration guards for pre-0.14.17 on-disk state (legacy applied-state fields, CLI upgrade journal, MCP ledger and WhatsApp marker cleanup, retired runtime state cleanup, Hermes legacy gateway argv). Upgrading directly from 0.13.x to 0.14.18 is not supported; upgrade through 0.14.17 first.

## Clawdi CLI v0.14.17

Package: `clawdi@0.14.17`

### Fixed

- First converge after an upgrade no longer reruns official runtime installers (and no longer restarts the OpenClaw gateway a second time): a missing service command-revision record is adopted from the live binary instead of being treated as a change.

## Clawdi CLI v0.14.16

Package: `clawdi@0.14.16`

### Fixed

- Bundled Skill staging on hosts with a root-only platform state root: tree verification now stages the platform source as root and only reads the tenant tree as the runtime user. Hosts stuck on "prepared bundled Skill could not be staged" self-heal on upgrade.
- Managed Skill staging errors now carry the underlying cause, errno, and path.

## Clawdi CLI v0.14.15

Package: `clawdi@0.14.15`

### Changed

- Major internal consolidation: ~17,400 lines removed with behavior preserved
  (single-authority state records, single wire manifest schema, single-file CLI
  upgrade state).
- Runtime apply flattened to a declarative line; failed candidate generations
  recover by replaying the last-good manifest (whole-tree snapshots, systemd
  transaction journal, and /proc revision proofs removed).
- Tenant home is now fully tenant-owned; legacy root-owned systemd trees
  migrate once on first converge.
- Operational note: the first converge after upgrading reinstalls each managed
  skill once and restarts managed agent units once (state-record format
  promotion). Roll out off-peak.

## Clawdi CLI v0.14.14

Package: `clawdi@0.14.14`

### Changed

- Collapse hosted Skill ownership to the reservation ledger; platform receipt
  subsystem removed (net -900 lines).
- WhatsApp auth directory: adopt 0.13.x in-tree marker into the platform
  receipt on upgrade, session preserved.

## Clawdi CLI v0.14.13

Package: `clawdi@0.14.13`

### Fixed

- Managed service enablement is now declared by the platform writing the
  systemd wants links directly, removing the tenant-manager `enable` calls
  that failed on brand-new hosts. Fresh deployments for both Hermes and
  OpenClaw converge end to end, verified in a faithful zero-state environment.

## Clawdi CLI v0.14.12

Package: `clawdi@0.14.12`

### Fixed

- Fresh deployments converge on first boot: systemd files created for the
  first time are published with manager-readable permissions before official
  installers start gateways, and activation proof waits for the manager
  reload it just required. Existing deployments were unaffected.

## Clawdi CLI v0.14.11

Package: `clawdi@0.14.11`

### Improved

- Convergence no longer reports transient errors when a gateway is restarting
  during an upgrade handoff.
- Completed one-shot migrations from the 0.14.x rollout were removed now that
  the fleet has fully converged, together with the last internal module
  dependency cycles.

## Clawdi CLI v0.14.10

Package: `clawdi@0.14.10`

### Fixed

- Skills installed through the retired loopback-URL path are migrated once to
  Hermes's local form via the official uninstall, clearing stale hub install
  records; genuinely user-installed hub skills are untouched.

## Clawdi CLI v0.14.9

Package: `clawdi@0.14.9`

### Fixed

- Hosted Hermes skills now install by placing the verified bytes directly into
  Hermes's official local skills directory — the same mechanism the bundled
  skill has always used — instead of driving `hermes skills install` over a
  loopback URL. This removes the installer's scanner, naming, and
  reference-fetch failure modes entirely.
- Repairing drifted ownership no longer re-runs official service installers:
  install receipts are bound to content only, not ownership metadata.
- Platform enclaves stay root-owned at all times outside installer critical
  sections, and skill reservations are recorded only after a verified install.

## Clawdi CLI v0.14.8

Package: `clawdi@0.14.8`

### Fixed

- The loopback skill source now serves the staged archive's actual contents
  and lets Hermes's official semantics decide about missing referenced files;
  a skill with broken content fails alone, attributed by name, without
  blocking the remaining skills.

## Clawdi CLI v0.14.7

Package: `clawdi@0.14.7`

### Fixed

- Hosted project skills install from locally verified bytes served over a
  transient loopback source, removing the network fetch (and its rate limits)
  from Hermes skill installs entirely while keeping the official installer
  path.

## Clawdi CLI v0.14.6

Package: `clawdi@0.14.6`

### Fixed

- Hosted project skills now install correctly on Hermes 0.20: the installed
  location is resolved from Hermes's own install lock instead of assuming the
  manifest ID names the directory, and installs that print errors but exit
  zero are no longer treated as success.

## Clawdi CLI v0.14.5

Package: `clawdi@0.14.5`

### Fixed

- Repairing drifted ownership of systemd artifacts now also restores the
  read/traverse permissions the tenant's systemd user manager needs, so the
  repair no longer makes running units unresolvable. A bounded daemon-reload
  retry guards enable calls when the manager's unit view is stale.

## Clawdi CLI v0.14.4

Package: `clawdi@0.14.4`

### Fixed

- Stale skill reservations whose target directory no longer exists are now
  released idempotently instead of failing convergence with a misleading
  "tree is unsafe" error.
- Platform-owned systemd artifacts inside the tenant home that had drifted to
  tenant ownership are repaired back to root; the ownership enforcer is now
  bidirectional across declared platform enclaves.

## Clawdi CLI v0.14.3

Package: `clawdi@0.14.3`

### Fixed

- Legacy root-owned skill metadata left by older CLI versions no longer breaks
  convergence: tenant-home ownership is repaired as a platform invariant before
  every converge, legacy markers are claimed through a single adoption path,
  and one skill failing to install no longer blocks the remaining skills.

### Improved

- All platform metadata (skill receipts, WhatsApp auth ownership) now lives in
  platform state outside the tenant home; tenant directories contain only
  tenant-owned content, read and written strictly as the runtime user.

## Clawdi CLI v0.14.2

Package: `clawdi@0.14.2`

### Fixed

- Managed skill installs are now anchored to the receipt of what the official
  installer actually wrote, instead of predicting the installer's byte
  transformation. This removes the "did not preserve the exact native catalog
  projection" failure class entirely and decouples skill convergence from the
  installed Hermes version.

## Clawdi CLI v0.14.1

Package: `clawdi@0.14.1`

### Fixed

- Hermes plugin installs no longer fail when `plugins.scan_on_install` has
  never been set: the managed install-scanner policy is now a simple idempotent
  persistent setting instead of a transient toggle that read the current value
  first.

## Clawdi CLI v0.14.0

Package: `clawdi@0.14.0`

This release consolidates a full review-and-hardening pass over the hosted
runtime supervisor.

### Security

- Commands the supervisor runs as the runtime user no longer inherit platform
  credentials, and tenant-writable directories are removed from their `PATH`,
  closing a credential-exposure and command-shadowing window.

### Fixed

- Failed CLI self-upgrades now roll back automatically to the previous
  verified version, with a one-hour cooldown before the same version is
  retried, so a bad rollout can no longer strand a fleet.
- Agent plugin failures during reconvergence are reported truthfully to the
  control plane instead of being filtered as healthy.
- Managed skills tampered with inside the runtime now self-heal on the next
  convergence, and a cleanup failure can no longer roll back a committed
  install.
- OpenClaw configuration drift now restarts the runtime after repair, matching
  Hermes behavior.
- Corrupted supervisor state files (upgrade journal, heartbeat state) are
  quarantined and rebuilt instead of permanently blocking convergence.
- Hermes plugin installs disable the upstream install scanner only for the
  duration of the managed install and restore the tenant's own setting
  afterwards.

### Improved

- The hosted convergence engine was consolidated and split into
  single-responsibility modules, removing duplicated validation, ownership,
  and rollback logic across runtimes without behavior changes.

## Clawdi CLI v0.13.109

Package: `clawdi@0.13.109`

### Improved

- Updated the CLI build toolchain for Bun 1.4 while retaining the supported
  Node.js 22 runtime baseline.

## Clawdi CLI v0.13.108

Package: `clawdi@0.13.108`

### Fixed

- Hosted Hermes commands now fully drop root credentials before starting, so
  first-boot runtime files remain owned by the runtime user.

## Clawdi CLI v0.13.107

Package: `clawdi@0.13.107`

### Improved

- Updated CLI dependencies and release tooling while retaining the supported
  Node.js 22 runtime baseline.

## Clawdi CLI v0.13.106

Package: `clawdi@0.13.106`

### Improved

- Multi-agent Session sync now uses targeted local scans for faster updates,
  while cloud Session metadata can be searched and read across agents.

## Clawdi CLI v0.13.105

Package: `clawdi@0.13.105`

### Fixed

- Hosted v2 installs OpenClaw or Hermes only when its runtime executable is
  missing. An installed runtime that lacks a required Hosted capability now
  fails convergence without automatically reinstalling or upgrading it.

## Clawdi CLI v0.13.104

Package: `clawdi@0.13.104`

### Fixed

- Hosted v2 OpenClaw deployments no longer inherit an exact OpenClaw version
  from the Clawdi CLI. OpenClaw and Hermes now both use their official
  installers' default latest release without a version argument.

## Clawdi CLI v0.13.103

Package: `clawdi@0.13.103`

### Fixed

- Hosted v2 deployments now keep core runtime convergence and CLI upgrades
  healthy when a Skill or Agent Plugin cannot be projected after exact local
  rollback. Resource delivery remains visible and retryable without blocking
  the agent or its browser interface.

## Clawdi CLI v0.13.102

Package: `clawdi@0.13.102`

### Fixed

- Hosted v2 OpenClaw deployments now repair private runtime state-directory
  ownership before official installer and config-repair commands run, allowing
  existing deployments with legacy ownership drift to converge normally.

## Clawdi CLI v0.13.101

Package: `clawdi@0.13.101`

### Fixed

- Hosted v2 OpenClaw recovery now checks only the public SDK exports shipped by
  the pinned OpenClaw package, allowing existing deployments to upgrade and
  clean stale managed-provider credentials before gateway activation.

## Clawdi CLI v0.13.100

Package: `clawdi@0.13.100`

### Fixed

- Hosted v2 OpenClaw convergence now installs the audited exact
  `openclaw@2026.8.1-beta.2` package, repairs existing version drift, verifies
  the installed version exactly, and delegates downgrade protection to the
  official installer's config-writer compatibility guard.

## Clawdi CLI v0.13.99

Package: `clawdi@0.13.99`

### Fixed

- Hosted v2 OpenClaw recovery now registers the managed API-key environment
  marker before repairing legacy config, so existing deployments can converge
  without persisting the marker as a local credential.

## Clawdi CLI v0.13.98

Package: `clawdi@0.13.98`

### Fixed

- Hosted v2 OpenClaw deployments now keep their managed environment SecretRef
  as the sole `clawdi` API-key authority, prevent doctor from persisting its
  marker as a credential, and remove stale local `clawdi` auth state during
  normal runtime reconciliation.

## Clawdi CLI v0.13.96

Package: `clawdi@0.13.96`

### Fixed

- Hosted runtime dashboards remain available when only managed Skill or Agent
  Plugin projection fails, while core runtime failures continue to report an
  error and fail closed.
- Hermes Skill removal and failed-install recovery now follow the native CLI's
  confirmation and ownership contracts.
- OpenClaw Agent Plugin repair now uses its supported overwrite mode and
  verifies the installed package from structured provenance records.

## Clawdi CLI v0.13.78

Package: `clawdi@0.13.78`

### Fixed

- Hosted agents no longer retain redundant installer egress profiles or
  intercept WhatsApp traffic when no managed WhatsApp Link is configured.

## Clawdi CLI v0.13.65

Package: `clawdi@0.13.65`

This entry summarizes notable upgrade behavior from v0.13.44 through v0.13.65.

### Added

- Hosted Hermes and OpenClaw runtimes can receive managed WhatsApp channel
  bindings through the runtime bundle, with Link-scoped credentials and
  fail-closed validation.

### Fixed

- Exact Hosted CLI-only updates hand off to the new CLI without restarting
  healthy daemon, egress sidecar, or runtime services. Failed or inactive units
  still follow the normal recovery path.
- Hermes WhatsApp restores recipient encryption state and restarts only the
  affected Hermes gateway when its managed credentials rotate.
- Hosted upgrades and restarts preserve active service state and OpenClaw
  configuration while repairing Clawdi-owned Skill, MCP, provider, and gateway
  state when its durable ownership or generated files need reconstruction.

## Clawdi CLI v0.13.43

Package: `clawdi@0.13.43`

### Fixed

- Hosted runtime platform roots keep their systemd-defined access modes:
  the CLI no longer re-asserts modes on `/etc/clawdi`, `/var/lib/clawdi`,
  `/var/cache/clawdi`, or `/run/clawdi` when it writes files inside them, so
  the root-owned `0700` configuration and cache boundaries stay closed to
  the tenant user.

## Clawdi CLI v0.13.42

Package: `clawdi@0.13.42`

### Fixed

- Transparent egress on every tenant: the runtime now publishes
  `transparent-egress.env` owned by root with a mode that lets the numeric
  egress identity read it, so the mitmproxy add-on can load the tenant's
  mTLS and copy rules instead of failing convergence.

## Clawdi CLI v0.13.41

Package: `clawdi@0.13.41`

### Fixed

- Hosted convergence now refuses to run unless the resolved runtime identity
  matches the tenant contract, so a stray `HOME` can no longer redirect a tenant
  into the wrong home or let installers run as root.
- The shared `/run/clawdi` root is owned solely by the boot preparation unit,
  and convergence can no longer recreate a missing platform root.
- External runtime probes, installs, and uninstalls are bounded, so a wedged
  third-party CLI fails convergence instead of hanging it.

## Clawdi CLI v0.13.40

Package: `clawdi@0.13.40`

### Changed

- The hosted runtime context is now the single file `/etc/clawdi/runtime-context.json`
  instead of a directory containing one identically named file.
- Hosted platform data follows FHS and systemd conventions: configuration under
  `/etc/clawdi`, durable state under `/var/lib/clawdi`, disposable data under
  `/var/cache/clawdi`, and runtime data under `/run/clawdi`. systemd owns these
  roots through its directory directives, and every status file now lives in one
  place. Tenant tools use their own npm and XDG defaults.

## Clawdi CLI v0.13.38

Package: `clawdi@0.13.38`

### Fixed

- Hosted runtime convergence now uses one probed privilege-drop strategy for
  runtime-user CA checks, systemd operations, installers, and launched services,
  without depending on `gosu`.

## Clawdi CLI v0.13.36

Package: `clawdi@0.13.36`

### Changed

- Hosted runtime manifests now use the exact `clawdiCli.packageSpec` as their
  sole desired CLI version, with exact installation, verification, atomic
  activation, and self-re-exec completed before manifest convergence.

## Clawdi CLI v0.13.13

Package: `clawdi@0.13.13`

### Changed

- Agent filesystem Skills are now the authoritative local copies and appear in
  Cloud as read-only projections. Cloud-owned workspace and personal Project
  Skills remain explicitly importable.
- The local MCP process now forwards complete tool definitions and results
  without rebuilding dynamic schemas.

### Fixed

- Bundled platform Skills and MCP resources no longer appear as user-managed
  inventory.
- Mixed-version Skill sync now pauses safely instead of overwriting or deleting
  Agent-owned files.

## Clawdi CLI v0.13.12

Package: `clawdi@0.13.12`

### Fixed

- Made Hosted runtime reconciliation recover live systemd drift without
  redundant restarts, reject stale generations, verify managed installer state,
  and keep rollback snapshots within root-controlled paths.
- Reduced deployment readiness latency while bounding retry load.

## Clawdi CLI v0.13.11

Package: `clawdi@0.13.11`

### Added

- Added the recommended native curl installer for macOS x64/arm64 and Linux
  x64/arm64 systems, including glibc and musl builds with bundled skills and
  egress resources.

### Changed

- CLI updates now follow the current installation owner: native installs use
  checksum-verified exact release assets, npm/Bun installs use exact npm
  versions, and Hosted remains a separate exact-version npm authority.

### Fixed

- Improved local update transaction fencing, daemon restart lifecycle,
  share-token handling, and immutable release recovery.

## Clawdi CLI v0.12.10-beta.57

Package: `clawdi@0.12.10-beta.57`

### Fixed

- Managed Telegram method and file requests now keep agent-link credentials out
  of Cloud request URLs while preserving standard Telegram Bot API client
  behavior.
- Managed runtime CA trust bundles are readable only by root and the runtime
  user's primary group, including after an existing bundle is replaced.

## Clawdi CLI v0.12.10-beta.55

Package: `clawdi@0.12.10-beta.55`

### Changed

- Hosted manifests no longer carry host-owned user, home, workspace,
  persistence, or runtime path fields. Hosted runtime paths derive HOME,
  installer home, persistent home, workspace, and process working directories
  from the `/home/clawdi` runtime contract, while local workspaces remain
  `$HOME/clawdi`.

## Clawdi CLI v0.12.10-beta.54

Published immutable package: `clawdi@0.12.10-beta.54`

### Fixed

- Fixed a hosted runtime reboot deadlock: persistently enabled runtime user
  units referenced a convergence-generated environment file that only exists
  after boot-time convergence, tripping the systemd start limit and blocking
  the official installer's restart. Units now declare the dependency with
  `ConditionPathExists`, convergence clears failed unit state, and the
  converged drop-in and environment file are written before the official
  installer runs, so deployments created by earlier CLI versions self-heal on
  their next restart without manual intervention.
- Hosted convergence no longer fails on hosts without a reachable systemd user
  bus when reloading the user manager before official service installs.
- Vault reads and writes now use a stable identity across operations.
- Runtime bridge assets are cached by content hash for reliable serving.

## Clawdi CLI v0.12.10-beta.53

Package: `clawdi@0.12.10-beta.53`

### Changed

- Added explicit unmanaged provider convergence for runtime-only OpenClaw and
  Hermes deployments, including exact empty-provider health and safe removal of
  only Clawdi-owned runtime projections.
- Decoupled the fixed Hosted Codex terminal tool from runtime provider choice.
  The CLI now maintains its single default config and process-scoped managed
  egress shim without leaking provider material into unmanaged runtime units.
  Hosted Codex is installed and verified at the audited exact
  `@openai/codex@0.142.4` version.
- Restricted managed provider egress credential replacement to requests carrying
  the exact Clawdi placeholder marker, so user bearer tokens and unauthenticated
  requests to the same host remain untouched.

## Clawdi CLI v0.12.10-beta.52

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.52

Package: `clawdi@0.12.10-beta.52`

### Changed

- Finalized the immutable Agent v2 CLI bundle with a single applied-state
  authority and fail-closed hosted runtime convergence.

## Clawdi CLI v0.12.10-beta.51

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.51

Package: `clawdi@0.12.10-beta.51`

### Changed

- Added the strict hosted locale contract for supported response languages and
  IANA timezones. The CLI now preserves user-authored agent identity files while
  maintaining a delimited locale instruction block, projects runtime-native
  timezone settings, and restarts only affected runtime services.
- Added immediate hosted runtime manifest convergence from environment-scoped
  SSE notifications while retaining 15-second ETag polling and five-minute
  self-healing when the notification channel is unavailable.
- Made the hosted manifest fail closed on unknown fields and require explicit
  `runtime`, `minimumCliVersion`, `controlPlane.cloudApiUrl`, and the canonical
  `environmentId` identity, without inference, `appId`, datasource, or
  deployment fallbacks.
- Restricted runtime bindings, provider transport fields, runtime paths, and
  OpenClaw Control UI origins to the canonical Hosted wire shape.
- Required explicit Hosted system user, home, workspace, persistent paths, and
  runtime home/workspace paths instead of deriving image-default locations.
- Required a non-empty unique Hosted runtime provider selection and a structured
  primary model constrained to that selection.
- Required the selected Hosted runtime to include exactly
  `install: {source: "official"}` while the CLI remains the sole owner of the
  official installer URL and argument vector.
- Required Hosted provider `kind` to be exactly `openai-compatible`, and
  rejected singular Hosted provider `model` and empty provider objects while
  accepting Cloud's healthy, `provider_not_found`, and
  `provider_secret_unavailable` projections with required non-empty error
  messages. Generic runtime desired state
  keeps its existing provider and installer behavior.
- Restricted remote Hosted CLI package selection to exact
  `clawdi@<semver>` without build metadata, using strict SemVer prerelease
  identifier rules and the Cloud 200-character limit. Managed bootstrap tgz paths are
  accepted only through strict Hosted test fixtures. Runtime desired state no
  longer resolves floating package tags.
- Standardized npm publication on `beta` for prereleases and `latest` for
  stable releases, with no package-level tag override. Hosted runtime updates
  consume the public exact version from the Cloud manifest and never resolve a
  dist-tag.

### Fixed

- Kept headless runtime convergence independent of a systemd user manager while
  still requiring the manager for official runtime service installation.
- Restored SSE subscriptions after authentication failure or terminal task
  completion while retaining polling as the bounded retry cadence.

## Clawdi CLI v0.12.10-beta.50

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.50

Package: `clawdi@0.12.10-beta.50`

### Changed

- Made the Cloud hosted manifest the fail-closed authority for the ongoing
  managed CLI channel. Hosted manifests must explicitly provide
  the strict `clawdiCli` source, package spec, and official npm registry; they
  can no longer implicitly select `clawdi@latest` or inherit npm registry
  configuration.
- Made agent-v2 publishing repository-autonomous: build, test, pack, install,
  and SHA-verify one immutable tarball, then publish prereleases to the standard
  npm `beta` channel with trusted-publisher OIDC.

## Clawdi CLI v0.12.10-beta.49

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.49

Package: `clawdi@0.12.10-beta.49`

### Changed

- Added managed self-update support for beta builds through the standard npm
  `beta` channel while Hosted rollout remains pinned to an exact CLI version.

## Clawdi CLI v0.12.10-beta.48

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.48

Package: `clawdi@0.12.10-beta.48`

### Changed

- Made hosted policy and runtime datasource validation CLI-owned contracts, so
  runtime images no longer carry command policy, control-plane URLs, or CLI
  release-channel metadata.

## Clawdi CLI v0.12.10-beta.47

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.47

Package: `clawdi@0.12.10-beta.47`

### Changed

- Made the CLI the owner of hosted egress module paths, numeric UID/GID
  permissions, and name-free privilege dropping. Runtime images no longer need
  a dedicated named egress account.

## Clawdi CLI v0.12.10-beta.46

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.46

Package: `clawdi@0.12.10-beta.46`

### Fixed

- Isolated hosted runtime npm metadata lookups in the managed CLI cache so
  root bootstrap does not leave root-owned npm files in the runtime user's
  home directory.

## Clawdi CLI v0.12.10-beta.45

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.45

Package: `clawdi@0.12.10-beta.45`

### Changed

- Finalized the hosted runtime desired-state contract for the unified egress
  sidecar.

## Clawdi CLI v0.12.10-beta.44

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.44

Package: `clawdi@0.12.10-beta.44`

### Changed

- Renamed the hosted runtime MITM command and manifest surface to the runtime
  sidecar and egress contract.

## Clawdi CLI v0.12.10-beta.26

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.26

Package: `clawdi@0.12.10-beta.26`

### Fixed

- Fixed CLI auto-update for beta builds so beta daemons follow the npm `beta`
  dist-tag instead of only checking `latest`.

## Clawdi CLI v0.12.10-beta.25

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.25

Package: `clawdi@0.12.10-beta.25`

### Fixed

- Fixed Hermes skill sync so archived dot-directories such as `.archive` are
  ignored instead of being uploaded as invalid skill keys.

## Clawdi CLI v0.12.10-beta.0

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.10-beta.0

Package: `clawdi@0.12.10-beta.0`

### Changed

- Added a hosted runtime CLI prerelease for controlled validation. This release
  keeps the hosted runtime flow behind explicit runtime commands and hosted
  controller manifests, so existing `clawdi` CLI users and the Clawdi
  app/backend/web release line are not changed by default.
- Cleaned up the runtime manifest contract so the CLI accepts one controller
  response shape and one local desired-state shape, with stricter validation for
  runtime paths, secrets, egress profiles, and manifest expiry.

## Clawdi CLI v0.12.9

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.9

Package: `clawdi@0.12.9`

### Fixed

- Fixed `clawdi runtime apply` so WhatsApp Baileys credential directories are
  made private even when the directory already existed with wider permissions.

## Clawdi 2026-06-09

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-2026-06-09

### Security

- Tightened native channel provider endpoint and agent webhook URL validation.
  Clawdi now rejects private, loopback, unresolved, HTTP, and WS targets, and
  revalidates webhook targets before delivery to reduce DNS-rebinding risk.

### Fixed

- Fixed Telegram and BlueBubbles agent webhook delivery so `4xx` responses no
  longer acknowledge pending inbound messages as successful deliveries.
- Fixed Telegram agent webhook redelivery so non-webhook pending messages do
  not block later webhook-mode inbox rows.

## Clawdi CLI v0.12.8

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.8

Package: `clawdi@0.12.8`

### Fixed

- Fixed skill uploads from local directories with names that need cleanup, such
  as long names or names containing punctuation. `clawdi skill add`,
  `clawdi skill init`, and daemon sync now use the same skill key rules as
  Clawdi Cloud, so generated skill keys are accepted without manual renaming.

## Clawdi CLI v0.12.7

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.7

Package: `clawdi@0.12.7`

### Fixed

- Fixed `clawdi run` for Cloud-saved BYOK AI providers inside Clawdi agents.
  Commands launched through `clawdi run` now receive the saved provider key at
  runtime without writing plaintext keys to shell files or local config.

## Clawdi CLI v0.12.6

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.6

Package: `clawdi@0.12.6`

### Fixed

- Fixed AI Provider apply for BYOK Codex Responses providers so OpenClaw uses
  the same Codex Responses route as Clawdi-managed AI providers.
- Fixed `clawdi ai-provider test --live` for managed providers running inside a
  Clawdi agent. The command now uses the injected runtime environment key before
  falling back to backend credential resolution.

## Clawdi CLI v0.12.1

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.1

Package: `clawdi@0.12.1`

### Fixed

- Fixed Codex AI Provider apply so provider-bound Codex OAuth profiles write
  the selected default model even when they use Codex's built-in OpenAI
  provider configuration.

## Clawdi 2026-06-05

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-2026-06-05

### Fixed

- Fixed Codex AI Provider OAuth setup in development environments whose web
  dashboard runs on a configured HTTP origin other than loopback. Unconfigured
  hosts and ports are still rejected.

## Clawdi CLI v0.12.0

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.12.0

Package: `clawdi@0.12.0`

### Added

- Added source-to-target AI Provider apply flows. `clawdi ai-provider apply
  openai-codex` now materializes one Codex OAuth source into every matching
  local target by default: Codex, Hermes, and OpenClaw.
- Added target-native Codex OAuth writes for Hermes and OpenClaw, including
  Hermes credential-pool state and OpenClaw auth profiles.

### Changed

- Replaced the previous `--engine` selector with `--target`; use
  `--target codex|hermes|openclaw|all` when you need to apply a source to a
  specific runtime.
- Codex OAuth application now uses the upstream target contracts instead of
  env-style API-key projection for subscription OAuth.

### Fixed

- Fixed OpenClaw Codex OAuth profiles to use OpenClaw's canonical
  `openai:<profile>` auth profile IDs and `auth.order.openai` configuration.
- Tightened AI Provider apply/export/test output redaction so OAuth tokens and
  env-backed secrets stay out of generated non-secret config and command
  output.

## Clawdi CLI v0.11.0

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.11.0

Package: `clawdi@0.11.0`

### Changed

- `clawdi daemon` now installs one singleton launchd/systemd unit that syncs
  every registered local agent. User-facing per-agent daemon install, restart,
  uninstall, logs, and `--all` controls were removed; use
  `clawdi daemon status --agent <type>` when you need a focused status view.
- Existing per-agent daemon units are migrated automatically. Re-running
  `clawdi setup` or `clawdi daemon install` installs the singleton and removes
  old per-agent supervisor units.

### Added

- Added `clawdi daemon ping` and `clawdi daemon rotate-token` for local daemon
  control checks and token rotation.
- Added headless daemon RPC methods for sync, vault, auth, update, and
  long-running operation status/log inspection.
- Added HTTP JSON-RPC host/port binding for daemon control. It listens on
  `127.0.0.1:17654` by default and supports custom host/port configuration.

### Security

- Daemon control RPC now requires bearer-token auth on every request. The
  generated token is stored owner-only, can be rotated with
  `clawdi daemon rotate-token`, and is checked with timing-safe comparison.
- HTTP RPC listeners bind to loopback by default. Non-loopback binds require
  explicit `--allow-remote` opt-in and should only be used behind SSH
  tunneling, private networking, or TLS termination.
- Vault plaintext RPC calls require explicit confirmation; plaintext rendering
  cannot be sent to background operation logs.

## Clawdi CLI v0.10.1

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.10.1

Package: `clawdi@0.10.1`

### Fixed

- Fixed `clawdi update` choosing Bun just because `bun` was on `PATH`. The
  updater now prefers the package manager that owns the currently running
  `clawdi` binary, so npm-installed CLIs update with npm and Bun-installed CLIs
  update with Bun.
- Reduced live-sync daemon noise during transient Cloud SSE reconnects and
  heartbeat timeouts. Short reconnect bursts are now classified as transient;
  only sustained failures are written to `last_sync_error` or logged as warning
  signals.
- Fixed AI Provider OpenClaw import round-trips, stale runtime env display after
  auth edits, and local no-auth endpoint validation parity between CLI and
  backend.
- Clarified that Codex provider auth should use `clawdi ai-provider
  import-auth/connect/materialize-auth`; lower-level `agent credentials` commands
  remain a compatibility backup/restore surface.

## Clawdi 2026-06-03-2

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-2026-06-03-2

### Fixed

- Fixed session sync failures when an agent runtime reported structured provider
  configuration or very long strings in the `model` field. Clawdi now extracts a
  usable model id when possible and caps stored model labels to the database
  limit instead of returning a 500.

### Security

- Hardened backend database error logging so SQL bound parameter values are not
  written to logs when an unexpected database exception occurs.

## Clawdi CLI v0.10.0

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.10.0

Package: `clawdi@0.10.0`

### Added

- Added account-global AI Provider management with `clawdi ai-provider`, so
  users can define OpenAI, Anthropic, OpenRouter, Gemini, Mistral, and
  OpenAI-compatible endpoints once and reuse them across agents.
- Added `clawdi ai-provider apply --engine codex|hermes|openclaw` to generate
  native agent configuration from the Provider Catalog. Codex uses a dedicated
  profile file, Hermes receives a structured `config.yaml` merge, and OpenClaw
  uses its native config patch command.
- Added Codex OAuth connection and provider-bound credential profile import /
  materialization, including loopback callback handling with manual paste
  fallback.
- Added encrypted Provider Catalog export/import for env-backed secrets. Plain
  API keys are never included in default exports.

### Security

- BYOK model requests remain direct from the runtime to the selected provider;
  Clawdi stores metadata and secret references but does not proxy model traffic.
- AI Provider catalog, generated agent config, exported secret env files, and
  materialized credential files are written with owner-only permissions.

## Clawdi 2026-06-03

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-2026-06-03

### Added

- Added backend AI Provider APIs for account-global provider metadata, managed
  provider API keys, Codex OAuth start/complete, and CLI-only credential
  resolution.

## Clawdi CLI v0.9.0

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.9.0

Package: `clawdi@0.9.0`

### Added

- Added `clawdi vault attach` and `clawdi vault detach` / `unlink` so users can
  add or remove one Project's access to an existing Vault without copying or
  deleting the underlying keys.

### Changed

- Deleting a key from a Vault attached to multiple Projects now requires
  explicit global confirmation. The CLI refuses `clawdi vault rm` unless
  `--global` is passed, and the API requires `global_delete=true`. Scripts
  that intentionally delete keys from shared Vaults must add the new explicit
  confirmation.
- `clawdi vault rm` now fails clearly in non-interactive shells when `--yes` is
  missing instead of waiting on a prompt that cannot be answered.

### Security

- Memory creation now rejects likely plaintext API keys, bearer tokens, and
  similar secrets in the CLI, MCP server, dashboard, and backend, and points
  users to Vault references instead. Automations that stored plaintext secrets
  in memory should store the secret in Vault and save only a `clawdi://`
  reference in memory.

## Clawdi CLI v0.8.6

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.8.6

Package: `clawdi@0.8.6`

### Fixed

- Fixed the npm package metadata for `clawdi@0.8.5`, which accidentally used
  Bun workspace catalog syntax for the `zod` runtime dependency and caused
  plain `npm install clawdi@0.8.5` installs to fail.

## Clawdi CLI v0.8.5

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.8.5

Package: `clawdi@0.8.5`

### Fixed

- `clawdi mcp` now exposes Composio connector tools through the Composio MCP
  bridge with original tool names and typed input schemas, so downstream agents
  such as Hermes and OpenClaw can discover and call connector tools correctly.

## Clawdi 2026-05-24

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-2026-05-24

### Fixed

- Connector MCP traffic now routes through a backend Composio bridge instead of
  the old reduced proxy path, preserving Composio tool metadata while keeping
  connector credentials server-side.

## Clawdi CLI v0.8.4

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.8.4

Package: `clawdi@0.8.4`

### Fixed

- Improved Vault resolve errors when a CLI talks to a backend that has not yet
  enabled shared Project Vault runtime reads for Viewers.

## Clawdi CLI v0.8.3

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.8.3

Package: `clawdi@0.8.3`

### Fixed

- Agent MCP setup now converges on the local `clawdi mcp` stdio server for
  Hermes and OpenClaw. Hermes setup removes stale `clawdi-mcp` HTTP entries and
  mixed HTTP/stdio blocks that could create duplicate or confusing Clawdi tool
  namespaces; OpenClaw setup now writes the matching `clawdi` MCP server through
  `openclaw mcp set`.

## Clawdi CLI v0.8.2

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.8.2

Package: `clawdi@0.8.2`

### Added

- Added non-interactive vault writes with `clawdi vault set --value <value>`
  and `clawdi vault set --stdin`.
- Added `--vault`, `--section`, and `--project` targeting to
  `clawdi vault import`, so `.env` imports can populate sectioned vault paths.
- Added `clawdi vault rm` / `clawdi vault delete` for scripted cleanup.
- Added `clawdi project list --include-envs` to show auto-created machine
  Projects when needed.

### Changed

- Vault write commands now print the concrete target vault, section, and Project
  before writing, then print exact `clawdi://project/...` references after
  writes.
- `clawdi project list` now hides auto-created machine Projects by default and
  reports how many were hidden.
- The bundled `clawdi` skill now points agents at the new vault CLI workflow
  for scripted secret migration and cleanup.

### Fixed

- `clawdi vault import` now warns about skipped invalid dotenv identifiers
  instead of reporting only that no keys were found.

## Clawdi CLI v0.8.1

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.8.1

Package: `clawdi@0.8.1`

### Changed

- Updated CLI vault commands for account-owned Vaults that can be attached to
  multiple Projects. JSON output now includes `project_ids`, while exact
  references continue to include the Project ID used for resolution.
- `clawdi project show`, `clawdi skill list`, `clawdi pull`, and
  `clawdi vault list` now page through cloud results instead of showing only
  the first page.
- Share-link preview copy now says Vault metadata unlocks after sign-in while
  keeping plaintext out of web preview flows.

## Clawdi 2026.05.21.2

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-v2026.05.21.2

### Added

- Added dashboard Projects and Project detail surfaces for viewing resources,
  metadata, sharing state, and Agent attachments.
- Added dashboard Project sharing flows, including share links, direct invites,
  member management, public share acceptance, and notifications.
- Added Vault import and Project attachment controls in the dashboard, including
  Vault metadata views for shared Project viewers.

### Changed

- Clarified the Project model across the dashboard: user-created Projects can be
  shared, the Global Project is the account default, and Agent Projects are
  managed per connected agent.
- Vaults are now account-owned resources that can be attached to multiple
  Projects. Existing `project_id` API consumers and legacy exact
  `clawdi://project/.../vault/...` references remain compatible.

### Security

- Shared Project recipients remain Viewers without write access. Vault
  plaintext stays hidden in web flows; CLI/API-key runtime reads can use shared
  Vault values, while bound Agent keys use shared values through explicit Agent
  Project attachments.

## Clawdi CLI v0.8.0

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.8.0

Package: `clawdi@0.8.0`

### Added

- Added `clawdi daemon` as the primary command for managing background sync.
  The old `clawdi serve` command remains available as a legacy alias.
- Added default daemon installation during `clawdi setup`, so every registered
  local agent gets live sync unless setup is run with `--no-daemon`.
- Added background auto-update for installed daemons. Daemons check for newer
  CLI releases, install them silently, and let launchd/systemd restart onto the
  new version.

### Changed

- CLI and daemon auto-update now install the latest available release, including
  major versions.
- `clawdi update` installs by default; use `--check` to report only.

### Fixed

- Reduced daemon idle and burst overhead by coalescing retry-queue persistence,
  waking the queue only when work arrives, and debouncing skill watcher events.
- Closed background auto-update log descriptors in the parent CLI process.

## Clawdi 2026.05.20.1

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-v2026.05.20.1

### Added

- Added first-class `clawdi://` secret references for project-scoped vault
  secrets.
- Added dry-run secret previews that show where a secret resolves from without
  printing plaintext.
- Added support for syncing local CLI credential profiles for Codex, Claude
  Code, and GitHub CLI.

### Changed

- Improved vault conflict and provenance handling for multi-project and agent
  workflows.
- Kept local CLI credential profiles separate from runtime vault secrets.

### Security

- Shared Project viewers can use shared runtime vault values, but cannot store or
  materialize another user's local CLI credential profiles.
- Vault storage remains server-managed encryption, not zero-knowledge.

## Clawdi CLI v0.7.0

Release: https://github.com/Clawdi-AI/clawdi/releases/tag/clawdi-cli-v0.7.0

Package: `clawdi@0.7.0`

### Added

- Added `clawdi://` secret reference workflows across `read`, `inject`, and
  `run --env-file`.
- Added exact Project-scoped references such as
  `clawdi://project/<project>/vault/<vault>/field/<field>`.
- Added bulk reference resolution for templates and env files.
- Added local credential profile sync for Codex, Claude Code, and GitHub CLI.
- Added dry-run previews that show provenance without requesting plaintext.

### Changed

- `clawdi inject` writes generated secret files owner-only.
- `clawdi run --env-file` can resolve explicit references without broad
  all-vault env injection.

### Security

- Secret reference previews do not print secret values.
- Local CLI credential profiles are restored only for the authenticated user
  who stored them.
