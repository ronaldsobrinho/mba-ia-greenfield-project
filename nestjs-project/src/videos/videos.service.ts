import { randomUUID } from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { QueryFailedError, Repository } from 'typeorm';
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
  type ProcessVideoJobData,
  QUEUE_NAMES,
} from '../queue/queue.constants';
import {
  StorageInvalidPartsError,
  StorageUploadNotFoundError,
} from '../storage/storage.errors';
import {
  type CompletedPart,
  StorageService,
  type UploadedPart,
} from '../storage/storage.service';
import { Video } from './entities/video.entity';
import { generatePublicId } from './public-id.util';
import {
  VIDEO_ALLOWED_CONTENT_TYPES,
  VIDEO_MAX_SIZE_BYTES,
  VideoProcessingStatus,
  videoStorageKeys,
} from './videos.constants';

const PG_UNIQUE_VIOLATION = '23505';
const PUBLIC_ID_MAX_ATTEMPTS = 5;

export interface InitiateUploadInput {
  filename: string;
  contentType: string;
  sizeBytes: number;
}

export interface InitiatedUpload {
  publicId: string;
  title: string;
  processingStatus: VideoProcessingStatus;
  partSize: number;
  partCount: number;
}

export interface SignedParts {
  parts: { partNumber: number; url: string }[];
  expiresAt: Date;
}

export interface VideoDetails {
  publicId: string;
  title: string;
  processingStatus: VideoProcessingStatus;
  failureReason: string | null;
  sizeBytes: number;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  containerFormat: string | null;
  thumbnailUrl: string | null;
  createdAt: Date;
}

export interface PresignedUrl {
  url: string;
  expiresAt: Date;
}

export interface CompletedUpload {
  publicId: string;
  processingStatus: VideoProcessingStatus;
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof QueryFailedError &&
    (err.driverError as { code?: unknown }).code === PG_UNIQUE_VIOLATION
  );
}

/** Provisional title: the filename without its extension (AMB-3). */
export function titleFromFilename(filename: string): string {
  const trimmed = filename.trim();
  const dot = trimmed.lastIndexOf('.');
  const base = dot > 0 ? trimmed.slice(0, dot) : trimmed;
  return base.slice(0, 255);
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    @InjectRepository(Channel)
    private readonly channelRepository: Repository<Channel>,
    private readonly storage: StorageService,
    @InjectQueue(QUEUE_NAMES.VIDEO_PROCESSING)
    private readonly processingQueue: Queue<ProcessVideoJobData>,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  async initiateUpload(
    userId: string,
    input: InitiateUploadInput,
  ): Promise<InitiatedUpload> {
    if (
      !(VIDEO_ALLOWED_CONTENT_TYPES as readonly string[]).includes(
        input.contentType,
      )
    ) {
      throw new UnsupportedVideoFormatException();
    }
    if (input.sizeBytes > VIDEO_MAX_SIZE_BYTES) {
      throw new VideoTooLargeException();
    }

    const channel = await this.channelRepository.findOne({
      where: { user_id: userId },
    });
    if (!channel) {
      // Every user gets a channel at registration (Phase 02).
      throw new Error(`Channel not found for user ${userId}`);
    }

    const id = randomUUID();
    const storageKey = videoStorageKeys.original(id);
    const uploadId = await this.storage.createMultipartUpload(
      storageKey,
      input.contentType,
    );

    let video: Video;
    try {
      video = await this.insertDraft({
        id,
        channel_id: channel.id,
        title: titleFromFilename(input.filename),
        original_filename: input.filename.trim(),
        content_type: input.contentType,
        size_bytes: input.sizeBytes,
        storage_key: storageKey,
        upload_id: uploadId,
      });
    } catch (err) {
      // Compensation: no row points at this multipart upload.
      await this.storage.abortMultipartUpload(storageKey, uploadId);
      throw err;
    }

    const partSize = this.config.uploadPartSizeBytes;
    return {
      publicId: video.public_id,
      title: video.title,
      processingStatus: video.processing_status,
      partSize,
      partCount: Math.ceil(input.sizeBytes / partSize),
    };
  }

  async signUploadParts(
    userId: string,
    publicId: string,
    partNumbers: number[],
  ): Promise<SignedParts> {
    const video = await this.findUploadingVideo(userId, publicId);
    const partCount = Math.ceil(
      video.size_bytes / this.config.uploadPartSizeBytes,
    );
    if (partNumbers.some((n) => n < 1 || n > partCount)) {
      throw new InvalidPartNumbersException(partCount);
    }

    const expiresAt = new Date(
      Date.now() + this.config.presignedUrlTtlSeconds * 1000,
    );
    const parts = await Promise.all(
      partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await this.storage.presignUploadPart(
          video.storage_key,
          video.upload_id!,
          partNumber,
        ),
      })),
    );
    return { parts, expiresAt };
  }

  async listUploadedParts(
    userId: string,
    publicId: string,
  ): Promise<UploadedPart[]> {
    const video = await this.findUploadingVideo(userId, publicId);
    try {
      return await this.storage.listParts(video.storage_key, video.upload_id!);
    } catch (err) {
      throw this.mapStorageError(err);
    }
  }

  async completeUpload(
    userId: string,
    publicId: string,
    parts: CompletedPart[],
  ): Promise<CompletedUpload> {
    const video = await this.findUploadingVideo(userId, publicId);
    try {
      await this.storage.completeMultipartUpload(
        video.storage_key,
        video.upload_id!,
        parts,
      );
    } catch (err) {
      throw this.mapStorageError(err);
    }

    // Conditional transition: a concurrent completion loses the race here.
    const result = await this.videoRepository.update(
      { id: video.id, processing_status: VideoProcessingStatus.UPLOADING },
      {
        processing_status: VideoProcessingStatus.PROCESSING,
        uploaded_at: new Date(),
        upload_id: null,
      },
    );
    if (!result.affected) {
      throw new VideoNotUploadingException();
    }

    await this.processingQueue.add(
      JOB_NAMES.PROCESS_VIDEO,
      { videoId: video.id },
      PROCESS_VIDEO_JOB_OPTIONS,
    );

    return {
      publicId: video.public_id,
      processingStatus: VideoProcessingStatus.PROCESSING,
    };
  }

  async getVideo(userId: string, publicId: string): Promise<VideoDetails> {
    const video = await this.findOwned(userId, publicId);
    const ready = video.processing_status === VideoProcessingStatus.READY;
    return {
      publicId: video.public_id,
      title: video.title,
      processingStatus: video.processing_status,
      failureReason: video.failure_reason,
      sizeBytes: video.size_bytes,
      durationSeconds: video.duration_seconds,
      width: video.width,
      height: video.height,
      videoCodec: video.video_codec,
      containerFormat: video.container_format,
      thumbnailUrl:
        ready && video.thumbnail_key
          ? await this.storage.presignGetObject(video.thumbnail_key)
          : null,
      createdAt: video.created_at,
    };
  }

  /** Presigned GET for progressive playback (HTTP Range, per TD-10). */
  async getStreamUrl(userId: string, publicId: string): Promise<PresignedUrl> {
    const video = await this.findReadyVideo(userId, publicId);
    return this.presigned(() =>
      this.storage.presignGetObject(video.storage_key),
    );
  }

  /** Presigned GET with `Content-Disposition: attachment` (per TD-10). */
  async getDownloadUrl(
    userId: string,
    publicId: string,
  ): Promise<PresignedUrl> {
    const video = await this.findReadyVideo(userId, publicId);
    return this.presigned(() =>
      this.storage.presignGetObject(video.storage_key, {
        downloadFilename: video.original_filename,
      }),
    );
  }

  /**
   * Loads a video owned by `userId`. Unknown ids and other owners' videos
   * both yield VIDEO_NOT_FOUND, so existence is never disclosed.
   */
  async findOwned(userId: string, publicId: string): Promise<Video> {
    const video = await this.videoRepository
      .createQueryBuilder('video')
      .innerJoin('video.channel', 'channel')
      .where('video.public_id = :publicId', { publicId })
      .andWhere('channel.user_id = :userId', { userId })
      .getOne();
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  private async findReadyVideo(
    userId: string,
    publicId: string,
  ): Promise<Video> {
    const video = await this.findOwned(userId, publicId);
    if (video.processing_status !== VideoProcessingStatus.READY) {
      throw new VideoNotReadyException();
    }
    return video;
  }

  private async presigned(sign: () => Promise<string>): Promise<PresignedUrl> {
    const expiresAt = new Date(
      Date.now() + this.config.presignedUrlTtlSeconds * 1000,
    );
    return { url: await sign(), expiresAt };
  }

  private async findUploadingVideo(
    userId: string,
    publicId: string,
  ): Promise<Video> {
    const video = await this.findOwned(userId, publicId);
    if (
      video.processing_status !== VideoProcessingStatus.UPLOADING ||
      !video.upload_id
    ) {
      throw new VideoNotUploadingException();
    }
    return video;
  }

  /** Inserts the draft row, retrying with a new public id on collision. */
  private async insertDraft(fields: Partial<Video>): Promise<Video> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.videoRepository.save(
          this.videoRepository.create({
            ...fields,
            public_id: generatePublicId(),
          }),
        );
      } catch (err) {
        if (!isUniqueViolation(err) || attempt >= PUBLIC_ID_MAX_ATTEMPTS) {
          throw err;
        }
      }
    }
  }

  private mapStorageError(err: unknown): unknown {
    if (err instanceof StorageUploadNotFoundError) {
      return new UploadSessionExpiredException();
    }
    if (err instanceof StorageInvalidPartsError) {
      return new InvalidUploadPartsException();
    }
    return err;
  }
}
