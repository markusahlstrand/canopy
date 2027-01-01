import type { Context, Env, MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { DirectorySql } from './space-creation.js';

/**
 * How a person's assistants reach their inbox: not at all, to read it, or to read it and put things in
 * order. One choice per person, made in the app and never by an assistant. Canopy's own AI and the app
 * itself are not asked about it.
 */
export const inboxAccess = z.enum(['off', 'read', 'act']);
export type InboxAccessLevel = z.infer<typeof inboxAccess>;
export const DEFAULT_INBOX_ACCESS: InboxAccessLevel = 'read';

/** What `read` opens. */
export const INBOX_READS: readonly string[] = [
  'drive/message-sources', 'drive/list-message-threads', 'drive/get-message-thread', 'drive/search-messages', 'drive/relevant-threads', 'drive/relevance-weights',
];
/** What `act` opens as well: done and put away (and back), and what is shown more or less of. All can be undone. */
export const INBOX_ACTS: readonly string[] = ['drive/put-away-message-thread', 'drive/vote-message-thread', 'drive/set-relevance-weight'];
/** What no assistant does, in whatever space: what a source brought in would be gone for good. */
export const APP_ONLY: readonly string[] = ['drive/remove-message-source'];

const WHERE = 'in Canopy, under Settings → Connections';

/** Refuse what stays with the person whatever they chose. */
export function refuseAppOnly(operation: string): void {
  if (APP_ONLY.includes(operation)) throw new HTTPException(403, { message: `Disconnecting a source and erasing what it brought in is done by the person ${WHERE}.` });
}

/**
 * Refuse a tool an assistant may not use in an inbox. Refused is the rule: only what a level names is
 * open, so an operation nobody thought of here is closed.
 */
export function assertInboxTool(operation: string | undefined, level: InboxAccessLevel): void {
  if (level !== 'read' && level !== 'act') throw new HTTPException(403, { message: `The inbox is closed to assistants. The person can change that ${WHERE}.` });
  if (operation !== undefined && INBOX_READS.includes(operation)) return;
  if (operation !== undefined && INBOX_ACTS.includes(operation)) {
    if (level === 'act') return;
    throw new HTTPException(403, { message: `Assistants may read the inbox but not change anything in it. The person can change that ${WHERE}.` });
  }
  throw new HTTPException(403, { message: 'This does not work in an inbox. An assistant can read its conversations there, and put them away if the person allows it.' });
}

/** A person's choice, kept by the install beside their inbox's address. Nobody who never chose has a row. */
export function readInboxAccess(sql: DirectorySql, subject: string): InboxAccessLevel {
  const [row] = [...table(sql).exec('SELECT access FROM canopy_inbox_assistants WHERE subject = ?', subject)];
  if (!row) return DEFAULT_INBOX_ACCESS;
  // One this version does not know may have been made stricter: closed until it is chosen again.
  return inboxAccess.safeParse(row.access).data ?? 'off';
}
export function writeInboxAccess(sql: DirectorySql, subject: string, access: InboxAccessLevel): void {
  table(sql).exec('INSERT OR REPLACE INTO canopy_inbox_assistants (subject, access) VALUES (?, ?)', subject, access);
}
function table(sql: DirectorySql): DirectorySql {
  sql.exec('CREATE TABLE IF NOT EXISTS canopy_inbox_assistants (subject TEXT PRIMARY KEY, access TEXT NOT NULL)');
  return sql;
}

/**
 * Keep the choice true beyond `/api/mcp`. The token an assistant holds signs in on the app's other routes
 * too (`calledByAssistant`), so there it reaches neither an inbox nor the routes that find, connect and
 * disconnect one, the choice itself among them. `/api/mcp` decides for each tool and is left alone.
 */
export function keepFromTokens<E extends Env>(deps: { byToken: (c: Context<E>) => Promise<boolean>; intoInbox: (c: Context<E>) => Promise<boolean> }): MiddlewareHandler<E> {
  return async (c, next) => {
    if (c.req.header('authorization') && c.req.path !== '/api/mcp' && await deps.byToken(c) && (c.req.path.startsWith('/api/messages/') || await deps.intoInbox(c))) {
      throw new HTTPException(403, { message: `Assistants reach the inbox only through /api/mcp. What they may do there is chosen ${WHERE}.` });
    }
    await next();
  };
}
