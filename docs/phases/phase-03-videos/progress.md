# phase-03-videos — Progress

**Status:** completed
**SIs:** 10/10 completed

### SI-03.1 — Infra: Redis, MinIO, FFmpeg e configuração de storage/fila/vídeos
- **Status:** completed
- **Tests:** 10 passing (`src/config/env.validation.integration-spec.ts`)
- **Observations:**
  - **Images:** `minio/minio` and `minio/mc` are no longer pullable from Docker Hub/Quay (pull access denied / 401). Used Chainguard builds of the same binaries: `cgr.dev/chainguard/minio` (RELEASE.2026-12-14) and `cgr.dev/chainguard/minio-client`. The mc image has no shell, so `minio-init` uses `MC_HOST_local` + a single `mb --ignore-existing` (bucket created private, no anonymous policy; anonymous GET returns 403).
  - **CORS / ETag (open point from the plan):** verified empirically. With `MINIO_API_CORS_ALLOW_ORIGIN=http://localhost:3001`, preflight `PUT` from that origin returns 204 with `Access-Control-Allow-Origin`, other origins get no CORS headers, and responses carry `Access-Control-Expose-Headers` including `Etag` by default. No bucket CORS call is needed (MinIO does not support `PutBucketCors`, per context7 `/minio/docs`).
  - Added a Compose-only key `FRONTEND_ORIGIN` (default `http://localhost:3001`, the Phase 02 frontend port) to feed `MINIO_API_CORS_ALLOW_ORIGIN`. `MINIO_API_STALE_UPLOADS_EXPIRY` is fixed at `24h` until SI-03.10 introduces `STORAGE_STALE_UPLOADS_EXPIRY_HOURS`.
  - OQ-04 defaults chosen (env + Joi): part size 16 MiB (Joi enforces 5 MiB–5 GiB; first set to 64 MiB, then lowered in SI-03.6, see there), presigned TTL 3600 s, upload max age 12 h (below MinIO's 24 h), sweep every 60 min, thumbnail offset 5 s. `S3_PUBLIC_ENDPOINT` is required (browser-facing, `http://localhost:9000` in dev per TD-04).
  - Installed `bullmq@^6.9.0`, `@nestjs/bullmq@^12.0.2`, `@aws-sdk/client-s3@^3.1194.0`, `@aws-sdk/s3-request-presigner@^3.1194.0`; ffmpeg/ffprobe 5.1.9 (Debian 12 package) in `Dockerfile.dev`.
  - AC check: `node dist/main` with `S3_ACCESS_KEY` empty fails with `Config validation error: "S3_ACCESS_KEY" is not allowed to be empty`. App boot over the Windows mount takes ~90 s.

### SI-03.2 — StorageModule com clientes S3 interno e público
- **Status:** completed
- **Tests:** 8 passing (`storage.module.spec.ts` 1, `storage.service.integration-spec.ts` 7, real MinIO)
- **Observations:**
  - **Range + Content-Disposition (open point from the plan):** verified on MinIO. A presigned download URL with `response-content-disposition` keeps `Content-Disposition: attachment` on `206 Partial Content` range responses (covered by a test).
  - Both S3 clients use `requestChecksumCalculation`/`responseChecksumValidation: 'WHEN_REQUIRED'`. This is a precaution for third-party S3 (the SDK's default can add checksum parameters to presigned part URLs that a browser PUT would not match); not reproduced as a failure here.
  - The download disposition adds an RFC 5987 `filename*` next to the ASCII `filename="…"` fallback, so non-ASCII video titles still produce a valid header.
  - Test helper `src/test/s3-browser.ts` simulates the browser: it keeps the public host (`localhost:9000`, part of the signature) in the `Host` header but connects to `minio:9000`, because `localhost` does not reach MinIO from inside the container.
  - `listParts` paginates with `PartNumberMarker` (a 10 GB upload at the 5 MiB minimum part size would exceed the 1000-part page).

### SI-03.3 — Entidade Video, migration e gerador de public id
- **Status:** completed
- **Tests:** 11 passing (`video.entity.integration-spec.ts` 6, `public-id.util.spec.ts` 2, `migrations.integration-spec.ts` 3)
- **Observations:**
  - Migration generated with the TypeORM CLI (`1797780865757-CreateVideos.ts`) and applied to the dev DB. Timestamps use `timestamptz` as the Data Model says (Phase 01/02 tables use `timestamp`).
  - `size_bytes` (bigint) and `duration_seconds` (numeric) get a transformer, since `pg` returns both as strings.
  - Added `Video` to the entity arrays of the existing test data sources and to `cleanAllTables` (`src/test/create-test-data-source.ts`). Without it, `Channel.videos` metadata fails to resolve in every earlier suite.
  - `migrations.integration-spec.ts`: the table drops in `beforeAll` were run with `Promise.all`. With the new `videos → channels` FK that deadlocked in PostgreSQL, so the drops now run one after another.
  - The retry on a `public_id` unique violation sits where videos are created, in `VideosService.initiateUpload` (SI-03.5). The util only generates the id (9 random bytes → base64url, first 11 chars).

### SI-03.4 — QueueModule (BullMQ) com as filas de vídeo
- **Status:** completed
- **Tests:** 1 passing (`queue.module.spec.ts`, real Redis: both queues `waitUntilReady`)
- **Observations:**
  - **Version deviation (`@nestjs/bullmq`):** `library-refs.md` pins `^12.0.2`, but 12.x is ESM-only (`"type": "module"`), and Jest (ts-jest, CommonJS) cannot load it (`Jest encountered an unexpected token` on import). Installed `@nestjs/bullmq@^11.0.5` instead. It is CommonJS, has peers `@nestjs/common`/`@nestjs/core` `^10 || ^11`, and supports `bullmq ^6`. Its API (`BullModule.forRootAsync`, `registerQueue`, `@InjectQueue`, `@Processor`/`WorkerHost`) is the one in library-refs.
  - **Extra dependency `ioredis@^5.11.1`:** `bullmq` 6 made `ioredis` an optional peer (it can also run on node-redis or pg). With connection options and no `ioredis` installed, it fails with `BullMQ could not load the optional 'ioredis' package`.
  - Queue names, job names, the scheduler id and the default `process-video` options (`attempts: 3`, exponential backoff 1000 ms, `removeOnComplete: 1000`, `removeOnFail: 5000`) live in `src/queue/queue.constants.ts`. Two ACs are checked in SI-03.5, where `QueueModule` is first imported by the app (via `VideosModule`): that the API boots against Redis, and that the job lands in Redis with `attempts = 3`.

### SI-03.5 — VideosService: fluxo de upload (initiate, parts, complete)
- **Status:** completed
- **Tests:** 24 passing (`videos.service.spec.ts` 19, `videos.service.integration-spec.ts` 4 on real Postgres/MinIO/Redis, `videos.module.spec.ts` 1)
- **Observations:**
  - Draft creation order: the service generates the video `id` (UUID) first, so `storage_key = videos/{id}/original` is known before `CreateMultipartUpload`. Then it inserts the row, retrying with a new `public_id` up to 5 times on a unique violation. If the insert fails for another reason, it aborts the multipart upload (compensation) and rethrows.
  - `completeUpload` moves the status with a conditional `UPDATE … WHERE processing_status = 'uploading'`. A concurrent second completion gets `VIDEO_NOT_UPLOADING` and does not enqueue a duplicate job.
  - **`partNumbers` above `partCount`:** the Validation Rules require `1..partCount`, but that bound depends on the stored video, so it cannot be a DTO rule. Added `InvalidPartNumbersException` (`errorCode: VALIDATION_ERROR`, 400) to answer it as the "400 validation error" of the API contract. It is not a new catalog code.
  - A user without a channel throws a plain `Error` (internal invariant: Phase 02 creates the channel at registration). It is not a catalog error.
  - SI-03.4 AC confirmed here: the queued `process-video` job in Redis has `attempts: 3` and `backoff: { type: 'exponential', delay: 1000 }`, with `data.videoId` equal to the row id (integration test).

### SI-03.6 — Endpoints de upload (VideosController)
- **Status:** completed
- **Tests:** 19 passing (`test/videos-upload.e2e-spec.ts` 9 scenarios from `specs/videos-upload.plan.md`, `src/openapi-export.integration-spec.ts` 10 incl. the new `/videos` check)
- **Observations:**
  - **Default part size lowered to 16 MiB (from the 64 MiB set in SI-03.1):** the test spec and AC #4 sign `partNumbers: [1, 2]` for the 50 MB video (`sizeBytes: 52428800`), and the Validation Rules require each number to be within `1..partCount`. With 64 MiB that video has a single part, so the request is a 400. 16 MiB gives 4 parts here and 640 parts for 10 GiB (S3 limit 10,000), and smaller parts also lose less on a failed connection. Changed `.env`, `.env.example`, the Joi default and `videos.config.ts`.
  - `expiresAt` is serialized as ISO-8601 in the controller. `GET …/upload/parts` maps the storage `size` to the contract's `sizeBytes`.
  - `CompleteUploadDto` enforces strictly ascending `partNumber` with a custom `class-validator` constraint (Validation Rules). Unique `partNumbers` in `SignUploadPartsDto` use `@ArrayUnique`.
  - `openapi.json` regenerated with `npm run openapi:export` (additions only: 3 paths / 4 operations + response DTOs).
  - **Out of scope (pre-existing):** `npm run openapi:export` runs through `ts-node`, which does not apply the `@nestjs/swagger` CLI plugin. Request DTO schemas in `openapi.json` therefore come out with empty `properties` (the committed `RegisterDto` is already `{ properties: {} }`), and the new `InitiateUploadDto`/`SignUploadPartsDto`/`CompleteUploadDto` have the same gap. Response DTOs use explicit `@ApiProperty` and are complete. Suggested as a separate task: run the export from the built `dist` or with the plugin as a ts-node transformer.

### SI-03.7 — MediaProbeService: ffprobe, validação de formato e thumbnail
- **Status:** completed
- **Tests:** 20 passing (`media-probe.service.spec.ts` 15 with `spawn` mocked, `media-probe.service.integration-spec.ts` 5 on real binaries with `lavfi testsrc`/`sine` fixtures)
- **Observations:**
  - ffprobe's `format_name` lists aliases (`mov,mp4,m4a,3gp,3g2,mj2` for MP4 and `matroska,webm` for both MKV and WebM). The check splits it on `,` and matches the container name exactly. MKV/h264 is still rejected because `h264` is not in the WebM codec set. This follows TD-12 as written: MKV with vp8/vp9/av1 also reports `webm` and would be accepted.
  - Constants without an env key (the plan defines none): `MEDIA_COMMAND_TIMEOUT_MS` = 5 min per ffprobe/ffmpeg run, after which it gets `SIGKILL` and a `MediaProcessingError`; stderr is truncated to its last 2000 chars in the error; thumbnail width 640. They live in `src/media/media.constants.ts`.
  - The thumbnail seek uses `-ss` before `-i` (fast input seek). The offset is `min(VIDEO_THUMBNAIL_OFFSET_SECONDS, duration/2)` (5 s default; 1.5 s for the 3 s fixture).

### SI-03.8 — Worker: entrypoint separado e VideoProcessor
- **Status:** completed
- **Tests:** 12 passing (`video.processor.spec.ts` 8, `video.processor.integration-spec.ts` 3 on real DB/MinIO/FFmpeg, `worker.module.spec.ts` 1) + live check through the `video-worker` container
- **Observations:**
  - **Live check against the running `video-worker`:** three uploads went through the real API service, MinIO and Redis. The MP4/h264 ended `ready` with duration 3, 320×240, `h264`, `mov,mp4,…`, `thumbnail_key` and `processed_at` set, and `videos/{id}/thumbnail.jpg` (16 KiB) is in the bucket. The MKV ended `failed`/`UNSUPPORTED_VIDEO_CONTENT` after attempt 1/3. Random bytes declared as MP4 ended `failed`/`PROCESSING_FAILED` after attempts 1/3, 2/3 and 3/3 (worker logs).
  - **Non-retryable BullMQ error (open point):** `UnrecoverableError` from `bullmq` (context7 `/websites/bullmq_io`, v6 API). The processor marks `UNSUPPORTED_VIDEO_CONTENT` first and then throws it. `@OnWorkerEvent('failed')` marks `PROCESSING_FAILED` only when `attemptsMade >= opts.attempts` and the error is not `UnrecoverableError`. Both transitions are conditional on `processing_status = 'processing'`.
  - **Security fix found in the live check:** ffprobe's stderr echoes its input, the presigned GET URL with its signature, into the error message. That message goes to the worker logs and to the job's `failedReason` in Redis. `MediaProbeService` now redacts URL query strings (`?<redacted>`) before building `MediaProcessingError`, with a unit test; `media-probe.service.spec.ts` now has 17 tests.
  - **Test isolation from the running worker:** Jest uses the same Redis as `video-worker`, so tests now enqueue on Redis logical DB 1. A new optional key `REDIS_DB` (Joi 0..15, default 0, passed to the BullMQ connection) is set to 1 by `src/test/jest-queue-isolation.ts`, which runs before `dotenv/config` in both Jest configs. Without it the worker would consume test jobs and write to test rows.
  - **Worker build output:** `start:worker:dev` builds with `tsconfig.worker.json` into `dist-worker/` (in `.gitignore`). `nest-cli.json` has `deleteOutDir: true`, so two watch builds sharing `dist/` would wipe each other's output. `npm run build` still emits `dist/worker.js` for `start:worker`. First watch compile of the worker over the Windows mount took about 9 min.
  - **Small refactor so API and worker share config:** `ConfigModule` options moved to `src/config/config-module.options.ts` and `TypeORM` options to `src/database/typeorm-module.options.ts`. `AppModule` uses both, with the same values as before. `WorkerModule` registers `TypeOrmModule.forFeature([Video, Channel, User])` because `Video`'s relation chain needs that metadata.
  - `VideoProcessor` is registered only in `WorkerModule`, never in the API's `VideosModule`, so the API process does not consume jobs.

### SI-03.9 — Endpoints de leitura, streaming e download
- **Status:** completed
- **Tests:** 32 passing (`videos.service.spec.ts` now 27, with 8 new read/stream/download branches; `test/videos-playback.e2e-spec.ts` 5 scenarios from `specs/videos-playback.plan.md`)
- **Observations:**
  - Renamed the SI-03.5 owner lookup to `findOwned`, the name the plan uses. `getStreamUrl`/`getDownloadUrl` share a `findReadyVideo` guard (`VIDEO_NOT_READY`). `expiresAt` = now + `VIDEO_PRESIGNED_URL_TTL_SECONDS`, serialized as ISO-8601 in the controller.
  - `thumbnailUrl` is presigned only when `processing_status = ready` and `thumbnail_key` is set; otherwise it is `null`.
  - E2E confirms against MinIO: the stream URL answers `Range: bytes=0-1023` with `206`, `Content-Range: bytes 0-1023/<size>` and a 1024-byte body. The download URL answers with `Content-Disposition: attachment; filename="aula.mp4"` (plus the RFC 5987 `filename*`).
  - `test/jest-e2e.json` has `rootDir: "."` (= `test/`), so the queue-isolation setup file is referenced as `<rootDir>/../src/test/jest-queue-isolation.ts`.
  - `openapi.json` regenerated: 7 `/videos` operations with their documented response codes.

### SI-03.10 — Limpeza de uploads abandonados (sweep agendado)
- **Status:** completed
- **Tests:** 9 passing (`abandoned-upload-sweep.processor.spec.ts` 5, `abandoned-upload-sweep.processor.integration-spec.ts` 3 on real DB/MinIO/Redis, plus 1 new Joi rule test in `env.validation.integration-spec.ts`) + live check in Redis
- **Observations:**
  - **Scheduler registration:** a separate `AbandonedUploadSweepScheduler` provider (`OnApplicationBootstrap`, worker only) calls `upsertJobScheduler('abandoned-upload-sweep', { every: VIDEO_SWEEP_INTERVAL_MINUTES*60000 }, { name: 'sweep-abandoned-uploads', data: {}, opts: { removeOnComplete: 100, removeOnFail: 100 } })`. It is separate so the processor only sweeps. Retention 100/100 is my choice; the plan has none for this job.
  - **Live check:** after `docker compose restart video-worker`, Redis DB 0 has a single entry in `bull:video-maintenance:repeat` (`abandoned-upload-sweep`). The first sweep run completed and the next one is delayed by 60 min.
  - The sweep keeps going when one abort fails with an error other than `NoSuchUpload`. It logs that video, leaves it `uploading` for the next run and reports `{ abandoned, errors }` as the job result. The `failed` transition is conditional on `processing_status = 'uploading'`, so a completion racing the sweep wins.
  - `STORAGE_STALE_UPLOADS_EXPIRY_HOURS=24` added to `.env`/`.env.example` and Joi (default 24). Compose composes `MINIO_API_STALE_UPLOADS_EXPIRY=${STORAGE_STALE_UPLOADS_EXPIRY_HOURS:-24}h`, and Joi enforces `VIDEO_UPLOAD_MAX_AGE_HOURS < STORAGE_STALE_UPLOADS_EXPIRY_HOURS` with `Joi.ref`.
  - The integration spec builds the sweep processor by hand. Registering it as a provider next to `BullModule` would start a real worker on `video-maintenance` racing the test.

## Final verification (2026-12-20)

- Unit + integration: `docker compose exec nestjs-api npm test -- --runInBand --testTimeout=60000 --forceExit` → 38 suites, 244 tests passed.
- E2E: `docker compose exec nestjs-api npm run test:e2e -- --runInBand --testTimeout=60000 --forceExit` → 5 suites, 66 tests passed (incl. `videos-upload` 9, `videos-playback` 5).
- `npx tsc --noEmit` → exit 0.
- `npm run lint` → exit 0, 0 errors. The 23 warnings are pre-existing (`no-unsafe-argument` in `src/auth/auth.service.spec.ts` / `auth.service.integration-spec.ts`).
- `npm run build` → exit 0; `dist/main.js` and `dist/worker.js` emitted, and `node dist/worker` boots (`Video worker started`).
- Compose: `db`, `mailpit`, `redis`, `minio`, `nestjs-api`, `video-worker` running; `minio-init` exited 0.

### Follow-ups (out of scope)

- `npm run openapi:export` runs through `ts-node` without the `@nestjs/swagger` CLI plugin, so request DTO schemas in `openapi.json` have empty `properties`. This was already true of `RegisterDto` before this phase.
- `npm run test:e2e` has no `--runInBand` in `package.json`, although `nestjs-project/CLAUDE.md` says it is "already configured". This phase ran it with `-- --runInBand`.
- Jest needs `--forceExit` (open handles at the end of runs). This was already the case before this phase; BullMQ connections add to it.
- The worker's watch build over the Windows bind mount takes about 9 minutes on first compile, and a cold API boot about 90 s.

