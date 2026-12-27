import { expect, it } from 'vitest';
import { cannot, connectorOf, declareConnectors, ROUTED_CHANGES, sourceAbilities, type ConnectorDeclaration } from '../src/connector-declaration.js';

const NOTHING = { upload: false, newVersions: false, alsoIn: false, directBytes: null, permanent: false, createFolder: false, rename: false, move: false, delete: false, limits: null };

it('lets a connector nobody declared take nothing and do nothing, and starts it restricted', () => {
  expect(sourceAbilities({ provider: 'canopy.invented', canUpload: true })).toEqual(NOTHING);
  expect(connectorOf('canopy.invented')).toMatchObject({ restricted: true, uploads: null, servesAgain: false, can: { createFolder: false, rename: false, move: false, delete: false } });
  expect(cannot('canopy.invented', 'rename documents')).toBe("This space mirrors a connected source, so you can't rename documents here.");
  // A provider id is a person's own text to an object: none of these is a declaration.
  for (const provider of ['', 'constructor', '__proto__', 'toString', undefined]) expect(connectorOf(provider).uploads).toBeNull();
});

it('asks nothing of a source in a space that keeps its files in Canopy', () => {
  expect(sourceAbilities(null)).toEqual({ upload: true, newVersions: true, alsoIn: false, directBytes: null, permanent: false, createFolder: true, rename: true, move: true, delete: true, limits: null });
});

it('lets the binding narrow what is declared, never widen it', () => {
  expect(sourceAbilities({ provider: 'canopy.a3doc', canUpload: true })).toEqual({ ...NOTHING, upload: true, alsoIn: true, permanent: true });
  expect(sourceAbilities({ provider: 'canopy.a3doc', canUpload: false })).toEqual(NOTHING);
  expect(sourceAbilities({ provider: 'canopy.a3doc' })).toEqual(NOTHING);
  expect(sourceAbilities({ provider: 'canopy.qonto', canUpload: true })).toEqual(NOTHING);
});

it('offers what a bucket declares it can do, with its limits, and only to a login that may write', () => {
  expect(ROUTED_CHANGES).toEqual({ createFolder: true, rename: true, move: true, delete: true });
  const limits = { moveObjects: 40, deleteItems: 20 };
  expect(sourceAbilities({ provider: 'canopy.s3', canUpload: true })).toEqual({ upload: true, newVersions: true, alsoIn: false, directBytes: 50 * 1024 ** 3, permanent: false, createFolder: true, rename: true, move: true, delete: true, limits });
  expect(sourceAbilities({ provider: 'canopy.s3', canUpload: false })).toEqual({ ...NOTHING, limits });
});

it('takes an invented connector at its word once it is declared', () => {
  const invented: ConnectorDeclaration = {
    ...connectorOf('canopy.s3'), provider: 'canopy.invented-and-declared', name: 'Shoebox', can: { createFolder: false, rename: true, move: false, delete: false },
    says: { cannot: 'A shoebox can\'t {what}.', noUploads: 'It is shut.', emptyFolder: 'Nothing yet.' },
  };
  declareConnectors([invented]);
  expect(sourceAbilities({ provider: invented.provider, canUpload: true })).toMatchObject({ upload: true, newVersions: true, permanent: true, rename: true, createFolder: false, move: false, delete: false });
  // Saying it can is not enough: it has to say how it is asked.
  declareConnectors([{ ...invented, provider: 'canopy.mute', changes: undefined }]);
  expect(sourceAbilities({ provider: 'canopy.mute', canUpload: true }).rename).toBe(false);
  // Text a person chose is put in as it is.
  expect(cannot(invented.provider, 'hold $& twice')).toBe("A shoebox can't hold $& twice.");
});
