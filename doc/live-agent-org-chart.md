# Live agent org chart — implementation handoff

## Checkout and navigation

- Upstream: https://github.com/paperclipai/paperclip.git
- Baseline: `ab099dc3790c366b6db970f4742b3af9c6b08141`.
- Local branch: `codex/live-agent-org-chart`.
- Checkout: `/Users/molotchko/.codex/visualizations/2026/12/01/01a23262-e83b-7b51-9da0-04d9ccc68527/paperclip`.
- Current fixture: http://127.0.0.1:3100/ORG076/agents/all.
- Navigation: **Agents → Org chart** (now the default). The existing list toggle,
  search, filters, stars, hierarchy, pan, zoom, Fit, and overview links remain.
  The legacy `/org` destination uses the same extended chart.
- Select a card, or focus it and press Enter/Space, to open activity and availability.
  Escape closes the sheet and restores focus. Keyboard focus pans offscreen cards
  into view. Initial zoom favors reading; Fit shows the complete organization.

The original chart was opened before wiring this feature: 12 fixture agents were
visible in their original nested hierarchy with existing pan/zoom controls.

## Launch

The revision declares **Node >=24.11.0**, **pnpm 9.15.4**, and Rust **1.97.1** for
the native runner. Node 25.9.0 and pnpm 9.15.4 were used here. Keep pnpm 9 first on
PATH for nested scripts; the host's global pnpm is a different version.

Normal source setup, when the native runner toolchain is available:

```sh
pnpm install --frozen-lockfile
pnpm dev --data-dir ./tmp/org-chart-dev
```

On this host `pnpm dev` built the TypeScript runner but failed at
`cargo build --release ... --bin paperclip-runnerd` with `cargo: command not found`.
An existing Rust 1.95.0 toolchain is outside PATH and does not match the declared
1.97.1 toolchain. No runner binary was substituted.

The verified local UI/API launch uses the documented server entry point and the
actual Paperclip app with Vite middleware and isolated embedded PostgreSQL:

```sh
# These wrappers put the declared pnpm on PATH for child scripts too.
npx --yes --package=pnpm@9.15.4 --call 'pnpm install --frozen-lockfile'
npx --yes --package=pnpm@9.15.4 --call 'node scripts/ensure-plugin-build-deps.mjs'
npx --yes --package=pnpm@9.15.4 --call 'pnpm --filter @paperclipai/paperclip-runner build:typescript'
PAPERCLIP_HOME="$PWD/tmp/org-chart-dev" \
PAPERCLIP_UI_DEV_MIDDLEWARE=true HEARTBEAT_SCHEDULER_ENABLED=false \
  npx --yes --package=pnpm@9.15.4 --call 'pnpm dev:server'
```

Leave `DATABASE_URL` unset for that server command. The verified server listens
on loopback port 3100; embedded PostgreSQL is on 54329. State is under
`tmp/org-chart-dev/instances/default/`. The server is left running for inspection.
Provider credentials are unnecessary. No Codex, Claude, or other provider work
was started during verification.

## Local fixtures and browser verification

In a separate terminal, with the same pnpm version on PATH:

```sh
DATABASE_URL=postgres://paperclip:paperclip@127.0.0.1:54329/paperclip \
PAPERCLIP_ORG_FIXTURE=true \
  pnpm --filter @paperclipai/server exec tsx scripts/seed-org-chart.ts

DATABASE_URL=postgres://paperclip:paperclip@127.0.0.1:54329/paperclip \
PAPERCLIP_ORG_FIXTURE=true \
  node scripts/verify-org-chart.mjs
```

Use the embedded port printed by the isolated server if it differs. Fixture
scripts reject non-loopback databases and require the explicit fixture flag.
They create a named fixture company, preserve existing companies, and do not
invoke adapters. The browser check verifies that named company before operating
on its data. It records one accepted review on an unreviewed historical fixture
attempt, so repeated runs consume additional unreviewed attempts.

The scripts create 12 agents in nested teams, busy/available/blocked/paused/stale
states, comparable and sparse histories, queued work, review attempts by different
agents, overlapping execution, and a technical retry. The browser check advances
the fixture with a second active run and recorded Sam → Casey handoff, then records
a review through the UI. A real company WebSocket event refreshes the chart while
selection and camera stay fixed. Review replay is checked through the normal API.

`PAPERCLIP_BROWSER_EXECUTABLE` optionally selects an installed Chromium executable
when Playwright's default browser is unavailable. This host used
`/Users/molotchko/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`.

Screenshots from the automated browser run:

- `tmp/org-chart-verification/desktop-chart.png`
- `tmp/org-chart-verification/desktop-detail.png`
- `tmp/org-chart-verification/mobile-detail.png`

## Behavior and evidence

Availability uses the existing enforced heartbeat concurrency policy, agent/org
eligibility, lifecycle readiness, on-demand policy, daily run/cost caps, maintenance
and worktree/restore holds, current runs, and queued-run evidence. Assigned tasks
without a queued runtime record are shown separately. An in-review task with a
live run remains working. An unrelated blocked assignment does not override
unblocked active work. Expired recorded controller leases suppress forecasts.

A busy full agent needs at least **five surviving comparable successful runs**:
same agent, current recorded task type, runtime mode, and recorded driver. Retries
are excluded from that cohort. Remaining duration is conditioned on historical
runs lasting at least the current elapsed time; the range uses empirical P25/P75
remaining durations. Multiple occupied slots use the completion order needed to
get below the current cap. The range combines per-run quartiles; it is advisory,
not a calibrated joint confidence interval. The details show the basis, minimum
surviving cohort count, and evaluation timestamp in the browser's local timezone.

Queued runs are not assumed to be FIFO or automatically committed solely because
a row exists: the inspected runner checks dependency readiness, priority, workspace,
and other admission gates. The chart withholds a queue-dependent forecast with a
reason. A free parallel slot is shown when no queued-work uncertainty prevents it.
Project, workspace, connection, and budget admission still apply to a new task.

Historical metrics:

- Execution intervals are clipped to the period, merged per agent, and exclude
  known ineligible intervals. Because historical eligible time cannot be established
  completely, the UI shows **observed active time**, not a guessed utilization %.
- First-pass acceptance counts each task's first recorded review decision in the
  period and attributes it to that submission's agent. Later accepted revisions
  do not become first-pass acceptances.
- Returns for changes count distinct reviewed attempts. Requested rework belongs
  to the submitter; revision execution belongs to the agent who performed it.
- Revision time ends at the next recorded resubmission/review boundary. An open
  cycle or incomplete linkage is qualified. Tool failures, technical retries,
  reopened tasks, and pending reviews do not create review outcomes.
- Existing native completion confirmations are reused only with their applied
  source decision/run association and recorded reviewer. Old submissions reviewed
  recently remain attributed after reassignment. Equivalent native source receipts
  and repeated explicit review requests do not inflate counts.
- Missing review evidence is unknown. Zero is displayed only within recorded
  evidence. Task-level decisions and execution contributions have task/run links.

**Record accepted / Record changes requested** is available on successful,
readable, task-linked, unreviewed runs to actors with existing task mutation
permission. It stores an immutable, auditable task/run/submitter/reviewer/outcome/
timestamp association. A repeated identical request returns the same record;
a conflicting outcome returns 409. Recording evidence never changes task state,
assignment, or execution. Existing native review decisions remain under their
existing task workflow.

## Access, query bounds, and gaps

Company access, agent read authorization, task privacy/project boundaries, and
run read authorization are enforced. Private task/run identifiers and titles
are omitted; their execution presence follows existing runtime oversight rules.
Review writes recheck task mutation permission. Tests cover a foreign company,
foreign agent, private tasks, and read-only viewers.

Chart-level data and quality aggregates are batched; detailed histories load only
when selecting an agent. The existing company WebSocket invalidates chart/detail
queries. Elapsed forecasts refresh every 30 seconds only while work is active;
idle charts do not add server background polling. Failed refreshes make availability
unknown while retaining readable cached history.

Limits that affect the display:

- Run evidence is bounded to the latest 30 days and 5,000 rows, plus active/queued
  rows within that bound. Reaching the bound disables forecasts and withholds
  incomplete review totals with a coverage note.
- Each review source is bounded to 5,000 records. Native and manual overflow both
  withhold acceptance/rework totals, including detail reads. The timeline's audit
  portion shows the latest 200 matching records and says when it is limited.
- Task types come from recorded `kvLabels.type` or `kvLabels.task_type`. They are
  current task labels; editing them can change historical breakdowns/cohorts.
- Legacy rows without start/finish times, task links, or driver/type identity
  cannot support a comparable forecast. Other review-policy records lacking a
  trustworthy submitted-attempt association are not backfilled by inference.
- No provider was exercised. Native runner compilation is unverified on this host
  because the declared Cargo toolchain is unavailable. UI/API verification used
  fixture evidence in the real app. CI and the full repository suite were not run.

## Verification

All commands below use pnpm 9.15.4 on PATH.

| Check | Command / result |
| --- | --- |
| Focused unit/API/schema | `pnpm exec vitest run server/src/services/org-chart/ ui/src/pages/org-chart/ packages/db/src/migration-snapshot-drift.test.ts packages/db/src/check-migration-safety.test.ts` — **69 tests passed** |
| Server types | `pnpm --filter @paperclipai/server typecheck` — passed, including layered source/test checks |
| UI types | `pnpm --filter @paperclipai/ui typecheck` — passed |
| DB types/migration safety | `pnpm --filter @paperclipai/db typecheck` — passed; new additive migration compatible |
| Production UI | `pnpm --filter @paperclipai/ui build` — passed, with chunk-size/dynamic-import warnings |
| Design token gates | `pnpm check:token-gates` — passed |
| Real UI/API/WebSocket | `node scripts/verify-org-chart.mjs` with the fixture environment above — passed; desktop, keyboard, 390px, stable camera/selection, overlap/handoff refresh, duplicate recording |
| Diff hygiene | `git diff --check` — passed |

Tests were observed failing before the calculations/routes and the subsequently
found admission, native-history, review-limit, and type-choice regressions were fixed.

`pnpm verify` initially stopped because the source SDK input registry needed its
required generated refresh for the new shared contracts. The registry is refreshed
from the committed source with `node tests/runner-e2e/source-sdk-public-inputs.mjs
$(git rev-parse HEAD) --write`. The refresh recorded 603 inputs at source commit
`62fac25c559b7b84832cda08fbc283541a3d7e97`; lock and runtime pins were unchanged.
After the refresh, `pnpm verify` exited **2 (broader verification required)** because
`DESIGN.md` is a global CI input. Per repository policy, the full suite was not
automatically run. Required CI coverage includes release registry typechecks,
general tests, Docker context integrity, sandbox providers, runner checks, build,
serialized server, browser shards, and runner E2E support. Required CI remains
necessary before merging.

## Changed files

- `packages/shared/src/types/org-chart.ts`, `types/index.ts`, `validators/org-chart.ts`,
  `index.ts`: synchronized read/write contracts.
- `packages/db/src/schema/task_review_decisions.ts`, `schema/index.ts`: additive
  auditable explicit review evidence.
- `packages/db/src/migrations/0513_grey_terror.sql`, new `0513_snapshot.json`, journal,
  and generated removal of the sixth-oldest snapshot: normal migration workflow.
- `server/src/services/org-chart/metrics.ts`, `availability.ts`, `reviews.ts`,
  `read-model.ts`: pure aggregation, forecasts, native/explicit evidence, scoped reads.
- `server/src/services/org-chart/*.test.ts`: deterministic calculations and real
  embedded-Postgres/API/authorization regressions.
- `server/src/routes/org-chart.ts`, `server/src/app.ts`, `docs/api/agents.md`: chart/detail/review endpoints and caller reference.
- `ui/src/api/org-chart.ts`, `ui/src/pages/org-chart/use-org-live.ts`,
  `OrgAgentDetails.tsx`, `live-format.ts`, `live-format.test.ts`: queries, shared live
  events, accessible detail sheet, local-time labels and checks.
- `ui/src/pages/OrgChart.tsx`, `Agents.tsx`, `ui/src/App.tsx`, `ui/src/index.css`,
  `DESIGN.md`: primary live chart, compact token-based cards, preserved camera and
  list/search/navigation behaviors, both UI entry paths.
- `server/scripts/seed-org-chart.ts`, `advance-org-chart-fixture.ts`,
  `scripts/verify-org-chart.mjs`: isolated reproducible fixtures and browser checks.
- `doc/plans/2026-12-01-live-agent-org-chart.md`, this handoff, and the generated
  `tests/runner-e2e/source-sdk-public-inputs.json` registry refresh.

## Post-handoff integration review

The local `codex/org-chart-integration-review` branch preserves both handoff
commits and merges upstream `ce2e6ccc0044dee7c3e8b38b7f8e2dc10ec3a42e`.
The original fixture checkout and running demo remain on the handoff revision.

Review found and corrected three gaps. Known offline, paused-query, and transient
retry states now make live availability unknown while retaining cached history
and the camera. Timeline run links use the recorded run owner even when a task
type filter excludes that owner's review from the selected metric breakdown.
Manual fallback review recording refuses attempts with an applicable pending or
resolved native completion review. If native evidence arrives later, read metrics
use the native outcome for that attempt without changing its manual audit record.

Focused regressions reproduce the failures before the corrections. The original
69-test handoff result above applies to the original revision. Qualification of
the integrated revision is separate; required CI and native runner/provider
acceptance remain necessary before merging or treating the feature as deployed.
