/**
 * The scope-local schema, hand-written for this slice.
 *
 * Substrat generates these from the model (`model-emit` → `migrations.generated.ts`,
 * with a journal and a `--check` gate against drift). That pipeline lives in the
 * platform repo and is worth adopting before this grows; until then the rule is
 * that these tables must match `spec/model.ts` exactly, because the kernel derives
 * its list indexes and its FTS triggers from the declaration, not from the DDL.
 *
 * Nothing here carries a space id. That absence is the conversion: in
 * `@canopy/store` every one of these tables has `tenant_id` as its first column
 * and every query filters on it. Here the scope is the space, so the column has
 * nothing to say.
 */
import type { SqlMigration } from '@substrat-run/kernel';

/** The root folder's id. Deterministic so a fresh scope has somewhere to write. */
export const ROOT_FOLDER_ID = 'root';

export const driveMigrations: SqlMigration[] = [
  {
    version: '0001',
    sql: `
      CREATE TABLE drive_folders (
        id TEXT PRIMARY KEY NOT NULL,
        -- The declared \`parents: ['folder']\` edge, as a constraint. Self-referencing,
        -- which the root row uses: SQLite checks a foreign key after the row lands, so
        -- a row that is its own parent inserts cleanly. Without it an orphan parent id
        -- is a permission walk that ends nowhere, discovered at check time.
        parent_id TEXT NOT NULL REFERENCES drive_folders(id),
        path TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        UNIQUE (path)
      );

      CREATE TABLE drive_files (
        id TEXT PRIMARY KEY NOT NULL,
        folder_id TEXT NOT NULL REFERENCES drive_folders(id),
        name TEXT NOT NULL,
        current_version_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        UNIQUE (folder_id, name)
      );

      CREATE TABLE drive_file_versions (
        id TEXT PRIMARY KEY NOT NULL,
        file_id TEXT NOT NULL REFERENCES drive_files(id),
        source TEXT NOT NULL,
        blob_ref TEXT,
        external_key TEXT,
        etag TEXT,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL
      );

      CREATE INDEX drive_file_versions_by_file ON drive_file_versions (file_id, id);

      -- Every scope has a root, created with the schema rather than by a first
      -- write: a folder is what a grant narrows onto, so the top of the tree has
      -- to exist before anyone can be given anything.
      INSERT INTO drive_folders (id, parent_id, path, name, created_at, created_by)
      VALUES ('${ROOT_FOLDER_ID}', '${ROOT_FOLDER_ID}', '', '', '1970-01-01T00:00:00.000Z', 'system');
    `,
  },
  {
    version: '0002',
    sql: `
      -- A file's extracted text, and the state of having tried (S9b, #56).
      --
      -- Separate from drive_files because the text is unbounded and the file row is
      -- the hot read, and because the kernel's FTS triggers are generated over a
      -- table's columns — what is indexed is this table, off the path of an
      -- ordinary listing.
      --
      -- ON DELETE CASCADE states the intent — text is not a record of anything once
      -- the file it describes is gone — but it does NOT currently enforce it, and
      -- saying so here is the point. SQLite leaves foreign keys off unless
      -- \`PRAGMA foreign_keys = ON\`, and the adapters set only
      -- \`defer_foreign_keys\` (ordering inside a transaction, not enforcement), so
      -- no cascade fires. It costs nothing and it is what a future enforcement
      -- switch would honour.
      --
      -- Nothing relies on it today because the drive has NO hard-delete path: a
      -- file is retired with \`deleted_at\`, and \`drive/search\` filters those out
      -- when it hydrates. Whoever adds one must delete the text row in the same
      -- operation rather than trusting this line — an orphan row would keep
      -- answering searches for a document nobody can open.
      CREATE TABLE drive_file_text (
        id TEXT PRIMARY KEY NOT NULL,
        -- UNIQUE, not just indexed: one row per file is the model, and enforcing it
        -- here is what makes the upsert in \`drive/record-text\` a fact rather than a
        -- convention two code paths have to agree on.
        file_id TEXT NOT NULL UNIQUE REFERENCES drive_files(id) ON DELETE CASCADE,
        version_id TEXT NOT NULL,
        status TEXT NOT NULL,
        -- Empty for every status but 'indexed'. NOT NULL so the FTS trigger always
        -- has a string to index rather than a NULL to special-case.
        text TEXT NOT NULL DEFAULT '',
        chars INTEGER NOT NULL DEFAULT 0,
        extracted_at TEXT NOT NULL,
        detail TEXT
      );

      -- The sweep a backfill needs: "which files have no text row, or a stale one".
      CREATE INDEX drive_file_text_by_status ON drive_file_text (status, file_id);
    `,
  },
  {
    version: '0003',
    sql: `
      -- Trash (#74). \`state\` is the FACT a read filters on; \`deleted_at\` is when it
      -- happened. Two columns for one event, and the split is deliberate: a
      -- kernel-composed page (K-41) filters by equality only, so "not trashed" has to
      -- be a value a caller can equal — \`deleted_at IS NULL\` is not expressible there,
      -- and rewriting the drive's hot listing as hand-composed SQL to get it would cost
      -- the declared sort vocabulary and the index the kernel builds behind it.
      --
      -- The invariant is therefore ours to hold, and only two operations write either
      -- column: state = 'trashed' if and only if deleted_at IS NOT NULL.
      ALTER TABLE drive_files ADD COLUMN state TEXT NOT NULL DEFAULT 'live';

      -- Existing rows are live by the default above; this makes any row that was
      -- already retired agree with it rather than sitting in a state no read expects.
      UPDATE drive_files SET state = 'trashed' WHERE deleted_at IS NOT NULL;
    `,
  },
  {
    version: '0004',
    sql: `
      -- Who is in this space (#79), as a name a person can recognise.
      --
      -- The kernel knows principals; a principal is a ULID. Sharing a folder means
      -- picking a PERSON, so something has to hold the difference between
      -- \`01JBQ…\` and "bjorn@example.com" — and nothing in the platform does: the
      -- identity directory maps a subject to a principal and stores no display
      -- identity, and the invite row that carried an email stops existing the moment
      -- it is accepted. So this is where an email goes to survive acceptance.
      --
      -- A PROJECTION, not a source of truth. Membership is the kernel's (a role at
      -- this node); this table only remembers what to call someone. A row here grants
      -- nothing, and a person missing from it is still a member — they are just
      -- someone this install has not seen sign in yet.
      --
      -- It is NOT wrong in the other direction: \`drive/forget-person\` deletes the row when
      -- somebody is removed from the space, along with every folder grant they held. That
      -- obligation was written here before anything could discharge it; this is the note
      -- saying it now is.
      --
      -- Written only by \`drive/record-person\`, which declares no HTTP route: the
      -- verified subject exists only in the worker, so the worker is the only caller
      -- that can assert who somebody is. Over a public route, a member could write
      -- another member's name and email onto their own row.
      CREATE TABLE drive_people (
        -- The principal this display identity belongs to. One row per person.
        principal TEXT PRIMARY KEY,
        -- Both nullable: an issuer need not release either claim, and a person with
        -- no name is shown by their email, or failing that not at all.
        email TEXT,
        name TEXT,
        -- When this install last saw them. Not a session record — a single timestamp
        -- that answers "is this a live member or someone from the first week".
        seen_at TEXT NOT NULL
      );

      -- The picker's order: people with a name or an address first, then by name.
      CREATE INDEX drive_people_by_name ON drive_people (name, email);

      -- Who a folder is shared with (#79), because the kernel cannot be asked.
      --
      -- \`ctx.grant\` enforces a share and there is NO read that enumerates grants —
      -- the platform's own console says so ("no enumeration; this view would be the
      -- only witness to grants it cannot read"). A share dialog has to show who has
      -- access, so the drive records the shares it made.
      --
      -- Enforcement is still the kernel's, and that ordering matters when the two
      -- disagree: a row here that the kernel does not back grants nothing, which is
      -- the safe direction. Both are written in one operation, so they part company
      -- only if a grant is made or withdrawn by some other path — a platform actor at
      -- the admin seam, say — and then this table is stale rather than dangerous.
      CREATE TABLE drive_folder_shares (
        folder_id TEXT NOT NULL,
        principal TEXT NOT NULL,
        -- The permission key granted, so withdrawing removes exactly what was given.
        permission TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        -- Who did the sharing. Kept because "who let them in" is the first question
        -- asked when somebody is somewhere they should not be.
        granted_by TEXT NOT NULL,
        PRIMARY KEY (folder_id, principal, permission)
      );

      -- The two reads: everyone on one folder, and every folder one person holds.
      CREATE INDEX drive_folder_shares_by_principal ON drive_folder_shares (principal, folder_id);
    `,
  },
  {
    version: '0005',
    sql: `ALTER TABLE drive_file_text ADD COLUMN extractor_revision TEXT NOT NULL DEFAULT 'pdf-v1';`,
  },
  { version: '0006', sql: 'ALTER TABLE drive_file_versions ADD COLUMN keep INTEGER NOT NULL DEFAULT 0 CHECK (keep IN (0, 1));' },
  {
    version: '0007',
    sql: `CREATE TABLE drive_file_details (
      id TEXT PRIMARY KEY NOT NULL,
      file_id TEXT NOT NULL UNIQUE REFERENCES drive_files(id),
      description TEXT NOT NULL DEFAULT '',
      labels_json TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL
    );`,
  },
  {
    version: '0008',
    sql: `CREATE TABLE drive_file_comments (
      id TEXT PRIMARY KEY NOT NULL,
      file_id TEXT NOT NULL REFERENCES drive_files(id),
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE INDEX drive_file_comments_by_file ON drive_file_comments (file_id, id);`,
  },
  {version: '0009', sql: `CREATE TABLE drive_plugin_installs (
    id TEXT PRIMARY KEY NOT NULL, plugin_id TEXT NOT NULL, principal TEXT NOT NULL,
    manifest_json TEXT NOT NULL, source TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)), updated_at TEXT NOT NULL,
    UNIQUE(principal, plugin_id)
  );`},
  {version:'0010',sql:`ALTER TABLE drive_plugin_installs ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'inline';
ALTER TABLE drive_plugin_installs ADD COLUMN source_ref TEXT NOT NULL DEFAULT 'Client-supplied JavaScript';
ALTER TABLE drive_plugin_installs ADD COLUMN resolved TEXT NOT NULL DEFAULT '';
ALTER TABLE drive_plugin_installs ADD COLUMN source_sha256 TEXT NOT NULL DEFAULT '';
ALTER TABLE drive_plugin_installs ADD COLUMN granted_capabilities TEXT NOT NULL DEFAULT '[]';
UPDATE drive_plugin_installs SET granted_capabilities = CASE WHEN json_valid(manifest_json) THEN COALESCE(json_extract(manifest_json, '$.capabilities'), '[]') ELSE '[]' END;`},
  /**
   * #169: content search reads the kernel's attachment text, which already extracts every
   * upload, so the drive's own copy of the text goes. Dropping the table drops the triggers
   * that fed its search index; nothing reads that index any more.
   */
  {version: '0011', sql: `DROP TABLE IF EXISTS drive_file_text;`, discards: { drive_file_text: 'Redundant extracted text cache: drive/search reads the kernel attachment text index; original attachment bytes and file versions are retained.' }},
  { version: '0012', sql: `CREATE TABLE drive_source_items (
    connection_id TEXT NOT NULL, item_id TEXT NOT NULL, kind TEXT NOT NULL,
    entity_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ready',
    PRIMARY KEY (connection_id, item_id), UNIQUE (kind, entity_id)
  );
  CREATE TABLE drive_source_writes (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
  CREATE TABLE drive_source_pending (file_id TEXT PRIMARY KEY NOT NULL REFERENCES drive_files(id), attachment_id TEXT NOT NULL);` },
  /** #358: the one source a space is bound to, recorded by the worker after the platform bound it. */
  { version: '0013', sql: `CREATE TABLE drive_source (
    id INTEGER PRIMARY KEY CHECK (id = 1), provider TEXT NOT NULL, connection_id TEXT NOT NULL,
    account TEXT NOT NULL, folder TEXT NOT NULL, can_upload INTEGER NOT NULL, bound_at TEXT NOT NULL
  );` },
  /** #357: one row per forwarded message, and one per part of it that became a file. */
  { version: '0014', sql: `CREATE TABLE drive_mail_messages (
    message_id TEXT PRIMARY KEY NOT NULL, connection_id TEXT NOT NULL, folder_id TEXT NOT NULL REFERENCES drive_folders(id),
    received_at TEXT NOT NULL, attachments INTEGER NOT NULL
  );
  CREATE TABLE drive_mail_parts (
    message_id TEXT NOT NULL REFERENCES drive_mail_messages(message_id), part TEXT NOT NULL,
    file_id TEXT NOT NULL REFERENCES drive_files(id), PRIMARY KEY (message_id, part)
  );` },
  /**
   * The folder mail-in made for itself, so mail never files into a folder a person happened to
   * name "Mail" and shared for something else. Backfilled from where landed messages already sit.
   */
  { version: '0015', sql: `CREATE TABLE drive_mail_root (
    id INTEGER PRIMARY KEY CHECK (id = 1), folder_id TEXT NOT NULL REFERENCES drive_folders(id)
  );
  INSERT INTO drive_mail_root (id, folder_id)
    SELECT 1, f.parent_id FROM drive_mail_messages m JOIN drive_folders f ON f.id = m.folder_id
    ORDER BY m.received_at LIMIT 1;` },
  /** Which login a source signs in as (an a3doc user), so settings can tell two logins on one account apart. Null until connected again. */
  { version: '0016', sql: `ALTER TABLE drive_source ADD COLUMN user_name TEXT;` },
  /**
   * Automation: flows, Document AI for every arrival, categories, and send failures.
   *
   * - `drive_automation_queue`: one row per version that arrived (upload, WebDAV, a connector's
   *   sync, mail) or per file that was classified. Written in the arrival's own transaction, so
   *   nothing is missed; the worker's dispatcher drains it.
   * - `drive_file_categories`: a file's category from the space's own list, kept apart from free
   *   labels so flows match on a stable id. A person's choice is never overwritten by the AI.
   * - `drive_flows` / `drive_flow_deliveries`: the rules, and what each did to each file version.
   * - `drive_file_origins`: a file a flow copied in, so flows never fire on their own copies.
   * - `drive_source_pending` gains the last send failure, so it is shown and can be retried.
   */
  { version: '0017', sql: `CREATE TABLE drive_automation_queue (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, file_id TEXT NOT NULL, version_id TEXT,
    trigger TEXT NOT NULL CHECK (trigger IN ('arrived', 'classified')), actor TEXT, queued_at TEXT NOT NULL
  );
  CREATE TABLE drive_file_categories (
    file_id TEXT PRIMARY KEY NOT NULL REFERENCES drive_files(id), category TEXT, confidence REAL,
    source TEXT NOT NULL CHECK (source IN ('ai', 'person')), version_id TEXT, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
  );
  CREATE TABLE drive_flows (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    definition_json TEXT NOT NULL, author TEXT NOT NULL, author_sub TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_run_at TEXT,
    failures INTEGER NOT NULL DEFAULT 0, paused_reason TEXT
  );
  CREATE TABLE drive_flow_deliveries (
    flow_id TEXT NOT NULL, file_id TEXT NOT NULL, version_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('proposed', 'approved', 'running', 'done', 'failed', 'dismissed', 'skipped')),
    detail_json TEXT NOT NULL DEFAULT '{}', attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (flow_id, file_id, version_id)
  );
  CREATE INDEX drive_flow_deliveries_recent ON drive_flow_deliveries (flow_id, updated_at);
  CREATE TABLE drive_file_origins (
    file_id TEXT PRIMARY KEY NOT NULL REFERENCES drive_files(id), flow_id TEXT NOT NULL,
    source_scope TEXT NOT NULL, source_file_id TEXT NOT NULL, source_version_id TEXT NOT NULL, created_at TEXT NOT NULL
  );
  ALTER TABLE drive_source_pending ADD COLUMN last_error TEXT;
  ALTER TABLE drive_source_pending ADD COLUMN failed_at TEXT;
  ALTER TABLE drive_source_pending ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;` },

  /**
   * The space's knowledge graph, as claims (`spec/ontology.ts`, `src/graph.ts`).
   *
   * - `graph_entities`: a person, organisation or place the documents are about. `name_key` is
   *   the name as identity resolution compares it; `merged_into` is kept for when two turn out
   *   to be one. `suggested` until a person accepts a statement about it.
   * - `graph_claims`: one statement, `(subject, predicate, object)`, with where it was read
   *   (file, version, the quoted words), how sure the model was, which model, when it was true
   *   (`valid_time`, the document's date) and when it was learned (`ingest_time`). The subject is
   *   an entity or the document itself; the object an entity or a normalised value. A fact is
   *   an accepted claim — never a row overwritten in place, so a later document changes the
   *   answer without erasing what an earlier one said.
   */
  { version: '0018', sql: `CREATE TABLE graph_entities (
    id TEXT PRIMARY KEY NOT NULL, type TEXT NOT NULL CHECK (type IN ('Person', 'Organization', 'Place')),
    name TEXT NOT NULL, name_key TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('suggested', 'accepted')),
    merged_into TEXT REFERENCES graph_entities(id), created_at TEXT NOT NULL, created_by TEXT NOT NULL
  );
  CREATE INDEX graph_entities_name ON graph_entities (type, name_key);
  CREATE TABLE graph_claims (
    id TEXT PRIMARY KEY NOT NULL,
    subject_type TEXT NOT NULL CHECK (subject_type IN ('document', 'entity')), subject_id TEXT NOT NULL,
    predicate TEXT NOT NULL,
    object_entity_id TEXT REFERENCES graph_entities(id), object_kind TEXT NOT NULL, object_value TEXT,
    file_id TEXT NOT NULL REFERENCES drive_files(id), version_id TEXT NOT NULL,
    quote TEXT, confidence REAL, extracted_by TEXT NOT NULL, valid_time TEXT, ingest_time TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('suggested', 'accepted', 'rejected', 'superseded')),
    decided_by TEXT, decided_at TEXT,
    CHECK ((object_entity_id IS NULL) <> (object_value IS NULL))
  );
  CREATE INDEX graph_claims_subject ON graph_claims (subject_type, subject_id, predicate);
  CREATE INDEX graph_claims_object ON graph_claims (object_entity_id);
  CREATE INDEX graph_claims_value ON graph_claims (predicate, object_value);
  CREATE INDEX graph_claims_file ON graph_claims (file_id, status);
  CREATE INDEX graph_claims_open ON graph_claims (status, confidence);` },

  /**
   * A connected space's folders, checked against their source when someone opens them
   * (`src/folder-refresh.ts`). One row per folder that was ever asked about: whether a check is
   * asked for and unanswered (`pending`, explicit, so a check and a new request in the same
   * instant cannot hide each other), when it was asked (`requested_at`), when the connector took
   * it (`taken_at`), and when the last check ended (`checked_at`), with the source's reason when it failed. Diagnostics only: no file
   * depends on a row here, so a folder's row goes with the folder.
   */
  { version: '0019', sql: `CREATE TABLE drive_source_refresh (
    folder_id TEXT PRIMARY KEY NOT NULL REFERENCES drive_folders(id) ON DELETE CASCADE,
    pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1)),
    requested_at TEXT, taken_at TEXT, checked_at TEXT, error TEXT,
    changes INTEGER NOT NULL DEFAULT 0
  );` },

  /**
   * Two graph entities found to be one (`src/graph.ts`, `drive/merge-graph-entities`).
   *
   * A merge moves every claim about the merged entities to the one kept and points the merged
   * rows at it (`graph_entities.merged_into`). One row here per merge: who did it and when, which
   * entities went into which, and `claims` — each claim the merge touched, as it was before (its
   * subject, object and status as JSON). Without it a merge would be the one change to the graph
   * that leaves no trace of what it replaced, and could not be undone.
   */
  { version: '0020', sql: `CREATE TABLE graph_merges (
    id TEXT PRIMARY KEY NOT NULL,
    into_id TEXT NOT NULL REFERENCES graph_entities(id),
    from_ids TEXT NOT NULL,
    claims TEXT NOT NULL,
    merged_by TEXT NOT NULL, merged_at TEXT NOT NULL
  );
  CREATE INDEX graph_merges_into ON graph_merges (into_id);` },

  /**
   * The space's tasks and calendar (`spec/scheduling.ts`, `src/scheduling.ts`).
   *
   * - `drive_tasks`: `status` is JSCalendar's progress vocabulary; `due` a local date. Who ticked
   *   it off and when is kept beside the status, because "who did this" is the first question a
   *   shared list is asked.
   * - `drive_events`: `all_day` decides how `start`/`end` read — local dates with `end` the last
   *   day, or UTC instants with `end` exclusive — so one window query per kind stays a plain range.
   *
   * Both carry `revision` for optimistic concurrency and `deleted_at` for removal.
   */
  { version: '0021', sql: `CREATE TABLE drive_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'needs-action' CHECK (status IN ('needs-action', 'in-process', 'completed', 'cancelled')),
    due TEXT,
    created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
    completed_at TEXT, completed_by TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT
  );
  CREATE INDEX drive_tasks_open ON drive_tasks (deleted_at, status, due);
  CREATE TABLE drive_events (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '',
    all_day INTEGER NOT NULL CHECK (all_day IN (0, 1)),
    start TEXT NOT NULL, "end" TEXT NOT NULL, time_zone TEXT,
    created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT
  );
  CREATE INDEX drive_events_window ON drive_events (deleted_at, all_day, start);` },

  /**
   * Better names for files that arrive named by a scanner, a bank export or a connector
   * ("Scan_20261103_142233.pdf", "DOC-2026-0001234.pdf"). A name to SHOW, beside the file's
   * own: `name` stays what WebDAV and a connector see, so a connected space that
   * cannot be renamed still reads well.
   *
   * - `suggested_name`: Document AI's name for the content of `suggested_version_id`.
   * - `pinned_name`: a name a person set and the AI never replaces. A rename sets it too, so
   *   a name a person typed is never shown under a suggestion.
   * - `original_name`: the name the file had before a person first renamed it; null while
   *   `name` still is the original.
   */
  { version: '0022', sql: `ALTER TABLE drive_files ADD COLUMN suggested_name TEXT;
  ALTER TABLE drive_files ADD COLUMN suggested_version_id TEXT;
  ALTER TABLE drive_files ADD COLUMN pinned_name TEXT;
  ALTER TABLE drive_files ADD COLUMN original_name TEXT;` },

  /**
   * Repeating tasks (`src/scheduling.ts`). `repeat_frequency` and `repeat_interval` are set
   * together; `repeat_anchor` is the date whose day of the month a monthly or yearly repeat
   * keeps; `next_task_id` is the task that ticking this one off added, so it is added once.
   */
  { version: '0023', sql: `ALTER TABLE drive_tasks ADD COLUMN repeat_frequency TEXT CHECK (repeat_frequency IN ('daily', 'weekly', 'monthly', 'yearly'));
  ALTER TABLE drive_tasks ADD COLUMN repeat_interval INTEGER;
  ALTER TABLE drive_tasks ADD COLUMN repeat_anchor TEXT;
  ALTER TABLE drive_tasks ADD COLUMN next_task_id TEXT;` },

  /** Who a task is assigned to: a principal of this space, or null when it is anyone's. */
  { version: '0024', sql: 'ALTER TABLE drive_tasks ADD COLUMN assignee TEXT;' },

  /**
   * More lists than the space's own, and shopping lists (`spec/scheduling.ts`, `spec/shopping.ts`).
   *
   * - `drive_task_lists`: a list's name and what it holds. The space's own list is not a row: a
   *   task with no `list_id` is on it, so every task written before lists keeps its place.
   * - `drive_tasks.list_id`: the list a task is on.
   * - `drive_list_snoozes`: "not now" for an item a shopping list suggests, until a date, by
   *   item name as `itemKey` writes it. A purchase after `snoozed_at` outranks it.
   */
  { version: '0025', sql: `CREATE TABLE drive_task_lists (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'tasks' CHECK (kind IN ('tasks', 'shopping')),
    created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT
  );
  ALTER TABLE drive_tasks ADD COLUMN list_id TEXT;
  CREATE INDEX drive_tasks_list ON drive_tasks (list_id, deleted_at, status);
  CREATE TABLE drive_list_snoozes (
    list_id TEXT NOT NULL, item_key TEXT NOT NULL,
    until TEXT NOT NULL, snoozed_at TEXT NOT NULL, snoozed_by TEXT NOT NULL,
    PRIMARY KEY (list_id, item_key)
  );` },

  /**
   * Tasks that wait to be shown (`spec/scheduling.ts`, `taskSection`).
   *
   * - `drive_tasks.show_from`: the local date a task is shown from (JSCalendar's `start`); null
   *   follows the space's setting.
   * - `drive_task_settings`: the space's one row of task settings, absent while the defaults hold.
   */
  { version: '0026', sql: `ALTER TABLE drive_tasks ADD COLUMN show_from TEXT;
  CREATE TABLE drive_task_settings (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    show_days_before INTEGER NOT NULL,
    updated_at TEXT NOT NULL, updated_by TEXT NOT NULL
  );` },

  /**
   * A lead time per task (`spec/scheduling.ts`, `shownFrom`): `show_before` is how long before it
   * is due a task shows, as `P3D` or `P2W`, or `always`; null follows the space's setting. Relative,
   * so the next task of a repeat keeps it.
   */
  { version: '0027', sql: 'ALTER TABLE drive_tasks ADD COLUMN show_before TEXT;' },

  /**
   * Projects, and where to buy things (`spec/projects.ts`).
   *
   * - `drive_projects`: a thing the space is working towards. `list_id` is its own shopping list,
   *   `folder_id` its folder in the drive; both stay when it is removed.
   * - `drive_tasks.project_id` / `milestone`: the project a task belongs to, and whether it marks
   *   a point in it. `store_type` / `store_id`: what kind of shop sells an item, or the one store
   *   it is pinned to.
   * - `drive_task_lists.project_id`: the project a list is the to-buy list of.
   * - `drive_stores`: the space's stores, each a chain and the store types it sells (a JSON array),
   *   seeded with common Spanish and Swedish chains for the space to change.
   *
   * Every column is new and nullable or defaulted: nothing written before changes meaning.
   */
  { version: '0028', sql: `CREATE TABLE drive_projects (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'active', 'paused', 'done')),
    start_date TEXT, target_date TEXT, emoji TEXT, color TEXT,
    folder_id TEXT, list_id TEXT,
    created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT
  );
  ALTER TABLE drive_tasks ADD COLUMN project_id TEXT;
  ALTER TABLE drive_tasks ADD COLUMN milestone INTEGER NOT NULL DEFAULT 0 CHECK (milestone IN (0, 1));
  ALTER TABLE drive_tasks ADD COLUMN store_type TEXT;
  ALTER TABLE drive_tasks ADD COLUMN store_id TEXT;
  CREATE INDEX drive_tasks_project ON drive_tasks (project_id, deleted_at, status);
  ALTER TABLE drive_task_lists ADD COLUMN project_id TEXT;
  CREATE TABLE drive_stores (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    types TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT
  );
  INSERT INTO drive_stores (id, name, types, created_at, created_by, updated_at, updated_by) VALUES
    ('store-mercadona', 'Mercadona', '["groceries"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-carrefour', 'Carrefour', '["groceries"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-lidl', 'Lidl', '["groceries","diy"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-ica', 'ICA', '["groceries"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-coop', 'Coop', '["groceries"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-willys', 'Willys', '["groceries"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-leroy-merlin', 'Leroy Merlin', '["diy","paint","electrical","garden"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-bricomart', 'Bricomart', '["diy","paint","electrical","garden"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-bauhaus', 'Bauhaus', '["diy","paint","electrical","garden"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-byggmax', 'Byggmax', '["diy","paint","garden"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-clas-ohlson', 'Clas Ohlson', '["diy","electrical"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-ikea', 'IKEA', '["furniture"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-jysk', 'Jysk', '["furniture"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-decathlon', 'Decathlon', '["sport"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-plantagen', 'Plantagen', '["garden"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-verdecora', 'Verdecora', '["garden"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-farmacia', 'Farmacia', '["pharmacy"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy'),
    ('store-apotek', 'Apotek', '["pharmacy"]', '2026-12-14T00:00:00.000Z', 'canopy', '2026-12-14T00:00:00.000Z', 'canopy');` },

  /**
   * Work in several goes (`spec/task-work.ts`). Numbered after 0028 (projects, #449).
   *
   * - `drive_tasks.parent_id`, `position`: a step is a task with the task it belongs to and its
   *   place in that task's checklist. Every task written before has neither, and is a task of its own.
   * - `drive_task_activity`: each task's log, only ever added to, read by `id` (a monotonic ULID)
   *   so a device can keep it by asking for what came after its last entry.
   * - `drive_task_links`: what a task is linked to, by kind and ref; at most one live link per
   *   task and thing, and found again from the thing (a file's details list its tasks).
   */
  { version: '0029', sql: `ALTER TABLE drive_tasks ADD COLUMN parent_id TEXT;
  ALTER TABLE drive_tasks ADD COLUMN position INTEGER;
  CREATE INDEX drive_tasks_parent ON drive_tasks (parent_id, deleted_at);
  CREATE TABLE drive_task_activity (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    at TEXT NOT NULL,
    field TEXT, from_value TEXT, to_value TEXT,
    ref_id TEXT, link_kind TEXT, ref TEXT, title TEXT,
    body TEXT,
    deleted_at TEXT
  );
  CREATE INDEX drive_task_activity_task ON drive_task_activity (task_id, id);
  CREATE TABLE drive_task_links (
    id TEXT PRIMARY KEY NOT NULL,
    task_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('file', 'email', 'message', 'event', 'contact')),
    ref TEXT NOT NULL,
    title TEXT NOT NULL,
    linked_by TEXT NOT NULL, linked_at TEXT NOT NULL,
    unlinked_at TEXT
  );
  CREATE UNIQUE INDEX drive_task_links_live ON drive_task_links (task_id, kind, ref) WHERE unlinked_at IS NULL;
  CREATE INDEX drive_task_links_ref ON drive_task_links (kind, ref, unlinked_at);` },

  // The whole-space inbox walks receipt order. Folder-only readers start
  // with granted folder ids and must never walk other messages to fill a page.
  { version: '0030', sql: `CREATE INDEX drive_mail_received ON drive_mail_messages (received_at, message_id);
  CREATE INDEX drive_mail_folder ON drive_mail_messages (folder_id);` },

  /**
   * A person's GitHub and Slack conversations (`spec/messages.ts`, design in
   * `documentation/planning/communication-sources.md`). One store for every communication source:
   * a source per connection, then channel, thread and message, each keyed on the source's own id so
   * a change landed twice writes nothing. A delete in the source keeps the row as a tombstone with
   * its text gone. Additive: nothing existing is read, changed or dropped.
   */
  { version: '0031', sql: `CREATE TABLE drive_message_sources (
    id TEXT PRIMARY KEY NOT NULL,
    connection_id TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL,
    account_ref TEXT, account_label TEXT,
    receiver_ref TEXT, receiver_name TEXT,
    owner TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'disconnected')),
    backfill_from TEXT,
    connected_at TEXT NOT NULL, disconnected_at TEXT, erased_at TEXT,
    last_landed_at TEXT
  );
  CREATE INDEX drive_message_sources_owner ON drive_message_sources (owner, state);
  CREATE TABLE drive_message_channels (
    id TEXT PRIMARY KEY NOT NULL,
    source_id TEXT NOT NULL REFERENCES drive_message_sources(id),
    external_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('repo', 'channel', 'group', 'dm')),
    name TEXT, url TEXT,
    visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'direct')),
    audience TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
    updated_at TEXT NOT NULL,
    UNIQUE (source_id, external_id)
  );
  CREATE TABLE drive_message_threads (
    id TEXT PRIMARY KEY NOT NULL,
    channel_id TEXT NOT NULL REFERENCES drive_message_channels(id),
    external_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull_request', 'discussion', 'thread')),
    title TEXT, url TEXT, state TEXT,
    last_message_at TEXT NOT NULL,
    deleted_at TEXT,
    UNIQUE (channel_id, external_id)
  );
  CREATE INDEX drive_message_threads_recent ON drive_message_threads (last_message_at, id);
  CREATE TABLE drive_messages (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL REFERENCES drive_message_threads(id),
    source_id TEXT NOT NULL REFERENCES drive_message_sources(id),
    external_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('description', 'comment', 'review', 'review_comment', 'message', 'reply')),
    sender_ref TEXT, sender_name TEXT,
    from_receiver INTEGER NOT NULL CHECK (from_receiver IN (0, 1)),
    body TEXT,
    body_format TEXT NOT NULL CHECK (body_format IN ('markdown', 'slack', 'text')),
    url TEXT,
    sent_at TEXT NOT NULL,
    source_updated_at TEXT, edited_at TEXT, deleted_at TEXT,
    landed_at TEXT NOT NULL, landed_by TEXT NOT NULL,
    UNIQUE (source_id, external_id)
  );
  CREATE INDEX drive_messages_thread ON drive_messages (thread_id, sent_at, id);` },
  /**
   * A delete the source reported before the message or thread it names had landed. Kept by id only
   * (never text), so a late or retried landing of that message or thread is refused rather than
   * bringing deleted words back. Additive.
   */
  { version: '0032', sql: `CREATE TABLE drive_message_deletions (
    source_id TEXT NOT NULL REFERENCES drive_message_sources(id),
    kind TEXT NOT NULL CHECK (kind IN ('message', 'thread')),
    channel_external_id TEXT NOT NULL,
    external_id TEXT NOT NULL,
    deleted_at TEXT NOT NULL,
    PRIMARY KEY (source_id, kind, channel_external_id, external_id)
  );` },
  // Source-local snapshots only. No change to existing facts or entity identities.
  { version: '0033', sql: `CREATE TABLE graph_edits (
    group_id TEXT NOT NULL, file_id TEXT NOT NULL REFERENCES drive_files(id) ON DELETE CASCADE,
    claim_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, edited_at TEXT NOT NULL,
    before_json TEXT, after_json TEXT NOT NULL, group_size INTEGER NOT NULL,
    undone_by TEXT, undone_at TEXT,
    PRIMARY KEY (group_id, claim_id)
  );
  CREATE INDEX graph_edits_file ON graph_edits (file_id, claim_id);
  CREATE TABLE graph_removals (
    entity_id TEXT PRIMARY KEY NOT NULL REFERENCES graph_entities(id),
    removal_id TEXT NOT NULL UNIQUE, actor_id TEXT NOT NULL
  );` },
  // Confirmation IDs are provenance only. No cascade from any one document:
  // a spelling resolves through any live readable source carrying it.
  { version: '0034', sql: `CREATE TABLE graph_address_aliases (
    id TEXT PRIMARY KEY NOT NULL, left_key TEXT NOT NULL, right_key TEXT NOT NULL,
    left_claim_id TEXT NOT NULL, right_claim_id TEXT NOT NULL,
    revoked_by TEXT, revocation_id TEXT,
    actor TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT, change_id TEXT NOT NULL
  );
  CREATE INDEX graph_alias_left ON graph_address_aliases(left_key, revoked_at);
  CREATE INDEX graph_alias_right ON graph_address_aliases(right_key, revoked_at);
  CREATE TABLE graph_address_labels (
    id TEXT PRIMARY KEY NOT NULL, anchor_key TEXT NOT NULL, preferred_text TEXT NOT NULL,
    source_claim_id TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT, change_id TEXT NOT NULL
  );
  CREATE INDEX graph_label_anchor ON graph_address_labels(anchor_key, revoked_at);` },
  { version: '0035', sql: `CREATE TABLE graph_job_context (
    claim_id TEXT PRIMARY KEY NOT NULL REFERENCES graph_claims(id) ON DELETE CASCADE,
    employer_entity_id TEXT NOT NULL REFERENCES graph_entities(id),
    evidence_claim_id TEXT NOT NULL REFERENCES graph_claims(id) ON DELETE CASCADE,
    actor TEXT NOT NULL, recorded_at TEXT NOT NULL
  );` },
  // Model usage lines waiting to go to the platform's ledger: the line itself is the key, so a retried
  // report finds its row. `intent_id` is set once the platform intent is raised; the pending cap is
  // 32 per scope, so a burst waits here instead of failing the call that paid for it.
  { version: '0036', sql: `CREATE TABLE drive_model_usage (
    line_json TEXT PRIMARY KEY NOT NULL, intent_id TEXT, queued_at TEXT NOT NULL
  );
  CREATE INDEX drive_model_usage_waiting ON drive_model_usage (queued_at) WHERE intent_id IS NULL;` },
  // A project's labels, as a file's are kept (`drive_file_details.labels_json`). Every project there is has none.
  { version: '0037', sql: `ALTER TABLE drive_projects ADD COLUMN labels_json TEXT NOT NULL DEFAULT '[]';` },
  /**
   * "Same meaning" (`src/graph.ts`). Additive: no claim row changes, nothing is backfilled.
   *
   * - `graph_fact_aliases`: a person said that a wording means the same as one fact — one
   *   person's job title in one employer context (NULL = unassigned), keyed by value, not by a
   *   claim, so a value that goes away and comes back gets its wordings back. Revoked, never
   *   deleted. `source_claim_id` is provenance only (no FK, as 0034).
   * - `graph_claim_meaning`: one reading counts as that fact. The claim keeps what the document
   *   said; this side row (like `graph_job_context`) says which fact it is a source of, and goes
   *   with the claim.
   * - `graph_claim_facts`: every claim with the fact it counts as, so each place that compares
   *   accepted values asks the same question. `fact_value` is the bound fact's shown value, else
   *   the claim's own.
   * - `graph_merges.aliases`: the alias rows a merge re-keyed, as JSON, so a merge stays logged.
   */
  { version: '0038', sql: `CREATE TABLE graph_fact_aliases (
    id TEXT PRIMARY KEY NOT NULL,
    subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, predicate TEXT NOT NULL,
    employer_entity_id TEXT,
    fact_key TEXT NOT NULL, alias_key TEXT NOT NULL, alias_text TEXT NOT NULL,
    source_claim_id TEXT NOT NULL,
    actor TEXT NOT NULL, created_at TEXT NOT NULL, change_id TEXT NOT NULL,
    revoked_by TEXT, revoked_at TEXT, revocation_id TEXT
  );
  CREATE UNIQUE INDEX graph_fact_alias_live ON graph_fact_aliases
    (subject_type, subject_id, predicate, COALESCE(employer_entity_id, ''), fact_key, alias_key)
    WHERE revoked_at IS NULL;
  CREATE INDEX graph_fact_alias_match ON graph_fact_aliases (subject_id, predicate, alias_key, revoked_at);
  CREATE TABLE graph_claim_meaning (
    claim_id TEXT PRIMARY KEY NOT NULL REFERENCES graph_claims(id) ON DELETE CASCADE,
    fact_key TEXT NOT NULL, fact_text TEXT NOT NULL, alias_id TEXT,
    how TEXT NOT NULL CHECK (how IN ('person', 'auto', 'merge')),
    actor TEXT NOT NULL, recorded_at TEXT NOT NULL, change_id TEXT NOT NULL
  );
  CREATE INDEX graph_claim_meaning_alias ON graph_claim_meaning (alias_id);
  CREATE VIEW graph_claim_facts AS
    SELECT c.*, m.fact_key AS meaning_key, m.fact_text AS meaning_text, m.alias_id AS meaning_alias,
      COALESCE(m.fact_text, c.object_value) AS fact_value
    FROM graph_claims c LEFT JOIN graph_claim_meaning m ON m.claim_id = c.id;
  ALTER TABLE graph_merges ADD COLUMN aliases TEXT;` },
  /**
   * The space's contacts (`spec/contacts.ts`, `src/contacts.ts`).
   *
   * - `drive_contacts`: `card` is the JSContact (RFC 9553) object as JSON, the one stored shape;
   *   `name`, `sort_key` and `search_text` are read from it on every write, for a list's order and
   *   its search. `id` is also the id of the graph entity the contact is (`graph_entities`).
   * - `drive_contact_emails`: the card's emails, normalised as an `email` claim stores one, so a
   *   document naming the address finds the contact.
   */
  { version: '0039', sql: `CREATE TABLE drive_contacts (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('individual', 'org')),
    name TEXT NOT NULL, sort_key TEXT NOT NULL, search_text TEXT NOT NULL,
    card TEXT NOT NULL,
    created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    deleted_at TEXT
  );
  CREATE INDEX drive_contacts_order ON drive_contacts (deleted_at, sort_key);
  CREATE TABLE drive_contact_emails (
    contact_id TEXT NOT NULL, email TEXT NOT NULL,
    PRIMARY KEY (contact_id, email)
  );
  CREATE INDEX drive_contact_emails_email ON drive_contact_emails (email);` },
  /**
   * What a person sees more or less of in their conversations (`spec/relevance.ts`).
   *
   * - `drive_message_weights`: one per channel or person they chose, -3 (never) to 3. None is 0.
   * - `drive_message_marks`: their thumb on a thread, with what it moved (`delta`), so taking it back
   *   undoes exactly that, and the thread's newest message then (`voted_on`); and `away_at`, its newest
   *   message when the person put it away.
   *
   * Keys are the source's own ids, so they outlive a row. Ids only, no text. Additive.
   */
  { version: '0040', sql: `CREATE TABLE drive_message_weights (
    owner TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('channel', 'sender')),
    key TEXT NOT NULL,
    weight INTEGER NOT NULL CHECK (weight BETWEEN -3 AND 3),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner, kind, key)
  );
  CREATE TABLE drive_message_marks (
    owner TEXT NOT NULL,
    thread_key TEXT NOT NULL,
    vote TEXT CHECK (vote IN ('up', 'down')),
    kind TEXT CHECK (kind IN ('channel', 'sender')), key TEXT,
    delta INTEGER NOT NULL DEFAULT 0, voted_on TEXT,
    away_at TEXT,
    marked_at TEXT NOT NULL,
    PRIMARY KEY (owner, thread_key)
  );` },
  /**
   * Connections under way, and what the platform keyed each one on (`src/connects.ts`). `id` is the
   * platform's request for the form a credential is typed into, `bind_request` the one that binds it.
   * No credential, and nothing typed into that form. Additive.
   */
  { version: '0041', sql: `CREATE TABLE drive_connects (
    id TEXT PRIMARY KEY NOT NULL,
    owner TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('files', 'messages')),
    provider TEXT NOT NULL, label TEXT NOT NULL,
    options TEXT NOT NULL,
    connection_ref TEXT, connection_id TEXT, source_id TEXT, account TEXT,
    state TEXT NOT NULL CHECK (state IN ('form', 'binding', 'code', 'done', 'failed', 'cancelled')),
    bind_request TEXT, code_url TEXT, error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX drive_connects_owner ON drive_connects (owner, state, updated_at);
  CREATE INDEX drive_connects_connection ON drive_connects (connection_id);` },
  /**
   * How large the source says a file is, for a list that shows sizes: a file whose bytes stay at the
   * source has no version to take it from. Null until the source next reports the file. Additive.
   */
  { version: '0042', sql: 'ALTER TABLE drive_source_items ADD COLUMN size INTEGER;' },
  /** Viewers of one's own: the code in the attachment store, and the kinds of file each is always used for. */
  { version: '0043', sql: `ALTER TABLE drive_plugin_installs ADD COLUMN code_ref TEXT;
ALTER TABLE drive_plugin_installs ADD COLUMN used_for_json TEXT NOT NULL DEFAULT '[]';` },
  /**
   * A folder only the space's owners see (#514). Every existing folder is an ordinary one (0), so
   * nothing changes until an owner restricts one, and nobody can until the release that keeps every
   * read to it. Additive: an older worker never reads the column. The partial index holds only the
   * restricted folders, which every check walks.
   */
  { version: '0044', sql: `ALTER TABLE drive_folders ADD COLUMN restricted INTEGER NOT NULL DEFAULT 0 CHECK (restricted IN (0, 1));
  CREATE INDEX drive_folders_restricted ON drive_folders (path) WHERE restricted = 1;` },
  /** The address of an article's picture, as its feed gives it. The picture is never copied. Additive. */
  { version: '0045', sql: 'ALTER TABLE drive_message_threads ADD COLUMN image TEXT;' },
  /**
   * A large upload under way (`src/direct-upload.ts`). Every later step finds its folder by id and goes on
   * only while it is still there, at the same place, seen by the same people; the finished file lands in it
   * by its id, never by a path.
   *
   * - `session_id`: the platform's session, which each later step names.
   * - `folder_id`: the folder it was started in, found again by every step and by the landing.
   * - `directory`, `name`: where the storage key was fixed at the start. The folder must still be at
   *   `directory`; the landing, which carries no session, is matched by the two.
   * - `restricted_above`: the restricted folder at or above it at the start, or ''. Restricted folders do
   *   not nest, so a change of this id is a change of who may see the folder.
   * - `started_at`: for clearing; `finishing_at`: set by the finish step, as only a finished upload lands.
   *
   * No person: the platform lets only the one who started an upload go on with it. A row goes when its
   * upload lands or is called off, and 8 days after its start at the next start or landing in the space
   * (the platform ends every upload within 7). Additive: an older worker never reads it.
   */
  { version: '0046', sql: `CREATE TABLE drive_direct_uploads (
    session_id TEXT PRIMARY KEY NOT NULL,
    folder_id TEXT NOT NULL,
    directory TEXT NOT NULL,
    name TEXT NOT NULL,
    restricted_above TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finishing_at TEXT
  );
  CREATE INDEX drive_direct_uploads_target ON drive_direct_uploads (directory, name);
  CREATE INDEX drive_direct_uploads_started ON drive_direct_uploads (started_at);` },
  /**
   * Accepting a Memory fact when documents agree (`src/agreement.ts`). Additive: nothing existing
   * changes, and without a settings row the rule is off, so this migration accepts nothing.
   *
   * - `graph_agreement_settings`: the space's one row, absent until someone who manages the space
   *   turns the rule on or off. `enabled` 1 = on. `reverted_through`: the last `graph_agreement_log`
   *   row when someone last put every automatic acceptance back (each batch moves it); a claim whose
   *   last step here is not newer is never made an automatic acceptance again by an undo or hand-back.
   * - `graph_agreement_log`: every automatic acceptance, withdrawal and confirmation by a person, by
   *   claim, and every reading returned to a suggestion because the person's acceptance it took as its
   *   own is gone (`released`); `id` (the rowid) is never reused, so a step is always newer than
   *   `reverted_through` when made after it, even after an undo took the newest step away; `run_id` groups one pass (a document read, a batch of turning it on). No value is copied
   *   here: the claim holds it, and goes with its file.
   * - The partial index finds the facts accepted this way without reading every claim; the log by run
   *   serves an undo, and `graph_entities_merged` finds the names an entity had (what a contact change
   *   settles), each without reading the whole table.
   */
  { version: '0047', sql: `CREATE TABLE graph_agreement_settings (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    updated_at TEXT NOT NULL, updated_by TEXT NOT NULL,
    reverted_through INTEGER
  );
  CREATE TABLE graph_agreement_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL, claim_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('accepted', 'withdrawn', 'confirmed', 'released')),
    actor TEXT NOT NULL, at TEXT NOT NULL
  );
  CREATE INDEX graph_agreement_log_claim ON graph_agreement_log (claim_id);
  CREATE INDEX graph_agreement_log_run ON graph_agreement_log (run_id);
  CREATE INDEX graph_entities_merged ON graph_entities (merged_into) WHERE merged_into IS NOT NULL;
  CREATE INDEX graph_claims_agreed ON graph_claims (predicate, object_value) WHERE decided_by = 'auto:agreed';` },
];
