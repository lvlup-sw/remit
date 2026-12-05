/** Each built-in uses the approved plan and the same capsule coordinator. Anchors resolve against shipped instructions. */
import type { CensusModel, ExceptionModel, Step, WorkflowModel } from './census.js';

/** A call that the cited line instructs the reader to make. */
function site(source: string, call: string, at: string, per: 'once' | 'perTask' | 'perPage' = 'once'): Step {
  return { kind: 'site', ref: { source, call, at }, per };
}

const prepare = site('prepare', 'remit.prepare', 'remit prepare --input');
const settle = site('settlement', 'remit.settle', 'remit settle --input settle-request.json');

/** One additional decision or correction round after the original batch. */
function correction(id: string, needle: string, extra: Step[]): ExceptionModel {
  return { id, label: id, trigger: { source: 'settlement', needle }, through: null, extra,
    reentersNormalPath: false, why: 'A receipt determines the next request and its capsule and batch identities.' };
}

const sources = {
  decompose: 'content/design/skills/decompose/SKILL.md',
  execute: 'content/delivery/skills/execute-capsule/SKILL.md',
  prepare: 'content/delivery/skills/execute-capsule/references/prepare.md',
  settlement: 'content/delivery/skills/execute-capsule/references/settlement.md',
  tracks: 'content/delivery/skills/execute-capsule/references/tracks.md',
  resume: 'content/delivery/skills/execute-capsule/references/resume.md',
  campaign: 'content/review/skills/test-campaign/SKILL.md',
  checks: 'content/review/skills/test-campaign/references/approved-checks.md',
};

/** The shared coordinator applies the stages of the workflow in its capsule. */
function workflow(id: string): WorkflowModel {
  return { id, skills: Object.keys(sources),
    boundary: { label: 'settlement of the integration tip', cite: { source: 'execute', needle: 'report the receipt' } },
    ...(id === 'debug' ? { tracks: ['hotfix', 'thorough'] } : {}),
    normal: [site('decompose', 'remit.design', 'remit design --files'), prepare,
      ...(id === 'debug' ? [site('tracks', 'native:Bash', 'git worktree add -b'),
        { kind: 'mention' as const, call: 'native:dispatch', track: 'thorough', cite: { source: 'tracks', needle: 'requires independent review' },
          why: 'Thorough requires independent review of the integration tip.' }] : []),
      site('execute', 'remit.design', 'remit design -f <featureId> -t <taskId>', 'perTask'),
      site('settlement', 'native:Bash', 'git -C <integration checkout> merge', 'perTask'), settle],
    conditional: [site('prepare', 'remit.describe', 'remit describe prepare --json'),
      site('execute', 'remit.read_prepared_capsule', 'remit capsule --stream-id', 'perPage'),
      site('execute', 'remit.describe', 'remit describe -f'), site('execute', 'remit.find', 'remit find -f'),
      site('execute', 'remit.design', 'remit design --history'),
      site('settlement', 'remit.design', 'remit design --history'),
      site('resume', 'remit.describe', 'remit describe -f'),
      site('resume', 'remit.read_prepared_capsule', 'remit capsule --stream-id', 'perPage'),
      site('settlement', 'remit.describe', '1. Read the workflow')],
    exceptions: [correction('corrective-capsule', 'Correct the false facts', [settle]),
      correction('phase-not-moved', 'Correct the false facts', [settle]),
      correction('deviation-pending', 'Decide every pending deviation', [settle]),
      correction('material-revision', 'Revise the plan, get approval', [settle, prepare, settle]),
      correction('critic-blocked-retry', 'review the new tip', [settle]),
      correction('critic-blocked-reprepare', 'Revise the plan, get approval', [prepare])],
    excluded: [
      { ref: { source: 'tracks', call: 'remit.settle', at: 'submits `remit settle`' }, kind: 'restatement', why: 'The track guide refers to the coordinator batch.' },
      { ref: { source: 'execute', call: 'cli.skills', at: 'remit skills get _shared' }, kind: 'alternate-mode', why: 'Offline skill lookup.' },
      { ref: { source: 'campaign', call: 'cli.testgen', at: 'remit testgen inspect' }, kind: 'alternate-mode', why: 'Optional test inspection.' },
      { ref: { source: 'checks', call: 'cli.testgen', at: 'remit testgen generate_property_tests' }, kind: 'alternate-mode', why: 'A worker runs Testgen for a bound check.' },
    ],
  };
}

export const CALL_SHAPE_MODEL: CensusModel = {
  sources, authoring: ['decompose'], workflows: ['feature', 'debug', 'refactor', 'oneshot', 'discovery'].map(workflow),
};
