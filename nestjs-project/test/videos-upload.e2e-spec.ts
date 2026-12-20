import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { MailService } from '../src/mail/mail.service';
import { JOB_NAMES, QUEUE_NAMES } from '../src/queue/queue.constants';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { bodyOf } from '../src/test/response-body';
import { browserRequest } from '../src/test/s3-browser';
import { Video } from '../src/videos/entities/video.entity';

const MIB = 1024 * 1024;

describe('videos-upload', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let queue: Queue;
  let throttlerStorage: ThrottlerStorageService;
  let ownerToken: string;
  const publicHost = new URL(process.env.S3_PUBLIC_ENDPOINT!).host;
  const validBody = {
    filename: 'aula.mp4',
    contentType: 'video/mp4',
    sizeBytes: 52428800,
  };

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    queue = moduleFixture.get<Queue>(
      getQueueToken(QUEUE_NAMES.VIDEO_PROCESSING),
    );
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
    throttlerStorage.storage.clear();
    ownerToken = await registerConfirmAndLogin('owner@example.com');
  });

  async function registerConfirmAndLogin(email: string): Promise<string> {
    const password = 'password123';
    let token = '';
    jest
      .spyOn(app.get(MailService), 'sendConfirmationEmail')
      .mockImplementationOnce((_e: string, _n: string, t: string) => {
        token = t;
        return Promise.resolve();
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password });
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token });
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password });
    return bodyOf(res).access_token as string;
  }

  async function initiate(
    token: string,
    body: Record<string, unknown> = validBody,
  ): Promise<Record<string, unknown>> {
    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send(body)
      .expect(201);
    return bodyOf(res);
  }

  async function uploadPart(
    publicId: string,
    partNumber: number,
    bytes: Buffer,
  ): Promise<string> {
    const signed = await request(app.getHttpServer())
      .post(`/videos/${publicId}/upload/parts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ partNumbers: [partNumber] })
      .expect(200);
    const url = (bodyOf(signed).parts as { url: string }[])[0].url;
    const put = await browserRequest(url, { method: 'PUT', body: bytes });
    expect(put.status).toBe(200);
    expect(put.headers.etag).toEqual(expect.any(String));
    return put.headers.etag as string;
  }

  // 1. Iniciar upload (POST /videos)

  test('initiate-upload-creates-draft', async () => {
    const body = await initiate(ownerToken);

    expect(body.publicId).toEqual(expect.any(String));
    expect((body.publicId as string).length).toBeGreaterThan(0);
    expect(body.title).toBe('aula');
    expect(body.processingStatus).toBe('uploading');
    expect(Number.isInteger(body.partSize)).toBe(true);
    expect(body.partCount).toBe(
      Math.ceil(validBody.sizeBytes / (body.partSize as number)),
    );

    const rows = await videoRepository.find();
    expect(rows).toHaveLength(1);
    expect(rows[0].processing_status).toBe('uploading');
    expect(rows[0].upload_id).not.toBeNull();
  });

  test('initiate-upload-requires-authentication', async () => {
    await request(app.getHttpServer())
      .post('/videos')
      .send(validBody)
      .expect(401);

    expect(await videoRepository.count()).toBe(0);
  });

  test('initiate-upload-rejects-unsupported-format', async () => {
    const unsupported = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: 'aula.avi',
        contentType: 'video/x-msvideo',
        sizeBytes: 52428800,
      })
      .expect(400);
    expect(bodyOf(unsupported)).toMatchObject({
      statusCode: 400,
      error: 'UNSUPPORTED_VIDEO_FORMAT',
      message: expect.any(String) as string,
    });
    expect(await videoRepository.count()).toBe(0);

    const tooLarge = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ ...validBody, sizeBytes: 10737418241 })
      .expect(400);
    expect(bodyOf(tooLarge).error).toBe('VIDEO_TOO_LARGE');
  });

  test('initiate-upload-validation-wiring', async () => {
    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ contentType: 'video/mp4', sizeBytes: 52428800 })
      .expect(400);

    expect(bodyOf(res).error).toBe('VALIDATION_ERROR');
  });

  // 2. Assinar e listar partes (POST|GET /videos/{publicId}/upload/parts)

  test('sign-parts-returns-public-urls', async () => {
    const { publicId } = await initiate(ownerToken);

    const res = await request(app.getHttpServer())
      .post(`/videos/${publicId as string}/upload/parts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ partNumbers: [1, 2] })
      .expect(200);

    const parts = bodyOf(res).parts as { partNumber: number; url: string }[];
    expect(parts.map((p) => p.partNumber)).toEqual([1, 2]);
    for (const part of parts) {
      expect(new URL(part.url).host).toBe(publicHost);
      expect(part.url).not.toContain('minio:9000');
    }
    const expiresAt = bodyOf(res).expiresAt as string;
    expect(new Date(expiresAt).toISOString()).toBe(expiresAt);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  test('list-parts-after-uploading-one', async () => {
    const { publicId } = await initiate(ownerToken);
    const etag = await uploadPart(
      publicId as string,
      1,
      Buffer.alloc(5 * MIB, 1),
    );

    const res = await request(app.getHttpServer())
      .get(`/videos/${publicId as string}/upload/parts`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    expect(bodyOf(res).parts).toEqual([
      { partNumber: 1, etag, sizeBytes: 5 * MIB },
    ]);
  });

  // 3. Concluir upload (POST /videos/{publicId}/upload/complete)

  test('complete-upload-moves-to-processing', async () => {
    const { publicId } = await initiate(ownerToken, {
      ...validBody,
      sizeBytes: 2048,
    });
    const etag = await uploadPart(publicId as string, 1, Buffer.alloc(2048, 3));
    const completeBody = { parts: [{ partNumber: 1, etag }] };

    const res = await request(app.getHttpServer())
      .post(`/videos/${publicId as string}/upload/complete`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(completeBody)
      .expect(202);
    expect(bodyOf(res)).toEqual({ publicId, processingStatus: 'processing' });

    const row = await videoRepository.findOneByOrFail({
      public_id: publicId as string,
    });
    expect(row.processing_status).toBe('processing');
    expect(row.uploaded_at).not.toBeNull();
    expect(row.upload_id).toBeNull();

    const jobs = await queue.getJobs(['waiting', 'delayed', 'prioritized']);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].name).toBe(JOB_NAMES.PROCESS_VIDEO);
    expect(jobs[0].data).toEqual({ videoId: row.id });

    const again = await request(app.getHttpServer())
      .post(`/videos/${publicId as string}/upload/complete`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send(completeBody)
      .expect(409);
    expect(bodyOf(again).error).toBe('VIDEO_NOT_UPLOADING');
  });

  test('complete-upload-rejects-invalid-parts', async () => {
    const { publicId } = await initiate(ownerToken, {
      ...validBody,
      sizeBytes: 2048,
    });
    await uploadPart(publicId as string, 1, Buffer.alloc(2048, 3));

    const res = await request(app.getHttpServer())
      .post(`/videos/${publicId as string}/upload/complete`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ parts: [{ partNumber: 1, etag: '"not-a-real-etag"' }] })
      .expect(400);
    expect(bodyOf(res).error).toBe('INVALID_UPLOAD_PARTS');

    const row = await videoRepository.findOneByOrFail({
      public_id: publicId as string,
    });
    expect(row.processing_status).toBe('uploading');
  });

  // 4. Isolamento por dono (rotas …/upload/*)

  test('upload-routes-hide-other-owners-videos', async () => {
    const { publicId } = await initiate(ownerToken);
    const otherToken = await registerConfirmAndLogin('other@example.com');
    const id = publicId as string;

    const sign = await request(app.getHttpServer())
      .post(`/videos/${id}/upload/parts`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ partNumbers: [1] })
      .expect(404);
    expect(bodyOf(sign).error).toBe('VIDEO_NOT_FOUND');

    const list = await request(app.getHttpServer())
      .get(`/videos/${id}/upload/parts`)
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(404);
    expect(bodyOf(list).error).toBe('VIDEO_NOT_FOUND');

    const complete = await request(app.getHttpServer())
      .post(`/videos/${id}/upload/complete`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ parts: [{ partNumber: 1, etag: 'x' }] })
      .expect(404);
    expect(bodyOf(complete).error).toBe('VIDEO_NOT_FOUND');

    const unknown = await request(app.getHttpServer())
      .post('/videos/unknown-public-id/upload/parts')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ partNumbers: [1] })
      .expect(404);
    expect(bodyOf(unknown).error).toBe('VIDEO_NOT_FOUND');
  });
});
