/**
 * Registrations for SOTA preflight, analysis, and escalation verbs:
 * `validate-plan`, `verify-claim`, `analyze-design`, and `propose-decision`.
 */

import { EnvelopeSchema } from '../../../contract/schemas/envelope.js';
import { withCappedShape } from '../../../output-schema-declaration.js';
import { AnalyzeDesignInputSchema, AnalyzeDesignOutputSchema } from '../../../verbs/analyze/schemas.js';
import {
  ProposeDecisionInputSchema,
  ProposeDecisionOutputSchema,
  ValidatePlanInputSchema,
  ValidatePlanOutputSchema,
  VerifyClaimInputSchema,
  VerifyClaimOutputSchema,
} from '../../../verbs/preflight/schemas.js';
import { declared, none, withActionContract, type ActionContract } from '../../action-contract.js';
import { LOCAL_MUTATION, READ_ONLY_LOCAL } from '../../annotations.js';
import { ALL_PHASES, DELEGATE_PHASES, REVIEW_PHASES, ROLE_ANY } from '../../phases.js';
import type { BuiltinActionDraft, BuiltinToolAction } from '../../types.js';

function withContract(
  action: BuiltinActionDraft,
  partial: {
    readonly requires?: ActionContract['requires'];
    readonly ensures?: ActionContract['ensures'];
    readonly needs: ActionContract['needs'];
    readonly resources?: ActionContract['touches']['resources'];
    readonly replay: ActionContract['replay'];
    readonly emissions?: ActionContract['emissions'];
  },
): BuiltinToolAction {
  return withActionContract(
    action,
    {
      requires: partial.requires ?? none('this action consumes no prior gate floor or approval'),
      ensures: partial.ensures ?? none('this action appends no ledger state'),
      needs: partial.needs,
      touches: {
        frame: 'single-machine',
        resources: partial.resources ?? none('this action claims no exclusive stream, path, worktree, or git-ref lock'),
      },
      executionAuthority: { kind: 'local' },
      replay: partial.replay,
      emissions: partial.emissions ?? none('this action appends no catalog events'),
    },
    { annotations: action.annotations },
  );
}

/** SOTA pre-approval analysis, stateless preflight, and contrastive escalation actions. */
export const preflightActions: readonly BuiltinToolAction[] = [
  withContract(
    {
      name: 'validate_plan',
      description:
        'Validate a draft typed design record before human approval. Checks Markdown heading spans, CheckDomain limits, ' +
        'boundary coverage, symmetry tier fork rules, and testFiles against .remit.yml. Appends no ledger events.',
      schema: ValidatePlanInputSchema,
      phases: ALL_PHASES,
      roles: ROLE_ANY,
      cli: {
        topLevel: 'validate-plan',
        flags: { featureId: { alias: 'f' } },
        examples: [
          'remit validate-plan --repo-root /path/to/repo --design-ref docs/specs/my-feature.md --json',
          'remit validate-plan --text @draft.md --require-boundary-coverage --json',
        ],
      },
      economy: { budgetTokens: 8000 },
      outputSchema: withCappedShape(EnvelopeSchema(ValidatePlanOutputSchema)),
      annotations: READ_ONLY_LOCAL,
    },
    {
      needs: declared('fs:read'),
      replay: { kind: 'safe-repeat' },
    },
  ),
  withContract(
    {
      name: 'verify_claim',
      description:
        'Run stateless worker-local preflight on a task claim before coordinator handoff. Checks allowed file scope, ' +
        'result contracts, approved check tables, baseRuns coordinates, and counterfactual perturbations. Appends no events.',
      schema: VerifyClaimInputSchema,
      phases: ALL_PHASES,
      roles: ROLE_ANY,
      cli: {
        topLevel: 'verify-claim',
        flags: { featureId: { alias: 'f' }, taskId: { alias: 't' } },
        examples: [
          'remit verify-claim -f my-feature -t T-01 --claim @claim.json --json',
        ],
      },
      economy: { budgetTokens: 8000 },
      outputSchema: withCappedShape(EnvelopeSchema(VerifyClaimOutputSchema)),
      annotations: READ_ONLY_LOCAL,
    },
    {
      needs: declared('fs:read'),
      resources: declared({ kind: 'stream', selector: 'featureId' }),
      replay: { kind: 'safe-repeat' },
    },
  ),
  withContract(
    {
      name: 'analyze_design',
      description:
        'Analyze a draft design artifact across four orthogonal lenses (boundary, frame, cross-artifact, constructive), ' +
        'prune entailed questions against precedents and tests, and rank Contrastive Frame Cards by submodular EVOI. Appends no events.',
      schema: AnalyzeDesignInputSchema,
      phases: ALL_PHASES,
      roles: ROLE_ANY,
      cli: {
        topLevel: 'analyze-design',
        examples: [
          'remit analyze-design --artifact-path docs/specs/my-feature.md --repo-root /path/to/repo --json',
        ],
      },
      economy: { budgetTokens: 8000 },
      outputSchema: withCappedShape(AnalyzeDesignOutputSchema),
      annotations: READ_ONLY_LOCAL,
    },
    {
      needs: declared('fs:read'),
      replay: { kind: 'safe-repeat' },
    },
  ),
  withContract(
    {
      name: 'propose_decision',
      description:
        'Record a mid-build contrastive escalation for a task slice without aborting sibling tasks. ' +
        'Emits deviation.proposed with deterministic identity and returns baseRootDigest for a Merkle slice overlay.',
      schema: ProposeDecisionInputSchema,
      phases: new Set<string>([...DELEGATE_PHASES, ...REVIEW_PHASES]),
      roles: ROLE_ANY,
      cli: {
        topLevel: 'propose-decision',
        flags: { featureId: { alias: 'f' }, taskId: { alias: 't' } },
        examples: [
          'remit propose-decision -f my-feature -t T-01 --question "Empty input?" --contrast \'{"input":"","optionA":"reject","optionB":"empty","frame":"validation"}\' --json',
        ],
      },
      economy: { budgetTokens: 4000 },
      outputSchema: withCappedShape(EnvelopeSchema(ProposeDecisionOutputSchema)),
      annotations: LOCAL_MUTATION,
    },
    {
      ensures: declared({ source: 'event-append', when: 'success', event: 'deviation.proposed' }),
      needs: declared('fs:read'),
      resources: declared({ kind: 'stream', selector: 'featureId' }),
      replay: { kind: 'claim-required', scope: 'stream-subject-request' },
      emissions: declared({
        event: 'deviation.proposed',
        condition: 'conditional',
        owner: 'orchestrate',
        role: 'primary',
        description: 'appended once per new contrastive escalation; none on replay or refusal',
      }),
    },
  ),
];
