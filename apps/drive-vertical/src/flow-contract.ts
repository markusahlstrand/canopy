/**
 * What the flow routes take and answer, shared with the app (which must not bundle the routes).
 *
 * Flows belong to the install. Each is shown to whoever owns every space it touches, and the
 * routes answer with those spaces named, so the app can tag and filter by them.
 */
import { z } from '@substrat-run/contracts';
import { flowGraph, type FlowDelivery, type FlowGraph, type StoredFlow } from '@canopy/scope-drive/spec/model';

/** A space a flow touches: it watches it (the trigger), writes to it (a copy), or both. */
export interface FlowSpace { slug: string; name: string; watch: boolean; write: boolean }

/**
 * A folder one of a flow's checks looks for by id, as whoever asks sees it now. `missing`: it is
 * gone or not theirs to see (which of the two is not said). The flow itself runs with its author's
 * access, so it can still match one that only this person can't see.
 * `unknown`: its space could not be asked just now.
 */
export type FlowFolder = { space: string; folderId: string } & ({ state: 'found'; path: string } | { state: 'missing' | 'unknown' });

/** A flow as the app shows it. */
export interface FlowView extends StoredFlow { spaces: FlowSpace[]; folders: FlowFolder[] }

/** `GET /api/flows`. */
export interface FlowList {
  flows: FlowView[];
  /**
   * The spaces the caller owns: those a flow they edit may watch or copy into. `a3doc`: what
   * arrives there goes on to a3doc, which can't delete it, so a copy there deserves a wait first.
   */
  spaces: { slug: string; name: string; a3doc: boolean }[];
}

/** `PUT /api/flows`. */
export interface FlowSave { id?: string; name: string; enabled: boolean; graph: FlowGraph }

/** Its answer: the flow as saved, and what whoever saved it should know. Nothing in `warnings` stopped it. */
export interface FlowSaved extends FlowView { warnings: string[] }
/** What a flow just saved should be read with, in one text; empty for anything else. */
export const savedWarnings = (saved: unknown) => ((saved as { warnings?: string[] } | undefined)?.warnings ?? []).join(' ');

/**
 * What `PUT /api/flows` accepts. The route checks every save with it, and the app checks a flow
 * edited as JSON with it before sending, so both refuse the same things.
 */
export const flowSaveInput = z.object({
  id: z.string().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  graph: flowGraph,
});

/** One document a flow would act on now. */
export interface PreviewMatch {
  space: string;
  fileId: string; name: string; folderPath: string;
  category: string | null;
  /** It reaches an action only on some answer to a model question, asked when the flow runs. */
  needsAnswer: boolean;
  /** A saved flow already acted on it (or it is waiting for approval): running again skips it. */
  handled: boolean;
  /** Where its copies would file it, as 'space › path', when a copy works that out from its folders. */
  filedIn?: string[];
}

/** `POST /api/flows/preview`, with `{ id?, graph }`. Never calls a model. */
export interface FlowPreview {
  /** The first matches, space by space in file order. */
  matches: PreviewMatch[];
  /** All the documents that reach an action, `uncertain` of them only on a model's answer. */
  matched: number;
  uncertain: number;
  /** By node id: how many documents surely reach it, and how many maybe (on a model's answer). */
  reach: Record<string, number>;
  maybe: Record<string, number>;
  /** Documents looked at, and whether the watched spaces hold more than a preview reads. */
  scanned: number;
  truncated: boolean;
  /** The folders its checks look for by id: a `missing` one is why nothing counts as in it here, as a preview reads as whoever asks. */
  folders: FlowFolder[];
}

/**
 * A delivery as the app lists it: in which space the document is, and which flow it was. Asked
 * for proposals (`state=proposed`), each also says the folder the document is in and where the
 * flow's copies would file it, when the route can tell.
 */
export interface DeliveryView extends FlowDelivery {
  space: string; flowName: string;
  folderPath?: string;
  /** That folder and those above it by id, as the caller sees them: what an "in this folder" check looks through. */
  folderIds?: string[];
  /** As in a preview: 'space › path' for each copy that works its folder out from the document's. */
  filedIn?: string[];
}

/** `POST /api/flow-deliveries/decide`: one decision, answered with the delivery as it is now. */
export interface DeliveryDecision { space: string; flowId: string; fileId: string; versionId: string; decision: 'approve' | 'dismiss' | 'retry' }

/** How many decisions one `POST /api/flow-deliveries/decide` with `items` takes: more go in further requests. */
export const DECIDE_BATCH_LIMIT = 50;

/** `POST /api/flow-deliveries/decide` with `{ items }`: each decided on its own, by the same checks. */
export interface DeliveryDecisions { items: DeliveryDecision[] }

/**
 * One item's outcome, in the order asked. A refusal says why with the status a single decide
 * would have answered: 404 when the flow is not one the caller can see or does not watch that
 * space; 409 when the delivery is not there or not in a state to decide (already decided);
 * 403 when the space does not allow it. What succeeded stays done when others fail.
 */
export type DecisionResult = Omit<DeliveryDecision, 'decision'> & (
  | { ok: true; state: FlowDelivery['state'] }
  | { ok: false; status: number; error: string }
);

/** The answer to `{ items }`. */
export interface DecisionResults { results: DecisionResult[] }

/**
 * What a delivery's `detail` holds once a graph flow wrote it: the path the document took, the
 * model's answers, and what each action did (by node id). `at` is the wait it is paused at.
 */
export interface DeliveryDetail {
  path?: string[];
  answers?: Record<string, boolean>;
  done?: Record<string, Record<string, unknown>>;
  at?: string;
  approved?: boolean;
  error?: string;
  reason?: string;
}
