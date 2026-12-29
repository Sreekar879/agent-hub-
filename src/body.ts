import type { IncomingMessage } from 'node:http';
import { RequestError } from './agents.js';

const MAX_BODY_BYTES = 8192;

/** Read bounded JSON, draining rejected requests without retaining their payload. */
export async function readJson(request: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    request.resume();
    throw new RequestError(415, 'Content-Type must be application/json');
  }
  const body = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = (): void => {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onAborted);
    };
    const onError = (): void => {
      cleanup();
      reject(new RequestError(400, 'Request body could not be read'));
    };
    const onAborted = (): void => onError();
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxBytes) {
        cleanup();
        request.resume();
        reject(new RequestError(413, `Request body must not exceed ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('error', onError);
    request.once('aborted', onAborted);
  });
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new RequestError(400, 'Request body must be valid JSON');
  }
}
