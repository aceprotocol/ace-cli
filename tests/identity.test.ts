import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SoftwareIdentity } from '@ace-protocol/sdk';
import { KeyRing, _resetEnvSecretForTests, createKeyRing } from '../src/storage/keychain.js';
import { FakeRelay, RELAY, exportWithFallback } from '@ace-protocol/sdk/testing';
import { emptyHome, makeHome, memoryKeyStore } from './helpers/cli.js';

const ROOT = join(import.meta.dirname, '.identity');
afterAll(() => rm(ROOT, { recursive: true, force: true }));
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { delete process.env.ACE_IDENTITY_KEY; _resetEnvSecretForTests(); });

describe('keystore', () => {
  it('file mode: 0600 master key, identity sealed (no seed in clear), refuses a second init without --force', async () => {
    const relay = new FakeRelay();
    const h = await makeHome(ROOT, 'file-mode', relay);
    expect((await stat(join(h.dir, 'master.key'))).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(join(h.dir, 'config.json'), 'utf8'))).toEqual({ relay: RELAY, keystore: 'file', keystoreId: expect.stringMatching(/^[0-9a-f]{32}$/) });
    const sealed = await readFile(join(h.dir, 'identity.enc'));
    expect(sealed[0]).toBe(1);
    expect(sealed.toString('latin1')).not.toContain('rootSeed');
    const shown = await h.run('key', 'show');
    expect(shown).toMatchObject({ aceId: h.aceId, seq: 1, keystore: 'file', next: { held: 'local' }, signing: { scheme: 'ml-dsa-65' } });
    await expect(h.run('init', '--keystore', 'file')).rejects.toThrow(/already exists/);

    // --force replaces it after confirmation (the TTY check is the host's)
    const confirm = vi.fn(async () => {});
    h.env.confirm = confirm;
    const replaced = await h.run('init', '--keystore', 'file', '--force');
    expect(confirm).toHaveBeenCalledWith(h.aceId, undefined, undefined);
    expect(replaced.aceId).not.toBe(h.aceId);
    h.env.isTTY = false;
    await expect(h.run('init', '--keystore', 'file', '--force')).rejects.toThrow(/interactive terminal/);
  });

  it('a refused --relay or --keystore changes nothing: init can be run again, and --force destroys no key', async () => {
    const { run } = await emptyHome(ROOT, 'refused');
    await expect(run('--relay', 'http://relay.example', 'init', '--keystore', 'file')).rejects.toThrow(/Insecure relay/);
    const { aceId } = await run('init', '--keystore', 'file');
    await expect(run('--relay', 'http://relay.example', 'init', '--keystore', 'file', '--force')).rejects.toThrow(/Insecure relay/);
    await expect(run('init', '--keystore', 'nowhere', '--force')).rejects.toThrow();
    expect((await run('key', 'show')).aceId).toBe(aceId);
  });

  it('init finishes a creation that was killed halfway, but a directory that lost a used identity needs --force', async () => {
    const h = await makeHome(ROOT, 'interrupted', new FakeRelay());
    await rm(join(h.dir, 'identity.enc')); // the last file of a creation; its key sealed nothing else yet
    const { aceId } = await h.run('init', '--keystore', 'file');
    expect(aceId).not.toBe(h.aceId);
    await h.run('network', 'publish');
    await rm(join(h.dir, 'identity.enc'));
    await expect(h.run('init', '--keystore', 'file')).rejects.toThrow(/identity\.enc is missing/);
    expect((await stat(join(h.dir, 'master.key'))).isFile()).toBe(true); // a backup of identity.enc needs it
    expect((await h.run('init', '--keystore', 'file', '--force')).aceId).not.toBe(aceId);
  });

  it.each(['file', 'os'])('%s mode: a directory that lost config.json and identity.enc keeps its state unless --force replaces it', async (keystore) => {
    const h = await emptyHome(ROOT, `lost-config-${keystore}`, { fetch: new FakeRelay().fetch, osKeyStore: memoryKeyStore() });
    await h.run('--relay', RELAY, 'init', '--keystore', keystore);
    await h.run('network', 'publish');
    const state = async () => (await readdir(join(h.dir, 'state'), { recursive: true })).filter((f) => f.endsWith('.json')).sort();
    const before = await state();
    expect(before.length).toBeGreaterThan(0);
    for (const file of ['config.json', 'identity.enc']) await rm(join(h.dir, file));
    await expect(h.run('--relay', RELAY, 'init', '--keystore', keystore)).rejects.toThrow(/identity\.enc is missing/);
    await expect(h.run('--relay', RELAY, 'network', 'invite', '--name', 'Bob')).rejects.toThrow();
    expect(await state()).toEqual(before);
    await expect(stat(join(h.dir, 'identity.enc'))).rejects.toThrow();
  });

  it('env mode: the master key comes from ACE_IDENTITY_KEY only; a wrong key cannot open the identity', async () => {
    const { dir, run } = await emptyHome(ROOT, 'env-mode');
    process.env.ACE_IDENTITY_KEY = Buffer.alloc(32, 7).toString('base64');
    const { aceId } = await run('--relay', RELAY, 'init', '--keystore', 'env');
    expect(process.env.ACE_IDENTITY_KEY).toBeUndefined(); // moved out of the environment
    await expect(stat(join(dir, 'master.key'))).rejects.toThrow();
    expect((await run('key', 'show')).aceId).toBe(aceId);
    _resetEnvSecretForTests();
    process.env.ACE_IDENTITY_KEY = Buffer.alloc(32, 8).toString('base64');
    await expect(run('key', 'show')).rejects.toThrow(/decryption failed/);
    _resetEnvSecretForTests();
    process.env.ACE_IDENTITY_KEY = 'not-base64-32-bytes';
    await expect(run('key', 'show')).rejects.toThrow(/Base64 of 32 bytes/);
  });

  it('os mode: every identity directory has its own keystore entry; init and --force never touch another identity\'s', async () => {
    const os = memoryKeyStore();
    const home = async (name: string) => {
      const { dir, run } = await emptyHome(ROOT, name, { osKeyStore: os });
      return { dir, run, aceId: (await run('--relay', RELAY, 'init', '--keystore', 'os')).aceId as string };
    };
    const a = await home('os-a');
    const b = await home('os-b'); // a second ACE_HOME on the same machine
    expect(os.entries.size).toBe(2);
    expect((await a.run('key', 'show')).aceId).toBe(a.aceId);
    expect((await b.run('key', 'show')).aceId).toBe(b.aceId);
    const { keystoreId } = JSON.parse(await readFile(join(a.dir, 'config.json'), 'utf8'));
    expect(keystoreId).toMatch(/^[0-9a-f]{32}$/);
    expect([...os.entries.keys()]).toContain(`ace-cli/master-key-${keystoreId}`);

    // --force replaces b's entry only
    const replaced = await b.run('init', '--keystore', 'os', '--force');
    expect(os.entries.size).toBe(2);
    expect((await a.run('key', 'show')).aceId).toBe(a.aceId);
    expect((await b.run('key', 'show')).aceId).toBe(replaced.aceId);
  });

  it('init never overwrites an existing master key', async () => {
    const os = memoryKeyStore();
    const { dir, run } = await emptyHome(ROOT, 'no-overwrite');
    await os.save('ace-cli', `master-key-${'a'.repeat(32)}`, 'c2VjcmV0');
    await expect(createKeyRing(dir, { keystore: 'os', keystoreId: 'a'.repeat(32) }, os)).rejects.toThrow(/already holds a master key/);
    expect(await os.load('ace-cli', `master-key-${'a'.repeat(32)}`)).toBe('c2VjcmV0');
    // file mode: a stray master.key is never replaced either
    await writeFile(join(dir, 'master.key'), 'c2VjcmV0\n', { mode: 0o600 });
    await expect(run('--relay', RELAY, 'init', '--keystore', 'file')).rejects.toThrow(/already holds a master key/);
    expect(await readFile(join(dir, 'master.key'), 'utf8')).toBe('c2VjcmV0\n');
  });

  it('key ring: HKDF purpose keys are independent and bind the file name', () => {
    const ring = new KeyRing(Buffer.alloc(32, 1));
    const sealed = ring.seal('state', Buffer.from('hello'), 'messages/a.json');
    expect(Buffer.from(ring.open('state', sealed, 'messages/a.json')).toString()).toBe('hello');
    expect(() => ring.open('state', sealed, 'messages/b.json')).toThrow(/decryption failed/);
    expect(() => ring.open('prekeys', sealed, 'messages/a.json')).toThrow(/decryption failed/);
    expect(() => new KeyRing(Buffer.alloc(32, 2)).open('state', sealed, 'messages/a.json')).toThrow(/decryption failed/);
  });
});

describe('ace key', () => {
  it('next-root, rotate with an external root, delegate; each change is registered and published', async () => {
    const relay = new FakeRelay();
    const nextFile = join(ROOT, 'next-root.json');
    await rm(nextFile, { force: true });
    const h0 = await makeHome(ROOT, 'rotate-tmp', relay);
    const { digest } = await h0.run('key', 'next-root', '--out', nextFile);
    expect((await stat(nextFile)).mode & 0o777).toBe(0o600);
    await expect(h0.run('key', 'next-root', '--out', nextFile)).rejects.toThrow(/never overwritten/);

    const h = await makeHome(ROOT, 'rotate', relay, ['--next-root', digest]);
    expect((await h.run('key', 'show')).next).toEqual({ digest, held: 'external' });
    await h.run('network', 'publish');
    const rotated = await h.run('key', 'rotate', '--root-file', nextFile);
    expect(rotated).toMatchObject({ aceId: h.aceId, seq: 3, published: true });
    expect(relay.kels.get(h.aceId)!.seq).toBe(3);
    expect((await h.run('key', 'show')).next.held).toBe('local');
    const delegated = await h.run('key', 'delegate');
    expect(delegated).toMatchObject({ seq: 4, signingSeq: 4, published: true });
    expect(relay.descriptors.get(h.aceId)!.descriptor.signature.seq).toBe(4);
  });

  it('recover after device loss from the public descriptor and an external next root', async () => {
    const relay = new FakeRelay();
    const nextFile = join(ROOT, 'recover-root.json');
    await rm(nextFile, { force: true });
    const tmp = await makeHome(ROOT, 'recover-tmp', relay);
    const { digest } = await tmp.run('key', 'next-root', '--out', nextFile);
    const lost = await makeHome(ROOT, 'recover-lost', relay, ['--next-root', digest]);
    await lost.run('network', 'configure', '--contact', 'open', '--listed');
    const fresh = await makeHome(ROOT, 'recover-new', relay);
    // Signed in the same second as the lost one's, the recovered card record would be refused as stale_descriptor.
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) await new Promise((r) => setTimeout(r, 20));
    const out = await fresh.run('key', 'recover', lost.aceId, '--root-file', nextFile, '--keystore', 'file', '--force');
    expect(out).toMatchObject({ aceId: lost.aceId, published: true });
    expect((await fresh.run('key', 'show')).aceId).toBe(lost.aceId);
    expect(relay.kels.get(lost.aceId)!.seq).toBe(2); // forked at the epoch start: icp, rot, dlg
  });

  it('recover reads the log from the card record once the descriptor is gone', async () => {
    const relay = new FakeRelay();
    const nextFile = join(ROOT, 'recover-card-root.json');
    await rm(nextFile, { force: true });
    const tmp = await makeHome(ROOT, 'recover-card-tmp', relay);
    const { digest } = await tmp.run('key', 'next-root', '--out', nextFile);
    const lost = await makeHome(ROOT, 'recover-card-lost', relay, ['--next-root', digest]);
    await lost.run('network', 'publish');
    relay.descriptors.delete(lost.aceId); // expired: the card record does not expire
    const fresh = await makeHome(ROOT, 'recover-card-new', relay);
    expect(await fresh.run('key', 'recover', lost.aceId, '--root-file', nextFile, '--keystore', 'file', '--force')).toMatchObject({ aceId: lost.aceId, published: true });
  });

  it('recover keeps the set-once handle of the card record and adopts nothing else from it', async () => {
    const relay = new FakeRelay();
    const nextFile = join(ROOT, 'recover-handle-root.json');
    await rm(nextFile, { force: true });
    const tmp = await makeHome(ROOT, 'recover-handle-tmp', relay);
    const { digest } = await tmp.run('key', 'next-root', '--out', nextFile);
    const lost = await makeHome(ROOT, 'recover-handle-lost', relay, ['--next-root', digest]);
    await lost.run('network', 'configure', '--handle', 'alice', '--contact', 'open', '--listed', '--description', 'Alice', '--pay', 'eip155:8453:0x0000000000000000000000000000000000000001');
    const fresh = await makeHome(ROOT, 'recover-handle-new', relay);
    const second = Math.floor(Date.now() / 1000);
    while (Math.floor(Date.now() / 1000) === second) await new Promise((r) => setTimeout(r, 20));
    expect(await fresh.run('key', 'recover', lost.aceId, '--root-file', nextFile, '--keystore', 'file', '--force')).toMatchObject({ published: true });
    expect(relay.kels.get(lost.aceId)!.seq).toBe(2);
    expect(relay.cards.get(lost.aceId)!.card).toMatchObject({ handle: 'alice', contact: 'closed', listed: false, card: {} });
    expect(vi.mocked(console.error).mock.calls.flat().join('\n')).toMatch(/"description":"Alice".*re-declare/s);
    await expect(fresh.run('network', 'configure', '--handle', 'bob')).rejects.toThrow(/set once/);
  });

  it('init --import re-keys an export away from its custodian and publishes it', async () => {
    const relay = new FakeRelay();
    const exported = await SoftwareIdentity.generate();
    const file = join(ROOT, 'export.json');
    await mkdir(ROOT, { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(exported.exportPrivateKey()));
    const h = await makeHome(ROOT, 'import', relay, ['--import', file]);
    expect(h.aceId).toBe(exported.getACEId());
    expect(relay.kels.get(h.aceId)!.seq).toBe(6); // icp, dlg + rot, dlg, rot, dlg, dlg
    expect(relay.kels.get(h.aceId)!.signing!.publicKey).not.toEqual(exported.getSigningPublicKey());
  });

  it('init --import drops a fallback root, which the custodian could take the identity back with', async () => {
    const relay = new FakeRelay(), { data } = await exportWithFallback(Math.floor(Date.now() / 1000));
    const file = join(ROOT, 'export-fallback.json');
    await mkdir(ROOT, { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(data));
    const h = await makeHome(ROOT, 'import-fallback', relay, ['--import', file]);
    expect(relay.kels.get(h.aceId)!.fallback).toBeNull();
  });
});
