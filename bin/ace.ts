#!/usr/bin/env node
import http from 'node:http';
import { exit, main } from '../src/index.js';

// Agent sandboxes often reach the network only through the proxy their environment names, and fetch ignores it unless
// told. Node gained this function in 24.14. A loopback relay is never behind the proxy.
const { env } = process;
const proxy = (url = '') => url === '' || url.includes('://') ? url : `http://${url}`; // a bare host:port, as curl accepts
try {
  (http as { setGlobalProxyFromEnv?: (env: Record<string, string>) => void }).setGlobalProxyFromEnv?.({
    http_proxy: proxy(env.http_proxy ?? env.HTTP_PROXY), https_proxy: proxy(env.https_proxy ?? env.HTTPS_PROXY),
    no_proxy: [env.no_proxy ?? env.NO_PROXY, 'localhost,127.0.0.1,[::1]'].filter(Boolean).join(),
  });
} catch {
  // Without the reason: it quotes the URL, which may hold a password.
  console.error('WARNING: HTTP_PROXY or HTTPS_PROXY is not a proxy URL; connecting without it');
}

// stderr carries one JSON line per failure: silence Node 22's notice that its built-in SQLite is experimental.
const [print] = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') print?.(w); });

// `ace … | head` closes the pipe once it has read enough.
process.stdout.on('error', (e: NodeJS.ErrnoException) => { if (e.code !== 'EPIPE') throw e; });

await exit(await main(process.argv));
