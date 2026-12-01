# Targeted historical repair

Historical maintenance now uses persisted token/day targets rather than an
hourly refresh of the whole Yearn inventory. Spot and today's historical prices
resolve live. Current observations are never used to fill closed days.

## Admission and reconciliation

Historical requests do not read or write the repair queue. Arbitrary client
misses therefore cannot create durable retry work or delay stored-price
responses with queue bookkeeping. Successful read-through observations remain
provisional and become eligible for daily reconciliation once their day closes.
Source-filtered requests retain their stored-row-only behavior.

Daily reconciliation discovers the last seven closed days of every Kong Yearn
vault and underlying, retired and hidden vaults included, because holders'
portfolio charts still read their history. It also adds closed provisional rows,
the gap inventory, and history holes: every unpriced closed day since the vault's
Kong `inceptTime`, for both the vault token and its underlying. History holes
include days before a token's first stored price and days no backfill manifest
ever recorded in the inventory. Each of the three database sources contributes
at most 10,000 unqueued candidates per run; history holes are taken newest
first. Queued and finalized targets, and parked invalid targets that enqueue
would not reopen, are excluded before the limit, so old unresolved targets do
not permanently hide later work. Reconciliation
preserves existing backoff and leases. Completed targets can reopen if their
accepted finalized coverage is removed or quarantined.

Completion is target-level: one accepted finalized price satisfies a token/day.
It does not require a separate observation from every provider or promote every
lower-priority provisional row when another finalized source already exists.

## Resolution and retries

Workers claim due targets atomically with leases. An expired lease is reclaimable;
an old owner cannot settle a newer claim. The default lease is 30 minutes.

Repair reuses the historical graph, observation matching, Curve plausibility
checks and transactional finalization. Provisional rows cannot satisfy repair
existence checks, become stored graph dependencies or suppress the final write.
Completion requires accepted finalized evidence in the database.

Failures persist a retry outcome and attempt count. Confirmed misses back off
from five minutes to seven days; retryable/invalid outcomes back off from one
minute to one day. The 15-minute worker cadence determines when a due target is
actually processed. Repeated API requests do not reset these deadlines. Provider
calls are batched and share exact observations within a run; Retry-After is
honored through a shared in-process cooldown.

The runtime budget aborts provider waits and stops new graph/finalization work.
A hard stop 30 seconds later bounds drivers that cannot cancel an active call.
When the budget expires, already-finalized targets are settled successfully;
all other in-flight and unstarted claims are released without changing their
attempt count, next-attempt time or last outcome. A killed process leaves its
claims recoverable through lease expiry. Lease
length must exceed the runtime budget by at least five minutes.

## Current-day compatibility

For today's DeFiLlama misses, an unfiltered request can try bounded Chainlink and
on-chain pricing, with Enso available when configured. The fallback preserves
source and observation provenance and writes only provisional rows. It refreshes
on request even when a previous fallback quote is stored. This replaces the
current-day derived rows previously produced by scheduled warmup.

## Commands and schedule

```sh
# Inspect discovery without mutating the queue
bun run repair:historical --reconcile

# Enqueue discovery results without running reconstruction
bun run repair:historical --reconcile --write

# Process due work until the limit or the runtime budget is reached
bun run repair:historical --write --limit 5000 --budget-seconds 1500 --lease-seconds 1800

# Price an exact manifest read-only, then repair it
bun run repair:historical --manifest targets.json --out dry-run-evidence
bun run repair:historical --manifest targets.json --write --out repair-evidence
```

```sh
# Re-price exact targets that already have finalized derived rows (read-only, then write)
bun run repair:historical --manifest targets.json --reprice --budget-seconds 1800 --lease-seconds 2100 --out reprice-dry
bun run repair:historical --manifest targets.json --reprice --write --budget-seconds 1800 --lease-seconds 2100 --out reprice-write
```

`--reprice` bypasses the queue, because finalized targets are never queued. The
graph ignores the manifest targets' own stored rows, so a target and anything in
the manifest that depends on it are derived again rather than read back. With
`--write`, each re-priced target's stored `derived` row is archived to
`quarantined_token_prices` (reason `replaced-derived-reprice`) and replaced in the
same locked transaction. Rows from other sources are never removed or overwritten.
A target the graph cannot price keeps its existing row and is reported as
unresolved. Evidence is written per batch as `<out>/reprice-<n>.jsonl`.

Without `--write`, the worker reports queue depth without claiming targets. With
`--manifest` and without `--write`, it also prices the manifest through the
repair graph without claiming, enqueueing or writing, and records the outcomes
in `<out>/dry-run.jsonl`. The worker claims graph-sized batches
(`--graph-batch-size`) repeatedly until `--limit` targets are claimed, the queue
has no due work, or the runtime budget is reached.
`--recent-days` controls recent Yearn discovery and the priority window (default seven closed UTC days). Due targets in that window are selected before older backlog; retry cooldowns and active leases still apply. `--recent-only` restricts claims to that window. The weekly audit instead uses an exact missing-target manifest, so unrelated recent inventory cannot consume its budget; remaining gaps still fail the audit. `--out <directory>` retains graph
evidence at a selected path; otherwise evidence goes to a temporary directory.
Structured summaries report discovery, claimed/completed/missing/unresolved/invalid/
error/deferred counts, duration and budget exhaustion. Expected unresolved graphs and a clean
runtime-budget stop do not fail the job. Rejected or implausible quotes increment
`invalid` without failing the job: unsafe prices stay unwritten, and the
coverage gap remains visible for investigation and the coverage audit.
Provider failures, missing outcome
evidence and failures of queue bookkeeping remain operational errors. Graph
cutoffs stay distinct from confirmed missing observations.

The scheduled worker is configured every 15 minutes, but GitHub started it
only about three times a day in October and November 2026, so each run works the
queue for up to 25 minutes. At 00:30 UTC (in practice around 08:00), daily reconciliation
runs first and a separate worker command drains due targets. Deployments do the
same after migrations. Weekly audit reconciles and checks finalized coverage
for the last seven closed days; it no longer automatically runs broad warmup.
All these jobs share the same maintenance concurrency group. GitHub schedules
do not guarantee immediate or exact-time delivery.

`warmup` and `audit:prices:backfill` remain explicit manual tools. Avoid running
manual maintenance concurrently with queue workers.

## Rollout and verification

Apply `0002_historical_repair_queue.sql` and
`0003_partial_repair_due_index.sql` through the migration workflow before
starting the new jobs. No migration or production rollout has been performed
by editing these files.

TypeScript checking and code review provide static validation. Tests and lint
run in GitHub CI, not locally under the repository's Astra instruction.
Migrations have not been applied to a live database.
Coverage gain and actual repair latency remain unmeasured until a live run.


### Exact audit repair

`bun run audit:prices --repair --out audit-evidence` freezes the active-vault audit scope and missing pairs, enqueues only those roots, and invokes the leased repair worker with `--manifest`. The worker still discovers child dependencies through the batched graph resolver. Existing cooldowns, parked invalid targets and active leases are respected.

The default budget is 2,400 seconds; `--repair-budget-seconds` can reduce it. Manifest work groups roots by chain and day and claims at most 50 at a time by default (`--graph-batch-size`, maximum 100). It reuses one provider and graph session for the run, and stops starting work up to 60 seconds before the abort deadline to drain queue updates. A stuck driver still triggers the hard-stop safeguard; only the small active batch then awaits lease expiry. The parent bounds child execution and always rechecks the original scope after a child failure.

Evidence includes `before.json`, `targets.json`, `after.json`, `remaining-queue.json`, `repair/summary.json`, and per-batch graph JSONL locally. CI publishes only the coverage files, manifest, queue states, summary and curated `repair/outcomes.jsonl` (target identities and bounded outcome categories); full replay diagnostics remain local. The CI artifact is retained for 14 days, including on audit failure. `remaining-queue.json` distinguishes due targets, cooldowns, leases, and parked/completed entries without exposing raw provider errors. A zero exit from repair alone does not assert complete coverage; the final audit determines that.

See [shared graph work and valuation logic](graph-optimization.md) for cache identities, batching controls, metrics, and the distinction between execution efficiency and price coverage.
