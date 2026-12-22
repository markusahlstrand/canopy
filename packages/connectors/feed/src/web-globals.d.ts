// Web-standard everywhere this runs (Node, Workers); declared here so the connector pulls in no
// platform typings.
declare class TextEncoder { encode(input: string): Uint8Array }
declare class URL {
  constructor(input: string, base?: string);
  readonly href: string; readonly protocol: string; readonly hostname: string; readonly port: string;
  readonly username: string; readonly password: string; hash: string;
}
declare const crypto: { subtle: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } };
