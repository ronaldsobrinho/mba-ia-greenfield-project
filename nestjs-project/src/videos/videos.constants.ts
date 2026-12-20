export enum VideoProcessingStatus {
  UPLOADING = 'uploading',
  PROCESSING = 'processing',
  READY = 'ready',
  FAILED = 'failed',
}

/** Worker-side failure reasons persisted in `videos.failure_reason`. */
export const VIDEO_FAILURE_REASONS = {
  UNSUPPORTED_VIDEO_CONTENT: 'UNSUPPORTED_VIDEO_CONTENT',
  PROCESSING_FAILED: 'PROCESSING_FAILED',
  UPLOAD_ABANDONED: 'UPLOAD_ABANDONED',
} as const;

export type VideoFailureReason =
  (typeof VIDEO_FAILURE_REASONS)[keyof typeof VIDEO_FAILURE_REASONS];

/** Upload constraints (per phase-03-videos/TD-12 and the Error Catalog). */
export const VIDEO_ALLOWED_CONTENT_TYPES = ['video/mp4', 'video/webm'] as const;

export type VideoContentType = (typeof VIDEO_ALLOWED_CONTENT_TYPES)[number];

/** 10 GiB. */
export const VIDEO_MAX_SIZE_BYTES = 10 * 1024 * 1024 * 1024;

export const PUBLIC_ID_LENGTH = 11;

/** Object keys inside the single private bucket (per phase-03-videos/TD-03). */
export const videoStorageKeys = {
  original: (videoId: string) => `videos/${videoId}/original`,
  thumbnail: (videoId: string) => `videos/${videoId}/thumbnail.jpg`,
};
