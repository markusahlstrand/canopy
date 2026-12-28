/**
 * What a file source's connector declares about itself, and the one way to ask.
 *
 * Shared code never asks "is this a3doc?": it asks the space's OWN source, here. Each connector's
 * package exports its declaration as plain data (`declaration.ts`), and the app hands them all over
 * in one list. This package imports no connector, so adding one changes nothing here.
 *
 * A source nobody declared takes nothing, can do nothing and starts restricted. Every sentence a
 * person can read is about the space's own source.
 *
 * No imports: the browser loads this too (`@canopy/scope-drive/connectors`).
 */
export interface ConnectorDeclaration {
  /** The provider id its connections carry. */
  readonly provider: string;
  /** What the source is called in a sentence. */
  readonly name: string;
  /** What it is called on a screen with little room. */
  readonly label: string;
  /**
   * `storage`: the space's files live there. `inflow`: it hands files in and the space owns them.
   * What the connector is, not what a space does with it: until #514 lands an inflow in a folder,
   * every connected space mirrors its source whole.
   */
  readonly kind: 'storage' | 'inflow';
  /** Whether what it brings is for the space's owners alone at first. Nothing acts on it before restricted folders exist (#514). */
  readonly restricted: boolean;
  /** How a new file or version reaches the source. Null: it takes nothing from a space. */
  readonly uploads: null | {
    /**
     * `with-version`: `drive/record-version` asks for it itself, in the version's own transaction.
     * `after-version`: whoever wrote the version asks next, with `drive/send-source-file`.
     */
    readonly when: 'with-version' | 'after-version';
    /** Whether a document the source already holds can be given newer content. */
    readonly newVersions: boolean;
    /** Whether one document can be filed in several folders at once. */
    readonly alsoIn: boolean;
    /** Whether a folder made here for an upload is taken up by the source's own folder at that path. */
    readonly adoptsFolders: boolean;
    /**
     * Keep new names composed (NFC), and find a file by either form: macOS may send `é` as two
     * characters, and a bucket would hold both as two files that look the same.
     */
    readonly composeNames: boolean;
    /**
     * Whether a browser may send a file to the source itself, past Canopy, and how large it may be: for
     * what is over Canopy's own limit. Such a file has no copy here. Left out, nothing larger is taken.
     */
    readonly direct?: { readonly maxBytes: number };
  };
  /** What the connector carries out at the source when asked. A person is offered what is also in {@link ROUTED_CHANGES}. */
  readonly can: Readonly<Record<SourceChange, boolean>>;
  /**
   * How a change reaches the connector: the event the drive asks with, on the folder it is made in.
   * Its payload is `{ request, changeId }`, with `request` one of `{ op: 'mkdir', path }`,
   * `{ op: 'move', kind, from, to }` (a rename is a move) and `{ op: 'delete', items: [{ path, kind }] }`.
   * Left out by a connector that can do none of them.
   *
   * `newFolders: 'here-first'`: a folder at this source is no more than a path its files share, so one
   * made in Canopy is there at once and the source is told afterwards. Left out, a new folder is made
   * at the source first and shown here once it is: right where the source gives folders ids of their own.
   */
  readonly changes?: { readonly event: string; readonly newFolders?: 'here-first' };
  /** How much one change may take, where the source sets a limit: shown before a person starts. */
  readonly limits?: ChangeLimits;
  /**
   * Whether a file can be opened from the source when Canopy holds no copy of it. A copy may be
   * dropped only where this is true (#512).
   */
  readonly servesAgain: boolean;
  /**
   * Whether a person's browser can be sent to a file at the source, for one Canopy holds no copy of. It
   * says nothing about whether the source can be relied on for a copy that is dropped: that is `servesAgain`.
   */
  readonly opens?: true;
  readonly says: {
    /** Why something can't be done here; `{what}` is a verb phrase. */
    readonly cannot: string;
    /** Why nothing can be uploaded, when the binding says so. */
    readonly noUploads: string;
    /** What an empty folder says about how files arrive. */
    readonly emptyFolder: string;
  };
}
export interface ChangeLimits {
  /** Files and empty folders in a folder that is moved or renamed. */
  readonly moveObjects: number;
  /** Items in one delete. */
  readonly deleteItems: number;
}
export type SourceChange = 'createFolder' | 'rename' | 'move' | 'delete';

/**
 * The changes the drive sends on to a source (`source-changes.ts`). One is offered wherever the
 * connector declares it can, and nowhere else; one that is false here is refused in every connected
 * space, because making it only here would leave the space and its source apart.
 */
export const ROUTED_CHANGES: Readonly<Record<SourceChange, boolean>> = { createFolder: true, rename: true, move: true, delete: true };

const UNDECLARED: ConnectorDeclaration = {
  provider: '',
  name: 'its source',
  label: 'the source',
  kind: 'inflow',
  restricted: true,
  uploads: null,
  can: { createFolder: false, rename: false, move: false, delete: false },
  servesAgain: false,
  says: {
    cannot: "This space mirrors a connected source, so you can't {what} here.",
    noUploads: 'This space mirrors a connected source, so nothing can be uploaded here.',
    emptyFolder: 'Documents added to this folder at the source appear here.',
  },
};

const declared = new Map<string, ConnectorDeclaration>();

/** Called once, with every connector the app has, before anything asks. */
export function declareConnectors(connectors: readonly ConnectorDeclaration[]): void {
  for (const connector of connectors) declared.set(connector.provider, connector);
}

/** What this source's connector declared; one nobody declared takes nothing and can do nothing. */
export const connectorOf = (provider: string | undefined): ConnectorDeclaration => declared.get(provider ?? '') ?? UNDECLARED;

/** Why `what` (a verb phrase) can't be done in a space with this source. */
export const cannot = (provider: string, what: string): string => connectorOf(provider).says.cannot.replace('{what}', () => what);

/** What a space's source lets a person do there, before their own access is asked. */
export interface SourceAbilities extends Readonly<Record<SourceChange, boolean>> {
  /** Add a file. */
  readonly upload: boolean;
  /** Give a file that is already there newer content. */
  readonly newVersions: boolean;
  /** File one upload in several folders. */
  readonly alsoIn: boolean;
  /** The largest file a person can send straight to the source, or null where none can. */
  readonly directBytes: number | null;
  /** Whether what is added goes on to a source that can't delete it again. */
  readonly permanent: boolean;
  /** How much one change may take, or null for no limit. */
  readonly limits: ChangeLimits | null;
}

/**
 * The one question about a space's source: `null` is a space that keeps its files in Canopy, where
 * the source stands in no one's way. The binding can narrow what the connector declares, never widen
 * it: `canUpload` is false where this login may only read, so it changes nothing there either.
 */
export function sourceAbilities(source: { provider: string; canUpload?: boolean } | null): SourceAbilities {
  if (!source) return { upload: true, newVersions: true, alsoIn: false, directBytes: null, permanent: false, createFolder: true, rename: true, move: true, delete: true, limits: null };
  const { uploads, can, changes, limits } = connectorOf(source.provider);
  const upload = !!uploads && source.canUpload === true;
  const offered = (change: SourceChange) => ROUTED_CHANGES[change] && can[change] && !!changes && source.canUpload === true;
  return {
    upload,
    newVersions: upload && uploads.newVersions,
    alsoIn: upload && uploads.alsoIn,
    directBytes: (upload && uploads.direct?.maxBytes) || null,
    permanent: upload && !can.delete,
    createFolder: offered('createFolder'), rename: offered('rename'), move: offered('move'), delete: offered('delete'),
    limits: limits ?? null,
  };
}
