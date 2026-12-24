import { ACEError, RECEIVE_LOCK, type ReceiveOutcome } from '@ace-protocol/sdk';
import { setTimeout as sleep } from 'node:timers/promises';
import { aceDirOf, openAgent, openReceiving, type Agent, type CommonOptions } from './context.js';
import { describeError, safeText } from './errors.js';
import { agentFingerprint } from './storage/config.js';

export interface ListenOptions extends CommonOptions {
  log?: (line: string) => void;
  warn?: (line: string) => void;
  /** Default 60 s. */
  maintainMs?: number;
  /** Pause after back-pressure or a failure. Default 30 s. */
  retryMs?: number;
  /** Beside a running receiver, share its state instead of failing `lock_busy`. */
  share?: boolean;
}

export interface Listener {
  /** The live agent: another one after a reload. */
  agent(): Agent;
  /** Resolves to the exit code. */
  stop(): Promise<number>;
  done: Promise<number>;
}

/** How often a process looks for changed keys or settings, and a sharing one for its chance to take over. */
const POLL_MS = 2_000;

/** Milliseconds since it was made, whether the clock is set back or the computer sleeps meanwhile. */
function stopwatch(): () => number {
  const wall = Date.now(), steady = performance.now();
  return () => Math.max(Date.now() - wall, performance.now() - steady);
}

const pause = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }).catch(() => undefined);

/**
 * The resident receiver: follows the relay and runs the SDK upkeep beside it. It opens the agent again when its keys or
 * settings change, and outlives every failure: a refusal ends once the relay, the clock or the settings are put right.
 * One process receives per identity; with `share`, a further one works on the state that process keeps and takes over
 * once it is gone.
 */
export async function startListener(o: ListenOptions = {}): Promise<Listener> {
  const log = o.log ?? ((l: string) => console.error(l));
  const warn = o.warn ?? ((l: string) => console.error(l));
  const aceDir = aceDirOf(o);
  const stopped = new AbortController();

  const report = (out: ReceiveOutcome) => {
    switch (out.kind) {
      case 'delivered': log(`[inbox] ${safeText(out.message.type)} from ${out.message.from} (${out.message.messageId})`); break;
      case 'receipt': log(`[receipt] ${out.body.outcome}${out.body.code ? `:${out.body.code}` : ''} for ${out.body.messageId}`); break;
      case 'contact': log(`[contact] ${out.event.body.kind} for ${safeText(out.event.body.profile)} from ${out.event.from}`); break;
      case 'rejected': warn(`[inbox] rejected ${out.messageId} from ${out.from}: ${describeError(out.error)}`); break;
      case 'dropped': case 'deferred': warn(`[inbox] ${out.kind}: ${describeError(out.error)}`); break;
      default: break;
    }
  };

  const open = async () => {
    const fingerprint = await agentFingerprint(aceDir);
    const a = await (o.share ? openReceiving(o) : openAgent(o, 'receive'));
    log(a.receiving
      ? `Listening as ${a.identity.getACEId()} on ${a.client.relay.baseUrl}`
      : `Another process receives for ${a.identity.getACEId()}: sharing its messages and contacts`);
    return { a, fingerprint };
  };
  let gen = await open();
  const changed = async () => await agentFingerprint(aceDir) !== gen.fingerprint;

  const receive = async (): Promise<void> => {
    const reload = new AbortController(), over = AbortSignal.any([reload.signal, stopped.signal]);
    const upkeep = (async () => {
      for (let since: (() => number) | undefined; !over.aborted; await pause(POLL_MS, over)) {
        try {
          // Soon, not at the next upkeep: until then this process drops what the new settings let in.
          if (await changed()) return reload.abort();
          if (since !== undefined && since() < (o.maintainMs ?? 60_000)) continue;
          since = stopwatch();
          await gen.a.client.maintain();
        } catch (err) { warn(`[network] ${describeError(err)}`); }
      }
    })();
    while (!over.aborted) {
      try {
        for await (const out of gen.a.client.follow({ signal: over })) report(out);
      } catch (err) { if (!over.aborted) warn(`[listen] ${describeError(err)}`); }
      await pause(o.retryMs ?? 30_000, over); // a failure, or back-pressure: the message stays on the relay
    }
    await upkeep;
  };

  /** Leave receiving to the other process until it is gone, or keys or settings change. */
  const share = async (): Promise<void> => {
    let busy = true;
    while (busy && !await changed()) {
      await pause(POLL_MS, stopped.signal);
      if (stopped.signal.aborted) return;
      busy = await gen.a.raw.lock(RECEIVE_LOCK, { timeoutMs: 0 })
        .then((release) => release().then(() => false), (err: unknown) => err instanceof ACEError && err.code === 'lock_busy');
    }
  };

  const run = async (): Promise<number> => {
    while (!stopped.signal.aborted) {
      try { await (gen.a.receiving ? receive() : share()); } catch (err) { warn(`[listen] ${describeError(err)}`); }
      await gen.a.close(); // releases the receive lock for the agent opened next
      while (!stopped.signal.aborted) {
        try { gen = await open(); break; } catch (err) {
          warn(`[listen] ${describeError(err)}`);
          await pause(o.retryMs ?? 30_000, stopped.signal);
        }
      }
    }
    return 0;
  };

  const done = run().finally(() => gen.a.close());
  return { agent: () => gen.a, stop: async () => { stopped.abort(); return done; }, done };
}

/** Runs `fn`, which waits for something to arrive, beside a receiver. Each new receiver failure is reported once. */
export async function whileReceiving<T>(o: ListenOptions, fn: (a: Agent) => Promise<T>): Promise<T> {
  let last = '';
  const warn = (line: string) => { if (line !== last) console.error(last = line); };
  const listener = await startListener({ warn, ...o, log: () => {}, share: true });
  try { return await fn(listener.agent()); } finally { await listener.stop(); }
}

export async function runListen(o: ListenOptions = {}): Promise<number> {
  const listener = await startListener(o);
  const stop = () => { void listener.stop(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return listener.done;
}
