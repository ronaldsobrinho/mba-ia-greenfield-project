import { registerAs } from '@nestjs/config';

export default registerAs('videos', () => ({
  uploadPartSizeBytes: parseInt(
    process.env.VIDEO_UPLOAD_PART_SIZE_BYTES || String(16 * 1024 * 1024),
    10,
  ),
  presignedUrlTtlSeconds: parseInt(
    process.env.VIDEO_PRESIGNED_URL_TTL_SECONDS || '3600',
    10,
  ),
  uploadMaxAgeHours: parseInt(
    process.env.VIDEO_UPLOAD_MAX_AGE_HOURS || '12',
    10,
  ),
  sweepIntervalMinutes: parseInt(
    process.env.VIDEO_SWEEP_INTERVAL_MINUTES || '60',
    10,
  ),
  thumbnailOffsetSeconds: parseFloat(
    process.env.VIDEO_THUMBNAIL_OFFSET_SECONDS || '5',
  ),
}));
