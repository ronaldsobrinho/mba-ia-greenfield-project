---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.9
target_file: test/videos-playback.e2e-spec.ts
---

# Videos Read, Stream and Download Endpoints — Test Plan

## Application Overview

These endpoints give the owner of a video its state and extracted metadata (`GET /videos/{publicId}`). They also issue short-lived presigned URLs on the public storage host for progressive playback via HTTP Range (`…/stream`) and for download with `Content-Disposition: attachment` (`…/download`). Video bytes never pass through the API. In Phase 03 every route is owner-only: non-owners get `404 VIDEO_NOT_FOUND`, anonymous callers get `401`, and stream/download require `processingStatus: "ready"` (`409 VIDEO_NOT_READY` otherwise).

## Test Scenarios

### 1. Ler vídeo (GET /videos/{publicId})

**Setup:** `beforeEach` cleans all tables (`cleanAllTables`). Bootstrap `Test.createTestingModule({ imports: [AppModule] })` with the global `ValidationPipe` + `DomainExceptionFilter` / `ValidationExceptionFilter`, as in `test/auth.e2e-spec.ts`. Create a confirmed user + channel, log in, and seed `videos` rows directly through the repository. For a `ready` video, upload a small MP4 fixture and a JPEG thumbnail to the Compose `minio` bucket at `storage_key` / `thumbnail_key`.

#### 1.1. get-video-returns-state-and-metadata

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. GET /videos/{publicId} de um vídeo `processing` com o token do dono
    - expect: status `200` with `processingStatus: "processing"`, `sizeBytes`, `createdAt`, and `thumbnailUrl: null`
  2. GET /videos/{publicId} de um vídeo `ready` (metadados preenchidos) com o token do dono
    - expect: status `200` with `processingStatus: "ready"` and `durationSeconds`, `width`, `height`, `videoCodec`, `containerFormat` equal to the seeded values
    - expect: `thumbnailUrl` is a URL on the `S3_PUBLIC_ENDPOINT` host
  3. GET /videos/{publicId} de um vídeo `failed`
    - expect: status `200` with `processingStatus: "failed"` and `failureReason` equal to the seeded value

### 2. Streaming (GET /videos/{publicId}/stream)

**Setup:** same as group 1.

#### 2.1. stream-url-supports-range-requests

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. GET /videos/{publicId}/stream de um vídeo `ready` com o token do dono
    - expect: status `200` with `url` (host = `S3_PUBLIC_ENDPOINT`) and an ISO-8601 `expiresAt`
  2. GET na `url` retornada, direto no storage, com header `Range: bytes=0-1023`
    - expect: storage responds `206` with `Content-Range: bytes 0-1023/<size>` and a 1024-byte body

#### 2.2. stream-requires-ready-video

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. GET /videos/{publicId}/stream de um vídeo `processing` com o token do dono
    - expect: status `409` with `error: "VIDEO_NOT_READY"`
  2. GET /videos/{publicId}/download do mesmo vídeo
    - expect: status `409` with `error: "VIDEO_NOT_READY"`

### 3. Download (GET /videos/{publicId}/download)

**Setup:** same as group 1, with `original_filename = "aula.mp4"` on the seeded `ready` video.

#### 3.1. download-url-forces-attachment

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. GET /videos/{publicId}/download de um vídeo `ready` com o token do dono
    - expect: status `200` with `url` and `expiresAt`
  2. GET na `url` retornada, direto no storage
    - expect: storage responds `200` with header `Content-Disposition: attachment; filename="aula.mp4"`

### 4. Autorização (as três rotas)

**Setup:** same as group 1, plus a second confirmed user (with their own channel and token) and a `ready` video owned by the first user.

#### 4.1. read-routes-are-owner-only

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-20T13:13:47Z

**Steps:**
  1. GET /videos/{publicId}, GET /videos/{publicId}/stream e GET /videos/{publicId}/download com o token do segundo usuário
    - expect: each returns `404` with `error: "VIDEO_NOT_FOUND"`
  2. As mesmas três rotas sem header `Authorization`
    - expect: each returns `401`
  3. GET /videos/unknown-public-id com o token do dono
    - expect: `404` with `error: "VIDEO_NOT_FOUND"` (same response as a non-owner — no existence disclosure)
