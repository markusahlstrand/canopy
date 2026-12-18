import { describe, expect, it } from 'vitest';
import { compareAddresses, looksLikeStreet, localityEvidence, documentRole } from '../spec/model.js';

describe('address comparison', () => {
  const full = 'Calle del Álbar, número 18, 12345 Monteclaro';
  it.each([
    'CL. DEL ALBAR NUM.18 12345 MONTECLARO',
    'C/ del Albarn° 18, 12345 Monteclaro',
    'Calle del Álbar Nº18 · 12345 Monteclaro',
    'CL del Albar, 18 12345 Monteclaro',
  ])('recognizes an unambiguous spelling %s', spelling => {
    expect(compareAddresses(full, spelling).match).toBe('certain');
    expect(compareAddresses(spelling, full).match).toBe('certain');
    expect(looksLikeStreet(spelling)).toBe(true);
  });
  it.each([
    ['Calle del Albar 18', 'possible'],
    ['Calle del Albar 18 12345', 'possible'],
    ['Calle Albar 18 12345 Monteclaro', 'possible'],
    ['Calle del Albar 18 Monteclaro', 'possible'],
    ['Calle del Albar 18 12345 Monteoscuro', 'different'],
    ['Calle del Albar 18 22345 Monteclaro', 'different'],
    ['Calle del Albar 19 12345 Monteclaro', 'different'],
    ['Calle del Albar 18B 12345 Monteclaro', 'different'],
    ['Calle del Pinar 18 12345 Monteclaro', 'different'],
    ['Plaza del Albar 18 12345 Monteclaro', 'different'],
    ['Calle del Albar 18 2B 12345 Monteclaro', 'different'],
    ['Calle del Albar 18/3 12345 Monteclaro', 'different'],
    ['Calle del Albar 18-21 12345 Monteclaro', 'different'],
  ])('keeps %s out of automatic decisions', (variant, match) => {
    expect(compareAddresses(variant, full).match).toBe(match);
    expect(compareAddresses(full, variant).match).toBe(match);
  });
});

it('compares number-first addresses without losing house numbers or suffixes', () => {
  const full = '14 Dawn Lane, Mistford 12345';
  expect(compareAddresses(full, '14 DAWN LANE MISTFORD 12345').match).toBe('certain');
  expect(compareAddresses(full, '14 Dawn Road, Mistford 12345').match).toBe('different');
  expect(compareAddresses(full, '41 Dawn Lane, Mistford 12345').match).toBe('different');
  expect(compareAddresses(full, '14 Dawn Lane').match).toBe('possible');
});

it('requires positive geography evidence, preserving venues and occupational titles', () => {
  expect(localityEvidence('Brightwater', 'Brightwater')).toBe(false);
  expect(localityEvidence('Brightwater', 'City of Brightwater')).toBe(true);
  expect(localityEvidence('Brightwater', '12345 Brightwater')).toBe(true);
  expect(localityEvidence('Brightwater', '', '14 Brightwater Lane')).toBe(false);
  const postal = 'Calle del Albar 18, Fern Gallery, 12345 Monteclaro';
  expect(localityEvidence('Fern Gallery', 'In 2024 Fern Gallery', postal)).toBe(false);
  expect(localityEvidence('Monteclaro', '', postal)).toBe(true);
  expect(localityEvidence('Monteclaro', '', '14 Dawn Lane, Monteclaro 12345')).toBe(true);
  expect(localityEvidence('Monte', '', '14 Dawn Lane, Monte Claro 12345')).toBe(false);
  expect(localityEvidence('Brightwater Hall', '12345 Brightwater Hall')).toBe(false);
  expect(documentRole('Paciente')).toBe(true);
  expect(documentRole('Patient advocate')).toBe(false);
});
