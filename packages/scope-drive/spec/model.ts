/**
 * The drive's model, declared the way Substrat declares one (S9/S10).
 *
 * This is the first piece of the re-platform, and it is deliberately a *model*
 * rather than a port of `@canopy/store`. The store's shape cannot survive the
 * move: every table there carries `tenant_id` (the space) and every query
 * filters on it, because one database holds every space. Inside a scope there is
 * no such column — the scope *is* the space, tenancy is ambient, and a query
 * that names a space id is a query that has not been converted yet.
 *
 * What is modelled here is the drive's core triple and nothing else:
 *
 *   folder → file → file_version
 *
 * Shares, connector state, comments, calendars and the plugin tables are all out
 * of scope for this slice. They convert once this one is proven, which is the
 * order S10 asks for: reads first, then metadata writes, then bytes.
 *
 * Two shapes from the canopy store are deliberately NOT carried over:
 *
 * - `files.metadata.path` (a JSON-extracted virtual path). A path is how the
 *   drive is read and how permissions narrow, so it is a column here, not a
 *   field inside a JSON blob that only an index expression can reach.
 * - `file_permissions` (file_id, principal, role). Permission is the kernel's,
 *   granted on an entity and inherited through the declared parent edge. A
 *   module-owned permission table would be the second enforcement system D-17
 *   exists to prevent.
 */
import { defineEntities, defineOperations, emitModel, fileSourceChange, fileSourceConflict, fileSourceWriteRequest, mailInAddressIntent, modelUsageLine, SOURCE_UPLOAD_MAX_BYTES, sourceUploadTarget, z } from '@substrat-run/contracts';
import { s3ItemsRequest } from '@canopy/connector-s3';
import { categoryId, deliveryState, flowDelivery, legacyFlow } from './flows.js';
export * from './flows.js';
export * from './flow-graph.js';
export * from './ontology.js';
export * from './addresses.js';
export * from './graph.js';
export * from './memory-search.js';
import { memorySearchInput, memorySearchResult } from './memory-search.js';
export * from './names.js';
import { agreementPreview, manualFact, documentReading, factGroup, graphClaim, graphConnection, graphEntity, graphEntitySummary, graphExtraction, graphMergeResult } from './graph.js';
export * from './scheduling.js';
import {
  calendarEvent, calendarWindow, createEventInput, createTaskInput, createTaskListInput, listSuggestions, task, taskList, taskSettings, updatedTask,
  updateEventInput, updateTaskInput, updateTaskListInput,
} from './scheduling.js';
export * from './shopping.js';
export * from './contacts.js';
import { contact, contactDetail, createContactInput, listContactsInput, updateContactInput } from './contacts.js';
export * from './task-work.js';
import { addTaskNoteInput, linkTaskInput, reorderStepsInput, taskActivity, taskActivityPage, taskLink } from './task-work.js';
export * from './projects.js';
import { createProjectInput, createStoreInput, project, shoppingRead, store, storeView, updateProjectInput, updateStoreInput } from './projects.js';
export * from './messages.js';
export * from './relevance.js';
export * from './connects.js';
import {
  addMessageSourceInput, getMessageThreadInput, landMessageChangesInput, landMessageChangesOutput, listMessageThreadsInput, messageChannelFields,
  messageFields, messageSearchHit, messageSourceFields, messageSourceView, messageThreadFields, messageThreadPage, messageThreadView,
  removeMessageSourceInput, searchMessagesInput,
} from './messages.js';
import {
  putAwayThreadInput, relevanceWeightView, relevantThreadsInput, relevantThreadsOutput, setRelevanceWeightInput, voteThreadInput, voteThreadOutput,
} from './relevance.js';
import { advanceConnectsOutput, connectView, startConnectInput } from './connects.js';

/**
 * One path segment: a folder or file name, never a path.
 *
 * `@canopy/store` enforces exactly this on a rename (`files.ts`, "a non-empty name
 * with no path separators") and it has to hold here too, harder — a name is
 * concatenated into `drive_folders.path`, so a name containing `/` would occupy a
 * path that belongs to a real nested folder while carrying the parent edge of a
 * root child. The permission hierarchy and the path hierarchy would then disagree,
 * which is the one thing the parent edge exists to prevent. Trimmed, because a
 * trailing space is invisible in every UI that renders it.
 */
export const segment = z
  .string()
  .trim()
  .min(1)
  .refine((v) => !v.includes('/') && !v.includes('\\'), {
    message: 'a name is one path segment: no / or \\',
  })
  .refine((v) => v !== '.' && v !== '..', { message: 'a name cannot be . or ..' });

/**
 * The name of a file sent straight to a space's storage, where it becomes part of an object's key that other
 * programs read: no half of a surrogate pair, and nothing unseen (a control, a format character, a line or
 * paragraph separator), except the zero-width joiner an emoji is made with. Variation selectors are marks,
 * not format characters, so they pass.
 */
export const directUploadName = segment.refine((v) => !/[\p{Cs}\p{Cc}\p{Zl}\p{Zp}]|(?!\u200d)\p{Cf}/u.test(v), {
  message: 'a file name cannot hold unseen characters or half of a character',
});

export const installedPluginManifest = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,48}$/), name: z.string().trim().min(1).max(100), version: z.string().min(1).max(50), description: z.string().max(1000).optional(),
  capabilities: z.array(z.discriminatedUnion('kind', [z.object({kind: z.literal('item:read')}), z.object({kind: z.literal('item:write')}), z.object({kind: z.literal('net:fetch'), hosts: z.array(z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/).refine(host => !/\.(local|internal|localhost|lan|home|arpa)$/.test(host), 'Use a public DNS hostname')).min(1).max(10)})])).max(10),
  contributes: z.object({
    viewers: z.array(z.object({id: z.string().min(1).max(50), title: z.string().max(100).optional(), match: z.array(z.string().min(1).max(100)).min(1).max(100), fill: z.boolean().optional()})).max(10).optional(),
    detailView: z.object({id: z.string().min(1).max(50), title: z.string().min(1).max(100), nav: z.object({section: z.string().max(50)}).optional(), immersive: z.boolean().optional()}).optional(),
    // "New → <label>" entries; the file they create opens in the plugin's viewer.
    creators: z.array(z.object({id: z.string().min(1).max(50), label: z.string().trim().min(1).max(100), icon: z.string().max(50).optional(), defaultName: z.string().trim().min(1).max(100), extension: z.string().regex(/^\.[A-Za-z0-9][A-Za-z0-9.-]{0,19}$/), mime: z.string().max(100).optional(), template: z.string().max(100_000).optional()})).max(5).optional(),
  }).refine(value => !!value.viewers?.length || !!value.detailView, 'A plugin needs a viewer or app contribution'),
});
/** A kind of file as a viewer is chosen for it: its extension, or the MIME type of one that has none. */
export const fileKind = z.string().max(100).regex(/^(?:\.[a-z0-9][a-z0-9_+-]{0,19}|[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*)$/);
/** Code kept in the attachment store may be far larger than what fits in a row. */
export const MAX_VIEWER_BYTES = 5_000_000;
export const pluginProvenance = z.object({kind:z.enum(['inline','github','npm','zip','bundled']),ref:z.string().max(500),resolved:z.string().max(200)});
export const storedPlugin = z.object({ id: z.string(), plugin_id: z.string(), principal: z.string(), manifest_json: z.string(), source: z.string(), enabled: z.number().int(), updated_at: z.string(), source_kind: z.string(), source_ref: z.string(), resolved: z.string(), source_sha256: z.string(), granted_capabilities: z.string(),
  /** The attachment that holds the code. Null for one saved with its code in `source`. */
  code_ref: z.string().nullable(),
  /** The kinds of file it is always used for: extensions (`.pdf`) and MIME types, as JSON. */
  used_for_json: z.string() });

export const driveEntities = defineEntities({
  plugin_install: { table: 'drive_plugin_installs', fields: storedPlugin, key: ['principal', 'plugin_id'] },
  /**
   * A folder. Explicit rather than derived: canopy's folders are virtual —
   * inferred from files' paths — with a side table so an *empty* folder can
   * exist. Inside a scope the derivation costs more than it saves, because a
   * folder is the thing a grant narrows onto, and a grant needs an entity with
   * an id.
   *
   * `path` is the full virtual path ("Documents/2026"), unique per scope. The
   * root is the empty string and is created by the migration, so every file has
   * a parent and the walk never special-cases the top.
   */
  folder: {
    table: 'drive_folders',
    fields: z.object({
      id: z.string(),
      parent_id: z.string(),
      path: z.string(),
      name: z.string(),
      created_at: z.string(),
      created_by: z.string(),
    }),
    key: ['path'],
    parents: ['folder'],
  },

  /**
   * A file's identity and where it currently points. The bytes are not here and
   * never were: `current_version_id` names the version, and a version names a
   * blob. That indirection is what makes versioning and connector-backed files
   * the same shape, and it is worth keeping through the move.
   */
  file: {
    table: 'drive_files',
    fields: z.object({
      id: z.string(),
      folder_id: z.string(),
      name: z.string(),
      current_version_id: z.string().nullable(),
      created_at: z.string(),
      updated_at: z.string(),
      /**
       * `'live'` or `'trashed'`. The fact every read filters on, and a column rather
       * than a derivation because a kernel-composed page filters by equality only —
       * `deleted_at IS NULL` is not something a caller can ask for. `deleted_at` beside
       * it says WHEN, and the two are written together or not at all.
       */
      state: z.string(),
      deleted_at: z.string().nullable(),
      /**
       * A name to show beside `name`, which stays the file's own (`drive/set-file-name`).
       * Document AI's suggestion describes `suggested_version_id`; `pinned_name` is a
       * person's and wins over it; `original_name` is the name before a person first
       * renamed the file, null while `name` still is the original.
       */
      suggested_name: z.string().nullable(),
      suggested_version_id: z.string().nullable(),
      pinned_name: z.string().nullable(),
      original_name: z.string().nullable(),
    }),
    key: ['folder_id', 'name'],
    parents: ['folder'],
  },

  /**
   * One version of one file. `source` is 'blob' (we hold the bytes) or
   * 'external' (a connector does, and `external_key`/`etag` identify it there) —
   * the canopy distinction, carried over unchanged because it is load-bearing:
   * a connected space's file has versions it never stored.
   */
  file_version: {
    table: 'drive_file_versions',
    fields: z.object({
      id: z.string(),
      file_id: z.string(),
      source: z.string(),
      /** Retention designation; current versions remain protected independently. */
      keep: z.number().int().min(0).max(1),
      blob_ref: z.string().nullable(),
      external_key: z.string().nullable(),
      etag: z.string().nullable(),
      mime: z.string(),
      size: z.number(),
      created_at: z.string(),
      created_by: z.string(),
    }),
    parents: ['file'],
  },

  file_comment: {
    table: 'drive_file_comments',
    fields: z.object({
      id: z.string(), file_id: z.string(), author: z.string(), body: z.string(),
      created_at: z.string(), deleted_at: z.string().nullable(),
    }),
    parents: ['file'],
    erasable: ['body'],
  },

  /** Optional description and labels, kept off the hot file-listing row. */
  file_details: {
    table: 'drive_file_details',
    fields: z.object({
      id: z.string(), file_id: z.string(), description: z.string(), labels_json: z.string(),
      revision: z.number().int(), updated_at: z.string(), updated_by: z.string(),
    }),
    key: ['file_id'], parents: ['file'],
  },

  /**
   * Something to be done in this space (`spec/scheduling.ts`). Space-wide, like membership: a
   * member who reads the space reads its tasks, and an editor writes them. Removed is
   * `deleted_at`, not a missing row, so a sync can tell gone from never-seen. `assignee` is the
   * principal expected to do it, cleared when that person leaves the space.
   */
  task: {
    table: 'drive_tasks',
    fields: z.object({
      id: z.string(), title: z.string(), notes: z.string(),
      status: z.string(), due: z.string().nullable(), assignee: z.string().nullable(),
      created_at: z.string(), created_by: z.string(), updated_at: z.string(), updated_by: z.string(),
      completed_at: z.string().nullable(), completed_by: z.string().nullable(),
      revision: z.number().int(), deleted_at: z.string().nullable(),
      /**
       * A repeating task: how often (both null for one done once), the date whose day of the
       * month a monthly or yearly repeat keeps, and the task that ticking this one off added.
       */
      repeat_frequency: z.string().nullable(), repeat_interval: z.number().int().nullable(),
      repeat_anchor: z.string().nullable(), next_task_id: z.string().nullable(),
      /** The list it is on; null for the space's own. */
      list_id: z.string().nullable(),
      /** The day it is shown from (JSCalendar `start`); null follows the space's `show_days_before`. */
      show_from: z.string().nullable(),
      /** How long before it is due it shows (`P3D`, `P2W`, `always`); null follows the space. */
      show_before: z.string().nullable(),
      /** The task this is a step of (`spec/task-work.ts`), and its place in that task's checklist. */
      parent_id: z.string().nullable(), position: z.number().int().nullable(),
      /** The project it belongs to, and whether it marks a point in it (`spec/projects.ts`). */
      project_id: z.string().nullable(),
      milestone: z.number().int().min(0).max(1),
      /** Where to buy it: a kind of shop, or the one store it is pinned to. */
      store_type: z.string().nullable(),
      store_id: z.string().nullable(),
    }),
    erasable: ['title', 'notes'],
  },

  /**
   * A task's log (`spec/task-work.ts`): what changed on it, who did it and when, and notes people
   * wrote. Only ever added to — a note taken back is blanked and followed by a `note-removed`
   * entry — so a device keeps it by reading what came after the last entry it has. Space-wide, as
   * tasks. Kept here rather than read from the event outbox, which is a transport buffer emptied
   * after 90 days: a task can run for longer than that.
   */
  task_activity: {
    table: 'drive_task_activity',
    fields: z.object({
      id: z.string(), task_id: z.string(), kind: z.string(), actor: z.string(), at: z.string(),
      field: z.string().nullable(), from_value: z.string().nullable(), to_value: z.string().nullable(),
      ref_id: z.string().nullable(), link_kind: z.string().nullable(), ref: z.string().nullable(), title: z.string().nullable(),
      body: z.string().nullable(), deleted_at: z.string().nullable(),
    }),
    erasable: ['body', 'title', 'from_value', 'to_value'],
  },

  /**
   * What a task is linked to (`spec/task-work.ts`): a document of the space now, an email, a chat
   * message, an event or a contact later, by `kind` and `ref`. `title` is what it was called when
   * linked. Taken off is `unlinked_at`, so the link is still there for the log to name.
   */
  task_link: {
    table: 'drive_task_links',
    fields: z.object({
      id: z.string(), task_id: z.string(), kind: z.string(), ref: z.string(), title: z.string(),
      linked_by: z.string(), linked_at: z.string(), unlinked_at: z.string().nullable(),
    }),
    erasable: ['title'],
  },

  /**
   * The space's settings for its tasks (`spec/scheduling.ts`): one row, absent until someone
   * changes the defaults. `show_days_before` is how long before its due date a task is shown.
   */
  task_settings: {
    table: 'drive_task_settings',
    fields: z.object({
      id: z.number().int(), show_days_before: z.number().int(), updated_at: z.string(), updated_by: z.string(),
    }),
  },

  /**
   * A further list of the space's tasks, or a shopping list (`spec/scheduling.ts`). Space-wide
   * like the tasks on it. Removing a list removes what is on it.
   */
  task_list: {
    table: 'drive_task_lists',
    fields: z.object({
      id: z.string(), name: z.string(), kind: z.string(),
      created_at: z.string(), created_by: z.string(), updated_at: z.string(), updated_by: z.string(),
      revision: z.number().int(), deleted_at: z.string().nullable(),
      /** The project this is the to-buy list of; null for a list of the space's own. */
      project_id: z.string().nullable(),
    }),
    erasable: ['name'],
  },

  /**
   * Something the space is working towards (`spec/projects.ts`): space-wide like its tasks. Its
   * tasks name it; what it needs bought is on its own shopping list (`list_id`); what was found out
   * for it is in its folder of the drive (`folder_id`). Removed is `deleted_at`.
   */
  project: {
    table: 'drive_projects',
    fields: z.object({
      id: z.string(), name: z.string(), description: z.string(), notes: z.string(),
      status: z.string(), start_date: z.string().nullable(), target_date: z.string().nullable(),
      emoji: z.string().nullable(), color: z.string().nullable(), labels_json: z.string(),
      folder_id: z.string().nullable(), list_id: z.string().nullable(),
      created_at: z.string(), created_by: z.string(), updated_at: z.string(), updated_by: z.string(),
      revision: z.number().int(), deleted_at: z.string().nullable(),
    }),
    erasable: ['name', 'description', 'notes', 'labels_json'],
  },

  /**
   * A store the space shops at (`spec/projects.ts`): a chain and the kinds of thing it sells
   * (`types`, a JSON array of store types). Seeded with common Spanish and Swedish chains.
   */
  store: {
    table: 'drive_stores',
    fields: z.object({
      id: z.string(), name: z.string(), types: z.string(),
      created_at: z.string(), created_by: z.string(), updated_at: z.string(), updated_by: z.string(),
      revision: z.number().int(), deleted_at: z.string().nullable(),
    }),
  },

  /**
   * "Not now" for one item a shopping list suggests (`spec/shopping.ts`): it is not suggested
   * again before `until`, unless it is bought meanwhile. One per item and list.
   */
  list_snooze: {
    table: 'drive_list_snoozes',
    fields: z.object({
      list_id: z.string(), item_key: z.string(), until: z.string(), snoozed_at: z.string(), snoozed_by: z.string(),
    }),
    primaryKey: ['list_id', 'item_key'],
    erasable: ['item_key'],
  },

  /**
   * Something that happens at a time in this space (`spec/scheduling.ts`): all-day on local
   * dates, or timed between UTC instants with the zone it was planned in. Space-wide, as tasks.
   */
  calendar_event: {
    table: 'drive_events',
    fields: z.object({
      id: z.string(), title: z.string(), notes: z.string(), location: z.string(),
      all_day: z.number().int().min(0).max(1), start: z.string(), end: z.string(), time_zone: z.string().nullable(),
      created_at: z.string(), created_by: z.string(), updated_at: z.string(), updated_by: z.string(),
      revision: z.number().int(), deleted_at: z.string().nullable(),
    }),
    erasable: ['title', 'notes', 'location'],
  },

  /**
   * Conversations copied from a person's GitHub or Slack (`spec/messages.ts`). A source is one
   * connection, owned by the person who connected it; channels, threads and messages hang below it
   * by declared parent edges, so the read key checked on a source reaches all of it.
   */
  message_source: {
    table: 'drive_message_sources',
    fields: messageSourceFields,
    erasable: ['account_label', 'receiver_name'],
  },
  message_channel: {
    table: 'drive_message_channels',
    fields: messageChannelFields,
    parents: ['message_source'],
    erasable: ['name'],
  },
  message_thread: {
    table: 'drive_message_threads',
    fields: messageThreadFields,
    parents: ['message_channel'],
    erasable: ['title'],
  },
  message: {
    table: 'drive_messages',
    fields: messageFields,
    parents: ['message_thread'],
    erasable: ['body', 'sender_name'],
  },

  /**
   * Someone the space keeps an address book entry for (`spec/contacts.ts`): the stored JSContact
   * card, with what a list sorts and searches by. Space-wide like tasks. The id is also the id of
   * the graph entity the contact is, so the space's documents and its address book name one person
   * the same way. Removed is `deleted_at`, and a removed contact made again comes back on its row.
   */
  contact: {
    table: 'drive_contacts',
    fields: z.object({
      id: z.string(), kind: z.string(), name: z.string(), sort_key: z.string(), search_text: z.string(), card: z.string(),
      created_at: z.string(), created_by: z.string(), updated_at: z.string(), updated_by: z.string(),
      revision: z.number().int(), deleted_at: z.string().nullable(),
    }),
    erasable: ['name', 'sort_key', 'search_text', 'card'],
  },

  /** The emails a contact is matched by when a document names them, normalised as a graph claim stores one. */
  contact_email: {
    table: 'drive_contact_emails',
    fields: z.object({ contact_id: z.string(), email: z.string() }),
    primaryKey: ['contact_id', 'email'],
    erasable: ['email'],
  },


  /** Display identity only. The principal is the row key; no permission is granted on it. */
  person: {
    table: 'drive_people',
    fields: z.object({
      principal: z.string(),
      email: z.string().nullable(),
      name: z.string().nullable(),
      seen_at: z.string(),
    }),
    primaryKey: ['principal'],
    erasable: ['email', 'name'],
  },
});

/**
 * Three keys, mapping canopy's role ladder onto the kernel's model.
 *
 * Canopy has `viewer | editor | owner` per folder grant, resolved by `pathRole`
 * walking a path's ancestors. The kernel walks the declared `parents` edge
 * instead, so the ladder becomes three permission keys granted on a FOLDER
 * entity: hold `drive:read` on "Documents" and every folder and file beneath it
 * is readable, because the walk reaches file → folder → folder.
 *
 * `drive:manage` is what canopy calls owner — sharing and deletion — and it is
 * never held scope-wide, so one member's folders stay unreachable to another
 * unless a grant says otherwise.
 */
export const DRIVE_PERMISSIONS = [
  'drive:read', 'drive:write', 'drive:manage', 'drive:land-source', 'drive:receive-mail',
  // A person's own GitHub and Slack conversations (`spec/messages.ts`): read by the owner role
  // only, landed only by the connection.
  'drive:read-messages', 'drive:land-messages',
  // A folder only the space's owners see (#514): held by the owner role, and grantable on that
  // folder alone ("Can see"). Asked beside the usual key for anything at or below such a folder.
  'drive:read-restricted',
] as const;

/**
 * A person as this drive displays them: a principal, and what to call it.
 *
 * Nothing is granted on a person and nothing pages over them. The declaration above
 * names the existing table so the roster events can name their actual entity.
 */
const drivePerson = driveEntities.person.fields;

/**
 * A share as the drive recorded it: which folder, who, and what they were given.
 *
 * `granted_by` is kept because "who let them in" is the first question asked when somebody
 * turns out to be somewhere they should not be.
 */
const driveShare = z.object({
  folder_id: z.string(),
  principal: z.string(),
  permission: z.string(),
  granted_at: z.string(),
  granted_by: z.string(),
});

/** A file's category from the space's list: the AI's (with how sure it was) or a person's. */
export const fileCategory = z.object({
  id: z.string().nullable(), confidence: z.number().nullable(), source: z.enum(['ai', 'person']), versionId: z.string().nullable(),
});
export type FileCategory = z.infer<typeof fileCategory>;

/**
 * A send to the space's source that has not come back yet, and why the last try failed. `waiting` is
 * a send held until someone signs the space in again: it uses no tries and then goes by itself.
 */
export const sourceSend = z.object({
  state: z.enum(['sending', 'failed', 'waiting']), error: z.string().nullable(), failedAt: z.string().nullable(), attempts: z.number().int(),
  /** The source it goes to: the one this space is connected to. */
  provider: z.string().optional(),
  /** The unsent version is in the file's history, behind the source's own: restoring it sends it, a retry can't. */
  inHistory: z.boolean().optional(),
  /** Nothing was heard of it for too long: it may be there. A retry makes no second copy. */
  unconfirmed: z.boolean().optional(),
});

/** The file a flow copied this one from. */
export const fileOrigin = z.object({ flowId: z.string(), sourceScope: z.string(), sourceFileId: z.string(), sourceVersionId: z.string(), createdAt: z.string() });

export const fileDetails = z.object({
  fileId: z.string(), description: z.string(), labels: z.array(z.string()), revision: z.number().int(), canWrite: z.boolean(),
  category: fileCategory.nullable().optional(), send: sourceSend.nullable().optional(), origin: fileOrigin.nullable().optional(),
  /** Listed here, but its only content is at the space's source: it is not an empty file. */
  atSource: z.boolean().optional(),
});

/** What the automation runner needs of one file: where it is, what it is, and its bytes' handle. */
export const fileFacts = z.object({
  fileId: z.string(), name: z.string(), folderId: z.string(), folderPath: z.string(), state: z.string(),
  /** Its folder and every one above it that the caller may see, by id; never the top folder. */
  folderIds: z.array(z.string()),
  versionId: z.string().nullable(), blobRef: z.string().nullable(), mime: z.string().nullable(), size: z.number().nullable(),
  versionCreatedAt: z.string().nullable(),
  labels: z.array(z.string()), category: fileCategory.nullable(), copiedByFlow: z.boolean(),
});
export type FileFactsRow = z.infer<typeof fileFacts>;

/** A queued arrival or classification, with the file as it is now (null when it is gone). */
export const automationItem = z.object({
  seq: z.number().int(), fileId: z.string(), versionId: z.string().nullable(), trigger: z.enum(['arrived', 'classified']),
  actor: z.string().nullable(), file: fileFacts.nullable(),
});
export type AutomationItem = z.infer<typeof automationItem>;

/** `defineOperations` takes object inputs; retain the file-source union's validation. */
/** One space, one source: a3doc is the only provider so far. */
export const driveSource = z.object({
  provider: z.string(),
  connectionId: z.string(),
  /** The provider's account (an a3doc company code); a rebind to the same one resumes identities. */
  account: z.string(),
  /** The user it signs in as, where the account is not already one (a3doc); absent for sources connected before it was kept. */
  user: z.string().optional(),
  folder: z.string(),
  canUpload: z.boolean(),
  boundAt: z.string(),
});
export type DriveSource = z.infer<typeof driveSource>;
const uploadCustomerMark = z.string().regex(/^[a-f0-9]{64}$/).nullable().optional();

/** What a connector's last full read found: counts and provider folder ids, never document names. */
export const sourceSyncReport = z.object({
  connectionId: z.string(), folder: z.string(), at: z.string(), complete: z.boolean(), total: z.number().int(), read: z.number().int(),
  skipped: z.number().int(), skippedContainers: z.array(z.number().int()), files: z.number().int(),
});
export type SourceSyncReport = z.infer<typeof sourceSyncReport>;

/** The source asks for a person: nothing syncs until someone who manages the space signs in again. */
export const sourceSignIn = z.object({ reason: z.enum(['mfa', 'refused', 'expired']), since: z.string() });
export type SourceSignIn = z.infer<typeof sourceSignIn>;
/** What the connector keeps of it. A mark that is not `needed` asks nobody for anything. */
export const sourceSignInMark = sourceSignIn.extend({ connectionId: z.string(), needed: z.literal(true) });

/**
 * A rename, move, delete or new folder a person asked for in a space whose files live at a source.
 * The space shows it once the source has made it. `sending` with an `error`: the storage failed to
 * answer or to do it, and it is being tried again.
 */
export const sourceChange = z.object({
  id: z.string(),
  op: z.enum(['create-folder', 'rename', 'move', 'delete']),
  kind: z.enum(['file', 'folder']),
  /**
   * The file or folder. A new folder has one where it is made in Canopy first and the storage is told
   * afterwards; null where the storage makes it.
   */
  entityId: z.string().nullable(),
  parentId: z.string(),
  toParentId: z.string().nullable(),
  name: z.string(),
  newName: z.string().nullable(),
  at: z.string(),
  state: z.enum(['sending', 'failed']),
  error: z.string().nullable(),
  /** The name is taken at the source: another one would do. */
  taken: z.boolean(),
  canRetry: z.boolean(),
  /** Kept until the file's own upload has arrived: the source has not been asked yet. */
  waiting: z.boolean(),
  /** It was made. What `error` says is something to know about it, and only to be put away. */
  made: z.boolean(),
  /**
   * A delete that waits before it asks the storage anything: whether it can still be undone. Null for
   * any other change. The file is not listed meanwhile.
   */
  undo: z.boolean().nullable(),
});
export type SourceChange = z.infer<typeof sourceChange>;
/**
 * Said by a caller that has shown a person what a delete in a connected space takes away, and got
 * their yes. Without it such a delete is refused, whoever asks: it can't be undone. Canopy's own
 * trash needs none. The assistant's endpoint never passes it on (`assistant-mcp.ts`).
 */
export const CONFIRM_ARG = 'confirm';
export const DELETE_CONFIRMED = 'delete-for-good';
/**
 * The same yes for one file, given by deleting it where Undo is offered: nothing is asked of the
 * storage for {@link UNDO_MS}. Refused for a file with something the storage never got, which Undo
 * would be too short a warning for.
 */
export const DELETE_UNDOABLE = 'delete-after-undo';
export const UNDO_MS = 10_000;
const confirmed = { [CONFIRM_ARG]: z.literal(DELETE_CONFIRMED).optional() };
/** `seen` of `folder-contents`, as the person was shown it: refused when the folder holds something else by now. */
const seen = { seen: z.string().max(64).optional() };
const PERSON_DELETES = 'In a space connected to its own storage this is refused: a delete there is for good, so a person has to make it in Canopy.';

/**
 * `change`: the space's files live at a source, and this was sent on to it. The row is as it was: it
 * changes once the source has made the change.
 */
const changedFile = driveEntities.file.fields.extend({ change: sourceChange.optional() });
const changedFolder = driveEntities.folder.fields.extend({ change: sourceChange.optional() });

/**
 * Where one folder of a connected space stands against its source: `checking` while a check asked
 * for is under way, then `checked` (or `failed`, with the source's reason) and when.
 */
export const folderRefresh = z.object({
  folderId: z.string(), path: z.string(), state: z.enum(['unchecked', 'checking', 'checked', 'failed']),
  checkedAt: z.string().nullable(), error: z.string().nullable(), changes: z.number().int(), notice: z.string().optional(),
});
export type FolderRefresh = z.infer<typeof folderRefresh>;

const sourceChangeInput = z.object({
  ...fileSourceChange.options[0].partial().shape,
  ...fileSourceChange.options[1].partial().shape,
  ...fileSourceChange.options[2].partial().shape,
  ...fileSourceChange.options[0].pick({ connectionId: true, itemId: true, kind: true, path: true, name: true }).shape,
  change: z.enum(['upsert', 'content', 'delete']),
}).superRefine((value, ctx) => {
  const parsed = fileSourceChange.safeParse(value);
  if (!parsed.success) for (const issue of parsed.error.issues) {
    ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
  }
});

const subtreeFile = driveEntities.file.fields.extend({
  folder_path: z.string(), labels: z.array(z.string()),
  category: z.string().nullable(), category_source: z.enum(['ai', 'person']).nullable(),
  mime: z.string().nullable(),
  // As `drive/list-folder` gives them, for a list that shows files from many folders.
  size: z.number().nullable(), added_by: z.string().nullable(), added_by_label: z.string().nullable(),
});
const newestPage = z.object({
  after: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

/**
 * The operations one storage connector's own send uses, named for it. Each names the one file or
 * folder it sends and asks about it first; `src/access.ts` classifies them through this list, so
 * shared code need not spell a connector's name.
 */
export const CONNECTOR_SEND_OPERATIONS = ['drive/send-s3-file', 'drive/request-s3-change'] as const;

const ofDirectUpload = { key: 'drive:write', entity: 'folder', resolved: 'the folder the upload was started in, which the platform keeps with it and checks for the person who started it' } as const;
const directUploadSession = z.object({ sessionId: z.string().min(1).max(64) });
/** The platform's proof of one step of a large upload, as `ctx.sourceItems` mints it. */
const directUploadProof = z.object({
  proof: z.string(), sessionId: z.string(), step: z.enum(['start', 'parts', 'status', 'complete', 'abort']), provider: z.string(), connectionId: z.string(),
  entity: z.object({ entityType: z.string(), entityId: z.string() }), target: sourceUploadTarget.optional(), expiresAt: z.string(),
});

export const driveOperations = defineOperations(driveEntities, DRIVE_PERMISSIONS)({
  /** Stage one ordinary uploaded file for a3doc; its echo adopts this row. */
  'drive/send-source-file': {
    summary: 'Send an uploaded file to a3doc', permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    /** `alsoIn`: other folders (ids) of this space the document is filed in too, as a3doc categories. */
    input: z.object({ fileId: z.string(), alsoIn: z.array(z.string().min(1)).max(10).optional() }),
    output: z.object({ id: z.string(), ...fileSourceWriteRequest.shape, alsoIn: z.array(z.string()) }),
    http: { method: 'POST', path: '/files/{fileId}/send-to-source' },
    emits: { entity: 'file', entityIdFrom: 'id', type: 'a3doc.files-requested', schemaVersion: 1, piiClass: 'none', payload: ['directory', 'files', 'conflict', 'alsoIn'] },
  },
  /** Send one uploaded file to the space's S3 bucket; its echo adopts this row. */
  'drive/send-s3-file': {
    summary: 'Send a file to the S3 bucket', permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string(), conflict: fileSourceConflict.default('replace') }),
    output: z.object({ id: z.string(), ...fileSourceWriteRequest.shape }),
    http: { method: 'POST', path: '/files/{fileId}/send-to-s3' },
    emits: { entity: 'file', entityIdFrom: 'id', type: 's3.files-requested', schemaVersion: 1, piiClass: 'none', payload: ['directory', 'files', 'conflict'] },
  },
  /** Ask the space's S3 bucket to delete, move or create items under a folder the caller may write. */
  'drive/request-s3-change': {
    summary: 'Delete, move or create items in the S3 bucket', permission: { key: 'drive:write', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string(), request: s3ItemsRequest, ...confirmed }),
    mcp: { description: 'Move items or create a folder in the S3 bucket. `delete` is refused here: it is for good, so a person has to make it in Canopy.' },
    output: z.object({ id: z.string(), request: s3ItemsRequest }),
    http: { method: 'POST', path: '/folders/{folderId}/s3-change' },
    emits: { entity: 'folder', entityIdFrom: 'id', type: 's3.items-requested', schemaVersion: 1, piiClass: 'none', payload: ['request'] },
  },
  /** A provider upload attempt (or the ids an S3 move carries over) must survive a failed connector call. No credentials live here. */
  'drive/source-write-journal': {
    summary: 'Read or persist a connector upload attempt', permission: 'drive:land-source',
    input: z.object({ key: z.string().regex(/^(a3doc:write:|a3doc:failed:|s3:send:|a3doc:sync-report$|a3doc:sign-in$|a3doc:session$|a3doc:renewal$|a3doc:notice-revision$|a3doc:renewal-pending$|source:due$|s3:moves$|change:)/).max(200), value: z.unknown().optional(), uploadCustomerMark }),
    output: z.object({ value: z.unknown() }),
  },
  /** A connector lands one item at a time; people are never granted this key. */
  'drive/land-source-change': {
    summary: 'Land a file-source change by its stable source identity',
    permission: 'drive:land-source', input: sourceChangeInput, output: z.object({ entity: z.object({ entityType: z.string(), entityId: z.string() }).optional(), ok: z.boolean().optional(),
      /** A file's content now, answered to its upsert: what the next `content` replaces. `landed`: this connection wrote it. */
      current: z.object({ attachmentId: z.string().nullable(), landed: z.boolean() }).nullable().optional() }),
  },
  /** The file source this space is connected to, or null; what members need to know what they may do here. */
  'drive/get-source': {
    summary: 'The file source this space is connected to', permission: 'drive:read',
    output: z.object({ source: driveSource.nullable(), report: sourceSyncReport.optional(), signIn: sourceSignIn.optional(),
      /** Files held until someone signs in again; absent when there are none. */
      waiting: z.number().int().optional(),
      /** When the source was last really read, for a connector that does not read it on every call. */
      readAt: z.string().optional(),
      /** Folders holding files the last sync could not update, each with the connector's words; at most 50, absent when there are none. */
      refused: z.array(z.object({ folderId: z.string(), path: z.string(), notice: z.string() })).optional() }),
    http: { method: 'GET', path: '/source' },
  },
  /**
   * The authorizing act for connecting or disconnecting the space; the worker effects it through
   * the platform's connection relay. Answers who decided, and what the space is connected to now.
   */
  'drive/source-access': {
    summary: 'Authorize a change to the space\'s file source', permission: 'drive:manage',
    /** `read`: Sync now. The connector reads the source on its next call, even one that would not have. */
    input: z.object({ read: z.boolean().optional() }),
    output: z.object({ principal: z.string(), source: driveSource.nullable(), uploadCustomerMark }),
  },
  /** Record a binding the relay made. A different connection makes the old identities ordinary files. */
  'drive/record-source': {
    summary: 'Record the file source this space is bound to', permission: 'drive:manage',
    input: driveSource.omit({ boundAt: true }).extend({ uploadCustomerMark }), output: driveSource,
  },
  /** Forget the binding; the landed files stay, and keep their identities for a rebind to the same account. */
  'drive/clear-source': {
    summary: 'Forget the file source this space was bound to', permission: 'drive:manage',
    output: z.object({ ok: z.literal(true) }),
  },
  /**
   * Connecting, for a space and for a person's inbox (`spec/connects.ts`). Whoever manages the scope
   * asks; the credential is typed into the platform's own form, and only the platform holds it.
   */
  'drive/start-connect': {
    summary: 'Ask the platform to connect this scope to a source, or to bind the stored connection again', permission: 'drive:manage',
    input: startConnectInput, output: connectView,
  },
  'drive/advance-connects': {
    summary: 'The caller\'s connections under way, each taken as far as the platform has answered', permission: 'drive:manage',
    output: advanceConnectsOutput,
  },
  'drive/answer-connect-code': {
    summary: 'Finish a sign-in with the code the provider asked the person for', permission: 'drive:manage',
    input: z.object({ id: z.string().max(64), completion: z.string().min(1).max(500) }), output: connectView,
  },
  'drive/cancel-connect': {
    summary: 'Give up a connection the caller had under way', permission: 'drive:manage',
    input: z.object({ id: z.string().max(64) }), output: connectView,
  },
  'drive/disconnect-source': {
    summary: 'Disconnect the space from its file source, keeping every file', permission: 'drive:manage',
    output: z.object({ ok: z.literal(true) }),
  },
  /**
   * Someone opened a folder of a connected space: ask its source for the folder's children now,
   * unless that was done moments ago (`fresh`) or is already under way (`joined`). The worker polls
   * the source only on `start`. `throttleMs` is the worker's setting, never the caller's.
   */
  'drive/request-folder-refresh': {
    summary: 'Ask the space\'s source to check one folder now', permission: { key: 'drive:read', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string(), force: z.boolean().optional(), throttleMs: z.number().int().positive().optional() }),
    output: z.object({ decision: z.enum(['start', 'joined', 'fresh', 'unsupported']), provider: z.string().nullable(), refresh: folderRefresh.nullable() }),
  },
  /** What the worker's poll of the source said, for a request the connector did not answer itself. */
  'drive/settle-folder-refresh': {
    summary: 'Record how a folder check went', permission: { key: 'drive:read', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string(), outcome: z.enum(['checked', 'failed']), error: z.string().max(500).optional(), changes: z.number().int().min(0).optional() }),
    output: z.object({ folderId: z.string(), refresh: folderRefresh }),
    emits: { entity: 'folder', entityIdFrom: 'folderId', type: 'drive.folder-checked', schemaVersion: 1, piiClass: 'none', payload: ['folderId'] },
  },
  /** The connector's side: folders people asked about, by the path the source knows them by. */
  'drive/source-folder-requests': {
    summary: 'Take the folders waiting for a check by the source', permission: 'drive:land-source',
    input: z.object({ limit: z.number().int().min(1).max(10).default(3) }),
    output: z.object({ folders: z.array(z.object({ folderId: z.string(), path: z.string() })) }),
  },
  /**
   * The connector checked a folder it took (or failed to). `requeue`: a budget stopped the check
   * part way, so the request goes back to wait for the next call instead of reading as checked.
   * `noticeOnly` updates the warning from an ordinary sweep without answering a check.
   */
  'drive/source-folder-checked': {
    summary: 'Record that the source checked a folder', permission: 'drive:land-source',
    input: z.object({ folderId: z.string(), changes: z.number().int().min(0), error: z.string().max(500).nullable().optional(),
      notice: z.string().max(500).nullable().optional(), noticeOnly: z.boolean().optional(), requeue: z.boolean().optional() }),
    output: z.object({ folderId: z.string(), refresh: folderRefresh.nullable() }),
    emits: { entity: 'folder', entityIdFrom: 'folderId', type: 'drive.folder-checked', schemaVersion: 1, piiClass: 'none', payload: ['folderId'] },
  },
  /**
   * Mail forwarded to the space's address (#357), one mail-in change per call. Only the address's
   * own connection holds this key; `mailInChange` parses the whole change in the handler.
   */
  'drive/receive-mail': {
    summary: 'Land one change of a message forwarded to this space',
    permission: 'drive:receive-mail',
    input: z.object({ change: z.enum(['message', 'attachment', 'raw']), connectionId: z.string(), messageId: z.string() }).passthrough(),
    output: z.object({ entity: z.object({ entityType: z.string(), entityId: z.string() }).optional(), raw: z.boolean().optional(), ok: z.boolean().optional() }),
  },
  /**
   * A person's GitHub and Slack conversations (`spec/messages.ts`). Only the person who connected a
   * source reads it: each handler checks `drive:read-messages` on the source and that the caller is
   * its owner. Landing is the connection's alone, through the binding's on-request landing.
   */
  'drive/land-message-changes': {
    summary: 'Land what a connection saw in its source: channels, threads, messages, edits and deletes',
    permission: 'drive:land-messages',
    input: landMessageChangesInput,
    output: landMessageChangesOutput,
  },
  'drive/add-message-source': {
    summary: 'Record a connection the caller made as their own message source',
    permission: 'drive:read-messages',
    input: addMessageSourceInput,
    output: messageSourceView,
    http: { method: 'POST', path: '/messages/sources' },
  },
  'drive/remove-message-source': {
    summary: 'Disconnect one of the caller\'s message sources, erasing what it copied unless asked to keep it',
    permission: { key: 'drive:read-messages', entity: 'message_source', resolved: 'only a source the caller connected: the grant on it AND being its owner' },
    input: removeMessageSourceInput,
    output: messageSourceView,
    http: { method: 'POST', path: '/messages/sources/remove' },
  },
  'drive/message-sources': {
    summary: 'The caller\'s own message sources, with what each has copied',
    permission: { key: 'drive:read-messages', entity: 'message_source', resolved: 'sources the caller connected' },
    input: z.object({}),
    output: z.object({ sources: z.array(messageSourceView) }),
    http: { method: 'GET', path: '/messages/sources' },
  },
  'drive/list-message-threads': {
    summary: 'Threads from the caller\'s own sources, most recent first',
    permission: { key: 'drive:read-messages', entity: 'message_source', resolved: 'sources the caller connected' },
    input: listMessageThreadsInput,
    output: messageThreadPage,
    http: { method: 'GET', path: '/messages/threads' },
  },
  'drive/get-message-thread': {
    summary: 'One thread from one of the caller\'s sources, its messages in order',
    permission: { key: 'drive:read-messages', entity: 'message_thread', resolved: 'only a thread from a source the caller connected: the grant on it AND being its owner' },
    input: getMessageThreadInput,
    output: messageThreadView,
    http: { method: 'GET', path: '/messages/thread' },
  },
  'drive/search-messages': {
    summary: 'Search the caller\'s own messages by their text and thread titles',
    permission: { key: 'drive:read-messages', entity: 'message_source', resolved: 'sources the caller connected' },
    input: searchMessagesInput,
    output: z.object({ hits: z.array(messageSearchHit) }),
    http: { method: 'GET', path: '/messages/search' },
  },
  /**
   * What of those conversations needs the person, and what of the rest is worth knowing
   * (`spec/relevance.ts`). Votes and weights are the caller's own and move only what the second shows.
   */
  'drive/relevant-threads': {
    summary: 'The caller\'s conversations that wait for them, the best of the rest, and what was held back',
    permission: { key: 'drive:read-messages', entity: 'message_source', resolved: 'sources the caller connected' },
    input: relevantThreadsInput,
    output: relevantThreadsOutput,
    http: { method: 'GET', path: '/messages/relevant' },
  },
  'drive/vote-message-thread': {
    summary: 'See more or less of what a conversation is about: its channel, who wrote, or just this one',
    permission: { key: 'drive:read-messages', entity: 'message_thread', resolved: 'only a thread from a source the caller connected: the grant on it AND being its owner' },
    input: voteThreadInput,
    output: voteThreadOutput,
    http: { method: 'POST', path: '/messages/vote' },
  },
  'drive/put-away-message-thread': {
    summary: 'Take a conversation off My Day until something new is written in it, or bring it back',
    permission: { key: 'drive:read-messages', entity: 'message_thread', resolved: 'only a thread from a source the caller connected: the grant on it AND being its owner' },
    input: putAwayThreadInput,
    output: z.object({ away: z.boolean() }),
    http: { method: 'POST', path: '/messages/put-away' },
  },
  'drive/relevance-weights': {
    summary: 'What the caller sees more or less of: every channel they read, and people they chose',
    permission: { key: 'drive:read-messages', entity: 'message_source', resolved: 'sources the caller connected' },
    input: z.object({}),
    output: z.object({ weights: z.array(relevanceWeightView) }),
    http: { method: 'GET', path: '/messages/weights' },
  },
  'drive/set-relevance-weight': {
    summary: 'Set how much the caller sees of one channel or person',
    permission: { key: 'drive:read-messages', entity: 'message_source', resolved: 'sources the caller connected' },
    input: setRelevanceWeightInput,
    output: setRelevanceWeightInput,
    http: { method: 'POST', path: '/messages/weights' },
  },
  /** Who may change the space's mail address, what it has received, and how the last change went. Never the address. */
  'drive/mail-access': {
    summary: 'Authorize a change to the space\'s mail address', permission: 'drive:manage',
    output: z.object({ principal: z.string(), connected: z.boolean(), pending: z.boolean(), error: z.string().nullable(), messages: z.number().int(), lastReceivedAt: z.string().nullable() }),
  },
  'drive/change-mail-address': {
    summary: 'Ask the platform for the space\'s mail address, a new one, or to give it up', permission: 'drive:manage',
    input: mailInAddressIntent, output: z.object({ id: z.string() }),
  },
  /**
   * The hot read, and the one S10 converts first.
   *
   * Canopy answers this with `SELECT … WHERE tenant_id = ? AND json_extract(metadata,'$.path') = ?`
   * against the shared database. Here it is one hop to the scope and then a
   * local query with no space id anywhere in it — which is the whole point of
   * the exercise, and what the test asserts.
   */
  'drive/list-folder': {
    summary: 'The files directly inside a folder',
    permission: { key: 'drive:read', entity: 'folder', idFrom: 'folderId' },
    /**
     * `names`: which name the person sees (`better` is a pin, else Document AI's suggestion, else the file's
     * own; `original` is the name it arrived with). With it, `sort=name` orders by that name and not by the stored
     * one, and pages by it too. Without it the order is the stored name, as before.
     *
     * `by: 'size'` orders by size instead of by `sort`, in the same `order`. A size is the current version's or,
     * for a file whose content stays at its source, the one the source gave; a file with neither counts as smallest.
     */
    input: z.object({ folderId: z.string(), names: z.enum(['better', 'original']).optional(), by: z.enum(['size']).optional() }),
    /**
     * With what a list shows beside the name: `size` as above, and who saved the current version. `added_by_label` is
     * null where that is not one of the space's people, as for what a source or forwarded mail brought.
     */
    output: driveEntities.file.fields.extend({
      size: z.number().nullable(), added_by: z.string().nullable(), added_by_label: z.string().nullable(),
    }),
    // K-41: a read declares the columns a caller may sort and filter by, and the
    // kernel builds the index behind them. `folder_id` is the filter this read is,
    // so it is declared rather than composed in the handler.
    paged: {
      over: { entity: 'file', sortable: ['name', 'updated_at'], filterable: ['folder_id', 'state'] },
    },
    http: { method: 'GET', path: '/folders/{folderId}/files' },
    // Authored, not derived: it returns live files only, so Trash stays out of the listing, it orders by the
    // shown name or the size when asked to, and it says each file's size and who added it.
  },

  'drive/create-folder': {
    summary: 'Create a folder inside another',
    permission: { key: 'drive:write', entity: 'folder', idFrom: 'parentId' },
    input: z.object({ parentId: z.string(), name: segment }),
    output: changedFolder,
    http: { method: 'POST', path: '/folders/{parentId}/folders' },
    emits: {
      entity: 'folder',
      entityIdFrom: 'id',
      type: 'drive.folder-created',
      schemaVersion: 1,
      piiClass: 'none',
      payload: ['id', 'parent_id', 'path'],
    },
  },

  /**
   * The folder at a path below another, made level by level where it is missing. What a flow
   * that files by year and month uses. In an a3doc space a folder made here stands in for the
   * a3doc folder of that path, which takes it up when the space syncs; a space connected to
   * anything else refuses, as `create-folder` does.
   */
  'drive/ensure-folder-path': {
    summary: 'The folder at a path below another, made where missing',
    permission: { key: 'drive:write', entity: 'folder', idFrom: 'parentId' },
    input: z.object({ parentId: z.string(), path: z.string().min(1).max(1000) }),
    output: driveEntities.folder.fields,
    http: { method: 'POST', path: '/folders/{parentId}/ensure-path' },
    emits: {
      entity: 'folder',
      entityIdFrom: 'id',
      type: 'drive.folder-created',
      schemaVersion: 1,
      piiClass: 'none',
      payload: ['id', 'parent_id', 'path'],
    },
  },

  /**
   * Metadata only: the bytes do not ride `invoke`. Substrat learned this on the
   * attachment surface and canopy learned it in the blob store — a structured-clone
   * pipe with per-scope serialization is the wrong path for megabytes. The version
   * row names where the bytes are; putting them there is a separate seam.
   */
  /**
   * Create the file row, or return the one already at this (folder, name).
   *
   * Split from recording a version because bytes need somewhere to attach BEFORE
   * they exist: an attachment binds to an entity, and the entity has to be there to
   * bind to. So a write is three hops — ensure the file, put the bytes against it,
   * record the version that points at them — and each hop is honest about what it
   * did. A single `put-file` could only have pretended, by taking bytes through
   * `invoke`, which is the one thing the scope pipe must not carry.
   */
  'drive/ensure-file': {
    summary: 'Create a file, or return the existing one at this name',
    permission: { key: 'drive:write', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string(), name: segment }),
    output: driveEntities.file.fields,
    http: { method: 'POST', path: '/folders/{folderId}/files' },
    emits: {
      entity: 'file',
      entityIdFrom: 'id',
      type: 'drive.file-created',
      schemaVersion: 1,
      piiClass: 'none',
      payload: ['id', 'folder_id'],
    },
  },

  /**
   * A file Canopy holds no copy of, opened from the space's own storage (`src/source-open.ts`). It answers a
   * proof good for one link, which the worker trades with the platform and never shows.
   * No `http` and `mcp: false`: only the open route calls it, for a person signed in on this page.
   */
  'drive/open-from-source': {
    summary: 'Open a file from the space\'s own storage', mcp: false,
    permission: { key: 'drive:read', entity: 'file', idFrom: 'entityId' },
    input: z.object({ entityId: z.string(), inline: z.boolean().default(false) }),
    output: z.object({
      proof: z.string(), provider: z.string(), connectionId: z.string(), itemId: z.string(),
      entity: z.object({ entityType: z.string(), entityId: z.string() }), audience: z.enum(['browser', 'process']), expiresAt: z.string(),
    }),
  },
  /**
   * A large file, sent by a person's browser straight to the space's own storage: start one, ask for the
   * next parts, ask what arrived, finish, and call off (`src/direct-upload.ts`). Each answers a proof for
   * that one call, which the worker trades with the platform and never shows.
   * No `http` and `mcp: false`: only the upload route calls them, for a person signed in on this page.
   * After the start the folder is not named again: the platform keeps it and checks `drive:write` on it.
   */
  'drive/start-direct-upload': {
    summary: 'Start sending a large file straight to the space\'s storage', mcp: false,
    permission: { key: 'drive:write', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string(), name: directUploadName, size: z.number().int().nonnegative().max(SOURCE_UPLOAD_MAX_BYTES), contentType: z.string().max(127) }),
    output: directUploadProof,
  },
  'drive/direct-upload-parts': { summary: 'Ask for the next part links of a large upload', permission: ofDirectUpload, mcp: false, input: directUploadSession, output: directUploadProof },
  'drive/direct-upload-status': { summary: 'Ask what the storage has received of a large upload', permission: ofDirectUpload, mcp: false, input: directUploadSession, output: directUploadProof },
  'drive/finish-direct-upload': { summary: 'Finish a large upload', permission: ofDirectUpload, mcp: false, input: directUploadSession, output: directUploadProof },
  'drive/abort-direct-upload': { summary: 'Call off a large upload', permission: ofDirectUpload, mcp: false, input: directUploadSession, output: directUploadProof },

  /**
   * Point a file at a new version. For a `blob` version the caller has already put
   * the bytes in the scope's attachment store and hands the id back here; for an
   * `external` one a connector holds them and `externalKey` identifies them there.
   */
  'drive/record-version': {
    summary: 'Record a new version and make it current',
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    /**
     * `mime` and `size` live on the EXTERNAL branch only, and that asymmetry is the
     * point. For a blob version both are read off the attachment row the id names —
     * a row cannot claim a size or a type the stored bytes do not have, and a caller
     * reaching this operation directly (it carries a URL) cannot make it. For an
     * external version there is no local row to read, so the connector that holds the
     * bytes supplies them.
     */
    input: z.object({
      fileId: z.string(),
      /** Optional compare-and-swap for editors; omitted for ordinary uploads. */
      expectedCurrentVersion: z.string().nullable().optional(),
      location: z.discriminatedUnion('source', [
        // The attachment id. The bytes are already in the platform's per-tenant blob
        // store under a key derived from (scopeId, attachmentId), with a sha256
        // computed at upload — so a version can never be re-pointed at other content.
        z.object({ source: z.literal('blob'), blobRef: z.string().min(1) }),
        z.object({
          source: z.literal('external'),
          externalKey: z.string().min(1),
          etag: z.string().nullable().optional(),
          mime: z.string().min(1),
          size: z.number().int().nonnegative(),
        }),
      ]),
    }),
    /** `queuedFor`: the connected source this very write asked a send to, in the same transaction. */
    output: driveEntities.file.fields.extend({ queuedFor: z.string().optional() }),
    http: { method: 'POST', path: '/files/{fileId}/versions' },
    emits: {
      entity: 'file',
      entityIdFrom: 'id',
      type: 'drive.file-written',
      schemaVersion: 1,
      piiClass: 'none',
      payload: ['id', 'folder_id', 'current_version_id'],
    },
  },

  /**
   * One file and the version it currently points at — what a download resolves
   * through before it asks the attachment store for bytes.
   */
  'drive/get-file': {
    summary: 'A file and its current version',
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string() }),
    output: z.object({
      file: driveEntities.file.fields,
      /** Null while a file exists but nothing has been written to it yet. */
      version: driveEntities.file_version.fields.nullable(),
      canWrite: z.boolean(),
    }),
    http: { method: 'GET', path: '/files/{fileId}' },
  },

  /**
   * Rename a file. A name is one segment and stays unique in its folder, so a rename
   * onto an occupied name is a conflict rather than a silent overwrite — the schema
   * says so too, and this is the error the UI gets to show instead of a 500.
   */
  'drive/rename-file': {
    summary: 'Rename a file',
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string(), name: segment }),
    output: changedFile,
    http: { method: 'PATCH', path: '/files/{fileId}' },
    patchException: 'A rename is a single-field command: the new name is the change, so there is no field bag to leave optional.',
    emits: {
      entity: 'file',
      entityIdFrom: 'id',
      type: 'drive.file-renamed',
      schemaVersion: 1,
      piiClass: 'none',
      payload: ['id', 'folder_id', 'name'],
    },
  },

  /**
   * Rename a folder, which moves the derived `path` of everything beneath it.
   *
   * This is where the model change either proves itself or is lost. Canopy addressed a
   * file BY its path, so a folder rename was a rewrite of every descendant's identity;
   * here `path` is a derived column and the parent edge is the identity, so a rename
   * touches paths and **nothing else** — no parent edge moves, and no grant changes
   * what it reaches. A test asserts exactly that, because it is the claim, not a
   * detail of the implementation.
   */
  'drive/rename-folder': {
    summary: 'Rename a folder and re-derive the paths beneath it',
    permission: { key: 'drive:write', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string(), name: segment }),
    output: changedFolder,
    http: { method: 'PATCH', path: '/folders/{folderId}' },
    patchException: 'A rename is a single-field command: the new name is the change, so there is no field bag to leave optional.',
    emits: {
      entity: 'folder',
      entityIdFrom: 'id',
      type: 'drive.folder-renamed',
      schemaVersion: 1,
      piiClass: 'none',
      payload: ['id', 'path'],
    },
  },

  /**
   * Trash a file: recoverable, and not a delete. The bytes stay in the attachment
   * store and the version chain is intact — what changes is that every read but the
   * trash listing refuses it: `list-folder`, `search`, `get-file`, `file-versions` and
   * `file-text` all behave as though it were gone, and `record-version` refuses to
   * write to it. `not_found` rather than a state-specific error, because an error that
   * distinguished "trashed" from "never existed" would hand back the existence of
   * something the caller was not shown.
   *
   * Purging (dropping the attachment and the extracted text) is a retention concern and
   * deliberately not here.
   */
  /**
   * Move a file to another folder.
   *
   * **Access follows the move**, which is the decision recorded on #75: dragging a file
   * into a folder the family can read means the family can read it, because that is what
   * the gesture means to the person making it. The kernel's `relink` is what makes that
   * true — one atomic replace, so a grant above the old parent stops reaching the file and
   * one above the new parent starts, with no instant in between where it has no parent at
   * all. It tombstones the old edge rather than deleting it and emits `entity.relinked`, so
   * "who could reach this on which date" stays answerable.
   *
   * **Two entity checks, which is why this declares `narrows` rather than a single
   * `permission`.** A move needs write where the file is GOING and write where it is
   * LEAVING, and the declaration format carries one entity. Declaring only the
   * destination would be a partial truth in the artifact the permission registry is
   * derived from — and the conformance kit is right to refuse it: it grants the declared
   * key on the declared entity and expects the operation to proceed.
   *
   * Only the destination would also be a hole rather than a simplification. Access
   * follows a move, so a caller with write on a folder they can read could pull a file
   * out of one they cannot, and reading it afterwards would be legitimate — a way to
   * grant yourself access to content nobody shared. Both checks, and the reason written
   * where the next reader meets it.
   */
  'drive/move-file': {
    summary: 'Move a file into another folder',
    narrows: {
      reason: 'Checks drive:write on BOTH folders — where the file is going and where it is leaving',
      checks: ['drive:write'],
    },
    input: z.object({ fileId: z.string(), folderId: z.string() }),
    output: changedFile,
    http: { method: 'POST', path: '/files/{fileId}/move' },
    emits: {
      entity: 'file',
      entityIdFrom: 'id',
      type: 'drive.file-moved',
      schemaVersion: 1,
      piiClass: 'none',
      payload: ['id', 'folder_id'],
    },
  },

  /**
   * Move a folder, and everything under it, to another parent.
   *
   * Two things happen and both matter: the parent edge is relinked, so access follows for
   * the whole subtree at once, and the descendants' derived paths are re-written the way
   * `rename-folder` already does. A move into the folder's own descendant is refused — by
   * the kernel, which knows the edge graph, and again here, because the path rewrite would
   * otherwise build a cycle before the kernel ever saw it.
   *
   * `narrows` for the same reason as `move-file`: write is checked on the destination
   * parent AND on the parent being left, and one declared entity cannot say that.
   */
  'drive/move-folder': {
    summary: 'Move a folder into another folder',
    narrows: {
      reason: 'Checks drive:write on BOTH parents — the destination and the one being left',
      checks: ['drive:write'],
    },
    input: z.object({ folderId: z.string(), parentId: z.string() }),
    output: changedFolder,
    http: { method: 'POST', path: '/folders/{folderId}/move' },
    emits: {
      entity: 'folder',
      entityIdFrom: 'id',
      type: 'drive.folder-moved',
      schemaVersion: 1,
      piiClass: 'none',
      payload: ['id', 'parent_id', 'path'],
    },
  },

  /**
   * Delete a folder and all in it, in a space whose files live at a source that can. There is no such
   * thing for a folder that lives here: its files are trashed one by one.
   */
  'drive/delete-folder': {
    summary: 'Delete a folder from the storage the space is connected to',
    mcp: { description: 'Delete a folder with all in it. ' + PERSON_DELETES },
    permission: { key: 'drive:write', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string(), ...confirmed, ...seen }),
    /**
     * No `change`: the storage never had it, so it is gone already. `kept`: the storage has not got it
     * either, but it stays for files deleted from it, and this says why. Only for a folder just the
     * space's owners see, so only to those who may see it.
     */
    output: z.object({ id: z.string(), change: sourceChange.optional(), kept: z.string().optional() }),
    http: { method: 'DELETE', path: '/folders/{folderId}' },
    emits: { entity: 'folder', entityIdFrom: 'id', type: 'drive.folder-checked', schemaVersion: 1, piiClass: 'none', payload: ['id'] },
  },
  /** What a folder holds at any depth, as a person is told before they move or delete it. */
  'drive/folder-contents': {
    summary: 'Count what a folder holds',
    permission: { key: 'drive:read', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string() }),
    output: z.object({
      files: z.number().int(), folders: z.number().int(),
      /** Files Canopy holds a copy of. */
      copies: z.number().int(),
      /** Files and empty folders: what a source's limit counts. */
      objects: z.number().int(),
      /** The storage has neither the folder nor anything in it. */
      here: z.boolean(),
      /** Stands for what is in it: sent back with a delete, so that nothing added since goes too. */
      seen: z.string(),
    }),
    http: { method: 'GET', path: '/folders/{folderId}/contents' },
  },
  /** The changes on their way to the space's source, and the failed ones nobody has answered yet. */
  'drive/source-changes': {
    summary: 'List changes on their way to the space\'s source',
    permission: { key: 'drive:read', entity: 'folder', resolved: 'each change by the file or folder it is about; a reason naming a folder the caller cannot read is left out' },
    input: z.object({}),
    output: z.object({ changes: z.array(sourceChange) }),
    http: { method: 'GET', path: '/source/changes' },
  },
  /**
   * Try a failed change again, under another name where one is given, or put it away. To put away a
   * delete that still waits is to undo it.
   */
  'drive/answer-source-change': {
    summary: 'Try a failed change again, or put it away',
    permission: { key: 'drive:write', entity: 'folder', resolved: 'the file or folder the change is about; a retry is checked like the change itself' },
    input: z.object({ changeId: z.string(), answer: z.enum(['retry', 'dismiss']), name: segment.optional(), ...confirmed, ...seen }),
    mcp: { description: 'Try a failed rename, move or new folder in a connected space again, or put a failed change away. Trying a delete again is refused: a person has to do that in Canopy.' },
    output: z.object({ change: sourceChange.nullable() }),
    http: { method: 'POST', path: '/source/changes/{changeId}' },
  },

  'drive/trash-file': {
    summary: 'Move a file to the trash; in a space connected to its own storage, delete it there for good',
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string(), [CONFIRM_ARG]: z.enum([DELETE_CONFIRMED, DELETE_UNDOABLE]).optional() }),
    mcp: { description: 'Move a file to the trash, from which it can be restored. ' + PERSON_DELETES },
    output: changedFile,
    http: { method: 'DELETE', path: '/files/{fileId}' },
    emits: {
      entity: 'file',
      entityIdFrom: 'id',
      type: 'drive.file-trashed',
      schemaVersion: 1,
      piiClass: 'none',
      payload: ['id', 'folder_id'],
    },
  },

  /**
   * Put a trashed file back.
   *
   * This cannot conflict, and that is a consequence of the trash rather than a gap: a
   * trashed file KEEPS its name, because `(folder_id, name)` is unique regardless of
   * state — so `ensure-file` and `rename-file` both refuse a name the trash holds, and
   * nothing can have taken it meanwhile. Freeing the name on trash instead would need
   * the uniqueness to become partial, which contradicts the declared `key`.
   */
  'drive/restore-file': {
    summary: 'Restore a file from the trash',
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string() }),
    output: driveEntities.file.fields,
    http: { method: 'POST', path: '/files/{fileId}/restore' },
    emits: {
      entity: 'file',
      entityIdFrom: 'id',
      type: 'drive.file-restored',
      schemaVersion: 1,
      piiClass: 'none',
      payload: ['id', 'folder_id'],
    },
  },

  /**
   * What is in the trash, scope-wide rather than per folder: a trashed file's folder
   * is where it will go back to, not where a person looks for it.
   *
   * Visibility is a per-row proof walk, so the page may come back short — the same
   * shape `drive/list-folders` uses, for the same reason: what a caller may see is
   * decided by the checker, never by a WHERE clause on ownership.
   */
  'drive/list-trash': {
    summary: 'The files in the trash',
    narrows: {
      reason: 'Returns only trashed files the caller may read',
      checks: ['drive:read'],
    },
    output: driveEntities.file.fields,
    paged: { sortKey: 'id' },
    http: { method: 'GET', path: '/trash' },
  },

  'drive/file-versions': {
    summary: "A file's versions, newest first",
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string() }),
    output: driveEntities.file_version.fields,
    paged: { sortKey: 'id' },
    http: { method: 'GET', path: '/files/{fileId}/versions' },
  },

  'drive/add-comment': {
    summary: 'Post a comment as the reader, preserving legacy viewer semantics',
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string(), body: z.string().trim().min(1).max(10000) }),
    output: driveEntities.file_comment.fields.extend({ authorLabel: z.string(), canDelete: z.boolean() }),
    http: { method: 'POST', path: '/files/{fileId}/comments' },
    emits: {
      entity: 'file', entityIdFrom: 'file_id', type: 'drive.comment-added', schemaVersion: 1,
      piiClass: 'pseudonymous', subjectId: 'author', payload: ['id', 'file_id', 'author'],
    },
  },

  'drive/delete-comment': {
    summary: 'Delete a comment as its author or a file moderator',
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string(), commentId: z.string() }),
    output: driveEntities.file_comment.fields,
    http: { method: 'DELETE', path: '/files/{fileId}/comments/{commentId}' },
    emits: {
      entity: 'file', entityIdFrom: 'file_id', type: 'drive.comment-deleted', schemaVersion: 1,
      piiClass: 'pseudonymous', subjectId: 'author', payload: ['id', 'file_id', 'author'],
    },
  },

  'drive/list-comments': {
    summary: 'Read a live file comment thread, oldest first',
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string() }),
    output: driveEntities.file_comment.fields.extend({ authorLabel: z.string(), canDelete: z.boolean() }),
    paged: { sortKey: 'id' },
    http: { method: 'GET', path: '/files/{fileId}/comments' },
  },

  'drive/file-details': {
    summary: 'Read a live file description and labels',
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string() }), output: fileDetails,
    http: { method: 'GET', path: '/files/{fileId}/details' },
  },

  'drive/update-file-details': {
    summary: 'Replace a description and labels if their revision still matches',
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({
      fileId: z.string(), description: z.string().max(10000),
      labels: z.array(z.string().trim().min(1).max(100)).max(20),
      expectedRevision: z.number().int().nonnegative(),
      /** Refuse with `conflict` unless this is still the current version — for details derived from the content. */
      expectedVersionId: z.string().optional(),
    }),
    output: fileDetails,
    http: { method: 'PATCH', path: '/files/{fileId}/details' },
    patchException: 'Description and labels are replaced together under expectedRevision; a partial edit without the revision would bypass the stale-edit check.',
    emits: {
      entity: 'file', entityIdFrom: 'fileId', type: 'drive.file-details-updated', schemaVersion: 1,
      piiClass: 'none', payload: ['fileId', 'revision'],
    },
  },

  /** Put a file in one of the space's categories, or none. The AI's choice never replaces a person's. */
  'drive/set-file-category': {
    summary: 'Set or clear a file category',
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({
      fileId: z.string(), category: categoryId.nullable(), source: z.enum(['ai', 'person']).default('person'),
      confidence: z.number().min(0).max(1).optional(),
      /** For the AI: refuse with `conflict` unless this is still the current version. */
      expectedVersionId: z.string().optional(),
    }),
    output: z.object({ fileId: z.string(), category: fileCategory.nullable(), changed: z.boolean() }),
    http: { method: 'PUT', path: '/files/{fileId}/category' },
    emits: { entity: 'file', entityIdFrom: 'fileId', type: 'drive.file-classified', schemaVersion: 1, piiClass: 'none', payload: ['fileId'] },
  },

  /**
   * Give a file a better name to show, without renaming it. The AI's call stores a suggestion
   * for the version it read (null takes it back); a person's pins a name (null unpins, and the
   * suggestion shows again). A pin is never replaced by the AI, and the file's own `name` —
   * what WebDAV and a connector see — is never touched, so this works in a
   * connected space that cannot be renamed.
   */
  'drive/set-file-name': {
    summary: 'Suggest or pin a display name for a file',
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({
      fileId: z.string(),
      name: segment.pipe(z.string().max(200)).nullable(),
      source: z.enum(['ai', 'person']).default('person'),
      /** For the AI: refuse with `conflict` unless this is still the current version. */
      expectedVersionId: z.string().optional(),
    }),
    output: z.object({ fileId: z.string(), file: driveEntities.file.fields, changed: z.boolean() }),
    http: { method: 'PUT', path: '/files/{fileId}/display-name' },
    emits: { entity: 'file', entityIdFrom: 'fileId', type: 'drive.file-named', schemaVersion: 1, piiClass: 'none', payload: ['fileId'] },
  },

  /** Send a file whose earlier send to a3doc failed, again. Carries the failed request, so nothing is filed twice. */
  'drive/retry-source-send': {
    summary: 'Send a file to a3doc again after a failure', permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string() }),
    output: z.object({ id: z.string(), ...fileSourceWriteRequest.shape, alsoIn: z.array(z.string()), retryOf: z.string().optional() }),
    http: { method: 'POST', path: '/files/{fileId}/retry-send' },
    emits: { entity: 'file', entityIdFrom: 'id', type: 'a3doc.files-requested', schemaVersion: 1, piiClass: 'none', payload: ['directory', 'files', 'conflict', 'alsoIn', 'retryOf'] },
  },

  /**
   * Forget a space-local flow: once the runner has moved it out (`deliveries: false`, its history
   * stays), or when the flow is deleted (its history here goes too).
   */
  'drive/delete-flow': {
    summary: 'Delete a flow record', permission: 'drive:manage',
    input: z.object({ id: z.string(), deliveries: z.boolean().default(true) }), output: z.object({ ok: z.literal(true) }),
  },
  /** What flows did to files here, newest first: their history, and the proposals waiting for a decision. */
  'drive/flow-deliveries': {
    summary: 'List flow deliveries', permission: 'drive:manage',
    input: z.object({ flowId: z.string().optional(), fileId: z.string().optional(), state: deliveryState.optional(), limit: z.number().int().min(1).max(200).optional() }),
    output: z.object({ deliveries: z.array(flowDelivery) }),
  },
  /** For the runner: flows still kept in this space from before flows moved out of spaces. Never served over HTTP. */
  'drive/legacy-flows': {
    summary: 'Read space-local flows to move them out', permission: 'drive:manage',
    output: z.object({ flows: z.array(legacyFlow) }),
  },
  /**
   * Hand the platform one model call's usage line, unchanged from the model host. Any member may:
   * the call ran on this space's behalf and cost money whoever made it. The line must name this
   * space (the platform refuses another's), and the same line is recorded once however often it is sent.
   * NO `http`, and `mcp: false`: the platform trusts the line as sent, so only the worker may submit one
   * (see `routes.test.ts` and `assistant-mcp.test.ts`, which pin that it is neither a route nor a tool).
   */
  'drive/record-model-usage': {
    summary: 'Report one model call to the platform ledger', permission: 'drive:read', mcp: false,
    input: z.object({ line: modelUsageLine }),
    output: z.object({ recorded: z.boolean() }),
  },
  /**
   * For the sweeper: raise the model usage lines that were held back by the pending cap, now that the
   * platform may have drained. Without it the end of a burst waits for the next model call in the space.
   * No `http`, `mcp: false`, like `drive/record-model-usage`.
   */
  'drive/release-model-usage': {
    summary: 'Raise model usage lines held back by the pending cap', permission: 'drive:manage', mcp: false,
    input: z.object({}),
    output: z.object({ raised: z.number().int(), waiting: z.number().int() }),
  },
  /** For the runner: whether there is anything to do here — queued arrivals, or space-local flows to move out. */
  'drive/automation-pending': {
    summary: 'Count queued automation work', permission: 'drive:manage',
    output: z.object({ queued: z.number().int(), legacyFlows: z.number().int() }),
  },
  /** For the runner: the oldest queued items, with each file as it is now. */
  'drive/automation-claim': {
    summary: 'Read queued automation work', permission: 'drive:manage',
    input: z.object({ limit: z.number().int().min(1).max(100).optional() }),
    output: z.object({ items: z.array(automationItem) }),
  },
  /** For the runner: drop queued items up to and including `upTo`, once they are handled. */
  'drive/automation-ack': {
    summary: 'Drop handled automation work', permission: 'drive:manage',
    input: z.object({ upTo: z.number().int() }), output: z.object({ dropped: z.number().int() }),
  },
  /** One file as the runner needs it. */
  'drive/file-facts': {
    summary: 'Read one file for the automation runner', permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string() }), output: fileFacts,
  },
  /** For a scheduled run or "run on existing files": live files whose current version arrived after `since`. */
  'drive/flow-candidates': {
    summary: 'List files a flow may act on', permission: 'drive:manage',
    input: z.object({ since: z.string().nullable(), after: z.string().optional(), limit: z.number().int().min(1).max(200).optional() }),
    output: z.object({ files: z.array(fileFacts), next: z.string().nullable() }),
  },
  /** Record what a flow did to one version of a file. `expect` guards the move (a proposal approved once, a run claimed once). */
  'drive/record-flow-delivery': {
    summary: 'Record a flow delivery', permission: 'drive:manage',
    input: z.object({
      flowId: z.string(), fileId: z.string(), versionId: z.string(), state: deliveryState,
      detail: z.record(z.string(), z.unknown()).optional(), expect: z.array(deliveryState.or(z.literal('none'))).optional(),
    }),
    output: z.object({ delivery: flowDelivery.nullable(), changed: z.boolean(), previous: deliveryState.or(z.literal('none')) }),
  },
  /** A file a flow is copying in: recorded before its bytes, so its arrival never starts another flow. Again with a later version, the same flow's mark moves to it. */
  'drive/record-file-origin': {
    summary: 'Record which flow copied a file in', permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({
      fileId: z.string(), flowId: z.string(), sourceScope: z.string(), sourceFileId: z.string(), sourceVersionId: z.string(),
      /** Take the mark off again: someone else's content got to this file first. */
      release: z.boolean().optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },

  /**
   * For the worker's entity extraction: what a model read in one version, as suggestions. Checked
   * against the vocabulary here, not trusted from the caller; never served over HTTP.
   */
  'drive/record-graph-suggestions': {
    summary: 'Record suggested graph claims read from a file version',
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: graphExtraction,
    output: z.object({ suggested: z.number().int(), corroborated: z.number().int(), dropped: z.number().int(), entities: z.number().int() }),
  },
  /** What was read from a file: its open suggestions and what has been decided about them. */
  'drive/file-graph': {
    summary: 'Read the graph claims read from a file',
    mcp: { description: "What Memory read in one document: the facts in it about people, companies and places, with their status, and the document's own fields (`readings`: date, number, total). Use it when asked what a document says, or for the file behind a fact from drive_search-memory." },
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string() }),
    output: z.object({ claims: z.array(graphClaim), readings: z.array(documentReading), canWrite: z.boolean() }),
    http: { method: 'GET', path: '/files/{fileId}/graph' },
  },
  /**
   * Keep an earlier value as history, accept a current fact, reject a suggestion, or say that its
   * wording means the same as the current value (`same`): the current value stays, the wording
   * becomes an alias of that one fact, and the document one more source of it.
   */
  'drive/decide-graph-claims': {
    summary: 'Accept, reject, keep earlier or keep as the same meaning graph claims',
    mcp: { description: 'Decide suggested Memory facts of one document: accept, reject, keep as an earlier value, or same, when the person says the suggested wording means the same as the current value: the current value stays and the document becomes a source of it. Only when the person asks for that decision; you may suggest same in conversation, never choose it yourself. Take the claim ids and their `reviewToken`s (as `expected`, required for earlier and same) from drive_file-graph or drive_graph-suggestions. `accept`, `reject` and `same` answer an `undoId`: drive_correct-graph-fact with `action: undo` takes the whole decision back.' },
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({
      fileId: z.string(), claimIds: z.array(z.string()).min(1).max(100), decision: z.enum(['accept', 'reject', 'earlier', 'same']),
      /** Explicit, guarded replacement of the current value, never a bulk default. */
      replaceCurrent: z.boolean().optional(),
      /** One file-graph token per claim, in claimIds order. All must still match. */
      expected: z.array(z.string().length(64)).max(100).optional(),
      /** One exact statement in several files. Requires a token and access for every source. */
      sourceFiles: z.array(z.string()).min(1).max(100).optional(),
    }),
    output: z.object({
      changed: z.number().int(), claims: z.array(graphClaim),
      /** For `accept`, `reject` and `same`: the whole change, for `drive/correct-graph-fact` `{ action: 'undo', groupId }`. */
      undoId: z.string().optional(),
    }),
    http: { method: 'POST', path: '/files/{fileId}/graph/decisions' },
  },
  'drive/manage-address-aliases': {
    summary: 'Link, label or unlink address spellings in this space or undo a change',
    mcp: { description: 'Say that two spellings in Memory are the same address, choose the spelling to show, or undo that. Only when the person asks for that change. Spellings and tokens come from drive_graph-entity with `profile: true`.' },
    permission: 'drive:write',
    input: z.object({ edit: z.discriminatedUnion('action', [
      z.object({ action: z.literal('undo'), changeId: z.string(), revision: z.string() }),
      z.object({ action: z.enum(['link', 'unlink', 'label']), anchor: z.string(), revision: z.string(),
        spelling: z.string().optional(), preferred: z.string().trim().min(1).max(400).optional(),
        sources: z.array(z.object({ id: z.string(), expected: z.string(), revision: z.string() })).max(100),
        earlier: z.boolean().optional(), confirmDifferences: z.boolean().optional() }),
    ]) }),
    output: z.object({ changeId: z.string().optional(), revision: z.string() }),
    http: { method: 'POST', path: '/graph/addresses' },
  },
  'drive/correct-graph-fact': {
    summary: 'Correct a fact from a document or undo a correction',
    mcp: { description: 'Add, change or withdraw one Memory fact of a document, or undo that. Only when the person asks for that change. Claim ids and `editToken`s (as `expected`) come from drive_file-graph.' },
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({
      fileId: z.string(),
      edit: z.discriminatedUnion('action', [
        z.object({ action: z.literal('moveIdentifier'), destination: z.string().min(1),
          sources: z.array(z.object({ fileId: z.string(), claims: z.array(z.object({
            id: z.string(), expected: z.string().length(64),
          })).min(1) })).min(1).max(100) }),
        z.object({ action: z.literal('reopenIdentifier'), claimId: z.string(), expected: z.string().length(64) }),
        z.object({ action: z.literal('employer'), claimId: z.string(), expected: z.string(), evidence: z.string().nullable(),
          replaceTitles: z.array(z.object({id: z.string(), expected: z.string()})).min(1).optional() }),
        z.object({ action: z.literal('add'), versionId: z.string(), fact: manualFact }),
        z.object({ action: z.literal('change'), versionId: z.string(), claimId: z.string(), expected: z.string(), fact: manualFact }),
        z.object({ action: z.enum(['source', 'false', 'undoEarlier']), claimId: z.string(), expected: z.string() }),
        /** A fact accepted automatically back to a suggestion; it is then never accepted automatically again. */
        z.object({ action: z.literal('notAutomatic'), claimId: z.string(), expected: z.string() }),
        /** A person confirms a fact so far accepted automatically: it is theirs then, as if they had accepted it. */
        z.object({ action: z.literal('confirmAutomatic'), claimId: z.string(), expected: z.string() }),
        z.object({ action: z.literal('undo'), groupId: z.string() }),
      ]),
    }),
    output: z.object({ undoId: z.string().optional() }),
    http: { method: 'POST', path: '/files/{fileId}/graph/correct' },
  },
  'drive/remove-graph-entity': {
    summary: 'Remove an entity from Memory or undo its removal',
    mcp: { description: 'Hide a person, company or place from Memory, or undo that. Only when the person asks for it. `expected` is the `removalToken` from drive_graph-entity with `profile: true`; to undo, the `undoId` this answered.' },
    permission: 'drive:write',
    input: z.object({ entityId: z.string(), expected: z.string(), undo: z.boolean().optional() }),
    output: z.object({ undoId: z.string().optional() }),
    http: { method: 'POST', path: '/graph/entities/{entityId}/remove' },
  },
  /**
   * Accepting facts when documents agree (`src/agreement.ts`): what turning it on would accept,
   * counted over every waiting suggestion the reader may decide, with examples and near misses.
   * Changes nothing.
   */
  'drive/agreement-preview': {
    summary: 'Preview accepting Memory facts that several documents agree on',
    permission: 'drive:write',
    input: z.object({}),
    output: agreementPreview,
    http: { method: 'GET', path: '/graph/agreement' },
  },
  /**
   * Turn the rule on or off. On applies it to waiting suggestions too, `AGREEMENT_BATCH` facts per
   * call: call again with `continue` while `more`. Off with `revert` puts every automatic acceptance back as a suggestion.
   * `continue` leaves the setting alone and answers `stopped` when it is no longer `enabled`.
   */
  'drive/set-agreement': {
    summary: 'Turn accepting Memory facts that several documents agree on on or off',
    permission: 'drive:manage',
    input: z.object({ enabled: z.boolean(), revert: z.boolean().optional(), continue: z.boolean().optional() }),
    output: z.object({ enabled: z.boolean(), applied: z.number().int(), withdrawn: z.number().int(), more: z.boolean(), stopped: z.boolean().optional() }),
    http: { method: 'POST', path: '/graph/agreement' },
  },
  /** The space's review queue: open statements from readable files, prioritized for review. */
  'drive/graph-suggestions': {
    summary: 'List open graph suggestions',
    mcp: { description: 'The Memory facts of a space that wait for review: read from documents, confirmed by nobody. Use it when asked what there is to review, not to look somebody up.' },
    permission: 'drive:read',
    input: z.object({ limit: z.number().int().min(1).max(100).optional() }),
    output: z.object({ claims: z.array(graphClaim) }),
    http: { method: 'GET', path: '/graph/suggestions' },
  },
  /**
   * The review queue by person, company or place: every waiting fact of each one, complete, from
   * documents the reader can open. Most documents and surest readings first; `total` counts the same way.
   */
  'drive/entity-review': {
    summary: 'List waiting Memory facts grouped by person, company or place',
    permission: 'drive:read',
    input: z.object({ offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(25).optional() }),
    output: z.object({ total: z.number().int(), entities: z.array(z.object({
      id: z.string(), documents: z.number().int(), claims: z.array(graphClaim),
    })) }),
    http: { method: 'GET', path: '/graph/review/entities' },
  },
  /** One entity: what is known about it, which documents it is in, and who or what it connects to. */
  'drive/graph-entity': {
    summary: 'Read one graph entity with its claims and connections',
    mcp: { description: 'Everything Memory has on one person, company or place, by the `id` drive_search-memory gave: its facts with quotes, the documents it appears in and who it is connected to. Pass `profile: true` for earlier and rejected values too: a fact with status `superseded` or `rejected` is not current.' },
    permission: 'drive:read',
    input: z.object({ entityId: z.string(), depth: z.number().int().min(1).max(4).optional(),
      profile: z.boolean().optional().describe('Also earlier and rejected values.') }),
    output: z.object({
      entity: graphEntity, claims: z.array(graphClaim), connections: z.array(graphConnection),
      appearances: z.array(graphClaim).optional(), removalToken: z.string().optional(),
    }),
    http: { method: 'GET', path: '/graph/entities/{entityId}' },
  },
  /** The people, companies and places the caller's readable documents name, for finding the ones that are the same. */
  'drive/graph-entities': {
    summary: 'List graph entities',
    mcp: { description: "List the people, companies and places in a space's Memory, by type and name, to browse or count them. To find one by name use drive_search-memory. The list is cut at `limit`: while `truncated` is true, pass `nextCursor` as `cursor` for the rest." },
    permission: 'drive:read',
    input: z.object({
      limit: z.number().int().min(1).max(500).optional(),
      facts: z.enum(['entity', 'document']).optional().describe('List decided facts instead, by what they are about. Continue those with `afterFacts`.'),
      afterFacts: z.string().optional(),
      cursor: z.string().max(1000).optional().describe('Continue the list: the `nextCursor` it answered. Not with `facts`.'),
    }),
    output: z.object({
      entities: z.array(graphEntitySummary), canMerge: z.boolean(),
      /** Whether the list was cut, at `limit` or by how much one call reads, and where to go on. */
      truncated: z.boolean().optional(), nextCursor: z.string().optional(),
      groups: z.array(factGroup).optional(), nextFacts: z.string().optional(), scanLimited: z.boolean().optional(),
    }),
    http: { method: 'GET', path: '/graph/entities' },
  },
  /**
   * Find people, organisations and places by name or merged name, with what is known about each.
   * In-scope only: an assistant asks it through `drive_search-memory`, over every space it may.
   */
  'drive/find-in-memory': {
    summary: 'Find people, organizations and places in Memory by name',
    permission: 'drive:read',
    input: memorySearchInput,
    output: memorySearchResult,
  },
  /**
   * Two or more entities are one: everything said about `mergeIds` moves to `entityId`, and their
   * names find it from then on. Refused across types, and when both carry a different accepted
   * value for an identifier that never changes (two VAT numbers are two companies).
   */
  'drive/merge-graph-entities': {
    summary: 'Merge graph entities into one',
    mcp: { description: 'Make two or more entries in Memory one, when they are the same person, company or place. It cannot be undone. Only when the person asks for that merge.' },
    permission: 'drive:write',
    input: z.object({ entityId: z.string(), mergeIds: z.array(z.string()).min(1).max(20), strictIds: z.boolean().optional() }),
    output: graphMergeResult,
    http: { method: 'POST', path: '/graph/entities/{entityId}/merge' },
  },

  /**
   * The space's tasks (`spec/scheduling.ts`): open ones first, soonest due first, then those with
   * no date. `show: 'all'` adds the most recently finished. Space-wide: read with the space.
   * `me` is the caller's principal here, so a list can tell which tasks are theirs.
   *
   * `listId` reads one list; left out, every to-do list but no shopping list. `projectId` reads a
   * project's tasks and its things to buy, on whichever lists they are. `lists` are the
   * space's lists beside its own, whichever is read. `settings` say how far ahead the list looks:
   * every open task is returned, and a reader shows what is not yet due to be seen as Later.
   */
  'drive/list-tasks': {
    summary: "List the space's tasks",
    permission: 'drive:read',
    input: z.object({
      show: z.enum(['open', 'all']).optional(), listId: z.string().min(1).max(100).optional(),
      projectId: z.string().min(1).max(100).optional().describe("A project's tasks and things to buy, on any list"),
    }),
    output: z.object({
      tasks: z.array(task),
      /** Every step of the tasks read, done or not, for their checklists (`spec/task-work.ts`). */
      steps: z.array(task),
      lists: z.array(taskList), settings: taskSettings, canWrite: z.boolean(), me: z.string(),
    }),
    http: { method: 'GET', path: '/tasks' },
  },
  /**
   * One task with what belongs to it (`spec/task-work.ts`): its steps in checklist order, what it
   * is linked to, and its log, oldest first. A step reads the same way, with no steps. A long log
   * comes in pages: `hasMoreActivity` says there is more, read with `activityAfter: activityCursor`.
   */
  'drive/get-task': {
    summary: 'Read a task with its steps, links and log',
    permission: 'drive:read',
    input: z.object({ taskId: z.string(), activityAfter: z.string().length(26).optional() }),
    output: z.object({
      task, steps: z.array(task), links: z.array(taskLink), activity: z.array(taskActivity),
      activityCursor: z.string().nullable(), hasMoreActivity: z.boolean(), canWrite: z.boolean(),
    }),
    http: { method: 'GET', path: '/tasks/{taskId}' },
  },
  /** Put a task's steps in a new order. Names every step of it, so a step added meanwhile is not lost. */
  'drive/reorder-steps': {
    summary: "Reorder a task's steps",
    permission: 'drive:write',
    input: reorderStepsInput,
    output: z.object({ steps: z.array(task) }),
    http: { method: 'PUT', path: '/tasks/{taskId}/steps' },
  },
  /** Write in a task's log ("Ringde verkstaden, återkommer fredag"), optionally with a document of the space attached. */
  'drive/add-task-note': {
    summary: "Add a note to a task's log",
    permission: 'drive:write',
    input: addTaskNoteInput,
    output: taskActivity,
    http: { method: 'POST', path: '/tasks/{taskId}/notes' },
  },
  /** Take back a note one wrote. The log keeps that a note was taken back. */
  'drive/delete-task-note': {
    summary: 'Remove a note you wrote from a task',
    permission: 'drive:write',
    input: z.object({ taskId: z.string(), noteId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: 'DELETE', path: '/tasks/{taskId}/notes/{noteId}' },
  },
  /** Link a task to what it is about: a document of the space (`kind: 'file'`) for now. Linking it twice is one link. */
  'drive/link-task': {
    summary: 'Link a document to a task',
    permission: 'drive:write',
    input: linkTaskInput,
    output: taskLink,
    http: { method: 'POST', path: '/tasks/{taskId}/links' },
  },
  'drive/unlink-task': {
    summary: 'Take a link off a task',
    permission: 'drive:write',
    input: z.object({ taskId: z.string(), linkId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: 'DELETE', path: '/tasks/{taskId}/links/{linkId}' },
  },
  /** The tasks a document is linked to, open first: what its details show under Tasks. */
  'drive/file-tasks': {
    summary: 'Read the tasks a document is linked to',
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string() }),
    output: z.object({ tasks: z.array(task.extend({ linkId: z.string() })), canWrite: z.boolean() }),
    http: { method: 'GET', path: '/files/{fileId}/tasks' },
  },
  /**
   * Every task's log after `after`, oldest first: what a device reads to keep the logs and links
   * of the space's tasks (`foldActivity` in `spec/task-work.ts`), so a task reads offline too.
   */
  'drive/task-activity': {
    summary: "Read the space's task logs after a cursor",
    permission: 'drive:read',
    input: z.object({ after: z.string().length(26).optional(), limit: z.number().int().positive().max(500).optional() }),
    output: taskActivityPage,
    http: { method: 'GET', path: '/task-activity' },
  },
  /** How many days before it is due a task without its own `showFrom` is shown, for the whole space. */
  'drive/update-task-settings': {
    summary: 'Change how far ahead the task list looks',
    permission: 'drive:write',
    input: taskSettings,
    output: taskSettings,
    http: { method: 'PUT', path: '/task-settings' },
  },
  'drive/create-task': {
    summary: 'Add a task to the space',
    permission: 'drive:write',
    input: createTaskInput,
    output: task,
    http: { method: 'POST', path: '/tasks' },
  },
  /**
   * Change a task the caller read: refused as a conflict when someone changed it since (`revision`).
   * Ticking off a repeating task adds the next one (`next`).
   */
  'drive/update-task': {
    summary: 'Change or tick off a task',
    permission: 'drive:write',
    input: updateTaskInput,
    output: updatedTask,
    http: { method: 'PATCH', path: '/tasks/{taskId}' },
    patchException: 'A partial edit names the revision it read; without it two people editing the same entry would silently overwrite each other.',
  },
  'drive/delete-task': {
    summary: 'Remove a task',
    permission: 'drive:write',
    input: z.object({ taskId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: 'DELETE', path: '/tasks/{taskId}' },
  },
  /** A further list for the space: of things to do, or a shopping list. */
  'drive/create-task-list': {
    summary: 'Add a list to the space',
    permission: 'drive:write',
    input: createTaskListInput,
    output: taskList,
    http: { method: 'POST', path: '/task-lists' },
  },
  /** Rename a list, or change what it holds. Refused as a conflict when someone changed it since. */
  'drive/update-task-list': {
    summary: 'Rename or change a list',
    permission: 'drive:write',
    input: updateTaskListInput,
    output: taskList,
    http: { method: 'PATCH', path: '/task-lists/{listId}' },
    patchException: 'A partial edit names the revision it read; without it two people editing the same entry would silently overwrite each other.',
  },
  /** Remove a list and everything on it. The space's own list is not a row and cannot be removed. */
  'drive/delete-task-list': {
    summary: 'Remove a list and what is on it',
    permission: 'drive:write',
    input: z.object({ listId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: 'DELETE', path: '/task-lists/{listId}' },
  },
  /**
   * What a shopping list suggests buying again (`spec/shopping.ts`): items bought at a rhythm
   * that says they are about due, and not on the list now. `known` is every item bought on it
   * before, for completing a name being typed.
   */
  'drive/list-suggestions': {
    summary: 'Suggest what to buy again',
    permission: 'drive:read',
    input: z.object({ listId: z.string() }),
    output: listSuggestions,
    http: { method: 'GET', path: '/task-lists/{listId}/suggestions' },
  },
  /** "Not now" for a suggested item: not suggested again for about one of its rhythms, unless bought. */
  'drive/snooze-suggestion': {
    summary: 'Hold back a suggestion for a while',
    permission: 'drive:write',
    input: z.object({ listId: z.string(), key: z.string().min(1).max(500) }),
    output: z.object({ until: z.string() }),
    http: { method: 'POST', path: '/task-lists/{listId}/snoozes' },
  },
  /**
   * The space's projects (`spec/projects.ts`), active and planned first, each with how much of it
   * is done and how much is still to buy. Space-wide, like its tasks.
   */
  'drive/list-projects': {
    summary: "List the space's projects",
    permission: 'drive:read',
    input: z.object({}),
    output: z.object({ projects: z.array(project), canWrite: z.boolean(), me: z.string() }),
    http: { method: 'GET', path: '/projects' },
  },
  'drive/get-project': {
    summary: 'Read one project',
    permission: 'drive:read',
    input: z.object({ projectId: z.string() }),
    output: project,
    http: { method: 'GET', path: '/projects/{projectId}' },
  },
  /**
   * A new project, with its own shopping list for what it needs bought and its own folder
   * (`Projects/<name>`) in the space's drive for what is found out for it. A space whose drive
   * mirrors a source that cannot make folders gets the project without one.
   */
  'drive/create-project': {
    summary: 'Start a project in the space',
    permission: 'drive:write',
    input: createProjectInput,
    output: project,
    http: { method: 'POST', path: '/projects' },
  },
  /** Change a project the caller read: refused as a conflict when someone changed it since. */
  'drive/update-project': {
    summary: 'Change a project, or its notes',
    permission: 'drive:write',
    input: updateProjectInput,
    output: project,
    http: { method: 'PATCH', path: '/projects/{projectId}' },
    patchException: 'A partial edit names the revision it read; without it two people editing the same entry would silently overwrite each other.',
  },
  /**
   * Remove a project and nothing else: its tasks and things to buy stay where they are without
   * it, its own list stays as a shopping list under its name, and its folder stays in the drive.
   */
  'drive/delete-project': {
    summary: 'Remove a project, keeping its tasks, list and folder',
    permission: 'drive:write',
    input: z.object({ projectId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: 'DELETE', path: '/projects/{projectId}' },
  },
  /** The stores the space shops at, by name, and the kinds of thing each sells. */
  'drive/list-stores': {
    summary: "List the space's stores",
    permission: 'drive:read',
    input: z.object({}),
    output: z.object({ stores: z.array(store), canWrite: z.boolean() }),
    http: { method: 'GET', path: '/stores' },
  },
  'drive/create-store': {
    summary: 'Add a store the space shops at',
    permission: 'drive:write',
    input: createStoreInput,
    output: store,
    http: { method: 'POST', path: '/stores' },
  },
  'drive/update-store': {
    summary: 'Rename a store, or change what it sells',
    permission: 'drive:write',
    input: updateStoreInput,
    output: store,
    http: { method: 'PATCH', path: '/stores/{storeId}' },
    patchException: 'A partial edit names the revision it read; without it two people editing the same entry would silently overwrite each other.',
  },
  /** Remove a store. Items pinned to it are no longer pinned, and keep their store type. */
  'drive/delete-store': {
    summary: 'Remove a store',
    permission: 'drive:write',
    input: z.object({ storeId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: 'DELETE', path: '/stores/{storeId}' },
  },
  /**
   * Every open thing to buy in the space, on every shopping list and for every project, with the
   * lists, projects and stores needed to sort them by store. A device keeps it to sort them in a
   * shop without a connection.
   */
  'drive/shopping': {
    summary: 'Everything still to buy in the space',
    permission: 'drive:read',
    input: z.object({
      after: z.string().min(1).max(200).optional().describe("The previous page's `next`: the items after those, with the same lists, projects and stores"),
    }),
    output: shoppingRead,
    http: { method: 'GET', path: '/shopping' },
  },
  /**
   * Standing in a store: every unbought item, on every shopping list and for every project, that
   * this store sells (by type, or pinned to it), under the project or list it is for. Ticking one
   * off is `drive/update-task` on the item itself.
   */
  'drive/store-view': {
    summary: 'What to buy in one store',
    permission: 'drive:read',
    input: z.object({ storeId: z.string() }),
    output: storeView,
    http: { method: 'GET', path: '/stores/{storeId}/items' },
  },
  /**
   * What the space's calendar shows between two local dates (`to` exclusive): its events, and
   * the open tasks due in that window. Timed events are read a day wider on each side, because
   * a local day is not a UTC day; the client places each one in its own zone.
   */
  'drive/calendar': {
    summary: "Read the space's calendar between two dates",
    permission: 'drive:read',
    input: calendarWindow,
    output: z.object({ events: z.array(calendarEvent), tasks: z.array(task), canWrite: z.boolean(), me: z.string() }),
    http: { method: 'GET', path: '/calendar' },
  },
  'drive/create-event': {
    summary: "Add an event to the space's calendar",
    permission: 'drive:write',
    input: createEventInput,
    output: calendarEvent,
    http: { method: 'POST', path: '/events' },
  },
  /** Move or change an event the caller read: refused as a conflict when someone changed it since. */
  'drive/update-event': {
    summary: 'Move or change a calendar event',
    permission: 'drive:write',
    input: updateEventInput,
    output: calendarEvent,
    http: { method: 'PATCH', path: '/events/{eventId}' },
    patchException: 'A partial edit names the revision it read; without it two people editing the same entry would silently overwrite each other.',
  },
  'drive/delete-event': {
    summary: 'Remove a calendar event',
    permission: 'drive:write',
    input: z.object({ eventId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: 'DELETE', path: '/events/{eventId}' },
  },

  /**
   * The space's contacts (`spec/contacts.ts`), by name. `query` finds words in a name,
   * organisation, email or phone. Space-wide: read with the space.
   */
  'drive/list-contacts': {
    summary: "List the space's contacts",
    permission: 'drive:read',
    input: listContactsInput,
    output: z.object({ contacts: z.array(contact), canWrite: z.boolean() }),
    http: { method: 'GET', path: '/contacts' },
  },
  /** One contact, with how many of the documents the caller can read name them. */
  'drive/get-contact': {
    summary: 'Read one contact',
    permission: 'drive:read',
    input: z.object({ contactId: z.string() }),
    output: contactDetail,
    http: { method: 'GET', path: '/contacts/{contactId}' },
  },
  /**
   * Add a contact. It takes the id of the graph entity it is: `entityId` when given, else one the
   * space's documents already name with one of its emails or its name, else a new one.
   */
  'drive/create-contact': {
    summary: 'Add a contact to the space',
    permission: 'drive:write',
    input: createContactInput,
    output: contact,
    http: { method: 'POST', path: '/contacts' },
  },
  /**
   * Change a contact the caller read: refused as a conflict when someone changed it since. Each
   * property sent replaces the card's; one left out stays as it is.
   */
  'drive/update-contact': {
    summary: 'Change a contact',
    permission: 'drive:write',
    input: updateContactInput,
    output: contact,
    http: { method: 'PATCH', path: '/contacts/{contactId}' },
    patchException: 'A partial edit names the revision it read; without it two people editing the same entry would silently overwrite each other.',
  },
  /** Remove a contact. The graph entity it was stays, with what the documents say about it. */
  'drive/delete-contact': {
    summary: 'Remove a contact',
    permission: 'drive:write',
    input: z.object({ contactId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
    http: { method: 'DELETE', path: '/contacts/{contactId}' },
  },


  'drive/keep-version': {
    summary: 'Mark or unmark a historical version to keep',
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string(), versionId: z.string(), keep: z.boolean() }),
    output: driveEntities.file_version.fields,
    http: { method: 'PATCH', path: '/files/{fileId}/versions/{versionId}' },
    patchException: 'Toggling keep is a single-field command: the flag is the change.',
    emits: {
      entity: 'file', entityIdFrom: 'file_id', type: 'drive.version-kept', schemaVersion: 1,
      piiClass: 'none', payload: ['id', 'keep'],
    },
  },

  'drive/restore-version': {
    summary: 'Restore stored historical content as a new current version',
    permission: { key: 'drive:write', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string(), versionId: z.string() }),
    output: driveEntities.file.fields,
    http: { method: 'POST', path: '/files/{fileId}/versions/{versionId}/restore' },
    emits: {
      entity: 'file', entityIdFrom: 'id', type: 'drive.file-written', schemaVersion: 1,
      piiClass: 'none', payload: ['id', 'folder_id', 'current_version_id'],
    },
  },

  'drive/get-version': {
    summary: 'A live file and one of its historical versions',
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string(), versionId: z.string() }),
    output: z.object({ file: driveEntities.file.fields, version: driveEntities.file_version.fields }),
    http: { method: 'GET', path: '/files/{fileId}/versions/{versionId}' },
  },

  /**
   * The folders directly inside a folder.
   *
   * The drive had no way to list them: its own front end renders one folder of
   * FILES and navigates by id, so nothing ever asked what was underneath. A
   * caller that browses a tree — the portal, which addresses folders by path and
   * shows folders beside files — needs both halves, and this is the missing one.
   */
  'drive/list-folders': {
    summary: 'The folders directly inside a folder',
    permission: { key: 'drive:read', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string() }),
    /** `empty`: no live file at or below the folder, so a client may hide it. */
    output: driveEntities.folder.fields.extend({ empty: z.boolean() }),
    paged: { over: { entity: 'folder', sortable: ['name'], filterable: ['parent_id'] } },
    http: { method: 'GET', path: '/folders/{folderId}/folders' },
  },

  /**
   * The folder at a path — the read that lets a path-addressed caller in.
   *
   * Canopy's portal addresses a folder BY PATH ("Documents/2026"); this drive
   * addresses it by id, on purpose, so a rename stops rewriting every descendant.
   * Something has to bridge the two, and doing it in the caller would mean walking
   * the tree a segment at a time over the network.
   *
   * `resolved` rather than `idFrom`, because the id is not in the input: the
   * handler finds the row and then checks the folder it found, which is the same
   * authority `drive/list-folder` would have demanded for that id. The declaration
   * says so out loud, and the conformance kit records it as undrivable rather than
   * letting it read as a node check.
   */
  'drive/get-folder': {
    summary: 'Read a folder by id, including its current server path',
    permission: { key: 'drive:read', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string() }),
    /** `canWrite` lets a client refuse an upload before sending or buffering its bytes. */
    output: driveEntities.folder.fields.extend({ canManage: z.boolean(), canWrite: z.boolean() }),
    http: { method: 'GET', path: '/folders/{folderId}/metadata' },
  },

  'drive/folder-by-path': {
    summary: 'The folder at a path, or null',
    permission: {
      key: 'drive:read',
      entity: 'folder',
      resolved: 'addressed by path, not id — the handler resolves the row and checks it',
    },
    input: z.object({ path: z.string() }),
    /** Null when nothing is there — indistinguishable from a folder you may not read. */
    output: driveEntities.folder.fields.nullable(),
    http: { method: 'GET', path: '/folders/by-path' },
  },

  /**
   * The live file with this name in a folder, and its current version — or null.
   *
   * For clients that address files by name rather than id, which is how WebDAV works.
   * A refused folder read raises like `list-folder`; only "no live file has that name"
   * answers null. A trashed file still holds its name (`UNIQUE(folder_id, name)`), but it
   * is not returned: every read except the trash listing treats it as gone.
   *
   * No `http` block: the drive's own UI addresses files by id, and the worker's WebDAV
   * route calls this through the scope stub.
   */
  'drive/file-by-name': {
    summary: 'The live file with this name in a folder, or null',
    permission: { key: 'drive:read', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string(), name: segment }),
    output: z
      .object({
        file: driveEntities.file.fields,
        version: driveEntities.file_version.fields.nullable(),
        canWrite: z.boolean(),
      })
      .nullable(),
  },

  /**
   * The live files behind a list of background runs, by file id and by attachment id (a
   * version's `blob_ref`, which is what the kernel's text extraction is keyed on), keeping
   * only the ones the caller may read. What the processing list names its rows with: a run
   * whose file this leaves out is not shown, so the list never says what someone else's
   * file is called, or that it exists.
   *
   * No `http` block: the worker's `/api/jobs` route calls it through the scope stub.
   */
  'drive/resolve-files': {
    summary: 'The readable live files behind these file and attachment ids',
    permission: {
      key: 'drive:read',
      entity: 'file',
      resolved: 'many files at once — the handler checks each one and drops what the caller may not read',
    },
    input: z.object({
      fileIds: z.array(z.string()).max(200).optional(),
      attachmentIds: z.array(z.string()).max(200).optional(),
    }),
    output: z.object({
      files: z.array(z.object({ id: z.string(), name: z.string(), folder_id: z.string() })),
      /** Each readable attachment's file: a version of it, current or not, holds those bytes. */
      attachments: z.array(z.object({ attachmentId: z.string(), fileId: z.string() })),
    }),
  },

  /**
   * A folder's live files with the size and type of their current versions, by name.
   *
   * `list-folder` returns file rows only, so a client that must show sizes for a whole
   * listing (a WebDAV PROPFIND) would otherwise need one `get-file` per file. Keyset
   * pages on name: `after` is the last name of the previous page. No `http` block, for
   * the same reason as `file-by-name`.
   */
  'drive/list-file-entries': {
    summary: 'The live files in a folder with their current version size and type',
    permission: { key: 'drive:read', entity: 'folder', idFrom: 'folderId' },
    input: z.object({
      folderId: z.string(),
      after: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    output: z.object({
      entries: z.array(
        driveEntities.file.fields.extend({ size: z.number().nullable(), mime: z.string().nullable() }),
      ),
      next: z.string().nullable(),
    }),
  },

  'drive/list-mail': {
    summary: 'Forwarded messages in readable folders, newest first, with their readable live parts',
    permission: { key: 'drive:read', entity: 'folder', resolved: 'readable folder trees and independently checked message parts' },
    input: newestPage,
    output: z.object({
      entries: z.array(z.object({
        id: z.string(), received_at: z.string(), folder_id: z.string(), folder_name: z.string(),
        parts: z.array(z.object({
          file_id: z.string(), name: z.string(), mime: z.string().nullable(), size: z.number().nullable(), raw: z.boolean(),
        })),
      })),
      next: z.string().nullable(),
    }),
    http: { method: 'GET', path: '/mail/messages' },
  },
  'drive/list-recent': {
    summary: 'Live files in readable folders, most recently updated first',
    permission: { key: 'drive:read', entity: 'folder', resolved: 'readable folder trees only' },
    input: newestPage,
    output: z.object({ entries: z.array(subtreeFile), next: z.string().nullable() }),
    http: { method: 'GET', path: '/recent' },
  },

  /**
   * Every live file at or below a folder, flat, with where it sits, its labels, its category
   * (and whether a person or Document AI chose it) and its current version's type: everything a
   * metadata view groups on, in one page.
   */
  'drive/list-subtree-files': {
    summary: 'Every live file at or below a folder, with its folder path, labels, category and type',
    permission: { key: 'drive:read', entity: 'folder', idFrom: 'folderId' },
    input: z.object({
      folderId: z.string(),
      after: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }),
    output: z.object({
      entries: z.array(subtreeFile),
      next: z.string().nullable(),
    }),
    http: { method: 'GET', path: '/folders/{folderId}/all-files' },
  },

  /**
   * What extraction found in a file — or `null`, which is its own answer.
   *
   * This read is what makes the state vocabulary usable rather than merely
   * recorded. `null` is "never extracted"; a row with `status: 'empty'` is "we
   * looked and there is no text layer". A UI that cannot tell those apart shows
   * "no results" for both and is lying about one of them.
   *
   * The text itself is deliberately NOT here: it is the document, the caller can
   * already download it, and a status read that drags a novel along is a status
   * read nobody puts in a list view.
   */
  'drive/file-text': {
    summary: 'What extraction found in a file, or null if it was never tried',
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    input: z.object({ fileId: z.string() }),
    /**
     * The kernel's extraction state for the current version (#169). `id` is the
     * attachment the text belongs to; `pending` means extraction is queued.
     */
    output: z.object({
      id: z.string(),
      file_id: z.string(),
      version_id: z.string(),
      status: z.enum(['pending', 'indexed', 'empty', 'unsupported', 'failed']),
      /** Characters held for search; 0 unless `indexed`. */
      chars: z.number(),
      /** The text was cut at the kernel's per-attachment bound. */
      truncated: z.boolean(),
      extracted_at: z.string(),
      detail: z.string().nullable(),
    }).nullable(),
    http: { method: 'GET', path: '/files/{fileId}/text' },
  },

  /**
   * The start of what extraction found — the bounded read `file-text` refuses to be.
   *
   * For a caller that has to read the document rather than show its status: the
   * worker's auto-labelling hands this to a model. `null` unless the current version
   * is `indexed`; `versionId` lets the caller notice the file moved on while it read.
   */
  'drive/file-text-excerpt': {
    summary: 'The first characters of a file’s extracted text, or null if none is indexed',
    permission: { key: 'drive:read', entity: 'file', idFrom: 'fileId' },
    /** `maxChars` defaults to 12 000 — about what a classifier needs to tell a document's kind. */
    input: z.object({ fileId: z.string(), maxChars: z.number().int().min(1).max(50_000).optional() }),
    output: z.object({ versionId: z.string(), text: z.string(), truncated: z.boolean() }).nullable(),
  },

  /**
   * Find files by NAME or by what is inside them, in one ranked list.
   *
   * Two searchable entities feed this — `file.name` since the drive existed, and
   * the kernel's attachment text since #169 — and `SearchHit.rank` exists precisely so
   * a caller can merge two entity types into one list. A filename match and a
   * body match are the same question asked by the person typing.
   *
   * The node-level `drive:read` here is the gate on ASKING; it is not the gate on
   * what comes back. Every hit is re-checked against the file it belongs to
   * before it joins the result, so a principal holding a grant on one folder
   * cannot learn from a ranked list that a document exists in another. The
   * kernel's index answers ids and says to hydrate through your own read path —
   * this is that read path, and the check is what makes it one.
   */
  /**
   * Share a folder with someone, which is the whole of #79.
   *
   * Everything beneath it comes with it: the kernel walks the declared `parents` edge, so a
   * grant on "Papers" reaches every folder and file under it without a row per descendant.
   * That is the design `provision.ts` states — members read the space, writing is granted on
   * a folder — expressed as an operation at last.
   *
   * **Two writes, and the second is only for looking at.** `ctx.grant` is what makes the
   * access real; the row in `drive_folder_shares` exists because nothing can ask the kernel
   * who holds a grant, so a share dialog would otherwise have nothing to show. They commit
   * together — a grant made by an operation that throws never happened — and if they ever
   * part company the row is the one that grants nothing.
   *
   * `drive:manage` on the folder is the gate: sharing is an owner's act on that folder, not
   * a right that comes with being able to write in it. The kernel adds its own bound on top,
   * and it is the one that matters — `ctx.grant` re-checks that the CALLER holds what it is
   * handing out, so no operation can give away more than it has. Delegation, never
   * elevation.
   *
   * Read is not shareable, and its absence is the model: a member already reads the whole
   * space, so "share read" would be a no-op dressed as an action. `drive:read-restricted` is
   * the exception that proves it: on a folder only the space's owners see, it is "Can see",
   * and with it the person does there what their role lets them do everywhere else.
   */
  'drive/share-folder': {
    summary: 'Give someone write or manage on a folder and everything under it, or let them see a folder only owners see',
    permission: { key: 'drive:manage', entity: 'folder', idFrom: 'folderId' },
    input: z.object({
      folderId: z.string(),
      /** Who gets it. A principal, which is why the roster exists to put a name to one. */
      principal: z.string().min(1),
      permission: z.enum(['drive:write', 'drive:manage', 'drive:read-restricted']),
    }),
    output: driveShare,
    http: { method: 'POST', path: '/folders/{folderId}/shares' },
    emits: {
      entity: 'folder',
      entityIdFrom: 'folder_id',
      type: 'drive.folder-shared',
      schemaVersion: 1,
      // The principal is in the payload: "who was given access to what" is the event an
      // audit exists for, and a share event without the grantee says nothing.
      piiClass: 'pseudonymous',
      subjectId: 'principal',
      payload: ['principal', 'permission'],
    },
  },

  /**
   * Take a share back.
   *
   * The same gate and the same pair of writes in reverse. `ctx.revoke` carries the same
   * guardrail as the grant — you may withdraw only what you could have given — so this
   * cannot be used to strip access somebody else conferred at a level above you.
   *
   * Idempotent on purpose: withdrawing a share that is not there answers rather than
   * refusing, because the state the caller wanted is the state they get.
   */
  'drive/unshare-folder': {
    summary: 'Withdraw a share from a folder',
    permission: { key: 'drive:manage', entity: 'folder', idFrom: 'folderId' },
    input: z.object({
      folderId: z.string(),
      principal: z.string().min(1),
      permission: z.enum(['drive:write', 'drive:manage', 'drive:read-restricted']),
    }),
    output: z.object({ folder_id: z.string(), principal: z.string(), permission: z.string() }),
    http: { method: 'DELETE', path: '/folders/{folderId}/shares' },
    emits: {
      entity: 'folder',
      entityIdFrom: 'folder_id',
      type: 'drive.folder-unshared',
      schemaVersion: 1,
      piiClass: 'pseudonymous',
      subjectId: 'principal',
      payload: ['principal', 'permission'],
    },
  },

  /**
   * Make a folder one only the space's owners see, or an ordinary one again (#514).
   *
   * An owner's act: `drive:manage` and `drive:read-restricted` on the folder. Refused for
   * everyone until every read keeps to restricted folders, so the space is never half
   * protected; the release that covers the last read turns it on. Restricted folders do
   * not nest, and the root is never one.
   */
  'drive/restrict-folder': {
    summary: 'Make a folder one only the space\'s owners see, or an ordinary one again',
    permission: { key: 'drive:manage', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string(), restricted: z.boolean() }),
    output: z.object({ id: z.string(), restricted: z.boolean() }),
    http: { method: 'POST', path: '/folders/{folderId}/restricted' },
  },

  /**
   * Who a folder is shared with — the drive's own record, not the kernel's.
   *
   * There is no read that enumerates grants, so this is a projection and it says so. What it
   * is good for is a dialog; what it must not be used for is a decision. Every access
   * question goes through `ctx.check`, which reads the tuples this table merely mirrors.
   *
   * Display identity comes along, because a list of ULIDs is not a list of people — the
   * roster is joined here rather than fetched separately so the dialog cannot render half of
   * itself while the other half is in flight.
   *
   * `drive:manage` to look: who else has access is an administrative question about a
   * folder, not something every reader of it needs to know.
   */
  /**
   * The folders only the space's owners see, and who else "Can see" each: what saving a flow
   * compares its destinations with, to warn when a copy would reach more people (#514). An
   * owner's read, and not a route: only the flow routes ask.
   */
  'drive/restricted-folders': {
    summary: 'The folders only the space\'s owners see, and who else was given sight of each',
    permission: 'drive:manage',
    input: z.object({}),
    output: z.object({ folders: z.array(z.object({ id: z.string(), path: z.string(), people: z.array(z.string()) })) }),
  },

  'drive/list-folder-shares': {
    summary: 'Who this folder is shared with, as the drive recorded it',
    permission: { key: 'drive:manage', entity: 'folder', idFrom: 'folderId' },
    input: z.object({ folderId: z.string() }),
    output: z.object({
      shares: z.array(
        driveShare.extend({
          /** From the roster, and null for somebody this install has never seen sign in. */
          email: z.string().nullable(),
          name: z.string().nullable(),
        }),
      ),
    }),
    http: { method: 'GET', path: '/folders/{folderId}/shares' },
  },

  'drive/list-shared-folders': {
    summary: 'Folders shared directly with the caller in this space',
    permission: 'drive:read',
    input: z.object({}),
    output: z.object({ folders: z.array(driveEntities.folder.fields) }),
    http: { method: 'GET', path: '/folders/shared-with-me' },
  },

  /**
   * Remember what to call the caller — and no route, deliberately.
   *
   * The kernel deals in principals, and a principal is a ULID. Sharing a folder means
   * picking a PERSON, so something has to hold the difference between `01JBQ…` and
   * "bjorn@example.com". Nothing in the platform does: the identity directory maps a
   * subject to a principal and keeps no display identity, and the invite row that carried
   * an email stops existing the moment it is accepted.
   *
   * **No `http` block, which is the security property.** The verified subject exists only
   * in the worker — it comes off the session, from the issuer's claims — so the worker is
   * the only caller that can say who somebody is. Exposed as a route, this would let any
   * member write any name and address onto their own row and appear in a share dialog as
   * somebody else.
   *
   * The identity written is `ctx.principal`, never an input: the fields say what to call
   * the caller, and the context says who the caller is.
   */
  'drive/record-person': {
    summary: 'Remember what to call the caller (worker-only: no HTTP route)',
    permission: 'drive:read',
    input: z.object({
      /** Both nullable: an issuer need not release either claim. */
      email: z.string().nullable().optional(),
      name: z.string().nullable().optional(),
    }),
    output: drivePerson,
    emits: {
      entity: 'person',
      entityIdFrom: 'principal',
      type: 'drive.person-recorded',
      schemaVersion: 1,
      piiClass: 'pseudonymous',
      subjectId: 'principal',
      payload: ['principal'],
    },
  },

  /**
   * Take everything this space gave a person (#79).
   *
   * The other half of membership, and the reason it is one operation rather than a loop in
   * the worker: removing somebody has to take their SHARES with it, and the shares are the
   * drive's own — the worker can revoke a scope role and unbind a subject, and would leave
   * behind every folder grant the person held. A removal that leaves grants standing is the
   * worst kind: the roster stops naming them and the access remains.
   *
   * What it does, all in one transaction: revoke every folder grant RECORDED for them,
   * delete those rows, and forget what we called them. What it does NOT do is the membership
   * itself — the scope role and the subject binding are the platform's, and the worker takes
   * those either side of this call.
   *
   * **Recorded is the load-bearing word.** Nothing enumerates kernel grants — that absence is
   * why this projection exists at all — so a grant made through the platform's admin seam has
   * no row here and this cannot revoke it. That is why the worker unbinds the subject FIRST:
   * an unbound subject resolves to nobody on every request, so authority this operation could
   * not see becomes unreachable rather than merely unrevoked. Read alone, this operation is not
   * a removal and must not be presented as one, which is also why it has no route.
   *
   * `drive:manage` node-level, like `people-access`: administering who is in a space is not
   * something a grant on one folder can confer, and the kernel's narrowing rule is what
   * keeps that true.
   *
   * Idempotent. Somebody with no grants and no roster row is somebody already forgotten,
   * and answering is more useful than refusing — a removal that fails halfway will be
   * retried, and the retry must be able to finish.
   *
   * **No `http` block, and here the reason is that this is HALF of an act.** Removing somebody
   * is three things: their folder grants (this), their role, and their subject binding — and
   * the last two are the platform's, so only the worker can do all three. A derived route
   * would let a caller do this one alone and believe somebody had been removed, when what
   * they would have is a member who still reads the whole space. The worker's own
   * `DELETE /api/people/:principal` is the only way in.
   */
  'drive/forget-person': {
    summary: "Revoke a person's folder grants and forget them (worker-only: no HTTP route)",
    permission: 'drive:manage',
    input: z.object({ principal: z.string().min(1) }),
    output: z.object({
      principal: z.string(),
      /** How many grants were taken back — 0 when there was nothing to take. */
      revoked: z.number().int(),
      /** Whether a roster row existed to delete. */
      forgotten: z.boolean(),
    }),
    emits: {
      entity: 'person',
      entityIdFrom: 'principal',
      type: 'drive.person-forgotten',
      schemaVersion: 1,
      piiClass: 'pseudonymous',
      subjectId: 'principal',
      payload: ['principal', 'revoked'],
    },
  },

  /**
   * The people this install has seen in this space — the share dialog's picker.
   *
   * A projection of sign-ins, not the roster of record. Membership is a role at this node
   * and the kernel owns it; this answers "what do we call them", so a member who has never
   * signed in here is absent while still being a member. The UI has to say that rather than
   * present this as everyone.
   *
   * Not kernel-paged. A space's people are tens, not thousands — `limit` bounds it so the
   * answer cannot grow without one, and when a space needs a keyset walk over its members
   * it needs a picker with a search box, which is a different operation from this.
   */
  'drive/list-people': {
    summary: 'The people this install has seen in this space',
    permission: 'drive:read',
    /**
     * An object, even when empty. `.default({})` would let a bare `invoke` with no
     * argument through, but it widens the inferred input of every OTHER handler in the
     * registry to `| undefined` — one operation's convenience paid for by unrelated
     * handlers guarding a value they always receive. The derived GET builds `{}` from an
     * empty query string, so this only ever bites a hand-written caller.
     */
    input: z.object({ limit: z.number().int().positive().max(200).optional() }),
    output: z.object({ people: z.array(drivePerson) }),
    http: { method: 'GET', path: '/people' },
  },

  /**
   * May the caller manage the people in this space?
   *
   * An app-side `ScopeStub` can only `invoke` — there is no route-level permission check
   * to be had — so a decision a ROUTE needs has to be an operation. This is that
   * operation, and the platform's own invite routes are what needs it: they take an
   * admin gate from the vertical (`requireAdmin`) and the vertical has nowhere else to
   * ask.
   *
   * Two checks with different jobs, which is why the answer is a boolean rather than a
   * refusal. `drive:read` node-level is the gate on ASKING — any member of the space may
   * know whether they are the one who administers it, and the People surface needs that
   * to decide what to render. `drive:manage` is the answer, and a member's honest answer
   * is `false`, not a 403: a screen that has to provoke an error to find out what it may
   * show has to treat every error as that answer, including the ones that are not.
   *
   * Node-level on purpose (a bare key, no entity). `drive:manage` narrowed to a folder is
   * sharing THAT folder, which is a different authority from adding a person to the
   * space — and the kernel's own narrowing rule says so: a narrowed grant does not
   * satisfy an unnarrowed check, or sharing one folder would launder into administering
   * everyone.
   */
  'drive/people-access': {
    summary: 'Whether the caller may manage the people in this space',
    permission: 'drive:read',
    output: z.object({ canManage: z.boolean() }),
    http: { method: 'GET', path: '/people/access' },
  },

  'drive/search': {
    summary: 'Find files by name, content, description or labels',
    permission: 'drive:read',
    input: z.object({
      term: z.string().min(2),
      via: z.enum(['name', 'content', 'metadata']).optional(),
      limit: z.number().int().positive().max(50).optional(),
    }),
    output: z.object({
      hits: z.array(
        driveEntities.file.fields.extend({
          /** Which index matched — the UI says "in the name" or "in the document". */
          via: z.enum(['name', 'content', 'metadata']),
          snippet: z.string().nullable(),
        }),
      ),
    }),
    http: { method: 'GET', path: '/search' },
  },

  /**
   * The offline-mirror projection over the scope's event spine. Event ids are
   * monotonic in this scope; the cursor is the LAST SCANNED id, even when the caller
   * was not allowed to see that entity. A short page can therefore still advance.
   * Rows are hydrated from current state so an old write never resurrects a
   * file that has since been trashed. This is a metadata feed, not a byte feed.
   *
   * The outbox is a kernel table, so K-41 cannot compose this read from an entity.
   * Rule 3 permits a read-only spine projection while Substrat #1582 develops a
   * supported scope-wide helper. Every returned entity is checked separately.
   */
  'drive/request-space': {
    summary: 'Create a shared space', permission: 'drive:manage',
    input: z.object({ name: z.string().trim().min(1).max(100), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), owner: z.string().length(26) }),
    output: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
  },
  /**
   * Retire THIS space: an owner asks the platform to archive the scope the operation runs in.
   * Self-only on purpose — no input names a target, so an owner of one space can never reach
   * another. The platform's `archive-scope` drain does the archiving, and is idempotent.
   */
  'drive/archive-space': {
    summary: 'Delete this space', permission: 'drive:manage', input: z.object({}),
    output: z.object({ id: z.string() }),
  },
  'drive/space-requests': {
    summary: 'Your space creation requests', permission: 'drive:manage', input: z.object({}),
    output: z.object({ requests: z.array(z.object({ id: z.string(), slug: z.string(), name: z.string(), status: z.enum(['pending', 'done', 'failed']), error: z.string().nullable() })) }),
  },
  'drive/list-plugins': {
    summary: 'Installed plugins for this person and space', permission: 'drive:read', input: z.object({}), output: z.object({plugins: z.array(storedPlugin.omit({source: true}))}), http: {method: 'GET', path: '/plugins'},
  },
  'drive/plugin-source': {summary:'Load one accessible plugin source revision',permission:'drive:read',input:z.object({id:z.string(),revision:z.string()}),output:storedPlugin,http:{method:'GET',path:'/plugins/{id}/source'}},
  'drive/save-plugin': {
    summary: 'Install or update a sandboxed plugin', permission: 'drive:read',
    input: z.object({manifest: installedPluginManifest, source: z.string().min(1).max(256000), forSpace: z.boolean().optional(), acceptCapabilities: installedPluginManifest.shape.capabilities.optional(), provenance: pluginProvenance.optional(), expectedRevision: z.string().nullable()}), output: storedPlugin,
    emits: {type: 'drive.plugin-saved', entity: 'plugin_install', entityIdFrom: 'id', schemaVersion: 1, piiClass: 'none'}, http: {method: 'PUT', path: '/plugins'},
  },
  'drive/keep-viewer': {
    summary: 'Install or update a viewer whose code is an attachment of the install', permission: 'drive:write',
    // The id is the caller's, since the bytes are stored on it before there is a row.
    input: z.object({ id: z.string().min(1).max(50), manifest: installedPluginManifest, codeRef: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/), acceptCapabilities: installedPluginManifest.shape.capabilities, provenance: pluginProvenance.optional(), expectedRevision: z.string().nullable() }), output: storedPlugin,
    emits: {type: 'drive.plugin-saved', entity: 'plugin_install', entityIdFrom: 'id', schemaVersion: 1, piiClass: 'none'},
  },
  'drive/use-viewer': {
    summary: 'Choose the kinds of file an installed viewer is always used for, and whether it may save them', permission: 'drive:read',
    input: z.object({ id: z.string(), kinds: z.array(fileKind).max(100), /** Only for one that asks to. Left out, it stays as it was. */ maySave: z.boolean().optional() }), output: z.object({ id: z.string(), kinds: z.array(z.string()) }),
    emits: {type: 'drive.plugin-saved', entity: 'plugin_install', entityIdFrom: 'id', schemaVersion: 1, piiClass: 'none'}, http: {method: 'PUT', path: '/plugins/{id}/kinds'},
  },
  'drive/toggle-plugin': {
    summary: 'Enable or disable an installed plugin', permission: 'drive:read', input: z.object({id: z.string(), enabled: z.boolean()}), output: storedPlugin,
    emits: {type: 'drive.plugin-saved', entity: 'plugin_install', entityIdFrom: 'id', schemaVersion: 1, piiClass: 'none'}, http: {method: 'PATCH', path: '/plugins/{id}'}, patchException: 'Enabling or disabling is a single-field command: the flag is the change.',
  },
  'drive/remove-plugin': {
    summary: 'Uninstall a plugin', permission: 'drive:read', input: z.object({id: z.string()}), output: z.object({id: z.string()}),
    emits: {type: 'drive.plugin-removed', entity: 'plugin_install', entityIdFrom: 'id', schemaVersion: 1, piiClass: 'none'}, http: {method: 'DELETE', path: '/plugins/{id}'},
  },
  'drive/changes': {
    summary: 'Drive metadata changes after an event cursor',
    permission: 'drive:read',
    input: z.object({
      after: z.string().length(26).optional(),
      limit: z.number().int().positive().max(100).optional(),
    }),
    output: z.object({
      changes: z.array(z.discriminatedUnion('entityType', [
        z.object({
          id: z.string(), type: z.string(), entityType: z.literal('file'), entityId: z.string(),
          /** Null means remove this row from the metadata mirror. */
          file: driveEntities.file.fields.nullable(),
        }),
        z.object({
          id: z.string(), type: z.string(), entityType: z.literal('folder'), entityId: z.string(),
          folder: driveEntities.folder.fields.nullable(),
        }),
      ])),
      cursor: z.string().nullable(),
      hasMore: z.boolean(),
      /** Who was answered, so a page is kept only for the person it was read for. */
      viewer: z.string(),
      /** Events after the cursor asked from may be gone: read `drive/list-tree` again, this is not all of it. */
      reset: z.boolean(),
      /**
       * On the last page only (`hasMore` false): what a copy followed up to `cursor` holds, as
       * `treeHolds` (`spec/tree-holds.ts`) works it out over the ids the caller may see now. A copy
       * that holds anything else is read again from `drive/list-tree`: what the person may see has
       * changed, and the feed says nothing about what they no longer see (#514).
       */
      holds: z.string().optional(),
    }),
    http: { method: 'GET', path: '/changes' },
  },
  /**
   * Every folder and live file as they are now, names and dates only, for a browser to keep. Read
   * until `next` is null, then follow `drive/changes` from the FIRST page's `cursor`: the pages are
   * read one after another, and the feed puts right what changed meanwhile.
   */
  'drive/list-tree': {
    summary: 'Every folder and live file of the space, page by page, with where to follow changes from',
    permission: 'drive:read',
    input: z.object({
      after: z.string().max(64).optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    }),
    output: z.object({
      viewer: z.string(),
      folders: z.array(driveEntities.folder.fields),
      files: z.array(driveEntities.file.fields),
      next: z.string().nullable(),
      cursor: z.string(),
    }),
    http: { method: 'GET', path: '/tree' },
    // Thousands of rows for a program to keep. An assistant has `drive/folder-contents` and search.
    mcp: false,
  },
});

/**
 * The registry rendered to plain JSON — the artifact of record.
 *
 * `substrat push` reads the `model.json` this emits beside the vertical's
 * package.json, and a version pushed without one records no entity model at all:
 * the dashboard's Model tab is then empty for code that plainly has a model. The
 * TypeScript above stays the only declaration; this export is what makes it
 * readable by everything that is not a TypeScript compiler.
 *
 * Emitted from HERE rather than from the vertical, because the entities are
 * declared here — the vertical bundles this package and owns no model of its own.
 * `apps/drive-vertical/scripts/emit-model.mjs` renders it to the package root the
 * push actually reads.
 *
 * No `version` is passed: that field is a claim a module makes about its own
 * schema version, and the drive does not make one yet. Omitted beats defaulted.
 */
export const driveModel = emitModel(driveEntities);
