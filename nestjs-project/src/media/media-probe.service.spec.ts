import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import { Test } from '@nestjs/testing';
import videosConfig from '../config/videos.config';
import {
  MediaProcessingError,
  UnsupportedVideoContentError,
} from './media.errors';
import {
  MediaProbeService,
  type ProbeResult,
  redactUrls,
} from './media-probe.service';

jest.mock('child_process', () => ({ spawn: jest.fn() }));

const spawnMock = spawn as unknown as jest.Mock;

/** Fake child process that writes `stdout`/`stderr` and exits with `code`. */
function fakeChild(code: number, stdout = '', stderr = '') {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: jest.fn(),
  });
  setImmediate(() => {
    if (stdout) child.stdout.emit('data', Buffer.from(stdout));
    if (stderr) child.stderr.emit('data', Buffer.from(stderr));
    child.emit('close', code);
  });
  return child;
}

const FFPROBE_MP4 = JSON.stringify({
  streams: [
    { codec_type: 'audio', codec_name: 'aac' },
    { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 },
  ],
  format: {
    format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
    duration: '3.000000',
    size: '123456',
  },
});

function result(overrides: Partial<ProbeResult>): ProbeResult {
  return {
    durationSeconds: 3,
    sizeBytes: 1,
    containerFormat: 'mov,mp4,m4a,3gp,3g2,mj2',
    videoCodec: 'h264',
    width: 1,
    height: 1,
    ...overrides,
  };
}

describe('MediaProbeService', () => {
  let service: MediaProbeService;

  beforeEach(async () => {
    spawnMock.mockReset();
    const module = await Test.createTestingModule({
      providers: [
        MediaProbeService,
        { provide: videosConfig.KEY, useValue: { thumbnailOffsetSeconds: 5 } },
      ],
    }).compile();
    service = module.get(MediaProbeService);
  });

  describe('probe', () => {
    it('should parse format and the first video stream from ffprobe JSON', async () => {
      spawnMock.mockReturnValue(fakeChild(0, FFPROBE_MP4));

      await expect(service.probe('/tmp/in.mp4')).resolves.toEqual({
        durationSeconds: 3,
        sizeBytes: 123456,
        containerFormat: 'mov,mp4,m4a,3gp,3g2,mj2',
        videoCodec: 'h264',
        width: 1280,
        height: 720,
      });
      expect(spawnMock).toHaveBeenCalledWith(
        'ffprobe',
        [
          '-v',
          'error',
          '-show_format',
          '-show_streams',
          '-of',
          'json',
          '/tmp/in.mp4',
        ],
        expect.any(Object),
      );
    });

    it('should return null video fields when there is no video stream', async () => {
      spawnMock.mockReturnValue(
        fakeChild(
          0,
          JSON.stringify({
            streams: [{ codec_type: 'audio', codec_name: 'mp3' }],
            format: { format_name: 'mp3' },
          }),
        ),
      );

      const probed = await service.probe('/tmp/a.mp3');
      expect(probed).toMatchObject({
        videoCodec: null,
        width: null,
        height: null,
        durationSeconds: null,
      });
    });

    it('should reject with MediaProcessingError and stderr on non-zero exit', async () => {
      spawnMock.mockReturnValue(fakeChild(1, '', 'Invalid data found'));

      await expect(service.probe('/tmp/bad')).rejects.toThrow(
        new MediaProcessingError(
          'ffprobe exited with code 1: Invalid data found',
        ),
      );
    });

    it('should not leak presigned URL signatures in the error message', async () => {
      spawnMock.mockReturnValue(
        fakeChild(
          1,
          '',
          'http://minio:9000/b/k?X-Amz-Credential=key%2F1&X-Amz-Signature=abc: Invalid data',
        ),
      );

      const error = (await service
        .probe('http://minio:9000/b/k?X-Amz-Signature=abc')
        .catch((e: unknown) => e)) as Error;
      expect(error.message).toBe(
        'ffprobe exited with code 1: http://minio:9000/b/k?<redacted> Invalid data',
      );
      expect(error.message).not.toContain('X-Amz');
    });

    it('should reject with MediaProcessingError on unparsable output', async () => {
      spawnMock.mockReturnValue(fakeChild(0, 'not json'));

      await expect(service.probe('/tmp/x')).rejects.toBeInstanceOf(
        MediaProcessingError,
      );
    });
  });

  describe('assertBrowserPlayable', () => {
    it.each([
      ['mov,mp4,m4a,3gp,3g2,mj2', 'h264'],
      ['mov,mp4,m4a,3gp,3g2,mj2', 'av1'],
      ['matroska,webm', 'vp8'],
      ['matroska,webm', 'vp9'],
      ['matroska,webm', 'av1'],
    ])('should accept %s / %s', (containerFormat, videoCodec) => {
      expect(() =>
        service.assertBrowserPlayable(result({ containerFormat, videoCodec })),
      ).not.toThrow();
    });

    it.each([
      ['mov,mp4,m4a,3gp,3g2,mj2', 'hevc'],
      ['matroska,webm', 'h264'],
      ['avi', 'mpeg4'],
    ])('should reject %s / %s', (containerFormat, videoCodec) => {
      expect(() =>
        service.assertBrowserPlayable(result({ containerFormat, videoCodec })),
      ).toThrow(UnsupportedVideoContentError);
    });

    it('should reject a file without a video stream', () => {
      expect(() =>
        service.assertBrowserPlayable(result({ videoCodec: null })),
      ).toThrow(UnsupportedVideoContentError);
    });
  });

  describe('extractThumbnail', () => {
    it.each([
      [60, '5.000'],
      [3, '1.500'],
    ])(
      'should seek to min(offset, duration/2) for a %ss video',
      async (duration, seek) => {
        spawnMock.mockReturnValue(fakeChild(0));

        await service.extractThumbnail('/tmp/in.mp4', '/tmp/t.jpg', duration);

        const [command, args] = (spawnMock.mock.calls as unknown[][])[0] as [
          string,
          string[],
        ];
        expect(command).toBe('ffmpeg');
        expect(args[args.indexOf('-ss') + 1]).toBe(seek);
        expect(args).toEqual(
          expect.arrayContaining(['-frames:v', '1', '-vf', 'scale=640:-2']),
        );
        expect(args[args.length - 1]).toBe('/tmp/t.jpg');
      },
    );
  });

  describe('redactUrls', () => {
    it('keeps text without URLs untouched', () => {
      expect(redactUrls('moov atom not found')).toBe('moov atom not found');
    });
  });
});
