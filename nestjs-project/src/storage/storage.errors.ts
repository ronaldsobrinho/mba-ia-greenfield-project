/**
 * Typed storage errors. They translate S3 SDK error names into module-level
 * errors so callers can map them to the Error Catalog without depending on
 * the SDK.
 */
export abstract class StorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

/** S3 `NoSuchUpload`: the multipart upload no longer exists in storage. */
export class StorageUploadNotFoundError extends StorageError {
  constructor() {
    super('Multipart upload does not exist');
  }
}

export const INVALID_PART_ERROR_CODES = [
  'InvalidPart',
  'InvalidPartOrder',
  'EntityTooSmall',
] as const;

export type InvalidPartErrorCode = (typeof INVALID_PART_ERROR_CODES)[number];

/** S3 rejected the part list given to `CompleteMultipartUpload`. */
export class StorageInvalidPartsError extends StorageError {
  constructor(public readonly code: InvalidPartErrorCode) {
    super(`Multipart upload parts rejected: ${code}`);
  }
}
