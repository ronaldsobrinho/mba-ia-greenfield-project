import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import queueConfig from '../config/queue.config';
import { QueueModule } from './queue.module';
import { QUEUE_NAMES } from './queue.constants';

describe('QueueModule', () => {
  it('should compile and provide both video queues', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [queueConfig] }),
        QueueModule,
      ],
    }).compile();

    const processing = module.get<Queue>(
      getQueueToken(QUEUE_NAMES.VIDEO_PROCESSING),
    );
    const maintenance = module.get<Queue>(
      getQueueToken(QUEUE_NAMES.VIDEO_MAINTENANCE),
    );
    expect(processing.name).toBe(QUEUE_NAMES.VIDEO_PROCESSING);
    expect(maintenance.name).toBe(QUEUE_NAMES.VIDEO_MAINTENANCE);

    // Both queues reach the Compose Redis.
    await Promise.all([
      processing.waitUntilReady(),
      maintenance.waitUntilReady(),
    ]);

    await module.close();
  }, 15000);
});
