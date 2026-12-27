# Backend development

Guide for contributors working on `backend/`. Commands in this document assume
you start at the repository root unless a command changes directory.

## Clerk lifecycle subscription

Standalone Clawdi lazy-creates a Clerk user only after a verified JWT is used;
do not subscribe `user.created`. Configure the direct signed webhook endpoint
`POST /v1/webhooks/clerk` for exactly `user.updated` and `user.deleted`.
`user.updated` refreshes the current `banned` value from Clerk's Backend API
and reversibly gates all Clawdi authentication, including API keys;
`user.deleted` remains an irreversible tombstone followed by cleanup. Session,
organization, messaging, and billing webhooks are intentionally unsupported.

The platform-owned `PUT /v1/admin/auth/suspensions` fence is independent of
that Clerk `banned` projection. It accepts a Clerk subject before first login,
preserves all account resources and credentials, and clearing it only removes
the platform fence; it neither changes Clerk authority nor recreates a deleted
principal.

Set `CLERK_WEBHOOK_SIGNING_SECRET`, `CLERK_SECRET_KEY`, and
`CLERK_JWT_ISSUER`. Backend API calls use the pinned Clerk API version
`2026-05-12`.

### Purging deleted accounts

`user.deleted` revokes access at once but retains the account's data. When that
cleanup completes, `principal_lifecycles.purge_due_at` is set to the
termination time plus 14 days. After it passes, `PrincipalPurgeWorker` in the
channels worker process deletes the account's rows in bounded transactions, then
the `users` row, then its stored objects. A lifecycle that has no due time,
including every one completed before the column existed, is never purged unless
an operator schedules it by id.

- Every transaction re-checks the claim, the due time, the completed cleanup,
  and that the principal is neither suspended nor banned. Lifting the hold makes
  a due purge eligible again.
- Object keys are recorded in `principal_purge_files` in the transaction that
  deletes their rows. An object is deleted only when no remaining row of any
  account references its key. Nothing is deleted by prefix.
- The purge stops before deleting anything if the account no longer matches the
  lifecycle's identity, or if deleting it would remove another account's rows.
  It logs the reason and retries with backoff.
- The records that keep an identity closed remain: the lifecycle, webhook
  receipts, Clerk authority and suspension rows, runtime fences and observation
  evidence, and pending OAuth revocations. Audit events remain without a user
  reference.

A new table with account data must be added to the ownership map in
`app/services/principal_purge.py`; `tests/test_principal_purge.py` compares that
map with the migrated schema and fails for an unclassified table, foreign key,
or object key column.

To see what a purge would delete, run the read-only report from `backend/`. It
prints one JSON line per lifecycle with row and object counts, and also covers
lifecycles that have no due time. Each statement is limited to 30 seconds; an
account that exceeds it is printed with status `timed_out`, the remaining
accounts are still reported, and the command exits with status 1:

```bash
pdm report-principal-purge --lifecycle-id <uuid>
pdm report-principal-purge --all
```

To schedule lifecycles that have no due time, list their ids. The command sets
the normal due time, termination plus 14 days, and leaves the deletion and its
checks to the worker. That time has usually passed already, so the worker may
start purging as soon as the command commits, and a purge cannot be undone. Run
it without `--execute` first; that writes nothing:

```bash
pdm schedule-principal-purge --lifecycle-id <uuid> --lifecycle-id <uuid>
pdm schedule-principal-purge --lifecycle-id <uuid> --lifecycle-id <uuid> --execute
```

It prints one JSON line per id. `scheduled` means the due time was written and
`eligible` that it was not. `already_scheduled` and `purged` lifecycles stay
unchanged, so a repeat is safe. Any other status (`not_found`,
`cleanup_pending`, `held`, `identity_mismatch`, `no_account_rows`) blocks the
whole list: nothing is written and the command exits with status 1. Rows of
another account are not checked here; the report shows them as `blocked`, and
the worker refuses to purge such an account.

## Local backend loop

Use the canonical local-stack runbook in
[`AGENTS.md`](../AGENTS.md#local-end-to-end) to start Postgres, configure
`backend/.env`, run migrations, start the backend, and mint a local CLI key.
This backend guide only records backend-specific commands and contributor
checks.

`pdm dev` is defined in `backend/pyproject.toml` as:

```bash
uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

The root `docker-compose.yml` keeps only development infrastructure in Docker.
The backend process runs on the host for reload speed.

## Verification

The clean default backend test path is the Docker runner from the repository
root:

```bash
scripts/test.sh backend
# Equivalent from the backend project:
cd backend && pdm test
```

That command bind-mounts the host checkout read-only, copies it into an
isolated container workspace, runs `uv sync` inside the container, starts a
throwaway production-pinned PostgreSQL 18.4 service with pgvector 0.8.6, checks
its runtime contract, applies Alembic migrations, and runs pytest. It also uses
fake home/cache directories backed by container tmpfs and does not reuse the
dev database.

The PDM `test` command returns to the same Docker entrypoint. Raw
`uv run pytest` remains an explicit host-local workflow only.

The host-local commands below are opt-in for fast backend iteration after you
have installed dependencies locally.

Run these before sending backend changes for review:

```bash
cd backend
uv lock --check
uv run python scripts/check_dependency_authority.py
uv run python scripts/outbound_api_governance.py
# Load the locked optional SDK only for its direct-import type audit.
uv sync --frozen --no-install-project --extra mem0
uv run python scripts/type_governance.py owned
uv run python scripts/type_governance.py strict
uv run python scripts/type_governance.py exceptions
uv run ruff check .
uv run ruff format --check .
uv run python -m compileall app scripts tests alembic
```

## Object storage and upload capacity

Snapshot, event-generation chunk, and event-append uploads release their
request transaction before the object write. After writing, they reacquire
current user/key authority, scope, Agent fencing, and row locks, then repeat
identity, receipt, and content/head checks before publishing. A concurrent
change returns a conflict; a revoked credential cannot publish a stored object.
Batch sync can therefore update the same Session while its upload is waiting.
This follows [SQLAlchemy's short-transaction guidance](https://docs.sqlalchemy.org/en/20/errors.html#queuepool-limit-of-size-x-overflow-y-reached-connection-timed-out-timeout-z).

New snapshot keys are `session-snapshots/v1/<user>/<session>/<hash>-<uuid>.json`.
Each attempt owns its object, so a late storage completion or failed database
commit cannot overwrite committed bytes. Existing `Session.file_key` values,
including legacy overwrite keys, remain readable. Failed publication leaves
an unreferenced object for collection; retries write a fresh object. Snapshot
publication has a two-minute deadline after storage completes. Owner content,
message-page, and Markdown export reads load authorized metadata first and
release their database transaction before fetching snapshot bytes or event
chunks. Search navigation reacquires a short transaction after storage.

Snapshot search documents use the stable `snapshot` revision and diff by
message position, chunk index, role, and content checksum. Re-uploads preserve
unchanged rows; the published search revision remains `snapshot:<content_hash>`
and commits with the content metadata and projection. Readers accept both the
stable document revision and legacy hash-qualified rows, which convert on the
next upload. Navigation checks the live published revision against the loaded
content in the same SQL statement. During a rolling deploy, older readers may
temporarily miss converted snapshots; older writers remain readable by the new
backend. No migration or client update is required.

Done: `scripts/test.sh backend tests/test_session_search.py` exits 0 using
throwaway PostgreSQL, including row preservation, legacy conversion, rollback,
cancellation, and navigation fencing checks.

All S3 operations, including body reads and sweep listings/deletes, have a
30-second caller deadline including admission. Botocore uses a five-second
connect timeout, ten-second read timeout, and standard retries with two total
attempts. These are [per-attempt settings](https://botocore.amazonaws.com/v1/documentation/api/latest/reference/config.html),
so the async facade also enforces the total deadline. Storage errors return a
sanitized 503 with `Retry-After: 1`. Python cannot cancel a running boto3 thread:
each process admits at most eight operations, and a timed-out operation retains
its slot until the actual work finishes. Waiting callers do not enqueue more
executor work. An upload timeout never publishes its eventual result.

The channels worker runs `SessionSnapshotRetentionWorker` every five minutes
for S3 stores. It lists at most 1,000 objects per run, advances its cursor
across runs, and limits each run to 60 seconds. It collects only well-formed
keys in the new snapshot prefix older than 24 hours. Unreferenced keys enter
`session_snapshot_gc_candidates` and receive a further 24-hour reader grace
from that observation, even if the object was published much earlier. The
expand-only migration leaves existing rows and objects untouched; older code
ignores the table, and a worker with no table skips collection. An empty table
starts discovery and cannot delete anything until the grace expires. Downgrade
only forgets candidates and never deletes stored objects.

At most 1,000 due candidates are processed per run, independently of listing
progress. A fresh database check immediately before each delete preserves all
current Session keys through a primary-key lookup using the Session UUID in
the object key. Malformed UUID keys are never deleted. Shares copy bytes into
`session-share-sources/`, outside this sweep's prefix, so share inventory is
never scanned. The publication deadline prevents old unreferenced attempts
from becoming current again. Database sessions close before storage I/O. The
separate reader grace protects requests that already loaded a key before it
was superseded; S3 reads themselves have a 30-second deadline. Legacy keys are
outside this sweep. Restarts restart the listing cursor safely while retaining
candidate timestamps; repeated deletes are idempotent, including a delete that
succeeded before a database failure. Never apply an expiry lifecycle rule to
the live snapshot prefix. Local file stores are outside this S3 inventory sweep.

Follow-up: inventory collection of event chunks whose object write succeeded
but whose row/receipt publication failed. The existing event-retention worker
collects recorded abandoned/superseded generations, while unrecorded chunk
objects need a separate prefix inventory policy.

Inspect one page without deleting anything, using the configured S3 store and
database:

```bash
cd backend
uv run python -m app.workers.session_snapshots --dry-run
```

Done: output is `snapshot_sweep candidates=<due-unreferenced-count> dry_run=True`;
no candidates are recorded in dry-run mode and no object
keys, credentials, or contents are printed. The existing channels-worker
process installs the periodic sweep automatically; no separate cron is needed.

Verify uploads, deadlines, and collection with disposable PostgreSQL and the
local S3 HTTP fixture:

```bash
scripts/test.sh backend tests/test_session_upload_pool.py tests/test_file_store_s3.py tests/test_session_events.py tests/test_sessions.py
```

Done: blocked writes leave a two-slot pool available to same-Session batches,
runtime manifests, and sync lease refresh; revoked keys and failed writes do
not publish; trickling responses hit the caller deadline; collection preserves
live references, grace periods, pagination limits, and dry runs.

Telegram `getUpdates` already releases authentication before its bounded local
wait, and its proxy releases before provider I/O. SSE authentication, lease,
and visibility queries already own short sessions. Telegram binding-fenced
webhook delivery and command/menu reconciliation still retain their existing
transaction fences across HTTP; those paths need a separate deadline review
without weakening retirement/ownership guarantees.

## Channel provider URLs

Operator-configured Discord and Telegram API base URLs must use HTTPS and a
public hostname or address; the Discord Gateway setting requires WSS. They are
checked without DNS pre-validation; the transport resolves the host when
connecting. Account URL overrides, provider-supplied Gateway Resume URLs and
agent webhook URLs still require DNS validation. URL-validation lookup timeouts
and resolution failures return `503` with `Retry-After: 1`; unsafe URL shapes and
private targets return `400`. Gateway worker failures use its existing reconnect
boundary. See [URL validation](../backend/app/services/url_security.py).

The Telegram `channel_url_validation_ms` request stage measures the synchronous
URL parsing and public-host checks. DNS and connection setup are measured in
`channel_provider_ms`.

The public URL resolver uses `loop.getaddrinfo` with its existing three-second
deadline. Uvicorn's uvloop resolver runs independently of application
`asyncio.to_thread` work, such as S3 I/O and archive processing. The standard
asyncio loop uses the default executor for DNS. Every returned address is
checked before the dial cap, and safe webhook delivery still pins the validated
addresses. See [public HTTP delivery](../backend/app/services/safe_public_http.py).

Done: `scripts/test.sh backend tests/test_channel_provider_http.py tests/test_url_security.py tests/test_safe_public_http.py tests/test_discord_gateway_resource_boundary.py`
exits 0 with passing tests (Docker required).

## Discord Gateway ownership

[`DiscordAdvisorySession`](../backend/app/services/discord_advisory_session.py)
shares one PostgreSQL connection across a role's Gateway locks. The provider
worker owns one instance; ASGI lifespan owns the agent-facing consumer instance
in application state. Tests inject an explicit shared instance. There is no
engine-keyed global cache or per-lease connection. Existing provider account
keys and consumer Account/Link keys remain unchanged. A local ownership table
rejects duplicate keys before PostgreSQL's reentrant lock can admit them.

Claim, unlock, and liveness SQL share a serial gate. Discovery does not claim
keys already held by account tasks. Ordinary account/dispatch queries continue
to use the ordinary pool.

Agent-facing Gateway, Telegram getUpdates, WhatsApp inbox waits and generic
inbox calls with a Link ID subscribe to Account/Link-scoped inbound commit
notifications. Legacy account-only notifications still wake every Link of that
account. New Link payloads missed by an older listener recover through the
unchanged polling fallback. Generic inbox calls without a Link ID still receive
account hints. The socket reader survives notifications and fallback timeouts
so heartbeat frames are not discarded; DB authority and durable receipt/Resume
remain the delivery boundary. See the
[bounded fanout measurement](benchmarks/channel-fanout-20260909.md) for the
reproducible resource limits, results and compatibility contract. The
[Telegram ASGI comparison](benchmarks/telegram-link-fanout-20260909.md) measures
independent authenticated requests with the production 30-second wait cap and
five-second fallback, including interleaved Account/Link strategies.

Synthetic Gateway IDENTIFY reads channel metadata in ordered batches of four.
Startup reads honor Discord and local limiter `Retry-After` responses within
a shared 30-second provider-read deadline, while the socket reader handles
heartbeats and disconnects. An expired deadline closes with code 1013; an
incomplete startup cannot Resume. READY private channels and subsequent guild,
channel, and thread frames retain their order. Message receipts still require
heartbeat/Resume acknowledgement. Verify with
`scripts/test.sh backend tests/test_discord_startup_qualification.py`.

The default liveness interval is one second, with a five-second probe deadline
including serial-gate waiting. Lock SQL also has a five-second deadline. These
are application cancellation deadlines, not guarantees about TCP blackhole or
driver/transport cleanup latency. A failed or uncertain lock operation fences
the session and cancels its owners. One observed retirement task joins owners
and invalidates the connection without waiting for another request or scan.
The account whose unlock failed exits through its original transport exception;
failure retirement does not cancel it again. Normal shutdown cancels owners,
joins them outside the SQL gate, then invalidates the connection. Cleanup uses
`finish_cleanup`, including repeated cancellation. Closing or recovering one's
own active lease is rejected before entering cleanup; lifespan and worker
supervisors own those operations.

Recovery obtains new locks without carrying ownership across sessions. Provider
resume state, consumer LeaseLost/4008 behavior, and durable sequence acknowledgements
remain at their existing protocol boundaries.

Account discovery errors retry with bounded backoff without ending the channel
worker TaskGroup. Account terminal close codes still require a credential or
configuration revision before retrying.

Done: `scripts/test.sh backend tests/test_discord_gateway_resource_boundary.py tests/test_discord_consumer_resource_boundary.py`
starts disposable PostgreSQL and reports passing ownership tests.

## Python type governance

BasedPyright runs from the uv development environment. The owned gate covers
all 185 production modules in standard mode and applies strict mode to 183 of
them. CI also sends every changed `backend/app/**/*.py` file to the fail-closed
exact-path gate. The gate rejects empty, missing, partial, or malformed
analysis rather than treating it as success. Its production-file discovery is
dynamic, so a new `app/**/*.py` module cannot silently fall outside the gate.

The default development and test dependency set intentionally omits Mem0. Type
audits install the locked `[mem0]` optional extra explicitly so BasedPyright can
inspect the adapter's official lazy imports; the optional extra remains the
single dependency authority for that SDK.

Generate the complete non-gating inventory with:

```bash
cd backend
uv run --extra mem0 python scripts/type_governance.py inventory
```

The last recorded Python 3.14 non-gating BasedPyright 1.39.10 inventory is:

| Area | Files | Errors |
| --- | ---: | ---: |
| `app` | 185 | 0 |
| `tests` | 138 | 615 |
| `scripts` | 13 | 2 |
| `alembic` | 65 | 4 |
| **Total** | **401** | **621** |

Warnings and information diagnostics are both zero in every area. This table
records inventory, not accepted debt: no baseline or suppression file is
used. Non-production counts may vary in a host-local environment with a
different interpreter; the production `app` result is the zero-diagnostic
invariant. Every first-party production module is clean in its owned gate.

The strict-equivalent production audit reports 38 diagnostics across one
retained standard-mode adapter and one runtime-observation compatibility
module with byte-frozen symbols; the other 207 production files are
strict-clean. The six reviewed SDK boundary owners have these exact gates:

| SDK boundary | Gate / diagnostics | Locked upstream and first-party normalization |
| --- | --- | --- |
| `core/sentry.py` | strict / 0 | `sentry-sdk==2.68.0`; typed `Event`/`Hint` enter one recursive object boundary, credential-shaped keys are redacted, and no SDK response enters application state. |
| `core/posthog.py` | strict / 0 | `posthog==7.39.2`; typed, content-free captures use deterministic UUIDs and a final property allowlist; SDK delivery never changes business state. |
| `services/composio.py` | strict / 0 | `composio==0.21.1`, `composio-client==1.43.0`, `mcp==2.0.0`; generated request types and exact first-party Pydantic wire models cover every consumed SDK/MCP result, while SDK error families map to sanitized domain failures. |
| `services/file_store_s3.py` | strict / 0 | `boto3==1.43.67`, `botocore==1.43.67`, `boto3-stubs==1.43.67`, `boto3-stubs-full==1.43.67`, and `botocore-stubs==1.43.67`; the all-in-one generated service bundle resolves the complete public `boto3.client` overload while the S3 literal overload returns the generated `S3Client`. The runtime construction call is unchanged, and the adapter validates operation metadata, error payloads, `StreamingBody`, and bytes before returning. |
| `services/memory_provider_mem0.py` | standard / 23 | Optional `mem0ai==2.0.18` publishes no `py.typed`; strict-mode missing-stub and Unknown diagnostics stay localized to the two official lazy import blocks and the six public operation callables. Construction uses the public `MemoryClient` path, each consumed operation is checked for existence and callability, and strict Pydantic wire models validate add/search/list/count/get/update/delete results before domain conversion. The official backend image installs the extra, while source deployments may omit it and retain builtin memory. See the [official export](https://github.com/mem0ai/mem0/blob/v2.0.18/mem0/__init__.py) and [client source](https://github.com/mem0ai/mem0/blob/v2.0.18/mem0/client/main.py). |
| `services/postgres_listener.py` | strict / 0 | `asyncpg==0.31.0`, `asyncpg-stubs==0.31.3`; listener callbacks accept a validated string payload only, and connection/listener failures map to `PostgresListenerError`. |

The five Boto distributions use their latest common public patch, 1.43.67:
[boto3](https://pypi.org/pypi/boto3/1.43.67/json),
[botocore](https://pypi.org/pypi/botocore/1.43.67/json),
[boto3-stubs](https://pypi.org/pypi/boto3-stubs/1.43.67/json),
[boto3-stubs-full](https://pypi.org/pypi/boto3-stubs-full/1.43.67/json), and
[botocore-stubs](https://pypi.org/pypi/botocore-stubs/1.43.67/json).
The generated base stubs declare both public `boto3.client("s3")` and
`Session.client("s3")` as returning `S3Client`. With only the S3 extra,
BasedPyright also sees unresolved return types in the same overload set for
services whose generated packages are absent, so strict mode reports the
member as partially Unknown. The official all-in-one bundle supplies those
generated return types, including its 1.43.67 `mypy_boto3_s3` module. The
standalone [S3 distribution](https://pypi.org/pypi/mypy-boto3-s3/1.43.66/json)
is published separately and currently ends at 1.43.66, while the
application keeps boto3's public default-session construction path unchanged.
The official botocore 1.43.67 and formerly pinned 1.43.62 S3 models have the
same `PutObject`, `GetObject`, `HeadObject`, and `DeleteObject` operation
shapes used by this adapter. Their only transitive shape difference for those
operations is the unused `Expires` field (`string` versus `timestamp`); the
adapter neither sends nor consumes it, so the common-version pin does not
change its Bucket, Key, Body, ContentType, status, or stream contract.

No local SDK stub or mirrored overload is used to hide diagnostics.
`STANDARD_ONLY` contains exactly Mem0, and the owned production exclusion set
is empty. The exception audit pins the remaining per-file strict diagnostic
counts (Mem0 19, runtime-observation compatibility 15), so either added
debt or a typing improvement fails until the exact allowlist is reviewed. The
public `S3ObjectStoreClient` protocol is a first-party storage facade, not a
substitute type for boto: the adapter itself retains the generated official
`S3Client`.

`app/routes/sessions.py` is separately listed in
`RUNTIME_OBSERVATION_COMPATIBILITY_ONLY`. The module owns canonical Clawdi
`/v1` APIs; it is not a legacy or Hosted v1 deployment module. Its 15 strict
diagnostics occur only inside three repository byte-frozen pre-v2
runtime-observation and heartbeat compatibility symbols:

| Frozen symbol | Pinned strict diagnostics |
| --- | --- |
| `_runtime_desired_provider_binding` | 8: `reportMissingTypeArgument` 1, `reportUnknownArgumentType` 4, `reportUnknownParameterType` 1, `reportUnknownVariableType` 2 |
| `_enabled_runtime_names` | 6: `reportMissingTypeArgument` 1, `reportUnknownArgumentType` 1, `reportUnknownMemberType` 1, `reportUnknownParameterType` 1, `reportUnknownVariableType` 2 |
| `_bounded_runtime_observed` | 1: `reportUnknownVariableType` 1 |

BasedPyright strict selection is file-scoped, so the byte freeze prevents an
honest source-level fix for the bare `dict` annotations without changing those
symbols. The exception audit therefore resolves every diagnostic line to its
top-level AST symbol and requires the exact per-symbol rule counts above. A
diagnostic outside those symbols, a rule change, added debt, or stale debt all
fail the gate. No baseline, suppression, adapter stub, or redundant wrapper is
used to hide the remaining compatibility boundary. Hosted v1 product and
deployment infrastructure are outside this repository and are not part of the
exception.

Done: `owned` reports 209 files and `strict` reports 207 files, with every
diagnostic count equal to zero; `exceptions` reports the exact 38-diagnostic
strict debt above; `inventory` reports all four areas above.

## External API import ownership and contracts

`scripts/outbound_api_governance.py` mechanically parses import statements in
all 209 production modules. It requires exact equality for the 27 third-party
import roots and 14 reviewed external/network import families, and confines
SDKs with dynamic or incomplete upstream typing to six first-party boundary
owners. A new or stale root or owner fails until it is explicitly reviewed.
Unreviewed stacks including `requests`, `aiohttp`, `urllib3`,
`urllib.request`, `http.client`, `grpc`, `ftplib`, `imaplib`, `poplib`,
`smtplib`, `telnetlib`, and `xmlrpc.client` are rejected in production code.

This AST check is deliberately only an import and ownership inventory. It does
not resolve receivers, aliases, calls, lexical scopes, or control flow, and it
does not claim to statically interpret arbitrary Python. Those semantic safety
claims instead come from the BasedPyright owned/strict gates above, official
SDK types or pinned official source, typed request construction, runtime
validation of every consumed response, narrow sanitized exception mapping, and
contract tests using real official clients, models, or transports.

Mem0 is the only standard-mode production adapter, and its exact file and
strict diagnostic count are ratcheted by `type_governance.py`; the import
inventory prevents dynamic SDKs from gaining another owner. S3 uses the
strict-clean generated official client/stubs and validates metadata, error
bodies, streams, and returned bytes. Mem0 calls the pinned public
`MemoryClient`, keeps its untyped operation results as `object`, and validates
every consumed result with strict Pydantic wire models. Tests exercise the
official S3 model/pins and the real Mem0 client over an official HTTPX
transport. No scanner-side inferred type, homemade upstream protocol,
suppression, or unchecked provider response is accepted as evidence.

The maintained boundary contracts are:

| Provider / boundary | Typed request boundary | Response normalization and failure mapping |
| --- | --- | --- |
| Clerk JWT/JWKS and Backend API (`core/auth.py`, `routes/clerk_webhooks.py`, `routes/cli_auth.py`) | Typed JWT claims, fixed algorithms/audience/issuer, Clerk API-version headers, and explicit request bodies | `PyJWK` plus `ClerkUserResponse`/`ClerkAuthorityResponse`/JSON adapters; invalid keys, payloads, HTTP, and lifecycle states fail closed through sanitized auth or 502/503 mappings. |
| Codex/Clerk OAuth (`routes/ai_providers.py`, `services/codex_oauth.py`, OAuth attempt/revoke services) | First-party dataclasses, bounded form fields, `JsonObject`, and secret-bearing request fields | Bounded `TypeAdapter` JSON parsing and required token fields; pending/rate-limit/provider/network states map without provider body leakage. Revocation consumes status only. |
| Discord and Telegram REST (`channel_routers/shared.py`, `channel_routers/telegram.py`, `services/channels.py`) | `JsonValue` payloads and provider-specific command/message shapes | Success requires exact `ok`, message/application/command ids, names, and command type where used. Malformed 2xx responses become controlled 502s; rate-limit and provider failures retain established sanitized mappings. Telegram file proxying is an intentional authority-checked opaque byte/status path. |
| Discord Gateway (`services/discord_gateway_worker.py`) | Pinned `websockets==17.0.1` frames are emitted from typed first-party gateway payloads | Every received frame crosses `TypeAdapter[JsonValue]` and exact opcode/sequence validation; protocol/network errors remain inside the reconnect boundary. |
| WhatsApp first-party sidecar (`services/whatsapp_native_transport.py`) | Typed runtime commands and recursively encoded `JsonValue` node payloads | Response JSON is size-bounded and validated into mappings with exact required booleans, ids, events, and runtime status; unavailable/rejected/protocol errors are distinct and redacted. |
| Generic AI provider probes and agent webhooks (`services/ai_provider_connection.py`, `services/channel_webhooks.py`, `services/safe_public_http.py`) | SSRF-pinned public URLs, typed headers, and `JsonValue` request bodies | Bounded bytes plus exact provider-shape JSON validation for probes; webhook delivery intentionally consumes status only. DNS/TLS/connect/timeout/size errors use narrow first-party classes. |
| OpenAI-compatible embeddings and extraction (`services/embedding.py`, `services/memory_extraction.py`) | Official `openai==2.52.0` request models, fixed 768 dimensions, generated chat params, and strict JSON schema | Exactly one finite 768-vector or one non-empty completion is required, then Pydantic validates the extraction domain. Official API exception subclasses map to sanitized 502/503 semantics. |
| Local FastEmbed (`services/embedding.py`) | Locked `fastembed==0.8.0` model name and a single-string batch | The SDK iterable is normalized to exactly 768 finite real floats; malformed vectors and documented model/runtime failures become `EmbeddingUpstreamError`. |
| GitHub Contents/raw downloads (`services/skill_installer.py`) | Parsed owner/repo/ref/path and HTTPS-only GitHub URLs | Strict Pydantic Contents entries, exact raw-host/repo/ref prefix, UTF-8, response and archive size caps; 404 is the only absence fallback and all other failures are sanitized. |
| Composio generated SDK, high-level session API, and MCP (`services/composio.py`) | Generated `AuthConfigCreateParams`/`ConnectedAccountCreateParams`, typed domain arguments, and first-party MCP session data | Every consumed generated model is revalidated by an exact first-party Pydantic wire model; MCP results are revalidated by official MCP models. SDK families map to `ComposioFailure` without leaking secrets/details. |
| S3 (`services/file_store_s3.py`) | Generated `S3Client` operations with typed bucket/key/bytes/content type | Every consumed operation validates 2xx response metadata; `StreamingBody`, error payloads, and body bytes are strict-validated and streams always close. Botocore/client failures become `S3ObjectStoreError` or exact not-found. |
| Mem0 (`services/memory_provider_mem0.py`) | The pinned official `MemoryClient` signatures accept typed messages, filters, metadata, pagination, and ids | Strict Pydantic add/search/list/get/count models require real ids and field types; delete must still return a JSON object even though its contents are status-only. Missing SDK, transient/network, provider, and malformed-response failures map to distinct sanitized first-party errors. |
| PostgreSQL notifications (`services/postgres_listener.py`) | Typed DSN/channel/callback inputs and pinned asyncpg listener signatures | Notification payload must be a string before leaving the adapter; registration/connection/close failures become `PostgresListenerError`. |
| Sentry (`core/sentry.py`) | Typed configuration and official event/hint types | Recursive redaction is applied before SDK delivery; Sentry produces no response consumed by Clawdi domain code. |

Run the executable import inventory and its direct invariant tests with:

```bash
cd backend
uv run python scripts/outbound_api_governance.py
uv run pytest -q tests/test_outbound_api_governance.py
```

Backend tests require a real PostgreSQL database with `pgvector` and `pg_trgm`
available. The pytest fixtures read `DATABASE_URL` and do not create or migrate
the schema for you; the database must already be at this branch's Alembic head.

Long-lived shared test databases rot because other branches migrate or stamp
them differently. The reliable pattern is a throwaway Postgres on a free port:

```bash
POSTGRES_IMAGE="$(<config/postgres-image.txt)"
CID=$(
  docker run --rm -d \
    -e POSTGRES_USER=clawdi \
    -e POSTGRES_PASSWORD=clawdi_test \
    -e POSTGRES_DB=clawdi_test \
    -p 127.0.0.1::5432 \
    "$POSTGRES_IMAGE"
)
cleanup() {
  docker rm -f "$CID" >/dev/null
}
trap cleanup EXIT
until docker exec "$CID" pg_isready -U clawdi -d clawdi_test >/dev/null 2>&1; do
  sleep 1
done
PORT=$(docker port "$CID" 5432/tcp | sed 's/.*://')
export DATABASE_URL="postgresql+asyncpg://clawdi:clawdi_test@127.0.0.1:${PORT}/clawdi_test"

cd backend
uv run python scripts/check_postgres_runtime.py
uv run alembic upgrade head
uv run pytest -q
```

For focused work, keep the same throwaway database and run targeted tests:

```bash
cd backend
uv run pytest tests/test_agent_endpoints.py -q
uv run pytest tests/test_api_version_alias.py -q
uv run pytest tests/test_agent_default_name_migration.py -q
```

## Alembic migrations

Alembic versions live in `backend/alembic/versions/`. The current branch has a
single Alembic head; verify before adding a migration:

```bash
cd backend
uv run alembic heads
```

Conventions:

- Chain new revisions from the current head. Do not create a side head unless
  you are intentionally writing a merge revision.
- Keep `upgrade()` transactional where PostgreSQL allows it. Avoid manual
  commits inside migrations unless the lock profile requires a separate
  migration and the behavior is documented in the migration file.
- Write `downgrade()` deliberately. Reverse schema changes where practical; if
  a data cleanup cannot be perfectly reversed, keep the schema downgrade safe
  and explain the irreversible part in the migration comments.
- Add a focused migration test when a revision performs data backfills, complex
  PostgreSQL DDL, compatibility cleanup, or an irreversible operation. Existing
  migration tests load the migration module, run real Alembic operations through
  `Operations(MigrationContext.configure(...))`, and isolate scratch tables in a
  temporary schema.

## API key issuance

Users cannot create personal API keys. `POST /v1/auth/keys` and its
`/api/auth/keys` alias always return 410, with no request-body validation or
key issuance:

```json
{"detail":"API keys can no longer be created. Run `clawdi auth login` (use `--no-open` on a server). Existing keys keep working until revoked."}
```

CLI login uses Clerk OAuth Device Authorization Grant, including on servers
with `clawdi auth login --no-open`. `--manual` only pastes an existing key.
Settings → API Keys lists and revokes existing keys; it has no creation UI.
Existing keys retain their permissions and expiry behavior.

Dashboard-authenticated `GET /v1/auth/keys` returns an array of metadata:
`id`, `label`, `key_prefix`, `created_at`, nullable `last_used_at`, `expires_at`,
`revoked_at`, and nullable `scopes`. It never returns `raw_key` or `key_hash`.
`scopes: null` means full access for a legacy/internal key. Managed keys and
revoked keys are hidden. `DELETE /v1/auth/keys/{key_id}` returns
`{"status":"revoked"}`; it soft-revokes owned, unmanaged keys. List and revoke
retain their `/api` aliases and dashboard authentication gate.

Internal issuers use the admin route or the Hosted/platform contracts.
`POST /v1/admin/auth/keys` permits optional `expires_in_days` from 1 through 365;
omitted expiry/scopes retain non-expiring/full-access issuance, and audit
details include `has_expiry`. Internal creation returns `ApiKeyCreated`, the
same metadata as the list plus `raw_key` (once only).

The retired CLI `/cli/auth/device`, `/poll`, `/lookup`, `/approve`, and `/deny`
routes are not registered under either `/v1` or `/api`; requests return 404.
CLI login uses Clerk OAuth device authorization. The backend exposes only
`/v1/cli/auth/oauth/config` and `/oauth/revoke` for that flow.
See [API compatibility](api-compatibility.md#personal-key-issuance-exception).

Done: `scripts/test.sh backend tests/test_auth_keys.py tests/test_cli_oauth_auth.py tests/test_admin_endpoints.py`
exits 0 against the runner's throwaway database.

## Credential-kind request metrics

`clawdi_backend_authenticated_requests_total` counts successful authentications
once at the auth dependency boundary, including requests subsequently rejected
by route authorization. Invalid/expired credentials are not counted. Its only
labels are `kind` and `surface`; they never contain keys, IDs, or user data.

- `kind`: `personal_api_key`, `env_api_key`, `managed_legacy_key`, `runtime_key`,
  `clerk_oauth_cli`, `clerk_session`, `dev_bypass`, `mcp_bridge_token`,
  `platform_workload`, `admin_key`.
- `surface`: `user`, `mcp_bridge`, `admin`, `platform`, `v2_runtime`.

Admin compatibility fallback is counted on its platform/runtime surface rather
than as an admin-route request. OAuth token exchange and capability/share links
are excluded. The existing Prometheus multiprocess registry aggregates workers.
Counters reset with the multiprocess directory on deployment; compare readings
from the same running instance for deltas.

Session content SSE revalidation does not increment this request counter;
the initial auth dependency records the request once. Counter failures are
logged without rejecting authentication.

Set `METRICS_BEARER_TOKEN` in deployment configuration before exposing these
counts, and update any scrapers to send the token. The existing auth code rejects
missing/incorrect tokens with 401 when configured. To inspect a local backend
whose token is already available in the shell:

```bash
curl -fsS -H "Authorization: Bearer ${METRICS_BEARER_TOKEN}" http://localhost:8000/metrics \
  | rg '^clawdi_backend_authenticated_requests_total'
```

Done: `scripts/test.sh backend tests/test_metrics.py` verifies bearer protection,
fixed labels, and aggregation across processes.

## Session token origin

Clerk session tokens carry the web origin they were issued for in `azp`
([Clerk contract](https://clerk.com/docs/guides/sessions/manual-jwt-verification)).
After the signature check, `services/clerk_authorized_party.py` compares it with
`CLERK_AUTHORIZED_PARTIES`, or with `WEB_ORIGIN` when that list is unset.

| Outcome | Meaning | `report` (default) | `enforce` |
| --- | --- | --- | --- |
| `allowed` | Origin is in the list | accepted | accepted |
| `missing` | No `azp`, as in native apps | accepted | accepted |
| `unknown` | Any other value | accepted | 401 |

`clawdi_backend_clerk_session_origin_checks_total{outcome}` counts every
verification, including session SSE revalidation, so it can exceed the request
count. Each process also logs an unknown origin once per five minutes, at most
20 distinct origins per window, as `Clerk session token has an unknown origin`.

Before setting `CLERK_AUTHORIZED_PARTY_MODE=enforce`, check that no logged origin
belongs to a real client, or add it to the list. Set the mode back to `report` and
restart to undo. CLI OAuth tokens keep their own `authorized_parties` setting;
API keys are not affected.

Done: `scripts/test.sh backend tests/test_clerk_authorized_party.py` exits 0.

## Generated API client

`packages/shared/src/api/api.generated.ts` is generated from FastAPI OpenAPI.
Never hand-edit it.

When backend request or response schemas change:

```bash
# Terminal 1
cd backend
pdm dev

# Terminal 2, from repo root
bun run generate-api
cd backend
uv run python scripts/check_generated_api.py
```

`scripts/check_generated_api.py` imports the FastAPI app, generates a temporary
OpenAPI TypeScript client through the repo's pinned
`scripts/openapi-typescript.sh` wrapper, and diffs it against the committed
file. The wrapper keeps `openapi-typescript` on a compatible TypeScript 5 peer
while the workspace can use the newer TypeScript compiler. Commit generated
updates together with the backend schema change so both web and CLI callers see
the same types.

## Local database inspection

If Alembic cannot locate a revision on the persistent dev database, the Docker
volume was likely stamped by another branch; reset it with
`docker compose down -v`, then restart Postgres and rerun `pdm migrate`.

For the default dev database:

```bash
psql postgresql://clawdi:clawdi_dev@localhost:5433/clawdi
```

That command requires the `psql` client on your host. If it is not installed,
use the repo's compose service instead:

```bash
docker compose exec postgres psql -U clawdi -d clawdi
```

For a custom async SQLAlchemy URL, strip the `+asyncpg` driver when invoking
`psql`:

```bash
psql "${DATABASE_URL/+asyncpg/}"
```

Useful tables while debugging local setup, sync, auth, and session uploads:

```sql
select id, clerk_id, email, skills_revision, created_at
from users
order by created_at desc
limit 10;

select id, user_id, machine_name, agent_type,
       registration_key is null as explicit_identity,
       default_project_id, last_seen_at
from agent_environments
order by created_at desc
limit 10;

select id, user_id, environment_id, key_prefix, label,
       scopes, revoked_at, last_used_at
from api_keys
order by created_at desc
limit 10;

select id, user_id, environment_id, local_session_id,
       project_path, status, last_activity_at, updated_at
from sessions
order by updated_at desc
limit 10;
```

## Local admin API

Deployment control routes use `get_control_session`, not the ordinary request
pool: Agent registration/deletion, credentials and principal suspension,
deployment-managed providers, platform token issuance/authentication and
mutations, and internal runtime observation/recovery, including their aliases.
Settings and all channel management (including WhatsApp pairing, command sync,
and deletion) use the ordinary pool. Their external provider calls may retain
transactions needed for atomic ownership and lifecycle transitions; an admin
credential does not entitle them to the deployment reserve. The repeatable-read
observation dependency uses the same control pool. Credential and scope
checks remain mandatory; a URL prefix or client-supplied header never selects
the pool for an ordinary route. Platform credentials must be read from this
pool to authenticate even while ordinary traffic is saturated.

Successful workload authentication rolls back its SELECT-only transaction before
returning. This releases the single control connection before drift-summary or
observation reads open their separate RR session on that same pool.

Each API process reserves one control transaction connection and one separate
control runtime-source snapshot connection, both without overflow. A source
read holds its authorization transaction while opening a consistent snapshot;
separate pools prevent nested checkout deadlocks between concurrent callers.
Both use the ordinary pool's timeout, metrics, and cancellation-safe cleanup.
Ordinary runtime manifests acquire a complete pair of ordinary connections
before authentication: one for the unchanged authority transaction, one for
read-only RR snapshots. Pair admission is serialized within the ordinary pool
timeout, while the two checkouts in that pair overlap connection setup and
pre-ping I/O. A bounded task group cancels and joins unfinished checkouts on
failure or cancellation; existing cleanup returns all reserved connections.
Renders run concurrently. Connections stay reserved across commits and repairs,
so no manifest can hold auth while competing for a second checkout.
The shared ten-slot web pool supports five concurrent manifests and retains
connections after bursts (pool size 10, overflow 0). Connections remain lazy. The pool remains fully available to other traffic when manifests are
idle. Neither control slot is borrowed. Signed Project Skill downloads retain only immutable
file metadata and close their read-only lookup before object storage I/O.
JWT signature/JWKS verification precedes pair acquisition; principal authority
is still resolved under the original transaction locks afterwards.
Only control transactions additionally set a code-owned 5s `lock_timeout` per
lock acquisition. PostgreSQL SQLSTATE `55P03` becomes a sanitized 503 with
`Retry-After: 1`, counted by `clawdi_backend_db_control_lock_timeouts_total`,
not the pool-timeout counter. Ordinary and read-only snapshot pools do not
inherit this lock timeout.
It isolates pool starvation, not PostgreSQL row locks, CPU saturation, or
excessive internal-control traffic. See the [release budget](runbooks/release.md).
SSE auth/visibility/lease queries and Telegram long polls release their query
connections between waits. OAuth CLI authentication releases its read-only
setting lookup before waiting on Clerk JWKS. Discord's session advisory lock
must retain its ordinary connection for the consumer lifetime; releasing it would permit
duplicate consumers. Delivery transactions that fence authority across sends
also retain their locks deliberately.

Telegram long polls immediately fetch another page after consuming acknowledged
or filtered updates. Each page commits before the next scan, releasing its
Binding locks. The request deadline bounds repeated scans, and cancellation
remains observable between pages. A zero-timeout request still scans one page.

All three runtime engines use the asyncpg dialect in
`backend/app/core/asyncpg_dialect.py`. It shields only driver termination from
[AnyIO level cancellation](https://github.com/agronholm/anyio/blob/4.14.2/docs/cancellation.rst).
In [SQLAlchemy 2.0.52](https://github.com/sqlalchemy/sqlalchemy/blob/rel_2_0_52/lib/sqlalchemy/pool/base.py),
cancellation during pre-ping precedes session ownership; another cancellation
during termination can interrupt `_checkin_failed()` before pool return.
Session close cannot recover that unowned connection. The dialect preserves
query cancellation and upstream graceful-close timeout/force-close behavior;
the existing session and reserved-connection cleanup remains necessary.

Pool timeout handling distinguishes HTTP from WebSocket: HTTP returns 503
with `Retry-After: 1`; WebSocket sends `websocket.close` (1013 after acceptance,
handshake rejection before acceptance). This follows the pinned
[SQLAlchemy 2.0.52 pool](https://github.com/sqlalchemy/sqlalchemy/blob/rel_2_0_52/lib/sqlalchemy/pool/impl.py),
[Starlette 1.6.0 exception handling](https://github.com/Kludex/starlette/blob/1.6.0/starlette/_exception_handler.py),
and [Uvicorn 0.52.4 WebSocket transport](https://github.com/Kludex/uvicorn/blob/0.52.4/uvicorn/protocols/websockets/websockets_sansio_impl.py)
contracts. A close before acceptance rejects the HTTP upgrade with 403; no
WebSocket close frame can be delivered before the upgrade.

```bash
scripts/test.sh backend tests/test_runtime_manifest_pool.py tests/test_platform_workload_oauth.py tests/test_smoke.py
scripts/test.sh backend tests/test_database_session_cleanup.py
```

Done: slow admin provider I/O and real PostgreSQL pool contention leave
deployment control and concurrent nested snapshots usable, both
WebSocket timeout paths close without HTTP ASGI messages, synchronized manifests
complete without nested pool starvation, and the command exits 0.
Cancelled pre-ping and running-query tests return connections before GC,
preserve cancellation, and allow the next checkout without pool warnings.

Admin endpoints are disabled by default. The local setup and key-minting flow is
in [`AGENTS.md`](../AGENTS.md#local-end-to-end). To exercise admin endpoints
locally, set `ADMIN_API_KEY` in `backend/.env` to your own local-only random
value and restart `pdm dev`. Do not commit or share that value.

The backend reads that value as `settings.admin_api_key`; requests must send it
in the `X-Admin-Key` header. Empty configuration returns `503`, and an
incorrect header returns `401`.

Use `/v1/admin/auth/keys` to mint local CLI keys for the dev-auth dashboard
user. The canonical command is in the local-stack runbook.

Register an explicit local agent identity through the agent-first admin route:

```bash
export AGENT_ID=$(python3 -c 'import uuid; print(uuid.uuid4())')
curl -sS -X POST http://localhost:8000/v1/admin/agents \
  -H "X-Admin-Key: ${ADMIN_API_KEY}" \
  -H "Content-Type: application/json" \
  -d "{
    \"target_clerk_id\":\"dev_browser\",
    \"agent_id\":\"${AGENT_ID}\",
    \"machine_id\":\"local-debug\",
    \"machine_name\":\"Local Debug\",
    \"agent_type\":\"codex\",
    \"agent_version\":\"dev\",
    \"os_name\":\"linux\"
  }"
```

Use `/v1/admin/agents` for new local debugging. `/v1/admin/environments`
remains a compatibility alias, but admin routes are hidden from the public
OpenAPI schema.

### Workload scope operations

Inspect `GET /v1/admin/platform/workload-clients/{client_id}/provider-environment-verifier`
with `X-Admin-Key` to obtain the current authority revision. Generic scope updates
use `PUT /v1/admin/platform/workload-clients/{client_id}/scopes` with the same
header and `{expected_revision, scopes, reason}`. Send the complete nonempty,
unique approved scope set. A real change requires the current revision and an
active client; a stale revision returns 409. A retry with the current scope set
returns 200 and its current revision even if the supplied revision is stale,
without creating another scope-change audit event.

Generic updates must preserve `platform:provider-environment:repair` exactly.
Adding or removing it returns 409; use the dedicated verifier grant/revoke flow
described in [AI Providers](ai-providers.md#restoring-a-corrupted-credential-environment).

Revocation takes effect at the next request authentication, without waiting for
the token's 300-second expiry. **Every already-issued token carrying a removed
scope is rejected**, including when it requests a route that only requires
another scope still granted to the client. Issue tokens with the remaining scopes
for subsequent calls. Additive grants preserve existing tokens whose scopes
remain authorized. This behavior comes from the per-request grant check in
[`platform_workload_auth.py`](../backend/app/services/platform_workload_auth.py).

With the Docker test runner available, verify these contracts:

```bash
scripts/test.sh backend tests/test_platform_workload_oauth.py -k 'scopes or scope_changes or single_control_slot'
```

Done: scope protection, retry, revocation, and real single-connection-pool reads
pass, and the command exits 0.

Global runtime configuration uses the registered `app_settings` surface. The
first setting, `clerk_cli_oauth`, is one atomic JSON value; there are no
per-user overrides or environment fallbacks. List/read/update it with the
existing admin key:

```bash
curl -sS -X PUT http://localhost:8000/v1/admin/settings/clerk_cli_oauth \
  -H "X-Admin-Key: ${ADMIN_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"value":{"enabled":true,"schema_version":1,"issuer":"https://clerk.example","client_id":"client_cli","application_id":"oauthapp_cli","audience":"clawdi-cloud-api","authorized_parties":["https://accounts.example"]}}'
```

Done: the command returns HTTP 200 JSON containing
`"key":"clerk_cli_oauth"` and the canonicalized whole value.

The CLI OAuth `redirect_uri` retirement is complete: revision `c4a8e2d6f913`
removed stored callbacks after the tolerant model shipped, and the current
strict model rejects that field. The cleanup preserves other settings and is
idempotent; downgrade cannot reconstruct the removed callback.

Done: `scripts/test.sh backend tests/test_cli_oauth_redirect_uri_migration.py tests/test_cli_oauth_auth.py tests/test_app_settings.py`
passes against the isolated PostgreSQL runner.

The value is strictly validated and canonicalized before the setting and its
control-plane audit event commit together. JWT signatures are verified against
`CLERK_JWT_ISSUER/.well-known/jwks.json` by default. Self-hosters can set
`CLERK_PEM_PUBLIC_KEY` as a supported networkless override; it accepts a
verbatim, escaped-newline, or base64-encoded PEM. `CLERK_SECRET_KEY` remains the
server-only key used to revoke a refresh grant. Never include either secret in
the setting. Empty `audience` and `authorized_parties` values disable binding
for those optional token claims.

## Logs in development

Backend logs go to the terminal running `pdm dev`; there is no repo-managed log
file in local development. Uvicorn prints reload and access output, and the app
uses Python `logging` with `logging.basicConfig(level=logging.INFO)` in
`app/main.py`.

`RequestTimingMiddleware` adds `X-Process-Time-Ms` to HTTP responses. Requests
at or above `SLOW_REQUEST_LOG_MS` log as `request_slow`; 5xx responses log as
`request_error`, and uncaught exceptions log as `request_failed`. Successful
canonical `/v1/sync/events` and compatibility `/api/sync/events` SSE streams are
excluded from slow-request warnings because their duration is connection lifetime.

## Channel queue retention

The channels worker drains retention hourly in independently committed batches.
`CHANNEL_MESSAGE_CLEANUP_BATCH_SIZE` bounds each record kind per transaction and
`CHANNEL_MESSAGE_CLEANUP_MAX_BATCHES` bounds one run. PostgreSQL row locks with
`SKIP LOCKED` let overlapping cleaners divide eligible rows without deleting
pending work or waiting on one another.

Retention ownership is deliberately narrow:

| State | Retention rule |
| --- | --- |
| Accounts, links, secrets, bindings, aliases, credentials | Durable product and authorization state; owner lifecycle controls deletion. |
| Messages and deliveries | Bound pending inbox and pending outbox rows are durable and are never time-pruned. Delivered inbound, terminal Telegram/Discord outbound, and old unbound inbound rows use the configured message horizons; delivery rows cascade with their message. |
| Debug events | Telegram/Discord operational history uses the delivered-message horizon. |
| Pair codes | Claimed/revoked codes and long-expired pending codes use the short unbound-message horizon (24 hours by default). Live codes are preserved. |
| Agent references | Active Telegram file/message authorization stays durable. Discord interaction-token references expire after 20 minutes; references without an active link otherwise use the delivered-message horizon. |
| Scheduled messages | Durable pending product work; the generic retention worker does not delete it. |

Telegram documents that upstream updates are not kept longer than 24 hours,
but Clawdi does not silently apply that limit to the shared bound inbox. Discord
does not have the same coordinated drop contract, and the current schema has no
terminal drop outcome. Instead, the worker exports provider-specific pending
age/count metrics and logs a warning after
`CHANNEL_MESSAGE_STUCK_PENDING_HOURS` (24 hours by default). Alert when
`msg_router_channel_queue_stuck_pending` is non-zero or when
`msg_router_channel_retention_budget_exhaustions_total` increases. The worker's
existing `/health` readiness contract is unchanged; its process-local `/metrics`
surface exposes these gauges and counters.

Queue gauges include only currently deliverable authority: the Account, Link,
and Binding must be active, unarchived, and identity-consistent. Historical rows
under retired authority do not create false stuck alerts. Account-scoped pending
outbound rows remain visible when they do not require a Link.

Message text and non-secret provider JSON are not scrubbed ahead of row
retention. Text is active channel activity history, pending Telegram replay
needs the provider payload, and Telegram/Discord tutorial cooldowns read
delivered payload markers. The narrow exception is Discord interaction
credentials: Discord documents a 15-minute token lifetime, so after a five-minute
safety margin the worker deletes the corresponding Agent references and removes
only the root interaction `token` or `INTERACTION_CREATE` `d.token` field. The
remaining message/content/context and dedupe tombstone stay intact, including
for pending rows. The hourly worker removes eligible secrets on its next sweep;
`msg_router_channel_retention_secret_scrubs_total` records completed scrubs and
the retention-budget metric exposes a backlog that outlives the per-run bound.

Retention selects use dedicated partial/composite indexes for their fixed
provider/state predicates and oldest-first columns. The indexes are created
concurrently so migration does not block live channel writes.

Protocol references:

- [Telegram `getUpdates`](https://core.telegram.org/bots/api#getupdates)
- [Discord interaction responses](https://docs.discord.com/developers/interactions/receiving-and-responding)
- [PostgreSQL locking clause](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE)
- [SQLAlchemy `with_for_update`](https://docs.sqlalchemy.org/en/20/core/selectable.html#sqlalchemy.sql.expression.Select.with_for_update)

The channels-worker role is non-proxied. Port 8000 is the worker process-local
health/metrics listener, not an externally routed API endpoint. When running
that process directly, or from inside its container/network namespace,
`curl -fsS -H "Authorization: Bearer $METRICS_BEARER_TOKEN" http://127.0.0.1:8000/metrics | rg 'msg_router_channel_(queue|retention)'`
prints the queue and retention metric families.

## SSE cancellation ownership

The application middleware is plain ASGI. Uvicorn 0.52.4 advertises ASGI 2.3,
so Starlette 1.6.0's `StreamingResponse` still owns an internal AnyIO task group.
On `/v1/sync/events` disconnect, the stream cancels its visibility/lease tasks.
Awaiting their `asyncio.gather()` directly lets repeated cancellation of the
stream cancel those children again, including during SQLAlchemy termination.
An AnyIO shield inside the child cannot stop cancellation forwarded by gather.
The stream now cancels each child once and uses the existing owned-cleanup
helper to collect it before propagating cancellation or a child failure. The
same helper owns lease deletion, replacing its separate cancellation-drain loop.
Failure inspection runs inside the owned collection operation. If parent
cancellation arrives during collection, cancellation remains primary and the
first real child failure is logged and chained as its cause. Without parent
cancellation, that failure propagates after all siblings finish. Returning an
exception object as a task result is not treated as raising it.

```bash
scripts/test.sh backend tests/test_sync_events.py -k 'real_sse_disconnect or stream_cancellation'
```

Done: real API-key authentication and the full application middleware run with
ASGI 2.3, without a synthetic `BaseHTTPMiddleware`. Disconnect and repeated
request cancellation at pre-ping/query time leave the database child with one
cancellation request. The server query and its locks are gone before the test
releases the blocking table lock; the lease is deleted, the local slot is
returned, and no request-owned tasks survive. This reproduces a real route
mechanism, not the proven causal ordering of a historical production incident.

The revocation waiter lives for the stream lifetime; completed event tasks do
not need shielded collection on every record. Pending event waits still use
owned cleanup on heartbeat timeout, and both waiters are collected on exit.
Two explicit `aclosing` boundaries are necessary: the SSE response owns `gen()`
during sends, and `gen()` owns `_stream()` across its yields. Starlette 1.6.0's
`stream_response()` does not close an iterator when `send()` fails or is
cancelled while blocked. The route-local response subclass wraps that method
without changing Starlette's ASGI-version or disconnect handling.

The response and a started generator share once-only admission cleanup. If
header sending fails before the generator is first iterated, its `aclose()`
cannot execute a `finally` block; response cleanup still removes the broker and
refresh registrations and releases the database lease through owned cleanup.
The real ASGI regression verifies header failure, cancellation during header
backpressure, peer disconnect, body failure and exhaustion, with exactly one
lease release and no remaining registrations or child tasks. Admission still
rejects with HTTP 429 before successful SSE headers are sent.

MCP's outbound transport also has AnyIO scopes, but its transport bodies do not
execute Clawdi database queries. `tools/list` loads in a separate cached task;
`tools/call` exits its transport context before request-dependency cleanup.
The MCP dependency session is lazy and its close already has owned cleanup.
No MCP-specific cancellation change is justified by the inspected lifecycle.

### SSE scheduling microbenchmark

Against merged baseline `ccf7be8d1ab59645d8964859d6cc9ef569b08ca9`, the
imported final `_stream` was measured in Docker (2 CPU limit, 3 GiB), Python
3.14.7, AnyIO 4.14.2, Starlette 1.6.0 and uvloop 0.22.1. Seven alternating
10,000-record batches followed a 1,000-record warmup. Each record was queued
immediately before consumption; the request receive callable blocked. CPU
uses `process_time_ns`, with tracing disabled; allocation instrumentation ran
separately. Each batch includes explicit generator close.

| Per-stream measurement | Baseline | Final |
| --- | ---: | ---: |
| asyncio median CPU, microseconds/record | 134.16 | 82.56 |
| uvloop median CPU, microseconds/record | 85.95 | 48.97 |
| Tasks created per 10,000 records, either loop | 30,000 | 10,002 |
| asyncio traced peak bytes | 17,390 | 15,710 |
| uvloop traced peak bytes | 16,883 | 15,398 |

These are scheduling/serialization microbenchmarks, **not end-to-end throughput**
or total allocation counts. They exclude database queries, sockets and send
backpressure. Idle 25-second heartbeats offer negligible CPU savings.

To reproduce the CPU comparison, export the baseline with
`git show ccf7be8d1ab59645d8964859d6cc9ef569b08ca9:backend/app/routes/sync.py`
and mount it read-only as `/baseline-sync.py` in a disposable Docker backend
environment with the locked dependencies. Run from its `backend/` directory:

```bash
uv run python - <<'PY'
from __future__ import annotations

import ast
import asyncio
import statistics
import time
from pathlib import Path
import uvloop
from starlette.requests import Request
from app.routes import sync

tree = ast.parse(Path('/baseline-sync.py').read_text())
node = next(n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name == '_stream')
namespace = dict(vars(sync))
exec(compile(ast.Module(body=[node], type_ignores=[]), '<baseline>', 'exec'), namespace)
variants = {'baseline': namespace['_stream'], 'final': sync._stream}

async def batch(fn, count):
    async def receive():
        await asyncio.Event().wait()
    queue = asyncio.Queue(maxsize=64)
    stream = fn(queue, Request({'type': 'http'}, receive), asyncio.Event())
    await anext(stream)
    try:
        for _ in range(count):
            queue.put_nowait({'type': 'runtime_manifest_changed', 'environment_id': 'test'})
            await anext(stream)
    finally:
        await stream.aclose()

async def measure():
    samples = {name: [] for name in variants}
    for fn in variants.values():
        await batch(fn, 1000)
    for repetition in range(7):
        order = list(variants) if repetition % 2 == 0 else list(reversed(variants))
        for name in order:
            started = time.process_time_ns()
            await batch(variants[name], 10000)
            samples[name].append((time.process_time_ns() - started) / 10000 / 1000)
    print(type(asyncio.get_running_loop()).__name__,
          {name: statistics.median(values) for name, values in samples.items()})

for factory in (asyncio.new_event_loop, uvloop.new_event_loop):
    with asyncio.Runner(loop_factory=factory) as runner:
        runner.run(measure())
PY
```

Done: both event loops print baseline/final median CPU microseconds per record.
Absolute times depend on the host. To reproduce task counts, count creations
with a loop task factory during a separate batch; use `tracemalloc` in that
separate pass for peak live traced memory rather than timing traced execution.

### Remaining stalled-network requirement

This route fix is **not** a finite-cleanup guarantee under a network partition.
The pinned asyncpg 0.31.0 `Protocol.close()` waits for `cancel_sent_waiter` and
`cancel_waiter` before applying the supplied timeout and before entering its
transport-abort `finally`. A caller timeout cannot safely repair that lifecycle
using the current public API alone. `Connection.terminate()` also considers a
protocol already in closing state closed. SQLAlchemy 2.0.52's pool bookkeeping
can separately be interrupted even by a first cancellation arriving during
an already-running invalidation.
No private driver/pool patch or runtime fork is installed here.

```bash
scripts/test.sh backend tests/test_asyncpg_close_timeout.py --runxfail
```

Done: the isolated TCP proxy stalls both the original stream and cancellation
channel. On the pinned driver this intentionally fails because a 50 ms close
is still pending at 500 ms. The test restores the network, drains both tasks,
and checks server exit before releasing its resources. Normal test runs mark
this exact upstream contract as a strict expected failure; setup and cleanup
errors are not accepted as that failure.

A complete finite-local-cleanup solution requires a reviewed upstream driver
change that covers cancellation acknowledgement with the close deadline and
aborts the transport on every exit from that phase. The shielded lease-release
operation also needs an explicit operation budget with its existing TTL fallback
once cancellation can actually finish locally. Pool `finally` bookkeeping alone
does not close an orphaned driver task or transport. These changes must be reviewed
and tested upstream before being relied on in the application.

Source contracts:

- [Starlette 1.6.0 StreamingResponse](https://github.com/Kludex/starlette/blob/1.6.0/starlette/responses.py)
- [Uvicorn 0.52.4 ASGI scope](https://github.com/Kludex/uvicorn/blob/0.52.4/uvicorn/protocols/http/httptools_impl.py)
- [asyncpg 0.31.0 protocol close](https://github.com/MagicStack/asyncpg/blob/v0.31.0/asyncpg/protocol/protocol.pyx)
- [asyncpg 0.31.0 connection close/terminate](https://github.com/MagicStack/asyncpg/blob/v0.31.0/asyncpg/connection.py)
- [SQLAlchemy 2.0.52 pool invalidation](https://github.com/sqlalchemy/sqlalchemy/blob/rel_2_0_52/lib/sqlalchemy/pool/base.py)

Psycopg 3.3.5 is not an automatic substitute: its bounded cancel attempt is
followed by another wait on the original operation in
[`AsyncConnection.wait()`](https://github.com/psycopg/psycopg/blob/3.3.5/psycopg/psycopg/connection_async.py).
No driver migration is included without an independently verified ownership and
network-stall contract.

## Request stage attribution

```bash
scripts/test.sh backend tests/test_request_timing.py tests/test_request_stage_routes.py
```

Done: timing contracts pass with real PostgreSQL/API-key authentication and
local storage for snapshot uploads; connector attribution tests explicitly mock
authentication and the route-facing adapter calls.

Slow/error request logs reuse the fixed, request-local `request_stage` fields:

- `pre_handler_ms`: timing middleware entry to handler entry, including body
  arrival, multipart parsing, authentication and dependencies. It is not pure
  authentication or time before ASGI entry; rejected dependencies never reach
  the marker.
- `upload_lookup_lock_ms`, `upload_spooled_read_ms`, `upload_analysis_ms`,
  `upload_storage_ms`, `upload_index_ms`, `upload_commit_ms`: snapshot upload
  lookup/fencing/row locks, already-parsed file reads, analysis, FileStore put,
  search replacement and commit respectively. Index timing includes its SQL
  and any autoflush; commit is the remaining transaction commit operation.
- `connector_route_fetch_ms`: connected-list, available-catalog or single-item
  adapter call, including cache/lock waits, SDK pagination, normalization and
  any extra detail/auth-config calls. This is not vendor HTTP time.
  `connector_invalidation_ms` covers connected-list MCP session invalidation;
  `connector_response_build_ms` covers route response model construction,
  excluding FastAPI wire serialization. Single-item models are built in fetch.

Stages record elapsed wall time even when their block raises. Unreached stages
are absent, not zero. They do not sum to end-to-end latency: middleware outside
the timer, response serialization/sending and dependency cleanup are not all
attributed. Existing slow/error-only logging, credential redaction and expected
long-poll suppression remain in effect. Instrumentation establishes attribution,
not a performance gain.

## Product analytics and operational metrics

Cloud, Hosted and web are producers for **one PostHog project**. Cloud follows
Hosted's canonical `docs/v2/2026-08-29-posthog-event-registry.md`: snake_case
`object_action` events, shared Clerk `distinct_id`, bounded properties and no
PII, tokens, content, paths or free-text errors. Configure the same
`POSTHOG_API_KEY` and `POSTHOG_HOST` as Hosted; an unset key is a no-op. Cloud
uses the official Python SDK pinned in `backend/uv.lock` (`7.39.2`). The release
workflow always writes `POSTHOG_API_KEY` to Kamal's backend secrets, including
an empty value (capture disabled); a nonempty value must be a safe `phc_` project
token. Use Hosted's project token, not a personal API key. No new
analytics store, pipeline or Cloud admin analytics API is introduced.

| Metric / prior gap | Existing component extended |
| --- | --- |
| Connected activation and successful feature mutations | Cloud `core/posthog.py`, committed route/service producers. |
| Human activity, feature views and acquisition | Existing web `hosted/posthog.ts` SDK pageviews and identity bridge; no parallel view events. |
| CLI traffic | Existing server `authenticated_requests_total{kind="clerk_oauth_cli"}` and HTTP RED; the CLI has no analytics producer. |
| Request latency/errors and degraded connector authentication | Existing `services/metrics.py`, request timing middleware and connector failure mapping. |
| Cohorts, funnels and product aggregates | Existing PostHog insights; Hosted owns deployment, provisioning and revenue reporting. |

Cloud never labels lazy local user creation as signup: Hosted's verified Clerk
creation time owns `signed_up_at`. Connected registration is distinct from
Hosted deployment. Human engagement uses identified browser/desktop `$pageview`
activity by bounded `feature`, not daemon polling or AI traffic. The web SDK
owns history-change pageviews; pageleave is disabled because time-on-page is
unused. It does not use DOM autocapture or session recording. A browser left
open without navigation does not produce a
new daily activity event.

Cloud events have `source=cloud` and integer `schema_version=1`. Business
mutations stage capture on their owning transaction: commit enqueues, rollback
discards, and nested savepoint commits wait for their parent. Event UUIDs and
`$insert_id` bind the event name, Clerk subject and stable business key/revision.
Capture is best effort; a crash or full SDK queue can lose an event.

[PostHog event deduplication](https://posthog.com/docs/data/events#event-deduplication)
requires the same **UUID, event name, timestamp and distinct ID**, and occurs
eventually during storage merges. A repeated `$insert_id` alone is insufficient.
Connector credentials success normalizes the provider's timezone-aware
`created_at` to UTC. List reads and polling never capture. Missing, invalid or
timezone-less timestamps skip capture. With analytics enabled, credentials
success reuses `get_owned_account`
for this metadata; a read failure skips telemetry without changing the success
response. Duplicate records can remain visible before PostHog merges them.

| Event | Trigger | Properties (types) | Owner |
| --- | --- | --- | --- |
| `user_enrolled` | First committed Cloud user mirror, not Clerk signup | common properties only | Cloud auth |
| `agent_connected` | First positive Connected registration evidence; excludes Hosted identities | common properties only | Cloud agents |
| `session_synced` | First successful content sync per new Session, after commit | `protocol: snapshot-v1\|events-v1`, `session_id: opaque UUID`, optional `agent_id: opaque UUID`, `has_messages: bool\|null`, `message_count: int\|null` | Cloud sessions |
| `project_created` | Committed user-created Project | `feature: projects` | Cloud projects |
| `skill_saved` | Committed new/changed skill revision; unchanged replays skipped | `feature: skills` | Cloud skills |
| `vault_created` | Committed new Vault | `feature: vault` | Cloud vault |
| `channel_connected` | Committed new bot-agent link | `feature: channels` | Cloud channels |
| `share_created` | Committed Project or Session share | `feature: sharing`, `resource_type: project\|session` | Cloud sharing |
| `invitation_created`, `invitation_accepted` | Committed invitation creation / acceptance | `feature: sharing` | Cloud sharing |
| `connector_connection_started` | Provider successfully creates an OAuth attempt | `feature: connectors` | Cloud connectors |
| `connector_connected` | Successful credentials mutation with a stable provider creation timestamp | `feature: connectors` | Cloud connectors |
| `$pageview` | Existing SDK initial/history-change view | `feature: bounded surface enum\|null`, `$host: hostname`, `source: web\|desktop`, `schema_version: int 1`; auth features also have bounded acquisition categories | Web/desktop |
| `agent_setup_opened` | Add Agent dialog becomes visible | `source: web\|desktop`, `schema_version: int 1` | Web/desktop |

Web requires the Hosted build gate, a nonempty token and the exact production
HTTPS hostname `cloud.clawdi.ai`; localhost, previews and other hosts cannot
initialize, identify or capture. Web honors DNT and SDK opt-out. Existing `identify`
links anonymous history to the Clerk subject, and sign-out resets it. The Vault
request page is excluded. Final SDK filtering removes URLs, pathnames, raw
referrers, DOM text, IPs and arbitrary properties. `$host` is a hostname only;
`feature` adds `sign_up`, `sign_in`, `deploy` to the existing product surfaces.
Person identity retains only `clerk_id`; backend Hosted owns profile enrichment.
The final property filter preserves the SDK's `$process_person_profile` boolean
so `person_profiles: "identified_only"` also applies to anonymous pageviews.
It also keeps `token`, the public project key: the SDK drops any event without it.
The same hook filters top-level `$set` to `clerk_id` and `$set_once` to
first-touch channel fields: `$initial_referring_domain` (hostname or `$direct`),
`$initial_utm_source`, `$initial_utm_medium` and `$initial_utm_campaign` (at most
64 letters, digits, `.`, `_` or `-`; other values are dropped). Raw initial URLs,
paths, full referrers, search terms and ad click IDs are removed. The
remaining fields are inputs of PostHog's [channel types](https://posthog.com/docs/data/channel-type).
`advanced_disable_flags: true` stops the SDK's `/flags` and remote config
requests: `/flags` bypasses this filter and carries raw first-visit data. Feature
flags, experiments, surveys and settings enabled remotely in PostHog therefore do
not work in web. Enabling them needs a new privacy review.

The three successful-sync callers hold the Session row lock and use durable
`first_synced_at` evidence. Snapshot batch hash changes can clear
`content_uploaded_at`, so that field cannot determine first sync. The durable
marker is written even when capture is disabled and rolls back with content.
Only the first emission runs the events-v1 message COUNT. Revisions, append
retries, generation replacement and snapshot-to-events upgrades never recapture.
The event key is the Session UUID and its timestamp is immutable `created_at`.
The migration conservatively marks **all pre-existing Sessions** at rollout:
their first-upload history cannot be recovered reliably, and replaying history
could exhaust usage. Pending pre-rollout Sessions are consequently not counted.
No migration-time events or backfill captures are sent.

Other Cloud events are attached to committed creations or actual changed skill
versions; unchanged writes return before capture. Agent registration records
positive first-registration evidence; invitation acceptance removes its pending
invitation. No read/poll path produces a Cloud event. OAuth connection attempts
are observed, but OAuth completion has no mutation/webhook producer here; it is
not inferred repeatedly from connection lists.

Sign-up/sign-in pageviews receive bounded acquisition source and UTM/referrer
categories. Source is `direct`, `google`, `bing`, `github`, `x`, `linkedin`,
`newsletter`, `referral`, `other`; medium is `none`, `organic`, `cpc`, `social`,
`email`, `referral`, `other`; campaign is `none`, `launch`, `onboarding`,
`newsletter`, `other`. Unknown input becomes `other`. Marketing landing capture
belongs to Hosted; Cloud auth-entry views do not count as marketing landing
visits.

The owner reports that the shared project has enabled **Discard client IP data**,
the recommended GDPR privacy setting because IP addresses are personal data.
Without it, ingestion may populate `$ip` from the HTTP request even when the SDK
does not send `$ip`. No custom IP sentinel or stripping mechanism is used.
Cloud retains `posthog_disable_geoip=True`: the SDK emits `$geoip_disable=True`,
since a backend's location is not the user's location. In the installed Python
SDK `7.39.2`, capture adds `$os`, `$os_version`, Linux `$os_distro`,
`$python_runtime`, `$python_version`, `$lib`, `$lib_version`, and `$is_server`;
it does not add `$ip` or a hostname. The documented `before_send` hook keeps only
the content-free product properties, Clerk subject and SDK processing metadata,
removing OS/runtime information. A real-SDK test checks the final outgoing
payload without sending any network request.

After enabling IP discard, the owner should verify whether web events still
have `$geoip_country_code`. PostHog documents that GeoIP transformations can
enrich before IP discard, but project configuration determines actual coverage.
If country disappears, a follow-up can attach trusted Cloudflare `CF-IPCountry`
as a bounded server-side `country` property; this change does not implement it.
No project settings or live telemetry APIs were read or changed here.

Official choices and references:

| Choice | Official reference |
| --- | --- |
| Web `identify` with Clerk subject, `reset` on logout; server `distinct_id` uses the same subject | [Identifying users](https://posthog.com/docs/product-analytics/identify), [Python capture](https://posthog.com/docs/libraries/python) |
| `person_profiles: "identified_only"`; preserve `$process_person_profile`; non-person server events must use `$process_person_profile: false` | [Person profiles](https://posthog.com/docs/product-analytics/person-profiles). All current Cloud events require a real user's Clerk subject; no machine/anonymous server events are emitted. |
| Retry identity uses the documented `uuid`, event name, timestamp and distinct ID | [Event deduplication](https://posthog.com/docs/data/events#event-deduplication), [Python capture](https://posthog.com/docs/libraries/python) |
| Server `disable_geoip=True` / `$geoip_disable=True` and minimal no-PII filtering with `before_send` | [Python GeoIP and event filtering](https://posthog.com/docs/libraries/python), [upstream capture source](https://github.com/PostHog/posthog-python/blob/main/posthog/client.py), [system context source](https://github.com/PostHog/posthog-python/blob/main/posthog/utils.py). The payload test exercises the installed lockfile version, not upstream HEAD. |
| Project-level IP discard; no ineffective JS `ip` option | [Data storage privacy](https://posthog.com/docs/privacy/data-storage), [IP fallback](https://posthog.com/tutorials/web-redact-properties#hiding-customer-ip-address) |
| SDK batching/queue/retry defaults, with `shutdown()` at API exit; no custom delivery queue or retry timer | [Python configuration and shutdown](https://posthog.com/docs/libraries/python). Locked SDK defaults are 100 events / 5 seconds, asynchronous capture, queue size 10,000, three retries, 15-second HTTP timeout. |
| History-change pageviews, `capture_pageleave: false`, `autocapture: false`, `disable_session_recording: true` | [JavaScript configuration](https://posthog.com/docs/libraries/js/config), [Capture only what you need](https://posthog.com/docs/product-analytics/capture-events) |

Monthly volume budget (30 days; ~113 weekly active users and ~1,300 new
Sessions/day supplied by the owner). Only Session arrivals and WAU are observed
inputs; per-user activity and mutation allowances below are planning assumptions,
not measured traffic or application rate limits.

| Event family | Expected events/month | Assumption / bound |
| --- | ---: | --- |
| Cloud `session_synced` | ~39,000 | At most one per newly synced Session; revisions add zero. |
| Web `$pageview` | ~4,800–14,500 | 10–30 initial/history-change views per WAU/week. |
| Web SDK identity (`$identify` / `$set`) | 0–1,000 | Allow up to two identity operations per WAU/week. |
| Cloud `user_enrolled`, `agent_connected` | 0–500 | Planning allowance for new users/agents; no registration polling captures. |
| Cloud Project/skill/Vault/channel mutations | 0–2,000 | New resources and actual skill revisions only. |
| Cloud shares and invitations | 0–500 | Created shares/invitations and successful acceptance. |
| Cloud connector attempts / credentials success | 0–500 | One per provider mutation; list polling adds zero. |
| Web `agent_setup_opened` | 0–500 | User opens the Add Agent dialog. |
| `$pageleave`, autocapture, session replay, read/poll events | 0 | Disabled or no producer. |

Plan for **~44,000–59,000 Cloud + dashboard events/month**, with a ~60,000
planning budget at this traffic level. This excludes Hosted marketing,
deployment and revenue events: the shared project's actual billing limit must
include those producers and headroom. SDK batching reduces requests, not
billable event count; deduplication is replay protection, not a volume budget.
Configure a [PostHog billing limit](https://posthog.com/docs/billing/limits-alerts)
(a $0 limit when only the free allowance is desired) and ensure the organization
owner receives the documented **80% and 100%** usage/free-allotment alerts.
Use a [separate project for staging](https://posthog.com/docs/settings/projects)
with its own token; production web capture remains restricted to its production
hostname. Revisit assumptions using actual usage after rollout.

Recommended PostHog insights (UTC, display observation coverage):

| Insight / dashboard | Definition and query |
| --- | --- |
| New-session activity | Weekly distinct users with first-sync `session_synced,has_messages=true`; chart beside human WAU. Ongoing revisions of older Sessions are not measured. |
| Acquisition | Hosted landing → `$pageview{feature=sign_up}`; use Hosted person `signed_up_at` for completed signup conversion and bounded UTM/referrer breakdown. A person timestamp is not a funnel event; local enrollment is not signup. |
| Activation | HogQL joins `person.properties.signed_up_at` to earliest `agent_connected`, Hosted `v2_deployment_succeeded`, or nonempty `session_synced`. Show independent milestones, median/P95 elapsed time and mature 24h/7d cohorts only. Successful sync does not prove a successful AI response. |
| Engagement | Distinct identified people with `$pageview` on product features in trailing 1/7/30 days; DAU/MAU stickiness. Exclude auth features and anonymous views. Browser sessions count distinct `$session_id`. Distinct synchronized `session_id`/`agent_id` per person separately measure agent usage. CLI traffic is operational request volume, not human DAU. |
| Messages at first sync | `message_count` per newly synced Session only; no later inventory/message-volume estimate. Null means projection unavailable at first sync; an empty first upload remains empty in analytics. |
| Feature adoption | Unique people with successful Cloud feature events; separately show `$pageview` by `feature` and `source=web\|desktop`. Files have view coverage. Dialog intent → successful agent connection is a funnel; a view does not prove use. |
| Retention | Signup-week cohorts from `signed_up_at`; exact D1/D7/D30 activity retention using identified product pageviews, divided by mature cohort size. Suppress immature cells; also show first-human-activity cohorts. One completed inactive week marks churn; activity after an inactive week marks resurrection. |
| Referral | Shares/invitations created → accepted invitations by person; share creation alone is not acquisition. |
| Revenue | Hosted existing checkout/subscription/compute/revenue insights and admin analytics. |
| Reliability | Prometheus request RED and connector auth failures; Sentry and sparse slow/error stage logs remain unchanged diagnostics. No ClickHouse telemetry exists in this repository. |

Operational aggregates remain in authenticated Prometheus `/metrics`:

- Rate: `sum by (route_group) (rate(clawdi_backend_http_requests_total[5m]))`.
- Server error ratio: `sum by (route_group) (rate(clawdi_backend_http_requests_total{status_class="5xx"}[5m])) / sum by (route_group) (rate(clawdi_backend_http_requests_total[5m]))`; chart `4xx` separately.
- P95 response-header latency: `histogram_quantile(0.95, sum by (le,route_group) (rate(clawdi_backend_http_request_duration_seconds_bucket[5m])))`. Streams exclude stream lifetime.
- Session-route failure requests: `sum(rate(clawdi_backend_http_requests_total{route_group="sessions",status_class=~"4xx|5xx"}[5m]))`. This includes all session-route errors, not only sync writes.
- Connector authentication failures, including degraded 200 reads: `rate(clawdi_backend_connector_auth_failures_total[5m])`.

Labels use fixed route groups, HTTP method enums and status classes, without
entity IDs or raw paths. Existing channel, database and embedding series keep
their legacy names and semantics. The before/after inventory is recorded in the
[unreleased analytics changelog](../CHANGELOG.md#analytics) so retired names have
one migration reference.

Done: `bash scripts/test.sh backend tests/test_posthog.py tests/test_session_events.py tests/test_session_first_sync_migration.py tests/test_connectors.py tests/test_request_timing.py tests/test_metrics.py` reports passing tests in isolated Docker without calling PostHog. Also run the full `backend`, `web`, `ci`, release-workflow `cli`, and `cli-lint .` suites. `backend-lint` runs Ruff and the owned type gate; backend-relative arguments can restrict the format check to changed files. No live verification or dashboard creation is implied.
