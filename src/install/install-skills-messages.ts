/**
 * User-facing text for `installSkills()`, in one place.
 * Each function returns a plain string with no color codes, so tests can assert on substrings.
 */

/** Emitted when --agent names a runtime not present in the runtimes/ dir. */
export function unknownRuntimeMessage(
  attempted: string,
  supported: readonly string[],
): string {
  const list = supported.length > 0 ? supported.join(', ') : '(none)';
  return `Unknown runtime: "${attempted}". Supported: ${list}.`;
}

/** Emitted when auto-detection returns null and no generic runtime exists. */
export function missingGenericFallbackMessage(): string {
  return (
    `No agent detected and no 'generic' runtime available as fallback. ` +
    `Pass --agent explicitly.`
  );
}

/** Emitted when auto-detection returns null and the install falls back to the generic runtime. */
export function noAgentDetectedFallbackMessage(genericName: string): string {
  return (
    `No agent detected on this host. Installing generic skills bundle ` +
    `(${genericName}). Pass --agent to target a specific runtime.`
  );
}

/** Written to errLog before the throw, when detection finds more than one agent in non-interactive mode. */
export function ambiguousNonInteractiveNoticeMessage(
  candidates: readonly string[],
): string {
  return (
    `Ambiguous runtime detection. Candidates: ${candidates.join(', ')}. ` +
    `Re-run with --agent <name> to disambiguate.`
  );
}

/**
 * The message of the Error thrown when detection finds more than one agent in non-interactive mode.
 * It is separate from the errLog notice, so the Error message is complete without that notice.
 */
export function ambiguousNonInteractiveThrowMessage(
  candidates: readonly string[],
): string {
  return (
    `Ambiguous runtime detection. Candidates: ${candidates.join(', ')}. ` +
    `Pass --agent <name> to disambiguate.`
  );
}

/**
 * Point to the embedded guides when the local source has no skills for this runtime.
 */
export function missingLocalSkillsSourceMessage(runtimeName: string, skillsSource: string | undefined): string {
  const where =
    skillsSource === undefined
      ? 'No local skills source was found'
      : `The local skills source ${skillsSource} has no skills`;
  return (
    `install-skills: ${where} for runtime "${runtimeName}". ` +
    `Onboard copies the skills from a local source only, and it downloads nothing. ` +
    'Run `remit skills list` and `remit skills get <name>` to read the embedded skills.'
  );
}

/** Question passed to the interactive prompt. */
export const AMBIGUOUS_INTERACTIVE_QUESTION =
  'Multiple agents detected. Which one should we install skills for?';
