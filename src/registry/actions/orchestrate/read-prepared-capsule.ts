/** A bounded historical read from the exact prepared capsule and its immutable custody. */
import { withCappedShape } from '../../../output-schema-declaration.js';
import { PreparedDetailOutputSchema, ReadPreparedCapsuleArguments } from '../../../verbs/prepare/schemas.js';
import { PREPARE_ECONOMY_BUDGET_TOKENS } from '../../../verbs/prepare/economy.js';
import { declared, none, withActionContract } from '../../action-contract.js';
import { READ_ONLY_LOCAL } from '../../annotations.js';
import { ALL_PHASES, ROLE_ANY } from '../../phases.js';
import type { BuiltinToolAction } from '../../types.js';

export const readPreparedCapsuleActions: readonly BuiltinToolAction[] = [
  withActionContract({
    name: 'read_prepared_capsule',
    description: 'Read task pages from the exact prepared capsule. Follow data.continuation. For the full capsule, pass part=bytes and follow nextOffset. Decode and join the base64 pages, then verify capsuleDigest.',
    schema: ReadPreparedCapsuleArguments,
    phases: ALL_PHASES,
    roles: ROLE_ANY,
    cli: { topLevel: 'capsule' },
    outputSchema: withCappedShape(PreparedDetailOutputSchema),
    economy: { budgetTokens: PREPARE_ECONOMY_BUDGET_TOKENS },
    annotations: READ_ONLY_LOCAL,
  }, {
    requires: none('the reader authenticates the named prepared record and custody itself'),
    ensures: none('a detail read returns an ephemeral historical page'),
    needs: none('the reader uses the existing in-process event store and its immutable custody'),
    touches: { frame: 'single-machine', resources: declared({ kind: 'stream', selector: 'streamId' }) },
    executionAuthority: { kind: 'local' },
    replay: { kind: 'safe-repeat' },
    emissions: none('prepared detail reads append no events or claims and change no state'),
  }, { annotations: READ_ONLY_LOCAL }),
];
