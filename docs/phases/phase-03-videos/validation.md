---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-19T22:14:14-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-19T22:13:32-03:00"
issues:
  - id: IC-1
    status: resolved
    summary: "TD-03 relies on an abort-incomplete-multipart lifecycle rule TD-13 says MinIO lacks"
    resolved_by: phase-03-videos/TD-03
  - id: AMB-1
    status: resolved
    summary: "Upload bullet: unclear whether Phase 03 ships an upload screen or API-only"
    resolved_by: clarification
  - id: AMB-2
    status: resolved
    summary: "'sem impacto na performance' / 10GB deliverable has no verifiable criterion"
    resolved_by: clarification
  - id: AMB-3
    status: resolved
    summary: "Draft pre-registration vs Phase 04 draft/publish flow boundary unclear"
    resolved_by: clarification
  - id: AMB-4
    status: resolved
    summary: "Who may stream/download a video that is still a draft in Phase 03"
    resolved_by: clarification
  - id: AMB-5
    status: resolved
    summary: "'extração de duração e metadados' does not list which metadata"
    resolved_by: clarification
  - id: MD-1
    status: resolved
    summary: "No TD on accepted input formats / rejecting non-video uploads"
    resolved_by: phase-03-videos/TD-12
  - id: MD-2
    status: resolved
    summary: "No TD on cleanup of abandoned drafts and incomplete multipart uploads"
    resolved_by: phase-03-videos/TD-13
  - id: OQ-1
    status: resolved
    summary: "TD-01 pending — Message Queue Technology"
    resolved_by: phase-03-videos/TD-01
  - id: OQ-2
    status: resolved
    summary: "TD-02 pending — Object Storage Client Library"
    resolved_by: phase-03-videos/TD-02
  - id: OQ-3
    status: resolved
    summary: "TD-03 pending — Bucket Layout, Object Keys and Access Policy"
    resolved_by: phase-03-videos/TD-03
  - id: OQ-4
    status: resolved
    summary: "TD-04 pending — Presigned-URL Endpoint Addressing"
    resolved_by: phase-03-videos/TD-04
  - id: OQ-5
    status: resolved
    summary: "TD-05 pending — Upload Protocol for Files up to 10GB"
    resolved_by: phase-03-videos/TD-05
  - id: OQ-6
    status: resolved
    summary: "TD-06 pending — Draft Pre-registration and Upload-Completion Trigger"
    resolved_by: phase-03-videos/TD-06
  - id: OQ-7
    status: resolved
    summary: "TD-07 pending — Video Worker Runtime Topology"
    resolved_by: phase-03-videos/TD-07
  - id: OQ-8
    status: resolved
    summary: "TD-08 pending — FFmpeg / ffprobe Integration in the Worker"
    resolved_by: phase-03-videos/TD-08
  - id: OQ-9
    status: resolved
    summary: "TD-09 pending — Unique Per-Video URL Identifier"
    resolved_by: phase-03-videos/TD-09
  - id: OQ-10
    status: resolved
    summary: "TD-10 pending — Streaming and Download Delivery"
    resolved_by: phase-03-videos/TD-10
  - id: OQ-11
    status: resolved
    summary: "TD-11 pending — Video Processing-Status Lifecycle and Failure Handling"
    resolved_by: phase-03-videos/TD-11
  - id: OQ-12
    status: resolved
    summary: "TD-12 pending — Accepted Input Formats and Upload Validation"
    resolved_by: phase-03-videos/TD-12
  - id: OQ-13
    status: resolved
    summary: "TD-13 pending — Abandoned-Upload Cleanup"
    resolved_by: phase-03-videos/TD-13
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None._ _(UI Inventory is deferred — check not applicable.)_

## Resolved Issues

- **MD-1** _(resolved_by phase-03-videos/TD-12)_ — No TD on accepted input formats / rejecting non-video uploads.
- **MD-2** _(resolved_by phase-03-videos/TD-13)_ — No TD on cleanup of abandoned drafts and incomplete multipart uploads.
- **AMB-1** _(resolved_by clarification)_ — Upload screen in Phase 03? **Clarified:** Phase 03 is backend/API-only; the upload is exercised by e2e tests or a script. The upload screen is deferred to a later phase (recorded in context.md `## Non-UI / Deferred Capabilities`).
- **AMB-2** _(resolved_by clarification)_ — Performance / 10GB criterion. **Clarified:** "sem impacto na performance" means the API and the BFF never receive video bytes (direct-to-storage per TD-05). The 10GB ceiling is enforced on the declared size at `initiate`. Tests use a small multipart upload plus a rejection test for a declared size over 10GB; no real 10GB file runs in CI.
- **AMB-3** _(resolved_by clarification)_ — Draft vs Phase 04 boundary. **Clarified:** Phase 03 only creates the video row: owning channel, public id (TD-09), a provisional title taken from the original filename, and the processing status (TD-11). "Rascunho" means not yet published. Publication/visibility fields and transitions belong to Phase 04.
- **AMB-4** _(resolved_by clarification)_ — Stream/download access for drafts. **Clarified:** in Phase 03 only the authenticated owner of the video's channel can obtain playback/download URLs (TD-10). Phase 04 opens access according to publication/visibility.
- **AMB-5** _(resolved_by clarification)_ — Metadata set. **Clarified:** processing extracts and stores duration, width, height, video codec, container format and file size (bytes) as typed columns.
- **OQ-1** _(resolved_by phase-03-videos/TD-01)_ — TD-01 decided: Message Queue Technology → A (BullMQ + Redis via `@nestjs/bullmq`).
- **OQ-2** _(resolved_by phase-03-videos/TD-02)_ — TD-02 decided: Object Storage Client Library → A (AWS SDK v3 + presigner).
- **OQ-3** _(resolved_by phase-03-videos/TD-03)_ — TD-03 decided: Bucket Layout, Object Keys and Access Policy → A (single private bucket, per-video prefixes).
- **OQ-4** _(resolved_by phase-03-videos/TD-04)_ — TD-04 decided: Presigned-URL Endpoint Addressing → A (internal + public endpoints).
- **OQ-5** _(resolved_by phase-03-videos/TD-05)_ — TD-05 decided: Upload Protocol for Files up to 10GB → A (direct-to-storage presigned multipart).
- **OQ-6** _(resolved_by phase-03-videos/TD-06)_ — TD-06 decided: Draft Pre-registration and Upload-Completion Trigger → A (client-driven completion endpoint).
- **OQ-7** _(resolved_by phase-03-videos/TD-07)_ — TD-07 decided: Video Worker Runtime Topology → A (same codebase, separate entrypoint/container).
- **OQ-8** _(resolved_by phase-03-videos/TD-08)_ — TD-08 decided: FFmpeg / ffprobe Integration in the Worker → A (direct `child_process` + OS-packaged FFmpeg).
- **OQ-9** _(resolved_by phase-03-videos/TD-09)_ — TD-09 decided: Unique Per-Video URL Identifier → B (short random public id).
- **OQ-10** _(resolved_by phase-03-videos/TD-10)_ — TD-10 decided: Streaming and Download Delivery → A (presigned range-based playback + presigned download).
- **OQ-11** _(resolved_by phase-03-videos/TD-11)_ — TD-11 decided: Video Processing-Status Lifecycle and Failure Handling → A (orthogonal processing status).
- **OQ-12** _(resolved_by phase-03-videos/TD-12)_ — TD-12 decided: Accepted Input Formats and Upload Validation → A (browser-playable allowlist, two-point validation).
- **OQ-13** _(resolved_by phase-03-videos/TD-13)_ — TD-13 decided: Abandoned-Upload Cleanup → A (DB-driven scheduled sweep + storage-side backstop).
- **IC-1** _(resolved_by phase-03-videos/TD-03)_ — TD-03 relied on an abort-incomplete-multipart lifecycle rule that TD-13 says MinIO lacks. **Append revision** to TD-03 (Option A kept): the lifecycle rule applies only to AWS S3; on MinIO, cleanup is TD-13's sweep plus `MINIO_API_STALE_UPLOADS_EXPIRY`. Rationale: MinIO lacks lifecycle action.
