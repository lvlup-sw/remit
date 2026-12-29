/**
 * Compare versions using SemVer precedence.
 * Missing minor and patch versions count as zero. A prerelease precedes the
 * corresponding release. Compare prerelease identifiers in order. Numeric
 * identifiers precede text identifiers. A shorter matching sequence sorts first.
 */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);

  for (let i = 0; i < 3; i++) {
    const l = left.core[i] ?? 0;
    const r = right.core[i] ?? 0;
    if (l !== r) {
      return l - r;
    }
  }

  const aHasPre = left.prerelease.length > 0;
  const bHasPre = right.prerelease.length > 0;
  if (aHasPre && !bHasPre) return -1;
  if (!aHasPre && bHasPre) return 1;
  if (!aHasPre && !bHasPre) return 0;

  const len = Math.min(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = left.prerelease[i] ?? '';
    const bi = right.prerelease[i] ?? '';
    const aNum = /^[0-9]+$/.test(ai);
    const bNum = /^[0-9]+$/.test(bi);

    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;

    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else {
      if (ai < bi) return -1;
      if (ai > bi) return 1;
    }
  }

  return left.prerelease.length - right.prerelease.length;
}

interface ParsedSemver {
  readonly core: readonly [number, number, number];
  readonly prerelease: readonly string[];
}

/**
 * Parse a semver-ish string into normalized components. Use {@link compareSemver} to compare the forms this parser accepts.
 */
function parseSemver(raw: string): ParsedSemver {
  const noBuild = raw.replace(/^v/, '').split('+')[0] ?? '';
  const [coreStrRaw, ...preParts] = noBuild.split('-');
  const coreStr = coreStrRaw ?? '';
  const prerelease = preParts.length > 0 ? preParts.join('-').split('.') : [];

  const segments = coreStr.split('.');
  const major = toInt(segments[0]);
  const minor = toInt(segments[1]);
  const patch = toInt(segments[2]);

  return {
    core: [major, minor, patch],
    prerelease,
  };
}

function toInt(s: string | undefined): number {
  if (s === undefined || s === '') return 0;
  const n = parseInt(s, 10);
  return Number.isNaN(n) ? 0 : n;
}
