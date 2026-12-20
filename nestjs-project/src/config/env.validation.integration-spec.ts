import { envValidationSchema } from './env.validation';

const requiredEnv = {
  DB_USERNAME: 'user',
  DB_PASSWORD: 'pass',
  DB_NAME: 'db',
  JWT_SECRET: 'secret',
  JWT_REFRESH_SECRET: 'refresh-secret',
  S3_PUBLIC_ENDPOINT: 'http://localhost:9000',
  S3_ACCESS_KEY: 'access',
  S3_SECRET_KEY: 'secret',
  S3_BUCKET: 'bucket',
};

const validate = (env: Record<string, string | undefined>) =>
  envValidationSchema.validate(
    { ...requiredEnv, ...env },
    { allowUnknown: true, abortEarly: false },
  );

describe('envValidationSchema — SWAGGER_ENABLED', () => {
  it('should reject SWAGGER_ENABLED with an invalid value', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'invalid' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('SWAGGER_ENABLED');
  });

  it('should accept SWAGGER_ENABLED=true', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'true' });
    expect(error).toBeUndefined();
  });

  it('should accept SWAGGER_ENABLED=false', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'false' });
    expect(error).toBeUndefined();
  });

  it('should apply default false when SWAGGER_ENABLED is not set', () => {
    const result = validate({});
    expect(result.error).toBeUndefined();
    expect((result.value as Record<string, string>).SWAGGER_ENABLED).toBe(
      'false',
    );
  });
});

describe('envValidationSchema — storage, queue and video keys', () => {
  it.each([
    'S3_ACCESS_KEY',
    'S3_SECRET_KEY',
    'S3_BUCKET',
    'S3_PUBLIC_ENDPOINT',
  ])('should fail when the required key %s is missing', (key) => {
    const { error } = validate({ [key]: undefined });
    expect(error).toBeDefined();
    expect(error!.message).toContain(key);
  });

  it('should apply defaults that point at Compose service names', () => {
    const result = validate({});
    expect(result.error).toBeUndefined();
    expect(result.value as Record<string, unknown>).toMatchObject({
      REDIS_HOST: 'redis',
      REDIS_PORT: 6379,
      S3_INTERNAL_ENDPOINT: 'http://minio:9000',
      S3_REGION: 'us-east-1',
      VIDEO_UPLOAD_PART_SIZE_BYTES: 16 * 1024 * 1024,
      VIDEO_PRESIGNED_URL_TTL_SECONDS: 3600,
      VIDEO_UPLOAD_MAX_AGE_HOURS: 12,
      VIDEO_SWEEP_INTERVAL_MINUTES: 60,
      VIDEO_THUMBNAIL_OFFSET_SECONDS: 5,
    });
  });

  it('should reject a part size below the S3 multipart minimum of 5 MiB', () => {
    const { error } = validate({ VIDEO_UPLOAD_PART_SIZE_BYTES: '1048576' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('VIDEO_UPLOAD_PART_SIZE_BYTES');
  });

  it('should require VIDEO_UPLOAD_MAX_AGE_HOURS below STORAGE_STALE_UPLOADS_EXPIRY_HOURS', () => {
    expect(
      validate({
        VIDEO_UPLOAD_MAX_AGE_HOURS: '24',
        STORAGE_STALE_UPLOADS_EXPIRY_HOURS: '24',
      }).error?.message,
    ).toContain('VIDEO_UPLOAD_MAX_AGE_HOURS');
    expect(
      validate({
        VIDEO_UPLOAD_MAX_AGE_HOURS: '23',
        STORAGE_STALE_UPLOADS_EXPIRY_HOURS: '24',
      }).error,
    ).toBeUndefined();
  });
});
