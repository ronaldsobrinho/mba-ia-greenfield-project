import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { QueryFailedError } from 'typeorm';
import videosConfig from '../config/videos.config';
import { Channel } from '../channels/entities/channel.entity';
import {
  InvalidPartNumbersException,
  InvalidUploadPartsException,
  UnsupportedVideoFormatException,
  UploadSessionExpiredException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoNotUploadingException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import {
  JOB_NAMES,
  PROCESS_VIDEO_JOB_OPTIONS,
  QUEUE_NAMES,
} from '../queue/queue.constants';
import {
  StorageInvalidPartsError,
  StorageUploadNotFoundError,
} from '../storage/storage.errors';
import { StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import { VideoProcessingStatus } from './videos.constants';
import { titleFromFilename, VideosService } from './videos.service';

const PART_SIZE = 64 * 1024 * 1024;
const USER_ID = 'user-1';

function makeVideo(overrides: Partial<Video> = {}): Video {
  return Object.assign(new Video(), {
    id: 'video-1',
    public_id: 'pub12345678',
    channel_id: 'channel-1',
    title: 'aula',
    original_filename: 'aula.mp4',
    content_type: 'video/mp4',
    size_bytes: 3 * PART_SIZE,
    storage_key: 'videos/video-1/original',
    upload_id: 'upload-1',
    processing_status: VideoProcessingStatus.UPLOADING,
    ...overrides,
  });
}

function uniqueViolation(): QueryFailedError {
  return new QueryFailedError(
    'INSERT',
    [],
    Object.assign(new Error('dup'), { code: '23505' }),
  );
}

describe('VideosService', () => {
  let service: VideosService;
  let videoRepository: {
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let channelRepository: { findOne: jest.Mock };
  let storage: jest.Mocked<
    Pick<
      StorageService,
      | 'createMultipartUpload'
      | 'abortMultipartUpload'
      | 'presignUploadPart'
      | 'listParts'
      | 'completeMultipartUpload'
      | 'presignGetObject'
    >
  >;
  let queue: { add: jest.Mock };
  let ownedVideo: Video | null;

  beforeEach(async () => {
    ownedVideo = makeVideo();
    const queryBuilder = {
      innerJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn(() => Promise.resolve(ownedVideo)),
    };
    videoRepository = {
      create: jest.fn((fields: Partial<Video>) => makeVideo(fields)),
      save: jest.fn((video: Video) => Promise.resolve(video)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => queryBuilder),
    };
    channelRepository = {
      findOne: jest.fn().mockResolvedValue({ id: 'channel-1' }),
    };
    storage = {
      createMultipartUpload: jest.fn().mockResolvedValue('upload-1'),
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
      presignUploadPart: jest.fn((_key: string, _uploadId: string, n: number) =>
        Promise.resolve(`http://localhost:9000/part-${n}`),
      ),
      listParts: jest.fn().mockResolvedValue([]),
      completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
      presignGetObject: jest.fn(
        (key: string, opts?: { downloadFilename?: string }) =>
          Promise.resolve(
            `http://localhost:9000/${key}${opts?.downloadFilename ? '?dl' : ''}`,
          ),
      ),
    };
    queue = { add: jest.fn().mockResolvedValue({}) };

    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: getRepositoryToken(Channel), useValue: channelRepository },
        { provide: StorageService, useValue: storage },
        {
          provide: getQueueToken(QUEUE_NAMES.VIDEO_PROCESSING),
          useValue: queue,
        },
        {
          provide: videosConfig.KEY,
          useValue: {
            uploadPartSizeBytes: PART_SIZE,
            presignedUrlTtlSeconds: 3600,
          },
        },
      ],
    }).compile();
    service = module.get(VideosService);
  });

  describe('initiateUpload', () => {
    const input = {
      filename: 'aula.mp4',
      contentType: 'video/mp4',
      sizeBytes: 50 * 1024 * 1024,
    };

    it('should create the draft with the multipart upload id and return part sizing', async () => {
      const result = await service.initiateUpload(USER_ID, {
        ...input,
        sizeBytes: PART_SIZE * 2 + 1,
      });

      expect(result).toMatchObject({
        title: 'aula',
        processingStatus: VideoProcessingStatus.UPLOADING,
        partSize: PART_SIZE,
        partCount: 3,
      });
      const saved = (
        videoRepository.save.mock.calls as unknown[][]
      )[0][0] as Video;
      expect(saved.upload_id).toBe('upload-1');
      expect(saved.storage_key).toBe(`videos/${saved.id}/original`);
      expect(storage.createMultipartUpload).toHaveBeenCalledWith(
        saved.storage_key,
        'video/mp4',
      );
    });

    it('should reject a content type outside the allowlist without side effects', async () => {
      await expect(
        service.initiateUpload(USER_ID, {
          ...input,
          contentType: 'video/quicktime',
        }),
      ).rejects.toBeInstanceOf(UnsupportedVideoFormatException);
      expect(storage.createMultipartUpload).not.toHaveBeenCalled();
      expect(videoRepository.save).not.toHaveBeenCalled();
    });

    it('should accept exactly 10 GiB and reject one byte more', async () => {
      await expect(
        service.initiateUpload(USER_ID, { ...input, sizeBytes: 10737418240 }),
      ).resolves.toBeDefined();
      await expect(
        service.initiateUpload(USER_ID, { ...input, sizeBytes: 10737418241 }),
      ).rejects.toBeInstanceOf(VideoTooLargeException);
    });

    it('should retry with a new public id on a unique violation', async () => {
      videoRepository.save
        .mockRejectedValueOnce(uniqueViolation())
        .mockImplementationOnce((video: Video) => Promise.resolve(video));

      await service.initiateUpload(USER_ID, input);

      expect(videoRepository.save).toHaveBeenCalledTimes(2);
      const [first, second] = (
        videoRepository.save.mock.calls as unknown[][]
      ).map((c) => (c[0] as Video).public_id);
      expect(first).not.toBe(second);
    });

    it('should abort the multipart upload when the draft cannot be saved', async () => {
      videoRepository.save.mockRejectedValue(new Error('db down'));

      await expect(service.initiateUpload(USER_ID, input)).rejects.toThrow(
        'db down',
      );
      expect(storage.abortMultipartUpload).toHaveBeenCalledWith(
        expect.stringMatching(/^videos\/.+\/original$/),
        'upload-1',
      );
    });
  });

  describe('signUploadParts', () => {
    it('should sign each requested part and return the expiry', async () => {
      const before = Date.now();
      const result = await service.signUploadParts(USER_ID, 'pub', [1, 2]);

      expect(result.parts).toEqual([
        { partNumber: 1, url: 'http://localhost:9000/part-1' },
        { partNumber: 2, url: 'http://localhost:9000/part-2' },
      ]);
      expect(result.expiresAt.getTime()).toBeGreaterThanOrEqual(
        before + 3600 * 1000,
      );
    });

    it('should reject part numbers above partCount', async () => {
      await expect(
        service.signUploadParts(USER_ID, 'pub', [4]),
      ).rejects.toBeInstanceOf(InvalidPartNumbersException);
    });

    it('should hide videos the caller does not own', async () => {
      ownedVideo = null;
      await expect(
        service.signUploadParts(USER_ID, 'pub', [1]),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });

    it('should reject a video that is no longer uploading', async () => {
      ownedVideo = makeVideo({
        processing_status: VideoProcessingStatus.PROCESSING,
        upload_id: null,
      });
      await expect(
        service.signUploadParts(USER_ID, 'pub', [1]),
      ).rejects.toBeInstanceOf(VideoNotUploadingException);
    });
  });

  describe('listUploadedParts', () => {
    it('should map NoSuchUpload to UPLOAD_SESSION_EXPIRED', async () => {
      storage.listParts.mockRejectedValue(new StorageUploadNotFoundError());
      await expect(
        service.listUploadedParts(USER_ID, 'pub'),
      ).rejects.toBeInstanceOf(UploadSessionExpiredException);
    });
  });

  describe('completeUpload', () => {
    const parts = [{ partNumber: 1, etag: '"etag-1"' }];

    it('should move the video to processing and enqueue process-video', async () => {
      const result = await service.completeUpload(USER_ID, 'pub', parts);

      expect(result).toEqual({
        publicId: 'pub12345678',
        processingStatus: VideoProcessingStatus.PROCESSING,
      });
      expect(videoRepository.update).toHaveBeenCalledWith(
        { id: 'video-1', processing_status: VideoProcessingStatus.UPLOADING },
        expect.objectContaining({
          processing_status: VideoProcessingStatus.PROCESSING,
          upload_id: null,
          uploaded_at: expect.any(Date) as Date,
        }),
      );
      expect(queue.add).toHaveBeenCalledWith(
        JOB_NAMES.PROCESS_VIDEO,
        { videoId: 'video-1' },
        PROCESS_VIDEO_JOB_OPTIONS,
      );
    });

    it('should map rejected parts to INVALID_UPLOAD_PARTS and not enqueue', async () => {
      storage.completeMultipartUpload.mockRejectedValue(
        new StorageInvalidPartsError('InvalidPart'),
      );
      await expect(
        service.completeUpload(USER_ID, 'pub', parts),
      ).rejects.toBeInstanceOf(InvalidUploadPartsException);
      expect(videoRepository.update).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('should map NoSuchUpload to UPLOAD_SESSION_EXPIRED', async () => {
      storage.completeMultipartUpload.mockRejectedValue(
        new StorageUploadNotFoundError(),
      );
      await expect(
        service.completeUpload(USER_ID, 'pub', parts),
      ).rejects.toBeInstanceOf(UploadSessionExpiredException);
    });

    it('should not enqueue when a concurrent completion already moved the video', async () => {
      videoRepository.update.mockResolvedValue({ affected: 0 });
      await expect(
        service.completeUpload(USER_ID, 'pub', parts),
      ).rejects.toBeInstanceOf(VideoNotUploadingException);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('should hide videos the caller does not own', async () => {
      ownedVideo = null;
      await expect(
        service.completeUpload(USER_ID, 'pub', parts),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });
  });

  describe('read, stream and download', () => {
    const readyVideo = () =>
      makeVideo({
        processing_status: VideoProcessingStatus.READY,
        upload_id: null,
        thumbnail_key: 'videos/video-1/thumbnail.jpg',
        duration_seconds: 3,
        created_at: new Date('2026-12-20T10:00:00Z'),
      });

    it('getVideo should presign the thumbnail only when ready', async () => {
      ownedVideo = readyVideo();
      const ready = await service.getVideo(USER_ID, 'pub');
      expect(ready.thumbnailUrl).toBe(
        'http://localhost:9000/videos/video-1/thumbnail.jpg',
      );
      expect(ready.durationSeconds).toBe(3);

      ownedVideo = makeVideo({
        processing_status: VideoProcessingStatus.PROCESSING,
        thumbnail_key: null,
      });
      const processing = await service.getVideo(USER_ID, 'pub');
      expect(processing.thumbnailUrl).toBeNull();
    });

    it('getVideo should hide videos the caller does not own', async () => {
      ownedVideo = null;
      await expect(service.getVideo(USER_ID, 'pub')).rejects.toBeInstanceOf(
        VideoNotFoundException,
      );
    });

    it.each(['getStreamUrl', 'getDownloadUrl'] as const)(
      '%s should require a ready video',
      async (method) => {
        ownedVideo = makeVideo({
          processing_status: VideoProcessingStatus.PROCESSING,
        });
        await expect(service[method](USER_ID, 'pub')).rejects.toBeInstanceOf(
          VideoNotReadyException,
        );
      },
    );

    it.each(['getStreamUrl', 'getDownloadUrl'] as const)(
      '%s should hide videos the caller does not own',
      async (method) => {
        ownedVideo = null;
        await expect(service[method](USER_ID, 'pub')).rejects.toBeInstanceOf(
          VideoNotFoundException,
        );
      },
    );

    it('getStreamUrl should presign the original without disposition', async () => {
      ownedVideo = readyVideo();
      const { url, expiresAt } = await service.getStreamUrl(USER_ID, 'pub');

      expect(url).toBe('http://localhost:9000/videos/video-1/original');
      expect(storage.presignGetObject).toHaveBeenCalledWith(
        'videos/video-1/original',
      );
      expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    });

    it('getDownloadUrl should pass the original filename', async () => {
      ownedVideo = readyVideo();
      await service.getDownloadUrl(USER_ID, 'pub');

      expect(storage.presignGetObject).toHaveBeenCalledWith(
        'videos/video-1/original',
        { downloadFilename: 'aula.mp4' },
      );
    });
  });

  describe('titleFromFilename', () => {
    it.each([
      ['aula.mp4', 'aula'],
      ['my.trip.webm', 'my.trip'],
      ['noext', 'noext'],
      ['.hidden', '.hidden'],
    ])('%s -> %s', (filename, title) => {
      expect(titleFromFilename(filename)).toBe(title);
    });
  });
});
