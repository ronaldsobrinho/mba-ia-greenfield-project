import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from './channels/entities/channel.entity';
import { configModuleOptions } from './config/config-module.options';
import { typeOrmModuleOptions } from './database/typeorm-module.options';
import { MediaModule } from './media/media.module';
import { QueueModule } from './queue/queue.module';
import { StorageModule } from './storage/storage.module';
import { User } from './users/entities/user.entity';
import { Video } from './videos/entities/video.entity';
import { AbandonedUploadSweepProcessor } from './videos/abandoned-upload-sweep.processor';
import { AbandonedUploadSweepScheduler } from './videos/abandoned-upload-sweep.scheduler';
import { VideoProcessor } from './videos/video.processor';

/** Worker process: queue consumers only, no HTTP (per phase-03-videos/TD-07). */
@Module({
  imports: [
    ConfigModule.forRoot(configModuleOptions),
    TypeOrmModule.forRootAsync(typeOrmModuleOptions),
    // Video's relations (Channel → User) must be registered to build metadata.
    TypeOrmModule.forFeature([Video, Channel, User]),
    QueueModule,
    StorageModule,
    MediaModule,
  ],
  providers: [
    VideoProcessor,
    AbandonedUploadSweepProcessor,
    AbandonedUploadSweepScheduler,
  ],
})
export class WorkerModule {}
