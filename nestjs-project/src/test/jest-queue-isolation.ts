/**
 * Jest runs against the same Redis as the running `video-worker` container.
 * Point the tests' BullMQ connection at a separate logical database so the
 * worker never consumes jobs enqueued by tests (and vice versa).
 * Loaded before `dotenv/config`, which does not override existing variables.
 */
process.env.REDIS_DB = process.env.REDIS_TEST_DB ?? '1';
