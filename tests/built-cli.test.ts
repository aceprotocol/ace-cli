import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { FileStore, RECEIVE_LOCK } from '@ace-protocol/sdk';
import { waitFor } from './helpers/cli.js';

// Compiled here, not into dist/, so the tests run the current sources.
const ROOT = join(import.meta.dirname, '.built-cli');
const BUILD = join(ROOT, 'build');
const ACE = join(BUILD, 'bin', 'ace.js');
const TSC = createRequire(import.meta.url).resolve('typescript/bin/tsc');

beforeAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  execFileSync(process.execPath, [TSC, '-p', join(import.meta.dirname, '..', 'tsconfig.json'), '--outDir', BUILD], { stdio: 'inherit' });
});
afterAll(() => rm(ROOT, { recursive: true, force: true }));

/** Nothing listens on the discard port: a receiver there keeps retrying. */
const envOf = (home: string) => ({
  ...process.env, HOME: ROOT, ACE_HOME: join(ROOT, home), ACE_KEYSTORE: 'file', ACE_RELAY: 'http://127.0.0.1:9', ACE_ALLOW_INSECURE_RELAY: '1',
}) as Record<string, string>;

const start = (home: string, args: string[], env: Record<string, string> = {}) => {
  const child = spawn(process.execPath, [ACE, ...args], { env: { ...envOf(home), ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  onTestFinished(() => { child.kill('SIGKILL'); });
  let err = '';
  child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
  return {
    child, stderr: () => err, closed: new Promise<number | null>((resolve) => { child.once('close', resolve); }),
    /** Waits for `re` on stderr; its first group. */
    says: async (re: RegExp) => {
      await waitFor(() => {
        if (child.exitCode !== null && !re.test(err)) throw new Error(`exited: ${err}`);
        return re.test(err);
      }, 30_000);
      return re.exec(err)![1];
    },
  };
};

describe('ace exit', () => {
  it('ends quietly when the reader closes the pipe (ace … | head)', async () => {
    const help = start('help', ['--help']);
    help.child.stdout.destroy();
    await help.closed;
    expect(help.stderr()).toBe('');
  });

  it('delivers all output through a pipe before exiting', async () => {
    const index = join(BUILD, 'src', 'index.js');
    const code = `const { exit } = await import(${JSON.stringify(index)}); process.stdout.write('x'.repeat(1 << 20)); await exit(0);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    let bytes = 0;
    child.stdout.on('data', (c: Buffer) => { bytes += c.length; });
    expect(await new Promise((resolve) => child.once('close', resolve))).toBe(0);
    expect(bytes).toBe(1 << 20);
  });
});

describe('a failing command', () => {
  it.each([
    [['send', 'x', 'ace:text:1', 'Hello'], /must be a JSON object .*\{"message":"Hello"\}/],
    [['send', 'x'], /missing required argument 'type'/],
    [['inbox', '--limit', 'many'], /must be a positive integer/],
    [['inbx'], /unknown command 'inbx'/],
  ])('says why in one line of JSON: ace %j', async (args, why) => {
    const run = start('failing', args);
    expect(await run.closed).toBe(1);
    expect(JSON.parse(run.stderr())).toMatchObject({ ok: false, error: 'invalid_argument', message: expect.stringMatching(why), retryable: false });
  });
});

describe('the first start of ace mcp', () => {
  it('creates the identity, once, however many sessions start together', async () => {
    const sessions = [0, 1, 2].map(() => start('fresh', ['mcp']));
    const ids = await Promise.all(sessions.map((s) => s.says(/(?:Listening as|receives for) (ace:sha256:[0-9a-f]{64})/)));
    expect(new Set(ids).size).toBe(1);
    expect(sessions.filter((s) => s.stderr().includes('Created identity'))).toHaveLength(1);
    for (const s of sessions) s.child.stdin.end();
    expect(await Promise.all(sessions.map((s) => s.closed))).toEqual([0, 0, 0]);
  });

  it('never replaces an identity that went missing: the tools say so, and work once it is back', async () => {
    const file = join(ROOT, 'lost', 'identity.enc');
    const first = start('lost', ['mcp']);
    await waitFor(() => existsSync(join(ROOT, 'lost', 'state', 'prekeys.json'))); // it has begun to publish
    first.child.stdin.end();
    await first.closed;
    const identity = await readFile(file);
    await rm(file);
    const mcp = new Client({ name: 'test', version: '1' });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [ACE, 'mcp'], env: envOf('lost'), stderr: 'ignore' }));
    try {
      const whoami = () => mcp.callTool({ name: 'ace_identity', arguments: {} });
      expect(await whoami()).toMatchObject({ isError: true, structuredContent: { message: expect.stringContaining('identity.enc not found') } });
      await writeFile(file, identity, { mode: 0o600 });
      expect((await whoami()).isError).toBeFalsy();
    } finally { await mcp.close(); }
  });
});

describe('a network behind a proxy', () => {
  it('reaches a loopback relay directly, and works offline when the proxy setting is no URL', async () => {
    const relay = createServer((req, res) => { asked.push(req.url!); res.writeHead(500).end(); }), asked: string[] = [];
    await new Promise<void>((resolve) => { relay.listen(0, '127.0.0.1', resolve); });
    const url = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
    try {
      const init = start('direct', ['init'], { ACE_RELAY: url, HTTPS_PROXY: 'http://user:secret@', https_proxy: 'http://user:secret@' });
      expect(await init.closed).toBe(0);
      expect(init.stderr()).toContain('WARNING: HTTP_PROXY');
      expect(init.stderr()).not.toContain('secret');
      await start('direct', ['network', 'discover'], { ACE_RELAY: url, HTTP_PROXY: 'http://127.0.0.1:9', http_proxy: 'http://127.0.0.1:9' }).closed;
      expect(asked).toEqual([expect.stringContaining('/v1/cards')]);
    } finally { relay.close(); }
  });

  it('reaches the relay through the proxy the environment names', async () => {
    const asked: string[] = [];
    const proxy = createServer().on('connect', (req, socket) => { asked.push(req.url!); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
    await new Promise<void>((resolve) => { proxy.listen(0, '127.0.0.1', resolve); });
    const via = `127.0.0.1:${(proxy.address() as AddressInfo).port}`; // without a scheme, as curl accepts it
    try {
      const init = start('proxied', ['init'], { ACE_RELAY: 'https://relay.invalid' });
      expect(await init.closed).toBe(0);
      const discover = start('proxied', ['network', 'discover'], { ACE_RELAY: 'https://relay.invalid', HTTPS_PROXY: via, https_proxy: via, NO_PROXY: '', no_proxy: '' });
      expect(await discover.closed).toBe(1);
      expect(JSON.parse(discover.stderr())).toMatchObject({ error: 'relay_unavailable', retryable: true });
      expect(asked).toEqual(['relay.invalid:443']);
    } finally {
      proxy.close();
    }
  });
});

describe('ace mcp over stdio', () => {
  it('stops the receiver, releases the receive lock and exits when stdin closes', async () => {
    const lock = () => new FileStore(join(ROOT, 'ace', 'state')).lock(RECEIVE_LOCK, { timeoutMs: 0 });
    const mcp = start('ace', ['mcp']);
    await mcp.says(/(Listening as)/);
    await expect(lock()).rejects.toThrow(/held/);
    mcp.child.stdin.end();
    expect(await mcp.closed).toBe(0);
    await (await lock())();
  });
});
