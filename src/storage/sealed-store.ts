import type { ACEStore } from '@ace-protocol/sdk';
import type { KeyRing } from './keychain.js';

/** Values are encrypted at rest and bound to their key name; key names (hashed by the SDK) and locks pass through. */
export class SealedStore implements ACEStore {
  constructor(readonly inner: ACEStore, readonly ring: KeyRing) {}
  async read(key: string): Promise<Uint8Array | null> {
    const raw = await this.inner.read(key);
    return raw === null ? null : this.ring.open('state', raw, key);
  }
  write(key: string, value: Uint8Array): Promise<void> { return this.inner.write(key, this.ring.seal('state', value, key)); }
  delete(key: string): Promise<void> { return this.inner.delete(key); }
  list(prefix: string): Promise<string[]> { return this.inner.list(prefix); }
  lock(name: string, opts?: { timeoutMs?: number }): Promise<() => Promise<void>> { return this.inner.lock(name, opts); }
}

