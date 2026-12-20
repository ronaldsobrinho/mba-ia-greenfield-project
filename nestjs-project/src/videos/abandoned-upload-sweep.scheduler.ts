import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import videosConfig from '../config/videos.config';
import {
  JOB_NAMES,
  JOB_SCHEDULER_IDS,
  QUEUE_NAMES,
} from '../queue/queue.constants';

/**
 * Registers the sweep job scheduler at worker bootstrap. `upsertJobScheduler`
 * is keyed by id, so restarts update the same scheduler instead of adding one
 * (per phase-03-videos/TD-13, TD-01).
 */
@Injectable()
export class AbandonedUploadSweepScheduler implements OnApplicationBootstrap {
  constructor(
    @InjectQueue(QUEUE_NAMES.VIDEO_MAINTENANCE)
    private readonly maintenanceQueue: Queue,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.maintenanceQueue.upsertJobScheduler(
      JOB_SCHEDULER_IDS.ABANDONED_UPLOAD_SWEEP,
      { every: this.config.sweepIntervalMinutes * 60 * 1000 },
      {
        name: JOB_NAMES.SWEEP_ABANDONED_UPLOADS,
        data: {},
        opts: { removeOnComplete: 100, removeOnFail: 100 },
      },
    );
  }
}
