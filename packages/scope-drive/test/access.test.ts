/**
 * The drive asks who may see what in one place (`src/access.ts`). These tests keep it so:
 * an operation nobody has classified fails, and so does a handler that asks the kernel
 * about the drive's own keys itself.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { driveOperations } from '../spec/model.js';
import { isHidden, OPERATION_ACCESS, outside, type HiddenFolder } from '../src/access.js';

const SRC = join(import.meta.dirname, '..', 'src');

describe('every drive operation says how it is kept to what its caller may see', () => {
  const declared = Object.keys(driveOperations).sort();
  const classified = Object.keys(OPERATION_ACCESS).sort();

  it('has no operation without a classification', () => {
    expect(declared.filter((op) => !(op in OPERATION_ACCESS))).toEqual([]);
  });

  it('has no classification for an operation that no longer exists', () => {
    expect(classified.filter((op) => !(op in driveOperations))).toEqual([]);
  });
});

describe('the drive keys are asked only through access.ts', () => {
  // `read`, `write` and `manage` guard files and folders. Other keys (messages, landing, mail) guard none.
  const DIRECT = [
    /\.check\(\s*DRIVE_PERM\.(read|write|manage)\b/,
    /\.grantedEntities\(\s*DRIVE_PERM\.(read|write|manage)\b/,
    /\.check\(\s*['"]drive:(read|write|manage)['"]/,
    /\.check\(\s*permissionKey\.parse\(\s*['"]drive:(read|write|manage)['"]/,
  ];
  const files = readdirSync(SRC).filter((f) => f.endsWith('.ts') && f !== 'access.ts');

  it.each(files)('%s asks no drive key of the kernel directly', (file) => {
    const lines = readFileSync(join(SRC, file), 'utf8').split('\n');
    const direct = lines.flatMap((line, i) => (DIRECT.some((re) => re.test(line)) ? [`${file}:${i + 1}: ${line.trim()}`] : []));
    expect(direct).toEqual([]);
  });
});

describe('outside: rows at or below a hidden folder stay out', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE folders (path TEXT)');
  const paths = ['', 'Bank', 'Bank/2026', 'Bank/2026/Q1', 'Banking', 'Bank 2', 'a%b', 'a%b/x', 'aXb', 'a_b', 'a_b/y', 'acb'];
  for (const path of paths) db.prepare('INSERT INTO folders (path) VALUES (?)').run(path);
  const kept = (hidden: HiddenFolder[]) => {
    const away = outside(hidden, 'path');
    return (db.prepare(`SELECT path FROM folders WHERE ${away.sql} ORDER BY path`).all(...away.params) as { path: string }[]).map((r) => r.path);
  };

  it('asks nothing when nothing is hidden', () => {
    expect(outside([], 'path')).toEqual({ sql: '1', params: [] });
    expect(kept([])).toEqual([...paths].sort());
  });

  it('drops the folder and everything below it, not a sibling that shares its first letters', () => {
    expect(kept([{ id: 'b', path: 'Bank' }])).toEqual(['', 'Bank 2', 'Banking', 'a%b', 'a%b/x', 'aXb', 'a_b', 'a_b/y', 'acb'].sort());
  });

  it('takes % and _ in a name as themselves', () => {
    expect(kept([{ id: 'p', path: 'a%b' }, { id: 'u', path: 'a_b' }])).toEqual(['', 'Bank', 'Bank 2', 'Bank/2026', 'Bank/2026/Q1', 'Banking', 'aXb', 'acb'].sort());
  });

  it('agrees with isHidden on every path', () => {
    const hidden = [{ id: 'q', path: 'Bank/2026' }, { id: 'p', path: 'a%b' }];
    expect(kept(hidden)).toEqual(paths.filter((p) => !isHidden(hidden, p)).sort());
  });
});
