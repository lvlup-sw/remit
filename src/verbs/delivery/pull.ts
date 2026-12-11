/**
 * `remit pull` fetches the Remit ref of one workflow, checks it, and loads it into the local store.
 * Every check runs before the first write. A refusal leaves the store unchanged.
 * Bundle bytes are written before the chain rows that pin them, and the rows go in one transaction.
 * Authenticated operation claims and segment inputs are loaded with the chain.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { DispatchContext } from '../../dispatch/core/dispatch.js';
import type { ToolResult } from '../../format.js';
import { EnvelopeSchema } from '../../contract/schemas/envelope.js';
import { capsuleDigest } from '../../contract/capsule/capsule-digest.js';
import { decodePreparedBundle, type PreparedBundleV1 } from '../../contract/capsule/prepared-bundle.js';
import { payloadRecordOf, receiptKeyId, verifyReceipt, type ReceiptFile } from '../../lifecycle/receipt.js';
import { ChainImportError, ClaimImportError } from '../../storage/backend.js';
import { localReceiptPublicKey } from '../receipt/handler.js';
import { GitRefError, capsuleTrailersOf, commitsMissingCapsule, fetchRemitRef, observeCheckout, publicRemoteOf, readRefFile, remitRefOf, resolveCommit } from './git-ref.js';
import { CLAIMS_FILE, ClaimTransferSchema, claimHandoff, type ClaimTransfer } from './claims.js';
import { DeliveryFeatureIdSchema, RemoteSchema, RepoRootSchema, deliveryFor, receiptOfRef } from './push.js';
import { capsuleTrailerLine } from '../../workflow/capsule/capsule-trailer.js';
import { bundleDigestsOf, divergenceFacts, malformedEventOf, partialSettlementOf, bundlePathOf, firstPrefixBreak, sha256Hex } from './ref-content.js';

const HexDigest = z.string().regex(/^[0-9a-f]{64}$/u, 'A digest is 64 lowercase hex characters.');

export const PullArgumentsSchema = z.object({
  featureId: DeliveryFeatureIdSchema,
  remote: RemoteSchema.optional().describe('The Git remote that holds the ref. The default is delivery.remote, and that defaults to origin.'),
  repoRoot: RepoRootSchema.optional().describe('The absolute path of a work tree of the repository. The default is the working directory.'),
  trustedKeys: z.array(z.string().min(1)).max(32).optional()
    .describe('Public key files in PEM form of the trusted authors. The default is delivery.trustedKeys. The local receipt signer is also trusted.'),
  planDigest: HexDigest.optional().describe('The approved SHA-256 of the typed plan. Pull refuses a capsule of another plan.'),
  head: z.string().min(1).regex(/^[^-\s][^\s]*$/u).optional()
    .describe('A revision. Each commit from the capsule base to it must carry a Remit-Capsule trailer that names a capsule of the workflow.'),
  dryRun: z.boolean().optional().describe('Run every check and write nothing.'),
}).strict();

/** Returns a typed refusal. */
function refusal(code: string, message: string, details?: Record<string, unknown>): ToolResult {
  return { success: false, error: { code, message, ...(details === undefined ? {} : { details }) } };
}

/** The key ids of the trusted authors: each named key file and the local signer. An unreadable file refuses. */
function trustedKeyIds(files: readonly string[], baseDir: string, stateDir: string): { ids: Set<string> } | { error: string } {
  const ids = new Set<string>();
  for (const file of files) {
    try {
      ids.add(receiptKeyId(fs.readFileSync(path.resolve(baseDir, file), 'utf8')));
    } catch (error) {
      return { error: `The trusted key file '${file}' is not a readable public key: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const local = localReceiptPublicKey(stateDir);
  if (local !== undefined) ids.add(receiptKeyId(local));
  return { ids };
}

/** The capsule digests and workflow type of the prepared rows of a chain. */
function preparedRowsOf(receipt: ReceiptFile): { digests: Set<string>; workflowType: string | undefined; bundleOfBody: string | undefined } {
  const digests = new Set<string>();
  let workflowType: string | undefined;
  let bundleOfBody: string | undefined;
  for (const row of receipt.chain) {
    const record = payloadRecordOf(row.payload);
    if (record.type !== 'workflow.prepared') continue;
    const data = record.data ?? {};
    if (typeof data.capsuleDigest === 'string') digests.add(data.capsuleDigest);
    if (typeof data.workflowType === 'string') workflowType = data.workflowType;
    if (data.capsuleVersion === receipt.body.capsuleVersion) bundleOfBody = bundleDigestsOf([row])[0];
  }
  return { digests, workflowType, bundleOfBody };
}

/** The base commit that every task of the capsule forks from, or undefined when the capsule pins none. */
function baseCommitOf(bundle: PreparedBundleV1): string | undefined {
  const entries = Object.values(bundle.capsule.settlementContract.taskVerification ?? {});
  return entries[0]?.baseCommit;
}

/** Runs `remit pull`. */
export async function handlePull(raw: Record<string, unknown>, ctx: DispatchContext): Promise<ToolResult> {
  const parsed = PullArgumentsSchema.safeParse(raw);
  if (!parsed.success) return refusal('INVALID_INPUT', parsed.error.message);
  const { featureId, planDigest, head } = parsed.data;
  const dryRun = parsed.data.dryRun ?? false;
  const baseDir = ctx.cwd ?? process.cwd();
  const repoRoot = path.resolve(parsed.data.repoRoot ?? baseDir);
  const delivery = deliveryFor(repoRoot);
  if ('error' in delivery) return refusal('CONFIG_INVALID', delivery.error);
  const remote = parsed.data.remote ?? delivery.settings.remote;
  const published = publicRemoteOf(repoRoot, remote);
  const keyFiles = parsed.data.trustedKeys ?? delivery.settings.trustedKeys;
  const backend = ctx.eventStore.getReadBackend();
  if (backend.readEventChain === undefined || backend.importEventChain === undefined
    || backend.readWorkflowClaims === undefined || backend.importWorkflowClaims === undefined) {
    return refusal('RECEIPT_UNSUPPORTED', 'This store keeps no hash chain.');
  }
  const trusted = trustedKeyIds(keyFiles, baseDir, ctx.eventStore.dir);
  if ('error' in trusted) return refusal('INVALID_INPUT', trusted.error);

  try {
    const tip = fetchRemitRef(repoRoot, remote, featureId, { moveRef: !dryRun });
    if (tip === undefined) return refusal('REF_NOT_FOUND', `The remote '${remote}' holds no ref ${remitRefOf(featureId)}.`);
    const receipt = receiptOfRef(repoRoot, tip);
    if (receipt === undefined) return refusal('RECEIPT_INVALID', `The ref commit ${tip} holds no readable receipt.`);
    if (receipt.body.streamId !== featureId) {
      return refusal('OUT_OF_SCOPE', `The receipt names workflow '${receipt.body.streamId}', not '${featureId}'.`);
    }
    const verdict = verifyReceipt(receipt);
    if (!verdict.valid) {
      return refusal('RECEIPT_INVALID', `The receipt of ${tip} does not verify.`, { failed: verdict.checks.filter((check) => !check.passed) });
    }
    if (!trusted.ids.has(receipt.signature.keyId)) {
      return refusal('UNTRUSTED_AUTHOR', `The receipt key ${receipt.signature.keyId} is not a trusted key. Pass the public key of its author with trustedKeys.`,
        { keyId: receipt.signature.keyId });
    }
    if (planDigest !== undefined && receipt.body.designDigest !== planDigest) {
      return refusal('PLAN_DIGEST_MISMATCH', `The capsule was compiled from plan ${receipt.body.designDigest}, not the approved plan ${planDigest}.`);
    }

    const bundles = new Map<string, Buffer>();
    for (const digest of bundleDigestsOf(receipt.chain)) {
      const bytes = readRefFile(repoRoot, tip, bundlePathOf(digest));
      if (bytes === undefined || sha256Hex(bytes) !== digest) {
        return refusal('CUSTODY_CORRUPT', `The bundle ${digest} of the ref is missing or does not hash to its name.`);
      }
      bundles.set(digest, bytes);
    }
    const prepared = preparedRowsOf(receipt);
    const preparedBytes = prepared.bundleOfBody === undefined ? undefined : bundles.get(prepared.bundleOfBody);
    let preparedBundle: PreparedBundleV1;
    try {
      if (preparedBytes === undefined) throw new Error('The prepared row names no bundle.');
      preparedBundle = decodePreparedBundle(preparedBytes);
    } catch (error) {
      return refusal('CUSTODY_CORRUPT', `The prepared bundle does not decode: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (capsuleDigest(preparedBundle.capsule) !== receipt.body.capsuleDigest) {
      return refusal('CUSTODY_CORRUPT', 'The prepared bundle does not hold the capsule that the receipt names.');
    }

    let trailerChecked = 0;
    if (head !== undefined) {
      const base = baseCommitOf(preparedBundle);
      if (base === undefined) return refusal('TRAILER_MISMATCH', 'The capsule pins no base commit, so the trailer range has no start.');
      const commits = capsuleTrailersOf(repoRoot, base, resolveCommit(repoRoot, head));
      const missing = commitsMissingCapsule(commits, prepared.digests);
      if (missing.length > 0) {
        return refusal('TRAILER_MISMATCH', `${missing.length} commit(s) from ${base} to ${head} do not carry a Remit-Capsule trailer of this workflow.`,
          { commits: missing.map((entry) => entry.commit), expected: [...prepared.digests].sort() });
      }
      trailerChecked = commits.length;
    }

    const local = backend.readEventChain(featureId);
    const breakAt = firstPrefixBreak(local, receipt.chain);
    if (breakAt !== undefined) {
      return refusal('REF_DIVERGED', `The local chain of '${featureId}' differs from the ref at sequence ${breakAt}.`,
        { ...divergenceFacts(featureId, local, receipt.chain, receipt.signature.keyId), refHead: receipt.body.head });
    }

    const malformed = malformedEventOf(featureId, receipt.chain);
    if (malformed !== undefined) return refusal('CUSTODY_CORRUPT', malformed);

    const claimBytes = readRefFile(repoRoot, tip, CLAIMS_FILE);
    let transferred: ClaimTransfer = { claims: [], inputs: [] };
    if (claimBytes !== undefined) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(claimBytes.toString('utf8'));
      } catch {
        return refusal('PARTIAL_SETTLEMENT', 'The transferred claims do not authenticate.');
      }
      const parsedClaims = ClaimTransferSchema.safeParse(parsedJson);
      if (!parsedClaims.success) return refusal('PARTIAL_SETTLEMENT', 'The transferred claims do not authenticate.');
      transferred = parsedClaims.data;
    }
    const localClaims = backend.readWorkflowClaims(featureId);
    const handoff = claimHandoff(featureId, receipt.chain, transferred, localClaims);
    if (handoff.refusal !== undefined) return refusal('PARTIAL_SETTLEMENT', handoff.refusal);

    const partial = partialSettlementOf(receipt.body.capsuleVersion, receipt.chain,
      Object.keys(preparedBundle.capsule.settlementContract.taskVerification ?? {}), local.length, handoff.covered);
    if (partial !== undefined) return refusal('PARTIAL_SETTLEMENT', partial);

    const scope = preparedBundle.capsule.settlementContract.scope;
    const observed = observeCheckout(repoRoot);
    let imported: number;
    try {
      imported = backend.importEventChain(featureId, receipt.chain, { checkOnly: true });
    } catch (error) {
      if (error instanceof ChainImportError) return refusal(error.reason === 'diverged' ? 'REF_DIVERGED' : 'CUSTODY_CORRUPT', error.message);
      throw error;
    }
    try {
      backend.importWorkflowClaims(featureId, transferred, { checkOnly: true });
    } catch (error) {
      if (error instanceof ClaimImportError) return refusal('PARTIAL_SETTLEMENT', error.message);
      throw error;
    }
    if (!dryRun) {
      for (const [digest, bytes] of bundles) await ctx.eventStore.bundleStore.put(bytes, { algorithm: 'sha256', value: digest });
      try {
        imported = backend.importEventChain(featureId, receipt.chain);
        backend.importWorkflowClaims(featureId, transferred);
      } catch (error) {
        if (error instanceof ChainImportError) {
          return refusal(error.reason === 'diverged' ? 'REF_DIVERGED' : 'CUSTODY_CORRUPT', error.message);
        }
        if (error instanceof ClaimImportError) return refusal('PARTIAL_SETTLEMENT', error.message);
        throw error;
      }
      if (prepared.workflowType !== undefined) ctx.eventStore.registerStream(featureId, prepared.workflowType);
    }

    return {
      success: true,
      data: {
        featureId,
        pulled: !dryRun,
        dryRun,
        commit: tip,
        ref: remitRefOf(featureId),
        remote: published.remote,
        remoteUrl: published.remoteUrl,
        imported,
        rows: receipt.chain.length,
        bundles: bundles.size,
        capsuleVersion: receipt.body.capsuleVersion,
        capsuleDigest: receipt.body.capsuleDigest,
        designDigest: receipt.body.designDigest,
        trailer: capsuleTrailerLine(receipt.body.capsuleDigest),
        trailerCommits: trailerChecked,
        head: receipt.body.head,
        settled: receipt.body.settled,
        outcome: receipt.body.outcome,
        keyId: receipt.signature.keyId,
        checkout: {
          pinned: scope?.checkout ?? null,
          repository: scope?.repository ?? null,
          matches: scope !== undefined && observed.toplevel === scope.checkout && observed.repository === scope.repository,
        },
      },
      _meta: { workflowExists: true },
    };
  } catch (error) {
    if (error instanceof GitRefError) return refusal(error.code, error.message);
    return refusal('INTERNAL_ERROR', error instanceof Error ? error.message : String(error));
  }
}

const ChainPoint = z.object({ sequence: z.number(), rowHash: z.string() }).strict();

const PullData = z.object({
  featureId: z.string(),
  pulled: z.boolean(),
  dryRun: z.boolean(),
  commit: z.string(),
  ref: z.string(),
  remote: z.string(),
  remoteUrl: z.string(),
  imported: z.number(),
  rows: z.number(),
  bundles: z.number(),
  capsuleVersion: z.number(),
  capsuleDigest: z.string(),
  designDigest: z.string(),
  trailer: z.string(),
  trailerCommits: z.number(),
  head: ChainPoint,
  settled: ChainPoint.nullable(),
  outcome: z.string().nullable(),
  keyId: z.string(),
  checkout: z.object({ pinned: z.string().nullable(), repository: z.string().nullable(), matches: z.boolean() }).strict(),
}).strict();

/** `pull` success: the loaded ref and the checkout that settle needs. */
export const PullOutputSchema = EnvelopeSchema(PullData);
