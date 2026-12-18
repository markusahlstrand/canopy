/** Comparison only. Stored literals, quotes and entity identities never use this key. */
export function addressWords(text: string) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const streets: Record<string, string> = {
  cl: 'calle', calle: 'calle', av: 'avenida', avda: 'avenida', avenida: 'avenida',
  pl: 'plaza', pza: 'plaza', plaza: 'plaza', paseo: 'paseo', pso: 'paseo',
  carretera: 'carretera', ctra: 'carretera',
};
const articles = /^(?:de |del |la |las |los |el )+/;
function parts(raw: string) {
  const clean = raw.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/^\s*c\s*\/\s*/, 'calle ')
    .replace(/n\s*[º°]\s*(?=\d)/g, ' ')
    .replace(/\b(?:num(?:ero)?|nro|no|n)\.?\s*(?=\d)/g, ' ');
  const flat = addressWords(clean);
  const tokens = flat.split(' ');
  // Number-first street lines have a suffix instead of a prefix. Keep the
  // suffix as the type and the rest of the line as locality/unit evidence.
  const suffix = tokens.findIndex(t => /^(?:street|road|avenue|lane|drive|court|way)$/.test(t));
  let suffixType: string | undefined;
  if (suffix > 1 && /^\d{1,4}[a-z]?$/.test(tokens[0]!)) {
    suffixType = tokens.splice(suffix, 1)[0];
    const first = tokens.shift()!;
    tokens.splice(suffix - 1, 0, first);
  }
  const type = suffixType ?? (Object.hasOwn(streets, tokens[0]!) ? streets[tokens.shift()!] : undefined);
  const number = tokens.findIndex(token => /^\d{1,4}[a-z]?$/.test(token));
  const street = tokens.slice(0, number < 0 ? undefined : number).join(' ');
  const house = number < 0 ? '' : tokens[number]!;
  const rest = number < 0 ? [] : tokens.slice(number + 1);
  const postal = tokens.find(token => /^\d{5}$/.test(token));
  const detail = rest.filter(t => t !== postal).join(' ');
  const complex = !street || !/\p{L}/u.test(street) || /\d\s*[-/]\s*\d|\d\s*[º°ª]|\b(?:s\/n|km)\b/.test(clean)
    || tokens.filter(t => /\d/.test(t)).length > Number(!!house) + Number(!!postal);
  return { type, street, house, postal, detail, complex, flat };
}

export function looksLikeStreet(text: string) {
  const { type, street, house } = parts(text);
  return !!(type && street && house) || /^(?:\d+[a-z]?\s+)?[\p{L} ]+ (?:street|road|avenue|lane|drive|court|way)(?: \d+[a-z]?)?$/u.test(addressWords(text)) && /\d/.test(text);
}

export type AddressComparison = {
  match: 'certain' | 'possible' | 'different';
  differences: string[];
};

/** Conservative, symmetric and linear in the input size. Only a complete agreement
 * on a recognizable street, number and locality can create automatic evidence. */
export function compareAddresses(left: string, right: string): AddressComparison {
  const a = parts(left), b = parts(right);
  if (a.flat && left.trim() === right.trim()) return { match: 'certain', differences: [] };
  const differences: string[] = [];
  if (a.type !== b.type) differences.push('street type');
  if (a.street !== b.street) differences.push('street name');
  if (a.house !== b.house) differences.push('house number');
  if (a.postal !== b.postal) differences.push('postal code');
  if (a.detail !== b.detail) differences.push('locality or unit');
  if (!a.flat || !b.flat || (a.type && b.type && a.type !== b.type) ||
      (a.house && b.house && a.house !== b.house) || (a.postal && b.postal && a.postal !== b.postal) ||
      (a.detail && b.detail && a.detail !== b.detail)) return { match: 'different', differences };
  const street = a.street.replace(articles, '');
  if (!street || street !== b.street.replace(articles, '')) return { match: 'different', differences };
  if (!a.type || !b.type || !a.house || !b.house || !a.postal || !b.postal || !a.detail || !b.detail ||
      a.complex || b.complex || a.street !== b.street)
    return { match: 'possible', differences: differences.length ? differences : ['incomplete or complex address'] };
  return { match: 'certain', differences: [] };
}

// Labels and postal context are evidence of geography. A bare name alone is ambiguous.
export function localityEvidence(name: string, quote: string, address?: string) {
  const place = addressWords(name);
  if (!place || /\b(?:hall|office|home|school|studio|park|venue|campus|centre|center|hospital|hotel|colegio|oficina|sala|teatro|estadio)\b/.test(place)) return false;
  const text = ' ' + addressWords(quote) + ' ';
  const pos = text.indexOf(' ' + place + ' ');
  if (pos >= 0 && (/\b(?:city|town|municipality|region|province|country|ciudad|localidad|municipio|provincia|pais)(?: of| de)?$/.test(text.slice(0, pos))
    || /\b\d{4,6}$/.test(text.slice(0, pos)))) return true;
  if (!address) return false;
  const { type, house, detail } = parts(address);
  return !!type && !!house && (' ' + detail + ' ').includes(' ' + place + ' ');
}

export function documentRole(title: string) {
  return /^(?:patient|paciente|customer|cliente|applicant|solicitante|signatory|firmante|recipient|beneficiary|beneficiario|policyholder|tenant|inquilino)$/.test(addressWords(title));
}
