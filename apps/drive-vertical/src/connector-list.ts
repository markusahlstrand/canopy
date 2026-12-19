/**
 * Every file source this app has, as each declares itself. The one place to add one: the worker and
 * the browser both load this, so it holds data only, never a connector's code (`connectors.ts`).
 *
 * GitHub and Slack are not here: they land conversations in a person's inbox, where there are no
 * files or folders to ask about.
 *
 * The app asks through here too, so nothing can ask before they are declared.
 */
import { A3DOC_CONNECTOR } from '@canopy/connector-a3docs/declaration';
import { QONTO_CONNECTOR } from '@canopy/connector-qonto/declaration';
import { S3_CONNECTOR } from '@canopy/connector-s3/declaration';
import { declareConnectors, type ConnectorDeclaration } from '@canopy/scope-drive/connectors';

export const CONNECTORS: readonly ConnectorDeclaration[] = [A3DOC_CONNECTOR, QONTO_CONNECTOR, S3_CONNECTOR];

declareConnectors(CONNECTORS);

export { connectorOf, sourceAbilities, type SourceAbilities } from '@canopy/scope-drive/connectors';
