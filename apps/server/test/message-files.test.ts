import { realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readMessageFile } from "../src/message-files.js";

it("requires a matching message, authorized real path and safe inline type", async () => {
  const root = mkdtempSync(join(tmpdir(),"entra-files-"));
  try {
    const file = join(root, "图 (一).png");
    writeFileSync(file, Buffer.from("89504e470d0a1a0a","hex"));
    const url = "file://" + file;
    for (const link of [url, encodeURI(url)]) {
      const input = "![图](" + link + "))";
      expect((await readMessageFile(input,link,[root],true)).mime).toBe("image/png");
      await expect(readMessageFile(input,link,[],false)).rejects.toMatchObject({statusCode:403});
      await expect(readMessageFile("other",link,[root],false)).rejects.toMatchObject({statusCode:403});
    }
    symlinkSync(file, join(root,"alias"));
    for (const suffix of ["/alias","/%2e%2e/test","/%2fetc","/../test"]) {
      const link = "file://" + root + suffix;
      await expect(readMessageFile("[x]("+link+")",link,[root],false)).rejects.toMatchObject({statusCode:403});
    }
    const text = url+".txt";
    writeFileSync(file+".txt","test");
    await expect(readMessageFile("![x]("+text+")",text,[root],true)).rejects.toMatchObject({statusCode:403});
    await expect(readMessageFile("[x]("+url+".absent)",url+".absent",[root],false)).rejects.toMatchObject({statusCode:404});
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it.each([false, true])("resolves only verified assistant links through the admin API (worktrees=%s)", async worktrees => {
  const { createEntraServer } = await import("../src/app.js");
  const { vi } = await import("vitest");
  const root=realpathSync(mkdtempSync(join(tmpdir(),"entra-test-")));
  const repository = join(root, "project");
  mkdirSync(repository);
  if (worktrees) {
    execFileSync("git", ["init", "-q"], {cwd:repository});
    execFileSync("git", ["-c","user.name=Fixture","-c","user.email=test@example.org","commit","--allow-empty","-qm","Initial"], {cwd:repository});
  }
  vi.stubEnv("ENTRA_MESSAGE_FILE_ROOTS",worktrees ? "" : root);
  const app=createEntraServer({dataDir:join(root,"data"),simulatedProviders:true,worktrees,localDebug:false,dreamIntervalMs:0});
  const call=(route:string,payload?:object)=>app.inject({url:"/api/"+route,method:payload?"POST":"GET",payload,
    headers:{authorization:"Bearer "+app.authToken}});
  try {
    await app.ready();
    const file=join(repository,"报告.txt");
    writeFileSync(file,"verified");
    const url=(await import("node:url")).pathToFileURL(file).href;
    const {conversation}=(await call("agents",{name:"files",workspacePath:repository,providerId:"simulated",greetingLanguage:"en"})).json();
    const path="conversations/"+conversation.id;
    const submitted=await call(path+"/prompt",{content:"[x]("+url+")"});
    expect(submitted.statusCode).toBe(202);
    const {runId}=submitted.json();
    expect(runId).toBeTruthy();
    // The simulated stream can outlive waitFor's default while the user row
    // is already visible. Require completion before checking this run's reply.
    await vi.waitFor(async()=>{
      const {conversations}= (await call("conversations")).json();
      expect(conversations.find((c:{id:string})=>c.id===conversation.id)?.activeRunId).toBeNull();
    },{timeout:5000});
    const message=(await call(path+"/messages")).json().messages.at(-1);
    expect(message).toMatchObject({role:"assistant",runId});
    const {EntraDatabase}=await import("@entra/storage");
    const db=new EntraDatabase(join(root,"data","entra.sqlite"));
    try { if (worktrees) expect(db.getTaskRun(runId)?.worktreePath).toBeTruthy(); db.upsertMessage({...db.getMessage(message.id)!,content:"[x]("+url+")"}); } finally { db.close(); }
    const payload={messageId:message.id,url,inline:false};
    expect((await call("message-files",{...payload,url:url+".txt"})).statusCode).toBe(403);
    const res=await call("message-files",payload);
    expect(res.statusCode,res.body).toBe(200);
    expect((await call("artifacts/"+res.json().id)).body).toBe("verified");
  } finally {
    await app.close();
    vi.unstubAllEnvs();
    rmSync(root,{recursive:true,force:true});
  }
});

it("selects safe media players and rejects renamed text in automatic previews", async()=>{
  const root=mkdtempSync(join(tmpdir(),"entra-media-"));
  try {
    for (const [ext,mime] of Object.entries({mp3:"audio/mpeg",mp4:"video/mp4",txt:"text/plain",zip:"application/octet-stream"})) {
      const path=join(root,"asset."+ext);
      writeFileSync(path,"test");
      const url="file://"+path;
      expect((await readMessageFile("[x]("+url+")",url,[root],false)).mime).toBe(mime);
    }
    const path=join(root,"text.png");
    writeFileSync(path,"private");
    const url="file://"+path;
    await expect(readMessageFile("![x]("+url+")",url,[root],true)).rejects.toMatchObject({statusCode:403});
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it("maps expanded source, structured, document, and media extensions while blocking inline SVG", async () => {
  const root = mkdtempSync(join(tmpdir(), "entra-mime-"));
  try {
    const cases: Record<string, string> = {
      diff: "text/x-diff",
      patch: "text/x-diff",
      json: "application/json",
      csv: "text/csv",
      tsv: "text/tab-separated-values",
      yaml: "text/yaml",
      yml: "text/yaml",
      toml: "application/toml",
      svg: "image/svg+xml",
      pdf: "application/pdf",
      html: "text/html",
      ts: "text/typescript",
      tsx: "text/typescript",
      py: "text/x-python",
      rs: "text/x-rust",
      go: "text/x-go",
      mp4: "video/mp4",
      webm: "video/webm",
      mov: "video/quicktime",
      mp3: "audio/mpeg",
      wav: "audio/wav",
      m4a: "audio/mp4",
      ogg: "audio/ogg",
      flac: "audio/flac",
      opus: "audio/opus",
    };
    for (const [ext, expectedMime] of Object.entries(cases)) {
      const file = join(root, `sample.${ext}`);
      writeFileSync(file, "content");
      const url = "file://" + file;
      expect((await readMessageFile(`[x](${url})`, url, [root], false)).mime, ext).toBe(expectedMime);
    }
    const svgFile = join(root, "sample.svg");
    writeFileSync(svgFile, "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    const svgUrl = "file://" + svgFile;
    await expect(readMessageFile(`![x](${svgUrl})`, svgUrl, [root], true)).rejects.toMatchObject({ statusCode: 403 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("limits local opens to the selected absolute file and leaves the allowed roots unchanged", async () => {
  const root = mkdtempSync(join(tmpdir(),"entra-click-"));
  try {
    const roots = [join(root,"allowed")];
    for (const ext of ["md","mp4","png"]) {
      const file = join(root,"outside."+ext);
      writeFileSync(file,Buffer.from("89504e470d0a1a0a","hex"));
      for (const url of [file.replaceAll("\\","/"),(await import("node:url")).pathToFileURL(file).href]) {
        const content = "[open](<"+url+">)";
        expect(await readMessageFile(content,url,roots,false,true)).toMatchObject({name:"outside."+ext,privatePreview:true});
        expect(await readMessageFile(content,url,[root],false,true)).toMatchObject({privatePreview:false});
        await expect(readMessageFile(content,url,roots,true,true)).rejects.toMatchObject({statusCode:403});
        await expect(readMessageFile(content,url,roots,false)).rejects.toMatchObject({statusCode:403});
        await expect(readMessageFile("other",url,roots,false,true)).rejects.toMatchObject({statusCode:403});
      }
    }
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const file = join(root,"outside.md");
      chmodSync(file,0);
      await expect(readMessageFile("[x]("+file+")",file,roots,false,true)).rejects.toMatchObject({statusCode:403});
    }
    symlinkSync(join(root,"outside.png"),join(root,"alias"));
    for (const url of ["./outside.md","../outside.md","//network/file",root+"/alias",root+"/%2e%2e/outside.md"]) {
      await expect(readMessageFile("[open]("+url+")",url,roots,false,true)).rejects.toMatchObject({statusCode:403});
    }
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it("strips only strict trailing line anchors and preserves all security boundaries", async () => {
  const { pathToFileURL } = await import("node:url");
  const root = mkdtempSync(join(tmpdir(), "entra-lines-"));
  const outside = mkdtempSync(join(tmpdir(), "entra-lines-outside-"));
  try {
    const worker = join(root, "worker.py");
    writeFileSync(worker, "line1\nline2\n");
    const hiddenDir = join(root, ".git");
    mkdirSync(hiddenDir);
    const hiddenFile = join(hiddenDir, "config");
    writeFileSync(hiddenFile, "core");
    const dotEnv = join(root, ".env");
    writeFileSync(dotEnv, "KEY=value");
    const external = join(outside, "external.ts");
    writeFileSync(external, "export const x = 1;\n");
    const photo = join(root, "shot.png");
    writeFileSync(photo, Buffer.from("89504e470d0a1a0a", "hex"));
    const alias = join(root, "alias.py");
    symlinkSync(worker, alias);

    const workerUrl = pathToFileURL(worker).href;
    for (const anchor of ["#L10", "#L10-L20", "#L10-20"]) {
      const anchored = workerUrl + anchor;
      const res = await readMessageFile(`[worker.py](${anchored})`, anchored, [root], false);
      expect(res.name).toBe("worker.py");
      expect(res.buffer.toString("utf8")).toBe("line1\nline2\n");
      // Message must literally contain the exact anchored URL.
      await expect(readMessageFile(`[worker.py](${workerUrl})`, anchored, [root], false)).rejects.toMatchObject({ statusCode: 403 });
      await expect(readMessageFile(`[worker.py](${anchored})`, workerUrl, [root], false)).rejects.toMatchObject({ statusCode: 403 });
    }

    // Absolute path with localOpen = true and line anchor.
    const absAnchored = `${worker.replaceAll("\\", "/")}#L2-L5`;
    expect(await readMessageFile(`[w](${absAnchored})`, absAnchored, [outside], false, true)).toMatchObject({
      name: "worker.py",
      privatePreview: true,
    });

    // Missing file with valid anchor returns 404.
    const missingUrl = pathToFileURL(join(root, "missing.py")).href + "#L10";
    await expect(readMessageFile(`[m](${missingUrl})`, missingUrl, [root], false)).rejects.toMatchObject({ statusCode: 404 });

    // Inline image with line anchor must be rejected.
    const photoAnchored = pathToFileURL(photo).href + "#L10";
    await expect(readMessageFile(`![p](${photoAnchored})`, photoAnchored, [root], true)).rejects.toMatchObject({ statusCode: 403 });

    // Invalid fragments, query strings, traversal, backslashes, encoded slashes, control chars.
    const badUrls = [
      workerUrl + "#section",
      workerUrl + "#L",
      workerUrl + "#l10",
      workerUrl + "#L10-",
      workerUrl + "#L10-L20-L30",
      workerUrl + "#foo#L10",
      workerUrl + "?raw=1#L10",
      workerUrl + "?a=1",
      "file://" + root + "/sub\\worker.py#L10",
      "file://" + root + "/%2fworker.py#L10",
      "file://" + root + "/%5cworker.py#L10",
      "file://" + root + "/../worker.py#L10",
      "file://" + root + "/%2e%2e/worker.py#L10",
      "file://" + root + "/..#L10",
      "file://" + root + "/worker%00.py#L10",
      "file://" + root + "/worker\n.py#L10",
      // Hidden files/dirs inside workspace root.
      pathToFileURL(dotEnv).href + "#L1",
      pathToFileURL(hiddenFile).href + "#L1-L5",
      // Outside workspace root when localOpen = false.
      pathToFileURL(external).href + "#L10-L20",
      // Symlink inside workspace root.
      pathToFileURL(alias).href + "#L10",
    ];
    for (const bad of badUrls) {
      await expect(readMessageFile(`[x](${bad})`, bad, [root], false), bad).rejects.toMatchObject({ statusCode: 403 });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
