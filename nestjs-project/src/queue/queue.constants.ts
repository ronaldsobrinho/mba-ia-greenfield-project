import type { JobsOptions } from 'bullmq';

export const QUEUE_NAMES = {
  VIDEO_PROCESSING: 'video-processing',
  VIDEO_MAINTENANCE: 'video-maintenance',
} as const;

export const JOB_NAMES = {
  PROCESS_VIDEO: 'process-video',
  SWEEP_ABANDONED_UPLOADS: 'sweep-abandoned-uploads',
} as const;

export const JOB_SCHEDULER_IDS = {
  ABANDONED_UPLOAD_SWEEP: 'abandoned-upload-sweep',
} as const;

/** Default options of the `process-video` job (per phase-03-videos/TD-01). */
export const PROCESS_VIDEO_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 1000 },
  removeOnComplete: 1000,
  removeOnFail: 5000,
};

export interface ProcessVideoJobData {
  videoId: string;
}
