// Web-standard everywhere this runs (Node, Workers); declared here so the connector pulls in no
// platform typings, as Substrat's own connectors do. Only the members this package calls.

interface AesKey { readonly type: string }
interface AesGcm { name: 'AES-GCM'; iv: Uint8Array; additionalData?: Uint8Array }
declare class TextEncoder { encode(input: string): Uint8Array }
declare class TextDecoder { decode(input: ArrayBuffer | Uint8Array): string }
declare const crypto: {
  subtle: {
    digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer>;
    importKey(format: 'raw', key: ArrayBuffer | Uint8Array, algorithm: string, extractable: boolean, usages: string[]): Promise<AesKey>;
    deriveBits(algorithm: { name: 'PBKDF2'; hash: string; salt: Uint8Array; iterations: number }, key: AesKey, length: number): Promise<ArrayBuffer>;
    encrypt(algorithm: AesGcm, key: AesKey, data: Uint8Array): Promise<ArrayBuffer>;
    decrypt(algorithm: AesGcm, key: AesKey, data: Uint8Array): Promise<ArrayBuffer>;
  };
  getRandomValues<T extends Uint8Array>(array: T): T;
  randomUUID(): string;
};
declare function btoa(data: string): string;
declare function atob(data: string): string;
declare function setTimeout(run: (value?: unknown) => void, ms: number): unknown;
