import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { type Job, UnrecoverableError } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { MediaModule } from '../media/media.module';
import type { ProcessVideoJobData } from '../queue/queue.constants';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { browserRequest } from '../test/s3-browser';
import { User } from '../users/entities/user.entity';
import { Video } from './entities/video.entity';
import { generatePublicId } from './public-id.util';
import { VideoProcessor } from './video.processor';
import { VideoProcessingStatus, videoStorageKeys } from './videos.constants';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

function jobFor(videoId: string): Job<ProcessVideoJobData> {
  return {
    data: { videoId },
    attemptsMade: 0,
    opts: { attempts: 3 },
  } as unknown as Job<ProcessVideoJobData>;
}

describe('VideoProcessor (integration, DB + MinIO + FFmpeg)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storage: StorageService;
  let processor: VideoProcessor;
  let fixtures: string;
  let mp4: Buffer;
  let mkv: Buffer;
  let channel: Channel;

  beforeAll(async () => {
    fixtures = mkdtempSync(join(tmpdir(), 'processor-'));
    const src = [
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=3:size=320x240:rate=25',
    ];
    const enc = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'];
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      ...src,
      ...enc,
      join(fixtures, 'a.mp4'),
    ]);
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      ...src,
      ...enc,
      join(fixtures, 'a.mkv'),
    ]);
    mp4 = readFileSync(join(fixtures, 'a.mp4'));
    mkv = readFileSync(join(fixtures, 'a.mkv'));

    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(
          createTestDataSource(ALL_ENTITIES, { synchronize: false }).options,
        ),
        TypeOrmModule.forFeature([Video]),
        StorageModule,
        MediaModule,
      ],
      providers: [VideoProcessor],
    }).compile();
    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    storage = module.get(StorageService);
    processor = module.get(VideoProcessor);
  }, 120000);

  afterAll(async () => {
    rmSync(fixtures, { recursive: true, force: true });
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource.getRepository(User).save({
      email: 'processor@example.com',
      password: 'hashed',
    });
    channel = await dataSource.getRepository(Channel).save({
      name: 'processor',
      nickname: 'processor',
      user_id: user.id,
    });
  });

  async function uploadedVideo(
    bytes: Buffer,
    filename: string,
  ): Promise<Video> {
    const video = videoRepository.create({
      public_id: generatePublicId(),
      channel_id: channel.id,
      title: filename,
      original_filename: filename,
      content_type: 'video/mp4',
      size_bytes: bytes.length,
      storage_key: 'pending',
      processing_status: VideoProcessingStatus.PROCESSING,
      uploaded_at: new Date(),
    });
    await videoRepository.save(video);
    video.storage_key = videoStorageKeys.original(video.id);
    await videoRepository.save(video);
    await storage.putObject(video.storage_key, bytes, 'video/mp4');
    return video;
  }

  it('processes an MP4/h264 upload to ready with metadata and a thumbnail', async () => {
    const video = await uploadedVideo(mp4, 'clip.mp4');

    await processor.process(jobFor(video.id));

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.processing_status).toBe(VideoProcessingStatus.READY);
    expect(row.duration_seconds).toBeCloseTo(3, 0);
    expect(row.width).toBe(320);
    expect(row.height).toBe(240);
    expect(row.video_codec).toBe('h264');
    expect(row.container_format).toContain('mp4');
    expect(row.thumbnail_key).toBe(`videos/${video.id}/thumbnail.jpg`);
    expect(row.processed_at).toBeInstanceOf(Date);
    expect(row.failure_reason).toBeNull();

    const thumbnail = await browserRequest(
      await storage.presignGetObject(row.thumbnail_key!),
    );
    expect(thumbnail.status).toBe(200);
    expect(thumbnail.headers['content-type']).toBe('image/jpeg');
    expect(thumbnail.body.length).toBeGreaterThan(0);
  }, 60000);

  it('is idempotent: reprocessing a ready video does not change the row', async () => {
    const video = await uploadedVideo(mp4, 'clip.mp4');
    await processor.process(jobFor(video.id));
    const before = await videoRepository.findOneByOrFail({ id: video.id });

    await processor.process(jobFor(video.id));

    const after = await videoRepository.findOneByOrFail({ id: video.id });
    expect(after).toEqual(before);
  }, 60000);

  it('fails an MKV upload with UNSUPPORTED_VIDEO_CONTENT and no retry', async () => {
    const video = await uploadedVideo(mkv, 'clip.mkv');

    await expect(processor.process(jobFor(video.id))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.processing_status).toBe(VideoProcessingStatus.FAILED);
    expect(row.failure_reason).toBe('UNSUPPORTED_VIDEO_CONTENT');
    expect(row.thumbnail_key).toBeNull();
  }, 60000);
});
