/**
 * Supertest types `res.body` as `any`. Narrow it once so tests read fields
 * without unsafe member access.
 */
export function bodyOf(res: { body: unknown }): Record<string, unknown> {
  return res.body as Record<string, unknown>;
}
