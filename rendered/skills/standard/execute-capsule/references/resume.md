# Resume from a prepared capsule

This lookup is read-only. Read `remit describe -f <featureId> --json` for workflow state. Use the returned `workflowExists` field. Never infer existence from a file on disk.

Open `remit capsule --stream-id <featureId> --capsule-version <version> --json` with the pin from the prepare receipt. Follow `data.continuation` to recover every packet. Match each task with its completion state in the workflow before assigning any work.

## Read the complete execution terms

For task context, follow the task pages. For the integration ref, task base commits, critic stages, invariant terms and approved command, read the canonical capsule. Add `--part bytes --offset 0` to the pinned capsule read. Decode each page’s `data.base64` and append the decoded bytes in order. When a page carries `data.nextOffset`, use it for the next read with the same feature, version and part. Check the SHA-256 of the joined bytes against `data.capsuleDigest` before parsing the JSON. Use its `graph.stages` and `settlementContract` for the handoff.
