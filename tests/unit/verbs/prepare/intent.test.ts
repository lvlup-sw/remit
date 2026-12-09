/**
 * The bootstrap intent refuses a base that names a commit, because the integration ref of a workflow is the branch of its base.
 *
 * @oracle-sources: ../../../../src/verbs/prepare/intent.ts, the git revision syntax for a full or short object name
 */
import { describe, expect, it } from 'vitest';

import { PrepareIntentSchema } from '../../../../src/verbs/prepare/intent.js';

/** A bootstrap intent with the base `baseRef`. */
function bootstrapWith(baseRef: string): unknown {
  return {
    mode: 'bootstrap', workflowType: 'feature', baseRef, designRef: 'docs/design.md',
    approval: { decision: 'approved', designDigest: 'a'.repeat(64) },
  };
}

describe('PrepareIntentSchema', () => {
  /** A full or short commit ID as the bootstrap base refuses, and the message names the branch that settle checks. */
  it.each(['7c71715', '7c71715a8f0d4c3b2a1908f7e6d5c4b3a2918070', 'ABCDEF0123'])('Bootstrap_CommitBase_Refuses (%s)', (baseRef) => {
    const parsed = PrepareIntentSchema.safeParse(bootstrapWith(baseRef));
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toEqual(['baseRef']);
    expect(parsed.error?.issues[0]?.message).toContain(`refs/heads/${baseRef}`);
  });

  /** A branch name passes, also one that holds hexadecimal parts. */
  it.each(['main', 'feature/abc1234', 'release-3.0', 'deadbeef-fix'])('Bootstrap_BranchBase_Passes (%s)', (baseRef) => {
    expect(PrepareIntentSchema.safeParse(bootstrapWith(baseRef)).success).toBe(true);
  });
});
