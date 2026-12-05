# Run an approved decision check

Take the decision ID, property reference, typed domains and ordered cases from the task packet. For a Testgen request add the supported framework, framework version and target. Run `remit testgen generate_property_tests --input <file>` with that request. Keep the emitted cases intact. Bind the test to the production behavior and run it with the repository's test command. For a file check, run the named test directly.

Record the check identity, tree revision, command, observed outcome and evidence location for each run. Distinguish an assertion failure from an infrastructure error. If a bound check cannot run, report the missing evidence to the coordinator. A different native test can add evidence for the task but cannot supply the missing result for the approved check.
