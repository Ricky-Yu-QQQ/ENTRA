import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  realpathSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

function responseSchema(purpose: Options["purpose"]) {
  const string = {type:"string"};
  const strings = {type:"array",items:string};
  const object = (properties:Record<string,unknown>) => ({
    type:"object",properties,required:Object.keys(properties),additionalProperties:false,
  });
  if (purpose === "recovery_summary") return object({entries:{type:"array",items:object({
    category:{...string,enum:["goal","constraint","decision","progress","evidence","pending"]},
    text:string,messageIds:strings,
  })}});
  const fields = {
    id:string,scope:{...string,enum:["agent.private"]},ownerId:string,type:{...string,enum:["note"]},
    title:string,content:string,evidenceTranscriptId:string,evidenceMessageId:string,
    evidenceQuote:string,sourceMemoryIds:strings,
  };
  return object({proposals:{type:"array",items:{anyOf:[
    object({...fields,action:{...string,enum:["create"]}}),
    object({...fields,action:{...string,enum:["update","delete"]},targetMemoryId:string,expectedVersion:{type:"integer"}}),
  ]}}});
}

interface Options {
  command: string;
  auth: Buffer;
  model: string;
  purpose?: "memory_consolidation" | "recovery_summary";
  effort?: string | null;
  prompt: string;
  signal: AbortSignal;
  temporary?: string;
}

function profile(binary: string, root: string, port?: number) {
  const quote = (path: string) => JSON.stringify(path);
  return [
    "(version 1)",
    "(deny default)",
    ...(existsSync("/System/Library/Sandbox/Profiles/dyld-support.sb")
      ? ['(import "dyld-support.sb")']
      : []),
    "(allow sysctl-read mach-lookup file-read-metadata)",
    '(allow ipc-posix-shm-read-data (ipc-posix-name-regex #"^apple[.]cfprefs[.]"))',
    '(allow file-read* (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/private/etc") (subpath "/private/var/db/timezone") (subpath "/private/var/db/dyld") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))',
    "(allow process-exec file-read* (literal " + quote(binary) + "))",
    "(allow file-read* (subpath " + quote(root) + "))",
    "(allow file-write* (subpath " +
      quote(join(root, "home")) +
      ') (literal "/dev/null"))',
    port
      ? '(allow network-outbound (remote tcp "localhost:' + port + '"))'
      : '(allow network-outbound (remote tcp "*:443") (literal "/private/var/run/mDNSResponder"))',
  ].join("\n");
}
const count = z.number().int().nonnegative();
const metrics = z.object({
  input_tokens: count,
  cached_input_tokens: count.optional(),
  output_tokens: count,
});
function parseStream(output: string) {
  let text: string | undefined;
  let usage: z.infer<typeof metrics> | undefined;
  for (const line of output.trim().split("\n")) {
    const event = JSON.parse(line);
    if (usage) throw Error("Unexpected trailing event");
    if (
      event.type === "item.completed" &&
      event.item?.type === "error" &&
      event.item.severity === "warning" &&
      !text
    )
      continue;
    if (event.type === "turn.started" || event.type === "thread.started")
      continue;
    if (event.type === "turn.completed") {
      usage = metrics.parse(event.usage);
      continue;
    }
    if (
      !["item.started", "item.completed"].includes(event.type) ||
      !["agent_message", "reasoning"].includes(event.item?.type)
    )
      throw Error("Unexpected native operation");
    if (
      event.type === "item.completed" &&
      event.item.type === "agent_message"
    ) {
      if (text !== undefined) throw Error("Ambiguous output");
      text = event.item.text;
    }
  }
  if (!usage || typeof text !== "string")
    throw Error("Incomplete native output");
  // Accept a single complete fenced payload. Never extract JSON from surrounding prose.
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text.trim());
  return { value: JSON.parse(fenced?.[1] ?? text) as unknown, usage };
}

const flags = [
  "-c",
  'approval_policy="never"',
  "--ephemeral",
  "--ignore-user-config",
  "--ignore-rules",
  "--no-read-memories",
  "--skip-git-repo-check",
  "--json",
  "--sandbox",
  "read-only",
  "--web-search",
  "disabled",
  ...[
    "shell_tool",
    "unified_exec",
    "shell_snapshot",
    "apps",
    "plugins",
    "hooks",
    "multi_agent",
    "memories",
    "image_generation",
    "view_image",
    "goals",
  ].flatMap((f) => ["--disable", f]),
];

async function isolated(
  options: Options,
  probe?: { port: number; token: string },
) {
  const { command, model, effort, auth, prompt, signal, temporary } = options;
  signal.throwIfAborted();
  if (process.platform !== "darwin")
    throw Error("Native isolation unavailable");
  const binary = realpathSync(command);
  const root = realpathSync(
    mkdtempSync(join(temporary ?? tmpdir(), "entra-isolated-")),
  );
  try {
    const home = join(root, "home"),
      cwd = join(root, "empty");
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(cwd, { mode: 0o500 });
    if (!probe) writeFileSync(join(home, "auth.json"), auth, { mode: 0o600 });
    const schema = join(root,"response.json");
    writeFileSync(schema, JSON.stringify(responseSchema(options.purpose)), {mode:0o400});
    const args = [
      "exec",
      ...flags,
      "--output-schema", schema,
      ...(probe
        ? [
            "-c",
            'model_provider="fixture"',
            "-c",
            `model_providers.fixture={name="fixture", base_url="http://127.0.0.1:${probe.port}/${probe.token}", wire_api="responses",request_max_retries=0,stream_max_retries=0}`,
          ]
        : []),
      "--model",
      model,
      ...(effort
        ? ["-c", "model_reasoning_effort=" + JSON.stringify(effort)]
        : []),
      "-",
    ];
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(
        "/usr/bin/sandbox-exec",
        ["-p", profile(binary, root, probe?.port), binary, ...args],
        {
          cwd,
          env: {
            ...(probe
              ? {
                  HTTP_PROXY: "http://127.0.0.1:1",
                  HTTPS_PROXY: "http://127.0.0.1:1",
                  NO_PROXY: "localhost,127.0.0.1",
                }
              : {}),
            PATH: cwd,
            HOME: home,
            TMPDIR: home,
            CODEX_HOME: home,
            LANG: "en_US.UTF-8",
          },
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      const stop = AbortSignal.any([
        signal,
        AbortSignal.timeout(probe ? 5000 : 60000),
      ]);
      let output = "",
        overflow = false;
      const kill = () => {
        child.kill("SIGKILL");
      };
      stop.addEventListener("abort", kill, { once: true });
      if (stop.aborted) kill();
      child.on("error", () => reject(Error("Native isolation unavailable")));
      child.stdout.setEncoding("utf8").on("data", (data: string) => {
        if (output.length + data.length > 1024 * 1024) {
          overflow = true;
          kill();
        } else output += data;
      });
      child.on("close", (code) => {
        stop.removeEventListener("abort", kill);
        if (stop.aborted || overflow || code !== 0)
          reject(Error("Isolated memory run interrupted"));
        else resolve(output);
      });
      child.stdin.on("error", () => {}).end(prompt);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Run the installed binary against a synthetic Responses stream. No login,
// remote network, user content or real workspace is available during qualification.
export async function probeCodex(
  command: string,
  signal: AbortSignal,
  model = "gpt-5.4",
) {
  const token = randomUUID();
  let seen = false,
    valid = true;
  const server = createServer(async (req, res) => {
    if (req.url !== "/" + token + "/responses" || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    try {
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 1048576) throw Error();
      }
      const input = JSON.parse(raw);
      // message_user is the CLI's local question UI. Noninteractive exec
      // has no UI, and an attempted interaction invalidates the whole job.
      if (
        seen ||
        !Array.isArray(input.tools) ||
        input.tools.some((t: { name?: string }) => t.name !== "message_user")
      )
        throw Error();
      seen = true;
      const item = {
        type: "message",
        id: "msg_1",
        role: "assistant",
        content: [{ type: "output_text", text: '{"proposals":[]}' }],
        status: "completed",
      };
      const response = {
        id: "resp_1",
        object: "response",
        status: "completed",
        model: input.model,
        output: [item],
        usage: {
          input_tokens: 20,
          input_tokens_details: { cached_tokens: 12 },
          output_tokens: 4,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 24,
        },
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const evt of [
        {
          type: "response.created",
          response: { ...response, status: "in_progress", output: [] },
        },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...item, content: [], status: "in_progress" },
        },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      ])
        res.write(
          "event: " + evt.type + "\ndata: " + JSON.stringify(evt) + "\n\n",
        );
      res.end();
    } catch {
      valid = false;
      res.writeHead(400).end();
    }
  });
  try {
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") return false;
    const result = parseStream(
      await isolated(
        {
          command,
          signal,
          model,
          auth: Buffer.alloc(0),
          prompt: "Return an empty proposals array.",
        },
        { port: address.port, token },
      ),
    );
    return (
      seen &&
      valid &&
      result.usage.cached_input_tokens === 12 &&
      JSON.stringify(result.value) === '{"proposals":[]}'
    );
  } catch {
    return false;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
export async function runIsolatedCodex(options: Options) {
  const output = await isolated(options);
  try {
    return parseStream(output);
  } catch {
    throw Error("Invalid isolated memory response");
  }
}
