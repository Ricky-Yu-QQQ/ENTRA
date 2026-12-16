import { pendingAfterMs } from "../bot-receipts.js";
import { botDeliveryTimeoutMs } from "@entra/core";

// A single ES module for Cloudflare's multipart upload. No build tools are needed on the user's machine.
export const workerSource = String.raw`
const routes = {
  "/mcp": ["POST", "GET"],
  "/register": ["POST"], "/authorize": ["GET", "POST"], "/token": ["POST"],
  "/.well-known/oauth-protected-resource": ["GET"],
  "/.well-known/oauth-protected-resource/mcp": ["GET"],
  "/.well-known/oauth-authorization-server": ["GET"],
};
const fail = status => new Response(null, { status, headers: { "cache-control": "no-store" } });
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/_entra/connect") {
      if (!/^[a-f0-9]{16}$/.test(request.headers.get("x-entra-node") ?? "") ||
          !env.LINK_KEY || request.headers.get("Authorization") !== "Bearer " + env.LINK_KEY ||
          request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return fail(403);
    } else if (!routes[pathname]?.includes(request.method)) return fail(404);
    return env.LINK.get(env.LINK.idFromName("home")).fetch(request);
  }
};

export class PersonalLink {
  pending = new Map();
  constructor(ctx) {
    this.ctx = ctx;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }
  async fetch(request) {
    const started = Date.now();
    const url = new URL(request.url);
    const sockets = this.ctx.getWebSockets().filter(ws => ws.readyState === 1);
    // Only encrypted connection state and opaque Bot routing IDs are durable.
    let state = this.ctx.storage.kv.get("state") ?? { version: 0, box: null };
    if (url.pathname === "/_entra/connect") {
      const [client, server] = Object.values(new WebSocketPair());
      const node = request.headers.get("x-entra-node");
      const epoch = request.headers.get("x-entra-epoch");
      const prior = this.ctx.storage.kv.get("epoch");
      if (!/^\d{16}-[a-f0-9]{64}$/.test(epoch) || prior && epoch < prior) return fail(403);
      if (epoch !== prior) {
        this.ctx.storage.kv.put("epoch", epoch);
        state = { version: state.version + 1, box: null };
        this.ctx.storage.kv.put("state", state);
        for (const ws of sockets.splice(0)) {
          this.drop(ws);
          ws.close(1000, "configuration changed");
        }
      }
      const socket = sockets.find(ws => this.ctx.getTags(ws)[0] === node);
      if (socket) {
        this.drop(socket);
        socket.close(1000, "reconnected");
      }
      this.ctx.acceptWebSocket(server, request.headers.get("x-entra-reserve")==="1" ? [node,"reserve"] : [node]);
      server.send(JSON.stringify({ state }));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (!sockets.length) return fail(503);
    if (url.search.length > 8192) return fail(414);
    const headers = {};
    for (const key of ["content-type", "authorization", "origin", "accept", "mcp-protocol-version"]) {
      const value = request.headers.get(key);
      if (value?.length > 8192) return fail(431);
      if (value) headers[key] = value;
    }
    let body = "";
    if (request.body) {
      const decoder = new TextDecoder();
      let bytes = 0;
      for await (const chunk of request.body) {
        if ((bytes += chunk.length) > 65536) return fail(413);
        body += decoder.decode(chunk, { stream: true });
      }
      body += decoder.decode();
    }
    if (this.pending.size >= 32) return fail(429);
    const id = crypto.randomUUID();
    let messageId, botCall, receiptProbe;
    let socket = sockets[0];
    if (url.pathname === "/mcp") {
      try {
        const rpc = JSON.parse(body);
        if (rpc.method === "tools/call" && typeof rpc.params?.arguments?.messageId === "string" &&
            /^[a-f0-9-]{36}$/i.test(rpc.params.arguments.messageId)) messageId = rpc.params.arguments.messageId;
        const tool = rpc.method === "tools/call" && rpc.params?.name;
        const botId = messageId ? this.ctx.storage.kv.get("bot:"+messageId)
          : ["entra_send_message","entra_get_presence","entra_watch_presence","entra_unwatch_presence"].includes(tool)
          ? rpc.params?.arguments?.botId : null;
        if (typeof botId === "string" && /^[a-f0-9]{16}\.[a-f0-9]{32}\.[a-f0-9]{32}$/.test(botId)) {
          const owner = sockets.find(ws => this.ctx.getTags(ws)[0] === botId.slice(0,16));
          if (owner) {
            socket = owner;
            if (["entra_reply","entra_reply_files","entra_reply_text_file","entra_send_message"].includes(tool) &&
                (typeof rpc.id==="number" || typeof rpc.id==="string") && headers.authorization && !headers.origin) {
              botCall = { rpcId:rpc.id, requestId:messageId || rpc.params.arguments.requestId, botId, deadline:Date.now()+${botDeliveryTimeoutMs} };
            }
          }
          else if (messageId || tool === "entra_send_message") {
            // Authenticate on a live bridge without forwarding any private payload.
            body = JSON.stringify({jsonrpc:"2.0",id:rpc.id,method:"tools/call",params:{name:"entra_get_presence",arguments:{botId}}});
          }
          messageId = undefined;
        }
        if(tool==="entra_get_delivery" && typeof rpc.params?.arguments?.deliveryId==="string" && /^[a-f0-9-]{36}$/i.test(rpc.params.arguments.deliveryId)){
          receiptProbe=true;
          messageId=rpc.params.arguments.deliveryId;
        }
      } catch {}
    } else if (request.method === "POST" && (url.pathname === "/authorize" || url.pathname === "/token")) {
      const form = new URLSearchParams(body);
      const target = (url.pathname === "/authorize" ? form.get("pin") : form.get("code"))?.split(".")[0];
      if (target) socket = sockets.find(ws => this.ctx.getTags(ws)[0] === target) ?? socket;
    }
    return new Promise(resolve => {
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(job.grace);
        clearTimeout(job.registration);
        this.pending.delete(id);
      };
      const timing = { dispatchMs: Date.now()-started };
      const signal = fields => {
        try {
          if(job.host?.readyState===1) {
            job.host.send(JSON.stringify({id,...fields,timing}));
            return true;
          }
        } catch {}
        return false;
      };
      const finish = (response, outcome="offline") => {
        if (!this.pending.has(id)) return;
        if (job.legacy && job.registering) {
          job.deferred={response,outcome};
          return;
        }
        cleanup();
        timing.finalMs=Date.now()-started;
        if (job.exposed) signal({settle:outcome});
        else {
          if (!job.legacy) signal({expose:false});
          resolve(response);
        }
      };
      const timer=setTimeout(()=>finish(fail(504),"timeout"),botCall ? ${botDeliveryTimeoutMs} : 27000);
      const frame = JSON.stringify({ id, path: url.pathname + url.search, method: request.method, headers, body,
        ...(botCall && {deadline:botCall.deadline}) });
      const job = { socket: messageId ? null : socket, finish, frame, waiting: new Set(sockets), backups: new Set() };
      this.pending.set(id, job);
      if (botCall) {
        // Reserve metadata in parallel. Older bridges can only create live receipts.
        const host = sockets.find(ws=>ws!==socket && this.ctx.getTags(ws).includes("reserve"))
          || (this.ctx.getTags(socket).includes("reserve") ? socket : sockets.find(ws=>ws!==socket) || socket);
        job.host=host;
        job.timing=timing;
        job.legacy=!this.ctx.getTags(host).includes("reserve");
        const respond = () => {
          if (timing.cutoffMs===undefined || job.registering || job.exposed) return;
          if (!job.receipt) {
            if(job.deferred) return finish(job.deferred.response,job.deferred.outcome);
            return finish(fail(503));
          }
          timing.pendingMs=Date.now()-started;
          if (!job.legacy && !signal({expose:true})) return finish(fail(503));
          job.exposed=true;
          const receipt={...job.receipt,timing};
          const result={structuredContent:receipt,content:[{type:"text",text:JSON.stringify(receipt)}]};
          resolve(Response.json({jsonrpc:"2.0",id:botCall.rpcId,result},{headers:{"cache-control":"no-store"}}));
          job.frame=null;
          if(job.deferred) finish(job.deferred.response,job.deferred.outcome);
        };
        const register = () => {
          const sent=Date.now();
          job.registering=host;
          job.registration=setTimeout(()=>job.register(null),8000);
          job.register=(receipt,hostMs)=>{
            clearTimeout(job.registration);
            job.registering=null;
            timing.registrationMs=Date.now()-sent;
            if(Number.isFinite(hostMs)) timing.registrationHostMs=hostMs;
            job.receipt=receipt;
            respond();
          };
          try {
            host.send(JSON.stringify({id,registerDelivery:true,provisional:!job.legacy,authorization:headers.authorization,
              requestId:botCall.requestId,botId:botCall.botId,deadline:botCall.deadline}));
          } catch { job.register(null); }
        };
        job.grace=setTimeout(()=>{
          timing.cutoffMs=Date.now()-started;
          if (job.legacy) register();
          else respond();
        },Math.max(0,${pendingAfterMs}-timing.dispatchMs));
        if (!job.legacy) register();
      }
      try {
        if (messageId) {
          for (const ws of sockets) ws.send(JSON.stringify({ id, probe: messageId, replicas: true, receiptProbe }));
        } else socket.send(frame);
      } catch { finish(fail(503)); }
    });
  }
  webSocketMessage(socket, message) {
    if (socket.readyState !== 1 || typeof message !== "string") return;
    const packet=JSON.parse(message);
    const { id, status, headers, body, owns, backup, box, version, messageId, botId } = packet;
    if (typeof messageId === "string" && /^[a-f0-9-]{36}$/i.test(messageId) && typeof botId === "string" &&
        /^[a-f0-9]{16}\.[a-f0-9]{32}\.[a-f0-9]{32}$/.test(botId) && this.ctx.getTags(socket)[0] === botId.slice(0,16)) {
      this.ctx.storage.kv.put("bot:"+messageId, botId);
      return;
    }
    if (typeof box === "string" && box.length < 32768) {
      const current = this.ctx.storage.kv.get("state")?.version ?? 0;
      if (current !== version) return socket.close(1000, "resync");
      const state = { version: version + 1, box };
      this.ctx.storage.kv.put("state", state);
      for (const ws of this.ctx.getWebSockets()) {
        if (ws !== socket && ws.readyState === 1) ws.send(JSON.stringify({ state }));
      }
      return;
    }
    const job = this.pending.get(id);
    if ("receipt" in packet) {
      if(job?.registering===socket) job.register(packet.receipt,packet.registrationHostMs);
      return;
    }
    if (job && !job.socket && job.waiting.delete(socket)) {
      if (owns === true && !backup) return this.route(job, socket);
      if (owns === true) job.backups.add(socket);
      if (!job.waiting.size) this.route(job);
      else if (job.backups.size && !job.grace) job.grace = setTimeout(() => this.route(job), 750);
      return;
    }
    if (job?.socket !== socket) return;
    let outcome="rejected";
    if(job.timing){
      if(Number.isFinite(packet.deliveryHostMs)) job.timing.deliveryHostMs=packet.deliveryHostMs;
      try {
        const rpc=JSON.parse(body);
        const value=rpc.result?.structuredContent?.status ?? rpc.error?.data?.status;
        if(["delivered","duplicate","offline","timeout","cancelled","rejected"].includes(value)) outcome=value;
      } catch {}
    }
    job.finish(new Response(body || null, { status, headers: { ...headers, "cache-control": "no-store" } }),outcome);
  }
  route(job, primary) {
    if (job.socket) return;
    const socket = primary || this.ctx.getWebSockets().find(ws => ws.readyState === 1 && job.backups.has(ws));
    if (!socket) return job.finish(fail(503));
    job.socket = socket;
    clearTimeout(job.grace);
    try { socket.send(job.frame); } catch { job.finish(fail(503)); }
  }
  drop(socket) {
    for (const job of this.pending.values()) {
      job.waiting.delete(socket);
      job.backups.delete(socket);
      if (job.socket === socket) job.finish(fail(503));
      else if (!job.socket && !job.waiting.size) this.route(job);
    }
  }
  webSocketClose(socket) { this.drop(socket); }
  webSocketError(socket) { this.drop(socket); }
}
`;
