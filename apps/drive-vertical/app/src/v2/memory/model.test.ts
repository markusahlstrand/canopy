import { onTestFinished, afterEach, expect, it, vi } from 'vitest';
import { Space } from '../data';
import { changes, reviewedClaims } from './model';

afterEach(() => vi.unstubAllGlobals());

function fixture(ids = ['claim']) {
  const node = (id: string) => ({
    kind: 'entity' as const,
    entity: { id, name: id, status: 'accepted' as const, type: 'Organization' as const },
  });
  const state = {
    subject: node('a'),
    object: node('b'),
    version: 'v1',
    replaces: ['A', 'B'],
    canonical: { keep: 'keep', source: 'source' },
    posts: [] as string[],
    offline: false,
    result: ids.map((id) => ({ id, status: 'accepted' })),
  };
  const claim = {
    subject: state.subject,
    object: state.object,
    id: 'claim',
    reviewToken: 'a'.repeat(64),
    versionId: 'v1',
    status: 'suggested',
    replaces: state.replaces,
  };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url, 'https://example.test').pathname;
    if (init.method === 'POST') {
      state.posts.push(path);
      if (state.posts.length === 1) return Response.json({ error: 'Try later' }, { status: 503 });
      if (state.offline) throw new TypeError('Failed to fetch');
      return Response.json({ changed: 1, claims: state.result });
    }
    if (path === '/api/files/doc')
      return Response.json({ file: { current_version_id: state.version }, canWrite: true });
    if (path === '/api/files/doc/graph')
      return Response.json({ claims: ids.map((id) => ({ ...claim, id, replaces: state.replaces })), canWrite: true });
    if (path.startsWith('/api/graph/entities/')) {
      const id = path.endsWith('/keep') ? state.canonical.keep : state.canonical.source;
      return Response.json({ entity: { id } });
    }
    throw new Error('Unexpected request ' + path);
  });
  const space = new Space({ name: 'Home', slug: 'home', current: true });
  const queue = changes(space);
  const send = async (kind: 'decision' | 'merge') => {
    const base = { id: 'queued', key: 'key', title: kind };
    if (kind === 'merge') await queue.send({ ...base, input: { entityId: 'keep', mergeIds: ['source'] } });
    else
      await queue.send({
        ...base,
        reviewed: reviewedClaims(ids.map((id) => ({ ...claim, id }))),
        input: { fileId: 'doc', claimIds: ids, decision: 'accept' },
      });
    const change = queue.pending.get('queued')!;
    expect(change.reason).toBe('Try later');
    return async () => {
      await queue.send(change);
      return queue.pending.get('queued');
    };
  };
  return { state, send, close: () => space.close() };
}
it('blocks retry after an upload even while fileGraph still suggests the previous version', async () => {
  const { state, send, close } = fixture();
  onTestFinished(close);
  const retry = await send('decision');
  state.version = 'v2';
  expect(await retry()).toMatchObject({ refusal: 409, reason: expect.stringMatching(/version changed/) });
  expect(state.posts).toHaveLength(1);
});
it('blocks retry when another decision changes the facts that would be superseded', async () => {
  const { state, send, close } = fixture();
  onTestFinished(close);
  const retry = await send('decision');
  state.replaces.splice(0, 1, 'C');
  expect(await retry()).toMatchObject({ refusal: 409, reason: expect.stringMatching(/facts changed/) });
  expect(state.posts).toHaveLength(1);
});
it('allows retry when the same replacement set is reordered', async () => {
  const { state, send, close } = fixture();
  onTestFinished(close);
  const retry = await send('decision');
  state.replaces.reverse();
  expect(await retry()).toBeUndefined();
  expect(state.posts).toHaveLength(2);
});
it.each(['source', 'keep'] as const)('requires confirmation again when the %s changed identity', async (id) => {
  const { state, send, close } = fixture();
  onTestFinished(close);
  const retry = await send('merge');
  state.canonical[id] = 'third';
  expect(await retry()).toMatchObject({ refusal: 409, reason: expect.stringMatching(/confirm the pair/) });
  expect(state.posts).toHaveLength(1);
});
it('clears a completed merge without replaying it', async () => {
  const { state, send, close } = fixture();
  onTestFinished(close);
  const retry = await send('merge');
  state.canonical.source = 'keep';
  expect(await retry()).toBeUndefined();
  expect(state.posts).toHaveLength(1);
});

it.each(['subject', 'object'] as const)(
  'blocks a decision retry when a merge rewrites the %s in place',
  async (side) => {
    const { state, send, close } = fixture();
    onTestFinished(close);
    state.replaces.length = 0;
    const retry = await send('decision');
    state[side].entity.id = 'c';
    expect(await retry()).toMatchObject({ refusal: 409, reason: expect.stringMatching(/statement changed/) });
    expect(state.posts).toHaveLength(1);
  },
);

it.each(['accepted', 'rejected'])(
  'checks the final status when a concurrent reviewer %s one selection',
  async (status) => {
    const { state, send, close } = fixture(['one', 'two']);
    onTestFinished(close);
    state.replaces.length = 0;
    const retry = await send('decision');
    state.result[0]!.status = status;
    const pending = await retry();
    if (status === 'accepted') expect(pending).toBeUndefined();
    else expect(pending?.refusal).toBe(409);
  },
);
it('clears an earlier refusal when retry gets no response', async () => {
  const { state, send, close } = fixture();
  onTestFinished(close);
  const retry = await send('decision');
  state.offline = true;
  const pending = await retry();
  expect(pending).toBeDefined();
  expect(pending?.reason).toBeUndefined();
});
