// Web-standard everywhere this runs (Node, Workers); declared here so the connector pulls in no
// platform typings, as Substrat's own connectors do. Only the members this package calls.

declare class TextEncoder { encode(input: string): Uint8Array }

interface CryptoKey { readonly type: string }
declare const crypto: {
  readonly subtle: {
    importKey(format: 'raw', keyData: Uint8Array, algorithm: { name: 'HMAC'; hash: 'SHA-256' }, extractable: boolean, usages: ['sign']): Promise<CryptoKey>;
    sign(algorithm: 'HMAC', key: CryptoKey, data: Uint8Array): Promise<ArrayBuffer>;
  };
};
