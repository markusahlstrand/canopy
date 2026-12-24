import type { Context, Env, Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { principalId, type Coverage } from '@substrat-run/contracts';

export type Member = {
  principal: string;
  name: string | null;
  email: string | null;
  /** The strongest role held for the whole space. Null: only what is shared with them. */
  role: string | null;
  you: boolean;
  /** The one who owns the space, whom nobody can change or remove. */
  ownerOfRecord: boolean;
  /** Whether whoever asked may change this person's role, or remove them. */
  canChange: boolean;
};
export type MembersOf = {
  asking: string;
  owner: string | null;
  /** Every role held at the space, one row each. */
  holders: () => Promise<{ principal: string; roleKey: string }[]>;
  /** Who can sign in to the space, and how many logins each has. */
  bindings: () => Promise<{ principal: string; logins: number; email: string | null }[]>;
  /** What the people who have opened the space are called. */
  people: () => Promise<{ principal: string; name: string | null; email: string | null }[]>;
  /** The roles whoever asked may give. */
  offered: () => Promise<string[]>;
  /** Moves a person from one role to another at once, or gives one to somebody who holds none. */
  change: (principal: string, from: string | null, to: string) => Promise<Coverage>;
};
const OWNER = 'owner';
/** Strongest first. A role this does not know comes last, under its own name. */
const ORDER = [OWNER, 'editor', 'viewer', 'member'];
const strength = (role: string) => (ORDER.includes(role) ? ORDER.indexOf(role) : ORDER.length);
const strongest = (roles: string[]) => [...roles].sort((a, b) => strength(a) - strength(b))[0] ?? null;

/**
 * Who is in a space and at what role, and changing that role.
 *
 * The roster is the kernel's role table joined to the logins the directory has bound: unlike the list
 * of people seen, it has everyone who can get in. Somebody invited who has not arrived holds a role
 * already but has no login, and is the invitation list's to show.
 *
 * The rules are those of removal (`member-removal-route.ts`): never yourself, never the owner of
 * record, and another owner only by the owner of record. The kernel bounds the rest: nobody gives or
 * takes a role that carries more than they have.
 */
export function mountMembers<E extends Env>(app: Hono<E>, resolve: (c: Context<E>) => Promise<MembersOf>) {
  const roster = async ({ asking, owner, ...from }: MembersOf): Promise<Member[]> => {
    const [holders, bindings, people] = await Promise.all([from.holders(), from.bindings(), from.people()]);
    return bindings
      .filter((one) => one.logins > 0)
      .map(({ principal, email }) => {
        const role = strongest(holders.filter((h) => h.principal === principal).map((h) => h.roleKey));
        const seen = people.find((p) => p.principal === principal);
        return {
          principal,
          name: seen?.name ?? null,
          email: seen?.email ?? email,
          role,
          you: principal === asking,
          ownerOfRecord: principal === owner,
          canChange: principal !== asking && principal !== owner && (role !== OWNER || asking === owner),
        };
      })
      .sort((a, b) => Number(b.ownerOfRecord) - Number(a.ownerOfRecord) || Number(b.you) - Number(a.you) || (a.name ?? a.email ?? a.principal).localeCompare(b.name ?? b.email ?? b.principal));
  };

  app.get('/api/members', async (c) => {
    const from = await resolve(c);
    const [members, roles] = await Promise.all([roster(from), from.offered()]);
    return c.json({ members, roles });
  });

  app.put('/api/members/:principal', async (c) => {
    const target = c.req.param('principal');
    if (!principalId.safeParse(target).success) throw new HTTPException(400, { message: 'Invalid principal.' });
    const body = (await c.req.json().catch(() => null)) as { role?: unknown } | null;
    const role = body?.role;
    const from = await resolve(c);
    if (typeof role !== 'string' || !(await from.offered()).includes(role)) throw new HTTPException(400, { message: 'Choose one of the roles offered.' });
    if (target === from.asking) throw new HTTPException(400, { message: 'You cannot change your own role.' });
    if (target === from.owner) throw new HTTPException(403, { message: 'The owner of the space keeps that role. Use the platform’s ownership transfer.' });
    const member = (await roster(from)).find((one) => one.principal === target);
    if (!member) throw new HTTPException(404, { message: 'This person is no longer in the space.' });
    if (!member.canChange) throw new HTTPException(403, { message: 'Only the one who owns the space can change another owner.' });

    // Each move is one step for the kernel, so nobody is left without a role on the way. A person
    // may hold more than one, from before roles could be changed: all of them end in the new one.
    const held = (await from.holders()).filter((h) => h.principal === target && h.roleKey !== role).map((h) => h.roleKey);
    const moves = held.length ? held : member.role === role ? [] : [null];
    for (const old of moves) {
      const bound = await from.change(target, old, role);
      if (!bound.covered) throw new HTTPException(403, { message: 'You cannot give or take a role that allows more than your own.' });
    }
    return c.json((await roster(from)).find((one) => one.principal === target) ?? { ...member, role });
  });
}
