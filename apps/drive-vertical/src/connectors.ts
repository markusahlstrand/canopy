import { defineConnectors } from '@substrat-run/vertical-host/connectors';
import { a3docConnectorDefinition, a3docFolderChecks, A3DOC_VERTICAL_PROVIDER } from '@canopy/connector-a3docs';
import { feedConnectorDefinition, FEED_MESSAGES_PROVIDER } from '@canopy/connector-feed';
import { githubMessagesConnectorDefinition, GITHUB_MESSAGES_PROVIDER } from '@canopy/connector-github-messages';
import { qontoConnectorDefinition, QONTO_VERTICAL_PROVIDER } from '@canopy/connector-qonto';
import { slackMessagesConnectorDefinition, SLACK_MESSAGES_PROVIDER } from '@canopy/connector-slack-messages';
import { s3ConnectorDefinition, s3FolderChecks, S3_VERTICAL_PROVIDER } from '@canopy/connector-s3';
import { FOLDER_NOTICE_REVISION_KEY, ROOT_FOLDER_ID } from '@canopy/scope-drive';
import { connectorOf } from './connector-list.js';
import { withSourceChanges } from './source-changes.js';
import { withBucketOutcomes } from './source-sends.js';
import { FOLDER_CHECKED_OPERATION, withFolderChecks, type FolderChecks } from './folder-checks.js';
import { typedLandings, withTypedLandings } from './sealed-bytes.js';

const journalOperation = 'drive/source-write-journal';
/** For a source that can skip a file the drive refuses: where its folder then says so. */
const fileSource = { journalOperation, showRefused: { operation: FOLDER_CHECKED_OPERATION, rootFolderId: ROOT_FOLDER_ID, revisionKey: FOLDER_NOTICE_REVISION_KEY } };

/** A folder check lands files as a sweep does. */
const typedChecks = (check: FolderChecks): FolderChecks => (ctx, paths) => check(typedLandings(ctx), paths);

/**
 * Bundled by the worker and read by `substrat push` from the same entry.
 *
 * a3doc and S3 can check one folder when someone opens it (`withFolderChecks`). Qonto cannot:
 * its folders are the connector's own year/month buckets, not anything Qonto can list, so a
 * folder check there runs its ordinary incremental pass, which reads what changed since the last.
 *
 * Whatever a file source lands is typed by its bytes where those are encrypted (`withTypedLandings`).
 *
 * What each file source takes and can do is its own declaration, in `connector-list.ts`.
 *
 * GitHub, Slack and feeds are not drive sources: they land conversations into a person's message store
 * (`drive/land-message-changes`), so it has no folders and no folder checks.
 */
export const connectors = defineConnectors({
  [A3DOC_VERTICAL_PROVIDER]: withFolderChecks(withTypedLandings(a3docConnectorDefinition(fileSource)), typedChecks(a3docFolderChecks(fileSource))),
  [FEED_MESSAGES_PROVIDER]: feedConnectorDefinition(),
  [GITHUB_MESSAGES_PROVIDER]: githubMessagesConnectorDefinition(),
  [QONTO_VERTICAL_PROVIDER]: withTypedLandings(qontoConnectorDefinition({ folderCheckedOperation: FOLDER_CHECKED_OPERATION })),
  [SLACK_MESSAGES_PROVIDER]: slackMessagesConnectorDefinition(),
  [S3_VERTICAL_PROVIDER]: withFolderChecks(withSourceChanges(withBucketOutcomes(withTypedLandings(s3ConnectorDefinition(fileSource)), journalOperation), connectorOf(S3_VERTICAL_PROVIDER).changes!, journalOperation), typedChecks(s3FolderChecks(fileSource))),
});
