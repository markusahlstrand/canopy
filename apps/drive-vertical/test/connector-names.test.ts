/// <reference types="node" />
/**
 * Canopy will have hundreds of connectors, so shared code never asks for one by name: it asks
 * `connectorOf(provider)` or `sourceAbilities(source)`, and each connector's package answers.
 *
 * `LEFT` is what still names one. It only shrinks: a new name or id fails, and so does an entry that
 * allows more than is there, so one taken out can't come back.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';
import { driveManifest } from '@canopy/scope-drive';
import { CONNECTORS } from '../src/connector-list';
import { connectors } from '../src/connectors';

const REPO = join(import.meta.dirname, '../../..');
const SHARED = ['packages/scope-drive/src', 'packages/scope-drive/spec', 'apps/drive-vertical/src', 'apps/drive-vertical/app/src'];
/** Where every connector is listed: adding one is an entry in each of these. */
const LISTS = ['apps/drive-vertical/src/connectors.ts', 'apps/drive-vertical/src/connector-list.ts', 'packages/scope-drive/src/manifest.ts'];

/** File: the connectors it names, and how often it uses a provider's id (`'canopy.…'` or its constant), which is how code asks for one. */
const LEFT: Record<string, [names: string, ids: number]> = {
  // One connector's own sign-in, send and journal: what it declares can't stand in for these.
  'packages/scope-drive/src/module.ts': ['a3doc s3', 16],
  'packages/scope-drive/src/source-landing.ts': ['a3doc', 1],
  'packages/scope-drive/src/source-send.ts': ['a3doc s3', 0],
  'packages/scope-drive/src/source-writes.ts': ['s3', 0],
  'packages/scope-drive/src/folder-refresh.ts': ['a3doc', 0],
  'packages/scope-drive/spec/model.ts': ['a3doc s3', 0],
  'apps/drive-vertical/src/source-routes.ts': ['a3doc qonto s3', 13],
  'apps/drive-vertical/src/source-sends.ts': ['s3', 0],
  // The form each connector's login is typed in, and what its page says about it.
  'apps/drive-vertical/app/src/api.ts': ['qonto s3', 2],
  'apps/drive-vertical/app/src/source-login.ts': ['qonto', 1],
  'apps/drive-vertical/app/src/source-settings.tsx': ['a3doc qonto s3', 7],
  'apps/drive-vertical/app/src/create-space-dialog.tsx': ['a3doc s3', 0],
  // The choices a new space can start on: one entry each, drawn by the v1 and v2 dialogs alike.
  'apps/drive-vertical/app/src/create-space-flow.ts': ['a3doc qonto s3', 0],
  'apps/drive-vertical/app/src/v2/connections/setup.tsx': ['a3doc qonto s3', 8],
  'apps/drive-vertical/app/src/v2/connections/source.tsx': ['a3doc qonto', 7],
  'apps/drive-vertical/app/src/v2/connections/change.ts': ['a3doc', 1],
  // Words on a screen or for the assistant.
  'apps/drive-vertical/app/src/source-notes.ts': ['a3doc github s3 synology', 3],
  'apps/drive-vertical/app/src/drive.tsx': ['s3', 2],
  'apps/drive-vertical/app/src/category-upload-dialog.tsx': ['a3doc', 0],
  'apps/drive-vertical/app/src/space-settings-dialog.tsx': ['a3doc', 0],
  'apps/drive-vertical/app/src/v2/main.tsx': ['a3doc qonto s3', 0],
  'apps/drive-vertical/app/src/v2/documents/display.tsx': ['a3doc github qonto s3', 4],
  'apps/drive-vertical/src/assistant-mcp.ts': ['a3doc qonto', 0],
  // The `a3doc` field of `GET /api/flows`, which the assistant reads by that name. Its value comes from the declaration.
  'apps/drive-vertical/src/flow-contract.ts': ['a3doc', 0],
  'apps/drive-vertical/src/flow-routes.ts': ['a3doc', 0],
  'apps/drive-vertical/app/src/flow-editor.tsx': ['a3doc', 0],
  'apps/drive-vertical/app/src/flow-inspector.tsx': ['a3doc', 0],
  'apps/drive-vertical/app/src/v2/inbox/approvals.ts': ['a3doc', 0],
  // GitHub, Slack and feeds bring conversations, not files; they have no declaration yet.
  'packages/scope-drive/spec/messages.ts': ['feed github slack', 3],
  'apps/drive-vertical/src/message-routes.ts': ['feed github slack', 12],
  'apps/drive-vertical/app/src/v2/inbox/accounts.tsx': ['github slack', 2],
  'apps/drive-vertical/app/src/v2/inbox/inbox-state.ts': ['feed github slack', 3],
};

/** Comments may say what a rule is for; only code is read. */
const codeOf = (source: string) => source.replace(/(^|[\s{(,;])\/\*[\s\S]*?\*\//g, '$1').replace(/(^|\s)\/\/.*$/gm, '$1');
const known = CONNECTORS.map((c) => c.provider.split('.')[1]!).join('|');
/** Browser storage keys look like a provider id. */
const STORED = /^(site|schedule|scope-mirror|scope-content)$/;
/** A known connector's name, also inside an identifier (`emptyS3Login`), and the id of any other. */
function read(source: string): [names: string, ids: number] {
  const code = codeOf(source);
  const ids = [...code.matchAll(/(['"`])canopy\.([a-z][a-z0-9-]*)\1/g)].map((m) => m[2]!).filter((id) => !STORED.test(id));
  const constants = [...code.matchAll(/\b([A-Z0-9]+)_(?:VERTICAL|MESSAGES)_PROVIDER\b/g)].map((m) => m[1]!);
  const names = [...code.matchAll(new RegExp(known, 'gi'))].map((m) => m[0]);
  return [[...new Set([...ids, ...constants, ...names].map((n) => n.toLowerCase()))].sort().join(' '), ids.length + constants.length];
}

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'dist') yield* files(path); }
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$|\.generated\.ts$/.test(entry.name)) yield path;
  }
}

it('names no connector in shared code beyond the list, which only shrinks', () => {
  const found: typeof LEFT = {};
  for (const dir of SHARED) for (const path of files(join(REPO, dir))) {
    const [names, ids] = read(readFileSync(path, 'utf8')), file = relative(REPO, path);
    if (names && !LISTS.includes(file)) found[file] = [names, ids];
  }
  // More than the list says: ask connectorOf() or sourceAbilities() instead. Less: take it out of the list too.
  expect(found).toEqual(LEFT);
});

it('sees a name in code, and only there', () => {
  expect(read("if (source.provider === 'canopy.s3') go();")).toEqual(['s3', 1]);
  expect(read("if (source.provider === 'canopy.invented') go();")).toEqual(['invented', 1]);
  expect(read('if (provider === S3_VERTICAL_PROVIDER) go();')).toEqual(['s3', 1]);
  expect(read('const emptyS3Login = <p>Goes to a3doc</p>;')).toEqual(['a3doc s3', 0]);
  expect(read("/** An S3 bucket. */\nconst url = 'https://example.com/*'; // as Qonto does\n/* a3doc */")).toEqual(['', 0]);
});

it('has a declaration for every file source it can land, and a connector for every declaration', () => {
  const landing = (driveManifest.connections ?? []).filter((c) => c.operation === 'drive/land-source-change').map((c) => c.provider).sort();
  expect(CONNECTORS.map((c) => c.provider).sort()).toEqual(landing);
  for (const { provider } of CONNECTORS) expect(connectors.definition(provider), provider).toBeTruthy();
});
