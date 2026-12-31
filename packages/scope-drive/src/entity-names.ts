/**
 * What an entity in Memory is called, for one reader.
 *
 * An entity keeps one name: the first a document gave it, or one a person typed. A second
 * document can name it another way and still be about it, matched by a VAT id or an email. So
 * someone who sees the entity through the second document would be told what the first one calls
 * it, and the first may be in a folder only the space's owners see (#514).
 *
 * The table does not say where a name was read. This works it out instead: a name is the
 * reader's when a person wrote it on a contact card, when the entity was made from a document
 * they can read or before any hidden document was there, or when a document they can read about
 * the entity has the name in its text (then shown as that document spells it).
 * Otherwise the entity is told of without a name. For a reader nothing is hidden from, the name
 * is simply the name.
 */
import type { OperationContext } from '@substrat-run/kernel';
import { fileRef, filesOutside, hiddenFolders, isHidden, reader, type HiddenFolder } from './access.js';
import { sealedSql } from '../spec/sealed.js';
import { nameKey, type EntityType, type GraphEntity } from '../spec/model.js';

export type NamedEntity = { id: string; type: EntityType; name: string; name_key: string; status: 'suggested' | 'accepted' };

/** How much of a document's text is searched for a name, and how many documents are. */
const TEXT_MAX = 100_000;
const DOCUMENTS_MAX = 50;
/** How many of the newest statements about an entity are looked through for its name. */
const CLAIMS_MAX = 500;

/** The words of a text as names are compared, worked out once per text (`spelledIn`). */
export const textKey = (text: string) => ` ${nameKey('Person', text.replace(/\s+/g, ' '))} `;

/** A name as `text` spells it, or null when it is not in there as whole words. `keyed`: its `textKey`, when known. */
export function spelledIn(text: string, name: string, key: string, keyed?: string): string | null {
  const flat = text.replace(/\s+/g, ' ');
  if (!key || !(keyed ?? textKey(text)).includes(` ${key} `)) return null;
  const letter = /[\p{L}\p{N}\p{M}]/u;
  for (let at = flat.indexOf(name); at >= 0; at = flat.indexOf(name, at + 1)) {
    if (!letter.test(flat[at - 1] ?? '') && !letter.test(flat[at + name.length] ?? '')) return name;
  }
  // The same name in another case, with other accents or another legal form: the document's own.
  const words = [...flat.matchAll(/[\p{L}\p{N}\p{M}.]+/gu)].map((m) => ({ at: m.index, end: m.index + m[0].length, key: nameKey('Person', m[0]) }));
  const most = key.split(' ').length + 3;
  for (const [i, first] of words.entries()) {
    if (!first.key || !key.startsWith(first.key)) continue;
    for (let n = Math.min(most, words.length - i); n > 0; n--) {
      const found = flat.slice(first.at, words[i + n - 1]!.end);
      if (nameKey('Person', found) === key || nameKey('Organization', found) === key) return found.replace(/([^.\s]{2,})\.$/, '$1');
    }
  }
  return key;
}

/**
 * `place`: the names as a document's own place may know them, not the caller (`awayFrom`): the folders
 * hidden are those it does not see into, and `readable` says which files it does.
 */
export function entityNames(ctx: OperationContext, readable: (fileId: string) => Promise<boolean>, place?: { away: readonly HiddenFolder[] }) {
  let hidden: Promise<readonly HiddenFolder[]> | undefined = place && Promise.resolve(place.away);
  const caller = reader(ctx);
  const open = (fileId: string) => (place ? readable(fileId) : caller(fileRef(fileId)));
  const known = new Map<string, Promise<string | null>>();
  // A text and its words as names are compared, read and worked out once for all the entities asked about.
  const texts = new Map<string, { text: string; key: string }>();
  const textOf = (blob: string) => {
    let text = texts.get(blob);
    if (text === undefined) {
      const body = ctx.sql.query<{ text: string }>('SELECT substr(body, 1, ?) AS text FROM _substrat_search__attachment_text WHERE attachment_id = ?', [TEXT_MAX, blob])[0]?.text ?? '';
      texts.set(blob, text = { text: body, key: textKey(body) });
    }
    return text;
  };

  /** When the first file hidden from the caller had content: nothing hidden can have named what is older. */
  let since: string | null | undefined;
  const hiddenSince = (away: readonly HiddenFolder[]) => {
    if (since === undefined) {
      const seen = filesOutside(away, 'v.file_id');
      since = ctx.sql.query<{ at: string | null }>(`SELECT min(v.created_at) AS at FROM drive_file_versions v WHERE NOT (${seen.sql})`, seen.params)[0]?.at ?? null;
    }
    return since;
  };

  /**
   * That no hidden document speaks of the entity now proves nothing: one may have named it and been
   * read again since. So a name is told only for something that shows it is the caller's to know.
   */
  async function find(row: NamedEntity, about: string): Promise<string | null> {
    const away = await (hidden ??= hiddenFolders(ctx));
    if (!away.length) return row.name;
    // What a person wrote on a card is the space's.
    if (ctx.sql.query('SELECT 1 FROM drive_contacts WHERE id = ? AND name = ?', [about, row.name]).length) return row.name;
    const first = ctx.sql.query<{ at: string }>('SELECT created_at AS at FROM graph_entities WHERE id = ?', [row.id])[0]?.at;
    const from = hiddenSince(away);
    if (first && (from === null || first < from)) return row.name;
    type Said = { file_id: string; path: string; blob_ref: string | null; quote: string | null; ingest_time: string; status: string };
    const said = (where: string, params: string[], limit = '') => ctx.sql.query<Said>(
      `SELECT c.file_id, d.path, CASE WHEN ${sealedSql('f.name', 'v.mime')} THEN NULL ELSE v.blob_ref END AS blob_ref, c.quote, c.ingest_time, c.status
        FROM graph_claims c JOIN drive_files f ON f.id = c.file_id JOIN drive_folders d ON d.id = f.folder_id
          LEFT JOIN drive_file_versions v ON v.id = c.version_id
        WHERE ((c.subject_type = 'entity' AND c.subject_id = ?) OR c.object_entity_id = ?)${where} ORDER BY c.ingest_time DESC, c.id${limit}`, [about, about, ...params]);
    // Only the newest are looked through: one with many statements is named by one of them, or by a card.
    const rows = said('', [], ` LIMIT ${CLAIMS_MAX}`);
    // Read or typed together with the entity itself, so this document is where the name is from: also
    // one since put in the trash, or whose statement was rejected. Two documents read in the same
    // instant cannot be told apart, so a hidden one there settles nothing.
    const origin = first ? said(' AND c.ingest_time = ?', [first]) : [];
    if (!origin.some((c) => isHidden(away, c.path))) for (const c of origin) if (await open(c.file_id)) return row.name;
    const documents = new Set<string>();
    for (const c of rows) {
      if (c.status === 'rejected' || !(await readable(c.file_id))) continue;
      const quoted = c.quote && spelledIn(c.quote, row.name, row.name_key);
      if (quoted) return quoted;
      if (c.blob_ref && documents.size < DOCUMENTS_MAX) documents.add(c.blob_ref);
    }
    for (const blob of documents) {
      const { text, key } = textOf(blob);
      const written = spelledIn(text, row.name, row.name_key, key);
      if (written) return written;
    }
    return null;
  }

  /** The entity's name as the reader may be told it, or null. `about`: the entity kept, for a merged one's name. */
  function readableName(row: NamedEntity, about = row.id): Promise<string | null> {
    const key = `${row.id}|${about}`;
    let name = known.get(key);
    if (!name) known.set(key, name = find(row, about));
    return name;
  }

  /** The name it is shown by: its own, else one it was merged from, or null when neither may be told. */
  async function shownName(row: NamedEntity): Promise<string | null> {
    const own = await readableName(row);
    if (own !== null) return own;
    for (const alias of ctx.sql.query<NamedEntity>('SELECT * FROM graph_entities WHERE merged_into = ? ORDER BY created_at, id', [row.id])) {
      const name = await readableName(alias, row.id);
      if (name !== null) return name;
    }
    return null;
  }

  /** What to call it: the name it is shown by, else what kind of thing it is. */
  const nameOf = async (row: NamedEntity): Promise<string> => await shownName(row) ?? `Unnamed ${row.type.toLowerCase()}`;

  /**
   * Accepted once a person made it real: a card, or a statement accepted about it. For a reader with
   * something hidden, only a card or a statement in a file they may see counts, so what an owner
   * accepted in a hidden file does not turn something they see into "accepted" for them either.
   */
  const statuses = new Map<string, Promise<NamedEntity['status']>>();
  async function realFor(row: NamedEntity): Promise<NamedEntity['status']> {
    const away = await (hidden ??= hiddenFolders(ctx));
    if (row.status !== 'accepted' || !away.length) return row.status;
    const seen = filesOutside(away, 'c.file_id');
    const ids = 'SELECT ? UNION SELECT id FROM graph_entities WHERE merged_into = ?';
    return ctx.sql.query(
      `SELECT 1 FROM drive_contacts WHERE id IN (${ids}) UNION ALL SELECT 1 FROM graph_claims c
        WHERE (c.status = 'accepted' OR (c.status = 'superseded' AND c.decided_by LIKE 'earlier:%'))
          AND ((c.subject_type = 'entity' AND c.subject_id IN (${ids})) OR c.object_entity_id IN (${ids})) AND ${seen.sql} LIMIT 1`,
      [row.id, row.id, row.id, row.id, row.id, row.id, ...seen.params]).length ? 'accepted' : 'suggested';
  }
  const statusOf = (row: NamedEntity) => {
    let status = statuses.get(row.id);
    if (!status) statuses.set(row.id, status = realFor(row));
    return status;
  };

  const entityOf = async (row: NamedEntity): Promise<GraphEntity> => ({ id: row.id, type: row.type, name: await nameOf(row), status: await statusOf(row) });
  return { readableName, shownName, nameOf, statusOf, entityOf };
}
