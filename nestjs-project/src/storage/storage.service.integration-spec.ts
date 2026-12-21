import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { browserRequest } from '../test/s3-browser';
import {
  StorageInvalidPartsError,
  StorageUploadNotFoundError,
} from './storage.errors';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

const MIN_PART_SIZE = 5 * 1024 * 1024;

describe('StorageService (integration, MinIO)', () => {
  let storage: StorageService;
  const publicHost = new URL(process.env.S3_PUBLIC_ENDPOINT!).host;
  const internalHost = new URL(
    process.env.S3_INTERNAL_ENDPOINT ?? 'http://minio:9000',
  ).host;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, videosConfig],
        }),
        StorageModule,
      ],
    }).compile();
    storage = module.get(StorageService);
  });

  const newKey = () => `test/${randomUUID()}/original`;

  async function uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Buffer,
  ): Promise<string> {
    const url = await storage.presignUploadPart(key, uploadId, partNumber);
    const res = await browserRequest(url, { method: 'PUT', body });
    expect(res.status).toBe(200);
    return res.headers.etag as string;
  }

  it('completes a 2-part upload made through presigned part URLs', async () => {
    const key = newKey();
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    const first = Buffer.alloc(MIN_PART_SIZE, 1);
    const second = Buffer.alloc(1024, 2);

    const etag1 = await uploadPart(key, uploadId, 1, first);
    const etag2 = await uploadPart(key, uploadId, 2, second);

    const listed = await storage.listParts(key, uploadId);
    expect(listed.map((p) => p.partNumber)).toEqual([1, 2]);

    await storage.completeMultipartUpload(key, uploadId, [
      { partNumber: 2, etag: etag2 },
      { partNumber: 1, etag: etag1 },
    ]);

    const head = await browserRequest(await storage.presignGetObject(key), {
      method: 'GET',
    });
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(first.length + second.length);
  }, 60000);

  it('signs browser-facing URLs with the public host, never the internal one', async () => {
    const key = newKey();
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');

    const partUrl = new URL(await storage.presignUploadPart(key, uploadId, 1));
    const getUrl = new URL(await storage.presignGetObject(key));
    const internalUrl = new URL(await storage.presignInternalGetObject(key));

    expect(partUrl.host).toBe(publicHost);
    expect(getUrl.host).toBe(publicHost);
    expect(internalUrl.host).toBe(internalHost);
    expect(partUrl.host).not.toBe(internalHost);

    await storage.abortMultipartUpload(key, uploadId);
  });

  it('presignGetObject with downloadFilename returns Content-Disposition attachment', async () => {
    const key = newKey();
    await storage.putObject(key, Buffer.from('video-bytes'), 'video/mp4');

    const url = await storage.presignGetObject(key, {
      downloadFilename: 'meu video.mp4',
    });
    const res = await browserRequest(url);

    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain(
      'attachment; filename="meu video.mp4"',
    );
  });

  it('serves byte ranges from the presigned GET (206 Partial Content)', async () => {
    const key = newKey();
    await storage.putObject(key, Buffer.from('0123456789'), 'video/mp4');

    const res = await browserRequest(await storage.presignGetObject(key), {
      headers: { Range: 'bytes=2-5' },
    });

    expect(res.status).toBe(206);
    expect(res.body.toString()).toBe('2345');
  });

  it('keeps Content-Disposition attachment on 206 range responses of a download URL', async () => {
    const key = newKey();
    await storage.putObject(key, Buffer.from('0123456789'), 'video/mp4');

    const url = await storage.presignGetObject(key, {
      downloadFilename: 'clip.mp4',
    });
    const res = await browserRequest(url, {
      headers: { Range: 'bytes=0-3' },
    });

    expect(res.status).toBe(206);
    expect(res.headers['content-disposition']).toContain(
      'attachment; filename="clip.mp4"',
    );
  });

  it('listParts after abortMultipartUpload throws StorageUploadNotFoundError', async () => {
    const key = newKey();
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    await storage.abortMultipartUpload(key, uploadId);

    await expect(storage.listParts(key, uploadId)).rejects.toBeInstanceOf(
      StorageUploadNotFoundError,
    );
  });

  it('completeMultipartUpload with a wrong ETag throws StorageInvalidPartsError', async () => {
    const key = newKey();
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    await uploadPart(key, uploadId, 1, Buffer.alloc(1024, 1));

    await expect(
      storage.completeMultipartUpload(key, uploadId, [
        { partNumber: 1, etag: '"00000000000000000000000000000000"' },
      ]),
    ).rejects.toBeInstanceOf(StorageInvalidPartsError);

    await storage.abortMultipartUpload(key, uploadId);
  });
});
