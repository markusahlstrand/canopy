/** The logins a person types to connect a space to a3doc or Qonto, and what is sent of them. Shared by space settings (v1) and Connections (v2). */
import type { QontoLogin, SourceLogin } from './api';

export const emptyLogin: SourceLogin = { companyCode: '', user: '', password: '', customerId: '', folder: '' };
/** Enough to try a connection: a3doc itself judges the rest. */
export const loginReady = (login: SourceLogin) => !!login.companyCode.trim() && !!login.user.trim() && !!login.password;
/** The login as the connect route takes it: an empty customer NIF means none. */
export const loginPayload = (login: SourceLogin): SourceLogin => ({ ...login, customerId: login.customerId?.trim() || undefined });

export const emptyQontoLogin: QontoLogin = { provider: 'canopy.qonto', login: '', secretKey: '' };
export const qontoLoginReady = (login: QontoLogin) => !!login.login.trim() && !!login.secretKey.trim();
