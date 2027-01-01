import { HTTPException } from 'hono/http-exception';

/**
 * Whether a signed-in request comes from an assistant and not from the person in the app.
 *
 * The app signs in with a session cookie and nothing else. An assistant has no session: it is given a
 * token by the sign-in of `/api/mcp`, and the sign-in takes that token on every other route too. So a
 * request is the person's only when its session alone says who they are, whatever else it carries.
 * `/api/mcp` itself never reads the cookie (`bearerOnly`), so every call there is an assistant's.
 */
export async function calledByAssistant(headers: Headers, signedIn: (headers: Headers) => Promise<unknown>): Promise<boolean> {
  if (!headers.has('authorization')) return false;
  const session = new Headers(headers);
  session.delete('authorization');
  return !(await signedIn(session));
}

const wantsNetwork = (capability: unknown) => (capability as { kind?: unknown } | null)?.kind === 'net:fetch';

/**
 * What an assistant may ask when it installs or replaces a viewer: anything but network access, which a
 * person approves in the app. An approval of network it sends along is nobody's, so it is left out and the
 * drive would refuse the viewer even if this did not.
 */
export function viewerFromAssistant<T extends { manifest?: unknown; acceptCapabilities?: unknown }>(input: T): T {
  const asked = (input.manifest as { capabilities?: unknown } | null | undefined)?.capabilities;
  if (Array.isArray(asked) && asked.some(wantsNetwork)) {
    throw new HTTPException(403, {
      message: 'This viewer asks for network access, which only a person can approve. Ask them to add it in Canopy, under Settings → Viewers → Add a viewer. A viewer without network access can be added from here.',
    });
  }
  return Array.isArray(input.acceptCapabilities) ? { ...input, acceptCapabilities: input.acceptCapabilities.filter((c) => !wantsNetwork(c)) } : input;
}
