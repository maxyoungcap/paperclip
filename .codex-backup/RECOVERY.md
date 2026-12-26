# Recovery snapshot — unfinished, do not merge wholesale

Original working copy: /Users/molotchko/.codex/worktrees/ulc2-capacity-evidence
Original branch: codex/ulc2-capacity-evidence-consumer
Base commit: 17c724a54d4a8844cacc5f59d0227a1ac01f1b16

This snapshot preserves selected unfinished source/fixtures without changing the original working tree or index. It is a recovery branch, not a release. Generated logs, dependency links, runtime scratch files and private environment material were excluded and left untouched locally. Selected source passed a fresh Gitleaks directory scan with zero findings before this commit.

Included source/fixture paths:
- packages/shared/src/index.ts
- packages/shared/src/types/agent-capacity-evidence.ts
- packages/shared/src/types/index.ts
- packages/shared/src/validators/agent-capacity-evidence.ts
- packages/shared/src/validators/index.ts
- server/src/routes/external-observers.ts
- server/src/services/org-chart/capacity-evidence-io.ts
- server/src/services/org-chart/capacity-evidence.test.ts
- server/src/services/org-chart/capacity-evidence.ts
- ui/src/api/external-observers.ts
- ui/src/lib/queryKeys.ts
- ui/src/pages/org-chart/CapacityEvidencePanel.test.tsx
- ui/src/pages/org-chart/CapacityEvidencePanel.tsx
- ui/src/pages/org-chart/ExternalObserverCard.tsx
- ui/src/pages/org-chart/use-capacity-evidence.ts
- ui/src/pages/org-chart/use-external-observers.ts

Review against current main before selecting useful changes. No deployment or release validation is implied.
