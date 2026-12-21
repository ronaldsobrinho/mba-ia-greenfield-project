import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  Min,
  ValidateNested,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  Validate,
} from 'class-validator';

export class CompletedPartDto {
  @IsInt()
  @Min(1)
  @Max(10000)
  partNumber: number;

  /** ETag returned by storage for this part. */
  @IsString()
  @IsNotEmpty()
  etag: string;
}

@ValidatorConstraint({ name: 'strictlyAscendingPartNumbers' })
class StrictlyAscendingPartNumbers implements ValidatorConstraintInterface {
  validate(parts: unknown): boolean {
    if (!Array.isArray(parts)) return false;
    return parts.every(
      (part: { partNumber?: unknown }, i) =>
        i === 0 ||
        (typeof part?.partNumber === 'number' &&
          part.partNumber >
            (parts[i - 1] as { partNumber: number }).partNumber),
    );
  }

  defaultMessage(args: ValidationArguments): string {
    return `${args.property} must be in strictly ascending partNumber order`;
  }
}

export class CompleteUploadDto {
  /** Uploaded parts, in strictly ascending `partNumber` order. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10000)
  @ValidateNested({ each: true })
  @Type(() => CompletedPartDto)
  @Validate(StrictlyAscendingPartNumbers)
  parts: CompletedPartDto[];
}
