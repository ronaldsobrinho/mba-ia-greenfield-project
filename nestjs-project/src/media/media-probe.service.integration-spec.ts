import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import videosConfig from '../config/videos.config';
import { MediaModule } from './media.module';
import {
  MediaProcessingError,
  UnsupportedVideoContentError,
} from './media.errors';
import { MediaProbeService } from './media-probe.service';

function ffmpeg(args: string[]): void {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
}

describe('MediaProbeService (integration, real ffmpeg/ffprobe)', () => {
  let service: MediaProbeService;
  let dir: string;
  let mp4: string;
  let mkv: string;
  let audioOnly: string;
  let corrupt: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'media-probe-'));
    mp4 = join(dir, 'clip.mp4');
    mkv = join(dir, 'clip.mkv');
    audioOnly = join(dir, 'audio.mp4');
    corrupt = join(dir, 'corrupt.mp4');

    const testsrc = [
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=3:size=1280x720:rate=25',
    ];
    ffmpeg([...testsrc, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mp4]);
    ffmpeg([...testsrc, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mkv]);
    ffmpeg(['-f', 'lavfi', '-i', 'sine=duration=3', '-c:a', 'aac', audioOnly]);
    writeFileSync(corrupt, Buffer.from('this is not a video file'));

    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [videosConfig] }),
        MediaModule,
      ],
    }).compile();
    service = module.get(MediaProbeService);
  }, 120000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('probes an MP4/h264 file and accepts it as browser-playable', async () => {
    const result = await service.probe(mp4);

    expect(result.durationSeconds).toBeCloseTo(3, 0);
    expect(result.videoCodec).toBe('h264');
    expect(result.width).toBe(1280);
    expect(result.height).toBe(720);
    expect(result.containerFormat).toContain('mp4');
    expect(() => service.assertBrowserPlayable(result)).not.toThrow();
  });

  it('rejects an MKV/h264 file', async () => {
    const result = await service.probe(mkv);

    expect(() => service.assertBrowserPlayable(result)).toThrow(
      UnsupportedVideoContentError,
    );
  });

  it('rejects an audio-only file', async () => {
    const result = await service.probe(audioOnly);

    expect(() => service.assertBrowserPlayable(result)).toThrow(
      UnsupportedVideoContentError,
    );
  });

  it('extracts a non-empty 640px-wide JPEG thumbnail', async () => {
    const output = join(dir, 'thumb.jpg');

    await service.extractThumbnail(mp4, output, 3);

    expect(statSync(output).size).toBeGreaterThan(0);
    const width = execFileSync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,codec_name',
      '-of',
      'csv=p=0',
      output,
    ])
      .toString()
      .trim();
    expect(width).toBe('mjpeg,640');
  });

  it('fails a corrupted file with MediaProcessingError', async () => {
    await expect(service.probe(corrupt)).rejects.toBeInstanceOf(
      MediaProcessingError,
    );
  });
});
