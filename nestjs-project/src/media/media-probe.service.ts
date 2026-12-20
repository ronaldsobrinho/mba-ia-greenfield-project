import { spawn } from 'child_process';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import videosConfig from '../config/videos.config';
import {
  BROWSER_PLAYABLE_FORMATS,
  MEDIA_COMMAND_TIMEOUT_MS,
  MEDIA_STDERR_MAX_CHARS,
  THUMBNAIL_WIDTH,
} from './media.constants';
import {
  MediaProcessingError,
  UnsupportedVideoContentError,
} from './media.errors';

export interface ProbeResult {
  durationSeconds: number | null;
  sizeBytes: number | null;
  containerFormat: string | null;
  videoCodec: string | null;
  width: number | null;
  height: number | null;
}

interface FfprobeOutput {
  format?: { format_name?: string; duration?: string; size?: string };
  streams?: {
    codec_type?: string;
    codec_name?: string;
    width?: number;
    height?: number;
  }[];
}

/**
 * ffmpeg echoes its input in error messages. The input is a presigned URL, so
 * strip query strings (signature, credential) before they reach logs/Redis.
 */
export function redactUrls(text: string): string {
  return text.replace(/(https?:\/\/[^\s?]+)\?\S*/g, '$1?<redacted>');
}

function toNumber(value: string | undefined): number | null {
  if (value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

@Injectable()
export class MediaProbeService {
  constructor(
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  /** Runs ffprobe on a local path or URL and extracts the AMB-5 metadata. */
  async probe(input: string): Promise<ProbeResult> {
    const stdout = await this.run('ffprobe', [
      '-v',
      'error',
      '-show_format',
      '-show_streams',
      '-of',
      'json',
      input,
    ]);

    let parsed: FfprobeOutput;
    try {
      parsed = JSON.parse(stdout) as FfprobeOutput;
    } catch {
      throw new MediaProcessingError('ffprobe returned invalid JSON');
    }

    const video = parsed.streams?.find((s) => s.codec_type === 'video');
    return {
      durationSeconds: toNumber(parsed.format?.duration),
      sizeBytes: toNumber(parsed.format?.size),
      containerFormat: parsed.format?.format_name ?? null,
      videoCodec: video?.codec_name ?? null,
      width: video?.width ?? null,
      height: video?.height ?? null,
    };
  }

  /** Rejects content outside the browser-playable MP4/WebM set (TD-12). */
  assertBrowserPlayable(result: ProbeResult): void {
    if (!result.videoCodec) {
      throw new UnsupportedVideoContentError('No video stream found');
    }
    const containers = (result.containerFormat ?? '').split(',');
    const playable = BROWSER_PLAYABLE_FORMATS.some(
      ({ container, codecs }) =>
        containers.includes(container) &&
        (codecs as readonly string[]).includes(result.videoCodec!),
    );
    if (!playable) {
      throw new UnsupportedVideoContentError(
        `Unsupported container/codec: ${result.containerFormat}/${result.videoCodec}`,
      );
    }
  }

  /** Captures one frame, scaled to 640px wide, as a JPEG at `outputPath`. */
  async extractThumbnail(
    input: string,
    outputPath: string,
    durationSeconds: number | null,
  ): Promise<void> {
    const offset = Math.min(
      this.config.thumbnailOffsetSeconds,
      (durationSeconds ?? 0) / 2,
    );
    await this.run('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-ss',
      offset.toFixed(3),
      '-i',
      input,
      '-frames:v',
      '1',
      '-vf',
      `scale=${THUMBNAIL_WIDTH}:-2`,
      outputPath,
    ]);
  }

  /** Spawns a binary without a shell; non-zero exit or timeout rejects. */
  private run(command: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const stdout: Buffer[] = [];
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, MEDIA_COMMAND_TIMEOUT_MS);

      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-MEDIA_STDERR_MAX_CHARS);
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(
          new MediaProcessingError(
            `${command} failed to start: ${err.message}`,
          ),
        );
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(new MediaProcessingError(`${command} timed out`));
        } else if (code !== 0) {
          reject(
            new MediaProcessingError(
              `${command} exited with code ${code}: ${redactUrls(stderr.trim())}`,
            ),
          );
        } else {
          resolve(Buffer.concat(stdout).toString());
        }
      });
    });
  }
}
