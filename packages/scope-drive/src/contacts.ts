/**
 * A space's contacts (`spec/contacts.ts` for the shapes, migration 0039 for the tables).
 *
 * Rules that keep an address book and a knowledge graph naming one person one way:
 *
 *  - **Space-wide.** Like tasks: reading the space reads its contacts, writing it writes them. A
 *    folder share reaches neither.
 *  - **The card is the record.** The JSContact card is stored whole; the list's name, order and
 *    search are read from it on every write. An edit rewrites only the properties it was sent.
 *  - **A contact is a graph entity.** Its id is the id of a `Person` or `Organization` in the
 *    space's graph, made `accepted` (a person said so). A new contact takes the id of the entity
 *    the documents already know it as — named by `entityId`, else matched by one of its emails,
 *    else by its name, the same order identity resolution trusts — so what was read before the
 *    card existed is already about it. One known only from documents the caller may not see is
 *    left alone, and the contact gets an id of its own: joining it would say it exists. From then on a document naming one of its emails, or its
 *    name, lands on it (`src/graph.ts`).
 *  - **Renamed, still found.** A contact renamed leaves its old name behind as an alias of the
 *    entity, the way a merge does, so a document still using the old name finds the contact.
 *  - **Removed is not forgotten by the graph.** Removing a contact removes the card; the entity
 *    and what documents say about it stay, and making the contact again brings it back on them.
 *  - **No silent crossing.** Every change names the `revision` it read.
 */
import { substratError, type HandlerInput, type HandlerOutput } from '@substrat-run/contracts';
import { assertAllowed, ulid, type OperationContext, type OperationHandler } from '@substrat-run/kernel';
import { driveCheck, filesOutside, hiddenFolders } from './access.js';
import { entityNames, type NamedEntity } from './entity-names.js';
import { DRIVE_PERM } from './manifest.js';
import { canonicalEntity, entityVisible, readability } from './graph.js';
import {
  cardName, contactEmailKeys, contactEntityType, nameKey, projectCard, searchFold, writeCard,
  type Card, type Contact, type ContactKind, type driveOperations, type EntityType,
} from '../spec/model.js';

type ContactRow = {
  id: string; kind: ContactKind; name: string; sort_key: string; search_text: string; card: string;
  created_at: string; created_by: string; updated_at: string; updated_by: string; revision: number; deleted_at: string | null;
};

const LIST_LIMIT = 500;

const web = globalThis as unknown as { crypto: { randomUUID(): string } };

const contactOf = (r: ContactRow): Contact => {
  const card = JSON.parse(r.card) as Card;
  return {
    id: r.id, ...projectCard(card), kind: r.kind, card,
    createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, updatedBy: r.updated_by, revision: r.revision,
  };
};

/** Whether `id` is the id of a contact of the space (and so an entity a person keeps a card for). */
export function isLiveContact(ctx: OperationContext, id: string): boolean {
  return ctx.sql.query('SELECT 1 FROM drive_contacts WHERE id = ? AND deleted_at IS NULL', [id]).length > 0;
}

/** The live contact one of these normalised emails belongs to, of a kind that can be this entity type. */
export function contactByEmail(ctx: OperationContext, emails: readonly string[], type: EntityType): string | undefined {
  if (!emails.length) return undefined;
  const kind = type === 'Organization' ? 'org' : type === 'Person' ? 'individual' : null;
  if (!kind) return undefined;
  return ctx.sql.query<{ id: string }>(
    `SELECT c.id FROM drive_contact_emails k JOIN drive_contacts c ON c.id = k.contact_id
      WHERE k.email IN (${emails.map(() => '?').join(', ')}) AND c.kind = ? AND c.deleted_at IS NULL
      ORDER BY c.created_at, c.id LIMIT 1`,
    [...emails, kind],
  )[0]?.id;
}

function liveContact(ctx: OperationContext, id: string): ContactRow {
  const row = ctx.sql.query<ContactRow>('SELECT * FROM drive_contacts WHERE id = ? AND deleted_at IS NULL', [id])[0];
  if (!row) throw substratError('not_found', `contact not found: ${id}`);
  return row;
}

/** What a list finds a contact by: every name it goes by, and how to reach it. */
function searchText(contact: ReturnType<typeof projectCard>): string {
  return searchFold([
    contact.name, contact.givenName, contact.surname, contact.organization, contact.title,
    ...contact.emails.map((e) => e.address),
    ...contact.phones.flatMap((p) => [p.number, p.number.replace(/[^\d+]/g, '')]),
  ].filter(Boolean).join(' '));
}

/** The name a card goes by, refused when it has none: a contact nobody can be called is not one. */
function requireName(card: Card, kind: ContactKind): { name: string; key: string } {
  const name = cardName(card).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const key = name ? nameKey(contactEntityType(kind), name) : '';
  if (!key) throw substratError('validation_failed', kind === 'org' ? 'an organisation needs a name' : 'a contact needs a name');
  return { name, key };
}

/**
 * The graph entity `id` is, made to read as the contact: accepted, under the contact's name. A
 * name it had before stays as an alias pointing at it — a row merged into it, as a merge leaves —
 * so the next document using the old name still lands here.
 */
function holdEntity(ctx: OperationContext, id: string, type: EntityType, name: string, key: string): void {
  const now = ctx.now();
  const row = ctx.sql.query<{ name: string; name_key: string }>('SELECT name, name_key FROM graph_entities WHERE id = ?', [id])[0];
  if (!row) {
    ctx.sql.exec(`INSERT INTO graph_entities (id, type, name, name_key, status, merged_into, created_at, created_by)
      VALUES (?, ?, ?, ?, 'accepted', NULL, ?, ?)`, [id, type, name, key, now, ctx.principal]);
    return;
  }
  if (row.name_key !== key) {
    const aliased = ctx.sql.query('SELECT 1 FROM graph_entities WHERE type = ? AND name_key = ? AND merged_into = ?', [type, row.name_key, id]).length > 0;
    if (!aliased) {
      ctx.sql.exec(`INSERT INTO graph_entities (id, type, name, name_key, status, merged_into, created_at, created_by)
        VALUES (?, ?, ?, ?, 'accepted', ?, ?, ?)`, [ulid(), type, row.name, row.name_key, id, now, ctx.principal]);
    }
  }
  ctx.sql.exec("UPDATE graph_entities SET name = ?, name_key = ?, status = 'accepted' WHERE id = ?", [name, key, id]);
}

/**
 * The id a new contact takes: the entity named, else one the documents know by one of its
 * emails, else by its name — never one that already is a contact — else a new one.
 */
async function entityFor(ctx: OperationContext, type: EntityType, key: string, emails: readonly string[], entityId: string | undefined): Promise<string> {
  // One Memory hides (`drive/remove-graph-entity`) is not brought back by a card nobody tied to it.
  const removed = (id: string) => ctx.sql.query('SELECT 1 FROM graph_removals WHERE entity_id = ?', [id]).length > 0;
  const free = (id: string | undefined) => (id && !isLiveContact(ctx, id) && !removed(id) ? id : undefined);
  const readable = readability(ctx);
  const names = entityNames(ctx, readable);
  if (entityId) {
    const entity = canonicalEntity(ctx, entityId);
    // Named by id, it must be one the caller can see in Memory: an id is not a way to learn one exists.
    if (!entity || removed(entity.id) || !(isLiveContact(ctx, entity.id) || await entityVisible(ctx, readable, entity.id))) {
      throw substratError('not_found', `entity not found: ${entityId}`);
    }
    if (entity.type !== type) {
      throw substratError('validation_failed', `“${await names.nameOf(entity)}” is a ${entity.type === 'Organization' ? 'organisation' : entity.type.toLowerCase()}: make a contact of that kind`);
    }
    if (isLiveContact(ctx, entity.id)) throw substratError('conflict', `“${await names.nameOf(entity)}” is already a contact`);
    return entity.id;
  }
  const away = filesOutside(await hiddenFolders(ctx), 'c.file_id');
  if (emails.length) {
    const byEmail = ctx.sql.query<{ id: string }>(
      `SELECT DISTINCT e.id FROM graph_claims c JOIN graph_entities e ON e.id = c.subject_id
        WHERE c.subject_type = 'entity' AND c.predicate = 'email' AND c.object_value IN (${emails.map(() => '?').join(', ')})
          AND c.status IN ('suggested', 'accepted') AND e.type = ? AND e.merged_into IS NULL AND ${away.sql}
        ORDER BY e.status = 'accepted' DESC, e.created_at, e.id`,
      [...emails, type, ...away.params],
    );
    for (const row of byEmail) { const id = free(row.id); if (id) return id; }
  }
  const named = ctx.sql.query<NamedEntity>(
    `SELECT * FROM graph_entities WHERE type = ? AND name_key = ? ORDER BY merged_into IS NULL DESC, status = 'accepted' DESC, created_at, id`,
    [type, key],
  );
  for (const row of named) {
    const id = free(canonicalEntity(ctx, row.id)?.id);
    if (id && await names.readableName(row, id) !== null) return id;
  }
  return ulid();
}

function writeEmails(ctx: OperationContext, id: string, emails: readonly string[]): void {
  ctx.sql.exec('DELETE FROM drive_contact_emails WHERE contact_id = ?', [id]);
  for (const email of emails) ctx.sql.exec('INSERT INTO drive_contact_emails (contact_id, email) VALUES (?, ?)', [id, email]);
}

type Ops = typeof driveOperations;
type ContactOp = 'drive/list-contacts' | 'drive/get-contact' | 'drive/create-contact' | 'drive/update-contact' | 'drive/delete-contact';

export const contactHandlers = {
  'drive/list-contacts': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    // The input already refuses more than MAX_CONTACT_QUERY_WORDS words; none is dropped here.
    const words = searchFold(input.query ?? '').split(' ').filter(Boolean);
    const like = (w: string) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = ctx.sql.query<ContactRow>(
      `SELECT * FROM drive_contacts WHERE deleted_at IS NULL ${words.map(() => "AND search_text LIKE ? ESCAPE '\\'").join(' ')}
        ORDER BY sort_key, id LIMIT ?`,
      [...words.map(like), input.limit ?? LIST_LIMIT],
    );
    return { contacts: rows.map(contactOf), canWrite: (await driveCheck(ctx, DRIVE_PERM.write)).allowed };
  },

  'drive/get-contact': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.read));
    const row = liveContact(ctx, input.contactId);
    // The documents that name them, counted only through files the caller can read.
    const readable = readability(ctx);
    const files = ctx.sql.query<{ file_id: string }>(
      `SELECT DISTINCT file_id FROM graph_claims WHERE ((subject_type = 'entity' AND subject_id = ?) OR object_entity_id = ?)
        AND status IN ('suggested', 'accepted')`, [row.id, row.id],
    );
    let documents = 0;
    for (const f of files) if (await readable(f.file_id)) documents++;
    return { ...contactOf(row), documents };
  },

  'drive/create-contact': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const now = ctx.now();
    const { kind, entityId, ...fields } = input;
    const card = writeCard({ uid: `urn:uuid:${web.crypto.randomUUID()}`, created: now }, kind, fields, now);
    const { name, key } = requireName(card, kind);
    const projected = projectCard(card);
    const emails = contactEmailKeys(projected.emails);
    const type = contactEntityType(kind);
    const id = await entityFor(ctx, type, key, emails, entityId);
    holdEntity(ctx, id, type, name, key);
    // A contact removed before comes back on its row: the id is the entity's, and the entity stayed.
    const removed = ctx.sql.query<{ revision: number }>('SELECT revision FROM drive_contacts WHERE id = ?', [id])[0];
    const row: ContactRow = {
      id, kind, name, sort_key: searchFold(name), search_text: searchText(projected), card: JSON.stringify(card),
      created_at: now, created_by: ctx.principal, updated_at: now, updated_by: ctx.principal,
      revision: removed ? removed.revision + 1 : 1, deleted_at: null,
    };
    ctx.sql.exec(
      `INSERT INTO drive_contacts (id, kind, name, sort_key, search_text, card, created_at, created_by, updated_at, updated_by, revision, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name, sort_key = excluded.sort_key, search_text = excluded.search_text,
         card = excluded.card, created_at = excluded.created_at, created_by = excluded.created_by, updated_at = excluded.updated_at,
         updated_by = excluded.updated_by, revision = excluded.revision, deleted_at = NULL`,
      [row.id, row.kind, row.name, row.sort_key, row.search_text, row.card, row.created_at, row.created_by, row.updated_at, row.updated_by, row.revision],
    );
    writeEmails(ctx, id, emails);
    return contactOf(row);
  },

  'drive/update-contact': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const before = liveContact(ctx, input.contactId);
    if (before.revision !== input.revision) throw substratError('conflict', 'this contact changed since it was read — read it again');
    const { contactId: _id, revision: _revision, ...fields } = input;
    const now = ctx.now();
    const card = writeCard(JSON.parse(before.card) as Card, before.kind, fields, now);
    const { name, key } = requireName(card, before.kind);
    const projected = projectCard(card);
    holdEntity(ctx, before.id, contactEntityType(before.kind), name, key);
    const row: ContactRow = {
      ...before, name, sort_key: searchFold(name), search_text: searchText(projected), card: JSON.stringify(card),
      updated_at: now, updated_by: ctx.principal, revision: before.revision + 1,
    };
    ctx.sql.exec(
      `UPDATE drive_contacts SET name = ?, sort_key = ?, search_text = ?, card = ?, updated_at = ?, updated_by = ?, revision = ?
        WHERE id = ? AND revision = ?`,
      [row.name, row.sort_key, row.search_text, row.card, row.updated_at, row.updated_by, row.revision, row.id, before.revision],
    );
    writeEmails(ctx, row.id, contactEmailKeys(projected.emails));
    return contactOf(row);
  },

  'drive/delete-contact': async (ctx, input) => {
    assertAllowed(await driveCheck(ctx, DRIVE_PERM.write));
    const row = liveContact(ctx, input.contactId);
    const now = ctx.now();
    ctx.sql.exec('UPDATE drive_contacts SET deleted_at = ?, updated_at = ?, updated_by = ?, revision = revision + 1 WHERE id = ?',
      [now, now, ctx.principal, row.id]);
    ctx.sql.exec('DELETE FROM drive_contact_emails WHERE contact_id = ?', [row.id]);
    return { ok: true as const };
  },
} satisfies {
  [K in ContactOp]: OperationHandler<HandlerInput<Ops[K]>, HandlerOutput<Ops[K]>>;
};
