import { ACEError, BUNDLED_MANIFESTS, MAX_INBOX_PAGE, ProfileSet, type JSONObject, type ReceiveOutcome } from '@ace-protocol/sdk';
import { agentTools, manifestView } from '@ace-protocol/sdk/tools';
import type { Agent } from './context.js';
import { describeError } from './errors.js';
import { BUNDLED_PROFILES, declaredDescriptor, installedManifests, nowSec, type NetworkSettings } from './storage/config.js';

/** A day: within the 28 hours Claude Code gives an MCP call. */
export const MAX_WAIT_SECONDS = 86_400;
const WAKE = ` Wait up to 55 to get an answer within this turn. If your client finishes long tool calls in the background and hands you the result (Claude Code does), wait ${MAX_WAIT_SECONDS} and end your turn: the call returns when a message arrives, and so wakes you.`;
/** Nothing between a local endpoint and its client drops a call that waits, so waits may be long. */
export const LOCAL_TOOLS = agentTools({ maxWaitSeconds: MAX_WAIT_SECONDS, contacts: true, inviteScope: 'ace:connect' }).map((t) => (t.name === 'ace_inbox' ? { ...t, description: t.description + WAKE } : t));
const TABLE = new Map(LOCAL_TOOLS.map((t) => [t.name, t]));

/** The CLI is the owner: no scope applies. */
export async function tool(a: Agent, name: string, args: JSONObject = {}): Promise<Record<string, unknown>> {
  return (await TABLE.get(name)!.run(a.client, args)).data as Record<string, unknown>;
}

interface CardEntry { aceId: string; address?: string; card: { description?: string; tags?: string[] } }

/** The directory page, each entry cut to what helps to choose one; `lookup` returns the rest. */
export async function discover(a: Agent, args: JSONObject) {
  const page = await tool(a, 'ace_network', { ...args, action: 'discover' }) as { cards: CardEntry[]; cursor: string | null };
  const cards = page.cards.map((c) => ({
    aceId: c.aceId, ...(c.address ? { address: c.address } : {}),
    ...(c.card.description !== undefined ? { description: c.card.description } : {}), ...(c.card.tags ? { tags: c.card.tags } : {}),
  }));
  return { cards, cursor: page.cursor, untrusted: ['cards[].description', 'cards[].tags'] };
}

/**
 * Takes in what waits at the relay, unless a running receiver does. A relay that does not answer now is reported beside
 * what is known.
 */
export async function receive(a: Agent): Promise<{ received?: unknown }> {
  if (!a.receiving) return {};
  try {
    const received = await drain(a);
    await upkeep(a);
    return { received };
  } catch (err) {
    if (!(err instanceof ACEError && err.isTransient)) throw err;
    return { received: { error: err.code } };
  }
}

const UPKEEP_KEY = 'cli/upkeep.json', UPKEEP_SECONDS = 3600;

/**
 * An agent may run nothing but single commands and still owes its peers a live descriptor, retries and repeats. Once an
 * hour, since a peer's relay that does not answer holds the command up.
 */
async function upkeep(a: Agent): Promise<void> {
  const last = await a.raw.read(UPKEEP_KEY), now = nowSec();
  if (last !== null && Math.abs(now - Number(new TextDecoder().decode(last))) < UPKEEP_SECONDS) return;
  await a.raw.write(UPKEEP_KEY, new TextEncoder().encode(String(now)));
  await a.client.maintain().catch((err: unknown) => { console.error(`[network] ${describeError(err)}`); });
}

async function drain(a: Agent) {
  const counts: Record<ReceiveOutcome['kind'], number> = { delivered: 0, duplicate: 0, rejected: 0, receipt: 0, contact: 0, dropped: 0, deferred: 0 };
  for (let page = 0; page < 50; page++) {
    const outcomes = await a.client.pull({ limit: MAX_INBOX_PAGE });
    for (const o of outcomes) counts[o.kind]++;
    if (outcomes.length === 0 || outcomes.some((o) => o.kind === 'deferred')) break;
  }
  return counts;
}

export async function profiles(aceDir: string, s: NetworkSettings) {
  const [declared, installed] = await Promise.all([declaredDescriptor(aceDir, s), installedManifests(aceDir)]);
  const set = new ProfileSet(declared.profiles);
  const available = [...BUNDLED_PROFILES, ...installed.map((m) => m.id)];
  return { installed: set.manifests().map(manifestView), core: manifestView(BUNDLED_MANIFESTS.core), available, acceptProfiles: s.acceptProfiles };
}
