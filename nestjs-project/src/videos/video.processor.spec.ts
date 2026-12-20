import { writeFile } from 'fs/promises';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { type Job, UnrecoverableError } from 'bullmq';
import {
  MediaProcessingError,
  UnsupportedVideoContentError,
} from '../media/media.errors';
import {
  MediaProbeService,
  type ProbeResult,
} from '../media/media-probe.service';
import type { ProcessVideoJobData } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import { VideoProcessor } from './video.processor';
import { VideoProcessingStatus } from './videos.constants';

const PROBED: ProbeResult = {
  durationSeconds: 3,
  sizeBytes: 1000,
  containerFormat: 'mov,mp4,m4a,3gp,3g2,mj2',
  videoCodec: 'h264',
  width: 1280,
  height: 720,
};

function job(attemptsMade = 0, attempts = 3): Job<ProcessVideoJobData> {
  return {
    data: { videoId: 'video-1' },
    attemptsMade,
    opts: { attempts },
  } as unknown as Job<ProcessVideoJobData>;
}

describe('VideoProcessor', () => {
  let processor: VideoProcessor;
  let repo: { findOneBy: jest.Mock; update: jest.Mock };
  let storage: { presignInternalGetObject: jest.Mock; putObject: jest.Mock };
  let media: {
    probe: jest.Mock;
    assertBrowserPlayable: jest.Mock;
    extractThumbnail: jest.Mock;
  };

  beforeEach(async () => {
    repo = {
      findOneBy: jest.fn().mockResolvedValue(
        Object.assign(new Video(), {
          id: 'video-1',
          storage_key: 'videos/video-1/original',
          processing_status: VideoProcessingStatus.PROCESSING,
        }),
      ),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    storage = {
      presignInternalGetObject: jest
        .fn()
        .mockResolvedValue('http://minio:9000/signed'),
      putObject: jest.fn().mockResolvedValue(undefined),
    };
    media = {
      probe: jest.fn().mockResolvedValue(PROBED),
      assertBrowserPlayable: jest.fn(),
      // Writes a fake JPEG where the processor asks for it.
      extractThumbnail: jest.fn((_input: string, output: string) =>
        writeFile(output, Buffer.from('jpeg')),
      ),
    };

    const module = await Test.createTestingModule({
      providers: [
        VideoProcessor,
        { provide: getRepositoryToken(Video), useValue: repo },
        { provide: StorageService, useValue: storage },
        { provide: MediaProbeService, useValue: media },
      ],
    }).compile();
    processor = module.get(VideoProcessor);
  });

  describe('process', () => {
    it.each([VideoProcessingStatus.READY, VideoProcessingStatus.FAILED])(
      'should skip a video that is already %s',
      async (status) => {
        repo.findOneBy.mockResolvedValue(
          Object.assign(new Video(), {
            id: 'video-1',
            processing_status: status,
          }),
        );

        await processor.process(job());

        expect(media.probe).not.toHaveBeenCalled();
        expect(repo.update).not.toHaveBeenCalled();
      },
    );

    it('should persist metadata, upload the thumbnail and mark ready', async () => {
      await processor.process(job());

      expect(media.probe).toHaveBeenCalledWith('http://minio:9000/signed');
      expect(repo.update).toHaveBeenCalledWith('video-1', {
        duration_seconds: 3,
        width: 1280,
        height: 720,
        video_codec: 'h264',
        container_format: 'mov,mp4,m4a,3gp,3g2,mj2',
      });
      expect(storage.putObject).toHaveBeenCalledWith(
        'videos/video-1/thumbnail.jpg',
        Buffer.from('jpeg'),
        'image/jpeg',
      );
      expect(repo.update).toHaveBeenLastCalledWith('video-1', {
        processing_status: VideoProcessingStatus.READY,
        thumbnail_key: 'videos/video-1/thumbnail.jpg',
        processed_at: expect.any(Date) as Date,
      });
    });

    it('should mark unsupported content failed and stop retries', async () => {
      media.assertBrowserPlayable.mockImplementation(() => {
        throw new UnsupportedVideoContentError('mkv');
      });

      await expect(processor.process(job())).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'video-1', processing_status: VideoProcessingStatus.PROCESSING },
        expect.objectContaining({
          processing_status: VideoProcessingStatus.FAILED,
          failure_reason: 'UNSUPPORTED_VIDEO_CONTENT',
        }),
      );
      expect(storage.putObject).not.toHaveBeenCalled();
    });

    it('should let ffmpeg errors propagate so BullMQ retries', async () => {
      media.extractThumbnail.mockRejectedValue(
        new MediaProcessingError('boom'),
      );

      await expect(processor.process(job())).rejects.toBeInstanceOf(
        MediaProcessingError,
      );
      expect(repo.update).not.toHaveBeenCalledWith(
        'video-1',
        expect.objectContaining({
          processing_status: VideoProcessingStatus.READY,
        }),
      );
    });
  });

  describe('onFailed', () => {
    it('should mark PROCESSING_FAILED after the last attempt', async () => {
      await processor.onFailed(job(3, 3), new MediaProcessingError('boom'));

      expect(repo.update).toHaveBeenCalledWith(
        { id: 'video-1', processing_status: VideoProcessingStatus.PROCESSING },
        expect.objectContaining({
          processing_status: VideoProcessingStatus.FAILED,
          failure_reason: 'PROCESSING_FAILED',
        }),
      );
    });

    it('should leave the video alone while attempts remain', async () => {
      await processor.onFailed(job(1, 3), new MediaProcessingError('boom'));

      expect(repo.update).not.toHaveBeenCalled();
    });

    it('should not overwrite an unrecoverable rejection', async () => {
      await processor.onFailed(job(1, 3), new UnrecoverableError('mkv'));

      expect(repo.update).not.toHaveBeenCalled();
    });
  });
});
