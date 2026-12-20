import { Test } from '@nestjs/testing';
import { WorkerModule } from './worker.module';
import { VideoProcessor } from './videos/video.processor';

describe('WorkerModule', () => {
  it('should compile and register the video processor', async () => {
    const module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    expect(module.get(VideoProcessor)).toBeInstanceOf(VideoProcessor);
    await module.close();
  }, 30000);
});
