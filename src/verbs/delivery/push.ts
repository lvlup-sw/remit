/**
 * `remit push` writes the evidence of one workflow to its Remit ref and pushes the ref without force.
 * The ref commit holds the signed receipt of the local chain, the operation claims, and every run bundle that the chain references.
 * Its parent is the remote tip, so the ref history is the chain of receipts. It changes no branch, index or working tree.
 * A delete removes that ref with a lease and leaves the event store unchanged.
 */

import * as path from 'node:path';
import { z } from 'zod';
import type { DispatchContext } from '../../dispatch/core/dispatch.js';
import type { ToolResult } from '../../format.js';
import { EnvelopeSchema } from '../../contract/schemas/envelope.js';
import { ReceiptFileSchema, payloadRecordOf, verifyReceipt, type ReceiptFile } from '../../lifecycle/receipt.js';
import { BOUND_KNOWLEDGE_NOTICE } from '../../utils/bound-knowledge-notice.js';
import { buildReceipt } from '../receipt/handler.js';
import { deliverySettings } from '../../config/remit-config-schema.js';
import { loadRemitConfigOutcome } from '../../config/load-remit-config.js';
import { decodePreparedBundle, type PreparedBundleV1 } from '../../contract/capsule/prepared-bundle.js';
import { GitRefError, capsuleTrailersOf, commitsMissingCapsule, deleteRemitRef, fetchRemitRef, publicRemoteOf, pushRemitRef, readRefFile, remitRefOf, resolveCommit, writeRefCommit, type RefFile } from './git-ref.js';
import { CLAIMS_FILE, claimFileBytes } from './claims.js';
import { capsuleTrailerLine, trailerFlagOf } from '../../workflow/capsule/capsule-trailer.js';
import { bundleDigestsOf, bundlePathOf, divergenceFacts, firstPrefixBreak, RECEIPT_FILE, sha256Hex } from './ref-content.js';

/** A workflow id. It holds only lowercase letters, digits and hyphens, so it is a safe ref name component. */
export const DeliveryFeatureIdSchema = z.string().min(1).regex(/^[a-z0-9-]+$/u);

/** A Git remote name or URL. A leading hyphen is refused, so the value cannot read as a Git option. */
export const RemoteSchema = z.string().min(1).regex(/^[^-\s][^\s]*$/u, 'A remote is a remote name or URL with no leading hyphen and no space.');

/** An absolute path of a Git work tree. */
export const RepoRootSchema = z.string().regex(/^(?:\/|[A-Za-z]:[\\/])/u, 'repoRoot is an absolute path.');

export const PushArgumentsSchema = z.object({
  featureId: DeliveryFeatureIdSchema,
  remote: RemoteSchema.optional().describe('The Git remote that receives the ref. The default is delivery.remote, and that defaults to origin.'),
  repoRoot: RepoRootSchema.optional().describe('The absolute path of a work tree of the repository. The default is the working directory.'),
  dryRun: z.boolean().optional().describe('Report the commit that push would write, and move no ref.'),
  head: z.string().min(1).optional().describe('Compare Remit-Capsule trailers from the capsule base to this revision before writing the ref.'),
  delete: z.boolean().optional().describe('Delete the Remit ref on the remote and the local ref. The event store keeps the workflow.'),
  discardUnpushed: z.boolean().optional().describe('Delete the ref even when the local chain holds rows the remote receipt does not.'),
}).strict();

/** The delivery block of the checkout, or the error when the config file does not load. */
export function deliveryFor(repoRoot: string): { readonly settings: ReturnType<typeof deliverySettings> } | { readonly error: string } {
  const loaded = loadRemitConfigOutcome(repoRoot);
  if (loaded.kind === 'invalid') return { error: loaded.message };
  return { settings: deliverySettings(loaded.kind === 'loaded' ? loaded.result.config : undefined) };
}

/** Returns a typed refusal. */
function refusal(code: string, message: string, details?: Record<string, unknown>): ToolResult {
  return { success: false, error: { code, message, ...(details === undefined ? {} : { details }) } };
}

/** The receipt of a ref commit. A missing or malformed file gives undefined. */
export function receiptOfRef(repoRoot: string, commit: string): ReceiptFile | undefined {
  const bytes = readRefFile(repoRoot, commit, RECEIPT_FILE);
  if (bytes === undefined) return undefined;
  try {
    const parsed = ReceiptFileSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The message of a ref commit. */
function commitMessage(receipt: ReceiptFile): string {
  const { body } = receipt;
  const state = body.outcome === null ? 'prepared' : `settled ${body.outcome}`;
  return `remit ${body.streamId}: capsule ${body.capsuleVersion} ${state}, head ${body.head.sequence}\n\nCapsule digest ${body.capsuleDigest}.\n`;
}

/** The timestamp of the head row of a receipt, or the epoch when the row names none. */
function headTimestamp(receipt: ReceiptFile): string {
  const head = receipt.chain.at(-1);
  if (head === undefined) return new Date(0).toISOString();
  try {
    const parsed: unknown = JSON.parse(head.payload);
    const value: unknown = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'timestamp') : undefined;
    return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : new Date(0).toISOString();
  } catch {
    return new Date(0).toISOString();
  }
}

/**
 * Checks the evidence of a remote ref commit as pull does: the receipt verifies, and each bundle hashes to its name.
 * It returns the refusal for the first failure, or undefined when the evidence holds.
 */
function remoteEvidenceBreak(repoRoot: string, commit: string, remoteReceipt: ReceiptFile): { code: string; message: string } | undefined {
  if (!verifyReceipt(remoteReceipt).valid) return { code: 'RECEIPT_INVALID', message: `The receipt of the remote ref commit ${commit} does not verify.` };
  for (const digest of bundleDigestsOf(remoteReceipt.chain)) {
    const bytes = readRefFile(repoRoot, commit, bundlePathOf(digest));
    if (bytes === undefined || sha256Hex(bytes) !== digest) {
      return { code: 'CUSTODY_CORRUPT', message: `The bundle ${digest} of the remote ref is missing or does not hash to its name.` };
    }
  }
  return undefined;
}

/** Runs `remit push`. Each refusal writes nothing to the ref. */
export async function handlePush(raw: Record<string, unknown>, ctx: DispatchContext): Promise<ToolResult> {
  const parsed = PushArgumentsSchema.safeParse(raw);
  if (!parsed.success) return refusal('INVALID_INPUT', parsed.error.message);
  const { featureId } = parsed.data;
  const dryRun = parsed.data.dryRun ?? false;
  const repoRoot = path.resolve(parsed.data.repoRoot ?? ctx.cwd ?? process.cwd());
  const delivery = deliveryFor(repoRoot);
  if ('error' in delivery) return refusal('CONFIG_INVALID', delivery.error);
  const remote = parsed.data.remote ?? delivery.settings.remote;
  const published = publicRemoteOf(repoRoot, remote);
  const built = await buildReceipt(ctx, featureId, { requireSettlement: false });
  if (built.kind === 'absent') return { success: true, data: { featureId, workflowExists: false, pushed: false }, _meta: { workflowExists: false } };
  if (built.kind === 'refused') return refusal(built.code, built.message);
  const { receipt } = built;

  const files: RefFile[] = [{ path: RECEIPT_FILE, bytes: Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`, 'utf8') }];
  let bundles = 0;
  for (const digest of bundleDigestsOf(receipt.chain)) {
    try {
      files.push({ path: bundlePathOf(digest), bytes: Buffer.from(await ctx.eventStore.bundleStore.resolve({ algorithm: 'sha256', value: digest })) });
      bundles += 1;
    } catch (error) {
      return refusal('CUSTODY_CORRUPT', `The bundle ${digest} is missing or does not match its digest: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (parsed.data.delete === true) {
    return deleteWorkflowRef(ctx, featureId, repoRoot, remote, published, dryRun, parsed.data.discardUnpushed === true);
  }
  const claimBytes = claimFileBytes(ctx.eventStore.getReadBackend().readWorkflowClaims?.(featureId) ?? { claims: [], inputs: [] });
  if (claimBytes !== undefined) files.push({ path: CLAIMS_FILE, bytes: claimBytes });
  if (parsed.data.head !== undefined) {
    const refused = trailerRefusal(repoRoot, receipt, files, parsed.data.head);
    if (refused !== undefined) return refused;
  }

  try {
    const parent = fetchRemitRef(repoRoot, remote, featureId, { moveRef: !dryRun });
    if (parent !== undefined) {
      const remoteReceipt = receiptOfRef(repoRoot, parent);
      if (remoteReceipt === undefined) return refusal('REF_DIVERGED', `The remote ref of '${featureId}' holds no readable receipt.`);
      const breakAt = firstPrefixBreak(remoteReceipt.chain, receipt.chain);
      if (breakAt !== undefined) {
        return refusal('REF_DIVERGED', `The remote chain of '${featureId}' differs from the local chain at sequence ${breakAt}. Pull or start a new workflow.`,
          { ...divergenceFacts(featureId, receipt.chain, remoteReceipt.chain, remoteReceipt.signature.keyId) });
      }
      if (remoteReceipt.body.head.sequence === receipt.body.head.sequence && remoteReceipt.body.head.rowHash === receipt.body.head.rowHash) {
        const remoteClaims = readRefFile(repoRoot, parent, CLAIMS_FILE);
        const sameClaims = remoteClaims === undefined ? claimBytes === undefined : claimBytes !== undefined && remoteClaims.equals(claimBytes);
        if (sameClaims) {
          const broken = remoteEvidenceBreak(repoRoot, parent, remoteReceipt);
          if (broken !== undefined) return refusal(broken.code, broken.message);
          return success(featureId, remoteReceipt, { pushed: false, upToDate: true, commit: parent, parent: null, bundles, dryRun, ...published });
        }
      }
    }
    const commit = writeRefCommit(repoRoot, files, parent, commitMessage(receipt), headTimestamp(receipt));
    if (!dryRun) pushRemitRef(repoRoot, remote, featureId, commit);
    return success(featureId, receipt, { pushed: !dryRun, upToDate: false, commit, parent: parent ?? null, bundles, dryRun, ...published });
  } catch (error) {
    if (error instanceof GitRefError) return refusal(error.code, error.message);
    return refusal('INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
  }
}

/**
 * Deletes the remote ref when the fetch still matches, then deletes the local ref.
 * A local chain that holds rows the remote receipt does not refuses unless `discardUnpushed` is set.
 * A dry run reports the commit and moves no ref. The event store keeps the stream.
 */
function deleteWorkflowRef(
  ctx: DispatchContext,
  featureId: string,
  repoRoot: string,
  remote: string,
  published: { readonly remote: string; readonly remoteUrl: string },
  dryRun: boolean,
  discardUnpushed: boolean,
): ToolResult {
  const backend = ctx.eventStore.getReadBackend();
  if (backend.readEventChain === undefined) return refusal('RECEIPT_UNSUPPORTED', 'This store keeps no hash chain.');
  let fetched: string | undefined;
  try {
    fetched = fetchRemitRef(repoRoot, remote, featureId, { moveRef: false });
  } catch (error) {
    if (error instanceof GitRefError) return refusal(error.code, error.message);
    return refusal('INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
  }
  if (fetched === undefined) return refusal('REF_NOT_FOUND', `The remote ref ${remitRefOf(featureId)} does not exist.`);
  const remoteReceipt = receiptOfRef(repoRoot, fetched);
  if (remoteReceipt === undefined) return refusal('REF_DIVERGED', `The remote ref of '${featureId}' holds no readable receipt.`);
  const local = backend.readEventChain(featureId);
  const facts = divergenceFacts(featureId, local, remoteReceipt.chain, remoteReceipt.signature.keyId);
  if (facts.localOnly > 0 && !discardUnpushed) {
    return refusal('REF_AHEAD_LOCAL', `The local chain of '${featureId}' holds ${facts.localOnly} row(s) the remote receipt does not.`, { ...facts });
  }
  const data = {
    featureId, workflowExists: local.length > 0, pushed: false, deleted: !dryRun, dryRun, commit: fetched,
    ref: remitRefOf(featureId), ...published,
  };
  if (!dryRun) {
    try {
      deleteRemitRef(repoRoot, remote, featureId, fetched);
    } catch (error) {
      if (error instanceof GitRefError) return refusal(error.code, error.message);
      return refusal('INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
    }
  }
  return { success: true, data, _meta: { workflowExists: local.length > 0 } };
}

/**
 * The trailer refusal for `head`, or undefined when every commit from the capsule base carries this workflow.
 * The check runs before the ref is written, so a gap leaves the ref unchanged.
 */
function trailerRefusal(repoRoot: string, receipt: ReceiptFile, files: readonly RefFile[], head: string): ToolResult | undefined {
  const prepared = preparedDigestsOf(receipt);
  const bundleOfBody = prepared.bundleOfBody;
  const bytes = bundleOfBody === undefined ? undefined : files.find((file) => file.path === bundlePathOf(bundleOfBody))?.bytes;
  if (bytes === undefined) return refusal('CUSTODY_CORRUPT', 'The prepared bundle is missing, so the trailer range has no capsule.');
  let bundle: PreparedBundleV1;
  try {
    bundle = decodePreparedBundle(bytes);
  } catch (error) {
    return refusal('CUSTODY_CORRUPT', `The prepared bundle does not decode: ${error instanceof Error ? error.message : String(error)}`);
  }
  const base = Object.values(bundle.capsule.settlementContract.taskVerification ?? {})[0]?.baseCommit;
  if (base === undefined) return refusal('TRAILER_MISMATCH', 'The capsule pins no base commit, so the trailer range has no start.');
  let commits: ReturnType<typeof capsuleTrailersOf>;
  try {
    commits = capsuleTrailersOf(repoRoot, base, resolveCommit(repoRoot, head));
  } catch (error) {
    if (error instanceof GitRefError) return refusal('TRAILER_MISMATCH', error.message);
    throw error;
  }
  const missing = commitsMissingCapsule(commits, prepared.digests);
  if (missing.length === 0) return undefined;
  return refusal('TRAILER_MISMATCH', `${missing.length} commit(s) from ${base} to ${head} do not carry a Remit-Capsule trailer of this workflow.`,
    { commits: missing.map((entry) => entry.commit), expected: [...prepared.digests].sort(), flag: trailerFlagOf(receipt.body.capsuleDigest) });
}

/** The capsule digests of the prepared rows, and the bundle of the receipt capsule. */
function preparedDigestsOf(receipt: ReceiptFile): { readonly digests: Set<string>; readonly bundleOfBody: string | undefined } {
  const digests = new Set<string>();
  let bundleOfBody: string | undefined;
  for (const row of receipt.chain) {
    const record = payloadRecordOf(row.payload);
    if (record.type !== 'workflow.prepared') continue;
    const data = record.data ?? {};
    if (typeof data.capsuleDigest === 'string') digests.add(data.capsuleDigest);
    if (data.capsuleVersion === receipt.body.capsuleVersion) bundleOfBody = bundleDigestsOf([row])[0];
  }
  return { digests, bundleOfBody };
}

/** The success envelope of a push. */
function success(featureId: string, receipt: ReceiptFile, result: {
  pushed: boolean; upToDate: boolean; commit: string; parent: string | null; bundles: number; dryRun: boolean;
  remote: string; remoteUrl: string;
}): ToolResult {
  const { body } = receipt;
  return {
    success: true,
    data: {
      featureId,
      workflowExists: true,
      ...result,
      ref: remitRefOf(featureId),
      capsuleVersion: body.capsuleVersion,
      capsuleDigest: body.capsuleDigest,
      designDigest: body.designDigest,
      trailer: capsuleTrailerLine(body.capsuleDigest),
      trailerFlag: trailerFlagOf(body.capsuleDigest),
      head: body.head,
      settled: body.settled,
      outcome: body.outcome,
      keyId: receipt.signature.keyId,
      publicKeyPem: receipt.signature.publicKeyPem,
      notice: BOUND_KNOWLEDGE_NOTICE,
    },
    _meta: { workflowExists: true },
  };
}

const ChainPoint = z.object({ sequence: z.number(), rowHash: z.string() }).strict();

const PushData = z.object({
  featureId: z.string(),
  workflowExists: z.boolean(),
  pushed: z.boolean(),
  upToDate: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  commit: z.string().optional(),
  parent: z.string().nullable().optional(),
  bundles: z.number().optional(),
  ref: z.string().optional(),
  remote: z.string().optional(),
  remoteUrl: z.string().optional(),
  capsuleVersion: z.number().optional(),
  capsuleDigest: z.string().optional(),
  designDigest: z.string().optional(),
  trailer: z.string().optional(),
  trailerFlag: z.string().optional(),
  head: ChainPoint.optional(),
  settled: ChainPoint.nullable().optional(),
  outcome: z.string().nullable().optional(),
  keyId: z.string().optional(),
  publicKeyPem: z.string().optional(),
  notice: z.string().optional(),
  deleted: z.boolean().optional(),
}).strict();

/** `push` success: the ref commit, or the shape of an unknown workflow. */
export const PushOutputSchema = EnvelopeSchema(PushData);
