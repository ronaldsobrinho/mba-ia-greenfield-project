import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import { VideoNotUploadingException } from '../common/exceptions/domain.exception';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { JOB_SCHEDULER_IDS, QUEUE_NAMES } from '../queue/queue.constants';
import { QueueModule } from '../queue/queue.module';
import { StorageUploadNotFoundError } from '../storage/storage.errors';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { AbandonedUploadSweepProcessor } from './abandoned-upload-sweep.processor';
import { AbandonedUploadSweepScheduler } from './abandoned-upload-sweep.scheduler';
import { Video } from './entities/video.entity';
import { VideoProcessingStatus } from './videos.constants';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('AbandonedUploadSweepProcessor (integration, DB + MinIO + Redis)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storage: StorageService;
  let videos: VideosService;
  let sweep: AbandonedUploadSweepProcessor;
  let maintenanceQueue: Queue;
  let userId: string;

  beforeAll(async () => {
    // The processor is built by hand: registering it as a provider next to
    // BullModule would start a real worker competing with the test.
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, queueConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(
          createTestDataSource(ALL_ENTITIES, { synchronize: false }).options,
        ),
        QueueModule,
        VideosModule,
      ],
      providers: [AbandonedUploadSweepScheduler],
    }).compile();

    dataSource = module.get(DataSource);
    videoRepository = module.get<Repository<Video>>(getRepositoryToken(Video));
    storage = module.get(StorageService);
    videos = module.get(VideosService);
    sweep = new AbandonedUploadSweepProcessor(
      videoRepository,
      storage,
      module.get<ConfigType<typeof videosConfig>>(videosConfig.KEY),
    );
    maintenanceQueue = module.get<Queue>(
      getQueueToken(QUEUE_NAMES.VIDEO_MAINTENANCE),
    );
    await maintenanceQueue.waitUntilReady();
  });

  afterAll(async () => {
    await maintenanceQueue.obliterate({ force: true });
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource.getRepository(User).save({
      email: 'sweep@example.com',
      password: 'hashed',
    });
    await dataSource.getRepository(Channel).save({
      name: 'sweep',
      nickname: 'sweep',
      user_id: user.id,
    });
    userId = user.id;
  });

  async function draftCreatedHoursAgo(hours: number): Promise<Video> {
    const { publicId } = await videos.initiateUpload(userId, {
      filename: 'clip.mp4',
      contentType: 'video/mp4',
      sizeBytes: 1024,
    });
    await dataSource.query(
      `UPDATE videos SET created_at = now() - make_interval(hours => $1) WHERE public_id = $2`,
      [hours, publicId],
    );
    return videoRepository.findOneByOrFail({ public_id: publicId });
  }

  it('abandons an old draft and aborts its multipart upload; leaves recent drafts alone', async () => {
    const stale = await draftCreatedHoursAgo(13);
    const recent = await draftCreatedHoursAgo(1);

    const result = await sweep.process();

    expect(result).toEqual({ abandoned: 1, errors: 0 });
    const staleRow = await videoRepository.findOneByOrFail({ id: stale.id });
    expect(staleRow.processing_status).toBe(VideoProcessingStatus.FAILED);
    expect(staleRow.failure_reason).toBe('UPLOAD_ABANDONED');
    expect(staleRow.upload_id).toBeNull();
    await expect(
      storage.listParts(stale.storage_key, stale.upload_id!),
    ).rejects.toBeInstanceOf(StorageUploadNotFoundError);

    const recentRow = await videoRepository.findOneByOrFail({ id: recent.id });
    expect(recentRow).toEqual(recent);

    await expect(
      videos.signUploadParts(userId, stale.public_id, [1]),
    ).rejects.toBeInstanceOf(VideoNotUploadingException);

    await storage.abortMultipartUpload(recent.storage_key, recent.upload_id!);
  });

  it('treats an upload already gone from storage as aborted', async () => {
    const stale = await draftCreatedHoursAgo(13);
    await storage.abortMultipartUpload(stale.storage_key, stale.upload_id!);

    await expect(sweep.process()).resolves.toEqual({ abandoned: 1, errors: 0 });
    const row = await videoRepository.findOneByOrFail({ id: stale.id });
    expect(row.failure_reason).toBe('UPLOAD_ABANDONED');
  });

  it('registers a single job scheduler across worker restarts', async () => {
    const scheduler = module.get(AbandonedUploadSweepScheduler);

    await scheduler.onApplicationBootstrap();
    await scheduler.onApplicationBootstrap();

    const schedulers = await maintenanceQueue.getJobSchedulers();
    expect(
      schedulers.filter(
        (s) => s.key === JOB_SCHEDULER_IDS.ABANDONED_UPLOAD_SWEEP,
      ),
    ).toHaveLength(1);
  });
});
