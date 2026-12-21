import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { generatePublicId } from '../public-id.util';
import { VideoProcessingStatus } from '../videos.constants';
import { Video } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let channel: Channel;
  let counter = 0;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const n = ++counter;
    const user = await dataSource.getRepository(User).save({
      email: `video_owner_${n}@example.com`,
      password: 'hashed',
    });
    channel = await dataSource.getRepository(Channel).save({
      name: 'Owner',
      nickname: `video_owner_${n}`,
      user_id: user.id,
    });
  });

  function buildVideo(overrides: Partial<Video> = {}): Partial<Video> {
    return {
      public_id: generatePublicId(),
      channel_id: channel.id,
      title: 'clip',
      original_filename: 'clip.mp4',
      content_type: 'video/mp4',
      size_bytes: 10 * 1024 * 1024 * 1024,
      storage_key: 'videos/pending/original',
      ...overrides,
    };
  }

  it('should default processing_status to uploading', async () => {
    const saved = await videoRepository.save(buildVideo());

    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found.processing_status).toBe(VideoProcessingStatus.UPLOADING);
    expect(found.size_bytes).toBe(10 * 1024 * 1024 * 1024);
    expect(found.thumbnail_key).toBeNull();
    expect(found.upload_id).toBeNull();
  });

  it('should enforce unique public_id', async () => {
    const publicId = generatePublicId();
    await videoRepository.save(buildVideo({ public_id: publicId }));

    await expect(
      videoRepository.save(buildVideo({ public_id: publicId })),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('should reject a channel_id that does not exist (FK)', async () => {
    await expect(
      videoRepository.save(
        buildVideo({ channel_id: '00000000-0000-4000-8000-000000000000' }),
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('should reject a processing_status outside the enum', async () => {
    await expect(
      dataSource.query(
        `INSERT INTO videos (public_id, channel_id, title, original_filename, content_type, size_bytes, storage_key, processing_status)
         VALUES ($1, $2, 't', 'f.mp4', 'video/mp4', 1, 'k', 'published')`,
        [generatePublicId(), channel.id],
      ),
    ).rejects.toMatchObject({ code: '22P02' });
  });

  it('should delete videos in cascade when the channel is removed', async () => {
    const saved = await videoRepository.save(buildVideo());

    await dataSource.query('DELETE FROM channels WHERE id = $1', [channel.id]);

    expect(await videoRepository.findOneBy({ id: saved.id })).toBeNull();
  });

  it('should map duration_seconds numeric to a number', async () => {
    const saved = await videoRepository.save(
      buildVideo({ duration_seconds: 12.345 }),
    );

    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found.duration_seconds).toBe(12.345);
  });
});
