// SPDX-License-Identifier: MPL-2.0
import { request } from 'node:https';
import { pathToFileURL } from 'node:url';
import { readPem, resolveHealthcheckTarget } from './transport.ts';

export function healthcheckOptions(env: NodeJS.ProcessEnv = process.env): {
  tls: boolean;
  port: number;
  host: string;
  urlHost: string;
  servername?: string;
  caFile?: string;
} {
  const port = Number(env.PORT ?? 8791);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid worker PORT');
  const tls = Boolean(env.LW_RENDER_TLS_CERT_FILE);
  if (!tls && env.NODE_ENV === 'production' && env.LW_RENDER_DEPLOYMENT_MODE !== 'evaluation') {
    throw new Error('Production healthcheck requires TLS');
  }
  const { host, urlHost } = resolveHealthcheckTarget(tls, env.LW_RENDER_BIND);
  if (!tls) return { tls: false, port, host, urlHost };
  const servername = env.LW_RENDER_TLS_SERVER_NAME;
  if (!servername || !/^[a-zA-Z0-9.-]+$/.test(servername)) throw new Error('Invalid worker TLS server name');
  return { tls: true, port, host, urlHost, servername, ...(env.LW_RENDER_TLS_CA_FILE ? { caFile: env.LW_RENDER_TLS_CA_FILE } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let opts: ReturnType<typeof healthcheckOptions>;
  try {
    opts = healthcheckOptions(process.env);
  } catch {
    process.exit(1);
  }
  if (opts.tls) {
    const req = request({
      host: opts.host,
      servername: opts.servername,
      port: opts.port,
      path: '/healthz',
      method: 'GET',
      ...(opts.caFile ? { ca: readPem(opts.caFile) } : {}),
      timeout: 3000,
      rejectUnauthorized: true,
    }, res => {
      res.resume();
      process.exit(res.statusCode === 200 ? 0 : 1);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => process.exit(1));
    req.end();
  } else {
    fetch(`http://${opts.urlHost}:${opts.port}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(3000) })
      .then(r => process.exit(r.ok ? 0 : 1))
      .catch(() => process.exit(1));
  }
}
