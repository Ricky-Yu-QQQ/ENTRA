import { it, expect } from "vitest";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  EntraDatabase,
  LocalFileStore,
  backupExecutionSource,
} from "../src/index.js";

it("restores the last WAL commit and verifies attachment bytes before activation", () => {
  const dir = mkdtempSync(join(tmpdir(), "entra-upgrade-"));
  const files = new LocalFileStore(dir);
  const path = join(files.dataDir, "entra.sqlite");
  const source = new EntraDatabase(path);
  try {
    source.sqlite.exec(`PRAGMA wal_autocheckpoint=0;
      INSERT INTO providers(id,name,kind,command,args,isolated_home_dir,isolation_mode,capabilities,status,updated_at)
      VALUES ('p','test','simulated','cmd','[]','/tmp','isolated','{}','ok','now');
      INSERT INTO agents(id,name,description,role,provider_id,memory_scopes,skill_scopes,tool_permissions,workspace_path,status,created_at,updated_at)
      VALUES ('a','test','','bot','p','[]','[]','[]','/tmp','active','now','now');
      INSERT INTO conversation_spaces VALUES('space');
      INSERT INTO channels(id,space_id,title,instructions,lead_agent_id,created_at,updated_at)
      VALUES('group','space','test','','a','now','now');
      INSERT INTO channel_messages(id,channel_id,seq,content,created_at,artifacts)
      VALUES('msg','group',1,'second option','now','[{"id":"doc","sizeBytes":3}]')`);
    files.write(
      "artifacts",
      "doc/metadata.json",
      JSON.stringify({ id: "doc", path: "doc/content", sizeBytes: 3 }),
    );
    files.write("artifacts", "doc/content", "ab");
    expect(() => backupExecutionSource(source.sqlite, files)).toThrow(
      /Incomplete/,
    );
    expect(
      readdirSync(files.dataDir).filter((n) => n.startsWith(".pre-upgrade")),
    ).toEqual([]);
    files.write("artifacts", "doc/content", "abc");
    const probe = new DatabaseSync(path, { readOnly: true });
    let saved: string;
    try {
      saved = backupExecutionSource(probe, files);
    } finally {
      probe.close();
    }
    files.write("artifacts", "doc/content", "new");
    source.sqlite.exec("UPDATE channel_messages SET content='later'");
    const restored = new EntraDatabase(join(saved, "entra.sqlite"));
    try {
      expect(
        restored.sqlite.prepare("SELECT content FROM channel_messages").get()
          ?.content,
      ).toBe("second option");
      expect(
        new LocalFileStore(saved).readText("artifacts", "doc/content"),
      ).toBe("abc");
    } finally {
      restored.close();
    }
  } finally {
    source.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
