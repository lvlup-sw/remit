---
description: Prepare and publish a signed Remit CLI release
---

# Release Remit

The release owner selects the version and owns cutover and rollback. Follow the [cutover ledger](../../tools/migrations/remit/destinations.md) for the v3 rename.

## Prepare the candidate

Start from a clean checkout of the release branch. If the candidate already has the requested version, keep it. Otherwise run `npm version <version> --no-git-tag-version` and update `PREVIEW_VERSION` in `tests/unit/install/packaging-consistency.test.ts` to match.

```bash
npm ci
npm run typecheck
npm run test:run
npm run build
```

Review the version in `package.json` and the lockfile. Merge the tested candidate through the normal review process. Record its commit and the signed fresh-install and upgrade results before cutover.

## Publish the tested commit

The release owner tags the verified revision. Run these commands from that checkout when the candidate is cleared for publication.

```bash
VERSION=$(jq -r .version package.json)
git tag -a "v${VERSION}" -m "v${VERSION}"
git push origin "v${VERSION}"
```

Follow the tag's [Release workflow](../../.github/workflows/release.yml). It signs the native assets, runs the native proof and attaches the verified files to the GitHub release. Record the tag, release URL and upgrade results in the cutover ledger.
