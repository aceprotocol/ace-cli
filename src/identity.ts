import {
  ACEError, FileStore, fromBase64, generateSoftwareKey, isACEId, isHex64, keyDigest, MAX_PUBLISHED_AGENT_BYTES, RECEIVE_LOCK,
  SoftwareIdentity, SoftwareKey, toBase64, verifyKel, type KelEvent,
} from '@ace-protocol/sdk';
import { constants } from 'node:fs';
import { open, rm, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { aceDirOf, busyAs, openLocal, relayClient, withAgent, type CommonOptions } from './context.js';
import { readBoundedJson } from './storage/bounded-json.js';
import { loadBaseConfig, loadSettings, nowSec, resolveRelayUrl, saveBaseConfig, saveSettings, type BaseConfig } from './storage/config.js';
import {
  createKeyRing, destroyKeys, identityExists, loadIdentity, loadKeyRing, newKeystoreId, resolveProcessKeystoreMode, saveIdentity,
} from './storage/keychain.js';
import type { KeystoreMode } from './storage/keystore-mode.js';
import { confirmKeyDestruction, requireTTY, type Replacement } from './storage/tty-confirm.js';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** The only root key scheme; next-root files name it. */
const SCHEME = 'ml-dsa-65';
const stateOf = (id: SoftwareIdentity) => verifyKel(id.getKel(), nowSec());

function nextRootDigest(v: string | undefined): Uint8Array | undefined {
  if (v === undefined) return undefined;
  if (!isHex64(v)) throw new Error('--next-root must be the 64-hex digest printed by "ace key next-root"');
  return Buffer.from(v, 'hex');
}

const exclusive = (store: FileStore, name: string, busy: string, timeoutMs = 0) => store.lock(name, { timeoutMs }).catch(busyAs(busy));

/** One `ace init` / `ace key` command at a time per directory. */
const lockInit = (aceDir: string, timeoutMs = 0) => exclusive(new FileStore(aceDir), 'init', 'another "ace init" or "ace key" command is running', timeoutMs);

interface InstallOptions extends CommonOptions {
  force?: boolean;
  keystore?: KeystoreMode;
  /** Tests replace the prompt and the TTY check. */
  confirm?: (aceId: string | null, reason?: string, replacement?: Replacement) => Promise<void>;
  isTTY?: boolean;
}

/** Refuses a bad `--relay` or `--keystore`, so it is built before any key is created or destroyed. */
const newConfig = (o: InstallOptions, base: BaseConfig | null): BaseConfig =>
  ({ relay: resolveRelayUrl(o, base), keystore: resolveProcessKeystoreMode(o.keystore), keystoreId: newKeystoreId() });

/**
 * config.json goes first, so that a creation killed halfway names the key it left (`clearUnfinished`), and identity.enc
 * last: it is what makes the directory hold an identity.
 */
async function sealIdentity(o: InstallOptions, identity: SoftwareIdentity, config: BaseConfig): Promise<void> {
  const aceDir = aceDirOf(o);
  await saveBaseConfig(aceDir, config);
  const ring = await createKeyRing(aceDir, config, o.osKeyStore).catch(async (err: unknown) => {
    await rm(join(aceDir, 'config.json'), { force: true }); // it must not claim a key that is not its own
    throw err;
  });
  await saveIdentity(aceDir, ring, identity);
  if (config.keystore === 'file') console.error(`WARNING: no OS keystore in use; the master key is ${join(aceDir, 'master.key')} (0600). Anyone who can read it can use this identity.`);
}

/**
 * Clear the key a creation killed halfway left behind: it sealed neither an identity nor any state. False for a
 * directory that holds an identity, or lost its identity.enc, whose key and state a backup of that file still needs: any
 * state proves that there was one, also when config.json is gone.
 */
async function clearUnfinished(o: InstallOptions, base: BaseConfig | null): Promise<boolean> {
  const aceDir = aceDirOf(o);
  if (await identityExists(aceDir) || (await new FileStore(join(aceDir, 'state')).list('')).length > 0) return false;
  if (base !== null) await destroyKeys(aceDir, base, o.osKeyStore);
  return true;
}

/**
 * Refuses to replace an identity unless `force`, confirmed by a person; the previous keys and SDK state are destroyed.
 */
async function installIdentity(o: InstallOptions, identity: SoftwareIdentity, replacement?: Replacement): Promise<void> {
  const aceDir = aceDirOf(o);
  const releaseInit = await lockInit(aceDir);
  let releaseReceive: (() => Promise<void>) | undefined;
  try {
    const state = new FileStore(join(aceDir, 'state'));
    releaseReceive = await exclusive(state, RECEIVE_LOCK, '"ace listen", "ace mcp" or a command with --wait is running on this identity; stop it first');
    const base = await loadBaseConfig(aceDir).catch(() => null);
    const config = newConfig(o, base);
    if (!await clearUnfinished(o, base)) {
      const found = await identityExists(aceDir) ? 'an identity already exists' : 'identity.enc is missing: restore it from a backup';
      if (!o.force) throw new Error(`${found}; --force replaces the identity (interactive terminal only)`);
      requireTTY(o.isTTY);
      let current: string | null = null, reason: string | undefined;
      try {
        if (!base) throw new Error(`${join(aceDir, 'config.json')} is missing or invalid`);
        current = (await loadIdentity(aceDir, await loadKeyRing(aceDir, base, o.osKeyStore))).getACEId();
      } catch (e) { reason = (e as Error).message; }
      await (o.confirm ?? confirmKeyDestruction)(current, reason, replacement);
      await destroyKeys(aceDir, base, o.osKeyStore);
    }
    // SDK state (sealed under the previous key) and settings that named the previous identity go.
    for (const key of await state.list('')) await state.delete(key);
    await rm(join(aceDir, 'network.json'), { force: true });
    await sealIdentity(o, identity, config);
  } finally {
    await releaseReceive?.();
    await releaseInit();
  }
}

interface InitOptions extends InstallOptions {
  nextRoot?: string;
  importFile?: string;
}

/**
 * Create the identity when this directory has never held one. A directory that lost its identity.enc or config.json is
 * left to fail: a new ACE ID must never quietly replace one that peers know.
 */
export async function ensureIdentity(o: CommonOptions): Promise<void> {
  const aceDir = aceDirOf(o);
  if (await identityExists(aceDir)) return;
  // Hosts may start several sessions at once: wait for the one creating it, then look again.
  const release = await lockInit(aceDir, 30_000);
  try {
    const base = await loadBaseConfig(aceDir);
    if (!await clearUnfinished(o, base)) return;
    const config = newConfig(o, base), identity = await SoftwareIdentity.generate();
    await sealIdentity(o, identity, config);
    console.error(`Created identity ${identity.getACEId()}`);
  } finally {
    await release();
  }
}

export async function runInit(o: InitOptions = {}) {
  const nextRoot = nextRootDigest(o.nextRoot);
  let identity: SoftwareIdentity;
  if (o.importFile !== undefined) {
    if (o.nextRoot !== undefined) throw new Error('--import carries its own key event log; do not pass --next-root');
    identity = await importIdentity(o.importFile);
  } else {
    identity = await SoftwareIdentity.generate(nextRoot ? { nextRootDigest: nextRoot } : {});
  }
  await installIdentity(o, identity, o.importFile !== undefined ? { importing: identity.getACEId() } : undefined);
  const result = { aceId: identity.getACEId(), nextRoot: nextRootHeld(identity), imported: o.importFile !== undefined };
  // An import is re-keyed: the previous custodian's keys stay current at the relay until the new log is registered.
  if (o.importFile !== undefined) {
    await restoreCardRecord(o, result.aceId);
    return { ...result, published: await tryPublish(o) };
  }
  return result;
}

/**
 * After a recovery or import, network.json takes the set-once handle of the identity's card record: the relay refuses a
 * record without it, before the descriptor carrying the new log is posted. Nothing else is adopted: whoever held the
 * replaced keys may have signed that record's pay accounts and card, so the rest starts closed and unlisted.
 */
async function restoreCardRecord(o: CommonOptions, aceId: string): Promise<void> {
  const aceDir = aceDirOf(o);
  const relay = resolveRelayUrl(o, await loadBaseConfig(aceDir));
  let r;
  try { r = (await relayClient(o, relay).card(aceId)).record; } catch (err) {
    if (err instanceof ACEError && err.code === 'unknown_peer') return; // never published there
    console.error(`WARNING: cannot read the card record of ${aceId} (${(err as Error).message}); configure its handle, if it has one, before publishing (ace network configure --handle <name>).`);
    return;
  }
  // A handle is bound in its home's namespace only.
  if (r.handle !== undefined && r.home === relay) {
    await saveSettings(aceDir, { ...await loadSettings(aceDir), handle: r.handle, handleHome: relay });
  }
  const unverified = { card: r.card, ...(r.pay ? { pay: r.pay } : {}), contact: r.contact, listed: r.listed };
  console.error(`The relay's card record also declared ${JSON.stringify(unverified)}; it may have been signed with the replaced keys, so `
    + 'none of it is republished (closed, unlisted, no card or pay): re-declare what is yours with "ace network configure".');
}

async function tryPublish(o: CommonOptions): Promise<boolean> {
  try {
    await withAgent(o, 'receive', (a) => a.client.publish());
    return true;
  } catch (err) {
    console.error(`WARNING: not published (${(err as Error).message}); run "ace network publish" so the relay stops accepting the replaced keys.`);
    return false;
  }
}

/**
 * Re-key an export: reveal its next root twice, delegate a fresh signing key and drop the fallback root. The previous
 * custodian may hold all of them and could take the identity back.
 */
async function importIdentity(file: string): Promise<SoftwareIdentity> {
  const data = await readBoundedJson('--import', file, MAX_PUBLISHED_AGENT_BYTES * 2);
  if (typeof data !== 'object' || data === null || !Object.hasOwn(data, 'nextRootSeed')) {
    throw new Error('--import: the export does not hold its next root, so the previous custodian\'s keys cannot be revoked; refusing');
  }
  const now = nowSec();
  const id = SoftwareIdentity.fromExport(data, now);
  await id.rotate({ now, dropFallback: true });
  await id.rotate({ now });
  await id.delegate({ now });
  return id;
}

const nextRootHeld = (id: SoftwareIdentity) => id.exportPrivateKey().nextRootSeed !== undefined ? 'local' : 'external';

export async function runKeyShow(o: CommonOptions = {}) {
  const { identity: id, base } = await openLocal(o);
  const s = stateOf(id);
  return {
    aceId: s.aceId, seq: s.seq, lastHash: s.lastHash,
    root: { scheme: s.rootScheme, digest: hex(keyDigest(s.rootScheme, s.rootPublicKey)) },
    next: { digest: s.next, held: nextRootHeld(id) },
    signing: { seq: s.signing!.seq, scheme: s.signing!.scheme, notAfter: s.signing!.notAfter },
    events: s.events.map((e: KelEvent) => ({ seq: e.seq, t: e.t, ts: e.ts })),
    keystore: base.keystore,
  };
}

export async function runKeyNextRoot(o: { out: string }) {
  const key = generateSoftwareKey();
  const digest = hex(keyDigest(SCHEME, key.publicKey()));
  let fh: FileHandle;
  try {
    fh = await open(o.out, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  } catch (err) {
    throw new Error(`--out: cannot create ${o.out} (${(err as NodeJS.ErrnoException).code ?? 'error'}); it is never overwritten`);
  }
  try {
    await fh.writeFile(`${JSON.stringify({ ace: 'next-root', scheme: SCHEME, seed: toBase64(key.seed), digest }, null, 2)}\n`);
    await fh.sync();
  } catch (err) {
    await unlink(o.out).catch(() => undefined);
    throw err;
  } finally {
    await fh.close();
  }
  console.error(`Keep ${o.out} offline: it holds a root key. Commit it with "ace init --next-root ${digest}" or "ace key rotate --next-root ${digest}".`);
  return { digest, scheme: SCHEME, file: o.out };
}

async function readNextRootFile(file: string): Promise<SoftwareKey> {
  const fh = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch((err: NodeJS.ErrnoException) => {
    throw new Error(`--root-file: cannot read ${file} (${err.code ?? 'error'})`);
  });
  let text: string;
  try {
    const s = await fh.stat();
    if (!s.isFile() || s.size > 4096) throw new Error(`--root-file: ${file} is not a next-root file`);
    if (process.platform !== 'win32' && ((s.mode & 0o077) !== 0 || (process.getuid && s.uid !== process.getuid()))) {
      throw new Error(`--root-file: ${file} must be mode 0600 and owned by the current user`);
    }
    text = await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
  let d: Record<string, unknown>;
  try { d = JSON.parse(text) as Record<string, unknown>; } catch { throw new Error(`--root-file: ${file} is not valid JSON`); }
  if (d?.ace !== 'next-root' || Object.keys(d).length !== 4 || typeof d.seed !== 'string' || typeof d.digest !== 'string') {
    throw new Error(`--root-file: ${file} is not a next-root file (written by "ace key next-root")`);
  }
  if (d.scheme !== SCHEME) throw new Error(`--root-file: ${file}: scheme must be ${SCHEME}`);
  let seed: Uint8Array | null;
  try { seed = fromBase64(d.seed); } catch { seed = null; }
  if (seed?.length !== 32) throw new Error(`--root-file: ${file}: seed must be the Base64 of 32 bytes`);
  const key = new SoftwareKey(seed);
  if (hex(keyDigest(SCHEME, key.publicKey())) !== d.digest) throw new Error(`--root-file: ${file}: the seed does not match its digest`);
  return key;
}

/** Exclusive: no receiver may run while the keys change. */
async function changeKeys(o: CommonOptions, mutate: (id: SoftwareIdentity, now: number) => Promise<void>) {
  const releaseInit = await lockInit(aceDirOf(o));
  try {
    return await withAgent(o, 'receive', async (a) => {
      await mutate(a.identity, nowSec());
      await saveIdentity(a.aceDir, a.ring, a.identity);
      let published = true;
      try { await a.client.publish(); } catch (err) {
        published = false;
        console.error(`WARNING: keys saved but not published (${(err as Error).message}); run "ace network publish".`);
      }
      const s = stateOf(a.identity);
      return { aceId: s.aceId, seq: s.seq, signingSeq: s.signing!.seq, published };
    });
  } finally {
    await releaseInit();
  }
}

export async function runKeyRotate(o: CommonOptions & { nextRoot?: string; rootFile?: string }) {
  const nextRoot = nextRootDigest(o.nextRoot);
  const revealed = o.rootFile !== undefined ? await readNextRootFile(o.rootFile) : undefined;
  return changeKeys(o, (id, now) => id.rotate({
    now, ...(revealed ? { nextRoot: revealed } : {}),
    ...(nextRoot ? { nextRootDigest: nextRoot } : {}),
  }));
}

export async function runKeyDelegate(o: CommonOptions & { notAfter?: number }) {
  return changeKeys(o, (id, now) => id.delegate({ now, ...(o.notAfter !== undefined ? { notAfter: o.notAfter } : {}) }));
}

/**
 * After device loss: extend the identity's log with the externally held next root, which revokes every earlier
 * delegation. The log is public: `--descriptor-file` or the relay has it.
 */
export async function runKeyRecover(o: InstallOptions & { aceId: string; rootFile: string; descriptorFile?: string }) {
  if (!isACEId(o.aceId)) throw new Error('recover takes the ACE ID to recover');
  const nextRoot = await readNextRootFile(o.rootFile);
  let kel: unknown;
  if (o.descriptorFile !== undefined) {
    kel = (await readBoundedJson('--descriptor-file', o.descriptorFile, MAX_PUBLISHED_AGENT_BYTES) as { kel?: unknown })?.kel;
  } else {
    const relay = relayClient(o, resolveRelayUrl(o, await loadBaseConfig(aceDirOf(o)).catch(() => null)));
    try { kel = (await relay.getDescriptor(o.aceId)).kel; } catch (err) {
      // The card record still carries the log after the descriptor expired. `relay.card` verifies the record under that
      // log; nothing here relies on the record's other members.
      try { kel = (await relay.card(o.aceId)).kelState.events; } catch {
        throw new Error(`cannot read the descriptor or card record of ${o.aceId} (${(err as Error).message}); pass --descriptor-file`, { cause: err });
      }
    }
  }
  let identity: SoftwareIdentity;
  try {
    identity = await SoftwareIdentity.recover(kel, nextRoot, { now: nowSec() });
  } catch (err) {
    throw new Error(`recover: ${(err as Error).message}; nothing changed`, { cause: err });
  }
  if (identity.getACEId() !== o.aceId) throw new ACEError('invalid_argument', 'the key event log names another identity');
  await installIdentity(o, identity, { recovering: o.aceId });
  await restoreCardRecord(o, o.aceId);
  return { aceId: o.aceId, seq: stateOf(identity).seq, published: await tryPublish(o) };
}

