/**
 * Each page of the capsule read lists the sorted invariant ids that the capsule cites and the trailer line of the feature.
 * @oracle-sources: authored fixture invariant statements, the capsule digest of the prepared row
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EventStore } from '../../../../src/events/store.js';
import { encodePreparedBundle } from '../../../../src/contract/capsule/prepared-bundle.js';
import { fixture, prepared } from '../../../helpers/capsule/prepared-authority.js';
import { handleReadPreparedCapsule } from '../../../../src/verbs/prepare/read-prepared-capsule.js';
import { PreparedDetailOutputSchema } from '../../../../src/registry/output-schemas.js';
import { makeTempDir, rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';

const close: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of close.splice(0).reverse()) await fn(); });

describe('capsule read citations', () => {
  /** The page names each cited id once, in sorted order, and leaves out a statement with no id or an empty id. */
  it('CapsuleRead_ListsCitedInvariantIdsAndTrailer', async () => {
    const root = makeTempDir('capsule-citations-'); close.push(() => rmrfAsync(root));
    const events = new EventStore(root); await events.initialize(); close.push(() => events.close());
    const base = fixture();
    const bundle = { ...base, capsule: { ...base.capsule, authority: { ...base.capsule.authority, invariants: [
      { id: 'INV-15', statement: 'Remit runs on one machine.' },
      { statement: 'History is append-only.' },
      { id: '', statement: 'An empty id is not a citation.' },
      { id: 'INV-1', statement: 'Rows keep their hashes.' },
      { id: 'INV-15', statement: 'The frame rejects consensus.' },
    ] } } };
    const digest = await events.bundleStore.put(encodePreparedBundle(bundle));
    const row = prepared(bundle);
    await events.append(bundle.capsule.identity.workflowId, { type: row.type, schemaVersion: '1.0', data: { ...row.data,
      bundleRefs: [{ artifactId: 'run-bundle:fixture', digest }] } });
    const ctx = { stateDir: root, eventStore: events };
    const result = await handleReadPreparedCapsule({ streamId: bundle.capsule.identity.workflowId, capsuleVersion: bundle.capsule.identity.capsuleVersion }, root, ctx);
    const parsed = PreparedDetailOutputSchema.parse(result);
    if (!parsed.success) throw new Error(JSON.stringify(parsed));
    const capsule = String(row.data?.capsuleDigest);
    expect(parsed.data).toMatchObject({ invariantIds: ['INV-1', 'INV-15'], trailer: `Remit-Capsule: ${capsule}`, trailerFlag: `--trailer "Remit-Capsule: ${capsule}"` });
  });
});
