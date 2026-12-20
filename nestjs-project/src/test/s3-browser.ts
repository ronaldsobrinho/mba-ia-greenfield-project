import { request } from 'node:http';

export interface BrowserResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/**
 * Sends a request to a presigned URL the way a browser would, keeping the
 * URL's host (`S3_PUBLIC_ENDPOINT`, part of the signature) in the `Host`
 * header. Inside the Compose network that host (e.g. `localhost:9000`) does
 * not resolve to MinIO, so the TCP connection goes to the internal endpoint.
 */
export function browserRequest(
  presignedUrl: string,
  options: {
    method?: string;
    body?: Buffer;
    headers?: Record<string, string>;
  } = {},
): Promise<BrowserResponse> {
  const url = new URL(presignedUrl);
  const internal = new URL(
    process.env.S3_INTERNAL_ENDPOINT ?? 'http://minio:9000',
  );
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: internal.hostname,
        port: internal.port,
        method: options.method ?? 'GET',
        path: `${url.pathname}${url.search}`,
        headers: {
          ...options.headers,
          Host: url.host,
          ...(options.body ? { 'Content-Length': options.body.length } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}
