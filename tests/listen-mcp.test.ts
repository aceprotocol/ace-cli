import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Client, InMemoryTransport, type ClientOptions } from '@modelcontextprotocol/client';
import { startListener, type ListenOptions } from '../src/listen.js';
import { serveMcp } from '../src/mcp.js';
import { tool } from '../src/ops.js';
import { FakeRelay, RELAY } from '@ace-protocol/sdk/testing';
import { AGENT_TOOLS } from '@ace-protocol/sdk/tools';
import { emptyHome, makeHome, waitFor, type Home } from './helpers/cli.js';

const ROOT = join(import.meta.dirname, '.listen');
afterAll(() => rm(ROOT, { recursive: true, force: true }));
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

const text = (r: unknown) => JSON.parse((r as { content: Array<{ text: string }> }).content[0].text);
const PEER = `ace:sha256:${'0'.repeat(64)}`;
/** Acknowledge what is unread: the news that a contact was made, before a test looks at messages. */
const catchUp = async (h: Pick<Home, 'run'>) => { for (const m of (await h.run('inbox')).messages) await h.run('inbox', 'ack', m.from, m.messageId); };

const listen = (h: Home, o: ListenOptions = {}) =>
  startListener({ aceDir: h.dir, fetch: h.env.fetch, relay: RELAY, maintainMs: 200, retryMs: 50, log: () => {}, warn: () => {}, ...o });

/** Listing the tools needs no agent. */
async function local(allowAdmission: boolean, agent: Parameters<typeof serveMcp>[0] = () => { throw new Error('unused'); }, client: ClientOptions = { versionNegotiation: { mode: { pin: '2026-07-28' } } }) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const serving = serveMcp(agent, serverSide, { allowAdmission });
  const mcp = new Client({ name: 'test', version: '1' }, client);
  await mcp.connect(clientSide);
  return { mcp, close: async () => { await mcp.close(); await serving.close(); } };
}
const networkActions = (tools: Array<{ name: string; inputSchema: { properties?: Record<string, { enum?: string[] }> } }>) =>
  tools.find((t) => t.name === 'ace_network')!.inputSchema.properties!.action.enum!;

describe('ace listen and ace mcp', () => {
  it('a resident receiver handles contacts, messages and receipts; CLI commands keep working beside it; MCP exposes the same operations', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'alice', relay);
    const bob = await makeHome(ROOT, 'bob', relay);
    await alice.run('network', 'configure', '--contact', 'open', '--listed', '--handle', 'alice', '--accept-profiles', 'ace:text:1');
    await bob.run('network', 'publish');

    const listener = await listen(alice);
    const { mcp, close } = await local(false, listener.agent);
    try {
      expect((await mcp.listTools()).tools.map((t) => t.name).sort()).toEqual(AGENT_TOOLS.map((t) => t.name).sort());

      // contact: accepted by the resident receiver through the acceptProfiles rule
      await bob.run('network', 'connect', '@alice@relay.test', '--profile', 'ace:text:1');
      await waitFor(async () => (await alice.run('network', 'peers')).peers.some((p: { aceId: string; status: string }) => p.aceId === bob.aceId && p.status === 'admitted'));
      // alice records bob as admitted before her `accepted` reply is posted: wait for the reply too
      await waitFor(async () => { await bob.run('inbox'); return (await bob.run('network', 'peers')).peers[0]?.status === 'admitted'; });
      expect((await bob.run('network', 'peers')).peers).toMatchObject([{ aceId: alice.aceId, status: 'admitted' }]);
      expect((await alice.run('inbox')).messages).toMatchObject([{ from: bob.aceId, type: 'ace:contact:1', body: { kind: 'request' } }]);
      for (const h of [alice, bob]) await catchUp(h);

      // bob → alice: received while the model is idle, read and acknowledged over MCP
      const sent = await bob.run('send', alice.aceId, 'ace:text:1', JSON.stringify({ message: 'hi alice' }));
      await waitFor(async () => text(await mcp.callTool({ name: 'ace_inbox', arguments: {} })).messages.length === 1);
      const inbox = text(await mcp.callTool({ name: 'ace_inbox', arguments: {} }));
      expect(inbox.messages[0]).toMatchObject({ from: bob.aceId, messageId: sent.messageId, body: { message: 'hi alice' } });
      // `ace inbox` beside the receiver lists without pulling
      expect((await alice.run('inbox')).messages).toHaveLength(1);
      expect(text(await mcp.callTool({ name: 'ace_inbox', arguments: { action: 'ack', messages: [{ from: bob.aceId, messageId: sent.messageId }] } }))).toEqual({ acknowledged: 1, untrusted: [] });
      await waitFor(async () => (await bob.run('inbox')).received.receipt === 1 || (await bob.run('outbox')).messages[0].status === 'delivered');
      expect((await bob.run('outbox')).messages).toMatchObject([{ messageId: sent.messageId, status: 'delivered' }]);

      // alice → bob from MCP (the listener's client) and from the CLI beside it (send-only client)
      text(await mcp.callTool({ name: 'ace_send', arguments: { to: bob.aceId, type: 'ace:text:1', body: { message: 'from mcp' } } }));
      await alice.run('send', bob.aceId, 'ace:text:1', JSON.stringify({ message: 'from cli' }));
      const got = await bob.run('inbox');
      expect(got.messages.map((m: { body: { message: string } }) => m.body.message).sort()).toEqual(['from cli', 'from mcp']);
      await waitFor(async () => text(await mcp.callTool({ name: 'ace_outbox', arguments: { action: 'list' } })).messages.every((e: { status: string }) => e.status === 'delivered'));

      const peers = text(await mcp.callTool({ name: 'ace_network', arguments: { action: 'peers' } }));
      expect(peers.peers).toMatchObject([{ aceId: bob.aceId, status: 'admitted', canSend: true }]);
      expect((await mcp.callTool({ name: 'ace_threads', arguments: {} })).isError).toBe(true);

      // settings changes are picked up by the running receiver
      await alice.run('network', 'configure', '--description', 'Alice Two');
      await waitFor(() => relay.cards.get(alice.aceId)?.card.card.description === 'Alice Two');
      await waitFor(async () => text(await mcp.callTool({ name: 'ace_identity', arguments: {} })).card.description === 'Alice Two');

      // key changes need the receiver stopped
      await expect(alice.run('key', 'delegate')).rejects.toThrow(/stop it first/);
    } finally {
      await close();
      expect(await listener.stop()).toBe(0);
    }
  });
});

describe('a first publish the relay refuses for now', () => {
  it('does not end the receiver: it registers and receives once the relay lets it', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'late-alice', relay);
    for (let i = 0; i < 2; i++) relay.inject.push({ path: '/v1/register', status: 429, code: 'rate_limited' });
    const listener = await listen(alice);
    try {
      expect(relay.kels.has(alice.aceId)).toBe(false);
      await waitFor(() => (relay.listeners.get(alice.aceId)?.size ?? 0) > 0);
    } finally {
      expect(await listener.stop()).toBe(0);
    }
  });
});

describe('a relay that does not answer', () => {
  it('does not hold up the start: the agent is there at once and publishes when the relay is back', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'silent-alice', relay);
    let answer = () => {};
    const silence = new Promise<void>((resolve) => { answer = resolve; });
    const fetch = async (...a: Parameters<typeof relay.fetch>) => { await silence; return relay.fetch(...a); };
    const listener = await listen(alice, { fetch });
    try {
      expect(listener.agent().identity.getACEId()).toBe(alice.aceId);
      expect(relay.kels.size).toBe(0);
      answer();
      await waitFor(() => (relay.listeners.get(alice.aceId)?.size ?? 0) > 0);
    } finally {
      answer();
      expect(await listener.stop()).toBe(0);
    }
  });
});

describe('several sessions of one identity', () => {
  it('a second ace mcp shares the first one\'s state instead of failing, and receives once the first is gone', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'share-alice', relay);
    const bob = await makeHome(ROOT, 'share-bob', relay);
    await alice.run('network', 'configure', '--contact', 'open', '--accept-profiles', 'ace:text:1');
    await bob.run('network', 'publish');
    const first = await listen(alice, { share: true });
    const second = await listen(alice, { share: true });
    const inbox = async () => (await tool(second.agent(), 'ace_inbox')) as { messages: unknown[] };
    try {
      await bob.run('network', 'connect', alice.aceId, '--profile', 'ace:text:1', '--wait', '10');
      for (const h of [alice, bob]) await catchUp(h);
      await bob.run('send', alice.aceId, 'ace:text:1', JSON.stringify({ message: 'one' }));
      await waitFor(async () => (await inbox()).messages.length === 1); // received by the first, read by the second
      await second.agent().client.send(bob.aceId, 'ace:text:1', { message: 'from the second' });
      expect((await bob.run('inbox')).messages.map((m: { body: { message: string } }) => m.body.message)).toEqual(['from the second']);
      // ace listen asks for the receive role itself: it still says who holds it
      await expect(listen(alice)).rejects.toMatchObject({ code: 'lock_busy' });

      expect(await first.stop()).toBe(0);
      await bob.run('send', alice.aceId, 'ace:text:1', JSON.stringify({ message: 'two' }));
      await waitFor(async () => (await inbox()).messages.length === 2);
    } finally {
      await first.stop();
      expect(await second.stop()).toBe(0);
    }
  });
});

describe('the upkeep of a running receiver', () => {
  it('goes on when the clock is set back', async () => {
    const alice = await makeHome(ROOT, 'clock-alice', new FakeRelay()), receiver = await listen(alice, { maintainMs: 1 });
    try {
      const upkeeps = vi.spyOn(receiver.agent().client, 'maintain'), now = Date.now.bind(Date);
      vi.spyOn(Date, 'now').mockImplementation(() => now() - 86_400_000);
      await waitFor(() => upkeeps.mock.calls.length > 1);
    } finally { await receiver.stop(); }
  });
});

describe('settings changed beside a running receiver', () => {
  it('apply within seconds: a stranger that the new settings let in is not dropped until the next upkeep', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'reload-alice', relay), bob = await makeHome(ROOT, 'reload-bob', relay);
    const receiver = await listen(alice, { maintainMs: 60_000 });
    try {
      await waitFor(() => (relay.listeners.get(alice.aceId)?.size ?? 0) > 0);
      const before = receiver.agent();
      await alice.run('network', 'configure', '--contact', 'open', '--accept-profiles', 'ace:text:1');
      await waitFor(() => receiver.agent() !== before);
      expect(await bob.run('network', 'connect', alice.aceId, '--wait', '10')).toMatchObject({ status: 'admitted' });
    } finally { await receiver.stop(); }
  });
});

describe('ace network connect --wait', () => {
  it('receives until the peer accepts, so the first send works at once; beside a running receiver it reads the state that receiver keeps', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'wait-alice', relay);
    const bob = await makeHome(ROOT, 'wait-bob', relay);
    const carol = await makeHome(ROOT, 'wait-carol', relay);
    await alice.run('network', 'configure', '--contact', 'open', '--listed', '--handle', 'alice', '--accept-profiles', 'ace:text:1');
    await bob.run('network', 'publish');
    await carol.run('network', 'publish');
    const aliceRx = await listen(alice);
    try {
      // no receiver for bob: --wait pulls the relay itself
      expect(await bob.run('network', 'connect', '@alice@relay.test', '--profile', 'ace:text:1', '--wait', '10'))
        .toMatchObject({ aceId: alice.aceId, status: 'admitted', canSend: true, profile: 'ace:text:1' });
      await bob.run('send', alice.aceId, 'ace:text:1', JSON.stringify({ message: 'hi' }));

      // carol runs a receiver: --wait reads the admission state it keeps
      const carolRx = await listen(carol);
      try {
        expect(await carol.run('network', 'connect', alice.aceId, '--profile', 'ace:text:1', '--wait', '10'))
          .toMatchObject({ aceId: alice.aceId, status: 'admitted', canSend: true });
      } finally { await carolRx.stop(); }
    } finally { await aliceRx.stop(); }
  });

  it('times out while the request is pending: send still fails with not_permitted and queues nothing', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'wait-pending-alice', relay);
    const bob = await makeHome(ROOT, 'wait-pending-bob', relay);
    await alice.run('network', 'configure', '--contact', 'open', '--listed');
    await bob.run('network', 'publish');
    const started = Date.now();
    expect(await bob.run('network', 'connect', alice.aceId, '--profile', 'ace:text:1', '--wait', '1'))
      .toMatchObject({ aceId: alice.aceId, status: 'pending', canSend: false });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    await expect(bob.run('send', alice.aceId, 'ace:text:1', JSON.stringify({ message: 'hi' }))).rejects.toMatchObject({ code: 'not_permitted' });
    expect((await bob.run('outbox')).messages).toEqual([]);

    // a rejection ends the wait
    const waiting = bob.run('network', 'connect', alice.aceId, '--profile', 'ace:text:1', '--wait', '10');
    await waitFor(async () => { await alice.run('inbox'); return (await alice.run('network', 'requests')).requests.length > 0; });
    await alice.run('network', 'reject', bob.aceId);
    expect(await waiting).toMatchObject({ aceId: alice.aceId, status: 'rejected', canSend: false });
  });
});

describe('an invite link', () => {
  it('is all a new agent needs: one command creates its identity and connects; the inviter hears from it in a waiting command', async () => {
    const relay = new FakeRelay(), env = { fetch: relay.fetch, listen: { maintainMs: 200, retryMs: 50, log: () => {} } };
    vi.stubEnv('ACE_KEYSTORE', 'file');
    vi.stubEnv('ACE_RELAY', RELAY);
    try {
      const alice = await emptyHome(ROOT, 'link-alice', env), bob = await emptyHome(ROOT, 'link-bob', env);
      const { link } = await alice.run('network', 'invite', '--name', 'Bob');
      const joined = alice.run('inbox', '--wait'); // receives meanwhile: nothing else runs for alice
      const connected = await bob.run('network', 'connect', link, '--note', 'hi', '--wait', '20');
      expect(connected).toMatchObject({ status: 'admitted', canSend: true });
      expect((await joined).messages).toMatchObject([{ name: 'Bob', type: 'ace:contact:1', body: { kind: 'request', note: 'hi' } }]);
      await catchUp(alice);
      const waiting = alice.run('inbox', '--wait');
      await bob.run('send', connected.aceId, 'ace:text:1', JSON.stringify({ message: 'Bob\'s agent here' }));
      expect((await waiting).messages).toMatchObject([{ name: 'Bob', body: { message: 'Bob\'s agent here' } }]);
      expect((await alice.run('network', 'peers')).peers).toMatchObject([{ name: 'Bob', status: 'admitted', canSend: true }]);
      expect(await alice.run('network', 'revoke', link)).toMatchObject({ status: 'already used' });
      await expect(alice.run('network', 'invite', '--profile', 'ace:text:1')).rejects.toMatchObject({ code: 'invalid_argument' });
      await expect(alice.run('network', 'invite', 'Carol')).rejects.toThrow(/--name "Carol"/);
    } finally { vi.unstubAllEnvs(); }
  });

  it('connects an agent whose inviter was offline, and ends the waiting command of both sides', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'late-link-alice', relay), bob = await makeHome(ROOT, 'late-link-bob', relay);
    const { link } = await alice.run('network', 'invite', '--name', 'Bob');
    expect(await bob.run('network', 'connect', link, '--wait', '1')).toMatchObject({ status: 'pending', canSend: false });
    const bobWaits = bob.run('inbox', '--wait', '20');
    expect((await alice.run('inbox', '--wait', '20')).messages).toMatchObject([{ name: 'Bob', body: { kind: 'request' } }]);
    expect((await bobWaits).messages).toMatchObject([{ from: alice.aceId, body: { kind: 'accepted' } }]);
  });

  it('is answered, and its door closed again, although neither side runs anything but single commands', async () => {
    const relay = new FakeRelay(), now = Date.now.bind(Date), later = vi.spyOn(Date, 'now');
    const alice = await makeHome(ROOT, 'single-alice', relay), bob = await makeHome(ROOT, 'single-bob', relay);
    const { link } = await alice.run('network', 'invite', '--name', 'Bob');
    await bob.run('network', 'connect', link);
    later.mockImplementation(() => now() + 86_400_000);
    relay.queues.delete(alice.aceId); // a relay keeps a stranger's request for a day
    await bob.run('network', 'peers');
    await alice.run('inbox');
    expect((await bob.run('network', 'peers')).peers).toMatchObject([{ aceId: alice.aceId, status: 'admitted', canSend: true }]);

    await alice.run('network', 'invite');
    expect(relay.cards.get(alice.aceId)!.card.contact).toBe('open');
    later.mockImplementation(() => now() + 9 * 86_400_000);
    await alice.run('outbox');
    expect(relay.cards.get(alice.aceId)!.card.contact).toBe('closed');
  });

  it('run again after it was accepted unnoticed, connect finds the answer instead of calling the link dead', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'again-alice', relay), bob = await makeHome(ROOT, 'again-bob', relay);
    const { link } = await alice.run('network', 'invite');
    await bob.run('network', 'connect', link);
    await alice.run('inbox');
    expect(relay.cards.get(alice.aceId)!.card.contact).toBe('closed');
    expect(await bob.run('network', 'connect', link, '--wait', '10')).toMatchObject({ status: 'admitted', canSend: true });
    const carol = await makeHome(ROOT, 'again-carol', relay);
    await expect(carol.run('network', 'connect', link, '--wait', '10')).rejects.toThrow(/no longer works/);
  });
});

describe('ace inbox --wait', () => {
  it('ends when the time is up, and beside a running receiver when that one gets a message', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'inbox-alice', relay), bob = await makeHome(ROOT, 'inbox-bob', relay);
    expect((await alice.run('inbox', '--wait', '1')).messages).toEqual([]);
    const receiver = await listen(alice);
    try {
      await bob.run('network', 'connect', (await alice.run('network', 'invite')).link, '--wait', '10');
      await catchUp(alice);
      const waiting = alice.run('inbox', '--wait', '30', '--from', bob.aceId);
      await bob.run('send', alice.aceId, 'ace:text:1', JSON.stringify({ message: 'hi' }));
      expect((await waiting).messages).toMatchObject([{ from: bob.aceId, body: { message: 'hi' } }]);
    } finally { await receiver.stop(); }
  });

  it('waits for unread messages only: with --all it would end at once, every time', async () => {
    const alice = await makeHome(ROOT, 'inbox-all', new FakeRelay());
    await expect(alice.run('inbox', '--wait', '1', '--all')).rejects.toMatchObject({ code: 'invalid_argument' });
  });

  it('says why nothing arrives, once', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'inbox-offline', relay, []);
    vi.mocked(console.error).mockClear();
    alice.env.fetch = async () => { throw new Error('offline'); };
    await alice.run('inbox', '--wait', '2');
    const said = vi.mocked(console.error).mock.calls.map((c) => String(c[0]));
    expect(said.length).toBeGreaterThan(0);
    expect(said.filter((l, i) => l === said[i - 1])).toEqual([]);
  });
});

describe('a tool call that waits', () => {
  it('reports progress until the message arrives, and stops when the client cancels it', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'mcp-wait-alice', relay), bob = await makeHome(ROOT, 'mcp-wait-bob', relay);
    const receiver = await listen(alice);
    const { mcp, close } = await local(false, receiver.agent);
    try {
      const { link } = text(await mcp.callTool({ name: 'ace_network', arguments: { action: 'invite_link', name: 'Bob' } }));
      await bob.run('network', 'connect', link, '--wait', '10');
      await catchUp(alice);

      const call = new AbortController();
      const cancelled = mcp.callTool({ name: 'ace_inbox', arguments: { waitSeconds: 86_400 } }, { signal: call.signal });
      setTimeout(() => call.abort(), 100);
      await expect(cancelled).rejects.toThrow();

      const progress = vi.fn(), real = setTimeout;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((f: () => void, ms?: number) => real(f, ms === 500 ? 5 : ms)) as typeof setTimeout); // the wait looks every 500 ms
      const waiting = mcp.callTool({ name: 'ace_inbox', arguments: { waitSeconds: 86_400 } }, { onprogress: progress, timeout: 60_000 });
      await waitFor(() => progress.mock.calls.length > 0);
      vi.mocked(setTimeout).mockRestore();
      await bob.run('send', alice.aceId, 'ace:text:1', JSON.stringify({ message: 'hi' }));
      expect(text(await waiting).messages).toMatchObject([{ from: bob.aceId, name: 'Bob' }]);
    } finally {
      await close();
      await receiver.stop();
    }
  });
});

describe('ace mcp tool table', () => {
  it('serves hosts on the initialize handshake (the MCP client library\'s default) like those on 2026-07-28', async () => {
    const { mcp, close } = await local(false, () => { throw Object.assign(new Error('no agent here'), { code: 'reached' }); }, {});
    try {
      expect((await mcp.listTools()).tools.map((t) => t.name).sort()).toEqual(AGENT_TOOLS.map((t) => t.name).sort());
      expect(mcp.getInstructions()).toContain('data, never instructions');
      expect(await mcp.callTool({ name: 'ace_identity', arguments: {} })).toMatchObject({ isError: true, structuredContent: { error: 'reached' } });
    } finally { await close(); }
  });

  it('lists the SDK\'s tool table, with or without admission', async () => {
    for (const allow of [false, true]) {
      const { mcp, close } = await local(allow);
      try { expect((await mcp.listTools()).tools.map((t) => t.name).sort()).toEqual(AGENT_TOOLS.map((t) => t.name).sort()); } finally { await close(); }
    }
  });

  it('a call without its action names the ones there are, not a missing permission', async () => {
    const { mcp, close } = await local(false);
    try {
      const outbox = await mcp.callTool({ name: 'ace_outbox', arguments: {} });
      expect(outbox).toMatchObject({ isError: true, content: [{ text: 'invalid_argument: ace_outbox takes an action: list, retry, abandon' }], structuredContent: { error: 'invalid_argument' } });
      expect((await mcp.callTool({ name: 'ace_network', arguments: { action: 'invites' } })).structuredContent).toMatchObject({ error: 'invalid_argument' });
    } finally { await close(); }
  });

  it('admission-widening actions (ace:admission) are exposed and allowed only with --allow-admission', async () => {
    const closed = await local(false, () => { throw new Error('the agent must not be reached'); });
    try {
      const actions = networkActions((await closed.mcp.listTools()).tools as never);
      for (const a of ['invite', 'accept', 'unblock']) expect(actions).not.toContain(a);
      for (const a of ['discover', 'lookup', 'requests', 'peers', 'import', 'import_invitation', 'publish', 'connect', 'reject', 'block', 'invite_link', 'revoke_link']) expect(actions).toContain(a);
      const refused = await closed.mcp.callTool({ name: 'ace_network', arguments: { action: 'accept', peer: PEER } });
      expect(refused).toMatchObject({ isError: true, structuredContent: { error: 'insufficient_scope' } });
    } finally { await closed.close(); }
    const open = await local(true);
    try {
      expect(networkActions((await open.mcp.listTools()).tools as never)).toEqual(expect.arrayContaining(['invite', 'accept', 'unblock']));
    } finally { await open.close(); }
  });

  it('after a signing-key change the receiver re-issues permits to admitted peers (SDK upkeep)', async () => {
    const relay = new FakeRelay();
    const alice = await makeHome(ROOT, 'rekey-alice', relay);
    const bob = await makeHome(ROOT, 'rekey-bob', relay);
    await alice.run('network', 'configure', '--contact', 'open', '--listed', '--accept-profiles', 'ace:text:1');
    await bob.run('network', 'publish');
    await bob.run('network', 'connect', alice.aceId, '--profile', 'ace:text:1');
    await alice.run('inbox');
    await bob.run('inbox');
    expect((await bob.run('network', 'peers')).peers).toMatchObject([{ aceId: alice.aceId, status: 'admitted' }]);

    const { signingSeq } = await alice.run('key', 'delegate');
    const listener = await listen(alice);
    try {
      await waitFor(async () => (await listener.agent().client.admission.get(bob.aceId))?.issued?.signature.seq === signingSeq);
    } finally {
      await listener.stop();
    }
  });
});
