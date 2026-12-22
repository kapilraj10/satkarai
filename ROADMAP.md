# Implementation plan

## Phase 1 · Review workspace

1. Inspect Git history and establish the Node workspace, deterministic dependencies, container limits and service health checks.
2. Apply the relational schema under a migration lock. Implement CLI provisioning, expiring sessions, role enforcement and transactional audit records.
3. Import permission-reviewed public hotel directory exports by city. Validate domains and store source links. Reject duplicate URLs and normalized hotel identities in PostgreSQL.
4. Display sources, location and separate email and SMS decisions. Record evidence-backed permission events without modifying history.
5. Require staff to manually add each hotel to a channel-specific draft. Support removal and archival. Keep delivery unavailable.
6. Build the application, validate Compose and exercise the production web proxy with synthetic data, isolated PostgreSQL and Redis. Check migrations twice, role denials, source rejection, both duplicate paths, city filtering, independent permission states, membership changes, archive enforcement, denied sending, protected history and logout.

## Phase 2 · Discovery and review

- Migrated Phase 1 sources and retained campaign, audit and permission history.
- Added Nepal selectors, custom areas, five property categories, synthetic fixtures, hash-pinned exports and a disabled-by-default licensed HTTPS adapter.
- Added bounded BullMQ searches, progress, cancellation, quotas, retries, staged results, pagination and manual review. Import links exact identities, preserves separate addresses and rejects conflicting source assignments.
- Verify the upgrade, proxy integration, quota and failure cases, mock adapter and browser workflow before release. External sandbox validation remains provider-specific. No external provider may be enabled until its terms and the intended use are reviewed.
- Operational follow-up includes retention enforcement, monitoring and manual resolution of uncertain matches. No automated fuzzy merges.

## Phase 2.1 · Controlled real-data integration

Added a disabled-by-default OpenStreetMap provider and isolated Surkhet smoke test. Operational approval, coverage checks and any ongoing endpoint costs are separate deployment decisions. Preserve manual review and block delivery.

## Phase 2.2 · Offline Surkhet dataset

Milestone 1 done: bounded-memory Surkhet preprocessing from the Geofabrik Nepal extract, with an auditable boundary (peak 370 MiB, under the 768 MiB target). Added a versioned loader, offline search through the existing review and import flow, dataset labelling in the dashboard, and regression and end-to-end tests. National indexing, other districts, scheduled refresh and production rollout are not done.

## Platform completion (December 2026)

Built:
- **Per-district datasets** for all 77 districts, using a municipality crosswalk checked against OSM. Districts whose names don't match are blocked until an admin approves them, and districts with missing boundaries are marked unsupported.
- **A single research worker**, disabled by default. It retries failed jobs, can be paused and recovers after a restart.
- **A 15-page dashboard** with a CRM (notes, tags, duplicate detection, manual approval, CSV export).
- **Deterministic AI** that needs no API key, plus optional providers that are budgeted and use encrypted keys.
- **Six report types**, with email delivery switched off and not implemented.
- **Security hardening, monitoring, Docker deployment, backup, restore, rollback and CI.**

Not done:
- Research for districts other than Surkhet.
- Deployment to the production VPS.
- An SMTP transport.
- Any outreach.

See [MASTER_PROGRESS.md](MASTER_PROGRESS.md).

## Phase 3 · Conditional email and SMS preparation

- Introduce verified business destinations and evidence tied to the exact recipient, channel, purpose and validity period. Existing hotel-level records alone cannot authorize delivery.
- Build suppression handling, opt-out ingestion, preview and named reviewer approval. Require fresh approval after any change to recipients or content.
- Exercise a simulated delivery policy with missing consent, stale evidence, opt-outs, revoked permissions, replayed requests and concurrent changes. All must fail closed.

## Phase 4 · Conditional delivery pilot

Only after separate authorization, review applicable requirements and provider policies for the target market. Limit any pilot to approved, individually selected recipients with current permission. Recheck eligibility immediately before dispatch and on retries. Require deduplication keys, per-recipient frequency caps, low global limits, a stop switch and audited outcomes. Prove opt-outs cancel pending work in a provider sandbox before enabling live traffic. No unsolicited bulk messaging is in scope.
