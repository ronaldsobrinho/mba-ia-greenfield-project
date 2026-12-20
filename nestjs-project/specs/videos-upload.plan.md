---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.6
target_file: test/videos-upload.e2e-spec.ts
---

# Videos Upload Endpoints — Test Plan

## Application Overview

The upload handshake lets an authenticated user send a video of up to 10GB straight to object storage, with no video bytes passing through the API. Steps:
1. `POST /videos` validates the declared type/size, pre-registers the video as a draft (`processingStatus: "uploading"`) on the caller's channel, and opens an S3 multipart upload.
2. `POST /videos/{publicId}/upload/parts` returns presigned `UploadPart` URLs on the public storage host, and `GET /videos/{publicId}/upload/parts` lists the parts already stored, for resume.
3. `POST /videos/{publicId}/upload/complete` finishes the multipart upload, moves the video to `processing`, and enqueues the `process-video` job.

Every route is owner-only. Non-owners get `404 VIDEO_NOT_FOUND`, and domain errors use the `{ statusCode, error, message }` envelope.

## Test Scenarios

### 1. Iniciar upload (POST /videos)

**Setup:** `beforeEach` cleans all tables (`cleanAllTables`). Bootstrap `Test.createTestingModule({ imports: [AppModule] })` with the global `ValidationPipe` + `DomainExceptionFilter` / `ValidationExceptionFilter`, as in `test/auth.e2e-spec.ts`. Create a confirmed user + channel and log in to obtain an access token. Storage is the Compose `minio` service; the queue is the Compose `redis` service.

#### 1.1. initiate-upload-creates-draft

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. POST /videos com `Authorization: Bearer <token>` e body `{ "filename": "aula.mp4", "contentType": "video/mp4", "sizeBytes": 52428800 }`
    - expect: status `201`
    - expect: body has a non-empty string `publicId`, `title: "aula"`, `processingStatus: "uploading"`, an integer `partSize` and `partCount = ceil(52428800 / partSize)`
    - expect: DB has exactly 1 row in `videos` for the user's channel, with `processing_status = 'uploading'` and `upload_id` not null

#### 1.2. initiate-upload-requires-authentication

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. POST /videos sem header `Authorization`, com o mesmo body válido do cenário 1.1
    - expect: status `401`
    - expect: no row is created in `videos`

#### 1.3. initiate-upload-rejects-unsupported-format

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. POST /videos com token válido e body `{ "filename": "aula.avi", "contentType": "video/x-msvideo", "sizeBytes": 52428800 }`
    - expect: status `400`
    - expect: body `{ statusCode: 400, error: "UNSUPPORTED_VIDEO_FORMAT" }` (with `message`)
    - expect: no row is created in `videos`
  2. POST /videos com token válido e body `{ "filename": "aula.mp4", "contentType": "video/mp4", "sizeBytes": 10737418241 }`
    - expect: status `400` with `error: "VIDEO_TOO_LARGE"`

#### 1.4. initiate-upload-validation-wiring

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. POST /videos com token válido e body `{ "contentType": "video/mp4", "sizeBytes": 52428800 }` (sem `filename`)
    - expect: status `400` validation error (proves `ValidationPipe` is wired for this endpoint)

### 2. Assinar e listar partes (POST|GET /videos/{publicId}/upload/parts)

**Setup:** same as group 1, plus a video initiated via `POST /videos` by the logged-in owner.

#### 2.1. sign-parts-returns-public-urls

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. POST /videos/{publicId}/upload/parts com token do dono e body `{ "partNumbers": [1, 2] }`
    - expect: status `200`
    - expect: `parts` has 2 items with `partNumber` 1 and 2, and each `url` points to the host of `S3_PUBLIC_ENDPOINT` (never the internal service name)
    - expect: `expiresAt` is an ISO-8601 string in the future

#### 2.2. list-parts-after-uploading-one

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. PUT ≥5 MiB bytes on the URL returned for `partNumber: 1` (direct HTTP call to storage)
    - expect: storage responds `200` with an `ETag` header
  2. GET /videos/{publicId}/upload/parts com token do dono
    - expect: status `200` and `parts` contains exactly `partNumber: 1` with the same `etag`

### 3. Concluir upload (POST /videos/{publicId}/upload/complete)

**Setup:** same as group 2. Initiate a small video (`sizeBytes` = single part ≤ `partSize`), sign part 1, and PUT its bytes to storage, keeping the `ETag`.

#### 3.1. complete-upload-moves-to-processing

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. POST /videos/{publicId}/upload/complete com token do dono e body `{ "parts": [{ "partNumber": 1, "etag": "<etag>" }] }`
    - expect: status `202` with body `{ publicId, processingStatus: "processing" }`
    - expect: DB row has `processing_status = 'processing'`, `uploaded_at` not null and `upload_id` null
    - expect: the `video-processing` queue holds a `process-video` job whose data `videoId` equals the row's `id`
  2. POST /videos/{publicId}/upload/complete again with the same body
    - expect: status `409` with `error: "VIDEO_NOT_UPLOADING"`

#### 3.2. complete-upload-rejects-invalid-parts

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. POST /videos/{publicId}/upload/complete com token do dono e body `{ "parts": [{ "partNumber": 1, "etag": "\"not-a-real-etag\"" }] }`
    - expect: status `400` with `error: "INVALID_UPLOAD_PARTS"`
    - expect: DB row keeps `processing_status = 'uploading'`

### 4. Isolamento por dono (rotas …/upload/*)

**Setup:** same as group 1, plus a second confirmed user (with their own channel and token) and a video initiated by the first user.

#### 4.1. upload-routes-hide-other-owners-videos

**Covers AC:** #6
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. POST /videos/{publicId}/upload/parts com o token do segundo usuário e body `{ "partNumbers": [1] }`
    - expect: status `404` with `error: "VIDEO_NOT_FOUND"`
  2. GET /videos/{publicId}/upload/parts com o token do segundo usuário
    - expect: status `404` with `error: "VIDEO_NOT_FOUND"`
  3. POST /videos/{publicId}/upload/complete com o token do segundo usuário e body `{ "parts": [{ "partNumber": 1, "etag": "x" }] }`
    - expect: status `404` with `error: "VIDEO_NOT_FOUND"`
  4. POST /videos/unknown-public-id/upload/parts com o token do primeiro usuário
    - expect: status `404` with `error: "VIDEO_NOT_FOUND"` (same response as a non-owner — no existence disclosure)
