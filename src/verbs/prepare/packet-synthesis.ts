/**
 * Decision-compiled packet synthesis for task knowledge slices.
 * Inlines approved and answered decisions directly beneath each requirement with an explicit
 * override header and `(input -> expected | frame)` contrast table so stale prose cannot override
 * authoritative rulings.
 */
import { canonicalCheckJson, type CheckJsonValue, type DecisionCheck } from '../../workflow/design-record/decision-check.js';
import type { DecisionContrast, DecisionTier, RequirementDefinition } from '../../workflow/design-record/schema.js';

/** Marker identifying an authoritative decision override block inside synthesized rationale. */
export const AUTHORITATIVE_DECISION_OVERRIDE_HEADER =
  '[AUTHORITATIVE DECISION OVERRIDE — SUPERSEDES CONFLICTING PROSE]';

/** Maximum UTF-8 bytes permitted for a raw requirement section before synthesis. */
export const MAX_RAW_RATIONALE_BYTES = 4096;

/** Maximum contrast table rows rendered inside prose before referencing boundKnowledge.checks. */
const MAX_INLINE_CONTRAST_ROWS = 12;

/** Maximum UTF-8 bytes for one rendered override block to preserve packet delivery budgets. */
const MAX_OVERRIDE_BLOCK_BYTES = 3584;

/** Decision input accepted by packet synthesis (from plan decisions or overlay resolutions). */
export interface PacketDecisionInput {
  readonly id: string;
  readonly question: string;
  readonly default: string;
  readonly status?: 'approved' | 'answered' | 'delegated' | undefined;
  readonly answer?: string | undefined;
  readonly tier?: DecisionTier | undefined;
  readonly contrast?: DecisionContrast | undefined;
  readonly appliesTo: readonly string[];
  readonly check?: DecisionCheck | undefined;
}

/** One row in the synthesized `(input -> expected | frame)` contrast table. */
export interface ContrastTableRow {
  readonly input: CheckJsonValue;
  readonly expected: string;
  readonly frame: string;
}

/** Extract structured `(input -> expected | frame)` contrast rows for a decision. */
export function extractDecisionContrastRows(decision: PacketDecisionInput): ContrastTableRow[] {
  const rows: ContrastTableRow[] = [];
  const ruling = decision.status === 'answered' ? (decision.answer ?? decision.default) : decision.default;
  if (decision.contrast !== undefined) {
    rows.push({
      input: decision.contrast.input,
      expected: `${ruling} (optionA: ${decision.contrast.optionA}; optionB: ${decision.contrast.optionB})`,
      frame: decision.contrast.frame ?? decision.id,
    });
  }
  if (decision.check?.kind === 'testgen' && decision.check.cases !== undefined) {
    const frame = decision.contrast?.frame ?? decision.id;
    for (const entry of decision.check.cases) {
      rows.push({
        input: entry.input,
        expected: canonicalCheckJson(entry.expected),
        frame,
      });
    }
  }
  return rows;
}

/** Format one decision override entry including its authoritative ruling and contrast table. */
function formatSingleDecisionOverride(decision: PacketDecisionInput): string {
  const ruling = decision.status === 'answered' ? (decision.answer ?? '') : decision.default;
  const tierLabel = decision.tier === undefined ? '' : `, tier=${decision.tier}`;
  const lines: string[] = [
    `- Decision ${decision.id} (${decision.status}${tierLabel}): ${decision.question}`,
    `  Authoritative ruling: ${ruling}`,
  ];
  if (decision.status === 'answered' && decision.answer !== undefined && decision.answer !== decision.default) {
    lines.push(`  Supersedes prior default: ${decision.default}`);
  }
  const rows = extractDecisionContrastRows(decision);
  if (rows.length > 0) {
    lines.push('  Contrast table (input -> expected | frame):');
    const shown = rows.slice(0, MAX_INLINE_CONTRAST_ROWS);
    for (const row of shown) {
      lines.push(`  - (${canonicalCheckJson(row.input)} -> ${row.expected} | ${row.frame})`);
    }
    if (rows.length > shown.length) {
      lines.push(`  - ... (+${rows.length - shown.length} more cases in boundKnowledge.checks)`);
    }
  }
  if (decision.check?.kind === 'testgen' && decision.check.metamorphic !== undefined && decision.check.metamorphic.length > 0) {
    lines.push(`  Metamorphic invariants: ${decision.check.metamorphic.join(', ')}`);
  } else if (decision.check?.kind === 'test') {
    lines.push(`  Test check path: ${decision.check.path}`);
  }
  return lines.join('\n');
}

/** Trim an override block safely on UTF-8 boundaries when many large decisions stack on one slice. */
function boundOverrideBlock(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_OVERRIDE_BLOCK_BYTES) return text;
  const suffix = '\n  ... (additional details in boundKnowledge.decisions and boundKnowledge.checks)';
  const limit = MAX_OVERRIDE_BLOCK_BYTES - Buffer.byteLength(suffix, 'utf8');
  let end = Math.min(text.length, limit);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > limit) {
    end -= 1;
  }
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, Math.max(0, end))}${suffix}`;
}

/** Render an explicit override block for every authoritative (`approved` or `answered`) decision. */
export function formatDecisionOverrideBlock(decisions: readonly PacketDecisionInput[]): string {
  const authoritative = decisions.filter(
    (decision) => decision.status === 'approved' || decision.status === 'answered',
  );
  if (authoritative.length === 0) return '';
  const body = authoritative.map(formatSingleDecisionOverride).join('\n');
  return boundOverrideBlock(`${AUTHORITATIVE_DECISION_OVERRIDE_HEADER}\n${body}`);
}

/** Input for synthesizing one requirement's compiled rationale statement. */
export interface SynthesizeRequirementParams {
  readonly requirementId: string;
  readonly title: string;
  readonly body: string;
  readonly decisions: readonly PacketDecisionInput[];
  readonly maxRawBytes?: number;
}

/**
 * Synthesize the compiled rationale statement for one requirement.
 * Preserves the exact raw statement when no authoritative decision applies, and inlines the
 * `[AUTHORITATIVE DECISION OVERRIDE — SUPERSEDES CONFLICTING PROSE]` block beneath it otherwise.
 */
export function synthesizeRequirementRationale(params: SynthesizeRequirementParams): string {
  const maxBytes = params.maxRawBytes ?? MAX_RAW_RATIONALE_BYTES;
  const trimmedBody = params.body.trim();
  const baseStatement = trimmedBody.length === 0 ? params.title : `${params.title}\n${trimmedBody}`;
  if (Buffer.byteLength(baseStatement, 'utf8') > maxBytes) {
    throw new Error(`Rationale for '${params.requirementId}' exceeds ${maxBytes} bytes.`);
  }
  const overrideBlock = formatDecisionOverrideBlock(params.decisions);
  if (overrideBlock.length === 0) return baseStatement;
  return `${baseStatement}\n\n${overrideBlock}`;
}

/** Input for synthesizing all rationale entries and the combined compiled spec of one task. */
export interface SynthesizeTaskSpecParams {
  readonly taskId: string;
  readonly implements: readonly string[];
  readonly definitions: ReadonlyMap<string, RequirementDefinition>;
  readonly designText: string;
  readonly decisions: readonly PacketDecisionInput[];
  readonly maxRawBytes?: number;
}

/** Output from synthesizing a task's compiled specification and rationale entries. */
export interface SynthesizedTaskSpec {
  readonly rationale: { readonly id: string; readonly statement: string }[];
  readonly compiledSpec: string;
}

/**
 * Synthesize per-requirement rationale entries and the unified `compiledSpec` for a task.
 * Decisions targeting a requirement go directly beneath that requirement.
 * Decisions targeting only the task id go beneath the first implemented requirement without duplicating across requirements.
 * When `implements` is empty, task-only decisions appear as a task-level entry.
 */
export function synthesizeTaskCompiledSpec(params: SynthesizeTaskSpecParams): SynthesizedTaskSpec {
  const authoritative = params.decisions.filter(
    (decision) => decision.status === 'approved' || decision.status === 'answered',
  );
  const requirementSet = new Set(params.implements);
  const taskOnlyDecisions = authoritative.filter(
    (decision) =>
      decision.appliesTo.includes(params.taskId) &&
      !decision.appliesTo.some((target) => requirementSet.has(target)),
  );

  const rationale = params.implements.map((reqId, index) => {
    const requirement = params.definitions.get(reqId);
    if (requirement === undefined) {
      throw new Error(`Requirement '${reqId}' has no approved rationale.`);
    }
    const { start, end } = requirement.bodySpan;
    const body = params.designText.slice(start, end);
    const reqDecisions = authoritative.filter((decision) => decision.appliesTo.includes(reqId));
    const combined = index === 0 ? [...reqDecisions, ...taskOnlyDecisions] : reqDecisions;
    const statement = synthesizeRequirementRationale({
      requirementId: reqId,
      title: requirement.title,
      body,
      decisions: combined,
      ...(params.maxRawBytes === undefined ? {} : { maxRawBytes: params.maxRawBytes }),
    });
    return { id: reqId, statement };
  });

  if (params.implements.length === 0 && taskOnlyDecisions.length > 0) {
    rationale.push({
      id: params.taskId,
      statement: formatDecisionOverrideBlock(taskOnlyDecisions),
    });
  }

  return {
    rationale,
    compiledSpec: rationale.map((entry) => entry.statement).join('\n\n'),
  };
}
