import { Transform } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class InitiateUploadDto {
  /** Original file name; the provisional title is derived from it. */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  filename: string;

  /** MIME type of the file. Only `video/mp4` and `video/webm` are accepted. */
  @IsString()
  @IsNotEmpty()
  contentType: string;

  /** Declared file size in bytes (at most 10737418240). */
  @IsInt()
  @Min(1)
  sizeBytes: number;
}
