# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, Redis, MinIO, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`
- **Redis:** `docker compose exec redis redis-cli ping` — expect `PONG`
- **MinIO:** `curl -s -o /dev/null -w "%{http_code}" http://localhost:9000/minio/health/live` — expect `200`; `docker compose ps -a minio-init` must show `Exited (0)` (bucket created)

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers (API, worker, db, mailpit, redis, minio, minio-init)
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000`
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `mailpit` — SMTP `1025`, UI `8025`
- `redis` — Redis 8 (BullMQ queues), port `6379`, `noeviction` + AOF
- `minio` — MinIO (S3 API `9000`, console `9001`); image `cgr.dev/chainguard/minio` because the official `minio/minio` image is no longer pullable
- `minio-init` — one-shot: creates the private bucket `${S3_BUCKET}` and exits 0
- `video-worker` — same image and codebase as the API, runs `npm run start:worker:dev` (consumes the video queues; no port)

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs db
docker compose logs video-worker

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build
npm run start:worker                     # Run compiled worker (dist/worker.js)
npm run start:worker:dev                 # Worker in watch mode (builds into dist-worker/) — the video-worker service already runs it

npm test                                 # Unit tests
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (script already has --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

Tests that touch videos need the Compose `redis` and `minio` services running (real queue and storage, never mocked in integration/e2e). Jest's BullMQ connection uses Redis logical DB `1` (`src/test/jest-queue-isolation.ts`, loaded before `dotenv/config` in both Jest configs), so the running `video-worker` (DB `0`) never consumes test jobs. Do not remove that setup file.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `start:worker`, `start:worker:dev`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## Videos (Phase 03)

Plan: `docs/phases/phase-03-videos/` (SIs, Technical Specs, `progress.md`). Decisions: `docs/decisions/technical-decisions-phase-03-videos.md`.

Modules:

- `src/videos/` — `Video` entity (`videos` table, FK to `channels`), `VideosController` (`/videos`, owner-only, JWT), `VideosService` (upload handshake, read/stream/download), `VideoProcessor` (worker only), abandoned-upload sweep processor + scheduler (worker only), `public-id.util.ts`.
- `src/storage/` — `StorageService` with two S3 clients: internal (`S3_INTERNAL_ENDPOINT`, used for every call from containers) and public (`S3_PUBLIC_ENDPOINT`, used **only** to sign browser-facing URLs).
- `src/queue/` — `QueueModule` (BullMQ over Redis); queue/job names, scheduler id and `process-video` options in `queue.constants.ts`.
- `src/media/` — `MediaProbeService` (ffprobe/ffmpeg via `child_process`): format allowlist, metadata, thumbnail. URLs are logged without their query string (presigned signatures must never reach logs or job failure reasons).
- `src/worker.ts` + `src/worker.module.ts` — worker entrypoint. `VideoProcessor` and the sweep are registered **only** in `WorkerModule`; the API never consumes jobs. API and worker share `src/config/config-module.options.ts` and `src/database/typeorm-module.options.ts`.

Flow: `POST /videos` creates the draft (`uploading`) and the multipart upload → the browser PUTs parts to presigned URLs (`POST/GET /videos/:publicId/upload/parts`) → `POST /videos/:publicId/upload/complete` completes it, sets `processing` and enqueues `process-video` → the worker sets `ready` (metadata + `thumbnail.jpg`) or `failed` (`UNSUPPORTED_VIDEO_CONTENT` without retry via `UnrecoverableError`; `PROCESSING_FAILED` after 3 attempts). The sweep marks stale `uploading` drafts as `failed` and aborts their multipart uploads.

Environment keys (validated by Joi in `src/config/env.validation.ts`; defaults in `.env.example`):

- Queue: `REDIS_HOST` (`redis`), `REDIS_PORT`, `REDIS_DB`.
- Storage: `S3_INTERNAL_ENDPOINT` (`http://minio:9000`), `S3_PUBLIC_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `STORAGE_STALE_UPLOADS_EXPIRY_HOURS` (feeds MinIO's `MINIO_API_STALE_UPLOADS_EXPIRY` in Compose).
- Videos: `VIDEO_UPLOAD_PART_SIZE_BYTES` (16 MiB), `VIDEO_PRESIGNED_URL_TTL_SECONDS` (3600), `VIDEO_UPLOAD_MAX_AGE_HOURS` (12; Joi requires it to be lower than `STORAGE_STALE_UPLOADS_EXPIRY_HOURS`), `VIDEO_SWEEP_INTERVAL_MINUTES` (60), `VIDEO_THUMBNAIL_OFFSET_SECONDS` (5).
- Compose only: `FRONTEND_ORIGIN` (MinIO CORS origin, default `http://localhost:3001`).

`S3_PUBLIC_ENDPOINT` is the only host value that is not a Compose service name — see the root `CLAUDE.md` → "Docker Networking".

Library notes: `@nestjs/bullmq` is pinned to `^11.0.5` (12.x is ESM-only and Jest cannot load it); `ioredis` is an explicit dependency (bullmq 6 no longer installs it). FFmpeg/ffprobe come from `Dockerfile.dev`.

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
