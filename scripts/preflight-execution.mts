import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withDatabaseCopy } from "../packages/storage/src/execution-backup.js";
import { upgradeCopy } from "../packages/storage/src/execution-upgrade.js";
import {
  installExecutionStorage,
  verifyExecutionSchema,
} from "../packages/storage/src/execution-cutover.js";

const dir = process.argv[2];
if (!dir)
  throw Error(
    "Usage: node --import tsx scripts/preflight-execution.mts DATA_DIR",
  );
const source = new DatabaseSync(resolve(dir, "entra.sqlite"), {
  readOnly: true,
});
try {
  const version = source.prepare("PRAGMA user_version").get()?.user_version;
  if (version === 40) throw Error("Isolated v40 databases cannot be activated");
  if (version === 41) {
    verifyExecutionSchema(source);
    if (
      source.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
      source.prepare("PRAGMA foreign_key_check").get()
    )
      throw Error("Database integrity check failed");
  } else
    withDatabaseCopy(source, (copy) => {
      upgradeCopy(copy, true, installExecutionStorage);
      verifyExecutionSchema(copy);
    });
  console.log(JSON.stringify({ version, schemaReady: true }));
} catch (error) {
  console.error(JSON.stringify({ schemaReady: false, reason: String(error) }));
  process.exitCode = 1;
} finally {
  source.close();
}
