/**
 * The connectors' own declarations, as the app hands them over. Read from their sources: this
 * package depends on no connector to know what one takes.
 */
import { A3DOC_CONNECTOR } from '../../connectors/a3docs/src/declaration';
import { QONTO_CONNECTOR } from '../../connectors/qonto/src/declaration';
import { S3_CONNECTOR } from '../../connectors/s3/src/declaration';
import { declareConnectors } from '../src/connector-declaration.js';

declareConnectors([A3DOC_CONNECTOR, QONTO_CONNECTOR, S3_CONNECTOR]);
