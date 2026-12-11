/**
 * The push that follows prepare and settle.
 * The verb commits first. A push failure leaves that result unchanged.
 * A manual delivery rule pushes only when the command passes push as true.
 */

import type { DispatchContext } from '../../dispatch/core/dispatch.js';
import type { ToolResult } from '../../format.js';
import { isFeatureStream } from '../../dispatch/core/infra-streams.js';
import { localRemitCommit, remitRefOf } from './git-ref.js';
import { deliveryFor, handlePush, receiptOfRef } from './push.js';

/** One head of a workflow chain. */
export interface ChainHead {
  readonly sequence: number;
  readonly rowHash: string;
}

/** The delivery fact on a prepare or settle result. */
export interface DeliveryReport {
  readonly status: 'pushed' | 'upToDate' | 'failed' | 'skipped';
  readonly code?: string;
  readonly commit?: string;
  readonly ref: string;
  readonly remote: string;
}

/** A workflow whose local chain head differs from the receipt on the local Remit ref. */
export interface OutgoingWorkflow {
  readonly featureId: string;
  readonly localHead: ChainHead | null;
  readonly refHead: ChainHead | null;
  readonly outgoing: boolean;
}

/** Whether this verb pushes. An explicit flag wins over the delivery rule. */
export function pushRequested(verb: 'prepare' | 'settle', flag: boolean | undefined, mode: 'manual' | 'on-prepare' | 'on-settle' | 'always'): boolean {
  if (flag === true) return true;
  if (flag === false) return false;
  if (mode === 'always') return true;
  if (mode === 'on-prepare') return verb === 'prepare';
  if (mode === 'on-settle') return verb === 'settle';
  return false;
}

/** The local chain head and the head recorded on the local Remit ref. */
export function outgoingOf(repoRoot: string, featureId: string, chain: readonly ChainHead[]): OutgoingWorkflow {
  const last = chain.at(-1);
  const localHead = last === undefined ? null : { sequence: last.sequence, rowHash: last.rowHash };
  const commit = localRemitCommit(repoRoot, featureId);
  const receipt = commit === undefined ? undefined : receiptOfRef(repoRoot, commit);
  const refHead = receipt === undefined ? null : receipt.body.head;
  const outgoing = localHead !== null && (refHead === null || refHead.sequence !== localHead.sequence || refHead.rowHash !== localHead.rowHash);
  return { featureId, localHead, refHead, outgoing };
}

/** Every workflow id that matches a delivery ref and whose chain is ahead of that ref. */
export function outgoingWorkflows(repoRoot: string, store: { listStreams?: () => readonly string[]; readEventChain?: (streamId: string) => readonly ChainHead[] }): readonly OutgoingWorkflow[] {
  if (typeof store.listStreams !== 'function' || typeof store.readEventChain !== 'function') return [];
  const found: OutgoingWorkflow[] = [];
  for (const featureId of store.listStreams()) {
    if (!isFeatureStream(featureId) || !/^[a-z0-9-]+$/u.test(featureId)) continue;
    const report = outgoingOf(repoRoot, featureId, store.readEventChain(featureId));
    if (report.outgoing) found.push(report);
  }
  return found;
}

/** A string field of a record, or undefined. */
function textField(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const field = Reflect.get(value, key);
  return typeof field === 'string' && field.length > 0 ? field : undefined;
}

/** The feature id of a verb result, or of the request when the result names none. */
function featureOf(result: ToolResult, raw: Record<string, unknown>): string | undefined {
  return textField(result.data, 'streamId') ?? textField(result.data, 'workflowId') ?? textField(result.data, 'featureId')
    ?? textField(raw, 'featureId') ?? textField(raw, 'streamId');
}

/** The result with a delivery report added. The success flag stays as the verb left it. */
function withDelivery(result: ToolResult, delivery: DeliveryReport): ToolResult {
  const data = typeof result.data === 'object' && result.data !== null ? result.data : {};
  return { ...result, data: { ...data, delivery } };
}

/**
 * Pushes after a successful prepare or settle when the flag or the delivery rule says so.
 * A failed push is recorded on the result and the verb success flag stays true.
 */
export async function finishDelivery(result: ToolResult, verb: 'prepare' | 'settle', raw: Record<string, unknown>, ctx: DispatchContext): Promise<ToolResult> {
  if (!result.success) return result;
  const flag = raw.push;
  if (flag !== undefined && typeof flag !== 'boolean') return result;
  const featureId = featureOf(result, raw);
  const repoRoot = textField(raw, 'repoRoot') ?? ctx.cwd ?? process.cwd();
  if (featureId === undefined) return result;
  const ref = remitRefOf(featureId);
  const loaded = deliveryFor(repoRoot);
  if ('error' in loaded) {
    if (flag !== true) return result;
    return withDelivery(result, { status: 'failed', code: 'CONFIG_INVALID', ref, remote: 'origin' });
  }
  const remote = loaded.settings.remote;
  if (!pushRequested(verb, flag, loaded.settings.push)) {
    if (flag === false) return withDelivery(result, { status: 'skipped', ref, remote });
    return result;
  }
  try {
    const pushed = await handlePush({ featureId, repoRoot, remote }, ctx);
    if (!pushed.success) {
      const code = textField(pushed.error, 'code') ?? 'GIT_FAILED';
      return withDelivery(result, { status: 'failed', code, ref, remote });
    }
    const commit = textField(pushed.data, 'commit');
    const reportedRemote = textField(pushed.data, 'remote') ?? remote;
    const upToDate = typeof pushed.data === 'object' && pushed.data !== null && Reflect.get(pushed.data, 'upToDate') === true;
    const didPush = typeof pushed.data === 'object' && pushed.data !== null && Reflect.get(pushed.data, 'pushed') === true;
    if (!upToDate && !didPush) return withDelivery(result, { status: 'failed', code: 'WORKFLOW_NOT_FOUND', ref, remote: reportedRemote });
    return withDelivery(result, { status: upToDate ? 'upToDate' : 'pushed', ...(commit === undefined ? {} : { commit }), ref, remote: reportedRemote });
  } catch {
    return withDelivery(result, { status: 'failed', code: 'GIT_FAILED', ref, remote });
  }
}

/** The inspect result with the outgoing delivery fact added. A refused or empty inspect stays unchanged. */
export function inspectDelivery(result: ToolResult, raw: Record<string, unknown>, ctx: DispatchContext): ToolResult {
  if (!result.success) return result;
  const featureId = textField(raw, 'featureId');
  if (featureId === undefined) return result;
  if (typeof result.data !== 'object' || result.data === null || Reflect.get(result.data, 'workflowExists') === false) return result;
  const chain = ctx.eventStore.getReadBackend().readEventChain?.(featureId) ?? [];
  return { ...result, data: { ...result.data, delivery: outgoingOf(ctx.cwd ?? process.cwd(), featureId, chain) } };
}
