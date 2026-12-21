import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { SignUploadPartsDto } from './dto/sign-upload-parts.dto';
import {
  CompletedUploadResponseDto,
  InitiatedUploadResponseDto,
  SignedPartsResponseDto,
  UploadedPartsResponseDto,
} from './dto/upload-responses.dto';
import {
  PresignedUrlResponseDto,
  VideoResponseDto,
} from './dto/video-responses.dto';
import { VideosService } from './videos.service';

const ERROR_SCHEMA = { $ref: getSchemaPath(ApiErrorEnvelope) };

@ApiTags('videos')
@ApiBearerAuth('access-token')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Initiate a video upload',
    description:
      "Pre-registers the video as a draft (processingStatus 'uploading') on the caller's channel and opens a multipart upload in object storage. The file bytes go straight to storage through presigned part URLs.",
  })
  @ApiResponse({
    status: 201,
    description: 'Draft created and multipart upload opened',
    type: InitiatedUploadResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'UNSUPPORTED_VIDEO_FORMAT (contentType not video/mp4 or video/webm), VIDEO_TOO_LARGE (sizeBytes above 10737418240) or VALIDATION_ERROR',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: ERROR_SCHEMA,
  })
  async initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiatedUploadResponseDto> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':publicId/upload/parts')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign upload parts',
    description:
      'Issues presigned UploadPart URLs (public storage host) for the requested part numbers. Call it again to resume or after the URLs expire.',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned part URLs',
    type: SignedPartsResponseDto,
  })
  @ApiResponse({
    status: 400,
    description: 'VALIDATION_ERROR (invalid partNumbers)',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND (unknown publicId or not the owner)',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_UPLOADING',
    schema: ERROR_SCHEMA,
  })
  async signUploadParts(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
    @Body() dto: SignUploadPartsDto,
  ): Promise<SignedPartsResponseDto> {
    const { parts, expiresAt } = await this.videosService.signUploadParts(
      user.sub,
      publicId,
      dto.partNumbers,
    );
    return { parts, expiresAt: expiresAt.toISOString() };
  }

  @Get(':publicId/upload/parts')
  @ApiOperation({
    summary: 'List uploaded parts',
    description:
      'Lists the parts already stored for an upload in progress, so the client can resume.',
  })
  @ApiResponse({
    status: 200,
    description: 'Parts stored so far',
    type: UploadedPartsResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND (unknown publicId or not the owner)',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_UPLOADING',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 410,
    description: 'UPLOAD_SESSION_EXPIRED (multipart upload no longer exists)',
    schema: ERROR_SCHEMA,
  })
  async listUploadedParts(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<UploadedPartsResponseDto> {
    const parts = await this.videosService.listUploadedParts(
      user.sub,
      publicId,
    );
    return {
      parts: parts.map((p) => ({
        partNumber: p.partNumber,
        etag: p.etag,
        sizeBytes: p.size,
      })),
    };
  }

  @Post(':publicId/upload/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Complete a video upload',
    description:
      "Completes the multipart upload, moves the video to 'processing' and enqueues its processing job.",
  })
  @ApiResponse({
    status: 202,
    description: 'Upload completed; processing enqueued',
    type: CompletedUploadResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'INVALID_UPLOAD_PARTS (storage rejected the part list) or VALIDATION_ERROR',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND (unknown publicId or not the owner)',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_UPLOADING',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 410,
    description: 'UPLOAD_SESSION_EXPIRED (multipart upload no longer exists)',
    schema: ERROR_SCHEMA,
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<CompletedUploadResponseDto> {
    return this.videosService.completeUpload(user.sub, publicId, dto.parts);
  }

  @Get(':publicId')
  @ApiOperation({
    summary: 'Get a video',
    description:
      "Returns the video's processing state and extracted metadata. thumbnailUrl is a presigned URL, present only when the video is ready.",
  })
  @ApiResponse({
    status: 200,
    description: 'Video state and metadata',
    type: VideoResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND (unknown publicId or not the owner)',
    schema: ERROR_SCHEMA,
  })
  async getVideo(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<VideoResponseDto> {
    const video = await this.videosService.getVideo(user.sub, publicId);
    return { ...video, createdAt: video.createdAt.toISOString() };
  }

  @Get(':publicId/stream')
  @ApiOperation({
    summary: 'Get a streaming URL',
    description:
      'Issues a presigned GET URL for progressive playback; the browser streams it from storage with HTTP Range requests.',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned playback URL',
    type: PresignedUrlResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND (unknown publicId or not the owner)',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_READY',
    schema: ERROR_SCHEMA,
  })
  async getStreamUrl(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<PresignedUrlResponseDto> {
    const { url, expiresAt } = await this.videosService.getStreamUrl(
      user.sub,
      publicId,
    );
    return { url, expiresAt: expiresAt.toISOString() };
  }

  @Get(':publicId/download')
  @ApiOperation({
    summary: 'Get a download URL',
    description:
      'Issues a presigned GET URL whose response carries Content-Disposition: attachment with the original filename.',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned download URL',
    type: PresignedUrlResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND (unknown publicId or not the owner)',
    schema: ERROR_SCHEMA,
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_READY',
    schema: ERROR_SCHEMA,
  })
  async getDownloadUrl(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<PresignedUrlResponseDto> {
    const { url, expiresAt } = await this.videosService.getDownloadUrl(
      user.sub,
      publicId,
    );
    return { url, expiresAt: expiresAt.toISOString() };
  }
}
