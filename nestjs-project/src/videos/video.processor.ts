import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { type Job, UnrecoverableError } from 'bullmq';
import { Repository } from 'typeorm';
import { UnsupportedVideoContentError } from '../media/media.errors';
import { MediaProbeService } from '../media/media-probe.service';
import {
  type ProcessVideoJobData,
  QUEUE_NAMES,
} from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import {
  VIDEO_FAILURE_REASONS,
  type VideoFailureReason,
  VideoProcessingStatus,
  videoStorageKeys,
} from './videos.constants';

const THUMBNAIL_CONTENT_TYPE = 'image/jpeg';

/**
 * Consumes `process-video` in the worker process (per phase-03-videos/TD-07,
 * TD-08, TD-11): ffprobe → TD-12 validation → metadata → thumbnail → ready.
 * At-least-once delivery: the job is idempotent.
 */
@Processor(QUEUE_NAMES.VIDEO_PROCESSING)
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    private readonly media: MediaProbeService,
  ) {
    super();
  }

  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    const video = await this.videoRepository.findOneBy({
      id: job.data.videoId,
    });
    if (
      !video ||
      video.processing_status === VideoProcessingStatus.READY ||
      video.processing_status === VideoProcessingStatus.FAILED
    ) {
      return;
    }

    // The worker reads the original straight from storage over HTTP.
    const input = await this.storage.presignInternalGetObject(
      video.storage_key,
    );

    const probed = await this.media.probe(input);
    try {
      this.media.assertBrowserPlayable(probed);
    } catch (err) {
      if (err instanceof UnsupportedVideoContentError) {
        await this.markFailed(
          video.id,
          VIDEO_FAILURE_REASONS.UNSUPPORTED_VIDEO_CONTENT,
        );
        // Content will not change on retry: skip the remaining attempts.
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }

    await this.videoRepository.update(video.id, {
      duration_seconds: probed.durationSeconds,
      width: probed.width,
      height: probed.height,
      video_codec: probed.videoCodec,
      container_format: probed.containerFormat,
    });

    const thumbnailKey = videoStorageKeys.thumbnail(video.id);
    const dir = await mkdtemp(join(tmpdir(), 'thumbnail-'));
    try {
      const thumbnailPath = join(dir, 'thumbnail.jpg');
      await this.media.extractThumbnail(
        input,
        thumbnailPath,
        probed.durationSeconds,
      );
      // Overwritten on retry: same key.
      await this.storage.putObject(
        thumbnailKey,
        await readFile(thumbnailPath),
        THUMBNAIL_CONTENT_TYPE,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    await this.videoRepository.update(video.id, {
      processing_status: VideoProcessingStatus.READY,
      thumbnail_key: thumbnailKey,
      processed_at: new Date(),
    });
  }

  /** Last attempt exhausted → `failed` + PROCESSING_FAILED (TD-11). */
  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    this.logger.warn(
      `process-video ${job.data.videoId} attempt ${job.attemptsMade}/${attempts} failed: ${error.message}`,
    );
    if (error instanceof UnrecoverableError || job.attemptsMade < attempts) {
      return;
    }
    try {
      await this.markFailed(
        job.data.videoId,
        VIDEO_FAILURE_REASONS.PROCESSING_FAILED,
      );
    } catch (err) {
      // Event handler: rethrowing would crash the worker.
      this.logger.error(
        `Could not mark video ${job.data.videoId} as failed`,
        err instanceof Error ? err.stack : String(err),
      );
    }
  }

  /** Only a video still `processing` moves to `failed`. */
  private async markFailed(
    videoId: string,
    reason: VideoFailureReason,
  ): Promise<void> {
    await this.videoRepository.update(
      { id: videoId, processing_status: VideoProcessingStatus.PROCESSING },
      {
        processing_status: VideoProcessingStatus.FAILED,
        failure_reason: reason,
        processed_at: new Date(),
      },
    );
  }
}
