import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import {
  UnsupportedVideoFormatException,
  VideoNotFoundException,
} from '../common/exceptions/domain.exception';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { JOB_NAMES, QUEUE_NAMES } from '../queue/queue.constants';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { browserRequest } from '../test/s3-browser';
import { User } from '../users/entities/user.entity';
import { Video } from './entities/video.entity';
import { VideoProcessingStatus } from './videos.constants';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideosService (integration)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let service: VideosService;
  let videoRepository: Repository<Video>;
  let queue: Queue;
  let counter = 0;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, queueConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(
          createTestDataSource(ALL_ENTITIES, { synchronize: false }).options,
        ),
        VideosModule,
      ],
    }).compile();
    dataSource = module.get(DataSource);
    service = module.get(VideosService);
    videoRepository = dataSource.getRepository(Video);
    queue = module.get<Queue>(getQueueToken(QUEUE_NAMES.VIDEO_PROCESSING));
    await queue.waitUntilReady();
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
  });

  async function createUser(): Promise<User> {
    const n = ++counter;
    const user = await dataSource.getRepository(User).save({
      email: `videos_svc_${n}@example.com`,
      password: 'hashed',
    });
    await dataSource.getRepository(Channel).save({
      name: 'owner',
      nickname: `videos_svc_${n}`,
      user_id: user.id,
    });
    return user;
  }

  it('initiateUpload persists an uploading draft with upload_id and derived title', async () => {
    const user = await createUser();

    const result = await service.initiateUpload(user.id, {
      filename: 'aula.mp4',
      contentType: 'video/mp4',
      sizeBytes: 50 * 1024 * 1024,
    });

    const row = await videoRepository.findOneByOrFail({
      public_id: result.publicId,
    });
    expect(row.processing_status).toBe(VideoProcessingStatus.UPLOADING);
    expect(row.upload_id).toEqual(expect.any(String));
    expect(row.title).toBe('aula');
    expect(row.storage_key).toBe(`videos/${row.id}/original`);
    expect(row.size_bytes).toBe(50 * 1024 * 1024);
  });

  it('initiateUpload with an unsupported type creates no row', async () => {
    const user = await createUser();

    await expect(
      service.initiateUpload(user.id, {
        filename: 'clip.mov',
        contentType: 'video/quicktime',
        sizeBytes: 1024,
      }),
    ).rejects.toBeInstanceOf(UnsupportedVideoFormatException);
    expect(await videoRepository.count()).toBe(0);
  });

  it('completeUpload moves the video to processing and enqueues process-video', async () => {
    const user = await createUser();
    const { publicId } = await service.initiateUpload(user.id, {
      filename: 'clip.mp4',
      contentType: 'video/mp4',
      sizeBytes: 1024,
    });
    const { parts } = await service.signUploadParts(user.id, publicId, [1]);
    const put = await browserRequest(parts[0].url, {
      method: 'PUT',
      body: Buffer.alloc(1024, 7),
    });
    expect(put.status).toBe(200);

    const listed = await service.listUploadedParts(user.id, publicId);
    expect(listed).toEqual([
      { partNumber: 1, etag: put.headers.etag, size: 1024 },
    ]);

    const result = await service.completeUpload(user.id, publicId, [
      { partNumber: 1, etag: put.headers.etag as string },
    ]);

    expect(result.processingStatus).toBe(VideoProcessingStatus.PROCESSING);
    const row = await videoRepository.findOneByOrFail({ public_id: publicId });
    expect(row.processing_status).toBe(VideoProcessingStatus.PROCESSING);
    expect(row.uploaded_at).toBeInstanceOf(Date);
    expect(row.upload_id).toBeNull();

    const jobs = await queue.getJobs(['waiting', 'delayed', 'prioritized']);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].name).toBe(JOB_NAMES.PROCESS_VIDEO);
    expect(jobs[0].data).toEqual({ videoId: row.id });
    expect(jobs[0].opts.attempts).toBe(3);
    expect(jobs[0].opts.backoff).toEqual({ type: 'exponential', delay: 1000 });
  }, 60000);

  it("any operation on another user's video yields VIDEO_NOT_FOUND", async () => {
    const owner = await createUser();
    const other = await createUser();
    const { publicId } = await service.initiateUpload(owner.id, {
      filename: 'clip.mp4',
      contentType: 'video/mp4',
      sizeBytes: 1024,
    });

    await expect(
      service.signUploadParts(other.id, publicId, [1]),
    ).rejects.toBeInstanceOf(VideoNotFoundException);
    await expect(
      service.listUploadedParts(other.id, publicId),
    ).rejects.toBeInstanceOf(VideoNotFoundException);
    await expect(
      service.completeUpload(other.id, publicId, [
        { partNumber: 1, etag: 'x' },
      ]),
    ).rejects.toBeInstanceOf(VideoNotFoundException);
  });
});
