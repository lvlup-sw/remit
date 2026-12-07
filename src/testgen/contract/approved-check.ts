/**
 * Structured multi-property check registration helper and Vitest emitter.
 * Supports hosting multiple decision and requirement checks in a single test file
 * with deterministic counterfactual perturbation via environment variables.
 */
import { canonicalJson, type JsonValue } from '../domains/schema.js';

/** Approved check descriptor passed to defineApprovedCheck. */
export interface ApprovedCheckSpec<TCase = unknown> {
  readonly propertyRef: string;
  readonly cases: readonly TCase[];
  readonly metamorphic?: readonly string[];
}

/** Per-case execution context passed to the check callback. */
export interface ApprovedCheckCaseContext {
  readonly index: number;
  readonly perturbed: boolean;
}

/** Test registration callback compatible with Vitest `it` or Node test runners. */
export type ApprovedCheckRegistrar = (name: string, fn: () => Promise<void> | void) => void;

/** Options controlling registration and environment overrides for defineApprovedCheck. */
export interface ApprovedCheckOptions {
  readonly it?: ApprovedCheckRegistrar;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** One check entry used when emitting a multi-property Vitest file. */
export interface EmittedApprovedCheck {
  readonly propertyRef: string;
  readonly cases: readonly JsonValue[];
  readonly metamorphic?: readonly string[];
  readonly bindingName: string;
}

function readEnv(override?: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string | undefined>> {
  if (override !== undefined) return override;
  if (typeof process !== 'undefined' && process.env) return process.env;
  return {};
}

function applyOverride<TCase>(rawCase: TCase, overrideJson: string | undefined): TCase {
  const cloned = structuredClone(rawCase);
  if (overrideJson === undefined) return cloned;
  const parsed: unknown = JSON.parse(overrideJson);
  if (cloned !== null && typeof cloned === 'object' && !Array.isArray(cloned) && 'expected' in cloned) {
    Object.assign(cloned, { expected: parsed });
    return cloned;
  }
  return parsed as TCase;
}

function resolvePerturbationTarget(
  propertyRef: string,
  env: Readonly<Record<string, string | undefined>>,
): { readonly activeForThisRef: boolean; readonly perturbIndex: number | undefined; readonly overrideJson: string | undefined } {
  const targetRef = env.REMIT_PERTURB_PROPERTY_REF;
  if (targetRef !== undefined && targetRef !== '' && targetRef !== propertyRef) {
    return { activeForThisRef: false, perturbIndex: undefined, overrideJson: undefined };
  }
  const rawIndex = env.REMIT_PERTURB_CASE_INDEX;
  const perturbIndex = rawIndex !== undefined && /^\d+$/.test(rawIndex) ? Number(rawIndex) : undefined;
  return {
    activeForThisRef: true,
    perturbIndex,
    overrideJson: env.REMIT_OVERRIDE_EXPECTED_JSON,
  };
}

/**
 * Register or execute an approved check table with perturbation protocol support.
 * When `options.it` or global `it` is available, registers one test per case.
 * Otherwise executes matching cases asynchronously and returns a promise.
 */
function isApprovedCheckRegistrar(value: unknown): value is ApprovedCheckRegistrar {
  return typeof value === 'function';
}

export function defineApprovedCheck<TCase>(
  spec: ApprovedCheckSpec<TCase>,
  fn: (testCase: TCase, context: ApprovedCheckCaseContext) => Promise<void> | void,
  options?: ApprovedCheckOptions,
): Promise<void> | void {
  const env = readEnv(options?.env);
  const globalCandidate = new Map(Object.entries(globalThis)).get('it');
  const register = options?.it ?? (isApprovedCheckRegistrar(globalCandidate) ? globalCandidate : undefined);

  const runSingleCase = async (index: number): Promise<void> => {
    const target = resolvePerturbationTarget(spec.propertyRef, env);
    if (!target.activeForThisRef) return;
    if (target.perturbIndex !== undefined && target.perturbIndex !== index) return;
    const rawCase = spec.cases[index];
    if (rawCase === undefined) return;
    const perturbed = target.perturbIndex === index && target.overrideJson !== undefined;
    const effectiveCase = perturbed ? applyOverride(rawCase, target.overrideJson) : structuredClone(rawCase);
    await fn(effectiveCase, { index, perturbed });
  };

  if (register !== undefined) {
    for (let index = 0; index < spec.cases.length; index += 1) {
      register(`${spec.propertyRef} Case_${index + 1}`, () => runSingleCase(index));
    }
    return;
  }

  return (async () => {
    for (let index = 0; index < spec.cases.length; index += 1) {
      await runSingleCase(index);
    }
  })();
}

/**
 * Emit a self-contained Vitest module hosting multiple approved checks via defineApprovedCheck.
 * Each check delegates to a named assertion function imported from `bindingModule`.
 */
export function emitApprovedChecksVitest(options: {
  readonly bindingModule: string;
  readonly checks: readonly EmittedApprovedCheck[];
}): string {
  const imports = [...new Set(options.checks.map((check) => check.bindingName))].sort();
  const blocks = options.checks.map((check) => {
    const descriptor: { [key: string]: JsonValue } = {
      propertyRef: check.propertyRef,
      cases: [...check.cases],
      ...(check.metamorphic !== undefined && check.metamorphic.length > 0 ? { metamorphic: [...check.metamorphic] } : {}),
    };
    return `defineApprovedCheck(${canonicalJson(descriptor)}, async (testCase) => {
  await ${check.bindingName}(testCase);
}, { it });`;
  });

  return `import { it } from 'vitest';
import { ${imports.join(', ')} } from ${JSON.stringify(options.bindingModule)};

function defineApprovedCheck<TCase>(
  spec: { readonly propertyRef: string; readonly cases: readonly TCase[]; readonly metamorphic?: readonly string[] },
  fn: (testCase: TCase) => Promise<void> | void,
  opts: { readonly it: typeof it },
): void {
  const env = typeof process !== 'undefined' && process.env ? process.env : {};
  const targetRef = env.REMIT_PERTURB_PROPERTY_REF;
  const rawIndex = env.REMIT_PERTURB_CASE_INDEX;
  const perturbIndex = rawIndex !== undefined && /^\\d+$/.test(rawIndex) ? Number(rawIndex) : undefined;
  const overrideJson = env.REMIT_OVERRIDE_EXPECTED_JSON;
  for (let index = 0; index < spec.cases.length; index += 1) {
    const rawCase = spec.cases[index]!;
    opts.it(\`\${spec.propertyRef} Case_\${index + 1}\`, async () => {
      if (targetRef !== undefined && targetRef !== '' && targetRef !== spec.propertyRef) return;
      if (perturbIndex !== undefined && perturbIndex !== index) return;
      const cloned = structuredClone(rawCase);
      if (perturbIndex === index && overrideJson !== undefined) {
        const parsed = JSON.parse(overrideJson);
        if (cloned !== null && typeof cloned === 'object' && !Array.isArray(cloned) && 'expected' in cloned) {
          (cloned as Record<string, unknown>).expected = parsed;
        }
      }
      await fn(cloned);
    });
  }
}

${blocks.join('\n\n')}
`;
}
