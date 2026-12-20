---
libs:
  bullmq:
    version: "^6.9.0"
    context7_id: "/websites/bullmq_io"
    fetched_at: "2026-12-19T22:05:17-03:00"
  "@nestjs/bullmq":
    version: "^11.0.5"  # 12.0.2 is ESM-only and Jest cannot load it; see progress.md SI-03.4
    context7_id: "/nestjs/docs.nestjs.com"
    fetched_at: "2026-12-19T22:05:17-03:00"
  "@aws-sdk/client-s3":
    version: "^3.1194.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-19T22:05:17-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1194.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-19T22:05:17-03:00"
  "ffmpeg (OS package — ffmpeg and ffprobe binaries)":
    version: "OS package of the worker image"
    context7_id: "/websites/ffmpeg_documentation"
    fetched_at: "2026-12-19T22:05:17-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-19T22:13:32-03:00"
---

# phase-03-videos — Library References

Distilled docs for the libraries decided in this slice, pulled via Context7 on 2026-12-19. None of these packages is installed in `nestjs-project/` yet. The versions are the latest on npm at fetch time, and their peer ranges were checked against the installed stack (`@nestjs/common`/`@nestjs/core` `^11.0.1`). Re-fetch when the TD set changes.

## bullmq / @nestjs/bullmq

**Sources:** `/websites/bullmq_io` (BullMQ guide) and `/nestjs/docs.nestjs.com` (Queues technique). Maps to `phase-03-videos/TD-01` (A) and `phase-03-videos/TD-13` (A).

**Installed version (implementation):** `@nestjs/bullmq@11.0.5`, not 12.0.2 — 12.x is ESM-only (`"type": "module"`) and Jest (ts-jest, CommonJS) cannot load it. 11.0.5 is CommonJS, has peers `@nestjs/common`/`@nestjs/core` `^10 || ^11`, supports `bullmq ^6` and exposes the same APIs used below (see `progress.md`, SI-03.4). `ioredis` is installed explicitly because bullmq 6 made it an optional peer.

**Compatibility (as researched):** `@nestjs/bullmq@12.0.2` has peers `@nestjs/common`/`@nestjs/core` `^10 || ^11 || ^12` and `bullmq` `^3 … ^6`, so it works with the installed Nest 11. Context7 served current NestJS docs (no v11-specific index); the queue APIs below match both.

### Module wiring (config-driven, per the phase-01 `registerAs` convention)

```typescript
BullModule.forRootAsync({
  imports: [ConfigModule],
  inject: [queueConfig.KEY],
  useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
    connection: { host: cfg.host, port: cfg.port }, // host = Compose service name (e.g. "redis"), never localhost
  }),
});
BullModule.registerQueue({ name: 'video-processing' });
```

### Producer and consumer

```typescript
// producer (API, on the TD-06 `complete` endpoint)
constructor(@InjectQueue('video-processing') private readonly queue: Queue) {}
await this.queue.add('process-video', { videoId }, {
  attempts: 3,
  backoff: { type: 'exponential', delay: 1000 }, // retries after 2^(n-1) * delay ms
  removeOnComplete: 1000,
  removeOnFail: 5000,
});

// consumer (worker entrypoint, TD-07)
@Processor('video-processing')
export class VideoProcessor extends WorkerHost {
  async process(job: Job<{ videoId: string }>) { /* ffprobe → thumbnail → update row */ }
}
```

- Without `attempts`, a failed job is not retried; without `backoff`, it is retried immediately. When attempts are exhausted, the job goes to the failed set. That is where TD-11 marks the video `failed`.
- Production Redis: `maxmemory-policy noeviction` plus AOF persistence (from the TD-01 research notes, BullMQ "going to production" guide).

### Repeatable sweep (TD-13): Job Schedulers

```typescript
await queue.upsertJobScheduler(
  'abandoned-upload-sweep',          // idempotent id: safe to call on every boot
  { every: 60 * 60 * 1000 },         // or { pattern: '0 0 * * * *' } (cron with seconds)
  { name: 'sweep-abandoned-uploads', data: {}, opts: { removeOnComplete: 100 } },
);
```

Job Schedulers replace the v5 `repeat` options (`repeat.every` → `{ every }`, `repeat.pattern` → `{ pattern }`).

## @aws-sdk/client-s3 / @aws-sdk/s3-request-presigner

**Source:** `/aws/aws-sdk-js-v3`. Maps to `phase-03-videos/TD-02` (A), used by TD-04, TD-05, TD-10 and TD-13.

### Two clients (TD-04: internal + public endpoints)

```typescript
const internal = new S3Client({ region, endpoint: cfg.internalEndpoint, forcePathStyle: true, credentials }); // e.g. http://minio:9000
const publicSigner = new S3Client({ region, endpoint: cfg.publicEndpoint, forcePathStyle: true, credentials }); // browser-reachable host
```

- `forcePathStyle: true` (the v2 name was `s3ForcePathStyle`) puts the bucket in the path, which MinIO needs.
- Server-side calls (`CreateMultipartUpload`, `CompleteMultipartUpload`, `AbortMultipartUpload`, `ListParts`, `HeadObject`) use `internal`. URLs handed to the browser are signed with `publicSigner`, because the signature covers the host.

### Presigned multipart parts (TD-05) and playback/download (TD-10)

```typescript
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const partUrl = await getSignedUrl(publicSigner,
  new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), { expiresIn });
const playUrl = await getSignedUrl(publicSigner, new GetObjectCommand({ Bucket, Key }), { expiresIn });
const downloadUrl = await getSignedUrl(publicSigner,
  new GetObjectCommand({ Bucket, Key, ResponseContentDisposition: `attachment; filename="${name}"` }), { expiresIn });
```

- `expiresIn` defaults to **900 s** when omitted (`S3RequestPresigner.presign`).
- Still unverified (carried from the research notes): bucket CORS must allow `PUT` from the frontend origin and expose `ETag` for the browser multipart flow; and whether `response-content-disposition` applies to `206` range responses.

### Abandoned uploads (TD-13)

- `AbortMultipartUploadCommand({ Bucket, Key, UploadId })` using the **stored** key + `uploadId`. MinIO's `ListMultipartUploads` requires the exact object name as prefix, so enumerating uploads is not portable.
- MinIO does **not** support the `AbortIncompleteMultipartUpload` lifecycle action. Its backstop is the server setting `MINIO_API_STALE_UPLOADS_EXPIRY` (default `24h`, cleanup interval `MINIO_API_STALE_UPLOADS_CLEANUP_INTERVAL` default `6h`), sourced from `/minio/minio` and `/minio/docs`.

## ffmpeg / ffprobe (OS package)

**Source:** `/websites/ffmpeg_documentation`. Maps to `phase-03-videos/TD-08` (A), invoked via `child_process` (spawn, no shell) from the worker. It also serves TD-12's validation and the AMB-5 metadata set.

- **Probe** (metadata + TD-12 acceptance): `ffprobe -v error -show_format -show_streams -of json <input>`. Read `format.format_name`, `format.duration`, `format.size`, and the first stream with `codec_type == "video"` (`codec_name`, `width`, `height`). If there is no video stream, or the container/codec is outside the MP4/WebM browser-playable set, the video is `failed` (TD-12).
- **Thumbnail:** a single frame via `-frames:v 1` (e.g. `ffmpeg -ss <t> -i <input> -frames:v 1 -vf scale=<w>:-2 thumb.jpg`). The `thumbnail` filter is an alternative that picks a representative frame (`-vf thumbnail,scale=300:200 -frames:v 1`). Which frame to use (fixed second vs percentage of duration) remains an implementation parameter.
- **`-movflags +faststart`** is a separate second pass that moves the `moov` atom and is not enabled by default. TD-12 does not include it.
- Input can be a presigned GET URL (FFmpeg reads HTTP with range seeks) or a downloaded temp file. Choose per TD-07/TD-08 at implementation time.
