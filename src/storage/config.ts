import {
  ACEError, BUNDLED_MANIFESTS, DELEGATION_PROFILE_ID, FileStore, isCanonicalRelayUrl, normalizeRelayUrl, sha256Hex, validateProfileManifest,
  type AgentCard, type DelegationCredential, type Erc8004Binding, type JSONObject, type ProfileManifest, type Contact,
} from '@ace-protocol/sdk';
import { join } from 'node:path';
import { RESOLVED_KEYSTORE_MODES, type ResolvedKeystoreMode } from './keystore-mode.js';

const DEFAULT_RELAY = 'https://relay.aceprotocol.org';

async function readJson(dir: string, name: string): Promise<unknown | null> {
  const raw = await new FileStore(dir).read(name);
  if (raw === null) return null;
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch (err) {
    throw new Error(`${join(dir, name)} is corrupt (not valid JSON); fix or delete it`, { cause: err });
  }
}

async function writeJson(dir: string, name: string, value: unknown): Promise<void> {
  await new FileStore(dir).write(name, new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`));
}

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export const nowSec = () => Math.floor(Date.now() / 1000);

export interface BaseConfig { relay: string; keystore: ResolvedKeystoreMode; keystoreId: string }

export async function loadBaseConfig(dir: string): Promise<BaseConfig | null> {
  const c = await readJson(dir, 'config.json');
  if (c === null) return null;
  if (!isObj(c) || typeof c.relay !== 'string' || !RESOLVED_KEYSTORE_MODES.has(c.keystore)
    || typeof c.keystoreId !== 'string' || !/^[0-9a-f]{32}$/.test(c.keystoreId)) throw new Error(`${join(dir, 'config.json')} is invalid`);
  return { relay: c.relay, keystore: c.keystore as ResolvedKeystoreMode, keystoreId: c.keystoreId };
}

export async function saveBaseConfig(dir: string, c: BaseConfig): Promise<void> { await writeJson(dir, 'config.json', c); }

/** The canonical URL. `http://` to a loopback host needs an explicit opt-in; any other `http://` relay is refused. */
export function resolveRelayUrl(o: { relay?: string; allowInsecureRelay?: boolean }, base: BaseConfig | null): string {
  const url = normalizeRelayUrl(o.relay || process.env.ACE_RELAY || base?.relay || DEFAULT_RELAY);
  const insecure = o.allowInsecureRelay || ['1', 'true', 'yes'].includes((process.env.ACE_ALLOW_INSECURE_RELAY ?? '').toLowerCase());
  if (!isCanonicalRelayUrl(url, { allowLoopback: insecure })) {
    throw new Error(insecure
      ? `Insecure relay URL rejected: ${url}. --allow-insecure-relay admits http:// only to localhost, 127.0.0.1 or [::1].`
      : `Insecure relay URL rejected: ${url}. Use https://, or --allow-insecure-relay / ACE_ALLOW_INSECURE_RELAY=1 for a loopback development relay.`);
  }
  return url;
}

export interface NetworkSettings {
  /** Set once: after it was published at a relay it can never change there. */
  handle?: string;
  /** The relay `handle` was published at. */
  handleHome?: string;
  card: AgentCard;
  /** CAIP-10 accounts this agent asks to be paid at: claimed, not proven. */
  pay?: string[];
  contact: Contact;
  listed: boolean;
  /** `text`, `commerce`, `delegation` or the ID of an installed manifest. */
  profiles: string[];
  /** Profiles whose contact requests are accepted without an explicit accept. */
  acceptProfiles: string[];
  ext?: Record<string, JSONObject>;
  /**
   * `ace:delegation:1` credentials naming this identity, one per issuer; the live ones are published in the
   * descriptor's `ext`.
   */
  delegations: DelegationCredential[];
  /** ERC-8004 registrations: claimed, not proven. */
  erc8004: Erc8004Binding[];
}

const DEFAULT_SETTINGS: NetworkSettings = {
  card: {}, contact: 'closed', listed: false, profiles: ['text'], acceptProfiles: [], delegations: [], erc8004: [],
};

export async function loadSettings(dir: string): Promise<NetworkSettings> {
  const s = await readJson(dir, 'network.json');
  if (s === null) return structuredClone(DEFAULT_SETTINGS);
  if (!isObj(s)) throw new Error(`${join(dir, 'network.json')} is invalid`);
  return { ...structuredClone(DEFAULT_SETTINGS), ...s } as NetworkSettings;
}

export async function saveSettings(dir: string, s: NetworkSettings): Promise<void> { await writeJson(dir, 'network.json', s); }

/** What an open agent was built from: a resident process opens it again when this changes. */
export async function agentFingerprint(dir: string): Promise<string> {
  const files = await Promise.all(['network.json', 'identity.enc'].map((name) => new FileStore(dir).read(name)));
  return files.map((raw) => (raw === null ? '' : sha256Hex(raw))).join();
}

const manifestFile = (id: string) => `manifests/${sha256Hex(id)}.json`;

export async function installManifest(dir: string, value: unknown): Promise<ProfileManifest> {
  const m = validateProfileManifest(value);
  if (Object.values(BUNDLED_MANIFESTS).some((b) => b.id === m.id)) throw new ACEError('invalid_argument', `${m.id} is bundled`);
  await writeJson(dir, manifestFile(m.id), m);
  return m;
}

/** What a descriptor may declare by name (core is always declared). */
export const BUNDLED_PROFILES = ['text', 'commerce', 'delegation'] as const;
type BundledProfile = typeof BUNDLED_PROFILES[number];
const isBundled = (p: string): p is BundledProfile => (BUNDLED_PROFILES as readonly string[]).includes(p);

export async function installedManifests(dir: string): Promise<ProfileManifest[]> {
  const keys = await new FileStore(dir).list('manifests/');
  const values = await Promise.all(keys.map((k) => readJson(dir, k)));
  return values.filter((v) => v !== null).map(validateProfileManifest);
}

export const liveDelegations = (s: NetworkSettings, now: number) => s.delegations.filter((d) => d.expiresAt > now);

/** The delegation profile and its reserved `ext` key are declared while live credentials exist. */
export async function declaredDescriptor(dir: string, s: NetworkSettings, now = nowSec()): Promise<{
  profiles: Array<BundledProfile | ProfileManifest>; ext?: Record<string, JSONObject>;
}> {
  const profiles: Array<BundledProfile | ProfileManifest> = [];
  for (const p of s.profiles) {
    if (isBundled(p)) { profiles.push(p); continue; }
    const m = await readJson(dir, manifestFile(p));
    if (m === null) throw new ACEError('invalid_argument', `profile ${p} is not installed (ace network install-profile --file <manifest>)`);
    profiles.push(validateProfileManifest(m));
  }
  const ext = { ...s.ext };
  delete ext[DELEGATION_PROFILE_ID]; // reserved: only the live credentials fill it
  const credentials = liveDelegations(s, now);
  if (credentials.length) {
    if (!profiles.includes('delegation')) profiles.push('delegation');
    ext[DELEGATION_PROFILE_ID] = { credentials } as unknown as JSONObject;
  }
  return { profiles, ...(s.ext || credentials.length ? { ext } : {}) };
}

export function declaredCard(s: NetworkSettings) {
  return {
    ...(s.handle ? { handle: s.handle } : {}), card: s.card, ...(s.pay ? { pay: s.pay } : {}),
    ...(s.erc8004.length ? { erc8004: s.erc8004 } : {}), contact: s.contact, listed: s.listed,
  };
}
