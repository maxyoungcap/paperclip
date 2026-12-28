# Agent operations cards implementation plan

**Goal:** Make the approved operational card design work in Paperclip's existing Agents → Org chart.

**Spec:** The original live-agent-org-chart brief and the user's additions: visible agent type/model, billing basis, remaining usage allowance (not hours worked), recorded idle reason, task links, and role-based names. This is an observation utility; scheduling, execution and assignment behavior remain unchanged.

**Architecture:** Extend the existing company-scoped org read model with optional operational facts. Keep the existing app shell, hierarchy, selection, live updates, permissions and task/run navigation. Cards consume recorded evidence and use explicit unknowns; no automatic provider quota/authentication requests. Use existing tokens and layout geometry, and keep detailed quality metrics in the detail panel.

**Approach:** Operational fields are visible on the cards; essential information does not require hover. Remaining allowance and reset time are separate. The provider quota endpoint actively fetches credentials/provider data and has no durable passive snapshot, so this change reports that gap instead of guessing a balance or adding provider calls. Historical billing is labeled as recorded billing, not asserted to be the current account's plan.

## Tasks

- [x] Backend and shared contracts: add optional `operations` to `OrgLiveAgent`: billing kind/basis/observation time, allowance state/value/reset/observation/reason/shared-account flag, safe idle reason and visible current assignments. Batch receipt reads using company, visible agent and readable run/task boundaries; do not expose costs, account identifiers, private task details or raw configuration. Preserve overage/mixed/unknown billing. Tests must fail before implementation and cover privacy, unavailable evidence, queue/assigned/paused distinctions and absence of provider calls. Update OpenAPI response schema.
- [x] UI: show explicit configured type/model, recorded billing, allowance plus independent reset, actual idle/activity explanation and task links. Handle optional fields, offline/stale evidence and zero versus missing allowance. Move quality rows to existing details; change token-backed layout geometry so cards/edges do not overlap. Cover actual DOM behavior and long content at desktop/mobile sizes.
- [x] Fixture identity: map existing logical fixture keys to role-based display names, keeping UUIDs, reporting and authorization roles intact. Add an explicit guarded existing-fixture rename using lifecycle commands, not raw agent writes. Update browser assertions to use display names and prove existing run/history identities survive renaming.
- [ ] Review and validate: independently cross-review author changes; run focused unit/API/fixture tests, applicable typechecks and policy gates, then real browser verification. Update the owned local preview only after checks; keep the original instance and unrelated work intact. Commit, publish a follow-up branch, and report remaining CI/account-telemetry limits without claiming deployment or real-fleet integration.

## Operational contract

`operations.billing`: `kind` is a recorded native billing type, `mixed`, or `unknown`; `basis` is `recorded_run` or `unavailable`; `observedAt` is nullable. Only authorized board-readable run receipts contribute. No fee or account identity is exposed.

`operations.allowance`: `state` is `reported`, `stale`, `unknown`, or `unsupported`; nullable `remainingLabel`, `remainingPercent`, `resetsAt`, `observedAt`, `reason`, `shared`. This implementation returns unknown when no authorized passive observation exists. Time worked, ETA, local budget and subscription price never become provider allowance.

`operations.idleReason`: nullable readable evidence-based explanation; no visible work is not proof of no private assignments. `operations.currentTasks`: visible active/queued/assigned `OrgAssignment` records; details retain every readable record and run link.

## Review focus

- Private/hidden runs and tasks must not leak through billing or idle explanations.
- Shared account allowance is never summed or multiplied per worker.
- Configured models are not presented as observed current execution models.
- Unknown/stale status, cached history, camera and selection remain distinct and stable.
- Fixture display-name changes never change task/run/review ownership, authorization or start work.

## Verification record

Backend peer review found and closed completed/cancelled assignments leaking into current work. The real API/OpenAPI/operations cohort passes 83 tests. UI review found and closed a task-type filter bypass in the details merge; the regression failed before the fix, and all29 focused UI tests and UI typechecking now pass. Fixture identity tests pass 3 cases, including idempotence and full-roster preflight. Server, UI and database typechecks pass after correcting an out-of-root test import without changing TypeScript settings. Production UI build and token/module-boundary gates pass. Browser geometry prechecks pass for all 12 cards, including long availability, parallel/queued work and three current tasks. Combined final browser and remote CI qualification remain pending. Remaining provider allowance is explicitly unavailable until authorized passive observations exist.
