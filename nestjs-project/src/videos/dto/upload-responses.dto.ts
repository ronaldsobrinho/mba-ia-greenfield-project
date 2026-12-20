import { ApiProperty } from '@nestjs/swagger';
import { VideoProcessingStatus } from '../videos.constants';

export class InitiatedUploadResponseDto {
  @ApiProperty({ example: 'Xb3kq9ZpL0a' })
  publicId: string;

  @ApiProperty({ example: 'aula' })
  title: string;

  @ApiProperty({ enum: [VideoProcessingStatus.UPLOADING] })
  processingStatus: VideoProcessingStatus;

  @ApiProperty({
    description: 'Size in bytes every part except the last must have',
    example: 16777216,
  })
  partSize: number;

  @ApiProperty({ description: 'ceil(sizeBytes / partSize)', example: 1 })
  partCount: number;
}

export class SignedPartDto {
  @ApiProperty({ example: 1 })
  partNumber: number;

  @ApiProperty({
    description: 'Presigned UploadPart URL (public storage host)',
  })
  url: string;
}

export class SignedPartsResponseDto {
  @ApiProperty({ type: [SignedPartDto] })
  parts: SignedPartDto[];

  @ApiProperty({ format: 'date-time' })
  expiresAt: string;
}

export class UploadedPartDto {
  @ApiProperty({ example: 1 })
  partNumber: number;

  @ApiProperty({ example: '"9b2cf535f27731c974343645a3985328"' })
  etag: string;

  @ApiProperty({ example: 16777216 })
  sizeBytes: number;
}

export class UploadedPartsResponseDto {
  @ApiProperty({ type: [UploadedPartDto] })
  parts: UploadedPartDto[];
}

export class CompletedUploadResponseDto {
  @ApiProperty({ example: 'Xb3kq9ZpL0a' })
  publicId: string;

  @ApiProperty({ enum: [VideoProcessingStatus.PROCESSING] })
  processingStatus: VideoProcessingStatus;
}
