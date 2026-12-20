import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FindOperator } from 'typeorm';
import videosConfig from '../config/videos.config';
import { StorageUploadNotFoundError } from '../storage/storage.errors';
import { StorageService } from '../storage/storage.service';
import { AbandonedUploadSweepProcessor } from './abandoned-upload-sweep.processor';
import { Video } from './entities/video.entity';
import { VideoProcessingStatus } from './videos.constants';

function staleVideo(id: string): Video {
  return Object.assign(new Video(), {
    id,
    storage_key: `videos/${id}/original`,
    upload_id: `upload-${id}`,
    processing_status: VideoProcessingStatus.UPLOADING,
  });
}

describe('AbandonedUploadSweepProcessor', () => {
  let processor: AbandonedUploadSweepProcessor;
  let repo: { find: jest.Mock; update: jest.Mock };
  let storage: { abortMultipartUpload: jest.Mock };

  beforeEach(async () => {
    repo = {
      find: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    storage = { abortMultipartUpload: jest.fn().mockResolvedValue(undefined) };
    const module = await Test.createTestingModule({
      providers: [
        AbandonedUploadSweepProcessor,
        { provide: getRepositoryToken(Video), useValue: repo },
        { provide: StorageService, useValue: storage },
        { provide: videosConfig.KEY, useValue: { uploadMaxAgeHours: 12 } },
      ],
    }).compile();
    processor = module.get(AbandonedUploadSweepProcessor);
  });

  it('should do nothing when there are no candidates', async () => {
    await expect(processor.process()).resolves.toEqual({
      abandoned: 0,
      errors: 0,
    });
    expect(storage.abortMultipartUpload).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('should only select uploading videos older than the max age', async () => {
    const before = Date.now();
    await processor.process();

    const where = (
      (repo.find.mock.calls as unknown[][])[0][0] as {
        where: Record<string, unknown>;
      }
    ).where;
    expect(where.processing_status).toBe(VideoProcessingStatus.UPLOADING);
    const createdAt = where.created_at as FindOperator<Date>;
    expect(createdAt.type).toBe('lessThan');
    const cutoff = createdAt.value.getTime();
    expect(cutoff).toBeLessThanOrEqual(Date.now() - 12 * 3600 * 1000);
    expect(cutoff).toBeGreaterThanOrEqual(before - 12 * 3600 * 1000);
  });

  it('should abort the upload and mark the draft abandoned', async () => {
    repo.find.mockResolvedValue([staleVideo('v1')]);

    await expect(processor.process()).resolves.toEqual({
      abandoned: 1,
      errors: 0,
    });
    expect(storage.abortMultipartUpload).toHaveBeenCalledWith(
      'videos/v1/original',
      'upload-v1',
    );
    expect(repo.update).toHaveBeenCalledWith(
      { id: 'v1', processing_status: VideoProcessingStatus.UPLOADING },
      expect.objectContaining({
        processing_status: VideoProcessingStatus.FAILED,
        failure_reason: 'UPLOAD_ABANDONED',
        upload_id: null,
      }),
    );
  });

  it('should tolerate NoSuchUpload as already aborted', async () => {
    repo.find.mockResolvedValue([staleVideo('v1')]);
    storage.abortMultipartUpload.mockRejectedValue(
      new StorageUploadNotFoundError(),
    );

    await expect(processor.process()).resolves.toEqual({
      abandoned: 1,
      errors: 0,
    });
    expect(repo.update).toHaveBeenCalled();
  });

  it('should keep the draft and continue when abort fails otherwise', async () => {
    repo.find.mockResolvedValue([staleVideo('v1'), staleVideo('v2')]);
    storage.abortMultipartUpload
      .mockRejectedValueOnce(new Error('storage down'))
      .mockResolvedValueOnce(undefined);

    await expect(processor.process()).resolves.toEqual({
      abandoned: 1,
      errors: 1,
    });
    expect(repo.update).toHaveBeenCalledTimes(1);
    expect(repo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'v2' }),
      expect.anything(),
    );
  });
});
