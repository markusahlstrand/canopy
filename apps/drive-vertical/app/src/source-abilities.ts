/**
 * The one way the app asks what a space's source can do, for v1 and v2:
 * `sourceAbilities(source).rename`, with the `source` that `drive/get-source` answers (null for a
 * space that keeps its files in Canopy). Never ask which provider it is. What the person may do is
 * a question of its own.
 */
export { connectorOf, sourceAbilities, type SourceAbilities } from '../../src/connector-list';
