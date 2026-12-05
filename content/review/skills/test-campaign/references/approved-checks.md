# Run an approved decision check

Take the decision ID, property reference, typed domains and ordered cases from the task packet. For a Testgen request add the supported framework, framework version and target. Run `remit testgen generate_property_tests --input <file>` with that request. Keep the emitted cases intact. Bind the test to the production behavior and run it with the repository's test command. For a file check, run the named test directly.

Use the same test and binding against the pinned base commit in a separate checkout and against the landed implementation. Keep the base commit, the test digest and the command output together. Record a test that fails to load on the base separately from a runner that cannot start. If both revisions pass, report that the check already passed on the base. If the final revision fails, report the decision ID and the failure.

Record the check identity, tree revision, command, observed outcome and evidence location for each run. Distinguish an assertion failure from an infrastructure error. If a bound check cannot run, report the missing evidence to the coordinator. A different native test can add evidence for the task but cannot supply the missing result for the approved check.

For a completed claim, supply `baseRuns` with one entry per checked decision. Each entry holds the exact `decisionId`, `baseCommit`, `testBlob` from `git hash-object <test-file>`, the pinned probe command and file operands as the `argv` array, the observed integer `exitCode`, and up to 4096 characters of captured `output`. Preserve the generated test at its declared task test path so the coordinator can run those bytes against the integration commit.
