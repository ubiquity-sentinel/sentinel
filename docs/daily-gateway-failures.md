# Daily gateway failure sweep

Sentinel owns [the workflow](../.github/workflows/daily-gateway-failures.yml).
GitHub Actions runs it once daily at 00:37 UTC from `ubiquity-sentinel/sentinel`
on its default `development` branch. Manual runs use the same branch and are
serialized with scheduled runs.

The collector reads the trailing 48 hours of failure metadata from production
`ai.ubq.fi`. It records scan counts and coverage in the run summary. Bounded or
incomplete coverage is reported as partial. Each distinct in-window error
request contributes to one disposition. Their sum equals `observed_requests`.
The publisher runs for a repair finding, an active incident group, an
unconfirmed gateway fault or a failed read. A clean scan skips publication. A
missing handoff fails the run.

Two distinct delivered requests on the current release, route and provider
qualify when both show an internal gateway HTTP 500 or both show a recognized
premature upstream stream ending. The publisher groups those findings by failure
class and route. The summary also counts client errors, cancellations, quota and
provider failures. A separate current-release table shows upstream HTTP 429s,
upstream HTTP 5xx responses, and in-band upstream failure terminals returned
with HTTP 200. These totals describe observed error records within the window.
The table provides operational context and leaves the repair-issue eligibility
rules unchanged. The error history endpoint returns at most 500 rows, so a busy
window can provide a lower bound on occurrences. A confirmed repeat within that
sample still qualifies.

Only the allowlisted scan report, the bounded replay report or an availability observation crosses the job boundary. The publisher uses the existing `sentinel-supervisor` environment to mint a short-lived Issues write token for `ubiquity/ai.ubq.fi`. It reconciles duplicate findings against existing issues and reports created issue numbers, existing matches and any deferred findings. The workflow handles failure metadata and issue summaries. Request bodies, response bodies, ciphertext and replay keys never enter job outputs, summaries or issues.

## Captured payload replay

A second job replays retained captures on the same daily cron and manual dispatch. It is the owner's explicit 2026-12-07 exception to the 2026-11-05 no-new-scheduled-mechanism rule; the schedule itself is unchanged. It runs on the ARM64 gateway-qualified runner, checks out `ubiquity/ai.ubq.fi` at the production release SHA reported by the metadata scan (falling back to development head), and builds only `cpp/gateway/tools/sentinel-replay`. The fixed consumer replays the recorded Codex Responses attempts through the real recorded transport and the real Responses SSE parser. It has no network, KV or write capability; reserved synthetic hosts reject every other dispatch.

The job scans the same 48-hour window, decrypts and classifies every capture without running the consumer, then ranks complete replayable captures newest-first, one per incident group, and sends at most twenty to the consumer. Non-replayable captures are counted by fixed class with at most twelve sample ids. Immutable non-replayable classes (`capture_incomplete`, `upstream_trace_empty`, `upstream_trace_truncated`, request-body oversized, non-UTF-8 and non-JSON) and non-reproduced terminal verdicts are cached by capture id, class and source expiry. Every `unavailable` or `unsupported` consumer outcome is retried, so a newer consumer, key or provider projection can re-judge the capture; `reproduced` remains reportable until its issue marker exists. The cache is schema-validated on read, unknown or malformed entries are dropped, and the file is size-bounded. The `Replay` section reports scanned, replayable, replayed, verdict counts, non-replayable counts and key status. Reproduced captures create one App-authored repair issue per capture id; a reproduced capture is not proof of a fix target until its recorded failure class and source revision are reviewed.

Before ranking or invoking the consumer, the scanner classifies non-stream
requests with a body-bearing upstream attempt whose `content_type` is `other` as
`consumer_mime_unsupported`. This class is reported in the non-replayable counts
and sample, is not cached, and never reaches the consumer. Streaming is
determined by the recorded request body's `stream: true`; omitted or false means
non-stream. Streamed `other`, JSON, SSE, and bodyless 204/205/304 attempts
remain replayable (subject to the existing completeness checks).

The capture contract, decoder and sanitizer share the producer's aggregate limit
of 16,384 upstream chunks across all attempts; 16,385 chunks are rejected. The
provider allowlist includes `venice` and `claude_code`; unknown providers remain
invalid.

The key must decrypt current producer captures. The report exposes only `Replay key: ready`, `missing` or `invalid`; a wrong key keeps the job green and records each selected capture as `unavailable`/`decrypt_failed`, never as a clean pass. A whole-scan refusal prints one fixed code such as `permission_denied_env`, `permission_denied_net`, `export_http_<status>`, `export_timeout`, `state_dir_read` or `consumer_spawn_denied`, never gateway text. Private decrypted fixtures exist only under the runner temporary directory and are deleted after each capture. The replay job has a 30-minute timeout and a 10-minute script timeout.

Each job uses a standard GitHub-hosted Ubuntu runner; the replay job uses the ARM64 image. The metadata jobs have four-minute timeouts and a two-minute script timeout plus five seconds of termination grace. The replay job is the only heavy job. Standard runners in the public repository are free. The sweep makes no model calls. The two supported failure classes and nine routes allow at most 18 distinct metadata repair issues in one scan, plus at most 20 replay repair issues. Repair issues enter the existing Sentinel repair queue and can consume its normal implementation and review capacity.

Active groups and unconfirmed faults share one operational issue. The App updates a separate issue for origin unavailability, monitor credentials or other incomplete reads. Each operational issue carries `sentinel:skip` and stays open for the owner across clean scans.

## Automatic incident intake

The five-minute public supervisor runs **Publish unresolved gateway incidents**
before the repair runtime on ordinary cycles. The Sentinel App opens one issue
per unresolved fingerprint in `ubiquity/ai.ubq.fi`, matching its own open issues
by their first-line fingerprint marker. It omits the `sentinel:skip` label and
skip marker so these issues enter normal repair intake.

The issue records structured incident metadata, the capture reference and
digest, and the supervisor run link. A different capture reference triggers one
comment with the count, last seen time, reference and run link. The App appends
changed fields to the body. An unchanged reference produces no write. The step
validates the 32-byte replay key, reads only the index and discards its
diagnostic text. The gateway retains custody of the encrypted captures and their
request and response payloads.

Each run reads up to 32 incident pages and eight pages per open-issue or comment
listing, with up to 100 entries per page. The App creates issues and posts
comments up to a combined limit of 18, then logs the deferred count for the next
run. An incomplete or failed read fails the intake step. Its five-minute timeout
and `continue-on-error` let repair proceed.

## Operate

Run once from the published default branch for a first check or recovery.

```sh
gh workflow run daily-gateway-failures.yml --repo ubiquity-sentinel/sentinel --ref development
```

Disable the workflow to stop the recurring run.

```sh
gh workflow disable daily-gateway-failures.yml --repo ubiquity-sentinel/sentinel
```

For the first run, verify the workflow source revision, the collector's
successful production read and its coverage. Check that publication skipped on a
clean scan or produced the expected App-authored issue receipts. A manual run
verifies the workflow path. A run with the `schedule` event verifies the daily
trigger. An issue receipt verifies handoff. Repair and deployment keep their
existing acceptance gates.

## Decision record (2026-12-06)

The owner directed Sentinel to triage every observed gateway failure after the
2026-12-05 daily scan counted eight requests and two active incident groups
without producing a finding. In a successful scan, each distinct request in the
48-hour error window contributes to exactly one disposition. The sum of
`repair_candidate`, `gateway_fault_unconfirmed`, `upstream_provider`,
`client_or_auth`, `cancelled`, `prior_release` and `unclassified` equals
`observed_requests`. Incident groups are counted separately. The existing
current-release repeat rule determines repair candidates.

The App maintains one open operational issue per observation kind in
`ubiquity/ai.ubq.fi`. Active incident groups or unconfirmed gateway faults
trigger the incident issue. The inventories supply no verified association
between an active group and a qualifying request cluster. Origin timeouts,
transport failures and HTTP 5xx responses trigger the availability issue. Admin
authentication failures trigger the credentials issue. Other read failures,
including incomplete pagination, trigger a monitor-read issue. Retries update
the open issue. A clean scan leaves it for the owner. The `sentinel:skip` label
and first-line skip marker exclude operational issues from repair intake.

The incident issue reports the UTC window, disposition counts, active group
count, verified release SHA, coverage and run link. A failed read reports its
stage, fixed reason, HTTP status class, UTC observation time and run link.
Customer data and gateway free text stay in gateway custody. The collector uses
the existing job outputs for these observations. A missing handoff fails the
job.
