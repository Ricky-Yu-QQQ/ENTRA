import { it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIsolatedCodex } from "../src/isolated-codex.js";

it.runIf(process.platform === "darwin")(
  "confines native memory jobs to a disposable home, refusing tools, incomplete output and cancellation",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "memory-probe-")));
    try {
      const command = join(root, "codex");
      writeFileSync(join(root, "secret"), "must not be read");
      writeFileSync(
        join(root, "probe.c"),
        String.raw`
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <string.h>
int main(int n,char **argv){
 if(getenv("USER")||getenv("OPENAI_API_KEY")||fopen("${root}/secret","r")||fopen("write","w")||fork()>=0) return 10;
 int checks=0;for(int i=0;i<n;i++) if(!strcmp(argv[i],"--ephemeral")||!strcmp(argv[i],"--ignore-user-config")||!strcmp(argv[i],"--ignore-rules")||!strcmp(argv[i],"read-only"))checks++;
 if(checks!=4)return 11;
 char line[100];if(!fgets(line,sizeof line,stdin))return 12;
 if(strstr(line,"schema")){
   int found=0;for(int i=1;i<n;i++)if(!strcmp(argv[i-1],"--output-schema")&&fopen(argv[i],"r"))found++;
   if(found!=1)return 15;
 }
 if(strstr(line,"sleep"))sleep(30);
 if(strstr(line,"tool")) puts("{\"type\":\"item.started\",\"item\":{\"type\":\"command_execution\"}}");
 if(strstr(line,"fenced")) puts("{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"\x60\x60\x60json\\n{\\\"proposals\\\":[]}\\n\x60\x60\x60\"}}");
 else puts("{\"type\":\"item.completed\",\"item\":{\"type\":\"agent_message\",\"text\":\"{\\\"proposals\\\":[]}\"}}");
 if(!strstr(line,"partial"))puts("{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":20,\"cached_input_tokens\":12,\"output_tokens\":4}}");
}`,
      );
      execFileSync("/usr/bin/cc", [join(root, "probe.c"), "-o", command]);
      const execute = (prompt: string, signal = new AbortController().signal) =>
        runIsolatedCodex({
          command,
          model: "demo",
          auth: Buffer.from("{}"),
          prompt,
          signal,
          temporary: root,
        });
      const before = readdirSync(root);
      expect(await execute("ok")).toMatchObject({
        value: { proposals: [] },
        usage: { input_tokens: 20, cached_input_tokens: 12 },
      });
      for(const mode of ["fenced","schema"])expect.soft(await execute(mode).catch(()=>null)).toMatchObject({value:{proposals:[]}});
      for (const prompt of ["tool", "partial"])
        await expect(execute(prompt)).rejects.toThrow();
      await expect(
        execute("sleep", AbortSignal.timeout(100)),
      ).rejects.toThrow();
      expect(readdirSync(root)).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it.runIf(process.platform==="darwin")("shares one sandbox probe across model choices and rechecks changed binaries",async()=>{
  const codex=await import("../src/isolated-codex.js");
  const {NativeMemory}=await import("../src/runtime-dream-provider.js");
  const probe=vi.spyOn(codex,"probeCodex").mockResolvedValue(true);
  const root=mkdtempSync(join(tmpdir(),"probe-cache-"));
  try{
    const command=join(root,"codex");
    writeFileSync(command,"first");
    const memory=new NativeMemory({isolatedCodexLogin:()=>({command})} as never,{sqlite:{exec:()=>{}}} as never,new AbortController().signal);
    const check=()=>memory.available();
    expect(await Promise.all(["a","b","c"].map(check))).toEqual([true,true,true]);
    expect(probe).toHaveBeenCalledTimes(1);
    writeFileSync(command,"updated");
    expect(await check()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  }finally{probe.mockRestore();rmSync(root,{recursive:true,force:true})}
});
