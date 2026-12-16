// Both scope hosts provide Web Crypto. The portable scope build excludes DOM and Node types.
export const web = globalThis as unknown as {
  crypto: { subtle: { digest(algorithm: string, bytes: Uint8Array): Promise<ArrayBuffer> } };
  TextEncoder: new () => { encode(source: string): Uint8Array };
};

export async function sha256(source: string) {
  const digest = await web.crypto.subtle.digest('SHA-256', new web.TextEncoder().encode(source));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
