/**
 * A dependency-free client for the a3doc WebAPI (Wolters Kluwer's a3ASESOR doc), the document
 * system Spanish gestorías share with their clients. It imports nothing, so any host can use it;
 * the Substrat connector built on it is `./files`.
 *
 * The API is the one a3doc's own web app (a3doc.wolterskluwer.es) speaks: every call is a JSON
 * `POST <apiBase>/<Method>` whose body carries a session `token`, and every answer is HTTP 200
 * with an `errorCode` (0 = ok). API failures are read from the body; transport failures are
 * checked separately. The token comes from signing in the way the web app's login form does:
 * `LoginMfaBegin`, then `LoginMfaComplete` (company code + user + password). When a3doc demands MFA,
 * `LoginMfaBegin` also answers the address of a page where a person enters the code a3doc emails;
 * that page ends on the web app's own address with an `mfaCompletionId`, which `LoginMfaComplete` takes.
 *
 * There is **no refresh token**. The web app's silent refresh is `signIn`: the company code, user
 * and stored password again, for a new token, with no MFA step. It takes the password BASE64-encoded
 * (the form stores `btoa(password)` and sends that), where the two login calls take it as typed.
 * Whether a3doc keeps answering it for a user with mandatory MFA is not known from the outside.
 *
 * Methods the web app uses, and so the whole surface there is: `LoginMfaBegin`, `LoginMfaComplete`, `signIn`, `UserInfo`,
 * `ContainersTree`, `RootContainer`, `GetDocumentsExtended`, `Download`, `Upload`,
 * `GetCustomersListExtended`, `Logout`. There is **no delete, rename, move, or create-folder**:
 * a3doc's clients can add documents but never take them away.
 */

/** Where the web app looks up a company's API endpoint (`/v1/Address/<companyCode>`). */
export const A3DOC_ADDRESS_PROVIDER = "https://a3asesordoc-serviceaddressprovider.a3software.com";

/**
 * The device the browser build signs in as, verbatim: platform 13 and type 0 for a browser, and the
 * fixed `deviceId` every browser sends.
 */
export const A3DOC_WEB_DEVICE = { devicePlatform: 13, deviceType: 0, deviceId: "123456789123456789123456789" } as const;
/**
 * Where a3doc sends a person after an MFA challenge: the web app's own pages. Canopy passes these
 * and not an address of its own, because nothing says a3doc accepts another. A person who opened
 * the challenge from elsewhere is left on that page, whose address carries the completion id
 * ({@link readMfaAddress}).
 */
export const A3DOC_MFA_REDIRECTS = {
  successRedirectUrl: "https://a3doc.wolterskluwer.es/mfa/success",
  errorRedirectUrl: "https://a3doc.wolterskluwer.es/mfa/error",
} as const;
/** `mfaStatus` from `LoginMfaBegin`, as the web app names them. */
export const A3DOC_MFA = { NONE: 0, OPTIONAL: 1, REQUIRED: 2 } as const;
/** The id of the root container ("Todos"). */
export const A3DOC_ROOT_CONTAINER = 1;
/** `errorCode` a3doc answers with when the session token is unknown or expired. */
export const TOKEN_INVALID = 6;
/** The message the web app also takes for an expired session, whatever its code. */
const SESSION_EXPIRED_MESSAGE = "La sesión ha caducado";
const tokenRefused = (body: { errorCode: number; errorMessage?: string }) =>
  body.errorCode === TOKEN_INVALID || (body.errorCode !== 0 && body.errorMessage?.trim() === SESSION_EXPIRED_MESSAGE);
/** `errorCode`s of a sign-in that repeating cannot fix: wrong login, blocked user, password to be changed. */
const LOGIN_REFUSED = new Set([4, 5, 8]);
/** The attribute id the web app filters on to find documents by title. */
const TITLE_ATTRIBUTE_ID = 3;

/**
 * The fetch this client needs, and nothing more. Structural on purpose: a runtime `fetch` and the
 * Substrat kernel's `FetchLike` both satisfy it, so the client stays free of either's typings.
 */
export interface A3docFetch {
  (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{
    readonly status: number;
    text(): Promise<string>;
  }>;
}

export interface A3docCredentials {
  companyCode: string;
  user: string;
  password: string;
}

export interface A3docClientConfig {
  credentials: A3docCredentials;
  fetch: A3docFetch;
  /** `…/WebAPI/v1`. Resolved from the company code via the address provider when absent. */
  apiBase?: string;
  addressProvider?: string;
  /**
   * A session an earlier call signed in for: its token and, when known, its endpoint. Calls start
   * with it instead of signing in, and get a new one only when a3doc says the token is not valid.
   */
  session?: { apiBase?: string; token: string };
  /**
   * How a new token is had when there is none, or a3doc refuses this one. `login` (the default) is
   * the login form, which stops at mandatory MFA. `none` never signs in: the token stands or falls.
   * A function is for a session a person passed MFA for: it is given the token a3doc no longer takes
   * and the web app's silent refresh (`v1/signIn`), and decides whether that may be called. There is
   * no way to have the silent refresh without one, because asking it again and again could lock the user.
   */
  renew?: "login" | "none" | A3docRenewal;
}

/** Answers a token to go on with instead of `deadToken`, or throws. See {@link A3docClientConfig.renew}. */
export type A3docRenewal = (deadToken: string, signIn: () => Promise<string>) => Promise<string>;

/**
 * Why a3doc will not sign this login in until a person does something: it wants MFA, it refused the
 * login itself, or the session a person signed in for has ended.
 */
export type A3docSignInReason = "mfa" | "refused" | "expired";

/** A signed-in a3doc session: what a later call needs to skip `Address` and the MFA login. */
export interface A3docSession {
  apiBase: string;
  token: string;
}

export class A3docError extends Error {
  constructor(
    readonly code: number,
    readonly method: string,
    detail?: string,
  ) {
    super(`a3doc ${method} failed: error ${code}${detail ? ` (${detail})` : ""}`);
    this.name = "A3docError";
  }
}

/** a3doc accepted the login but wants a person to pass its MFA challenge, which the connector cannot. */
export class A3docMfaRequiredError extends A3docError {
  constructor(readonly mfaStatus: number | undefined) {
    super(0, "LoginMfaBegin");
    this.message = "a3doc requires this user to confirm sign-in with MFA. Sign in again from the space's source settings.";
    this.name = "A3docMfaRequiredError";
  }
}

/** The session a person signed in for has ended, and a3doc gives no new one without them. */
export class A3docSessionEndedError extends A3docError {
  constructor(method: string, code = TOKEN_INVALID) {
    super(code, method);
    this.message = "The a3doc session has ended. Sign in again from the space's source settings.";
    this.name = "A3docSessionEndedError";
  }
}

/**
 * The completion id in the address a3doc's MFA page ended on, as a person pasted it. Only that exact
 * https address is read (compared as text, so no other host, port, user or path passes for it), and
 * only its one `mfaCompletionId` comes out. `failed` is a3doc's own "could not be validated" page;
 * `unreadable` is anything else.
 */
export function readMfaAddress(text: string): { id: string } | { problem: "failed" | "unreadable" } {
  const address = text.trim().split("#")[0]!;
  const at = address.indexOf("?");
  const page = at < 0 ? address : address.slice(0, at);
  if (page === A3DOC_MFA_REDIRECTS.errorRedirectUrl) return { problem: "failed" };
  if (page !== A3DOC_MFA_REDIRECTS.successRedirectUrl || at < 0) return { problem: "unreadable" };
  const ids = address.slice(at + 1).split("&").filter((pair) => pair.startsWith("mfaCompletionId=")).map((pair) => pair.slice("mfaCompletionId=".length));
  if (ids.length !== 1) return { problem: "unreadable" };
  try {
    // As the web app reads it: percent-decoded, with a plus sign left as one.
    const id = decodeURIComponent(ids[0]!);
    return /^[\x21-\x7e]{1,2000}$/.test(id) ? { id } : { problem: "unreadable" };
  } catch {
    return { problem: "unreadable" };
  }
}

/** One node of `ContainersTree`: a folder. */
export interface A3Container {
  id: number;
  name: string;
  parentId?: number | null;
  numDocuments?: number;
  /** `null` on a leaf, not absent. */
  children?: A3Container[] | null;
}

/** One document from `GetDocumentsExtended` (PascalCase, as the API returns it). */
export interface A3Document {
  Id: string;
  /** Sequential document number: unique, so it disambiguates equal titles. */
  Code?: number;
  Title?: string;
  /** Extension WITH the leading dot, upper-case: ".PDF". */
  Type?: string;
  /** Kilobytes, rounded down. */
  Size?: number;
  /** The document's own date, `DD/MM/YYYY`. */
  Date?: string;
  /** `DD/MM/YYYY HH:MM:SS`, Spanish wall-clock time. */
  DateModified?: string;
  CustomerId?: string;
  CustomerName?: string;
  /** A document can sit in several containers at once. */
  ContainersId?: number[];
}

export interface DocumentPage {
  total: number;
  documents: A3Document[];
}

export interface UserInfo {
  name: string;
  email: string;
  userType: number;
  role: number;
}

export interface UploadInput {
  containerIds: number[];
  /** The a3doc customer (NIF/CIF) the document is filed under. */
  customerId: string;
  title: string;
  /** With or without the leading dot; sent lower-case with one, as the web app does. */
  extension: string;
  bytes: Uint8Array;
}

/** What a3doc wants before it signs this login in. */
export interface A3docSignInStart {
  mfaStatus: number | undefined;
  /** Where the person enters a3doc's code; null when a3doc gave no usable address. */
  challengeUrl: string | null;
}

type TitleSearch = { containerId: number; children: boolean; title: string };

export interface A3docClient {
  /** Sign in now (a probe's check). Every other method signs in on its own when it needs to. */
  signIn(): Promise<void>;
  /** The first half of the login form: checks the login and says whether MFA applies. Signs nobody in. */
  beginSignIn(): Promise<A3docSignInStart>;
  /** The second half, with the id a person's MFA challenge ended in. The client then holds the session. */
  completeSignIn(mfaCompletionId: string, mfaStatus?: number): Promise<A3docSession>;
  userInfo(): Promise<UserInfo>;
  containersTree(): Promise<A3Container[]>;
  listDocuments(opts: { containerId: number; children: boolean; pageIndex: number; pageSize: number }): Promise<DocumentPage>;
  /** Exact title matches from the first search page. */
  findByTitle(opts: TitleSearch): Promise<A3Document[]>;
  /** Exact matches and whether the first page was sufficient to rule out more matches. */
  searchByTitle(opts: TitleSearch): Promise<{ documents: A3Document[]; complete: boolean }>;
  /** The document's bytes, or `null` when a3doc answers that it has no such document. */
  download(documentId: string): Promise<Uint8Array | null>;
  /** Adds a NEW document (a3doc never replaces one) and returns its id. */
  upload(input: UploadInput): Promise<string>;
  /** The session this client holds now (possibly one it signed in for), or null before it has one. */
  session(): A3docSession | null;
  /** Set once a3doc refused to sign this login in, for a reason only a person can fix. */
  signInRefusal(): A3docSignInReason | null;
}

/** Roles the web app hides its upload page from (`userRol` 1 and 6). */
export const canUploadAs = (role: number) => role !== 1 && role !== 6;

interface Envelope {
  errorCode: number;
  errorMessage?: string;
}

export function createA3docClient(config: A3docClientConfig): A3docClient {
  const doFetch = config.fetch;
  const { companyCode, user, password } = config.credentials;
  let apiBase = config.apiBase?.replace(/\/+$/, "") ?? config.session?.apiBase ?? null;
  // A session for another endpoint (a configured `apiBase` that moved) is not this one's.
  let token: string | null = config.session && (!config.apiBase || !config.session.apiBase || config.session.apiBase === apiBase) ? config.session.token : null;
  const renew = config.renew ?? "login";
  /** The refusal, and the error it came as: a login a3doc refused is never tried twice in one call. */
  let refusal: { reason: A3docSignInReason; error: Error } | null = null;

  async function post<T>(url: string, body: unknown, what: string): Promise<T> {
    const res = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return readJson<T>(res, what);
  }

  async function resolveApiBase(): Promise<string> {
    if (apiBase) return apiBase;
    const provider = (config.addressProvider ?? A3DOC_ADDRESS_PROVIDER).replace(/\/+$/, "");
    const res = await doFetch(`${provider}/v1/Address/${encodeURIComponent(companyCode)}`);
    const body = await readJson<{ errorCode?: number; errorMessage?: string; URL?: string }>(res, "Address", true);
    if (!body.URL) throw new A3docError(body.errorCode ?? 0, "Address", body.errorMessage || "unknown company code");
    // The provider answers with the WebAPI root; the web app then calls `<URL>/v1/<Method>`.
    apiBase = `${body.URL.replace(/\/+$/, "")}/v1`;
    return apiBase;
  }

  const loginBody = () => ({ ...A3DOC_WEB_DEVICE, tenant: companyCode, user, password });

  async function beginSignIn(): Promise<A3docSignInStart> {
    const base = await resolveApiBase();
    const begun = await post<Envelope & { mfaStatus?: unknown; MfaStatus?: unknown; MfaUiUrl?: unknown; mfaUiUrl?: unknown }>(
      `${base}/LoginMfaBegin`,
      { ...loginBody(), ...A3DOC_MFA_REDIRECTS },
      "LoginMfaBegin",
    );
    if (begun.errorCode) throw new A3docError(begun.errorCode, "LoginMfaBegin", begun.errorMessage);
    // A status a3doc does not give is treated as MFA it will not name: never guessed past. One it
    // gives as text ("0") is the same number.
    const raw = begun.mfaStatus !== undefined ? begun.mfaStatus : begun.MfaStatus;
    const mfaStatus = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : undefined;
    const url = begun.MfaUiUrl || begun.mfaUiUrl;
    return { mfaStatus, challengeUrl: typeof url === "string" && /^https:\/\/[^\s]+$/i.test(url) ? url : null };
  }

  async function completeSignIn(mfaCompletionId: string, mfaStatus: number): Promise<A3docSession> {
    const base = await resolveApiBase();
    const done = await post<Envelope & { token?: string }>(
      `${base}/LoginMfaComplete`,
      { ...loginBody(), mfaCompletionId, mfaStatus },
      "LoginMfaComplete",
    );
    if (done.errorCode || !done.token) throw new A3docError(done.errorCode ?? 0, "LoginMfaComplete", done.errorMessage);
    token = done.token;
    refusal = null;
    return { apiBase: base, token };
  }

  /**
   * Sign in as the web app's login form does. `LoginMfaBegin` checks the login and says whether MFA
   * applies; without it, or when it is optional (the form's "skip"), `LoginMfaComplete` with an
   * empty completion id hands out the token. Mandatory MFA needs a person at a3doc's challenge page.
   */
  async function login(): Promise<string> {
    const { mfaStatus } = await beginSignIn();
    if (mfaStatus !== A3DOC_MFA.NONE && mfaStatus !== A3DOC_MFA.OPTIONAL) throw new A3docMfaRequiredError(mfaStatus);
    return (await completeSignIn("", mfaStatus)).token;
  }

  /**
   * The web app's silent refresh. A refused password is said as such; any other refusal means the
   * session has ended, and only a person can start another.
   */
  async function refresh(): Promise<string> {
    const base = await resolveApiBase();
    let encoded: string;
    // The web app encodes with `btoa`, which takes Latin-1 only; its own login fails beyond that too.
    try { encoded = btoa(password); } catch { throw new A3docSessionEndedError("signIn", 0); }
    const body = await post<Envelope & { token?: string }>(`${base}/signIn`, { ...loginBody(), password: encoded }, "signIn");
    if (LOGIN_REFUSED.has(body.errorCode)) throw new A3docError(body.errorCode, "signIn", body.errorMessage);
    if (body.errorCode || !body.token) throw new A3docSessionEndedError("signIn", body.errorCode);
    token = body.token;
    return token;
  }

  async function signIn(): Promise<string> {
    if (refusal) throw refusal.error;
    try {
      if (renew === "none") throw new A3docSessionEndedError("UserInfo");
      if (renew === "login") return await login();
      // A session is only renewed, never started, from here: without a token there is nothing to renew.
      if (!token) throw new A3docSessionEndedError("UserInfo");
      return (token = await renew(token, refresh));
    } catch (error) {
      const reason = error instanceof A3docMfaRequiredError ? "mfa" as const
        : error instanceof A3docSessionEndedError ? "expired" as const
        : error instanceof A3docError && LOGIN_REFUSED.has(error.code) ? "refused" as const : null;
      if (reason) refusal = { reason, error: error as Error };
      throw error;
    }
  }

  /** POST one method; sign in first when there is no token, and once more when it expired. */
  async function call<T extends Envelope>(method: string, params: Record<string, unknown>): Promise<T> {
    const base = await resolveApiBase();
    const run = (t: string) => post<T>(`${base}/${method}`, { ...params, token: t }, method);
    let body = await run(token ?? (await signIn()));
    if (tokenRefused(body)) body = await run(await signIn());
    // A renewed token refused at once: the renewal's keeper says what happens next, which is not another sign-in.
    if (tokenRefused(body) && typeof renew === "function") body = await run(await signIn());
    return body;
  }

  /** `call`, refusing any non-zero `errorCode`. */
  async function ok<T extends Envelope>(method: string, params: Record<string, unknown>): Promise<T> {
    const body = await call<T>(method, params);
    if (body.errorCode) throw new A3docError(body.errorCode, method, body.errorMessage);
    return body;
  }

  const listParams = (containerId: number, children: boolean, pageIndex: number, pageSize: number, filter: unknown[] = []) => ({
    containersIdsToIgnore: [],
    containersIdsToSearch: [containerId],
    filter,
    pageIndex,
    pageSize,
    searchChildContainers: children,
    Order: "dateModified",
    Sort: "desc",
  });

  async function searchByTitle({ containerId, children, title }: TitleSearch) {
    const filter = [{ AttributeId: TITLE_ATTRIBUTE_ID, FilterValue: title, MatchWholeWord: true }];
    const limit = 100;
    const b = await ok<Envelope & { documents?: A3Document[]; countAllDocuments?: number }>(
      "GetDocumentsExtended",
      listParams(containerId, children, 0, limit, filter),
    );
    validateDocuments(b.documents);
    // a3doc can match loosely. Check completeness against the raw page before filtering.
    const total = b.countAllDocuments;
    if (total !== undefined && (!Number.isInteger(total) || total < 0)) {
      throw new Error("a3doc GetDocumentsExtended: invalid document count");
    }
    const complete = total === undefined ? b.documents.length < limit : total <= b.documents.length;
    return { documents: b.documents.filter((d) => (d.Title ?? "").trim() === title.trim()), complete };
  }

  return {
    async signIn() {
      await signIn();
    },
    beginSignIn,
    completeSignIn: (id, mfaStatus = A3DOC_MFA.REQUIRED) => completeSignIn(id, mfaStatus),
    signInRefusal: () => refusal?.reason ?? null,

    session() {
      return apiBase && token ? { apiBase, token } : null;
    },

    async userInfo() {
      const b = await ok<Envelope & { completeUserName?: string; mailAddress?: string; userType?: string; userRol?: string }>(
        "UserInfo",
        {},
      );
      return { name: b.completeUserName ?? "", email: b.mailAddress ?? "", userType: Number(b.userType), role: Number(b.userRol) };
    },

    async containersTree() {
      const b = await ok<Envelope & { tree?: A3Container[] }>("ContainersTree", {});
      if (!Array.isArray(b.tree)) throw new Error("a3doc ContainersTree: missing tree");
      return b.tree;
    },

    async listDocuments({ containerId, children, pageIndex, pageSize }) {
      const b = await ok<Envelope & { countAllDocuments?: number; documents?: A3Document[] }>(
        "GetDocumentsExtended",
        listParams(containerId, children, pageIndex, pageSize),
      );
      validateDocuments(b.documents);
      if (typeof b.countAllDocuments !== "number" || !Number.isInteger(b.countAllDocuments) || b.countAllDocuments < 0) {
        throw new Error("a3doc GetDocumentsExtended: invalid document count");
      }
      return { total: b.countAllDocuments, documents: b.documents };
    },

    searchByTitle,
    async findByTitle(opts) { return (await searchByTitle(opts)).documents; },

    async download(documentId) {
      const b = await call<Envelope & { content?: string }>("Download", { documentId });
      if (tokenRefused(b)) throw new A3docError(b.errorCode, "Download", b.errorMessage);
      // Any other refusal of a document id is a3doc answering about that document: it has none.
      if (b.errorCode) return null;
      if (typeof b.content !== "string") throw new Error("a3doc Download: missing content");
      return base64ToBytes(b.content);
    },

    async upload({ containerIds, customerId, title, extension, bytes }) {
      const ext = extension ? `.${extension.replace(/^\.+/, "")}`.toLowerCase() : "";
      const b = await ok<Envelope & { documentId?: string }>("Upload", {
        containersIds: containerIds,
        content: bytesToBase64(bytes),
        customerId,
        date: null,
        extension: ext,
        title,
      });
      if (!b.documentId) throw new A3docError(0, "Upload", "no document id returned");
      return b.documentId;
    },
  };
}

/** Reject incomplete listings before they can be interpreted as missing documents. */
function validateDocuments(value: unknown): asserts value is A3Document[] {
  if (!Array.isArray(value) || value.some((doc) =>
    !doc || typeof doc !== "object" || typeof doc.Id !== "string" || !doc.Id ||
    (doc.Title !== undefined && typeof doc.Title !== "string") ||
    (doc.ContainersId !== undefined && (!Array.isArray(doc.ContainersId) ||
      doc.ContainersId.some((id: unknown) => typeof id !== "number" || !Number.isInteger(id))))
  )) throw new Error("a3doc GetDocumentsExtended: invalid documents");
}

/**
 * Read an a3doc answer as JSON. The API always answers JSON, so a body that won't parse means we
 * never reached it (a proxy or CDN error page): say so instead of letting a raw `JSON.parse`
 * throw "Unexpected token …".
 */
async function readJson<T>(res: { status: number; text(): Promise<string> }, what: string, address = false): Promise<T> {
  const text = await res.text();
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`a3doc ${what}: HTTP ${res.status}${snippetOf(text, what)}`);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`a3doc ${what}: expected JSON but got HTTP ${res.status}${snippetOf(text, what)}`);
  }
  // The separate address provider returns { URL } on success, without a WebAPI envelope.
  const addressSuccess = address && body && typeof body === "object" &&
    !("errorCode" in body) && "URL" in body && typeof body.URL === "string" && body.URL.length > 0;
  if (!addressSuccess && (!body || typeof body !== "object" || !("errorCode" in body) || typeof body.errorCode !== "number")) {
    throw new Error(`a3doc ${what}: answer has no numeric errorCode`);
  }
  return body as T;
}

/** The start of an unreadable answer, for the error. A sign-in's answer is never quoted: it may hold a token. */
function snippetOf(text: string, what: string): string {
  if (/^(LoginMfa|signIn)/.test(what)) return "";
  return ` "${text.trim().replace(/\s+/g, " ").slice(0, 200) || "(empty body)"}"`;
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  // Chunked: spreading a multi-MB array into one String.fromCharCode overflows the stack.
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * a3doc dates are Spanish wall-clock strings (`DD/MM/YYYY[ HH:MM[:SS]]`) with no zone. Interpret
 * them in `timeZone` (default Europe/Madrid) and return ISO 8601 UTC, or undefined for anything
 * unrecognised.
 */
export function parseA3Date(s: string | undefined, timeZone = "Europe/Madrid"): string | undefined {
  const m = s?.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return undefined;
  const [, dd, mm, yyyy, hh, mi, ss] = m;
  const wall = Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh ?? 0), Number(mi ?? 0), Number(ss ?? 0));
  if (Number.isNaN(wall)) return undefined;
  // Two passes converge across a DST edge: the offset at the guessed instant, then at the corrected one.
  let utc = wall - zoneOffsetMs(wall, timeZone);
  utc = wall - zoneOffsetMs(utc, timeZone);
  return new Date(utc).toISOString();
}

/**
 * True when the wall-clock time `s` names happens twice in `timeZone` (the hour the clocks go
 * back). Such a time cannot say which of the two instants it was, so it is not a safe version key.
 */
export function isAmbiguousA3Date(s: string | undefined, timeZone = "Europe/Madrid"): boolean {
  const iso = parseA3Date(s, timeZone);
  if (!iso) return false;
  const t = Date.parse(iso);
  // When an instant an hour away shows the same wall clock, that wall clock names two instants.
  const wall = wallOf(t, timeZone);
  return wallOf(t - 3_600_000, timeZone) === wall || wallOf(t + 3_600_000, timeZone) === wall;
}

/** `timeZone`'s wall clock at instant `ts`, as a comparable number of milliseconds. */
function wallOf(ts: number, timeZone: string): number {
  return ts + zoneOffsetMs(ts, timeZone);
}

/** How far `timeZone`'s wall clock is ahead of UTC at instant `ts`. */
function zoneOffsetMs(ts: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ts));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(ts / 1000) * 1000;
}
