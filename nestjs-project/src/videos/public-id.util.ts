import { randomBytes } from 'crypto';
import { PUBLIC_ID_LENGTH } from './videos.constants';

/**
 * Short random public id for video URLs (per phase-03-videos/TD-09):
 * 11 base64url characters (~66 bits) from a CSPRNG. Collisions are handled by
 * the caller retrying the insert on a unique violation.
 */
export function generatePublicId(): string {
  // 9 bytes encode to exactly 12 base64url chars; keep the first 11.
  return randomBytes(9).toString('base64url').slice(0, PUBLIC_ID_LENGTH);
}
