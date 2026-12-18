/** Mask credential-bearing lines before truncation, including terminal control sequences. */
export function diagnosticTail(output: string, preferFailure = false): string {
  const lines = output.replace(/\x1b\[[0-9;]*[a-z]/gi, '')
    .replace(/-----BEGIN [A-Z0-9 -]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 -]*PRIVATE KEY-----|$)/gi, '[redacted]')
    .split(/\r?\n/)
    .map(line => /password|passwd|secret|token|auth|cookie|bearer|api[_-]?key|private.key|connection.string|:\/\/|\b\w+\s*=/i.test(line)
      ? '[redacted]' : line.replace(/[\x00-\x1f\x7f]/g, ' '));
  const failure = preferFailure ? lines.find(line => /error|fail/i.test(line)) : undefined;
  return (failure ?? lines.join('\n')).trim().slice(-512);
}

/** Include all matching hunk locations up to the preview bound. Preserve indentation and the diff prefix. */
export function auditLocations(inputs: readonly { ids: string[]; diff: string }[], id: string, quote: string) {
  const matches: { file: string; hunk: string; line: number; prefix: string; text: string }[] = [];
  for (const input of inputs) {
    if (!input.ids.includes(id)) continue;
    let oldFile = '', file = '', hunk = '', before = 0, after = 0;
    for (const line of input.diff.split('\n')) {
      if (line.startsWith('diff --git ')) {
        oldFile = file = hunk = '';
        continue;
      }
      if (!hunk && line.startsWith('--- ')) oldFile = line.slice(4).replace(/^a\//, '').trimEnd();
      if (!hunk && line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '').trimEnd();
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (header) {
        hunk = header[0];
        before = Number(header[1]);
        after = Number(header[2]);
        continue;
      }
      const prefix = line.charAt(0);
      if (!hunk || !/^[+ -]/.test(line)) continue;
      if (line === quote || line.slice(1) === quote) {
        matches.push({ file: prefix === '-' ? oldFile : file, hunk, line: prefix === '-' ? before : after,
          prefix, text: line.slice(1) });
        if (matches.length === 8) return matches;
      }
      if (prefix !== '+') before++;
      if (prefix !== '-') after++;
    }
  }
  return matches;
}
