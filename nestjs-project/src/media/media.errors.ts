/** The file is not a video the browser can play (per phase-03-videos/TD-12). */
export class UnsupportedVideoContentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedVideoContentError';
  }
}

/** ffprobe/ffmpeg failed: non-zero exit code, timeout or unreadable output. */
export class MediaProcessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaProcessingError';
  }
}
