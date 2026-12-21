import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Channel } from '../src/channels/entities/channel.entity';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { MailService } from '../src/mail/mail.service';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { bodyOf } from '../src/test/response-body';
import { browserRequest } from '../src/test/s3-browser';
import { User } from '../src/users/entities/user.entity';
import { Video } from '../src/videos/entities/video.entity';
import { generatePublicId } from '../src/videos/public-id.util';
import {
  VideoProcessingStatus,
  videoStorageKeys,
} from '../src/videos/videos.constants';

describe('videos-playback', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storage: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  let ownerToken: string;
  let ownerChannel: Channel;
  let fixtures: string;
  let mp4: Buffer;
  let thumbnail: Buffer;
  const publicHost = new URL(process.env.S3_PUBLIC_ENDPOINT!).host;

  beforeAll(async () => {
    fixtures = mkdtempSync(join(tmpdir(), 'playback-'));
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=25',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      join(fixtures, 'clip.mp4'),
    ]);
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-i',
      join(fixtures, 'clip.mp4'),
      '-frames:v',
      '1',
      join(fixtures, 'thumb.jpg'),
    ]);
    mp4 = readFileSync(join(fixtures, 'clip.mp4'));
    thumbnail = readFileSync(join(fixtures, 'thumb.jpg'));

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
    storage = moduleFixture.get(StorageService);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 120000);

  afterAll(async () => {
    rmSync(fixtures, { recursive: true, force: true });
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    ownerToken = await registerConfirmAndLogin('owner@example.com');
    ownerChannel = await channelOf('owner@example.com');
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

  async function channelOf(email: string): Promise<Channel> {
    const user = await dataSource
      .getRepository(User)
      .findOneByOrFail({ email });
    return dataSource
      .getRepository(Channel)
      .findOneByOrFail({ user_id: user.id });
  }

  async function seedVideo(overrides: Partial<Video>): Promise<Video> {
    const video = await videoRepository.save(
      videoRepository.create({
        public_id: generatePublicId(),
        channel_id: ownerChannel.id,
        title: 'aula',
        original_filename: 'aula.mp4',
        content_type: 'video/mp4',
        size_bytes: mp4.length,
        storage_key: 'pending',
        ...overrides,
      }),
    );
    video.storage_key = videoStorageKeys.original(video.id);
    return videoRepository.save(video);
  }

  async function seedReadyVideo(): Promise<Video> {
    const video = await seedVideo({
      processing_status: VideoProcessingStatus.READY,
      duration_seconds: 2,
      width: 320,
      height: 240,
      video_codec: 'h264',
      container_format: 'mov,mp4,m4a,3gp,3g2,mj2',
      uploaded_at: new Date(),
      processed_at: new Date(),
    });
    video.thumbnail_key = videoStorageKeys.thumbnail(video.id);
    await videoRepository.save(video);
    await storage.putObject(video.storage_key, mp4, 'video/mp4');
    await storage.putObject(video.thumbnail_key, thumbnail, 'image/jpeg');
    return video;
  }

  const get = (path: string, token?: string) => {
    const req = request(app.getHttpServer()).get(path);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };

  // 1. Ler vídeo (GET /videos/{publicId})

  test('get-video-returns-state-and-metadata', async () => {
    const processing = await seedVideo({
      processing_status: VideoProcessingStatus.PROCESSING,
    });
    const res1 = await get(
      `/videos/${processing.public_id}`,
      ownerToken,
    ).expect(200);
    expect(bodyOf(res1)).toMatchObject({
      processingStatus: 'processing',
      sizeBytes: mp4.length,
      thumbnailUrl: null,
    });
    expect(new Date(bodyOf(res1).createdAt as string).toISOString()).toBe(
      bodyOf(res1).createdAt,
    );

    const ready = await seedReadyVideo();
    const res2 = await get(`/videos/${ready.public_id}`, ownerToken).expect(
      200,
    );
    expect(bodyOf(res2)).toMatchObject({
      processingStatus: 'ready',
      durationSeconds: 2,
      width: 320,
      height: 240,
      videoCodec: 'h264',
      containerFormat: 'mov,mp4,m4a,3gp,3g2,mj2',
    });
    expect(new URL(bodyOf(res2).thumbnailUrl as string).host).toBe(publicHost);

    const failed = await seedVideo({
      processing_status: VideoProcessingStatus.FAILED,
      failure_reason: 'UNSUPPORTED_VIDEO_CONTENT',
    });
    const res3 = await get(`/videos/${failed.public_id}`, ownerToken).expect(
      200,
    );
    expect(bodyOf(res3)).toMatchObject({
      processingStatus: 'failed',
      failureReason: 'UNSUPPORTED_VIDEO_CONTENT',
    });
  });

  // 2. Streaming (GET /videos/{publicId}/stream)

  test('stream-url-supports-range-requests', async () => {
    const video = await seedReadyVideo();

    const res = await get(
      `/videos/${video.public_id}/stream`,
      ownerToken,
    ).expect(200);
    const url = bodyOf(res).url as string;
    const expiresAt = bodyOf(res).expiresAt as string;
    expect(new URL(url).host).toBe(publicHost);
    expect(new Date(expiresAt).toISOString()).toBe(expiresAt);

    const ranged = await browserRequest(url, {
      headers: { Range: 'bytes=0-1023' },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.headers['content-range']).toBe(`bytes 0-1023/${mp4.length}`);
    expect(ranged.body.length).toBe(1024);
  });

  test('stream-requires-ready-video', async () => {
    const video = await seedVideo({
      processing_status: VideoProcessingStatus.PROCESSING,
    });

    const stream = await get(
      `/videos/${video.public_id}/stream`,
      ownerToken,
    ).expect(409);
    expect(bodyOf(stream).error).toBe('VIDEO_NOT_READY');

    const download = await get(
      `/videos/${video.public_id}/download`,
      ownerToken,
    ).expect(409);
    expect(bodyOf(download).error).toBe('VIDEO_NOT_READY');
  });

  // 3. Download (GET /videos/{publicId}/download)

  test('download-url-forces-attachment', async () => {
    const video = await seedReadyVideo();

    const res = await get(
      `/videos/${video.public_id}/download`,
      ownerToken,
    ).expect(200);
    expect(bodyOf(res).url).toEqual(expect.any(String));
    expect(bodyOf(res).expiresAt).toEqual(expect.any(String));

    const file = await browserRequest(bodyOf(res).url as string);
    expect(file.status).toBe(200);
    expect(file.headers['content-disposition']).toContain(
      'attachment; filename="aula.mp4"',
    );
  });

  // 4. Autorização (as três rotas)

  test('read-routes-are-owner-only', async () => {
    const video = await seedReadyVideo();
    const otherToken = await registerConfirmAndLogin('other@example.com');
    const paths = [
      `/videos/${video.public_id}`,
      `/videos/${video.public_id}/stream`,
      `/videos/${video.public_id}/download`,
    ];

    for (const path of paths) {
      const res = await get(path, otherToken).expect(404);
      expect(bodyOf(res).error).toBe('VIDEO_NOT_FOUND');
    }
    for (const path of paths) {
      await get(path).expect(401);
    }

    const unknown = await get('/videos/unknown-public-id', ownerToken).expect(
      404,
    );
    expect(bodyOf(unknown).error).toBe('VIDEO_NOT_FOUND');
  });
});
