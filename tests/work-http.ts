// SPDX-License-Identifier: MPL-2.0
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { Duplex } from 'node:stream';
import { Socket } from 'node:net';
import { once } from 'node:events';
import type { buildApp } from '../server/src/api/app.ts';

type Options = { method?: string; headers?: Record<string,string>; body?: string; redirect?: 'manual' };

/** Exercise the real router and Node streams even in CI without loopback permission. */
export async function workHttp(app: ReturnType<typeof buildApp>) {
  const server = createServer((req, res) => void app(req, res));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing HTTP address');
    return {
      request: (path: string, options?: Options) => fetch('http://127.0.0.1:' + addr.port + path, options),
      close: () => new Promise<void>(resolve => server.close(() => resolve())),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }
  const request = async (path: string, options: Options = {}) => {
    const req = new IncomingMessage(new Socket());
    const bytes = Buffer.from(options.body ?? '');
    req.method = options.method ?? 'GET';
    req.url = path;
    req.headers = { host: 'localhost', 'content-length': String(bytes.length), ...options.headers };
    if (bytes.length) req.push(bytes);
    req.push(null);
    const chunks: Buffer[] = [];
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    const res = new ServerResponse(req);
    res.assignSocket(socket as Socket);
    const done = once(res, 'finish');
    await app(req, res);
    await done;
    socket.destroy();
    req.socket.destroy();
    const raw = Buffer.concat(chunks);
    const split = raw.indexOf('\r\n\r\n');
    const headers = new Headers();
    for (const line of raw.subarray(0, split).toString().split('\r\n').slice(1)) {
      const i = line.indexOf(':');
      headers.append(line.slice(0, i), line.slice(i+1).trim());
    }
    return new Response(res.statusCode === 204 ? null : raw.subarray(split+4), { status: res.statusCode, headers });
  };
  return { request, close: async () => {} };
}
