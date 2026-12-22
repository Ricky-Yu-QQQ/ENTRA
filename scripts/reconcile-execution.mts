import { LocalFileStore, reconcileExecution } from "@entra/storage";
import { resolve } from "node:path";

const [root, baseline] = process.argv.slice(2);
if (!root || !baseline)
  throw Error(
    "Usage: node --import tsx scripts/reconcile-execution.mts DATA_DIR SNAPSHOT_NAME",
  );
console.log(
  JSON.stringify(
    reconcileExecution(new LocalFileStore(resolve(root)), baseline),
    null,
    2,
  ),
);
