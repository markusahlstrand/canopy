/**
 * The drive module's declarative surface, assembled from the model the same way
 * every Substrat module assembles it — the permission keys and emitted events are
 * read off the operations, the parent edges off the entities. What is written here
 * is what is a fact about this deployment rather than about the drive.
 */
import {
  listsDeclaredBy,
  manifestEntities,
  manifestOperations,
  moduleManifest,
  permissionKey,
  SOURCE_UPLOAD_MAX_BYTES,
} from '@substrat-run/contracts';
import { driveEntities, driveOperations } from '../spec/model.js';

export const DRIVE_PERM = {
  read: permissionKey.parse('drive:read'),
  write: permissionKey.parse('drive:write'),
  manage: permissionKey.parse('drive:manage'),
  landSource: permissionKey.parse('drive:land-source'),
  receiveMail: permissionKey.parse('drive:receive-mail'),
  readMessages: permissionKey.parse('drive:read-messages'),
  readRestricted: permissionKey.parse('drive:read-restricted'),
  landMessages: permissionKey.parse('drive:land-messages'),
} as const;

export const driveManifest = moduleManifest.parse({
  id: '@canopy/scope-drive',
  version: '0.2.0',
  kernelContract: '^0.0.1',
  migrations: { journalDir: './migrations', compatibleFrom: '0.1.0' },
  ...manifestOperations(driveOperations, {
    permissions: {
      'drive:land-source': 'Land connector files and content in this space',
      'drive:receive-mail': 'File mail forwarded to this space\'s address',
      'drive:read': 'See a folder and the files in it',
      'drive:write': 'Add files and folders, and supersede a file with a new version',
      'drive:manage': 'Share a folder and delete what is in it',
      'drive:read-restricted': 'See into a folder only the space\'s owners see, and use your other access there',
      'drive:read-messages': 'Read and disconnect the GitHub and Slack conversations you connected yourself',
      'drive:land-messages': 'Copy what a connected GitHub or Slack account sees into its owner\'s inbox',
    },
  }),
  /**
   * The drive's own search indexes: a file's NAME and its descriptive metadata.
   *
   * What is INSIDE a file is the kernel's: every upload's text is extracted into the
   * kernel's attachment text index, and `drive/search` ranks it beside these (#169).
   *
   * `prefix` on the name, `substring` on the metadata. A filename is typed from the front,
   * because people remember what a document is called; a description or label is
   * remembered from the middle, and a prefix tokenizer would miss it.
   */
  ...manifestEntities(driveEntities, {
    searchables: [
      // Every name a file goes by: its own, the one Document AI suggested, one a person pinned,
      // and the one it had before a rename — a person searches for what they saw.
      { entityType: 'file', fields: ['name', 'suggested_name', 'pinned_name', 'original_name'] },
      { entityType: 'file_details', fields: ['description', 'labels_json'], tokenizer: 'substring' },
      // A person's own conversations (`spec/messages.ts`): what was said, and what a thread is called.
      // A tombstone's text is NULL, so a delete in the source leaves the index with it.
      { entityType: 'message', fields: ['body'] },
      { entityType: 'message_thread', fields: ['title'] },
    ],
  }),
  /**
   * Bytes bind to a FILE, and the kernel gates them with the same keys the operations
   * use — `list`/`open` check `drive:read`, `upload`/`remove` check `drive:write`,
   * both per-entity, so a grant narrowed to one folder reaches the bytes under it and
   * nothing else. The drive holds no second rule about who may download what.
   */
  attachmentTargets: [
    {
      entityType: 'file',
      readPermission: DRIVE_PERM.read,
      writePermission: DRIVE_PERM.write,
    },
    /**
     * Mail-in stores every byte of one message on the one entity its `message` change answers: the
     * message's folder (#357). Only the mail address holds `drive:receive-mail`, so no person can
     * put bytes on a folder, and reading them needs `drive:read` there, as a file's bytes do.
     */
    {
      entityType: 'folder',
      readPermission: DRIVE_PERM.read,
      writePermission: DRIVE_PERM.receiveMail,
    },
    /** A viewer's code, on its install. It is fetched through the install, which says whose it is. */
    {
      entityType: 'plugin_install',
      readPermission: DRIVE_PERM.read,
      writePermission: DRIVE_PERM.write,
    },
  ],
  // Live frames carry only the changed id. The scope checks drive:read on that
  // exact entity for each subscriber before it sends an invalidation.
  liveTargets: [
    { entityType: 'folder', readPermission: DRIVE_PERM.read },
    { entityType: 'file', readPermission: DRIVE_PERM.read },
  ],
  lists: listsDeclaredBy(driveOperations, driveEntities),
  // Each space binds its own connection to its own folder (#358, substrat#2732), so the
  // platform's pass binds nothing for either source.
  connections: [
    { provider: 'canopy.a3doc', operation: 'drive/land-source-change', permission: 'drive:land-source', bind: 'on-request' },
    { provider: 'canopy.s3', operation: 'drive/land-source-change', permission: 'drive:land-source', bind: 'on-request' },
    { provider: 'canopy.qonto', operation: 'drive/land-source-change', permission: 'drive:land-source', bind: 'on-request' },
    // A person's GitHub and Slack conversations, landed into their inbox scope's message store.
    { provider: 'canopy.github', operation: 'drive/land-message-changes', permission: 'drive:land-messages', bind: 'on-request' },
    { provider: 'canopy.slack', operation: 'drive/land-message-changes', permission: 'drive:land-messages', bind: 'on-request' },
    // A feed they follow: one connection per feed, each reaching its own address.
    { provider: 'canopy.feed', operation: 'drive/land-message-changes', permission: 'drive:land-messages', bind: 'on-request' },
    // The platform's inbound mail (substrat#2611): an address per space, asked for from settings.
    { provider: 'mail-in', operation: 'drive/receive-mail', permission: 'drive:receive-mail' },
  ],
  /**
   * Uploads from the browser straight into a space's own bucket (substrat#4315 §5.3): who may start one
   * is who may add files to the folder, the same `drive:write` an ordinary upload asks. The platform
   * checks it on the folder again as the person whenever it redeems a step; the drive's own operations
   * add a folder only the space's owners see (`source-uploads.ts`). The platform's 50 GiB is the cap:
   * the bytes go to the customer's storage, not Canopy's. Any type that is not active content (K-54),
   * since the type is the storage's to keep and Canopy never serves these bytes itself.
   */
  sourceWrites: [
    { provider: 'canopy.s3', permission: DRIVE_PERM.write, entityType: 'folder', maxBytes: SOURCE_UPLOAD_MAX_BYTES },
  ],
  // A vertical may declare only its bare slug (substrat#2388); the key matches `substrat.slug`.
  entitlementKey: 'drive-vertical',
});
