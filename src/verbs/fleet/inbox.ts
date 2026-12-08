/**
 * The cross-workflow reads of `remit fleet`: the decision inbox and the file conflict check.
 * The inbox groups the open deviations of all workflows by their kind and statement, so a person answers one question once.
 * A group whose key matches a decided deviation gets that decision as a precedent. The person confirms it or answers again.
 *
 * The conflict check names each file that tasks of two or more unfinished workflows touch.
 * Both reads are pure. They use only the folded rows and the stored links.
 */
import * as path from 'node:path';
import { z } from 'zod';

/** One proposed deviation that has no decision. */
export interface OpenDecision {
  readonly deviationId: string;
  readonly batchId: string;
  readonly deviationKind: string;
  readonly statement: string;
  readonly affectedTasks: readonly string[];
}

/** One deviation that a person or a policy decided. */
export interface DecidedDeviation {
  readonly deviationId: string;
  readonly deviationKind: string;
  readonly statement: string;
  readonly decision: string;
  readonly actor: string;
  readonly rationale: string;
  readonly timestamp: string | undefined;
}

/** The open and decided deviations of one workflow. */
export interface WorkflowDeviations {
  readonly featureId: string;
  readonly open: readonly OpenDecision[];
  readonly decided: readonly DecidedDeviation[];
}

/** The key of a deviation: its kind and its statement in lower case with single spaces and no end punctuation. */
export function deviationKey(deviationKind: string, statement: string): string {
  return `${deviationKind}:${statement.toLowerCase().replace(/\s+/gu, ' ').trim().replace(/[.!?;:,\s]+$/u, '')}`;
}

/** One item of the inbox: one question, each open deviation that asks it, and a precedent when one exists. */
export interface InboxItem {
  readonly key: string;
  readonly deviationKind: string;
  readonly statement: string;
  readonly occurrences: readonly { readonly featureId: string; readonly deviationId: string; readonly batchId: string; readonly affectedTasks: readonly string[] }[];
  readonly affectedTaskCount: number;
  readonly precedent: { readonly featureId: string; readonly deviationId: string; readonly decision: string; readonly actor: string; readonly rationale: string } | null;
}

/**
 * Builds the inbox. An item with no precedent comes first, because only a person can answer it.
 * Then the item that blocks more tasks comes first, then the item with more occurrences, then the key.
 * The newest decided deviation with the same key is the precedent.
 */
export function inboxOf(workflows: readonly WorkflowDeviations[]): InboxItem[] {
  const precedents = new Map<string, InboxItem['precedent'] & { readonly timestamp: string }>();
  for (const workflow of workflows) {
    for (const entry of workflow.decided) {
      const key = deviationKey(entry.deviationKind, entry.statement);
      const timestamp = entry.timestamp ?? '';
      const earlier = precedents.get(key);
      if (earlier === undefined || timestamp > earlier.timestamp) {
        precedents.set(key, { featureId: workflow.featureId, deviationId: entry.deviationId, decision: entry.decision,
          actor: entry.actor, rationale: entry.rationale, timestamp });
      }
    }
  }
  const groups = new Map<string, { kind: string; statement: string; occurrences: InboxItem['occurrences'][number][] }>();
  for (const workflow of workflows) {
    for (const entry of workflow.open) {
      const key = deviationKey(entry.deviationKind, entry.statement);
      const group = groups.get(key) ?? { kind: entry.deviationKind, statement: entry.statement, occurrences: [] };
      group.occurrences.push({ featureId: workflow.featureId, deviationId: entry.deviationId, batchId: entry.batchId, affectedTasks: entry.affectedTasks });
      groups.set(key, group);
    }
  }
  const items = [...groups].map(([key, group]): InboxItem => {
    const found = precedents.get(key);
    return {
      key,
      deviationKind: group.kind,
      statement: group.statement,
      occurrences: group.occurrences,
      affectedTaskCount: group.occurrences.reduce((sum, entry) => sum + entry.affectedTasks.length, 0),
      precedent: found === undefined ? null
        : { featureId: found.featureId, deviationId: found.deviationId, decision: found.decision, actor: found.actor, rationale: found.rationale },
    };
  });
  return items.sort((a, b) => Number(a.precedent !== null) - Number(b.precedent !== null)
    || b.affectedTaskCount - a.affectedTaskCount || b.occurrences.length - a.occurrences.length || a.key.localeCompare(b.key));
}

/** One stored link of one workflow, as the conflict check reads it. */
export interface TouchLink {
  readonly kind: string;
  readonly from: string;
  readonly to: string;
}

/** One file that tasks of two or more unfinished workflows touch. */
export interface FileConflict {
  readonly file: string;
  readonly tasks: readonly { readonly featureId: string; readonly taskId: string }[];
}

/** The task id and the design version of a task reference `<feature>#<id>@<version>`, or `undefined` for another form. */
export function taskOfReference(reference: string): { readonly id: string; readonly version: number } | undefined {
  const match = /#([^\s#@]+)@([1-9][0-9]*)$/u.exec(reference);
  return match?.[1] === undefined || match[2] === undefined ? undefined : { id: match[1], version: Number(match[2]) };
}

/**
 * Finds the file conflicts between unfinished workflows.
 * Only the newest design version of each workflow counts, and an accepted task does not count.
 * The newest version comes from every link of the workflow, so a revised design that touches no file leaves no old file in the check.
 * Two spellings of one path, such as `src/./a.ts` and `src/a.ts`, are one file.
 */
export function conflictsOf(workflows: readonly { readonly featureId: string; readonly links: readonly TouchLink[]; readonly acceptedTasks: readonly string[] }[]): FileConflict[] {
  const byFile = new Map<string, { featureId: string; taskId: string }[]>();
  for (const workflow of workflows) {
    const touches = workflow.links.filter(link => link.kind === 'touches')
      .map(link => ({ file: path.posix.normalize(link.to), task: taskOfReference(link.from) }))
      .filter((entry): entry is { file: string; task: { id: string; version: number } } => entry.task !== undefined);
    const newest = Math.max(0, ...workflow.links.map(link => taskOfReference(link.from)?.version ?? 0));
    const accepted = new Set(workflow.acceptedTasks);
    for (const entry of touches) {
      if (entry.task.version !== newest || accepted.has(entry.task.id)) continue;
      const list = byFile.get(entry.file) ?? [];
      if (!list.some(item => item.featureId === workflow.featureId && item.taskId === entry.task.id)) list.push({ featureId: workflow.featureId, taskId: entry.task.id });
      byFile.set(entry.file, list);
    }
  }
  return [...byFile].filter(([, tasks]) => new Set(tasks.map(task => task.featureId)).size > 1)
    .map(([file, tasks]) => ({ file, tasks }))
    .sort((a, b) => b.tasks.length - a.tasks.length || a.file.localeCompare(b.file));
}

/** The output shape of one inbox item. */
export const InboxItemSchema = z.object({
  key: z.string(),
  deviationKind: z.string(),
  statement: z.string(),
  occurrences: z.array(z.object({ featureId: z.string(), deviationId: z.string(), batchId: z.string(), affectedTasks: z.array(z.string()) }).strict()),
  affectedTaskCount: z.number(),
  precedent: z.object({ featureId: z.string(), deviationId: z.string(), decision: z.string(), actor: z.string(), rationale: z.string() }).strict().nullable(),
}).strict();

/** The output shape of one file conflict. */
export const FileConflictSchema = z.object({
  file: z.string(),
  tasks: z.array(z.object({ featureId: z.string(), taskId: z.string() }).strict()),
}).strict();
