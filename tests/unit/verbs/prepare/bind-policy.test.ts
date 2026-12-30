/**
 * Tests of the invariant policy that prepare binds from the design checks and the catalogs of a checkout.
 *
 * @oracle-sources: ../../../../src/verbs/prepare/bind-policy.ts, the design and catalog text that this file writes, and the limit of 64 rules for one policy
 */
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseInvariantCatalog } from '../../../../src/workflow/policy/invariants-loader.js';
import { bindInvariantPolicy } from '../../../../src/verbs/prepare/bind-policy.js';
import { loadCheckoutConfig } from '../../../../src/verbs/prepare/prepare-scope.js';
import { readDesignRecord } from '../../../../src/workflow/design-record/read.js';
import { makeTempDir, rmrf } from '../../../../tools/test-helpers/temp-dir.js';
import { task, textOf } from '../../../helpers/capsule/prepared-authority.js';

describe('compiled invariant rules', () => {
  function bind(checks: NonNullable<ReturnType<typeof task>['policyChecks']>, existing: readonly string[] = []) {
    const checkout = makeTempDir('policy-bind-');
    try {
      const config = loadCheckoutConfig(checkout);
      const record = readDesignRecord(Buffer.from(textOf([task('T-01', { policyChecks: checks })])), 'approved.md');
      if (!config.ok || record.kind !== 'typed') throw new Error('The controlled policy fixture did not parse');
      return bindInvariantPolicy({ checkout, config: config.config, workflowType: 'feature', phase: 'review',
        snapshot: record.snapshot, includeDesignTasks: true, envelope: ['src/foo.ts'], authorityIds: [],
        captured: { entries: new Map(), byId: new Map(), ruleIds: new Set(existing) } });
    } finally {
      rmrf(checkout);
    }
  }

  const predicate = { kind: 'grep', pattern: 'FORBIDDEN' };
  const rule = { id: 'TASK-RULE', summary: 'Preserve the output.', enforcement: { mode: 'check' as const, check: predicate } };

  it('BindInvariantPolicy_ATaskRule_RecordsItsTaskAndSource', () => {
    const policy = bind([rule]);
    expect(policy.evaluator).toBe('invariant-diff-v1');
    expect(policy.rules.map(candidate => candidate.id)).toEqual(['SDLC-2', 'SDLC-3', rule.id]);
    expect(policy.rules.find(candidate => candidate.id === rule.id)).toMatchObject({
      taskId: 'T-01',
      source: { kind: 'design', reference: 'approved.md' },
      enforcement: { mode: 'check', tree: '{"kind":"grep","pattern":"FORBIDDEN"}' },
    });
  });

  function bindDatabaseRules(count: number, approvalMode: 'agent' | 'human') {
    const checkout = makeTempDir('policy-catalog-');
    try {
      writeFileSync(join(checkout, '.remit.yml'), JSON.stringify({ verification: { approvalMode },
        invariants: { catalogs: [{ path: 'team.md', tier: 'user' }] } }));
      const text = ['---', 'schema-version: 3', 'invariants:', ...Array.from({ length: count }, (_item, index) => [
        `  - id: DB-${index}`, '    dimension: lint', '    axis: substrate', '    cost-of-load: always-load', '    phase-affinity: [ review ]',
        '    applies-to:', '      - "src/db/**"', '    summary: Keep the schema.', '    references: []', '    severity:', '      default: blocking',
        '    enforcement:', '      mode: check', '      check:', '        kind: grep', "        pattern: 'FORBIDDEN'"].join('\n')), '---', ''].join('\n');
      const catalog = parseInvariantCatalog(text, 'team.md');
      const config = loadCheckoutConfig(checkout);
      const record = readDesignRecord(Buffer.from(textOf([task('T-01')])), 'approved.md');
      if (!config.ok || record.kind !== 'typed') throw new Error('The controlled policy fixture did not parse');
      return bindInvariantPolicy({ checkout, config: config.config, workflowType: 'feature', phase: 'review',
        snapshot: record.snapshot, includeDesignTasks: true, envelope: ['src/foo.ts'], authorityIds: [],
        captured: { entries: new Map([['team.md', catalog]]), ruleIds: new Set(),
          byId: new Map(catalog.map(entry => [entry.id, { kind: 'catalog' as const, reference: 'team.md', digest: 'a'.repeat(64) }])) } });
    } finally {
      rmrf(checkout);
    }
  }

  /** The plan touches `src/foo.ts`, and each catalog rule covers `src/db/**`. Agent mode pins such a rule apart from the reviewed rules. */
  it('BindInvariantPolicy_ARuleOutsideThePlan_IsPinnedAsUnplanned', () => {
    const policy = bindDatabaseRules(1, 'agent');
    expect(policy.scoped).toBe(false);
    expect(policy.rules.map(entry => entry.id)).toEqual(['SDLC-2', 'SDLC-3']);
    expect(policy.unplannedRules?.map(entry => entry.id)).toEqual(['DB-0']);
  });

  /** Human mode, and a catalog that the policy cannot hold, keep the refusal of files outside the plan. */
  it('BindInvariantPolicy_HumanModeOrTooManyRules_StaysScoped', () => {
    for (const policy of [bindDatabaseRules(1, 'human'), bindDatabaseRules(63, 'agent')]) {
      expect(policy.scoped).toBe(true);
      expect(policy).not.toHaveProperty('unplannedRules');
      expect(policy.rules.map(entry => entry.id)).toEqual(['SDLC-2', 'SDLC-3']);
    }
    expect(bindDatabaseRules(62, 'agent').unplannedRules).toHaveLength(62);
  });

  it('BindInvariantPolicy_ARepeatedIdentifier_RefusesCompetingAuthority', () => {
    expect(() => bind([rule], [rule.id])).toThrow(/duplicates a rule/);
  });

  it('BindInvariantPolicy_OppositeChecksAtTheSameScope_RefusesBeforeSettlement', () => {
    expect(() => bind([rule, { ...rule, id: 'TASK-OPPOSITE', enforcement: {
      mode: 'check', check: { not: predicate },
    } }])).toThrow(/contradict each other/);
  });
});
