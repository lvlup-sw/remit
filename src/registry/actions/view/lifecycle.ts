import { withCappedShape } from '../../../output-schema-declaration.js';
import { ExportOutputSchema } from '../../../projections/views/lifecycle/export.js';
import { ReceiptOutputSchema } from '../../../verbs/receipt/handler.js';
import { PushArgumentsSchema, PushOutputSchema } from '../../../verbs/delivery/push.js';
import { PullArgumentsSchema, PullOutputSchema } from '../../../verbs/delivery/pull.js';
import { FindArgumentsSchema, FindOutputSchema } from '../../../projections/views/lifecycle/find.js';
import { FleetArgumentsSchema, FleetOutputSchema } from '../../../verbs/fleet/handler.js';
import { FLEET_ECONOMY_BUDGET_TOKENS, summarizeFleet } from '../../../verbs/fleet/economy.js';
import {
  DESIGN_ECONOMY_BUDGET_TOKENS,
  DesignArgumentsSchema,
  DesignOutputSchema,
} from '../../../projections/views/design-units/read-schema.js';
import { InspectOutputSchema, InspectQuerySchema } from '../../../projections/views/lifecycle/inspect.js';
import { limitField as lifecycleLimitField, outputField as lifecycleOutputField } from '../../../projections/views/lifecycle/schema-fields.js';
import { z } from 'zod';
import { declared, none, withActionContract, type ActionContract } from '../../action-contract.js';
import { LOCAL_MUTATION_OPEN_WORLD, READ_ONLY_LOCAL } from '../../annotations.js';
import { ALL_PHASES, ROLE_ANY, featureIdSchema } from '../../phases.js';
import type { BuiltinActionDraft, BuiltinToolAction } from '../../types.js';

const READ_ONLY_VIEW_CONTRACT = {
  requires: none('read-only view has no admission obligations'),
  ensures: none('read-only view returns an ephemeral projection with no durable postcondition'),
  needs: none('read-only view folds in-process projections'),
  touches: {
    frame: 'single-machine',
    resources: none('read-only view does not claim exclusive stream, path, worktree, or git-ref ownership'),
  },
  executionAuthority: { kind: 'local' },
  replay: { kind: 'safe-repeat' },
  emissions: none('read-only view emits no catalog events'),
} satisfies ActionContract;

const EXPORT_VIEW_CONTRACT = {
  requires: none('export does not require admission gates or corroboration'),
  ensures: declared(
    { source: 'event-append', when: 'success', event: 'export.requested' },
    { source: 'event-append', when: 'success', event: 'export.executed' },
  ),
  needs: declared('fs:read', 'fs:write'),
  touches: {
    frame: 'single-machine',
    resources: declared(
      { kind: 'stream', selector: 'workflow' },
      { kind: 'path', selector: 'export-bundle' },
    ),
  },
  executionAuthority: { kind: 'local' },
  replay: { kind: 'claim-required', scope: 'stream-subject-request' },
  emissions: declared(
    {
      event: 'export.requested',
      condition: 'conditional',
      owner: 'view',
      role: 'primary',
    },
    {
      event: 'export.executed',
      condition: 'conditional',
      owner: 'view',
      role: 'primary',
    },
  ),
} satisfies ActionContract;

const RECEIPT_CONTRACT = {
  requires: none('receipt does not require admission gates or corroboration'),
  ensures: none('receipt writes a file outside the event store and appends no event'),
  needs: declared('fs:read', 'fs:write'),
  touches: {
    frame: 'single-machine',
    resources: declared(
      { kind: 'stream', selector: 'workflow' },
      { kind: 'path', selector: 'receipt-file' },
    ),
  },
  executionAuthority: { kind: 'local' },
  replay: { kind: 'safe-repeat' },
  emissions: none('receipt appends no event, so its head is the stream head that it read'),
} satisfies ActionContract;

/** Push writes Git objects and moves the workflow ref on a remote. It appends no event. */
const PUSH_CONTRACT = {
  requires: none('push does not require admission gates or corroboration'),
  ensures: none('push moves the workflow ref outside the event store and appends no event'),
  needs: declared('fs:read', 'shell:exec'),
  touches: {
    frame: 'single-machine',
    resources: declared(
      { kind: 'stream', selector: 'workflow' },
      { kind: 'git-ref', selector: 'workflow-ref' },
    ),
  },
  executionAuthority: { kind: 'local' },
  replay: { kind: 'safe-repeat' },
  emissions: none('push appends no event, and a repeat over the same head finds the ref up to date'),
} satisfies ActionContract;

/** Pull fetches the workflow ref and imports its rows and bundles. The rows keep their hashes, so it writes no new event. */
const PULL_CONTRACT = {
  requires: none('pull checks the signature, the trusted key and the custody of the ref before any write'),
  ensures: none('pull imports existing rows with their hashes and appends no new event'),
  needs: declared('fs:read', 'fs:write', 'shell:exec'),
  touches: {
    frame: 'single-machine',
    resources: declared(
      { kind: 'stream', selector: 'workflow' },
      { kind: 'git-ref', selector: 'workflow-ref' },
    ),
  },
  executionAuthority: { kind: 'local' },
  replay: { kind: 'safe-repeat' },
  emissions: none('pull imports the rows of another store and appends no event of its own'),
} satisfies ActionContract;

/** The fleet read reads the receipt files of a folder, so it needs a file read. It writes nothing. */
const FLEET_CONTRACT = {
  ...READ_ONLY_VIEW_CONTRACT,
  needs: declared('fs:read'),
} satisfies ActionContract;

const LIFECYCLE_VIEW_DECLARATIONS: readonly BuiltinActionDraft[] = [
  {
    name: 'inspect',
    description:
      'Read one workflow from its event stream. The result shows its phase, artifacts, task progress, and recent events. ' +
      'An unknown featureId returns workflowExists:false. Limit bounds the event list. Use at for a historical state, ' +
      'diff for changes between two bounds, firstWhen for the earliest recorded state where a path matches a value, ' +
      'or capsuleDiff n..m for the checked delta between two pinned capsules, read from custody.',
    schema: InspectQuerySchema.safeExtend({
      featureId: featureIdSchema,
      limit: lifecycleLimitField.optional(),
    }),
    phases: ALL_PHASES,
    roles: ROLE_ANY,
    cli: {
      topLevel: 'inspect',
      flags: { featureId: { alias: 'f' } },
      examples: [
        'remit inspect -f my-feature',
        'remit inspect -f my-feature --at 12',
        'remit inspect -f my-feature --diff 8..12',
        'remit inspect -f my-feature --first-when phase=delegate',
        'remit inspect -f my-feature --capsule-diff 1..2',
      ],
    },
    /** Admits the projection and the capped `{summary,counts,firstPage}` envelope of dispatch. */
    outputSchema: withCappedShape(InspectOutputSchema),
    annotations: READ_ONLY_LOCAL,
  },
  /**
   * The diagnostic bundle. `export` writes a zip of one workflow to a path outside `.remit/`,
   * so it is the write leg of these verbs. The `export.requested` and `export.executed` pair
   * journals the write. A cold probe of an unknown `featureId` writes nothing and emits no event.
   */
  {
    name: 'export',
    description:
      'Write a replayable diagnostic zip for one workflow. It contains events.jsonl, the folded ' +
      'state.json, metadata.json, available artifacts, and digest-verified settlement bundles. ' +
      'The manifest lists missing references. The default path is ./<featureId>-export.zip. ' +
      'Use output to choose another path outside .remit/. The export journal resumes an interrupted ' +
      'write without duplicating its intent. An unknown featureId returns workflowExists:false ' +
      'without files or events. Use inspect for live status or prepare and settle to advance a workflow.',
    schema: z.object({
      featureId: featureIdSchema,
      /** The destination file path, not a format enum. The shared field module supplies the base type. */
      output: lifecycleOutputField.optional(),
    }),
    phases: ALL_PHASES,
    roles: ROLE_ANY,
    /** The resolver mints `fs:write` for the bundle write, kept to the worktree of the caller. */
    posture: 'task-isolated',
    cli: {
      /** Also a top-level CLI verb, `remit export`. */
      topLevel: 'export',
      flags: { featureId: { alias: 'f' }, output: { alias: 'o' } },
      examples: [
        'remit vw export -f my-feature -o ./my-feature-export.zip',
        'remit export -f my-feature -o ./my-feature-export.zip',
      ],
    },
    /** Admits the bundle-write result and the capped envelope of dispatch. */
    outputSchema: withCappedShape(ExportOutputSchema),
    /** Open world, because it writes a file outside the managed store. */
    annotations: LOCAL_MUTATION_OPEN_WORLD,
  },
  /**
   * The signed receipt of the latest settlement. It holds the hash chain of the stream, so
   * `remit verify-receipt` checks it with no store access.
   */
  {
    name: 'receipt',
    description:
      'Write the signed receipt of the latest settlement of one workflow. It holds the design, capsule and ' +
      'settlement bundle digests, the Git revision, the settled row and every row of the stream with its ' +
      'hash. An Ed25519 key in the state directory signs it. The default path is ./<featureId>-receipt.json. ' +
      'Check it anywhere with remit verify-receipt <file>. A workflow with no settlement refuses with NOT_SETTLED. ' +
      'The file holds authored design text, so keep it private unless you reviewed it.',
    schema: z.object({
      featureId: featureIdSchema,
      batchId: z.string().min(1).describe('Select a settled batch. Defaults to the latest settlement.').optional(),
      capsuleVersion: z.number().int().positive().describe('Select a capsule version when several capsules use the same batch ID.').optional(),
      /** The destination file path. */
      file: z.string().min(1).describe('The receipt file to write. The default is ./<featureId>-receipt.json.').optional(),
    }),
    phases: ALL_PHASES,
    roles: ROLE_ANY,
    posture: 'task-isolated',
    cli: {
      topLevel: 'receipt',
      flags: { featureId: { alias: 'f' } },
      examples: [
        'remit receipt -f my-feature',
        'remit receipt -f my-feature --file ./my-feature-receipt.json',
      ],
    },
    outputSchema: withCappedShape(ReceiptOutputSchema),
    /** Ed25519 signatures are deterministic, so a repeat over the same head writes the same bytes. */
    annotations: { ...LOCAL_MUTATION_OPEN_WORLD, idempotent: true },
  },
  /** The push half of cross-machine delivery. The ref holds the signed receipt and the bundles of the chain. */
  {
    name: 'push',
    description:
      'Write the evidence of one workflow to its ref under refs/remit on a Git remote and push the ref without force. ' +
      'The ref commit holds the signed receipt of the local chain (prepared or settled) and every run bundle that the chain ' +
      'references. Its parent is the remote tip, so the ref history is the chain of receipts. A remote chain that is not a ' +
      'prefix of the local chain refuses with REF_DIVERGED. A remote that already holds the local head reports upToDate. ' +
      'Push changes no branch, index or working tree. The result gives the trailer line that each commit of the feature ' +
      'carries, and the public key of the signer. The ref holds authored design text, so push only to a private remote: ' +
      'set delivery.remote in .remit.yml, which is the default of --remote. With head, push compares the Remit-Capsule ' +
      'trailers from the capsule base to head before it writes the ref and refuses TRAILER_MISMATCH. With delete, push ' +
      'fetches the ref and deletes it with a lease on that commit: REF_NOT_FOUND when the remote holds no ref, ' +
      'REF_AHEAD_LOCAL when the local chain holds rows that the remote receipt does not (pass discardUnpushed to delete ' +
      'anyway), and REF_MOVED when the remote ref moved after the fetch. Delete moves refs only, and the event store keeps ' +
      'the workflow. A REF_DIVERGED refusal names the fork and three next steps. Remit never merges two chains.',
    schema: PushArgumentsSchema,
    phases: ALL_PHASES,
    roles: ROLE_ANY,
    posture: 'task-isolated',
    cli: {
      topLevel: 'push',
      flags: { featureId: { alias: 'f' } },
      examples: ['remit push -f my-feature', 'remit push -f my-feature --remote origin --dry-run', 'remit push -f my-feature --delete --dry-run'],
    },
    outputSchema: withCappedShape(PushOutputSchema),
    annotations: { ...LOCAL_MUTATION_OPEN_WORLD, idempotent: true },
  },
  /** The pull half of cross-machine delivery. Every check runs before the first write. */
  {
    name: 'pull',
    description:
      'Fetch the ref of one workflow under refs/remit from a Git remote, check it, and load it into the local store. ' +
      'Pull refuses before any write: RECEIPT_INVALID when the receipt does not verify, UNTRUSTED_AUTHOR when its key is ' +
      'not a trustedKeys file or the local signer, OUT_OF_SCOPE for another workflow, CUSTODY_CORRUPT when a bundle is missing ' +
      'or does not hash to its name, PLAN_DIGEST_MISMATCH when planDigest differs, TRAILER_MISMATCH when a commit from the ' +
      'capsule base to head carries no Remit-Capsule trailer of the workflow, and REF_DIVERGED when the local chain is not a ' +
      'prefix of the ref. The ref carries the operation claims and segment inputs of the other store. Pull loads a claim ' +
      'only when each of its members matches a row of the signed chain, so settle can continue a held batch or an open task. ' +
      'It refuses PARTIAL_SETTLEMENT when a transferred claim does not authenticate, or when new settlement rows hold a ' +
      'batch or leave tasks open with no matching claim. The default remote is delivery.remote. ' +
      'The rows keep their hashes. The result names the pinned checkout and repository, and whether ' +
      'repoRoot matches them. Settle a pulled workflow in a checkout at the pinned path.',
    schema: PullArgumentsSchema,
    phases: ALL_PHASES,
    roles: ROLE_ANY,
    posture: 'task-isolated',
    cli: {
      topLevel: 'pull',
      flags: { featureId: { alias: 'f' } },
      examples: [
        'remit pull -f my-feature --trusted-keys ./author.pem',
        'remit pull -f my-feature --trusted-keys ./author.pem,./steward.pem --plan-digest <sha256> --head HEAD',
      ],
    },
    outputSchema: withCappedShape(PullOutputSchema),
    annotations: { ...LOCAL_MUTATION_OPEN_WORLD, idempotent: true },
  },
  /** Discovery over envelope fields. A hit is a pin that the other reads open. */
  {
    name: 'find',
    description:
      'List the prepared capsules whose envelope fields match a query: workflow id and type, capsule digest, ' +
      'definition and design versions, track, goals, task ids and titles, files, invariant ids and settle outcome. ' +
      'Name one workflow with featureId, or pass all for every local workflow. Exact matches rank first. ' +
      'A hit is a pin (streamId, capsuleVersion, capsuleDigest). Open it with capsule, inspect or verify-receipt. ' +
      'Task instructions, bound knowledge and design text are not searched. It appends no event.',
    schema: FindArgumentsSchema,
    phases: ALL_PHASES,
    roles: ROLE_ANY,
    cli: {
      topLevel: 'find',
      flags: { featureId: { alias: 'f' }, query: { alias: 'q' } },
      examples: ['remit find -q I-12 --all', 'remit find -f my-feature -q retry'],
    },
    outputSchema: withCappedShape(FindOutputSchema),
    annotations: READ_ONLY_LOCAL,
  },
  /** One ranked row for each workflow, from the local store or from a folder of receipts. */
  {
    name: 'fleet',
    description:
      'List one row for each workflow, the one that needs a person first. A row holds the attention level ' +
      '(unverified, decision, correction, not-settled or done), the workflow type, the capsule version, the accepted and ' +
      'unresolved tasks, the last settle outcome, the latest activity and each proposed deviation with no decision. ' +
      'With no argument, it reads every local workflow. Pass receipts with a folder to read the receipt files in it, ' +
      'for workflows that ran in other containers. A receipt that does not verify is unverified. Pass trustedKey with a ' +
      'public key file to also require that key. A receipt row is the workflow card, with the key id and the chain head. ' +
      'Pass attention to return only the rows at that level. Pass inbox for one item for each open question across ' +
      'workflows, with a precedent when a decided deviation asked the same. Pass conflicts for each file that tasks of two ' +
      'unfinished workflows touch. Pass since with the cursor of the last read for only the changed workflows. A store row ' +
      'names its parent and child workflows. It appends no event.',
    schema: FleetArgumentsSchema,
    phases: ALL_PHASES,
    roles: ROLE_ANY,
    cli: {
      topLevel: 'fleet',
      examples: [
        'remit fleet',
        'remit fleet --attention decision',
        'remit fleet --receipts ./receipts --trusted-key ./trusted-key.pem',
        'remit fleet --inbox --conflicts',
        'remit fleet --since 2026-12-08T10:00:00.000Z',
      ],
    },
    outputSchema: withCappedShape(FleetOutputSchema),
    economy: { budgetTokens: FLEET_ECONOMY_BUDGET_TOKENS, summarize: summarizeFleet },
    annotations: READ_ONLY_LOCAL,
  },
  /** The read of the design units that prepare wrote. A unit is a requirement, a task, a decision or a section of the design. */
  {
    name: 'design',
    description:
      'Read the design units that prepare wrote: requirements, tasks, decisions and sections of the approved design. ' +
      'Pass id for units by reference <feature>#<id>[@<version>]. Pass featureId with taskId, or files, for the context of a task: ' +
      'the task, the text of each requirement that it implements and its decisions, and no other task. Pass query to find units ' +
      'by text, as heads: reference, kind, title, state and size. Pass featureId alone for the outline of the workflow. ' +
      'Pass current with path for the live units of each local workflow whose tasks touch a file under the path, newest first. ' +
      'Pass history with a reference for each version of the unit and each ledger row that changed its state, with the actor of a ' +
      'decision. Pass featureId with export decisions or record for markdown from the units. ' +
      'budget bounds the tokens of the units, most relevant first, and the answer names each unit that it left out. parts selects ' +
      'intent, decisions, state and result. ifDigest returns unchanged:true when the answer has that digest. The text comes from ' +
      'the local store, so no docs mount is needed. For a record under 4 KB, or an answer of more than half of the record, a read of ' +
      'unit text returns fileRead with the path and the digest of the record in place of the unit text, when that file is under the ' +
      'working directory with the same bytes. The units then keep their other parts. It appends no event.',
    schema: DesignArgumentsSchema,
    phases: ALL_PHASES,
    roles: ROLE_ANY,
    cli: {
      topLevel: 'design',
      flags: {
        featureId: { alias: 'f' },
        query: { alias: 'q' },
        taskId: { alias: 't' },
        includeNeighbors: { longAlias: 'neighbors' },
        intentQuery: { longAlias: 'intent' },
      },
      examples: [
        'remit design --id my-feature#DR-3',
        'remit design -f my-feature -t T-04',
        'remit design --files src/a.ts,src/b.ts --neighbors',
        'remit design -q "operator grant" --intent "input validation"',
        'remit design -f my-feature --budget 2000 --parts intent,state',
        'remit design --current --path src/verbs/prepare/',
        'remit design --history my-feature#DR-3',
        'remit design -f my-feature --export decisions',
      ],
    },
    economy: { budgetTokens: DESIGN_ECONOMY_BUDGET_TOKENS },
    outputSchema: withCappedShape(DesignOutputSchema),
    annotations: READ_ONLY_LOCAL,
  },
];

export const lifecycleViewActions: readonly BuiltinToolAction[] = LIFECYCLE_VIEW_DECLARATIONS.map((action) =>
  withActionContract(
    action,
    action.name === 'export' ? EXPORT_VIEW_CONTRACT
      : action.name === 'receipt' ? RECEIPT_CONTRACT
      : action.name === 'push' ? PUSH_CONTRACT
      : action.name === 'pull' ? PULL_CONTRACT
      : action.name === 'fleet' ? FLEET_CONTRACT
      : READ_ONLY_VIEW_CONTRACT,
    { annotations: action.annotations },
  ),
);
