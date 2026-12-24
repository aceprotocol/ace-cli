import {
  ACEError, FileStore, NetworkClient, RelayClient, StorePrekeyVault, publicRelay, type SoftwareIdentity,
} from '@ace-protocol/sdk';
import { join } from 'node:path';
import { ACE_DIR, loadIdentity, loadKeyRing, type KeyRing } from './storage/keychain.js';
import { declaredCard, declaredDescriptor, loadBaseConfig, loadSettings, resolveRelayUrl, type BaseConfig, type NetworkSettings } from './storage/config.js';
import type { OSKeyStore } from './storage/os-keystore.js';
import { SealedStore } from './storage/sealed-store.js';

export interface CommonOptions {
  aceDir?: string;
  /** Replaces the platform's; tests inject an in-memory one. */
  osKeyStore?: OSKeyStore;
  relay?: string;
  allowInsecureRelay?: boolean;
  /** Tests inject the relay transport. */
  fetch?: typeof fetch;
}

export interface Local {
  aceDir: string;
  base: BaseConfig;
  identity: SoftwareIdentity;
  ring: KeyRing;
  store: SealedStore;
  /** The same directory without the sealing: locks, and values sealed under another key. */
  raw: FileStore;
}

export interface Agent extends Local {
  client: NetworkClient;
  /**
   * Whether this process pulls the relay; otherwise the one that receives for this identity keeps the state current.
   */
  receiving: boolean;
  close(): Promise<void>;
}

/** Reused instead of loaded: an open `local`, or `settings` not yet saved. */
interface OpenWith { local?: Local; settings?: NetworkSettings }

/** Rethrows `lock_busy` with a message naming what holds the lock. */
export const busyAs = (message: string) => (err: unknown): never => {
  if (err instanceof ACEError && err.code === 'lock_busy') throw new ACEError('lock_busy', message, { cause: err });
  throw err;
};

export const aceDirOf = (o: CommonOptions) => o.aceDir ?? ACE_DIR;

export async function openLocal(o: CommonOptions = {}): Promise<Local> {
  const aceDir = aceDirOf(o);
  const base = await loadBaseConfig(aceDir);
  if (!base) throw new Error(`${join(aceDir, 'config.json')} not found: run "ace init"`);
  const ring = await loadKeyRing(aceDir, base, o.osKeyStore);
  const identity = await loadIdentity(aceDir, ring);
  const raw = new FileStore(join(aceDir, 'state'));
  return { aceDir, base, identity, ring, raw, store: new SealedStore(raw, ring) };
}

export function relayClient(o: CommonOptions, url: string): RelayClient {
  return new RelayClient(url, { ...(o.fetch ? { fetch: o.fetch } : {}), allowLoopbackRelays: isLoopback(url) });
}

/** A resolved relay URL is canonical, so `http://` means a loopback development relay. */
const isLoopback = (url: string) => url.startsWith('http://');

/**
 * `receive`: this process owns the Inbox, exclusively (`lock_busy` while `ace listen` or `ace mcp` runs). `send`: never
 * takes the receive lock nor touches inbox state, so it works next to a running receiver.
 */
export async function openAgent(o: CommonOptions, mode: 'receive' | 'send', w: OpenWith = {}): Promise<Agent> {
  const aceDir = aceDirOf(o);
  const declared = async () => {
    const settings = w.settings ?? await loadSettings(aceDir);
    return { settings, ...await declaredDescriptor(aceDir, settings) };
  };
  const [local, { settings, profiles, ext }] = await Promise.all([w.local ?? openLocal(o), declared()]);
  const relayUrl = resolveRelayUrl(o, local.base);
  const client = await NetworkClient.open({
    identity: local.identity, store: local.store, relayUrl, profiles, receive: mode === 'receive',
    ...(o.fetch ? { fetch: o.fetch } : {}), allowLoopbackRelays: isLoopback(relayUrl),
    vault: new StorePrekeyVault(local.raw, { protect: local.ring.protector('prekeys', 'prekeys.json') }),
    foreignRelay: (url: string) => o.fetch ? new RelayClient(url, { fetch: o.fetch }) : publicRelay(url),
    ...declaredCard(settings), ...(ext ? { ext } : {}), acceptProfiles: settings.acceptProfiles, messageLog: { contacts: true },
  }).catch(busyAs('"ace listen", "ace mcp" or a command with --wait is receiving for this identity; stop it first'));
  return { ...local, client, receiving: mode === 'receive', close: () => client.close() };
}

export async function withAgent<T>(o: CommonOptions, mode: 'receive' | 'send', fn: (a: Agent) => Promise<T>, w: OpenWith = {}): Promise<T> {
  const agent = await openAgent(o, mode, w);
  try { return await fn(agent); } finally { await agent.close(); }
}

/** A receiving agent, or a send-only one while another process receives for this identity. */
export async function openReceiving(o: CommonOptions): Promise<Agent> {
  const local = await openLocal(o);
  return openAgent(o, 'receive', { local }).catch((err: unknown) => {
    if (!(err instanceof ACEError && err.code === 'lock_busy')) throw err;
    return openAgent(o, 'send', { local });
  });
}

export async function withReceiving<T>(o: CommonOptions, fn: (a: Agent) => Promise<T>): Promise<T> {
  const agent = await openReceiving(o);
  try { return await fn(agent); } finally { await agent.close(); }
}
