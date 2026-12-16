const base = Number(process.env.CANOPY_E2E_PORT ?? 8987);
if (!Number.isInteger(base) || base < 1024 || base > 65532) throw new Error('Invalid CANOPY_E2E_PORT');
export const workerOrigin = `http://127.0.0.1:${base}`;
export const issuerPort = base + 2;
export const registryPort = base + 3;
export const workerPort = base;
