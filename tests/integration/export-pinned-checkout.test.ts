/**
 * Export resolves the artifact references of a prepared workflow against the checkout that its capsule pins, not the shell directory.
 * @oracle-sources: ../../src/projections/views/lifecycle/export.ts, a real bootstrap through prepare and the bytes of the archives on disk
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleViewExport } from '../../src/projections/views/lifecycle/export.js';
import { makeTempDir, rmrfAsync } from '../../tools/test-helpers/temp-dir.js';
import { bootstrapFixture, receipt, STREAM } from '../helpers/capsule/bootstrap-store.js';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe('export of a prepared workflow', () => {
  /** An export from the checkout and an export from another directory hold the same artifacts and the same content hash. */
  it('Export_FromAnotherDirectory_ResolvesArtifactsInThePinnedCheckout', async () => {
    const s = await bootstrapFixture(cleanup);
    receipt(await s.call());
    const elsewhere = makeTempDir('export-elsewhere-');
    cleanup.push(() => rmrfAsync(elsewhere));
    const exportFrom = async (cwd: string, name: string) => {
      const output = path.join(s.root, name);
      const result = await handleViewExport({ featureId: STREAM, output }, { ...s.context, cwd });
      if (!result.success) throw new Error(JSON.stringify(result.error));
      return { data: result.data as { readonly missingArtifacts?: readonly string[] }, hash: createHash('sha256').update(await readFile(output)).digest('hex') };
    };

    const inside = await exportFrom(s.checkout, 'inside.zip');
    const outside = await exportFrom(elsewhere, 'outside.zip');

    expect(outside.data.missingArtifacts ?? []).toEqual(inside.data.missingArtifacts ?? []);
    expect(outside.hash).toBe(inside.hash);
  });
});
