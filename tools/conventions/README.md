# Remit CLI conventions

The advisory job checks authored TypeScript under `src` using the root NodeNext project. Shared syntax rules flag breakpoints and unsafe finally blocks. Typed rules flag floating promises and awaiting non-thenables. Vendored metadata and generated capsule schemas stay outside the fix scope. Keep the existing required portability, envelope, config-loader, comment and cross-language checks in Static.

Static also runs the shared `comments/no-function-body` check against the enrolled CLI sources using the locked TypeScript parser. Run `npm run conventions:comments` to see every placement finding, including historical comments. Placement findings are advisory during enrollment. An unreadable source or unavailable parser fails Static. Remit still requires `npm run lint:comments` across its wider scope, with its own declaration attachment, prose, baseline integrity and admission rules.

Run `npm ci --ignore-scripts` followed by `npm run conventions:check`. Use `npm run conventions:fix -- src/example.ts` for a safe local fix. The package supports this shared baseline on the Linux x86-64 validation image. Formatting is deferred pending review of the source corpus.

The standalone Buildkite step publishes `.lvlup/ts-conventions/summary.json` and a verified patch when safe changes exist. For the first three representative PRs, measure incremental agent time (target ≤2 minutes), feedback from child-build creation (≤5 minutes) and time added to the required verdict (≤1 minute). Roll back the step, snapshot, scripts and lock update together.
