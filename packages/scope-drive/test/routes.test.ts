/**
 * The HTTP surface, pinned.
 *
 * `mountOperations` derives the table from each operation's `http`, which is the
 * point — but a derived table that mounted nothing, moved a path or changed a verb
 * would pass every other test in this package, because the scenario suite calls
 * operations directly and never boots a host.
 */
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { mountApi } from '../src/routes.js';

describe('the derived route table', () => {
  it('mounts one route per operation that declares a URL', () => {
    const mounted = mountApi(new Hono(), async () => {
      throw new Error('not reached: this test never resolves a stub');
    });
    // `/api` and Hono's `:param` spelling are the platform's, not ours — the
    // declaration carries `/folders/{folderId}/files` and the mount decides how that
    // reaches a router. Pinning what it actually mounted is the point.
    expect(mounted.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'DELETE /api/contacts/:contactId',
      'DELETE /api/events/:eventId',
      'DELETE /api/files/:fileId',
      'DELETE /api/files/:fileId/comments/:commentId',
      'DELETE /api/folders/:folderId',
      'DELETE /api/folders/:folderId/shares',
      'DELETE /api/plugins/:id',
      'DELETE /api/projects/:projectId',
      'DELETE /api/stores/:storeId',
      'DELETE /api/task-lists/:listId',
      'DELETE /api/tasks/:taskId',
      'DELETE /api/tasks/:taskId/links/:linkId',
      'DELETE /api/tasks/:taskId/notes/:noteId',
      'GET /api/calendar',
      'GET /api/changes',
      'GET /api/contacts',
      'GET /api/contacts/:contactId',
      'GET /api/files/:fileId',
      'GET /api/files/:fileId/comments',
      'GET /api/files/:fileId/details',
      'GET /api/files/:fileId/graph',
      'GET /api/files/:fileId/tasks',
      'GET /api/files/:fileId/text',
      'GET /api/files/:fileId/versions',
      'GET /api/files/:fileId/versions/:versionId',
      'GET /api/folders/:folderId/all-files',
      'GET /api/folders/:folderId/contents',
      'GET /api/folders/:folderId/files',
      'GET /api/folders/:folderId/folders',
      'GET /api/folders/:folderId/metadata',
      'GET /api/folders/:folderId/shares',
      'GET /api/folders/by-path',
      'GET /api/folders/shared-with-me',
      'GET /api/graph/agreement',
      'GET /api/graph/entities',
      'GET /api/graph/entities/:entityId',
      'GET /api/graph/review/entities',
      'GET /api/graph/suggestions',
      'GET /api/mail/messages',
      'GET /api/messages/relevant',
      'GET /api/messages/search',
      'GET /api/messages/sources',
      'GET /api/messages/thread',
      'GET /api/messages/threads',
      'GET /api/messages/weights',
      'GET /api/people',
      'GET /api/people/access',
      'GET /api/plugins',
      'GET /api/plugins/:id/source',
      'GET /api/projects',
      'GET /api/projects/:projectId',
      'GET /api/recent',
      'GET /api/search',
      'GET /api/shopping',
      'GET /api/source',
      'GET /api/source/changes',
      'GET /api/stores',
      'GET /api/stores/:storeId/items',
      'GET /api/task-activity',
      'GET /api/task-lists/:listId/suggestions',
      'GET /api/tasks',
      'GET /api/tasks/:taskId',
      'GET /api/trash',
      'GET /api/tree',
      'PATCH /api/contacts/:contactId',
      'PATCH /api/events/:eventId',
      'PATCH /api/files/:fileId',
      'PATCH /api/files/:fileId/details',
      'PATCH /api/files/:fileId/versions/:versionId',
      'PATCH /api/folders/:folderId',
      'PATCH /api/plugins/:id',
      'PATCH /api/projects/:projectId',
      'PATCH /api/stores/:storeId',
      'PATCH /api/task-lists/:listId',
      'PATCH /api/tasks/:taskId',
      'POST /api/contacts',
      'POST /api/events',
      'POST /api/files/:fileId/comments',
      'POST /api/files/:fileId/graph/correct',
      'POST /api/files/:fileId/graph/decisions',
      'POST /api/files/:fileId/move',
      'POST /api/files/:fileId/restore',
      'POST /api/files/:fileId/retry-send',
      'POST /api/files/:fileId/send-to-s3',
      'POST /api/files/:fileId/send-to-source',
      'POST /api/files/:fileId/versions',
      'POST /api/files/:fileId/versions/:versionId/restore',
      'POST /api/folders/:folderId/files',
      'POST /api/folders/:folderId/move',
      'POST /api/folders/:folderId/restricted',
      'POST /api/folders/:folderId/s3-change',
      'POST /api/folders/:folderId/shares',
      'POST /api/folders/:parentId/ensure-path',
      'POST /api/folders/:parentId/folders',
      'POST /api/graph/addresses',
      'POST /api/graph/agreement',
      'POST /api/graph/entities/:entityId/merge',
      'POST /api/graph/entities/:entityId/remove',
      'POST /api/messages/put-away',
      'POST /api/messages/sources',
      'POST /api/messages/sources/remove',
      'POST /api/messages/vote',
      'POST /api/messages/weights',
      'POST /api/projects',
      'POST /api/source/changes/:changeId',
      'POST /api/stores',
      'POST /api/task-lists',
      'POST /api/task-lists/:listId/snoozes',
      'POST /api/tasks',
      'POST /api/tasks/:taskId/links',
      'POST /api/tasks/:taskId/notes',
      'PUT /api/files/:fileId/category',
      'PUT /api/files/:fileId/display-name',
      'PUT /api/plugins',
      'PUT /api/plugins/:id/kinds',
      'PUT /api/task-settings',
      'PUT /api/tasks/:taskId/steps',
    ]);
  });

  /**
   * The operations that must NOT be reachable over HTTP, named rather than merely absent
   * from the list above.
   *
   * Both are writes whose authority comes from something the caller cannot be trusted to
   * assert about itself: `record-person` writes a display identity that only the worker's
   * verified session knows, and `record-text` writes extraction output about a version.
   * Adding an `http` block to either would pass the assertion above by simply appearing in
   * it, so the property is stated on its own.
   */
  it('mounts no route for the operations only the worker may invoke', () => {
    const mounted = mountApi(new Hono(), async () => {
      throw new Error('not reached: this test never resolves a stub');
    });
    /**
     * The OPERATION, not the path. My first version of this matched path substrings, which
     * pins a spelling rather than the property: an `http` block mounting
     * `drive/record-person` at `/api/me/identity` would have passed it. Each mounted route
     * carries the operation it serves, so that is what gets asserted.
     */
    const operations = mounted.map((r) => r.operation);
    expect(operations).not.toContain('drive/record-person');
    expect(operations).not.toContain('drive/record-text');
    expect(operations).not.toContain('drive/forget-person');
    // Flows belong to the install, so the worker serves them; the runner's reads and writes are the runner's.
    for (const op of ['drive/delete-flow', 'drive/flow-deliveries', 'drive/legacy-flows', 'drive/automation-claim', 'drive/automation-ack',
      'drive/automation-pending', 'drive/record-flow-delivery', 'drive/record-file-origin', 'drive/file-facts', 'drive/flow-candidates',
      // The platform trusts a usage line as sent: a route would let anyone with read access invent one.
      'drive/record-model-usage', 'drive/release-model-usage']) {
      expect(operations).not.toContain(op);
    }
  });
});
