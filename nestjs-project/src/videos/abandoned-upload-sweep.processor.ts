import { Inject, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { LessThan, Repository } from 'typeorm';
import videosConfig from '../config/videos.config';
import { QUEUE_NAMES } from '../queue/queue.constants';
import { StorageUploadNotFoundError } from '../storage/storage.errors';
import { StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import {
  VIDEO_FAILURE_REASONS,
  VideoProcessingStatus,
} from './videos.constants';

export interface SweepResult {
  abandoned: number;
  errors: number;
}

/**
 * `sweep-abandoned-uploads` (per phase-03-videos/TD-13): drafts still
 * `uploading` past VIDEO_UPLOAD_MAX_AGE_HOURS get their multipart upload
 * aborted and end `failed` + UPLOAD_ABANDONED. Idempotent: a missing upload
 * (`NoSuchUpload`) counts as already aborted.
 */
@Processor(QUEUE_NAMES.VIDEO_MAINTENANCE)
export class AbandonedUploadSweepProcessor extends WorkerHost {
  private readonly logger = new Logger(AbandonedUploadSweepProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {
    super();
  }

  async process(): Promise<SweepResult> {
    const cutoff = new Date(
      Date.now() - this.config.uploadMaxAgeHours * 60 * 60 * 1000,
    );
    const candidates = await this.videoRepository.find({
      where: {
        processing_status: VideoProcessingStatus.UPLOADING,
        created_at: LessThan(cutoff),
      },
    });

    const result: SweepResult = { abandoned: 0, errors: 0 };
    for (const video of candidates) {
      try {
        await this.abandon(video);
        result.abandoned++;
      } catch (err) {
        // Keep sweeping the others; the next run retries this one.
        result.errors++;
        this.logger.error(
          `Could not abandon upload of video ${video.id}`,
          err instanceof Error ? err.stack : String(err),
        );
      }
    }
    if (candidates.length > 0) {
      this.logger.log(
        `Sweep: ${result.abandoned} abandoned upload(s), ${result.errors} error(s)`,
      );
    }
    return result;
  }

  private async abandon(video: Video): Promise<void> {
    if (video.upload_id) {
      try {
        await this.storage.abortMultipartUpload(
          video.storage_key,
          video.upload_id,
        );
      } catch (err) {
        if (!(err instanceof StorageUploadNotFoundError)) {
          throw err;
        }
      }
    }
    // Conditional: a completion racing the sweep keeps its `processing` state.
    await this.videoRepository.update(
      { id: video.id, processing_status: VideoProcessingStatus.UPLOADING },
      {
        processing_status: VideoProcessingStatus.FAILED,
        failure_reason: VIDEO_FAILURE_REASONS.UPLOAD_ABANDONED,
        upload_id: null,
        processed_at: new Date(),
      },
    );
  }
}
