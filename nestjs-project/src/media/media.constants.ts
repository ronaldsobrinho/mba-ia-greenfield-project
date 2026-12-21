export const MEDIA_COMMAND_TIMEOUT_MS = 5 * 60 * 1000;

/** Keep only the tail of stderr in error messages. */
export const MEDIA_STDERR_MAX_CHARS = 2000;

export const THUMBNAIL_WIDTH = 640;

/**
 * Browser-playable set (per phase-03-videos/TD-12): MP4 with h264/av1, WebM
 * with vp8/vp9/av1. Matched against ffprobe's `format_name`, which lists
 * aliases (e.g. `mov,mp4,m4a,3gp,3g2,mj2`, `matroska,webm`).
 */
export const BROWSER_PLAYABLE_FORMATS = [
  { container: 'mp4', codecs: ['h264', 'av1'] },
  { container: 'webm', codecs: ['vp8', 'vp9', 'av1'] },
] as const;
