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
import { nameKey, type EntityType, type GraphEntity } from '../spec/model.js';

export type NamedEntity = { id: string; type: EntityType; name: string; name_key: string; status: 'suggested' | 'accepted' };

/** How much of a document's text is searched for a name, and how many documents are. */
const TEXT_MAX = 100_000;
const DOCUMENTS_MAX = 50;

/** A name as `text` spells it, or null when it is not in there as whole words. */
export function spelledIn(text: string, name: string, key: string): string | null {
  const flat = text.replace(/\s+/g, ' ');
  if (!key || !` ${nameKey('Person', flat)} `.includes(` ${key} `)) return null;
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

export function entityNames(ctx: OperationContext, readable: (fileId: string) => Promise<boolean>) {
  let hidden: Promise<HiddenFolder[]> | undefined;
  const open = reader(ctx);
  const known = new Map<string, Promise<string | null>>();
  const texts = new Map<string, string>();
  const textOf = (blob: string) => {
    let text = texts.get(blob);
    if (text === undefined) {
      text = ctx.sql.query<{ text: string }>('SELECT substr(body, 1, ?) AS text FROM _substrat_search__attachment_text WHERE attachment_id = ?', [TEXT_MAX, blob])[0]?.text ?? '';
      texts.set(blob, text);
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
    const rows = ctx.sql.query<{ file_id: string; path: string; blob_ref: string | null; quote: string | null; ingest_time: string; status: string }>(
      `SELECT c.file_id, d.path, v.blob_ref, c.quote, c.ingest_time, c.status
        FROM graph_claims c JOIN drive_files f ON f.id = c.file_id JOIN drive_folders d ON d.id = f.folder_id
          LEFT JOIN drive_file_versions v ON v.id = c.version_id
        WHERE (c.subject_type = 'entity' AND c.subject_id = ?) OR c.object_entity_id = ? ORDER BY c.ingest_time DESC, c.id`, [about, about]);
    // Read or typed together with the entity itself, so this document is where the name is from: also
    // one since put in the trash, or whose statement was rejected. Two documents read in the same
    // instant cannot be told apart, so a hidden one there settles nothing.
    const origin = rows.filter((c) => c.ingest_time === first);
    if (!origin.some((c) => isHidden(away, c.path))) for (const c of origin) if (await open(fileRef(c.file_id))) return row.name;
    const documents = new Set<string>();
    for (const c of rows) {
      if (c.status === 'rejected' || !(await readable(c.file_id))) continue;
      const quoted = c.quote && spelledIn(c.quote, row.name, row.name_key);
      if (quoted) return quoted;
      if (c.blob_ref && documents.size < DOCUMENTS_MAX) documents.add(c.blob_ref);
    }
    for (const blob of documents) {
      const written = spelledIn(textOf(blob), row.name, row.name_key);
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

  const entityOf = async (row: NamedEntity): Promise<GraphEntity> => ({ id: row.id, type: row.type, name: await nameOf(row), status: row.status });
  return { readableName, shownName, nameOf, entityOf };
}
