import { createHash } from "node:crypto";
import { maxChatAttachmentBytes, ChannelMessageSchema, ChannelSchema, parseWorkspaceItemId, type Channel, type ChannelMessage } from "@entra/contracts";
import { ServiceError, type RunArtifacts, type ChannelService, type ConversationService } from "@entra/core";
import type { EntraDatabase } from "@entra/storage";
import { z } from "zod";
import type { WorkspaceHosts } from "./workspace-hosts.js";

const checksum=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
const transfer = z.object({
  workspace: z.string().max(128),
  address: z.string().max(193),
  members: z.array(z.string().max(193)).min(1).max(32),
  messages: z.array(ChannelMessageSchema.extend({
    id: z.string().uuid(), content: z.string().max(16000), files:z.array(z.object({bytes:z.string().max(5592408),hash:z.string().length(64)})).max(8),
    createdAt: z.string().datetime(), runId: z.null(),
  })).min(1).max(8),
}).strict();
const roster = (ids: string[]) => JSON.stringify([...ids].sort());
type Send = Parameters<ChannelService["send"]>[1];

// A public address stays stable across replicas. Local channel IDs, task IDs,
// native sessions and delivery queues never cross the replication boundary.
export class ChannelCopies {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private reading=false;
  private retry = new Map<string, number>();
  constructor(
    private db: EntraDatabase,
    private hosts: WorkspaceHosts,
    private rooms: ChannelService,
    private conversations: ConversationService,
    private files:RunArtifacts,
    private translate: (value: unknown, from: string, to: string, parent?: string) => unknown,
  ) {
    this.timer = setInterval(() => {void this.flush();void this.catchUp();}, 1000).unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  remember(channel: Channel, messages?: ChannelMessage[]) {
    const directory = this.hosts.connectorDirectory();
    const peer = parseWorkspaceItemId(channel.id);
    if (!peer || !directory.peers.some(p => p.id === peer.hostId)) return;
    this.db.sqlite.prepare(`
      INSERT INTO channel_copies(workspace,address,definition) VALUES(?,?,?)
      ON CONFLICT(workspace,address) DO UPDATE SET definition=excluded.definition
      WHERE definition<>excluded.definition
    `).run(directory.workspace,channel.id,JSON.stringify(channel));
    if(!channel.archivedAt){
      this.db.sqlite.prepare(`INSERT INTO channel_history_cursor(workspace,address,version) VALUES(?,?,?)
        ON CONFLICT(workspace,address) DO UPDATE SET version=excluded.version,complete=0,before_seq=NULL,next_try=0
        WHERE version<>excluded.version AND complete=1`).run(directory.workspace,channel.id,channel.updatedAt);
      if(messages)this.cachePage(directory.workspace,channel.id,messages);
    }
  }

  private cachePage(workspace:string,address:string,rows:ChannelMessage[]){
    const store=this.db.sqlite.prepare("INSERT OR IGNORE INTO channel_history VALUES(?,?,?,?)");
    for(const row of rows){
      if(row.channelId!==address)throw new ServiceError(409,"Unrelated history");
      store.run(workspace,address,row.seq,JSON.stringify(row));
    }
  }

  private history(workspace:string,address:string){
    return this.db.sqlite.prepare("SELECT body FROM channel_history WHERE workspace=? AND address=? ORDER BY seq")
      .all(workspace,address).map(row=>ChannelMessageSchema.parse(JSON.parse(String(row.body))));
  }

  // One bounded page per tick. Backfill never schedules work or increments a Bot's read cursor.
  private async catchUp(){
    if(this.reading || !this.timer)return;
    this.reading=true;
    try{
      const {workspace,peers}=this.hosts.connectorDirectory();
      const row=this.db.sqlite.prepare(`SELECT h.* FROM channel_history_cursor h JOIN channel_copies c USING(workspace,address)
        WHERE workspace=? AND complete=0 AND next_try<=? AND json_extract(c.definition,'$.archivedAt') IS NULL
        ORDER BY next_try LIMIT 1`).get(workspace,Date.now());
      if(!row)return;
      const address=String(row.address);
      const peer=parseWorkspaceItemId(address)!;
      this.db.sqlite.prepare("UPDATE channel_history_cursor SET next_try=? WHERE workspace=? AND address=?")
        .run(Date.now()+5000,workspace,address);
      if(!peers.some(p=>p.online && p.id===peer.hostId))return;
      const raw=await this.hosts.relay(peer.hostId,{method:"GET",admin:false,
        resource:"channels/"+peer.id+(row.before_seq?"?before="+row.before_seq:"")});
      if(!this.timer || !this.db.sqlite.isOpen)return;
      const current=this.hosts.connectorDirectory();
      if(current.workspace!==workspace || !current.peers.some(p=>p.id===peer.hostId))return;
      const page=z.object({channel:ChannelSchema,messages:z.array(ChannelMessageSchema).max(100),nextBefore:z.number().int().positive().nullable()})
        .parse(this.translate(raw,peer.hostId,this.hosts.id));
      if(page.channel.id!==address || page.channel.archivedAt)return;
      this.db.transaction(()=>{
        this.cachePage(workspace,address,page.messages);
        this.db.sqlite.prepare(`UPDATE channel_history_cursor SET before_seq=?,complete=?,next_try=?,version=?
          WHERE workspace=? AND address=?`).run(page.nextBefore,Number(page.nextBefore===null),Date.now(),row.before_seq?row.version:page.channel.updatedAt,workspace,address);
      });
    }catch{
      // Keep the cursor at the last committed page on disconnect or a malformed reply.
    }finally{this.reading=false;}
  }

  // A lost RPC reply must not move a retry to a second execution queue.
  route(address: string, requestId: string | undefined, offline: boolean) {
    if (!requestId) return offline;
    const key = [this.hosts.connectorDirectory().workspace, address, requestId];
    this.db.sqlite.prepare("INSERT OR IGNORE INTO channel_send_routes VALUES(?,?,?,?)").run(...key, Number(offline));
    return this.db.sqlite.prepare(
      "SELECT local FROM channel_send_routes WHERE workspace=? AND address=? AND request=?",
    ).get(...key)?.local === 1;
  }

  unavailable(ids: string[], latest: Record<string,string>, visible: Record<string,string>) {
    if (!ids.length) return [];
    return this.db.sqlite.prepare("SELECT address,definition,local FROM channel_copies WHERE workspace=?")
      .all(this.hosts.connectorDirectory().workspace).flatMap(row => {
        if (!ids.includes(parseWorkspaceItemId(row.address)?.hostId ?? "")) return [];
        const channel = ChannelSchema.parse(JSON.parse(String(row.definition)));
        if (row.local && latest[String(row.local)] !== undefined) visible[channel.id] = latest[String(row.local)];
        const updated = row.local && this.db.getChannel(String(row.local))?.updatedAt;
        if (updated && String(updated) > channel.updatedAt) channel.updatedAt = String(updated);
        return [channel];
      });
  }

  private open(address: string) {
    const directory = this.hosts.connectorDirectory();
    const peer = parseWorkspaceItemId(address);
    if (!peer || !directory.peers.some(p => p.id === peer.hostId)) throw new ServiceError(403, "Workspace peer unavailable");
    const row = this.db.sqlite.prepare("SELECT * FROM channel_copies WHERE workspace=? AND address=?")
      .get(directory.workspace, address);
    if (!row) throw new ServiceError(503, "Channel has not synced yet");
    const channel = ChannelSchema.parse(JSON.parse(String(row.definition)));
    if (channel.archivedAt) throw new ServiceError(409, "Archived channel");
    if (row.local) {
      const copy = this.db.getChannel(String(row.local));
      if (!copy || roster(copy.memberIds) !== roster(channel.memberIds))
        throw new ServiceError(409, "Channel membership changed");
      const page = this.history(directory.workspace,address);
      if (page.some(m=>!this.db.getChannelMessage(m.id)))
        this.rooms.importTranscript(copy.id, page, true);
      return copy;
    }
    return this.db.transaction(() => {
      this.rooms.rememberPeers(this.hosts.cachedChannelMembers(channel.memberIds));
      const copy = this.rooms.create(channel, this.conversations);
      this.db.sqlite.prepare("UPDATE channel_copies SET local=? WHERE workspace=? AND address=?")
        .run(copy.id, directory.workspace, address);
      this.rooms.importTranscript(copy.id,this.history(directory.workspace,address),true);
      return copy;
    });
  }

  async local(address: string, suffix: string, input?: Send, body?: unknown) {
    const copy = this.open(address);
    if (suffix === "/stop") return this.rooms.cancel(copy.id);
    if (suffix === "/continue") {
      const input = z.object({ root: z.string().uuid().optional() }).parse(body ?? {});
      return this.rooms.continueDiscussion(copy.id, input.root);
    }
    if (suffix === "/retry") {
      const retry = z.object({ agentId: z.string(), prompt: z.string().uuid() }).parse(body);
      return this.rooms.retryMember(copy.id, retry.prompt, retry.agentId);
    }
    if (input) {
      const result = this.rooms.send(copy.id, input);
      void this.flush();
      return { ...result, message: { ...result.message, channelId: address } };
    }
    const view = this.rooms.read(copy.id, suffix ? Number(suffix.slice("?before=".length)) : undefined);
    return { ...view, replica: true, channel: { ...view.channel, id: address }, messages: view.messages.map(m => ({ ...m, channelId: address })) };
  }

  receive(origin: string, data: unknown) {
    const batch = transfer.parse(data);
    const directory = this.hosts.connectorDirectory();
    if (directory.workspace !== batch.workspace || !directory.peers.some(p => p.id === origin))
      throw new ServiceError(403, "Unknown workspace sender");
    const channel = parseWorkspaceItemId(batch.address) ? this.open(batch.address) :
      this.rooms.list().find(c => c.id === batch.address);
    if (batch.messages.some(m => m.channelId !== batch.address)) throw new ServiceError(409, "Wrong channel address");
    if (!channel || channel.archivedAt || roster(channel.memberIds) !== roster(batch.members))
      throw new ServiceError(409, "Channel membership changed");
    this.db.transaction(()=>{
      const rows=batch.messages.map(({files,...row})=>{
        if(files.length!==row.artifacts.length)throw new ServiceError(409,"Incomplete attachment manifest");
        if(this.db.getChannelMessage(row.id))return row;
        const artifacts=row.artifacts.map((asset,i)=>{
          const content=Buffer.from(files[i].bytes,"base64");
          if(content.length!==asset.sizeBytes || checksum(content)!==files[i].hash)
            throw new ServiceError(422,"Invalid replicated attachment");
          return this.files.importArtifact(asset.name,asset.kind,content,asset.mimeType,maxChatAttachmentBytes);
        });
        return {...row,artifacts};
      });
      this.rooms.importTranscript(channel.id,rows);
    });
    return true;
  }

  private async flush() {
    if (!this.timer || this.busy) return;
    this.busy = true;
    try {
      if (!this.db.sqlite.prepare("SELECT 1 FROM channel_copy_log LIMIT 1").get()) return;
      const { workspace, peers } = this.hosts.connectorDirectory();
      const copies = this.db.sqlite.prepare(`
        SELECT address,local FROM channel_copies WHERE workspace=? AND EXISTS
          (SELECT 1 FROM channel_copy_log WHERE local=channel_copies.local)
      `).all(workspace);
      for (const { address, local } of copies) {
        if (!this.timer || this.hosts.connectorDirectory().workspace !== workspace) return;
        const home = parseWorkspaceItemId(address)?.hostId;
        if (!peers.some(p => p.id === home)) continue;
        const room = this.db.getChannel(String(local));
        if (!room) continue;
        const targets = new Set([home, ...room.memberIds.map(id => parseWorkspaceItemId(id)?.hostId)]);
        await Promise.allSettled(peers.filter(p => p.online && targets.has(p.id)).map(async ({id}) => {
          const key = local + "/" + id;
          if ((this.retry.get(key) ?? 0) > Date.now()) return;
          const rows = this.db.sqlite.prepare(`
            SELECT message,position FROM channel_copy_log WHERE local=? AND position>coalesce(
              (SELECT position FROM channel_copy_ack WHERE local=? AND peer=?),0)
            ORDER BY position LIMIT 8
          `).all(local, local, id);
          if (!rows.length) return;
          const messages=[];
          for(const r of rows){
            const message=this.db.getChannelMessage(String(r.message))!;
            if(messages.length && message.artifacts.length)break;
            const files=message.artifacts.map(a=>{
              const bytes=this.files.read(a.id).content;
              return {bytes:bytes.toString("base64"),hash:checksum(bytes)};
            });
            messages.push({...message,files,runId:null,channelId:address});
            if(files.length)break;
          }
          const view = this.translate({channelId:address,memberIds:room.memberIds,messages},this.hosts.id,id) as
            {channelId:string;memberIds:string[];messages:unknown};
          this.retry.set(key, Date.now() + 5000);
          const ack = await this.hosts.call(id, "channel_sync", {
            workspace, address:view.channelId, members:view.memberIds, messages:view.messages,
          });
          if (ack === true && this.timer && this.hosts.connectorDirectory().workspace === workspace) {
            this.retry.delete(key);
            this.db.sqlite.prepare("INSERT OR REPLACE INTO channel_copy_ack VALUES(?,?,?)")
              .run(local, id, rows[messages.length-1].position);
          }
        }));
      }
    } finally { this.busy = false; }
  }
}
