import { expect, it } from 'vitest';
import { Hono } from 'hono';
import { mountMembers } from './members-route';

const id = (n: number) => '01J0000000000000000000000' + n;
const [owner, coowner, editor, viewer, guest, invited] = [1, 2, 3, 4, 5, 6].map(id) as [string, string, string, string, string, string];

function space(asking = owner, covered = true) {
  const roles = new Set([owner + ' owner', coowner + ' owner', editor + ' editor', editor + ' member', viewer + ' viewer', invited + ' viewer']);
  const moves: string[] = [];
  const app = new Hono();
  mountMembers(app, async () => ({
    asking,
    owner,
    holders: async () => [...roles].map((r) => ({ principal: r.split(' ')[0]!, roleKey: r.split(' ')[1]! })),
    bindings: async () => [owner, coowner, editor, viewer, guest].map((principal) => ({ principal, logins: 1, email: null })).concat({ principal: invited, logins: 0, email: null }),
    people: async () => [{ principal: editor, name: 'Elin', email: 'elin@example.test' }],
    offered: async () => ['viewer', 'editor'],
    change: async (principal, from, to) => {
      moves.push(`${principal} ${from} ${to}`);
      if (!covered) return { covered, missing: [] } as never;
      if (from) roles.delete(principal + ' ' + from);
      roles.add(principal + ' ' + to);
      return { covered: true, missing: [] };
    },
  }));
  const put = (principal: string, role: unknown) =>
    app.request('/api/members/' + principal, { method: 'PUT', body: JSON.stringify({ role }), headers: { 'content-type': 'application/json' } });
  return { app, put, moves, roles };
}

it('lists who can get in with the strongest role, and leaves out who has not arrived', async () => {
  const { members, roles } = (await (await space().app.request('/api/members')).json()) as { members: { principal: string; role: string | null; canChange: boolean; name: string | null }[]; roles: string[] };
  expect(roles).toEqual(['viewer', 'editor']);
  expect(Object.fromEntries(members.map((m) => [m.principal, [m.role, m.canChange]]))).toEqual({
    [owner]: ['owner', false], [coowner]: ['owner', true], [editor]: ['editor', true], [viewer]: ['viewer', true], [guest]: [null, true],
  });
  expect(members[0]!.principal).toBe(owner);
  expect(members.find((m) => m.principal === editor)!.name).toBe('Elin');
});
it('moves every role held to the new one, and gives one to who has none', async () => {
  const one = space();
  expect(await (await one.put(editor, 'viewer')).json()).toMatchObject({ principal: editor, role: 'viewer' });
  expect(one.moves).toEqual([`${editor} editor viewer`, `${editor} member viewer`]);
  expect([...one.roles].filter((r) => r.startsWith(editor))).toEqual([editor + ' viewer']);
  await one.put(guest, 'editor');
  expect(one.moves.at(-1)).toBe(`${guest} null editor`);
  const before = one.moves.length;
  expect((await one.put(viewer, 'viewer')).status).toBe(200);
  expect(one.moves).toHaveLength(before);
});
it('refuses yourself, the owner, another owner unless you own the space, and a role not offered', async () => {
  const mine = space();
  expect((await mine.put(owner, 'viewer')).status).toBe(400);
  expect((await mine.put(viewer, 'owner')).status).toBe(400);
  expect((await mine.put(viewer, undefined)).status).toBe(400);
  expect((await mine.put('nobody', 'viewer')).status).toBe(400);
  expect((await mine.put(invited, 'editor')).status).toBe(404);
  expect(mine.moves).toEqual([]);
  expect((await mine.put(coowner, 'viewer')).status).toBe(200);
  const theirs = space(coowner);
  expect((await theirs.put(owner, 'viewer')).status).toBe(403);
  expect((await theirs.put(coowner, 'viewer')).status).toBe(400);
  expect(theirs.moves).toEqual([]);
});
it('says so when the kernel holds the change to be more than one may give', async () => {
  expect((await space(owner, false).put(viewer, 'editor')).status).toBe(403);
});
