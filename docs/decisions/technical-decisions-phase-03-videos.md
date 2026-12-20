---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-19
scope_description: "Upload and background processing of videos: message-queue technology, how the S3-compatible object storage (MinIO locally) is used (client lib, buckets/keys, presigned-URL addressing), the 10GB direct-to-storage upload handshake with draft pre-registration, the processing trigger, the video worker runtime and its FFmpeg/ffprobe integration, unique per-video URLs, streaming/download delivery, and the video processing-status lifecycle with failure handling."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — primary subproject. Owns the `videos` domain (entity, migration, upload-handshake endpoints, playback/download URL endpoints), the storage integration, the queue producer, and the video worker process (see TD-07) with its FFmpeg/ffprobe integration. Also receives the new Compose services (object storage, queue backend, worker) and the new env keys.
- `next-frontend/` — **no Frontend-only TD in this document.** The browser side of this phase is fully constrained by the Cross-layer TDs below (TD-04 presigned-URL addressing, TD-05 upload protocol, TD-06 completion handshake, TD-09 public id in URLs, TD-10 streaming/download delivery). Phase 03's bullets in `docs/project-plan.md` list no screen (unlike Phase 02's "Telas de …" bullet); the player and the download button are Phase 05 bullets. Whether an upload screen ships in Phase 03 is recorded as open question OQ-01.

> Cross-doc anchors (already decided — do NOT reopen):
> - **Object storage is S3-compatible, MinIO locally in Docker** (`docs/diagrams/software-arch.mermaid`: "Object Storage — S3 or MinIO"). Not an open decision; this document only decides _how_ it is used.
> - **Architecture flows** (`software-arch.mermaid`): `api → queue` "Publishes job"; `queue → worker` "Delivers job"; `worker → storage` "Reads/Saves"; `worker → db` "Updates"; `frontend → storage` "Streams" over HTTPS; the worker is a separate container labelled "FFmpeg".
> - **Strict BFF — single server-only `API_URL`** (`next-frontend-config-base/TD-03`). The browser only calls same-origin `/api/...` Route Handlers; that TD already notes that large payloads (videos) "will need a separate mechanism anyway (presigned URLs from object storage, NOT the backend URL)".
> - **Config foundation** (`phase-01-configuracao-base/TD-01..TD-04`): `@nestjs/config` + Joi validation + namespaced `registerAs` configs. New keys (storage, queue) follow this pattern.
> - **Auth** (`phase-02-auth/TD-02`): custom `@nestjs/jwt` guard; upload endpoints are authenticated. **Error envelope** (`phase-02-auth/TD-07`) and **validation** (`phase-02-auth/TD-06`) apply to the new endpoints unchanged.
> - **Docker networking rule** (root `CLAUDE.md`): containers reach each other by Compose service name, never `localhost` — relevant to TD-04.
> - **ID convention in code:** `users` and `channels` use `@PrimaryGeneratedColumn('uuid')`; random values are generated with Node's `crypto` (`channels/nickname.util.ts`, `auth/auth.service.ts`).

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The architecture diagram leaves the queue as `ContainerQueue(queue, "Message Queue", "TBD")`. It is the main stack decision of this phase: the API publishes a processing job after upload and the worker consumes it. Retry/backoff and dead-job handling directly shape the failure behavior in TD-11. Current infra: PostgreSQL 17 (`db`), Mailpit, `nestjs-api` on `node:25.6.0-slim`.

**Options:**

### Option A: BullMQ on Redis (`@nestjs/bullmq`)
- Official NestJS queue integration (`@nestjs/bullmq` + `bullmq` + `ioredis`); consumer is a `@Processor('queue')` class extending `WorkerHost`. Producers and consumers may run in different processes/nodes sharing the same Redis. Adds a `redis` Compose service.
- **Pros:** First-class NestJS recipe (`docs.nestjs.com/techniques/queues`; `@nestjs/bull` is in maintenance mode). Built-in `attempts` + `backoff` (`fixed`/`exponential`/custom); exhausted jobs move to the failed set. Keeps the queue as its own container, matching the diagram.
- **Cons:** New infrastructure (Redis) to run and configure: BullMQ's production guide requires `maxmemory-policy noeviction` and recommends AOF persistence; worker connections need `maxRetriesPerRequest: null`. Finished jobs are kept forever unless `removeOnComplete`/`removeOnFail` are set.

### Option B: pg-boss on the existing PostgreSQL
- Job queue implemented in PostgreSQL tables using `SKIP LOCKED` (current major 12; requires Node ≥ 22.12 and PostgreSQL ≥ 13 — both satisfied). Queue options include `retryLimit`, `retryDelay`, `retryBackoff`, `retryDelayMax` and `deadLetter` (with `redrive()`).
- **Pros:** Zero new infrastructure — reuses `db`. Jobs are durable with the same backup story as the data. Native dead-letter queue.
- **Cons:** No official NestJS module — DI integration and worker lifecycle are hand-written. Queue load shares the application database. Collapses the diagram's separate "Message Queue" container into the database (diagram would need updating).

### Option C: RabbitMQ (`@nestjs/microservices`, `Transport.RMQ`)
- Dedicated AMQP broker (`amqplib` + `amqp-connection-manager`); the worker is a Nest microservice consuming the queue.
- **Pros:** Real broker with routing, acks and dead-letter exchanges (`x-dead-letter-exchange`, `nackOnInternalError`). Fits a separate queue container.
- **Cons:** NestJS docs document **no retry/backoff option** — delayed retries must be built manually (DLX + TTL patterns). Microservices transport is message-pattern oriented, not a job queue (no job state, progress, or failed-job inspection). Heaviest operational footprint for a single job type.

**Recommendation:** **Option A (BullMQ + Redis)** — it is the queue integration documented by NestJS for the installed major (v11) and gives the exact primitives TD-11 needs (`attempts`, exponential `backoff`, failed set) with no hand-written plumbing, while keeping the diagram's separate queue container. The cost is one extra Compose service with two mandatory settings (`noeviction`, AOF). Option B is the honest alternative if minimizing infrastructure outweighs official-recipe alignment: it is functionally sufficient for one job type and adds no container, but trades away the NestJS module. Option C buys broker features this phase does not use.

**Decision:** A (BullMQ + Redis via `@nestjs/bullmq`)
**Libraries:** bullmq, @nestjs/bullmq

---

## TD-02: Object Storage Client Library

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Both the API (multipart handshake, presigned URLs) and the worker (read original, write thumbnail) talk to the S3-compatible storage. The library must support presigned multipart operations (TD-05) and presigned GET with response overrides (TD-10), and must work against MinIO locally and an S3-compatible provider later.

**Options:**

### Option A: AWS SDK v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`)
- Modular S3 client; any command (`PutObject`, `UploadPart`, `GetObject`) can be presigned with `getSignedUrl`. Points to MinIO via `endpoint` + `forcePathStyle: true`.
- **Pros:** Canonical S3 API surface — the same code targets MinIO and any S3-compatible production provider. Presigning is generic per command, so multipart part URLs and download URLs with `ResponseContentDisposition` use one mechanism.
- **Cons:** Larger dependency footprint; verbose command-object API.

### Option B: MinIO JavaScript client (`minio`)
- MinIO's own S3-compatible SDK with helpers like `presignedPutObject` / `presignedGetObject`.
- **Pros:** Smaller, ergonomic API; MinIO-native.
- **Cons:** Presigned helpers centre on whole-object PUT/GET — presigning individual multipart `UploadPart` requests (TD-05) is not its documented happy path. Ties code to a vendor SDK while production may not be MinIO.

**Recommendation:** **Option A (AWS SDK v3)** — TD-05's recommended flow needs presigned `UploadPart` URLs and TD-10 needs presigned `GetObject` with a content-disposition override; the v3 presigner handles both generically and keeps the code portable from MinIO to any S3 provider.

**Decision:** A (AWS SDK v3 + presigner)
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

---

## TD-03: Bucket Layout, Object Keys and Access Policy

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The API, the worker and the bootstrap of the storage container must agree on bucket names, key patterns and whether objects are publicly readable (cross-component: env schema + compose + API + worker). The access policy constrains TD-10: unlisted videos (Phase 04) and drafts must not be enumerable or reachable by guessing.

**Options:**

### Option A: Single private bucket, keys prefixed per video
- One bucket (e.g., `streamtube`) with keys like `videos/{videoId}/original` and `videos/{videoId}/thumbnail.jpg`. No public access; every read goes through a short-lived presigned URL issued by the API.
- **Pros:** One bucket to provision and configure (CORS, lifecycle). All per-video objects deletable by prefix. Uniform access control — visibility rules from Phase 04 can be enforced at URL-issuing time.
- **Cons:** Every thumbnail shown also needs a signed URL (more signing work in future listings).

### Option B: Two buckets — private `videos`, public-read `thumbnails`
- Videos stay private (presigned access); thumbnails are served by plain URL from a public-read bucket.
- **Pros:** Thumbnails cacheable and linkable without signing — cheaper for future grids/listings.
- **Cons:** Two buckets to provision. Thumbnails of drafts/unlisted videos become reachable by anyone who learns the key; access is split across two policies.

**Recommendation:** **Option A (single private bucket, per-video prefixes)** — it keeps one access-control point for drafts and the Phase 04 unlisted/public rules, and one bucket for the CORS and abort-incomplete-multipart lifecycle rules TD-05 needs. Option B is a later optimization if listing performance (Phase 07) proves signing to be a cost.

**Decision:** A (single private bucket, per-video prefixes)

**Revisions:**

- 2026-12-19 — Clarifies that the "abort-incomplete-multipart lifecycle rule" in the Recommendation applies only to AWS S3 deployments. On MinIO (local), `PutBucketLifecycle` does not support the `AbortIncompleteMultipartUpload` action, so the bucket bootstrap configures CORS only. Incomplete multipart uploads are cleaned by TD-13's DB-driven sweep, with MinIO's server-side `MINIO_API_STALE_UPLOADS_EXPIRY` as the backstop. Rationale: MinIO lacks lifecycle action (IC-1, /plan-resolve 03).

---

## TD-04: Presigned-URL Endpoint Addressing (internal vs. browser-reachable host)

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Per the root `CLAUDE.md`, the API and worker must reach the storage by Compose service name (e.g., `http://minio:9000`). But presigned URLs are consumed by the **browser**, which cannot resolve `minio`; and the host is part of the signature, so a URL cannot be rewritten after signing. Both subprojects are affected: the backend decides which host it signs for; the frontend's browser code uses those URLs directly. Depends on TD-02, TD-05, TD-10.

**Options:**

### Option A: Two endpoints — internal for server-side operations, public for signing
- `S3_ENDPOINT=http://minio:9000` for API/worker operations; a separate `S3_PUBLIC_ENDPOINT` (dev: `http://localhost:9000`) used only by a second S3 client instance that signs browser-facing URLs.
- **Pros:** Respects the service-name rule inside containers; browser gets reachable URLs. Production maps `S3_PUBLIC_ENDPOINT` to the public storage/CDN hostname with no code change.
- **Cons:** Two client instances and one extra env key; signatures must be generated with the public client only.

### Option B: Single hostname resolvable from both sides
- Use one host name valid both in containers and in the browser (e.g., `host.docker.internal:9000` everywhere, or adding the service name to the host's `hosts` file).
- **Pros:** One client, one key.
- **Cons:** Breaks the project's "service name inside containers" rule or depends on per-developer machine setup; fragile across OSes.

### Option C: Proxy storage traffic through the BFF/API
- Browser hits a Next/Nest route that forwards to storage.
- **Pros:** Storage never exposed to the browser.
- **Cons:** Routes up to 10GB uploads and all video streaming through application servers — contradicts the phase's "sem impacto na performance" bullet and the diagram's `frontend → storage` "Streams".

**Recommendation:** **Option A (internal + public endpoints)** — it is the only option that honors both the root `CLAUDE.md` networking rule and the diagram's direct browser↔storage flow, at the cost of one env key and a second client instance.

**Decision:** A (internal + public endpoints)

---

## TD-05: Upload Protocol for Files up to 10GB

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** The plan requires uploads up to 10GB "sem impacto na performance", and its "Pontos de Atenção" add that the upload must "permita retomar em caso de falha de conexão". The handshake lives on both sides (backend endpoints + browser upload client). With Strict BFF (`next-frontend-config-base/TD-03`), any option that carries bytes through the API also carries them through the Next.js BFF. S3 limits (AWS docs): multipart parts 5 MiB–5 GiB (last part may be smaller), up to 10,000 parts; multipart recommended from 100 MB; a started multipart upload has no expiry and can be resumed (`ListParts`); incomplete uploads are cleaned by a lifecycle rule (`AbortIncompleteMultipartUpload`).

**Options:**

### Option A: Direct-to-storage S3 multipart upload with presigned part URLs
- Browser asks the API to initiate (API calls `CreateMultipartUpload`, returns `uploadId` + presigned `UploadPart` URLs); browser PUTs parts straight to storage, records each part's `ETag`, then asks the API to complete (`CompleteMultipartUpload` with part numbers + ETags).
- **Pros:** Zero video bytes through API or BFF — API only signs and tracks. Resumable: re-list uploaded parts and continue. Parallel part uploads. Native S3 primitive, works identically on MinIO and S3.
- **Cons:** Browser client must chunk, track ETags and resume. Bucket CORS must allow `PUT` from the frontend origin and expose the `ETag` header. Requires TD-04 addressing and a lifecycle rule for abandoned uploads.

### Option B: tus protocol via `@tus/server` + `@tus/s3-store`
- Open resumable-upload protocol (POST create, HEAD offset, PATCH resume). The Node tus server receives the bytes and the S3 store writes them to the bucket.
- **Pros:** Standardized resume semantics and mature browser clients.
- **Cons:** All bytes pass through the Node server (and, under Strict BFF, would need a route that reaches it) — 10GB per upload consuming API bandwidth/CPU, against "sem impacto na performance". `@tus/s3-store` lacks Checksum/Concatenation extensions. Adds a protocol server to the API.

### Option C: Streaming `multipart/form-data` through the API to storage
- API receives the form upload and streams it to storage.
- **Pros:** Simplest client (one request).
- **Cons:** Not resumable — a dropped connection restarts 10GB. Bytes traverse BFF and API. Directly contrary to the phase bullet and the "Pontos de Atenção" resume requirement.

**Recommendation:** **Option A (direct-to-storage presigned multipart)** — the only option where neither the API nor the BFF carries video bytes, which is what "sem impacto na performance" requires under Strict BFF; it also satisfies the resume requirement with native S3 primitives and was anticipated by `next-frontend-config-base/TD-03`. Part size and URL expiry values are open (OQ-04).

**Decision:** A (direct-to-storage presigned multipart)

---

## TD-06: Draft Pre-registration and Upload-Completion Trigger

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** The plan fixes _when_ the draft is created: "ao iniciar o upload". What remains open is how the system learns the upload finished so it can enqueue processing — which defines the API contract the browser must follow. Depends on TD-05 and TD-01.

**Options:**

### Option A: Client-driven completion endpoint
- `initiate` creates the `videos` row (draft) and the multipart upload in one call and returns the video id + upload data; after the last part, the browser calls the API's `complete` endpoint, which runs `CompleteMultipartUpload`, updates the video and enqueues the processing job.
- **Pros:** Single, explicit flow owned by the API; draft creation and job publishing happen where the diagram puts them (`api → queue`). Works identically on MinIO and S3 with no extra infra. Easy to test end-to-end.
- **Cons:** If the browser dies after uploading parts but before `complete`, the video stays in the uploading state until the user resumes (resume path via TD-05) or cleanup runs (OQ-06).

### Option B: Storage event notifications trigger processing
- Bucket notification on object-created (MinIO/S3 event → webhook or queue) tells the system an object landed; the API/worker reacts.
- **Pros:** Completion detected even without a client callback.
- **Cons:** The browser still has to call `CompleteMultipartUpload` (needs the API to sign/execute it), so a completion request exists anyway. Adds event-target configuration on the storage, which differs between MinIO and other providers; a second path from storage to the queue not in the diagram.

**Recommendation:** **Option A (client-driven completion endpoint)** — multipart completion already requires an API call, so attaching enqueue to it adds no round-trip, keeps the `api → queue` flow from the diagram, and avoids provider-specific notification setup.

**Decision:** A (client-driven completion endpoint)

---

## TD-07: Video Worker Runtime Topology

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de processamento em segundo plano (filas)", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The diagram defines the "Video Worker (FFmpeg)" as its own container that consumes the queue and updates storage and DB. Open: where its code lives and how it shares the `videos` entity, config and storage client with the API. Affects compose structure (a new service with FFmpeg installed) and code layout. Depends on TD-01.

**Options:**

### Option A: Same `nestjs-project` codebase, separate entrypoint and container
- A second bootstrap (e.g., a worker `main` using a Nest application context without HTTP) registers only the processor module; a new Compose service runs it from an image that has FFmpeg installed.
- **Pros:** Reuses the entity, TypeORM config, Joi env schema and storage client — one source of truth for the `videos` table. Independent scaling/restarts from the API, matching the diagram. Same test tooling and Definition of Done.
- **Cons:** API and worker images/deps are coupled to one `package.json`; FFmpeg must be in the worker image (and the API image if shared).

### Option B: Separate subproject (e.g., `video-worker/`)
- A standalone Node project with its own manifest, Dockerfile and DB access.
- **Pros:** Hard isolation; minimal worker image.
- **Cons:** Duplicates the `videos` entity/migration knowledge and config validation across two projects (schema drift risk); a third subproject to lint/test/type-check.

**Recommendation:** **Option A (same codebase, separate entrypoint/container)** — it satisfies the diagram's separate-container requirement while keeping a single definition of the `videos` schema and config, which the worker must write to; Option B's isolation does not pay for duplicated persistence code at this project size.

**Decision:** A (same codebase, separate entrypoint/container)

---

## TD-08: FFmpeg / ffprobe Integration in the Worker

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** Duration/metadata come from `ffprobe` (JSON output via `-print_format json -show_format -show_streams`; e.g., `-show_entries format=duration`) and the thumbnail from `ffmpeg` extracting one frame. Open: how the worker invokes them. Depends on TD-07.

**Options:**

### Option A: Spawn the binaries directly (`child_process`) with FFmpeg from the image's OS packages
- Worker runs `ffprobe` / `ffmpeg` via `execFile`/`spawn` with an argument array, parses ffprobe JSON, and writes the frame to a temp file before uploading to storage.
- **Pros:** No wrapper dependency; full control of arguments; ffprobe JSON is a stable, documented output. Binary version pinned by the image.
- **Cons:** Hand-written argument building, error/exit-code handling and stderr capture.

### Option B: `fluent-ffmpeg` wrapper
- Fluent JS API over the same binaries.
- **Pros:** Familiar API; many examples.
- **Cons:** The repository was **archived on 2025-05-22** and the README states it is deprecated and "no longer works properly with recent ffmpeg versions" — unmaintained dependency in a new phase.

**Recommendation:** **Option A (direct `child_process` + OS-packaged FFmpeg)** — the only maintained path; the two invocations needed (one ffprobe, one frame grab) are small enough that a wrapper adds no value. Which frame becomes the thumbnail and which metadata fields are persisted are open (OQ-03, OQ-05).

**Decision:** A (direct `child_process` + OS-packaged FFmpeg)
**Libraries:** ffmpeg (OS package — ffmpeg and ffprobe binaries)

---

## TD-09: Unique Per-Video URL Identifier

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** The bullet requires a unique, conflict-free URL; "Pontos de Atenção" add it should be "curta". The identifier appears in backend routes and frontend page routes (Phase 05 watch page), so both sides depend on its shape. The title is only edited in Phase 04, so it is not available at pre-registration.

**Options:**

### Option A: Use the UUID primary key in the URL
- Same `@PrimaryGeneratedColumn('uuid')` convention as `users`/`channels`; URL is `/…/{uuid}`.
- **Pros:** No extra column or generation logic; uniqueness guaranteed by the PK.
- **Cons:** 36 characters — not "curta" as the plan's attention point asks; exposes internal ids.

### Option B: Short random public id (base64url/base62, ~11 chars) with a unique constraint
- Separate `public_id` column generated with Node `crypto` random bytes (same approach as `nickname.util.ts`), unique index, regenerate on the (astronomically rare) collision.
- **Pros:** Short, unguessable, YouTube-like URL; decouples public URL from the PK; no new dependency.
- **Cons:** Extra column, index and collision-retry path.

### Option C: Slug derived from title + random suffix
- **Pros:** Human-readable URLs.
- **Cons:** No title exists at pre-registration (title editing is Phase 04); slug changes when the title changes, breaking shared links.

**Recommendation:** **Option B (short random public id)** — it is the only option that meets both "única" and the "curta" attention point, reuses the project's `crypto` randomness pattern, and stays stable regardless of later title edits.

**Decision:** B (short random public id)

---

## TD-10: Streaming and Download Delivery

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** The diagram has the frontend streaming from object storage over HTTPS. Playback without full download relies on HTTP range requests (`Range: bytes=…` → `206 Partial Content` with `Content-Range`; `Accept-Ranges`); S3 `GetObject` supports single byte ranges. Download needs `Content-Disposition: attachment`, which a presigned GET can set via `response-content-disposition`. Depends on TD-02, TD-03, TD-04.

**Options:**

### Option A: Progressive playback of the stored file via presigned GET from storage
- API issues a short-lived presigned `GetObject` URL; the `<video>` element requests byte ranges straight from storage. Download uses a second presigned URL with `ResponseContentDisposition=attachment`.
- **Pros:** No video bytes through API/BFF; range/206 handled natively by the storage; matches the diagram flow. Works with the private bucket (TD-03).
- **Cons:** Playback start depends on the container layout of the uploaded file (an MP4 with the `moov` index at the end needs extra range fetches; FFmpeg's `-movflags +faststart` remux would fix it but is an added worker step — see OQ-02). Browser compatibility depends on the uploaded codec (OQ-02). S3 docs state response-header overrides apply on `200 OK`; behavior on `206` must be verified (download uses a full GET, so it is unaffected).

### Option B: API proxies the object with its own Range handling
- Nest endpoint reads the object from storage and returns `206` slices (`StreamableFile`).
- **Pros:** Full control (auth checks per request, view counting hooks).
- **Cons:** All streaming traffic passes through the API (and the BFF under Strict BFF) — contradicts the diagram and "sem impacto na performance".

### Option C: Adaptive streaming (HLS) produced by the worker
- Worker transcodes into segmented renditions + playlist; player uses HLS.
- **Pros:** Adaptive bitrate; codec normalization.
- **Cons:** Heavy transcoding of up to 10GB inputs, multiple outputs to store, HLS player on the frontend — none of which the phase bullets require (they require duration/metadata extraction and a thumbnail only).

**Recommendation:** **Option A (presigned range-based progressive playback + presigned download)** — it satisfies both bullets with storage-native range support, keeps bytes off the API/BFF as the diagram prescribes, and avoids transcoding the plan does not ask for. Who may obtain these URLs before Phase 04's visibility rules exist is open (OQ-07).

**Decision:** A (presigned range-based playback + presigned download)

---

## TD-11: Video Processing-Status Lifecycle and Failure Handling

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** Phase 03 needs states covering draft → uploading → processing → ready/failed. Phase 04 separately introduces "Fluxo de rascunho → publicação" and public/unlisted visibility, and its panel shows a "status". The model chosen here determines whether Phase 04 extends or reshapes the column. Failure behavior depends on the retry primitives of TD-01.

**Options:**

### Option A: Two orthogonal fields — processing status now, publication status in Phase 04
- Phase 03 adds a processing status (e.g., `uploading` → `processing` → `ready` | `failed`); the video is a draft by virtue of not being published. Phase 04 adds its own publication/visibility fields.
- **Pros:** A ready video can remain a draft, matching the Phase 04 draft→publish flow without reinterpreting states. Each phase owns its own field. Failure is a processing concern only.
- **Cons:** Two fields to combine when Phase 04 computes the panel "status".

### Option B: Single status enum spanning the whole lifecycle
- One column, e.g., `draft_uploading`, `processing`, `ready_draft`, `failed`, later `published`.
- **Pros:** One field to read and filter.
- **Cons:** Mixes processing and publication concerns; Phase 04 must migrate/extend the enum and every combination (e.g., published + reprocessing) becomes a new value.

**Failure handling (applies to either option):** the job is retried with the queue's backoff (TD-01); when attempts are exhausted the worker marks the video `failed` and keeps the original object. Whether a failed video can be reprocessed, deleted, or notified is not defined by the plan (OQ-05).

**Recommendation:** **Option A (orthogonal processing status)** — processing and publication change for different reasons and in different phases; keeping them separate lets Phase 04 add the draft→publish flow without migrating Phase 03 states.

**Decision:** A (orthogonal processing status)

---

## TD-12: Accepted Input Formats and Upload Validation

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Reprodução via streaming (sem necessidade de download completo)"

**Context:** The plan does not restrict input formats (OQ-02), but TD-10 recommends progressive playback of the original file with no transcoding, which only works for containers/codecs browsers can play. With TD-05, the API never sees the bytes, so it can only check what the client *declares* at `initiate` (type, size). The real content is only known once the worker runs ffprobe (TD-08). Cross-layer: the browser file picker/`initiate` contract and the worker's acceptance rule must agree. Depends on TD-05, TD-08, TD-10 and TD-11 (the `failed` state).

**Options:**

### Option A: Browser-playable allowlist, validated twice (declared at initiate + ffprobe in the worker)
- Accept only MP4 (`video/mp4`) and WebM (`video/webm`). `initiate` rejects a declared type outside the list or a declared size over 10GB (400 with a domain code per `phase-02-auth/TD-07`). The worker's ffprobe is authoritative: no video stream, or a container/codec outside the browser-playable set, means the video is marked `failed` with a reason and is not processed further.
- **Pros:** Every `ready` video plays with TD-10's progressive delivery. The cheap check at initiate stops obviously wrong files before 10GB is uploaded. Lying clients are still caught by ffprobe. No re-encoding.
- **Cons:** Rejects common camera/desktop formats (MOV, MKV, AVI) that users may have. An MP4 whose `moov` atom sits at the end starts more slowly (the browser needs an extra range request). Fixing that needs a separate `-movflags +faststart` pass, which is not included.

### Option B: Accept anything ffprobe recognizes as video (no allowlist)
- `initiate` checks only the declared size. The worker accepts any file whose ffprobe output has at least one video stream, and fails otherwise.
- **Pros:** Maximum acceptance; simplest contract.
- **Cons:** `ready` videos may not play in the browser (e.g., MKV, HEVC, AVI), which breaks "Reprodução via streaming" for those uploads unless a transcode is added later.

### Option C: Accept any video and transcode to a browser-safe MP4 rendition
- As B, but the worker also produces an H.264/AAC MP4 rendition that TD-10 then serves.
- **Pros:** Every accepted video plays everywhere.
- **Cons:** Transcoding a file of up to 10GB is CPU- and time-heavy, and it doubles storage per video. It is a processing step the plan does not ask for, and TD-10 chose not to transcode.

**Recommendation:** **Option A (browser-playable allowlist, two-point validation)** — it is the only option consistent with TD-10's no-transcode progressive playback while still satisfying "Reprodução via streaming" for every `ready` video. Validating at `initiate` saves wasted multi-GB uploads, and ffprobe closes the gap left by trusting the client. Option C is the path if broad format support becomes a requirement later.

**Decision:** A (browser-playable allowlist, two-point validation)

---

## TD-13: Abandoned-Upload Cleanup (stale drafts and incomplete multipart uploads)

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance"

**Context:** With TD-06, the draft row exists from `initiate`. With TD-05, a multipart upload exists in storage until `complete` or abort. A client that disappears leaves a row stuck in `uploading` and parts that hold storage (OQ-06; the plan's "Pontos de Atenção" also ask to plan storage growth). TD-03/TD-05 assumed an S3 `AbortIncompleteMultipartUpload` lifecycle rule. **MinIO does not support that lifecycle action** (MinIO S3-compatibility docs). Instead, MinIO expires stale multipart uploads server-side after `MINIO_API_STALE_UPLOADS_EXPIRY` (default `24h`, checked every `6h`). Neither mechanism touches the draft row in PostgreSQL. Cross-component: env/compose (MinIO setting), DB state (TD-11) and the queue (TD-01).

**Options:**

### Option A: Scheduled sweep job driven by the database, with a storage-side backstop
- A repeatable job (BullMQ `upsertJobScheduler`, under TD-01) runs in the worker on a fixed interval. It selects videos still `uploading` past a configured age, calls `AbortMultipartUpload` with the stored key + `uploadId`, and marks the row abandoned (or deletes it). MinIO's stale-upload expiry (local) or an S3 lifecycle rule (AWS) stays on as a backstop for parts with no row. The age threshold is set below the storage expiry, so a resume never targets an upload that storage already discarded.
- **Pros:** DB and storage end consistent. Behaves the same on MinIO and S3, because it uses the stored `uploadId` and does not rely on `ListMultipartUploads`, which MinIO restricts to an exact-key prefix. Reuses the queue and worker already in the phase. Easy to test.
- **Cons:** One more job type and two config values (sweep interval, age threshold). The design depends on TD-01's scheduling primitive (pg-boss has an equivalent `schedule` if TD-01 changes).

### Option B: Storage-side expiry only
- Rely on MinIO's stale-upload expiry (and an S3 lifecycle rule in production). Leave draft rows untouched.
- **Pros:** No application code.
- **Cons:** Rows stay `uploading` forever, pointing at an `uploadId` that no longer exists, so a later resume fails confusingly. The cleanup mechanism differs per provider (server config vs bucket lifecycle). Abandoned rows accumulate for Phase 04's panel.

### Option C: Accept as a documented known gap in Phase 03
- No cleanup now. Abandoned drafts are removed by the owner through Phase 04's video management; storage parts rely on MinIO's default expiry.
- **Pros:** Smallest Phase 03 scope.
- **Cons:** Same stale-row problem as B, until Phase 04 ships deletion. It does not address the "Pontos de Atenção" storage-growth concern.

**Recommendation:** **Option A (DB-driven scheduled sweep + storage-side backstop)** — it is the only option that keeps the draft row and the storage state consistent, and it does not depend on a lifecycle action MinIO lacks. It reuses TD-01's scheduler instead of new infrastructure. The age threshold and MinIO's expiry must be set together so resumable uploads (TD-05) keep a predictable resume window.

**Decision:** A (DB-driven scheduled sweep + storage-side backstop)
**Libraries:** bullmq

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Message Queue Technology | A (BullMQ + Redis via `@nestjs/bullmq`) | A (BullMQ + Redis via `@nestjs/bullmq`) |
| TD-02 | Backend | Object Storage Client Library | A (AWS SDK v3 + presigner) | A (AWS SDK v3 + presigner) |
| TD-03 | Backend | Bucket Layout, Keys and Access Policy | A (single private bucket, per-video prefixes) | A (single private bucket, per-video prefixes) |
| TD-04 | Cross-layer | Presigned-URL Endpoint Addressing | A (internal + public endpoints) | A (internal + public endpoints) |
| TD-05 | Cross-layer | Upload Protocol for up to 10GB | A (direct-to-storage presigned multipart) | A (direct-to-storage presigned multipart) |
| TD-06 | Cross-layer | Draft Pre-registration and Completion Trigger | A (client-driven completion endpoint) | A (client-driven completion endpoint) |
| TD-07 | Backend | Video Worker Runtime Topology | A (same codebase, separate entrypoint/container) | A (same codebase, separate entrypoint/container) |
| TD-08 | Backend | FFmpeg / ffprobe Integration | A (direct `child_process` + OS-packaged FFmpeg) | A (direct `child_process` + OS-packaged FFmpeg) |
| TD-09 | Cross-layer | Unique Per-Video URL Identifier | B (short random public id) | B (short random public id) |
| TD-10 | Cross-layer | Streaming and Download Delivery | A (presigned range-based playback + presigned download) | A (presigned range-based playback + presigned download) |
| TD-11 | Backend | Processing-Status Lifecycle and Failure Handling | A (orthogonal processing status) | A (orthogonal processing status) |
| TD-12 | Cross-layer | Accepted Input Formats and Upload Validation | A (browser-playable allowlist, two-point validation) | A (browser-playable allowlist, two-point validation) |
| TD-13 | Backend | Abandoned-Upload Cleanup | A (DB-driven scheduled sweep + storage-side backstop) | A (DB-driven scheduled sweep + storage-side backstop) |

## Open Questions (not decided by the sources)

- **OQ-01 — Upload screen in Phase 03?** The Phase 03 bullets list no screen; the player and download button are Phase 05. Should Phase 03 deliver a frontend upload UI (as its own slice) or only the backend contract?
- **OQ-02 — Accepted formats/codecs and faststart.** The plan does not restrict input formats. Progressive playback (TD-10) only works for browser-playable codecs/containers. Should uploads be restricted (e.g., MP4/WebM), and should the worker remux with `-movflags +faststart`?
- **OQ-03 — Which metadata to persist.** The plan says "duração e metadados" without listing fields (resolution, codec, bitrate, size?).
- **OQ-04 — Limits and policies.** Exact max size enforcement (10GB per the plan — validated at initiate from declared size?), part size, presigned URL expiry for upload and playback, and per-user concurrent uploads.
- **OQ-05 — Failure policy.** Number of attempts/backoff, whether failed videos can be reprocessed or deleted by the owner, and whether the user is notified.
- **OQ-06 — Abandoned uploads.** Retention days for the `AbortIncompleteMultipartUpload` lifecycle rule and what happens to the draft row of an upload never completed.
- **OQ-07 — Access to playback/download URLs before Phase 04.** Visibility (public/unlisted) and publication arrive in Phase 04; in Phase 03, should URLs be issued only to the owner, or to anyone for `ready` videos?
- **OQ-08 — Thumbnail frame choice.** Which frame (fixed second vs. percentage of duration) — "a partir de um frame do vídeo" does not specify.
- **OQ-09 — Storage growth/cost.** "Pontos de Atenção" ask to plan storage growth and costs from the start; no quota or retention policy is defined.

## Sources & Verification Notes

- **context7 was not available in this session** (not configured in `.mcp.json`), contrary to the `CLAUDE.md` lookup rule. Library facts were taken from official documentation instead: NestJS Queues (`docs.nestjs.com/techniques/queues`), BullMQ guides (retrying failing jobs, going to production, sandboxed processors), pg-boss (`github.com/timgit/pg-boss`, `pgboss.io`), NestJS RabbitMQ transport, AWS S3 user guide (quotas, multipart overview, presigned upload) and `GetObject` API, MDN Range requests, tus protocol and `tus-node-server`, `ffprobe` docs, FFmpeg formats docs, `node-fluent-ffmpeg` repository. Re-check against context7 in `/plan-context` if it becomes available.
- **TD-12/TD-13 addendum (2026-12-19, context7 now available):** verified via context7 `/minio/docs` (S3 API compatibility: "The `AbortIncompleteMultipartUpload` lifecycle action is not supported with `PutBucketLifecycle`"; `ListMultipartUploads` requires the exact object name as prefix), `/minio/minio` (config `api.stale_uploads_expiry` default `24h`, `stale_uploads_cleanup_interval` default `6h`, env `MINIO_API_STALE_UPLOADS_EXPIRY`), `/websites/bullmq_io` (Job Schedulers, `upsertJobScheduler` with `pattern`/`every`, replacing v5 repeatable jobs), and `/websites/ffmpeg_documentation` (`movflags faststart` is a second pass that moves the `moov` atom, not enabled by default). **Impact on TD-03/TD-05:** their mention of an `AbortIncompleteMultipartUpload` lifecycle rule holds on AWS S3 only; on MinIO the equivalent is the server-side stale-upload expiry (see TD-13). OQ-02 is now addressed by TD-12 and OQ-06 by TD-13.
- **Not confirmed in the fetched pages (verify before implementation):** presigning `UploadPart` with `@aws-sdk/s3-request-presigner`; bucket CORS `ExposeHeaders: ETag` requirement for browser multipart; MinIO-specific behavior of presigned multipart, CORS and lifecycle; whether `response-content-disposition` applies to `206` responses; `-ss`/`-frames:v 1` frame-extraction guidance (FFmpeg wiki blocked automated access).
