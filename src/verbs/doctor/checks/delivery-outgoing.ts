/**
 * Reports workflows whose local chain is ahead of the local Remit ref.
 * The fix is to push each named workflow. A store that cannot list streams reports none.
 */

import type { CheckResult } from '../schema.js';
import type { DoctorProbes } from '../probes.js';
import { outgoingWorkflows } from '../../delivery/after-verb.js';

/** Lists every workflow that still needs a push. */
export async function deliveryOutgoing(probes: DoctorProbes, _signal: AbortSignal): Promise<CheckResult> {
  const start = Date.now();
  const store = probes.eventStore;
  if (typeof store.listStreams !== 'function' || typeof store.getReadBackend !== 'function') {
    return { category: 'vcs', name: 'delivery-outgoing', status: 'Pass', message: 'No workflow is waiting to push.', durationMs: Date.now() - start };
  }
  const backend = store.getReadBackend();
  const outgoing = outgoingWorkflows(probes.repoRoot ?? process.cwd(), {
    listStreams: () => store.listStreams(),
    readEventChain: (streamId) => backend.readEventChain?.(streamId) ?? [],
  });
  if (outgoing.length === 0) {
    return { category: 'vcs', name: 'delivery-outgoing', status: 'Pass', message: 'No workflow is waiting to push.', durationMs: Date.now() - start };
  }
  const list = outgoing.map((item) => `${item.featureId} local ${item.localHead?.sequence ?? 0} ref ${item.refHead?.sequence ?? 'none'}`).join('; ');
  return {
    category: 'vcs',
    name: 'delivery-outgoing',
    status: 'Warning',
    message: `Outgoing workflows: ${list}.`,
    fix: 'Run remit push for each outgoing workflow.',
    durationMs: Date.now() - start,
  };
}
