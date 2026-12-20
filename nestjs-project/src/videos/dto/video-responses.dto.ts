import { ApiProperty } from '@nestjs/swagger';
import { VideoProcessingStatus } from '../videos.constants';

export class VideoResponseDto {
  @ApiProperty({ example: 'Xb3kq9ZpL0a' })
  publicId: string;

  @ApiProperty({ example: 'aula' })
  title: string;

  @ApiProperty({ enum: VideoProcessingStatus })
  processingStatus: VideoProcessingStatus;

  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description:
      'UNSUPPORTED_VIDEO_CONTENT, PROCESSING_FAILED or UPLOAD_ABANDONED when failed',
  })
  failureReason: string | null;

  @ApiProperty({ example: 52428800 })
  sizeBytes: number;

  @ApiProperty({ type: Number, nullable: true, example: 3.04 })
  durationSeconds: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 1280 })
  width: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 720 })
  height: number | null;

  @ApiProperty({ type: String, nullable: true, example: 'h264' })
  videoCodec: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'mov,mp4,m4a,3gp,3g2,mj2',
  })
  containerFormat: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Presigned thumbnail URL, only when processingStatus is ready',
  })
  thumbnailUrl: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;
}

export class PresignedUrlResponseDto {
  @ApiProperty({ description: 'Presigned GET URL on the public storage host' })
  url: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt: string;
}
