---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-19T22:14:14-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-19T22:14:14-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-19T22:13:32-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-19T17:57:34-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver upload e processamento de vídeos in `nestjs-project`. This covers:
- an object-storage service (vídeos e thumbnails) and a background processing service (filas);
- uploads of up to 10GB sem impacto na performance, with the video pre-registered as a rascunho when the upload starts;
- automatic processing after upload (extração de duração e metadados + geração de thumbnail a partir de um frame);
- a URL única per video, reprodução via streaming and download do vídeo pelo usuário.

Deliverables: upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

---

## Step Implementations

### SI-03.1 — Infra: Redis, MinIO, FFmpeg e configuração de storage/fila/vídeos

**Description:** Provisiona a infraestrutura da fase (fila, object storage, binários FFmpeg) e as chaves de configuração validadas que os SIs seguintes consomem.

**Technical actions:**

1. Adicionar ao `nestjs-project/compose.yaml`: o serviço `redis` com `--maxmemory-policy noeviction --appendonly yes` (per `phase-03-videos/TD-01`); o serviço `minio` com `MINIO_API_CORS_ALLOW_ORIGIN` = origem do frontend e `MINIO_API_STALE_UPLOADS_EXPIRY` (per `phase-03-videos/TD-03` revision, `phase-03-videos/TD-13`); e um serviço one-shot `minio-init` (`mc`) que cria o bucket privado único (per `phase-03-videos/TD-03`). `nestjs-api` passa a depender de `redis` e `minio`.
2. Instalar `ffmpeg` (inclui `ffprobe`) via pacote do SO em `nestjs-project/Dockerfile.dev` (per `phase-03-videos/TD-08`).
3. Instalar `bullmq`, `@nestjs/bullmq`, `@aws-sdk/client-s3` e `@aws-sdk/s3-request-presigner` dentro do container (versões em `library-refs.md`).
4. Estender `src/config/env.validation.ts` (Joi) e o `.env` de exemplo com: `REDIS_HOST` (default `redis`) e `REDIS_PORT`; `S3_INTERNAL_ENDPOINT` (default `http://minio:9000`), `S3_PUBLIC_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` e `S3_BUCKET`; `VIDEO_UPLOAD_PART_SIZE_BYTES`, `VIDEO_PRESIGNED_URL_TTL_SECONDS`, `VIDEO_UPLOAD_MAX_AGE_HOURS`, `VIDEO_SWEEP_INTERVAL_MINUTES` e `VIDEO_THUMBNAIL_OFFSET_SECONDS`. Hosts usam nomes de serviço do Compose, nunca `localhost` (per `phase-03-videos/TD-04`, root `CLAUDE.md`).
5. Criar `src/config/storage.config.ts`, `src/config/queue.config.ts` e `src/config/videos.config.ts` com `registerAs`, seguindo a convenção herdada (per `phase-01-configuracao-base/TD-03`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `envValidationSchema` (novas chaves) | Integration: chaves obrigatórias ausentes falham, defaults aplicados | `src/config/env.validation.integration-spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- `docker compose ps` mostra `redis`, `minio` e `nestjs-api` em `running`; `minio-init` termina com exit code 0.
- `docker compose exec redis redis-cli CONFIG GET maxmemory-policy` retorna `noeviction`.
- O bucket configurado em `S3_BUCKET` existe no MinIO e não tem acesso anônimo de leitura.
- `docker compose exec nestjs-api ffprobe -version` e `ffmpeg -version` retornam exit code 0.
- Subir a API sem `S3_ACCESS_KEY` falha na validação de ambiente na inicialização.

---

### SI-03.2 — StorageModule com clientes S3 interno e público

**Description:** Encapsula o object storage atrás de um `StorageService` único, com um cliente para operações server-side e outro para assinar URLs entregues ao browser.

**Technical actions:**

1. Criar `src/storage/storage.module.ts` e `src/storage/storage.service.ts` com dois `S3Client` (`forcePathStyle: true`): `internal` (`S3_INTERNAL_ENDPOINT`, para chamadas server-side) e `publicSigner` (`S3_PUBLIC_ENDPOINT`, só para assinar URLs do browser) (per `phase-03-videos/TD-02`, `phase-03-videos/TD-04`).
2. Implementar as operações multipart: `createMultipartUpload(key, contentType)`, `presignUploadPart(key, uploadId, partNumber)`, `listParts(key, uploadId)`, `completeMultipartUpload(key, uploadId, parts)` e `abortMultipartUpload(key, uploadId)` (per `phase-03-videos/TD-05`).
3. Implementar as operações de objeto: `putObject(key, body, contentType)`, `presignGetObject(key, { downloadFilename? })` (com `ResponseContentDisposition: attachment` quando houver filename, per `phase-03-videos/TD-10`) e `presignInternalGetObject(key)` (URL no endpoint interno, consumida pelo worker), todas com `expiresIn = VIDEO_PRESIGNED_URL_TTL_SECONDS`.
4. Traduzir erros do SDK em erros tipados do módulo (`NoSuchUpload`, `InvalidPart`, `InvalidPartOrder`, `EntityTooSmall`), para os serviços mapearem ao Error Catalog.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StorageModule` | Unit: compilation test | `src/storage/storage.module.spec.ts` |
| `StorageService` | Integration: MinIO real (multipart create/sign/complete/abort, presigned GET com host público) | `src/storage/storage.service.integration-spec.ts` |

**Dependencies:** SI-03.1 — config de storage e serviço `minio`

**Acceptance criteria:**

- Um upload multipart de 2 partes feito via URLs de `presignUploadPart` resulta em um objeto no bucket com o tamanho somado das partes.
- URLs geradas para o browser usam o host de `S3_PUBLIC_ENDPOINT`, nunca o nome de serviço interno.
- `presignGetObject` com `downloadFilename` retorna uma resposta com `Content-Disposition: attachment; filename="…"`.
- `abortMultipartUpload` seguido de `listParts` no mesmo `uploadId` resulta no erro tipado `NoSuchUpload`.

---

### SI-03.3 — Entidade Video, migration e gerador de public id

**Description:** Cria o modelo persistente do vídeo exatamente como descrito em `### Data Model` e o identificador público curto usado nas URLs.

**Technical actions:**

1. Criar `src/videos/entities/video.entity.ts` com todos os campos de `### Data Model → Video (videos)`, o enum `video_processing_status` e a relação `ManyToOne` com `Channel` (inversa `OneToMany` em `channel.entity.ts`) (per `phase-03-videos/TD-11`).
2. Gerar a migration `CreateVideos` em `src/database/migrations/` com o enum, a FK `channel_id` (`ON DELETE CASCADE`) e os índices: unique `public_id`, `channel_id` e (`processing_status`, `created_at`).
3. Criar `src/videos/public-id.util.ts` — `generatePublicId()` com 11 caracteres base64url de `crypto.randomBytes` (per `phase-03-videos/TD-09`), com retry na criação em caso de violação do unique.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `Video` | Integration: constraints (unique `public_id`, FK, enum), defaults (`processing_status = uploading`) | `src/videos/entities/video.entity.integration-spec.ts` |
| `generatePublicId` | Unit: tamanho, alfabeto base64url | `src/videos/public-id.util.spec.ts` |
| Migration `CreateVideos` | Integration: up/down | `src/database/migrations.integration-spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- Após `migration:run`, a tabela `videos` existe com todas as colunas, o enum e os três índices do Data Model.
- Inserir dois vídeos com o mesmo `public_id` viola a constraint unique.
- Um vídeo inserido sem `processing_status` assume o valor `uploading`.
- Remover o canal remove em cascata os seus vídeos.
- `generatePublicId()` retorna 11 caracteres apenas de `[A-Za-z0-9_-]`.

---

### SI-03.4 — QueueModule (BullMQ) com as filas de vídeo

**Description:** Configura a conexão BullMQ e registra as duas filas de `### Events/Messages`, compartilhadas pela API (produtora) e pelo worker (consumidor).

**Technical actions:**

1. Criar `src/queue/queue.module.ts` com `BullModule.forRootAsync` injetando `queueConfig.KEY` (host = serviço `redis`) (per `phase-03-videos/TD-01`, `phase-01-configuracao-base/TD-03`).
2. Registrar as filas `video-processing` e `video-maintenance` via `BullModule.registerQueue`, exportando-as para os módulos consumidores. Os nomes ficam em constantes em `src/queue/queue.constants.ts`.
3. Definir em `queue.constants.ts` as opções padrão do job `process-video`: `{ attempts: 3, backoff: { type: 'exponential', delay: 1000 }, removeOnComplete: 1000, removeOnFail: 5000 }` (per `phase-03-videos/TD-01`, `### Events/Messages`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `QueueModule` | Unit: compilation test | `src/queue/queue.module.spec.ts` |

**Dependencies:** SI-03.1 — `queue.config.ts` e serviço `redis`

**Acceptance criteria:**

- A API sobe com `QueueModule` importado e conecta ao Redis do Compose, sem erro de conexão nos logs.
- Um job adicionado em `video-processing` aparece no Redis com `attempts = 3` e backoff exponencial.

---

### SI-03.5 — VideosService: fluxo de upload (initiate, parts, complete)

**Description:** Implementa as regras de negócio do upload direto ao storage, do pré-cadastro do rascunho até o enfileiramento do processamento, sem trafegar bytes pela API.

**Technical actions:**

1. Criar as exceções de domínio do Phase 03 em `src/common/exceptions/domain.exception.ts`, com códigos e status exatamente como em `### Error Catalog`: `UnsupportedVideoFormatException`, `VideoTooLargeException`, `VideoNotFoundException`, `VideoNotUploadingException`, `InvalidUploadPartsException`, `UploadSessionExpiredException` e `VideoNotReadyException` (per `phase-02-auth/TD-07`).
2. Criar `src/videos/videos.service.ts` — `initiateUpload(userId, dto)`: valida a allowlist `video/mp4`/`video/webm` e o teto de 10737418240 bytes (per `phase-03-videos/TD-12`). Resolve o canal do usuário, cria o `Video` com o título derivado do filename (AMB-3), `storage_key = videos/{id}/original` e o `upload_id` vindo de `createMultipartUpload`, e retorna `partSize`/`partCount` (per `phase-03-videos/TD-05`, `phase-03-videos/TD-06`).
3. Implementar `signUploadParts(userId, publicId, partNumbers)` e `listUploadedParts(userId, publicId)` com a verificação de dono via `channels.user_id`: não-dono ou inexistente → `VIDEO_NOT_FOUND`; status diferente de `uploading` → `VIDEO_NOT_UPLOADING`; `NoSuchUpload` → `UPLOAD_SESSION_EXPIRED`.
4. Implementar `completeUpload(userId, publicId, parts)`: chama `completeMultipartUpload` (erros de parte → `INVALID_UPLOAD_PARTS`), seta `processing_status = processing`, `uploaded_at` e `upload_id = null`, e enfileira `process-video` `{ videoId }` com as opções padrão (per `phase-03-videos/TD-06`, `phase-03-videos/TD-01`).
5. Criar `src/videos/videos.module.ts` importando `TypeOrmModule.forFeature([Video, Channel])`, `StorageModule` e `QueueModule`, e registrá-lo em `AppModule`.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` | Unit: branch logic (allowlist, teto, dono, status, mapeamento de erros S3, enqueue) com repo/storage/queue mockados | `src/videos/videos.service.spec.ts` |
| `VideosService` | Integration: DB contract (criação do rascunho, transição para `processing`) | `src/videos/videos.service.integration-spec.ts` |
| `VideosModule` | Unit: compilation test | `src/videos/videos.module.spec.ts` |

**Dependencies:** SI-03.2 — `StorageService`; SI-03.3 — entidade `Video`; SI-03.4 — fila `video-processing`

**Acceptance criteria:**

- `initiateUpload` com `video/mp4` e 50 MB persiste um `Video` `uploading` com `upload_id` preenchido e `title` igual ao filename sem extensão.
- `initiateUpload` com `video/quicktime` lança `UNSUPPORTED_VIDEO_FORMAT` e não cria linha nem multipart upload.
- `initiateUpload` com `sizeBytes = 10737418241` lança `VIDEO_TOO_LARGE`.
- `completeUpload` com partes válidas deixa o vídeo `processing`, com `uploaded_at` preenchido e `upload_id` nulo, e um job `process-video` com o `videoId` na fila.
- Qualquer operação sobre o vídeo de outro usuário lança `VIDEO_NOT_FOUND`.

---

### SI-03.6 — Endpoints de upload (VideosController)

**Route:** POST /videos, POST /videos/{publicId}/upload/parts, GET /videos/{publicId}/upload/parts, POST /videos/{publicId}/upload/complete
**Test Specs:** see `nestjs-project/specs/videos-upload.plan.md`
**Authorization:** Owner (POST /videos: qualquer autenticado, cria no próprio canal) — per `### Authorization Matrix`

**Description:** Expõe o handshake de upload em HTTP, exatamente como em `### API Contracts`, documentado em OpenAPI.

**Technical actions:**

1. Criar os DTOs em `src/videos/dto/`: `InitiateUploadDto`, `SignUploadPartsDto`, `CompleteUploadDto` e os DTOs de resposta, com `class-validator` conforme `#### Validation Rules — videos` (per `phase-02-auth/TD-06`).
2. Criar `src/videos/videos.controller.ts` com as 4 rotas: `POST /videos` → 201; `POST …/upload/parts` → 200; `GET …/upload/parts` → 200; `POST …/upload/complete` → 202. O usuário vem de `@CurrentUser()`, com o `JwtAuthGuard` global já existente.
3. Decorar cada rota com `@ApiOperation` e `@ApiResponse` por status, cobrindo os errorCodes de `### API Contracts` (per `openapi-docs-nestjs/TD-01`).
4. Regenerar o `openapi.json` versionado com o script de export existente (per `openapi-docs-nestjs/TD-02`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `openapi.json` (rotas `/videos/*` presentes) | Integration: export spec | `src/openapi-export.integration-spec.ts` |

_Controller + DTO wiring are E2E-only per testing-guide; the E2E scenarios are authored by /plan-test-specs in the spec referenced by **Test Specs**._

**Dependencies:** SI-03.5 — `VideosService`

**Acceptance criteria:**

- `POST /videos` com `{ filename: "aula.mp4", contentType: "video/mp4", sizeBytes: 52428800 }` e token válido retorna `201` com `publicId`, `processingStatus: "uploading"`, `partSize` e `partCount`.
- `POST /videos` sem token retorna `401`.
- `POST /videos` com `contentType: "video/x-msvideo"` retorna `400` com `error: "UNSUPPORTED_VIDEO_FORMAT"`.
- `POST /videos/{publicId}/upload/parts` com `{ partNumbers: [1, 2] }` retorna `200` com duas URLs no host público do storage.
- `POST /videos/{publicId}/upload/complete` com as partes enviadas retorna `202` com `processingStatus: "processing"`.
- Qualquer rota `…/upload/*` com o `publicId` de outro usuário retorna `404` com `error: "VIDEO_NOT_FOUND"`.
- `openapi.json` contém as 4 operações com seus códigos de resposta.

---

### SI-03.7 — MediaProbeService: ffprobe, validação de formato e thumbnail

**Description:** Encapsula as duas invocações de FFmpeg do processamento (probe e captura de frame) e a regra de aceitação de conteúdo do TD-12, sem wrapper de terceiros.

**Technical actions:**

1. Criar `src/media/media-probe.service.ts` — `probe(input)`: executa `ffprobe -v error -show_format -show_streams -of json <input>` via `child_process.spawn` (sem shell) e retorna `{ durationSeconds, sizeBytes, containerFormat, videoCodec, width, height }` a partir de `format.*` e do primeiro stream com `codec_type == "video"` (per `phase-03-videos/TD-08`, AMB-5).
2. Implementar `assertBrowserPlayable(result)`. Ela lança `UnsupportedVideoContentError` quando não há stream de vídeo, ou quando container/codec estão fora do conjunto reproduzível no browser: MP4 (`format_name` contendo `mp4`) com `h264`/`av1`, ou WebM (`format_name` contendo `webm`) com `vp8`/`vp9`/`av1` (per `phase-03-videos/TD-12`).
3. Implementar `extractThumbnail(input, outputPath, durationSeconds)`: `ffmpeg -ss <offset> -i <input> -frames:v 1 -vf scale=640:-2 <outputPath>`, onde `offset = min(VIDEO_THUMBNAIL_OFFSET_SECONDS, duration/2)` (per `phase-03-videos/TD-08`).
4. Criar `src/media/media.module.ts` exportando o serviço. Exit code ≠ 0 ou timeout viram `MediaProcessingError` com o stderr resumido.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `MediaProbeService` | Unit: parsing do JSON do ffprobe, branches de `assertBrowserPlayable`, exit code ≠ 0 (spawn mockado) | `src/media/media-probe.service.spec.ts` |
| `MediaProbeService` | Integration: binários reais sobre fixtures geradas em setup via `ffmpeg -f lavfi testsrc` (MP4/h264 aceito, MKV rejeitado, frame extraído) | `src/media/media-probe.service.integration-spec.ts` |

**Dependencies:** SI-03.1 — binários `ffmpeg`/`ffprobe` na imagem

**Acceptance criteria:**

- O probe de um MP4/h264 de 3 s retorna `durationSeconds ≈ 3`, `videoCodec: "h264"`, e `width`/`height` iguais aos do arquivo.
- Um arquivo MKV/h264 ou um arquivo só de áudio é rejeitado com `UnsupportedVideoContentError`.
- `extractThumbnail` produz um JPEG não vazio com largura 640.
- Um arquivo corrompido resulta em `MediaProcessingError`, sem que o processo trave.

---

### SI-03.8 — Worker: entrypoint separado e VideoProcessor

**Description:** Sobe o processo worker no mesmo codebase, em container próprio, e implementa o consumo do job `process-video` até o estado final `ready` ou `failed`.

**Technical actions:**

1. Criar `src/worker.ts` (bootstrap via `NestFactory.createApplicationContext`) e `src/worker.module.ts`, importando `ConfigModule`, `TypeOrmModule` (mesma `databaseConfig`), `QueueModule`, `StorageModule` e `MediaModule` — sem HTTP (per `phase-03-videos/TD-07`, `phase-01-configuracao-base/TD-04`).
2. Criar `src/videos/video.processor.ts` (`@Processor('video-processing')`, `WorkerHost`). O fluxo:
   - carregar o vídeo e ignorar se já estiver `ready`/`failed` (idempotência);
   - usar `presignInternalGetObject(storage_key)` como input do ffprobe/ffmpeg;
   - `probe` → `assertBrowserPlayable` → persistir os metadados;
   - `extractThumbnail` em arquivo temporário → `putObject(videos/{id}/thumbnail.jpg)`;
   - `ready` + `thumbnail_key` + `processed_at` (per `phase-03-videos/TD-08`, `phase-03-videos/TD-11`).
3. Tratar falhas conforme `### Events/Messages`:
   - `UnsupportedVideoContentError` → `failed` + `UNSUPPORTED_VIDEO_CONTENT` imediatamente, sem retry (lançar o erro não-recuperável do BullMQ; confirmar o nome da API em `library-refs.md`).
   - Na última tentativa esgotada (`@OnWorkerEvent('failed')`) → `failed` + `PROCESSING_FAILED`.
   - Remover o arquivo temporário em `finally`.
4. Adicionar em `package.json` os scripts `start:worker` / `start:worker:dev`, e em `nest-cli.json`/build garantir que `worker.ts` é emitido em `dist/`.
5. Adicionar ao `compose.yaml` o serviço `video-worker` (mesma imagem/`Dockerfile.dev`, command `npm run start:worker:dev`, depende de `db`, `redis` e `minio`) (per `phase-03-videos/TD-07`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoProcessor` | Unit: branches (já processado, conteúdo rejeitado sem retry, falha final → `PROCESSING_FAILED`, sucesso) com storage/media/repo mockados | `src/videos/video.processor.spec.ts` |
| `VideoProcessor` | Integration: DB + MinIO + FFmpeg reais — fixture MP4 no bucket → vídeo `ready` com metadados e thumbnail | `src/videos/video.processor.integration-spec.ts` |
| `WorkerModule` | Unit: compilation test | `src/worker.module.spec.ts` |

**Dependencies:** SI-03.2 — `StorageService`; SI-03.3 — entidade `Video`; SI-03.4 — fila `video-processing`; SI-03.7 — `MediaProbeService`

**Acceptance criteria:**

- `docker compose ps` mostra `video-worker` em `running`, separado de `nestjs-api`.
- Após `POST /videos/{publicId}/upload/complete` de um MP4/h264 válido, o vídeo passa a `ready` com `duration_seconds`, `width`, `height`, `video_codec`, `container_format`, `thumbnail_key` e `processed_at` preenchidos.
- O objeto `videos/{id}/thumbnail.jpg` existe no bucket após o processamento.
- Um upload cujo conteúdo é MKV termina `failed` com `failure_reason = UNSUPPORTED_VIDEO_CONTENT`, depois de uma única tentativa.
- Um erro persistente de FFmpeg termina `failed` com `failure_reason = PROCESSING_FAILED`, depois de 3 tentativas.
- Reprocessar o mesmo job de um vídeo já `ready` não altera a linha.

---

### SI-03.9 — Endpoints de leitura, streaming e download

**Route:** GET /videos/{publicId}, GET /videos/{publicId}/stream, GET /videos/{publicId}/download
**Test Specs:** see `nestjs-project/specs/videos-playback.plan.md`
**Authorization:** Owner — per `### Authorization Matrix`

**Description:** Expõe o estado e os metadados do vídeo e entrega URLs presignadas para reprodução progressiva e download, sem que bytes de vídeo passem pela API.

**Technical actions:**

1. Adicionar ao `VideosService`:
   - `findOwned(userId, publicId)`: `VIDEO_NOT_FOUND` para inexistente ou não-dono (per AMB-4).
   - `getVideo(userId, publicId)`: mapeia a resposta de `GET /videos/{publicId}`, com `thumbnailUrl` presignado apenas quando `ready` (per `phase-03-videos/TD-03`).
2. Adicionar `getStreamUrl(userId, publicId)` e `getDownloadUrl(userId, publicId)`. Status diferente de `ready` → `VIDEO_NOT_READY`. O stream usa `presignGetObject(storage_key)`; o download usa `presignGetObject(storage_key, { downloadFilename: original_filename })`. Ambos retornam `{ url, expiresAt }` (per `phase-03-videos/TD-10`, `phase-03-videos/TD-04`).
3. Adicionar ao `VideosController` as 3 rotas `GET` com DTOs de resposta, decoradas com `@ApiOperation` e `@ApiResponse` (per `openapi-docs-nestjs/TD-01`), e regenerar o `openapi.json` (per `openapi-docs-nestjs/TD-02`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` (leitura/stream/download) | Unit: branches (não-dono, não `ready`, `thumbnailUrl` só em `ready`, filename no download) | `src/videos/videos.service.spec.ts` |

_Controller wiring is E2E-only per testing-guide; the E2E scenarios are authored by /plan-test-specs in the spec referenced by **Test Specs**._

**Dependencies:** SI-03.5 — `VideosService` e `VideosController` base; SI-03.2 — presigned GET

**Acceptance criteria:**

- `GET /videos/{publicId}` do dono retorna `200` com `processingStatus` e os metadados. `thumbnailUrl` é `null` enquanto o vídeo não estiver `ready`.
- `GET /videos/{publicId}/stream` de um vídeo `ready` retorna `200` com `url`, e um `GET` nessa URL com `Range: bytes=0-1023` retorna `206` direto do storage.
- `GET /videos/{publicId}/download` de um vídeo `ready` retorna `200` com uma `url` cuja resposta traz `Content-Disposition: attachment; filename="{original_filename}"`.
- `GET /videos/{publicId}/stream` de um vídeo `processing` retorna `409` com `error: "VIDEO_NOT_READY"`.
- As três rotas, com o token de outro usuário, retornam `404` com `error: "VIDEO_NOT_FOUND"`; sem token, retornam `401`.

---

### SI-03.10 — Limpeza de uploads abandonados (sweep agendado)

**Description:** Remove multipart uploads abandonados e fecha os rascunhos presos em `uploading`, mantendo banco e storage consistentes sem depender de lifecycle rule (que o MinIO não suporta).

**Technical actions:**

1. Criar `src/videos/abandoned-upload-sweep.processor.ts` (`@Processor('video-maintenance')`). Ele seleciona vídeos `uploading` com `created_at` anterior a `VIDEO_UPLOAD_MAX_AGE_HOURS`, chama `abortMultipartUpload(storage_key, upload_id)` (com `NoSuchUpload` tratado como já abortado) e seta `failed` + `UPLOAD_ABANDONED`, `upload_id = null` (per `phase-03-videos/TD-13`).
2. No bootstrap do worker, registrar de forma idempotente o job scheduler `abandoned-upload-sweep` via `upsertJobScheduler` com `{ every: VIDEO_SWEEP_INTERVAL_MINUTES }` e job `sweep-abandoned-uploads` (per `phase-03-videos/TD-13`, `phase-03-videos/TD-01`).
3. Introduzir a chave compartilhada `STORAGE_STALE_UPLOADS_EXPIRY_HOURS` no `.env`. O Compose a usa para compor o `MINIO_API_STALE_UPLOADS_EXPIRY` do serviço `minio`, e o Joi exige `VIDEO_UPLOAD_MAX_AGE_HOURS < STORAGE_STALE_UPLOADS_EXPIRY_HOURS`. Isso mantém uma janela de resume previsível (per `phase-03-videos/TD-13`, `phase-03-videos/TD-03` revision).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `AbandonedUploadSweepProcessor` | Unit: branches (nenhum candidato, `NoSuchUpload` tolerado, vídeo recente ignorado) | `src/videos/abandoned-upload-sweep.processor.spec.ts` |
| `AbandonedUploadSweepProcessor` | Integration: DB + MinIO reais — rascunho antigo com multipart aberto fica `failed`/`UPLOAD_ABANDONED` e o upload deixa de existir | `src/videos/abandoned-upload-sweep.processor.integration-spec.ts` |

**Dependencies:** SI-03.8 — worker e registro de processors; SI-03.2 — `abortMultipartUpload`

**Acceptance criteria:**

- Um vídeo `uploading` criado antes da idade máxima termina, após a execução do sweep, com `processing_status = failed`, `failure_reason = UPLOAD_ABANDONED` e `upload_id` nulo.
- Após o sweep, o multipart upload desse vídeo não existe mais no storage: `ListParts` → `NoSuchUpload`.
- Um vídeo `uploading` mais recente que a idade máxima não é alterado.
- `POST /videos/{publicId}/upload/parts` para um vídeo varrido retorna `409` com `error: "VIDEO_NOT_UPLOADING"`.
- Reiniciar o worker não duplica o scheduler: existe um único `abandoned-upload-sweep` no Redis.

---

## Technical Specifications

### Data Model

#### Video (`videos`)

| Field | Type | Constraints |
|-------|------|-------------|
| id | uuid | PK, generated |
| public_id | varchar(16) | unique, not null — short random id, ~11 chars base64url (per `phase-03-videos/TD-09`) |
| channel_id | uuid | FK → `channels.id`, not null, `ON DELETE CASCADE` |
| title | varchar(255) | not null — provisional, derived from `original_filename` without extension (AMB-3); edited in Phase 04 |
| original_filename | varchar(255) | not null |
| content_type | varchar(50) | not null — `video/mp4` \| `video/webm` (per `phase-03-videos/TD-12`) |
| size_bytes | bigint | not null — declared at initiate, `1 ≤ size_bytes ≤ 10737418240` (10 GiB) |
| storage_key | varchar(512) | not null — `videos/{id}/original` (per `phase-03-videos/TD-03`) |
| thumbnail_key | varchar(512) | nullable — `videos/{id}/thumbnail.jpg`, set when processing succeeds |
| upload_id | varchar(1024) | nullable — S3 multipart `UploadId` while uploading; cleared on complete/abort (per `phase-03-videos/TD-05`, `phase-03-videos/TD-13`) |
| processing_status | enum `video_processing_status` (`uploading`, `processing`, `ready`, `failed`) | not null, default `uploading` (per `phase-03-videos/TD-11`) |
| failure_reason | varchar(255) | nullable — set when `processing_status = failed` |
| duration_seconds | numeric(10,3) | nullable — from ffprobe `format.duration` |
| width | integer | nullable — from the first `codec_type == "video"` stream |
| height | integer | nullable — from the first `codec_type == "video"` stream |
| video_codec | varchar(50) | nullable — ffprobe `codec_name` of the video stream |
| container_format | varchar(100) | nullable — ffprobe `format.format_name` |
| uploaded_at | timestamptz | nullable — set when `POST /videos/{publicId}/upload/complete` succeeds |
| processed_at | timestamptz | nullable — set when processing ends (`ready` or `failed`) |
| created_at | timestamptz | default now() |
| updated_at | timestamptz | default now(), on update |

**Relations:** `Channel` has many `Video` (one-to-many via `channel_id`). The owner of a video is `channels.user_id` of its channel.
**Indexes:** unique on `public_id`; index on `channel_id`; composite index on (`processing_status`, `created_at`) for the abandoned-upload sweep (per `phase-03-videos/TD-13`).
**Notes:** there is no publication/visibility column in Phase 03. "Rascunho" means not yet published, and publication fields arrive in Phase 04 (per `phase-03-videos/TD-11`, AMB-3). Abandoned uploads end as `processing_status = failed` with `failure_reason = 'UPLOAD_ABANDONED'` (per `phase-03-videos/TD-13`).

### API Contracts

All endpoints require `Authorization: Bearer <access_token>` (global `JwtAuthGuard` from Phase 02). Error bodies follow the inherited `{ statusCode, error, message }` envelope (per `phase-02-auth/TD-07`). Every endpoint is documented with explicit `@ApiOperation` / `@ApiResponse` decorators and exported to `openapi.json` (per `openapi-docs-nestjs/TD-01`, `openapi-docs-nestjs/TD-02`). `{publicId}` is the video's `public_id` (per `phase-03-videos/TD-09`). The internal `id` is never exposed.

#### POST /videos (SI-03.6)

Initiates an upload: creates the draft `Video` row (`processing_status = uploading`) on the caller's channel and an S3 multipart upload (per `phase-03-videos/TD-05`, `phase-03-videos/TD-06`).

**Request headers:**
- Content-Type: application/json
- Authorization: Bearer <access_token>

**Request body:**
- filename: string, required — 1..255 characters
- contentType: string, required — one of `video/mp4`, `video/webm` (per `phase-03-videos/TD-12`)
- sizeBytes: integer, required — `1 ≤ sizeBytes ≤ 10737418240`

**Response 201:**
- publicId: string
- title: string
- processingStatus: `"uploading"`
- partSize: integer (bytes) — size every part except the last must have
- partCount: integer — `ceil(sizeBytes / partSize)`

**Error responses:**
- 400 UNSUPPORTED_VIDEO_FORMAT: when `contentType` is not in the allowlist
- 400 VIDEO_TOO_LARGE: when `sizeBytes` exceeds 10737418240
- 400 validation error: when the request body fails schema validation
- 401 unauthenticated: missing/invalid access token

---

#### POST /videos/{publicId}/upload/parts (SI-03.6)

Issues presigned `UploadPart` URLs for the requested part numbers. It is called at the start and again on resume or after URL expiry (per `phase-03-videos/TD-04`, `phase-03-videos/TD-05`).

**Request headers:**
- Content-Type: application/json
- Authorization: Bearer <access_token>

**Request body:**
- partNumbers: integer[], required — 1..100 items, each `1 ≤ n ≤ partCount`, unique

**Response 200:**
- parts: `{ partNumber: integer, url: string }[]` — URLs signed against the public storage endpoint (per `phase-03-videos/TD-04`)
- expiresAt: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: unknown `publicId` or caller is not the owner
- 409 VIDEO_NOT_UPLOADING: `processing_status` is not `uploading`
- 400 validation error: invalid `partNumbers`

---

#### GET /videos/{publicId}/upload/parts (SI-03.6)

Lists the parts already stored for an upload in progress (S3 `ListParts`), so the client can resume (per `phase-03-videos/TD-05`).

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- parts: `{ partNumber: integer, etag: string, sizeBytes: integer }[]`

**Error responses:**
- 404 VIDEO_NOT_FOUND: unknown `publicId` or caller is not the owner
- 409 VIDEO_NOT_UPLOADING: `processing_status` is not `uploading`
- 410 UPLOAD_SESSION_EXPIRED: the multipart upload no longer exists in storage (`NoSuchUpload`)

---

#### POST /videos/{publicId}/upload/complete (SI-03.6)

Completes the multipart upload, moves the video to `processing`, and enqueues the `process-video` job (per `phase-03-videos/TD-06`, `phase-03-videos/TD-01`).

**Request headers:**
- Content-Type: application/json
- Authorization: Bearer <access_token>

**Request body:**
- parts: `{ partNumber: integer, etag: string }[]`, required — 1..10000 items, ascending `partNumber`, non-empty `etag`

**Response 202:**
- publicId: string
- processingStatus: `"processing"`

**Error responses:**
- 404 VIDEO_NOT_FOUND: unknown `publicId` or caller is not the owner
- 409 VIDEO_NOT_UPLOADING: `processing_status` is not `uploading`
- 400 INVALID_UPLOAD_PARTS: storage rejects the part list (`InvalidPart` / `InvalidPartOrder` / `EntityTooSmall`)
- 410 UPLOAD_SESSION_EXPIRED: the multipart upload no longer exists in storage (`NoSuchUpload`)
- 400 validation error: invalid `parts` payload

---

#### GET /videos/{publicId} (SI-03.9)

Returns the video's state and extracted metadata.

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- publicId: string
- title: string
- processingStatus: `"uploading" | "processing" | "ready" | "failed"`
- failureReason: string | null
- sizeBytes: integer
- durationSeconds: number | null
- width: integer | null
- height: integer | null
- videoCodec: string | null
- containerFormat: string | null
- thumbnailUrl: string | null — presigned GET for `thumbnail_key`, only when `ready` (per `phase-03-videos/TD-03`)
- createdAt: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: unknown `publicId` or caller is not the owner

---

#### GET /videos/{publicId}/stream (SI-03.9)

Issues a presigned GET URL for progressive playback. The browser streams it with HTTP Range requests (per `phase-03-videos/TD-10`).

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- url: string — signed against the public storage endpoint (per `phase-03-videos/TD-04`)
- expiresAt: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: unknown `publicId` or caller is not the owner
- 409 VIDEO_NOT_READY: `processing_status` is not `ready`

---

#### GET /videos/{publicId}/download (SI-03.9)

Issues a presigned GET URL with `ResponseContentDisposition: attachment; filename="{original_filename}"` (per `phase-03-videos/TD-10`).

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- url: string
- expiresAt: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: unknown `publicId` or caller is not the owner
- 409 VIDEO_NOT_READY: `processing_status` is not `ready`

---

#### Validation Rules — videos

- `filename`: required string, trimmed, 1..255 characters
- `contentType`: required non-empty string at the DTO level. The allowlist (`video/mp4`, `video/webm`) is enforced in the service, which throws `UNSUPPORTED_VIDEO_FORMAT` (domain code, per `phase-03-videos/TD-12`) — not a generic validation error.
- `sizeBytes`: required integer `≥ 1` at the DTO level. The service enforces the `10737418240` ceiling and throws `VIDEO_TOO_LARGE`.
- `partNumbers`: required array, 1..100 unique integers, each within `1..partCount`
- `parts[].partNumber`: integer `1..10000`, strictly ascending; `parts[].etag`: non-empty string
- `{publicId}`: path string; an unknown value or another owner's video yields `VIDEO_NOT_FOUND` (no existence disclosure)

### Authorization Matrix

Ownership = the caller's `user_id` equals `channels.user_id` of the video's channel. Non-owners receive `404 VIDEO_NOT_FOUND`, never `403`, so a video's existence is not disclosed. In Phase 03, every video endpoint is owner-only (AMB-4). Phase 04 opens read access according to publication/visibility.

| Endpoint | Anonymous | Authenticated (non-owner) | Owner |
|----------|-----------|---------------------------|-------|
| POST /videos | ✗ (401) | ✓ (creates on own channel) | ✓ |
| POST /videos/{publicId}/upload/parts | ✗ (401) | ✗ (404) | ✓ |
| GET /videos/{publicId}/upload/parts | ✗ (401) | ✗ (404) | ✓ |
| POST /videos/{publicId}/upload/complete | ✗ (401) | ✗ (404) | ✓ |
| GET /videos/{publicId} | ✗ (401) | ✗ (404) | ✓ |
| GET /videos/{publicId}/stream | ✗ (401) | ✗ (404) | ✓ |
| GET /videos/{publicId}/download | ✗ (401) | ✗ (404) | ✓ |

### Error Catalog

The response shape is inherited from Phase 02 (`DomainException(errorCode, httpStatus, message)` rendered by `DomainExceptionFilter`, per `phase-02-auth/TD-07`). New codes for Phase 03:

| errorCode | HTTP | Trigger |
|-----------|------|---------|
| UNSUPPORTED_VIDEO_FORMAT | 400 | `POST /videos` with `contentType` outside `video/mp4`, `video/webm` (per `phase-03-videos/TD-12`) |
| VIDEO_TOO_LARGE | 400 | `POST /videos` with `sizeBytes` above 10737418240 |
| VIDEO_NOT_FOUND | 404 | Unknown `publicId`, or the caller does not own the video |
| VIDEO_NOT_UPLOADING | 409 | Signing/listing/completing parts when `processing_status != uploading` |
| INVALID_UPLOAD_PARTS | 400 | `CompleteMultipartUpload` rejected (`InvalidPart`, `InvalidPartOrder`, `EntityTooSmall`) |
| UPLOAD_SESSION_EXPIRED | 410 | Multipart upload no longer exists in storage (`NoSuchUpload`), e.g. after abandonment cleanup (per `phase-03-videos/TD-13`) |
| VIDEO_NOT_READY | 409 | `stream` / `download` requested when `processing_status != ready` |

Worker-side failure reasons (persisted in `videos.failure_reason`, never returned as HTTP errors):

| failure_reason | Trigger |
|----------------|---------|
| UNSUPPORTED_VIDEO_CONTENT | ffprobe finds no video stream, or the container/codec is outside the browser-playable MP4/WebM set (per `phase-03-videos/TD-12`) |
| PROCESSING_FAILED | ffprobe/ffmpeg or storage errors after all queue attempts are exhausted (per `phase-03-videos/TD-11`) |
| UPLOAD_ABANDONED | Sweep found the video still `uploading` past the configured age (per `phase-03-videos/TD-13`) |

### Events/Messages

#### video-processing / `process-video`

**Payload:**

```json
{ "videoId": "uuid" }
```

**Producer:** `VideosService.completeUpload` in the API (per `phase-03-videos/TD-06`), enqueued via `@InjectQueue('video-processing')` with `{ attempts: 3, backoff: { type: 'exponential', delay: 1000 }, removeOnComplete: 1000, removeOnFail: 5000 }` (per `phase-03-videos/TD-01`)
**Consumer:** `VideoProcessor` (`@Processor('video-processing')`, `WorkerHost`) in the separate worker container (per `phase-03-videos/TD-07`). It runs ffprobe → TD-12 validation → metadata persistence → thumbnail frame → thumbnail upload → `ready` (per `phase-03-videos/TD-08`).
**Trigger:** `POST /videos/{publicId}/upload/complete` succeeds.
**Delivery semantics:** at-least-once (per `phase-03-videos/TD-01`). The processor is idempotent: it skips videos already `ready` or `failed` and overwrites the thumbnail object on retry. Content rejection (`UNSUPPORTED_VIDEO_CONTENT`) fails immediately without retrying. The final failed attempt sets `failed` + `PROCESSING_FAILED` (per `phase-03-videos/TD-11`).

#### video-maintenance / `sweep-abandoned-uploads`

**Payload:**

```json
{}
```

**Producer:** BullMQ Job Scheduler `abandoned-upload-sweep`, registered idempotently at worker bootstrap via `upsertJobScheduler` with `{ every: <sweep interval> }` (per `phase-03-videos/TD-13`)
**Consumer:** `AbandonedUploadSweepProcessor` (`@Processor('video-maintenance')`) in the worker container (per `phase-03-videos/TD-07`, `phase-03-videos/TD-13`)
**Trigger:** fixed interval. For each video with `processing_status = uploading` and `created_at` older than the configured max age, it calls `AbortMultipartUpload` with the stored `storage_key` + `upload_id`, then sets `failed` + `UPLOAD_ABANDONED`, clearing `upload_id`.
**Delivery semantics:** at-least-once; idempotent (a missing upload, `NoSuchUpload`, counts as already aborted). The max age must stay below `MINIO_API_STALE_UPLOADS_EXPIRY` (per `phase-03-videos/TD-13`, `phase-03-videos/TD-03` revision).

---

## Dependency Map

```
SI-03.1 (root — infra: redis, minio, ffmpeg, config)
├── SI-03.2 — depends on SI-03.1 (storage config + minio service)
├── SI-03.4 — depends on SI-03.1 (queue config + redis service)
└── SI-03.7 — depends on SI-03.1 (ffmpeg/ffprobe binaries in the image)
SI-03.3 (root — Video entity + migration, independent)

SI-03.5 — depends on SI-03.2 + SI-03.3 + SI-03.4 (storage, entity and queue before the upload service)
├── SI-03.6 — depends on SI-03.5 (upload endpoints wrap the service)
└── SI-03.9 — depends on SI-03.5 + SI-03.2 (read/stream/download on top of the service + presigned GET)

SI-03.8 — depends on SI-03.2 + SI-03.3 + SI-03.4 + SI-03.7 (worker consumes the queue, reads storage, runs ffmpeg, writes Video)
└── SI-03.10 — depends on SI-03.8 + SI-03.2 (sweep processor runs in the worker and aborts multipart uploads)
```

---

## Deliverables

- [ ] SI-03.1 — Infra: Redis, MinIO, FFmpeg e configuração de storage/fila/vídeos
- [ ] SI-03.2 — StorageModule com clientes S3 interno e público
- [ ] SI-03.3 — Entidade Video, migration e gerador de public id
- [ ] SI-03.4 — QueueModule (BullMQ) com as filas de vídeo
- [ ] SI-03.5 — VideosService: fluxo de upload (initiate, parts, complete)
- [ ] SI-03.6 — Endpoints de upload (VideosController)
- [ ] SI-03.7 — MediaProbeService: ffprobe, validação de formato e thumbnail
- [ ] SI-03.8 — Worker: entrypoint separado e VideoProcessor
- [ ] SI-03.9 — Endpoints de leitura, streaming e download
- [ ] SI-03.10 — Limpeza de uploads abandonados (sweep agendado)

**Full test suites:**

- [ ] Backend tests pass (`docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E tests pass (`docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type/compilation checks pass (`docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Lint passes (`docker compose exec nestjs-api npm run lint`)
- [ ] Project builds successfully, including the worker entrypoint (`docker compose exec nestjs-api npm run build`)
