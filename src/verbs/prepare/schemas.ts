/**
 * The Zod output schema for `prepare`. It mirrors `PreparedCapsuleReceipt` in
 * `types.ts`, so the registration carries a real `outputSchema`.
 *
 * Every object is `.passthrough()`, so a new field cannot cause an
 * INTERNAL_ERROR in the adapter. The capsule is an open record. The capsule
 * contract validated it before custody, and a second check here can reject a
 * recorded capsule when the contract adds a field.
 */

import { z } from 'zod';
import { EnvelopeSchema } from '../../contract/schemas/envelope.js';
import { CapsuleIdentitySchema, CapsuleTaskContextSchema, CapsuleFieldDescriptorSchema } from '../../contract/capsule/remit-capsule.js';
import { SharedStableIdSchema } from '../../contract/capsule/stable-id.js';
import { BundleRefV1Schema } from '../../events/bundle/digest-references.js';
import { TRAILER_FLAG_PATTERN } from '../../workflow/capsule/capsule-trailer.js';

const ReceiptBundleRefSchema = z
  .object({
    artifactId: z.string().min(1),
    digest: z.object({ algorithm: z.string().min(1), value: z.string().min(1) }).passthrough(),
  })
  .passthrough();

export const PreparedCapsuleReceiptData = z
  .object({
    operationId: z.string().min(1),
    streamId: z.string().min(1),
    workflowId: z.string().min(1),
    capsuleVersion: z.number().int().min(1),
    capsuleDigest: z.string().regex(/^[0-9a-f]{64}$/),
    trailerFlag: z.string().min(1).optional(),
    definitionVersion: z.string().min(1),
    capsule: z.record(z.string(), z.unknown()),
    tailSequence: z.number().int().nonnegative(),
    bundleRefs: z.array(ReceiptBundleRefSchema).min(1).optional(),
    recompile: z
      .object({
        priorCapsuleVersion: z.number().int().min(1),
        priorDesignVersion: z.number().int().min(1),
        nextDesignVersion: z.number().int().min(2),
        declaredTasks: z.array(z.string().min(1)),
        invalidatedTasks: z.array(z.string().min(1)),
      })
      .passthrough()
      .optional(),
    capsuleDiff: z.object({
      from: z.object({ capsuleVersion: z.number().int().min(1), capsuleDigest: z.string() }).passthrough(),
      to: z.object({ capsuleVersion: z.number().int().min(1), capsuleDigest: z.string() }).passthrough(),
      sections: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
      flags: z.array(z.record(z.string(), z.unknown())),
    }).passthrough().optional(),
    decisions: z.object({
      approved: z.number().int().nonnegative(),
      answered: z.number().int().nonnegative(),
      delegated: z.number().int().nonnegative(),
      unbound: z.array(z.object({ taskId: z.string().min(1), decisionId: z.string().min(1) }).passthrough()),
      uncovered: z.array(z.union([
        z.object({ decisionId: z.string().min(1), path: z.string().min(1), value: z.json() }).passthrough(),
        z.object({ decisionId: z.string().min(1), path: z.string().min(1), length: z.number().int().nonnegative() }).passthrough(),
      ])).min(1).optional(),
    }).passthrough().optional(),
    designUnits: z.object({
      incomplete: z.array(z.object({
        streamId: z.string().min(1),
        reason: z.string().min(1),
        capsuleVersion: z.number().int().min(1).optional(),
      }).passthrough()).min(1),
    }).passthrough().optional(),
  })
  .passthrough();

export const PreparedCapsuleOutputSchema = EnvelopeSchema(PreparedCapsuleReceiptData);

/**
 * Historical detail pages retain complete authored context and exact custody coordinates.
 * The staged read declaration will consume this schema when its public route is registered.
 */
const PreparedTaskPageSchema = z.object({
  operationId: SharedStableIdSchema,
  capsule: CapsuleIdentitySchema.extend({ capsuleVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
  capsuleDigest: z.string().regex(/^[a-f0-9]{64}$/),
  bundleRefs: z.tuple([BundleRefV1Schema]),
  total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  invariantIds: z.array(z.string().min(1)),
  trailer: z.string().regex(/^Remit-Capsule: [a-f0-9]{64}$/),
  trailerFlag: z.string().regex(TRAILER_FLAG_PATTERN),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  limit: z.number().int().min(1).max(10),
  count: z.number().int().min(0).max(10),
  items: z.array(z.object({ taskId: SharedStableIdSchema,
    stage: z.object({ kind: z.literal('task-batch'), stepId: SharedStableIdSchema }).strict(),
    context: CapsuleTaskContextSchema, resultContract: z.array(CapsuleFieldDescriptorSchema),
  }).strict()).max(10),
  continuation: z.object({ action: z.literal('read_prepared_capsule'),
    arguments: z.object({ streamId: SharedStableIdSchema, capsuleVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), limit: z.number().int().min(1).max(10) }).strict(),
  }).strict().optional(),
}).strict();

/** A byte page of the canonical capsule. Joining the decoded pages gives the exact prepared digest. */
const PreparedBytesPageSchema = z.strictObject({
  part: z.literal('bytes'), capsuleDigest: z.string().regex(/^[a-f0-9]{64}$/), offset: z.number().int().nonnegative(),
  totalBytes: z.number().int().positive(), base64: z.string().min(1).max(4096), nextOffset: z.number().int().positive().optional(),
});
export const PreparedDetailOutputSchema = EnvelopeSchema(z.union([PreparedTaskPageSchema, PreparedBytesPageSchema]));

/** Paging coordinates are closed and safe to serialize at their largest admitted values. */
export const ReadPreparedCapsuleArguments = z.object({
  streamId: SharedStableIdSchema,
  part: z.literal('bytes').optional(),
  capsuleVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(10).optional(),
}).strict();
