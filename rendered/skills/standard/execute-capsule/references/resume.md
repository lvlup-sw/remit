# Resume from a prepared capsule

This lookup is read-only. Read `remit describe -f <featureId> --json` for workflow state. Use the returned `workflowExists` field. Never infer existence from a file on disk.

Open `remit capsule --stream-id <featureId> --capsule-version <version> --json` with the pin from the prepare receipt. Follow `data.continuation` to recover every packet. Match each task with its completion state in the workflow before assigning any work.
