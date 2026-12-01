# Live agent org chart

## Scope and implementation choices

Implement the supplied Paperclip org-chart brief in the existing React chart,
Express API, Drizzle database, and shared contracts. Preserve hierarchy layout,
camera controls, search/filter behavior, company selection, and agent overview
links. All availability is advisory; no new code invokes, stops, or assigns work.

The existing chart is preferable to a new dashboard because it preserves the
operator's reporting structure and navigation. Compute evidence on the server
instead of downloading all history into the chart. Keep pure calculations apart
from authorization and database reads so their definitions can be tested directly.

Owner: `server/src/services/org-chart/` owns the read model, forecasts, review
recording, and metric aggregation. Shared types and the additive review schema
are needed by its API and UI consumers; execution modules remain unchanged.

## Plan

- [x] Install the declared pnpm version; boot an isolated embedded-Postgres
  instance and open the original Agents chart before changing product code.
- [x] Add focused failing tests for interval merging/clipping, eligibility gaps,
  elapsed-conditioned empirical forecasts, concurrency, queues, stale evidence,
  review attribution, duplicate delivery, revisions by another agent, and retries.
- [x] Implement normalized aggregation contracts and pure calculations. Forecasts
  require at least five comparable completed runs, use empirical P25/P75 of
  remaining duration conditional on lasting at least the current elapsed time,
  and state agent/task-type cohort, surviving sample count, and evaluation time.
  Refuse forecasts when queue/admission uncertainty prevents a supported estimate.
- [x] Add auditable task/run-bound review decisions (accepted/changes requested),
  an additive generated migration, idempotency per attempt, and task mutation
  authorization. Do not infer review outcomes from status changes or failures.
- [x] Add batched company-scoped chart reads and lazy selected-agent detail reads.
  Reuse agent eligibility and enforced heartbeat concurrency policy. Apply existing
  task privacy and run-read authorization before exposing task/history evidence.
- [x] Extend the current chart with compact live cards, a status/range summary,
  a keyboard-accessible detail sheet, task/run drill-down, explicit coverage gaps,
  and review recording. Reuse the live-company event subscription and query cache.
  Refresh elapsed forecasts only while active work exists. Preserve selection and
  camera across background updates; retain list view on narrow screens.
- [x] Seed isolated representative fixtures and verify normal API/UI paths,
  review idempotency, cross-company/privacy denial, live updates, keyboard use,
  narrow layout, and stable camera/selection. Run focused tests, affected
  typechecks/build, repository verification, and document exact results and gaps.

## Metric definitions and review focus

Execution intervals use started/finished timestamps, clip to the reporting
period, merge overlaps per agent, and exclude known ineligible intervals. When
eligible-time history is unavailable, report observed active time, not a guessed
utilization percentage. Missing review evidence stays unknown.

First-pass acceptance uses each task's first recorded review, attributed to that
attempt's submitter. Returns for changes count by distinct reviewed attempt.
Revision time belongs to the executing agent, between a changes-requested
decision and the next recorded resubmission/review boundary. Incomplete linkage
or missing history is visibly qualified. Technical retries are separate.

Particular checks: an in-review task can still be executing; a free parallel slot
does not imply a queued task is committed; private tasks must not leak through
forecasts or drill-down; ongoing thinking is not stale telemetry; updates must
not refit the chart or dismiss the selected agent.

## Baseline

Upstream: `https://github.com/paperclipai/paperclip.git`

Commit: `ab099dc3790c366b6db970f4742b3af9c6b08141`

Local branch: `codex/live-agent-org-chart`

Toolchain: Node >=24.11.0; pnpm 9.15.4.

## Verification notes

The documented native dev runner build stops at missing Cargo. The real app was
verified through documented dev:server with Vite middleware, isolated embedded
Postgres, and execution disabled. See `doc/live-agent-org-chart.md` for the exact
launch, evidence, fixture/browser checks, source-registry refresh, and limits.
