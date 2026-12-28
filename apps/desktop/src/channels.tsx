import { createChatScroll } from "./chat-scroll";
import type { TaskActivity } from "./task-activity";
import { TaskRow } from "./task-row";
import { parseWorkspaceItemId, workspaceItemId, channelAudience, filterOpenRecipients, type AssistantInteraction, type Recipient } from "@entra/contracts";
import { connectorPreview } from "./approval-preview";
import { ApprovalCard } from "./approval-card";
import { ChannelCostHint, costAcknowledged } from "./channel-editor";
import { continueOrderedList, trackDraftDeletions } from "./chat-editor";
import { For, Show, createEffect, createMemo, createResource, createSignal, on, onCleanup } from "solid-js";
import { render } from "solid-js/web";
import { createStore, reconcile } from "solid-js/store";
import { ArtifactTile, DraftAttachment } from "./artifact-preview";
import { RightPane, usePreview } from "./preview";
import { DotConnection, DotReceipt } from "./dot-activity";
import { encodeAttachment } from "./workspace";
import type { ArtifactRef, Channel, ChannelDiscussionState, ChannelMessage, ReplyTarget } from "@entra/contracts";
import { api, ApiError, linuxNative } from "./api";
import { botColor } from "./avatar";
import { ChannelDetails, channelDetailsId } from "./channel-details";
import { ChannelAvatar } from "./channel-editor";
import { ArrowUp, ChevronRight, Plus, Square } from "./icons";
import { Markdown } from "./markdown";
import { MessageActions, ReplyPreview, UnreadMarker } from "./message-actions";
import { jumpToMessage } from "./message-marks";
import { language, stamp, t } from "./preferences";
import { attachmentSummary } from "./reply-preview";
import { inlineDraft } from "./bot-mentions";
import { Avatar, fitChatEditor } from "./ui";
import type { Workspace } from "./workspace";

type ChannelRun = { conversationId: string; requestId: string; durationMs: number | null };
type ChannelTaskActivity = TaskActivity & {
  id: string; agentId: string; createdAt: string; taskId: string; taskTitle: string; workspaceId?: string;
};
type ChannelSnapshot = {
  replica?: boolean;
  pending?: number;
  discussion?: ChannelDiscussionState;
  stats?: Record<string,{ started:number; replies:number; tokens:number|null; partial:boolean }>;
  taskActivities?: ChannelTaskActivity[];
  channel: Channel;
  messages: ChannelMessage[];
  replyTargets?: Record<string, ReplyTarget>;
  members: { agentId: string; threadId: string; name?: string }[];
  approvalRefs?: { id: string; prompt: string; seq: number; expired: number; agentId: string; status: "pending" | "approved" | "rejected" }[];
  failed?: {prompt:string;agentId:string;attempts:number}[];
  retryStates?: {prompt:string;agentId:string;state:string}[];
  nextBefore: number | null;
  runs?: Record<string, ChannelRun>;
};

const enc = encodeURIComponent;

function sourceMessageId(message: ChannelMessage) {
  const source = parseWorkspaceItemId(message.authorAgentId ?? "");
  return source ? workspaceItemId(source.hostId, message.id) : message.id;
}

function discussionPauseText(d: ChannelDiscussionState) {
  if (d.pausedReason === "limit_reached") {
    return t(
      `自由讨论已达上限（${d.used}/${d.effectiveLimit}），已暂停自动续聊`,
      `Free discussion limit reached (${d.used}/${d.effectiveLimit}). Automatic replies paused.`,
    );
  }
  if (d.pausedReason === "loop_detected") {
    const count = d.effectiveLimit !== null ? `${d.used}/${d.effectiveLimit}` : t(`${d.used} 条`, `${d.used} replies`);
    return t(
      `检测到重复互相点名，已暂停自动续聊（${count}）`,
      `Repeated mutual mentions detected (${count}). Automatic replies paused.`,
    );
  }
  return t("已手动停止本轮讨论，发送新消息可开始下一轮", "Discussion stopped. Send a new message to start a new round.");
}

export function ChannelsPage(p: {
  w: Workspace;
  active: boolean;
  reading: boolean;
  notice?: { messageId: string; seq: number };
  recordId?: string;
  index?: Channel[];
  create(): void;
  changed(channel: Channel): void;
}) {
  const id = () => p.recordId ?? "";
  const recent = new Map<string, ChannelSnapshot>();
  const [snapshot, { refetch: refetchDetail }] = createResource(
    () => id() ? { id: id(), revision: p.w.revision(), approvals: p.w.approvals() } : undefined,
    async ({ id }) => {
      try {
        const room = await api<ChannelSnapshot>(`channels/${enc(id)}`);
        return { id, room, offline: false };
      } catch (error) {
        if (error instanceof ApiError && [502, 503, 504].includes(error.status))
          return { id, room: recent.get(id), offline: true };
        recent.delete(id);
        if (id === p.recordId && !(error instanceof ApiError && [403, 404].includes(error.status))) p.w.report(error);
      }
    },
  );
  const visibleRooms = createMemo(() => p.index && new Set(p.index.map(channel => channel.id)));
  // Only the winning resource request may populate the cache. In particular,
  // a late response after removal must not restore access to a stale room.
  createEffect(() => {
    const visible = visibleRooms();
    if (!visible) return;
    for (const key of recent.keys()) if (!visible.has(key)) recent.delete(key);
    const result = snapshot.latest;
    if (!result?.room || result.offline || !visible.has(result.id)) return;
    recent.delete(result.id);
    if (recent.size >= 16) recent.delete(recent.keys().next().value!);
    recent.set(result.id, result.room);
  });
  const listed = () => visibleRooms()?.has(id());
  const offline = () => listed() !== false && snapshot.latest?.id === id() && snapshot.latest.offline;
  const detail = () => {
    const result = snapshot.latest;
    if (!result || result.id !== id()) return;
    if ((result.offline || result.id.includes("~")) && !listed()) return;
    return result.room;
  };
  createEffect(() => {
    if (!p.active || !offline() || snapshot.loading || p.w.hostFor(id())?.online === false) return;
    const timer = window.setTimeout(() => void refetchDetail(), 10000);
    onCleanup(() => clearTimeout(timer));
  });
  const retry = () => <button type="button" class="compact" disabled={snapshot.loading}
    onClick={() => void refetchDetail()}>{t("重试", "Retry")}</button>;
  const approvalIds = () => detail()?.approvalRefs?.filter(a => a.status === "pending").map(a => a.id) ?? [];
  const [detailsOpen, setDetailsOpen] = createSignal(false);
  const [focusLimit, setFocusLimit] = createSignal(0);
  const [continueBusy, setContinueBusy] = createSignal(false);
  const [stopBusy, setStopBusy] = createSignal(false);
  const [drafts, setDrafts] = createSignal<Record<string, string>>({});
  const fileKey = () => "channel:" + id();
  const files = () => p.w.filesForDraft(fileKey());
  const preview = usePreview();
  const needsAck = () => roster().length > 1 && !costAcknowledged();
  function focusComposer() {
    requestAnimationFrame(() => {
      if (p.active) transcript?.parentElement?.querySelector<HTMLElement>(
        ".channel-compose textarea:not([hidden]), .channel-compose .inline-draft:not([hidden])")?.focus({preventScroll:true});
    });
  }
  let picker!: HTMLInputElement;
  function attach(items: File[]) {
    try { for (const file of items) p.w.addAttachment(file, fileKey()); }
    catch (error) { p.w.report(error); }
  }
  const [reply, setReply] = createSignal<ChannelMessage>();
  const [sendBusy, setSendBusy] = createSignal(false);
  // A failed HTTP response may follow a successful commit. Only a retry of the
  // same draft, quote, audience and files can reuse this channel request ID.
  const attempts = new Map<string, { requestId: string; payload: string; files: File[] }>();
  const [uncertain, setUncertain] = createSignal<string>();
  const [older, setOlder] = createSignal<ChannelMessage[]>([]);
  const [olderRuns, setOlderRuns] = createSignal<Record<string, ChannelRun>>({});
  const [olderReplyTargets, setOlderReplyTargets] = createSignal<Record<string, ReplyTarget>>({});
  const [olderCursor, setOlderCursor] = createSignal<number | null>();
  const [olderError, setOlderError] = createSignal("");
  const [loadingOlder, setLoadingOlder] = createSignal(false);
  const unread = () => p.w.messageMarks.unread(id());
  let transcript: HTMLDivElement | undefined, detailsTrigger: HTMLButtonElement | undefined;
  const scrolling = createChatScroll(() => transcript, () => p.active);
  function agent(agentId: string | null) {
    return p.w.agents().find((one) => one.id === agentId);
  }
  const memberName = (key: string | null) => agent(key)?.name
    ?? detail()?.members.find(member => member.agentId === key)?.name;
  const roster = () => (detail()?.channel.memberIds ?? []).map(id => ({id,name:memberName(id) ?? id}));
  const storageKey = (channel: string) => "entra.channelDraft." + channel;
  function writeDraft(value: string, channel = id()) {
    if (value !== drafts()[channel]) {
      attempts.delete(channel);
      if (uncertain() === channel) setUncertain(undefined);
    }
    setDrafts(rows => ({...rows, [channel]: value}));
    try {
      if (value) sessionStorage.setItem(storageKey(channel), value);
      else sessionStorage.removeItem(storageKey(channel));
    } catch { /* Storage can be unavailable in a private webview. */ }
  }
  // Explicit picks stay bound to IDs even if a name changes or is duplicated.
  const token = (key: string) => "\uE000" + key + "\uE001";
  const tokenPattern = /\uE000([^\uE000\uE001]+)\uE001/gu;
  const current = () => drafts()[id()] ?? "";
  const body = () => current().replace(tokenPattern, " ");
  const picked = () => Array.from(current().matchAll(tokenPattern), hit => hit[1]);
  const memberColor = (key: string) => key === "*" ? "var(--broadcast-blue)" : botColor(agent(key) ?? { id: key });
  const mentionName = (member: Recipient) => member.id === "*" ? "@" + member.name : member.name;
  function parts(text: string) {
    const result: {text: string; chip?: () => HTMLElement}[] = [];
    let start = 0;
    for (const hit of text.matchAll(tokenPattern)) {
      const key = hit[1];
      result.push({text:text.slice(start, hit.index)}, {text:hit[0],chip:() =>
        <span class="message-bot-mention channel-tag" data-source={hit[0]} style={{"--tag":memberColor(key)}} contenteditable="false"
          title={key === "*" ? everyone().name : key} onMouseDown={e=>e.preventDefault()}
          onClick={()=>{sync(); const start=hit.index; if(!editor.value.startsWith(hit[0],start))return; editor.setRangeText("",start,start+hit[0].length,"end"); writeDraft(editor.value);}}>
          <Show when={key!=="*"}>
            <Avatar agent={agent(key) ?? {id:key}} size="tiny" /></Show>
          {key==="*" ? "@"+everyone().name : memberName(key) ?? t("已离群","Removed")}
        </span> as HTMLElement});
      start=hit.index+hit[0].length;
    }
    result.push({text:text.slice(start)});
    return result;
  }
  const [search, setSearch] = createSignal<{start:number; end:number; query:string}>();
  const [focus, setFocus] = createSignal(0);
  const everyone = () => ({id:"*", name:t("所有人","Everyone")});
  const candidates = createMemo(() =>
    [everyone(), ...roster()].filter(m => m.name.toLowerCase().includes(search()?.query ?? "")));
  const selecting = () => !!search() && candidates().length > 0;
  const recipientPreview = () => {
    const raw = channelAudience(roster(), body());
    if (!picked().length || raw.invalid) return raw;
    if (picked().some(key=>key!=="*" && !roster().some(m=>m.id===key))) return {...raw,invalid:true,targets:[]};
    if (picked().includes("*")) return channelAudience(roster(),"",{broadcast:true});
    return channelAudience(roster(),"",{targetAgentIds:[...picked(),...raw.kind === "direct" ? raw.targets.map(m=>m.id) : []]});
  };
  let editor: HTMLTextAreaElement;
  let sync = () => {};
  function choose(member: Recipient) {
    const range = search();
    if (!range) return;
    editor.setRangeText(token(member.id),range.start,range.end,"end");
    setSearch(undefined);
    writeDraft(editor.value);
  }
  function updateDraft() {
    sync();
    writeDraft(editor.value);
    const end = editor.selectionStart;
    const match = /(?:^|[^a-zA-Z0-9._%+-])@([^@\s\uE001]*)$/u.exec(editor.value.slice(0,end));
    setFocus(0);
    setSearch(match ? {start:end-match[1].length-1,end,query:match[1].toLowerCase()} : undefined);
  }
  function paste(event: ClipboardEvent) {
    if (!event.clipboardData) return;
    event.preventDefault();
    if (event.clipboardData.files.length) return attach(Array.from(event.clipboardData.files));
    sync();
    const value=event.clipboardData.getData("text/plain").replace(/[\uE000\uE001]/gu,"");
    let result="", last=0;
    const match=channelAudience(roster(),value,{onMention:(start,end,key)=>{
      result+=value.slice(last,start)+token(key);
      last=end;
    }});
    editor.setRangeText(match.invalid ? value : result+value.slice(last),editor.selectionStart,editor.selectionEnd,"end");
    writeDraft(editor.value);
    setSearch(undefined);
  }
  function keydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    sync();
    if (editor.selectionStart === editor.selectionEnd && ["Backspace","Delete"].includes(event.key)) {
      const cursor = editor.selectionStart;
      const hit = Array.from(editor.value.matchAll(tokenPattern)).find(m =>
        (event.key === "Backspace" ? m.index+m[0].length : m.index) === cursor);
      if (hit) {
        event.preventDefault();
        editor.setRangeText("",hit.index,hit.index+hit[0].length,"end");
        writeDraft(editor.value);
        return;
      }
    }
    if (selecting()) {
      if(["ArrowUp","ArrowDown","Enter","Escape"].includes(event.key)) event.stopPropagation();
      if (event.key === "Escape") { event.preventDefault(); setSearch(undefined); return; }
      if (event.key === "Enter") { event.preventDefault(); choose(candidates()[focus()] ?? candidates()[0]); return; }
      if (["ArrowUp","ArrowDown"].includes(event.key)) {
        event.preventDefault();
        const n = candidates().length;
        setFocus((focus()+n+(event.key==="ArrowDown"?1:-1))%n);
        editor.closest("form")?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:"nearest"});
        return;
      }
    }
    if (event.key === "Enter") {
      if (event.shiftKey) {
        if (continueOrderedList(editor,writeDraft)) event.preventDefault();
      } else { event.preventDefault(); void send(); }
    }
  }
  function RecipientChip(props:{member:Recipient}) {
    const member=props.member;
    const link=()=>agent(member.id) && !member.id.includes("~") && detail()?.members.find(m=>m.agentId===member.id)?.threadId;
    return <a class="channel-tag" title={member.id==="*" ? member.name : member.id}
      href={link() ? "#chat/"+encodeURIComponent(String(link())) : undefined}
      style={{"--tag": memberColor(member.id)}}>
      <Show when={member.id!=="*"}>
        <Avatar agent={agent(member.id) ?? {id:member.id}} state={p.w.avatarStateFor(member.id)} size="tiny" />
      </Show>{mentionName(member)}</a>;
  }
  // Decorate text nodes after Markdown parsing. Never replace code, URLs or quoted names.
  function decorateMessage(root:HTMLElement,message:ChannelMessage) {
    const targets=tags(message);
    const disposers:(()=>void)[]=[];
    const seen=new Set<string>();
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    const nodes:Text[]=[];
    while(walker.nextNode()) nodes.push(walker.currentNode as Text);
    function badge(member:Recipient) {
      const host=document.createElement("span");
      disposers.push(render(()=><RecipientChip member={member}/>,host));
      seen.add(member.id);
      return host;
    }
    if(targets.length) for (const node of nodes) {
      if(node.parentElement?.closest("pre,code,blockquote,a,.markdown-file-reference,.markdown-code-header")) continue;
      const value=node.data;
      const fragment=document.createDocumentFragment();
      let offset=0;
      channelAudience(targets,value,{onMention:(start,end,key)=>{
        const member=targets.find(t=>t.id===key);
        if(!member) return;
        fragment.append(value.slice(offset,start),badge(member));
        offset=end;
      }});
      if(offset) {
        fragment.append(value.slice(offset));
        node.replaceWith(fragment);
      }
    }
    const first=root.querySelector("p") ?? root;
    first.prepend(...targets.filter(m=>!seen.has(m.id)).map(badge));
    return ()=>disposers.forEach(dispose=>dispose());
  }
  function tags(message: ChannelMessage) {
    const route = message.audience ?? channelAudience(roster(),message.content);
    return route.kind === "broadcast" ? [everyone()] : route.kind === "direct" ? route.targets : [];
  }
  function copyContent(message: ChannelMessage) {
    // Leading picks live only in the audience. Inline mentions already exist
    // in the original message and must not be prefixed a second time.
    const targets = tags(message);
    if (!targets.length) return message.content;
    const inline = new Set<string>();
    channelAudience(targets, message.content, { onMention: (_, __, key) => inline.add(key) });
    const prefix = targets.filter(member => !inline.has(member.id)).map(member => "@" + member.name);
    return [...prefix, message.content].filter(Boolean).join(" ");
  }
  const author = (message: ChannelMessage) => memberName(message.authorAgentId)
    ?? (message.authorAgentId ? t("助手", "Assistant") : t("你", "You"));
  const runFor = (runId?: string | null) => runId ? detail()?.runs?.[runId] ?? olderRuns()[runId] : undefined;
  const [feed, updateFeed] = createStore<{ messages: ChannelMessage[] }>({ messages: [] });
  const messages = () => feed.messages;
  const [olderActivities, setOlderActivities] = createSignal<ChannelTaskActivity[]>([]);
  const activities = createMemo(() => {
    const groups = new Map<string, ChannelTaskActivity[]>();
    const rows = messages();
    let index = 0;
    for (const item of [...olderActivities(), ...(detail()?.taskActivities ?? [])]) {
      while (index + 1 < rows.length && rows[index+1].createdAt <= item.createdAt) index++;
      const anchor = rows[index]?.id;
      if (!anchor) continue;
      if (!groups.has(anchor)) groups.set(anchor, []);
      groups.get(anchor)!.push(item);
    }
    return groups;
  });
  createEffect(() => {
    const messages = new Map([...older(), ...(detail()?.messages ?? [])].map((message) => [message.id, message]));
    updateFeed("messages", reconcile([...messages.values()].sort((left, right) => left.seq - right.seq)));
  });
  createEffect(on(id, () => {
    setSearch(undefined);
    if (id() && drafts()[id()] === undefined) {
      try { writeDraft(sessionStorage.getItem(storageKey(id())) ?? ""); } catch { /* memory only */ }
    }
    scrolling.reset();
    setDetailsOpen(false);
    setFocusLimit(0);
    setReply(undefined);
    setOlderError("");
    setOlder([]);
    setOlderRuns({});
    setOlderReplyTargets({});
    setOlderActivities([]);
    setOlderCursor(undefined);
  }));
  createEffect(on([() => detail()?.messages.at(-1)?.id, () => approvalIds().join(","), () => detail()?.taskActivities?.at(-1)?.id, detailsOpen], () => {
    const frame = requestAnimationFrame(() => {
      if (p.active && scrolling.state.follow) scrolling.toEnd();
    });
    onCleanup(() => cancelAnimationFrame(frame));
  }));
  const reading = new Set<string>();
  function readVisible() {
    const notice = p.notice;
    if (!notice || !p.active || !p.reading || !document.hasFocus() || offline() || !transcript?.clientHeight ||
        transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop > 2 ||
        !detail()?.messages.some(m => m.id === notice.messageId && m.seq === notice.seq) ||
        reading.has(notice.messageId)) return;
    const { messageId } = notice;
    reading.add(messageId);
    void api(`channels/${enc(id())}/notifications/read`, "POST", { messageId })
      .then(() => p.w.changed(), () => {}).finally(() => reading.delete(messageId));
  }
  createEffect(on([() => p.notice, () => p.reading, () => p.active, detail], () => {
    const frame = requestAnimationFrame(readVisible);
    onCleanup(() => cancelAnimationFrame(frame));
  }));
  const cursor = () => olderCursor() === undefined ? detail()?.nextBefore : olderCursor();
  async function loadOlder() {
    const channelId = id(), before = cursor();
    if (!before || loadingOlder()) return false;
    setOlderError("");
    setLoadingOlder(true);
    try {
      const page = await api<ChannelSnapshot>(`channels/${enc(channelId)}?before=${before}`);
      if (channelId !== id()) return false;
      setOlder((rows) => [...page.messages, ...rows]);
      setOlderActivities(rows => [...(page.taskActivities ?? []), ...rows]);
      setOlderRuns((rows) => ({ ...rows, ...page.runs }));
      setOlderReplyTargets((rows) => ({ ...page.replyTargets, ...rows }));
      setOlderCursor(page.nextBefore);
      return page.messages.length > 0;
    } catch (error) {
      if (channelId === id()) setOlderError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setLoadingOlder(false);
    }
  }
  async function jump(messageId: string) {
    const selected = id();
    while (selected === id()) {
      if (jumpToMessage(transcript, messageId)) {
        scrolling.state.follow = false;
        scrolling.remember();
        return;
      }
      if (!cursor() || !await loadOlder()) break;
    }
  }
  const expectedReaders = () => {
    const { kind, invalid, targets } = recipientPreview();
    if (invalid || !current().trim() && !files().length) return;
    if (kind !== "open" || !detail()?.channel.filterOpen || files().length) return targets.length;
    return filterOpenRecipients(targets, body(), key => key.includes("~") || id().includes("~") ? undefined : agent(key)?.role).length;
  };
  async function send() {
    if (needsAck() || offline()) return;
    const channelId = id(), draft = current();
    const ids = picked();
    const repeated = new Set(ids).size !== ids.length;
    const content = draft.replace(tokenPattern, (token: string, key: string, index: number) => {
      if (!repeated && !draft.slice(0, index).replace(tokenPattern, "").trim()) return " ";
      // Keep explicit chips parseable next to Latin text without changing ordinary email addresses.
      const left = /[\w.+-]/u.test(draft[index - 1] ?? "") ? " " : "";
      const right = /[\w-]/u.test(draft[index + token.length] ?? "") ? " " : "";
      return left + "@" + (key === "*" ? everyone().name : memberName(key) ?? "") + right;
    }).trim();
    const selected = files(), key = fileKey(), replyToMessageId = reply()?.id;
    const audience = recipientPreview();
    if (audience.invalid) return;
    if ((!content && !selected.length) || sendBusy() || detail()?.channel.archivedAt) return;
    const input = {
      targetAgentIds: picked().length && audience.kind === "direct" ? audience.targets.map(m => m.id) : undefined,
      broadcast: picked().length && audience.kind === "broadcast" ? true : undefined,
      content, replyToMessageId,
    };
    const payload = JSON.stringify(input);
    const previous = attempts.get(channelId);
    const requestId = previous?.payload === payload && previous.files.length === selected.length &&
      previous.files.every((file, i) => file === selected[i]) ? previous.requestId : crypto.randomUUID();
    attempts.set(channelId, { requestId, payload, files: [...selected] });
    setSendBusy(true);
    try {
      await api(`channels/${enc(channelId)}/messages`, "POST", {
        ...input, requestId,
        ...(selected.length ? { attachments: await Promise.all(selected.map(encodeAttachment)) } : {}),
      });
      attempts.delete(channelId);
      if (uncertain() === channelId) setUncertain(undefined);
      if (drafts()[channelId] === draft) writeDraft("",channelId);
      for (const file of selected) p.w.removeAttachment(file, key);

      if (channelId === id()) {
        scrolling.reset();
        setReply(undefined);
      }
      await refetchDetail();
    } catch (error) {
      if (error instanceof ApiError && [502, 503, 504].includes(error.status) && channelId.includes("~")) {
        if (attempts.get(channelId)?.requestId === requestId) setUncertain(channelId);
        if (channelId === id()) void refetchDetail();
      } else p.w.report(error);
    } finally {
      setSendBusy(false);
    }
  }
  function openLimitSettings() {
    setFocusLimit((value) => value + 1);
    setDetailsOpen(true);
  }
  async function continueDiscussion() {
    const channelId = id();
    const root = detail()?.discussion?.rootMessageId ?? undefined;
    if (!channelId || continueBusy()) return;
    setContinueBusy(true);
    try {
      await api(`channels/${enc(channelId)}/continue`, "POST", root ? { root } : {});
      if (channelId === id()) await refetchDetail();
    } catch (error) {
      p.w.report(error);
    } finally {
      setContinueBusy(false);
    }
  }
  async function stopDiscussion() {
    const channelId = id();
    if (!channelId || stopBusy()) return;
    setStopBusy(true);
    try {
      await api(`channels/${enc(channelId)}/stop`, "POST", {});
      if (channelId === id()) await refetchDetail();
    } catch (error) {
      p.w.report(error);
    } finally {
      setStopBusy(false);
    }
  }
  function closeDetails() {
    setDetailsOpen(false);
    setFocusLimit(0);
    detailsTrigger?.focus({ preventScroll: true });
  }
  async function channelChanged(channel: Channel) {
    p.changed(channel);
    if (id() === channel.id) await refetchDetail();
  }
  const day = (message: ChannelMessage) => new Date(message.createdAt).toDateString();
  function sameGroup(before: ChannelMessage | undefined, after: ChannelMessage | undefined) {
    return !!before?.authorAgentId && !!after && before.authorAgentId === after.authorAgentId &&
      after.id !== unread() && day(before) === day(after);
  }

  return (
    <section class="channels-page" classList={{ "with-context": detailsOpen(), "with-preview": preview.isOpen() }} hidden={!p.active}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.isComposing || event.defaultPrevented || preview.isOpen() || !detailsOpen() || document.querySelector("dialog[open]")) return;
        event.preventDefault();
        closeDetails();
      }}>
      <Show when={detail()} fallback={
        <div class="channel-empty">
          <Show when={offline()} fallback={<>
          <p class="muted">{snapshot.loading ? t("正在读取群聊…", "Loading channel…") : t("选择或新建一个群聊。", "Choose or create a channel.")}</p>
          <button type="button" disabled={!p.w.agents().length} onClick={p.create}>{t("创建群聊", "Create channel")}</button>
          </>}>
            <p class="muted">{t("暂时无法同步群聊", "Channel host is unreachable")}</p>{retry()}
          </Show>
        </div>
      }>
          {(room) => <>
            <div class="channel-room">
              <header class="chat-identity-bar">
                <button type="button" class="bot-details-toggle channel-details-toggle" ref={detailsTrigger}
                  aria-label={t(`查看群聊资料：${room().channel.title}`, `View channel details: ${room().channel.title}`)}
                  aria-expanded={detailsOpen()} aria-controls={detailsOpen() ? channelDetailsId : undefined}
                  onClick={() => detailsOpen() ? closeDetails() : setDetailsOpen(true)}>
                  <ChannelAvatar channel={room().channel} agents={p.w.agents()} stateFor={p.w.avatarStateFor} />
                  <span title={room().channel.title}>{room().channel.title}</span>
                  <ChevronRight class="bot-details-hint" size={13} aria-hidden="true" />
                </button>
              </header>
              <div ref={transcript} onScroll={readVisible} class="channel-feed" role="log" aria-label={t("群聊消息", "Channel messages")}
              >
                <div class="channel-feed-content" ref={content => {
                  createEffect(() => scrolling.observe(transcript!, content));
                }}>
                <Show when={cursor()}>
                  <Show when={olderError()}><div role="alert" class="error">{olderError()}</div></Show>
                  <button type="button" class="compact" disabled={loadingOlder()} onClick={() => void loadOlder()}>{t("更早的消息", "Earlier messages")}</button>
                </Show>
                <For each={messages()}>
                  {(message, index) => {
                    const original = () => messages().find(({ id }) => id === message.replyToMessageId);
                    const run = () => runFor(message.runId);
                    const previous = () => messages()[index() - 1];
                    const continues = () => !activities().has(previous()?.id ?? "") && sameGroup(previous(), message);
                    const followedBySameBot = () => !activities().has(message.id) && sameGroup(message, messages()[index() + 1]);
                    return <>
                    <Show when={!previous() || day(previous()!) !== day(message)}>
                      <div class="day">{new Date(message.createdAt).toLocaleDateString(language(), { month: "long", day: "numeric" })} · {stamp(message.createdAt)}</div>
                    </Show>
                    <Show when={unread() === message.id}><UnreadMarker clear={() => p.w.messageMarks.markUnread(id())} /></Show>
                    <article class="channel-message" style={{ "--bot-color": message.authorAgentId
                      ? botColor(agent(message.authorAgentId) ?? { id: message.authorAgentId }) : undefined }}
                      classList={{ "channel-user": !message.authorAgentId,
                      "channel-continuation": continues(), "channel-followed": followedBySameBot() }}
                      data-message-id={message.id} tabIndex={-1}>
                      <div class="channel-message-body">
                        <Show when={message.authorAgentId && !continues()}>
                          <div class="channel-author">
                            {author(message)}
                          </div>
                        </Show>
                        <Show when={message.replyToMessageId && !message.authorAgentId}>
                          {(() => {
                            const refId = message.replyToMessageId!;
                            const saved = () => detail()?.replyTargets?.[refId] ?? olderReplyTargets()[refId];
                            const quoteAuthor = () => {
                              const found = original();
                              if (found) return author(found);
                              const target = saved();
                              return target ? (memberName(target.authorAgentId ?? null) ?? (target.authorAgentId ? t("助手", "Assistant") : t("你", "You"))) : undefined;
                            };
                            const quoteContent = () => {
                              const found = original();
                              if (found) return found.content || attachmentSummary(found.artifacts?.length, found.artifacts?.[0]?.name);
                              const target = saved();
                              return target?.content || attachmentSummary(target?.attachmentCount, target?.firstAttachmentName) ||
                                (cursor() ? t("查看更早的引用消息", "View earlier quoted message") : "");
                            };
                            return <Show when={quoteContent()}>
                              <ReplyPreview author={quoteAuthor()} content={quoteContent()}
                                jump={() => void jump(refId)} />
                            </Show>;
                          })()}
                        </Show>
                        <div class="channel-message-line">
                          <Show when={message.authorAgentId}>
                            <div class="channel-message-avatar">
                              <Show when={!followedBySameBot()}>
                                <Avatar agent={agent(message.authorAgentId) ?? { id: message.authorAgentId! }} state={p.w.avatarStateFor(message.authorAgentId!)} size="tiny" />
                              </Show>
                            </div>
                          </Show>
                          <div class="channel-bubble">
                            <Show when={message.content || tags(message).length}>
                              <Markdown messageId={sourceMessageId(message)} literal={!message.authorAgentId} text={message.content} report={p.w.report} decorate={root=>decorateMessage(root,message)} />
                            </Show>
                            <Show when={message.artifacts?.length}>
                              <div class="message-artifacts"><For each={message.artifacts}>{item =>
                                <ArtifactTile item={item} open={() => preview.openArtifact(item, message.artifacts)} />}</For></div>
                            </Show>
                          </div>
                          <MessageActions content={copyContent(message)} runId={message.runId}
                            requestId={message.authorAgentId ? run()?.requestId : message.id}
                            createdAt={message.createdAt}
                            unread={unread() === message.id}
                            toggleUnread={() => p.w.messageMarks.markUnread(id(), unread() === message.id ? undefined : message.id)}
                            openThread={run()?.conversationId ? () => {
                              location.hash = `chat/${enc(run()!.conversationId)}`;
                            } : undefined}
                            jumpToReply={message.authorAgentId && message.replyToMessageId ? () => void jump(message.replyToMessageId!) : undefined}
                            quote={!room().channel.archivedAt ? () => {
                              setReply(message);
                              focusComposer();
                            } : undefined}
                            reply={!room().channel.archivedAt ? () => {
                              const authorId = message.authorAgentId;
                              if (authorId && roster().some(m => m.id === authorId) && !picked().includes(authorId)) {
                                writeDraft(token(authorId) + current());
                              }
                              setReply(message);
                              focusComposer();
                            } : undefined}
                            report={p.w.report} />
                        </div>
                      </div>
                    </article>
                    <Show when={room().channel.memberIds.includes(p.w.dotActivity()?.agentId ?? "")}>
                      <DotReceipt group state={p.w.dotActivity()} target={id()} id={message.id} />
                    </Show>
                    <DeliveryNotices room={room()} prompt={message.id} agentName={key=>memberName(key)}
                      refresh={refetchDetail} />
                    <For each={activities().get(message.id)}>{item =>
                      <article class="message-activity group-task">
                        <div class="activity-line">
                          <TaskRow item={item} open={!room().replica && room().members.some(m=>m.agentId===item.agentId) ? () => {
                            location.hash = item.workspaceActivity === "started" && item.workspaceId
                              ? "chat/" + enc(item.workspaceId) : "tasks/" + enc(item.taskId);
                          } : undefined} member={<>
                            <Avatar agent={agent(item.agentId) ?? {id:item.agentId}} state={p.w.avatarStateFor(item.agentId)} size="tiny" />
                            <span class="timeline-name member-name" style={{"--tag":memberColor(item.agentId)}}>
                              {memberName(item.agentId) ?? t("群成员","Member")}
                            </span>
                          </>} />
                        </div>
                      </article>
                    }</For>
                    <For each={room().approvalRefs?.filter(a => a.prompt === message.id && a.status !== "pending")}>{item =>
                      <div class="channel-approval-result muted" role="status">
                        {memberName(item.agentId) ?? t("群成员", "Member")} · {item.status === "approved" ? t("已批准", "Approved")
                          : item.expired ? t("审批已失效", "Approval expired") : t("已拒绝", "Rejected")}
                      </div>
                    }</For>
                    </>;
                  }}
                </For>
                <For each={approvalIds()}>{approvalId => {
                  const ref = () => detail()?.approvalRefs?.find(a => a.id === approvalId);
                  const status = () => p.w.approvalDecision(approvalId) ?? ref()?.status;
                  const pending = () => {
                    const approval = p.w.approvals()[approvalId];
                    return status() === "pending" && approval && room().members.some(member =>
                      member.agentId === ref()?.agentId && member.threadId === approval.conversationId) ? approval : undefined;
                  };
                  const description = () => {
                    const approval = pending();
                    return approval ? connectorPreview(approval)?.title ?? approval.summary : t("等待审批","Awaiting approval");
                  };
                  return <Show when={ref()}>{item =>
                    <section class="channel-approval" aria-label={t("群聊审批", "Group approval")}>
                      <details>
                        <summary>
                          <strong>{memberName(item().agentId) ?? t("群成员", "Member")}</strong>
                          <span>{description()}</span>
                          <span>{t("查看审批","Review")} <ChevronRight size={13} /></span>
                        </summary>
                        <Show when={pending()} keyed>{approval =>
                          <ApprovalCard approval={approval} resolved={p.w.recordApprovalDecision} />
                        }</Show>
                      </details>
                    </section>
                  }</Show>;
                }}</For>
                <Show when={!room().channel.archivedAt && room().channel.memberIds.includes(p.w.dotActivity()?.agentId ?? "")}>
                  <DotConnection state={p.w.dotActivity()} />
                </Show>
                </div>
              </div>
              <div class="chat-dock">
              <Show when={!offline()} fallback={<div class="channel-offline" role="status">
                {t("群聊暂时无法同步，正在显示上次加载的消息", "Host unreachable. Showing previously loaded messages.")}{retry()}
              </div>}>
              <Show when={!room().channel.archivedAt} fallback={<p class="channel-progress muted">{t("已归档。", "Archived.")}</p>}>
                <Show when={room().replica}>
                  <div class="channel-offline" role="status">{t("部分主机离线，文字消息将在重连后同步", "Some hosts are offline. Text messages will sync on reconnect.")}</div>
                </Show>
                <Show when={uncertain() === id()}>
                  <div class="channel-offline" role="alert">{t("发送结果尚未确认。可重发原消息，系统会去重。", "Delivery unconfirmed. Retry the same message safely.")}</div>
                </Show>
                <Show when={room().discussion?.pausedReason && room().discussion}>{state =>
                  <div class="channel-discussion-banner" role="status">
                    <span>{discussionPauseText(state())}</span>
                    <div class="channel-discussion-actions">
                      <Show when={state().canContinue}>
                        <button type="button" class="compact primary" disabled={continueBusy()} onClick={() => void continueDiscussion()}>
                          {t("继续讨论", "Continue discussion")}
                        </button>
                      </Show>
                      <Show when={state().pausedReason !== "stopped"}>
                        <button type="button" class="compact" onClick={openLimitSettings}>
                          {t("调整上限", "Adjust limit")}
                        </button>
                      </Show>
                    </div>
                  </div>
                }</Show>
                <form class="channel-compose" onSubmit={(event) => { event.preventDefault(); void send(); }}>
                  <Show when={!needsAck()} fallback={<ChannelCostHint confirmed={focusComposer} />}>
                    <Show when={selecting()}>
                      <div class="channel-suggestions" role="listbox" aria-label={t("点名","Mentions")}>
                        <For each={candidates()}>{(m,i)=>
                          <button type="button" role="option" tabIndex={-1} aria-selected={i()===focus()}
                            onMouseMove={()=>setFocus(i())}
                            onMouseDown={event=>event.preventDefault()} onClick={()=>choose(m)}>
                            <Show when={m.id!=="*"}><Avatar agent={agent(m.id) ?? {id:m.id}} size="tiny" /></Show>
                            <span class="member-name" style={{"--tag":memberColor(m.id)}}>{mentionName(m)}</span>
                            <Show when={roster().filter(other=>other.name===m.name).length>1}><small>{m.id}</small></Show>
                          </button>}</For>
                      </div>
                    </Show>
                    <Show when={recipientPreview().invalid && !selecting()}>
                      <small role="alert">{t("请重新选择群成员","Please reselect members")}</small>
                    </Show>
                    <Show when={reply()}>
                      {(value) => <ReplyPreview author={author(value())} content={value().content}
                        jump={() => void jump(value().id)} cancel={() => setReply(undefined)} />}
                    </Show>
                    <input class="file-input" ref={picker} type="file" multiple onChange={event => {
                      attach(Array.from(event.currentTarget.files ?? []));
                      event.currentTarget.value = "";
                    }} />
                    <Show when={files().length}><div class="composer-files">
                      <For each={files()}>{file => <DraftAttachment file={file} open={() => preview.openDraft(file, files())}
                        remove={() => p.w.removeAttachment(file, fileKey())} />}</For>
                    </div></Show>
                    <div class="channel-composer-row">
                      <button type="button" class="channel-attach" aria-label={t("添加群聊附件", "Attach channel files")}
                        onClick={() => picker.click()}><Plus size={17} /></button>
                      <textarea rows={1} aria-label={t("群聊消息", "Channel message")} value={drafts()[id()] ?? ""}
                        ref={(element) => {
                          editor = element;
                          fitChatEditor(element, current);
                          if (linuxNative) trackDraftDeletions(element, id, current);
                        }}
                        placeholder={t("输入消息，可用 @ 点名", "Message or @mention a member")}
                        onPaste={paste} onInput={updateDraft} onBlur={()=>setSearch(undefined)} onKeyDown={keydown} />
                      <div class="inline-draft" contenteditable="plaintext-only" role="textbox" aria-multiline="true"
                        aria-label={t("群聊消息","Channel message")}
                        ref={view=>{view.hidden=true;sync=inlineDraft(editor,view,current,p.w.agents,parts);}}
                        onPaste={paste} onInput={updateDraft} onBlur={()=>setSearch(undefined)} onKeyDown={keydown} />
                      <Show when={room().discussion?.canStop && !body().trim() && !files().length} fallback={
                        <button type="submit" class="send" aria-label={t("发送群聊消息", "Send channel message")}
                          disabled={recipientPreview().invalid || (!body().trim() && !files().length) || sendBusy()}><ArrowUp size={17} /></button>
                      }>
                        <button type="button" class="stop" aria-label={t("停止讨论", "Stop discussion")}
                          disabled={stopBusy()} onClick={() => void stopDiscussion()}><Square size={15} /></button>
                      </Show>
                    </div>
                  </Show>
                </form>
              </Show>
              </Show>
              </div>
            </div>
            <RightPane
              active={p.active}
              hasInspector={detailsOpen()}
              inspector={
                <Show when={p.active && detailsOpen()}>
                  <ChannelDetails focusLimit={focusLimit()} hostFor={p.w.hostFor} expected={expectedReaders()} usage={room().messages.flatMap(m => {
                    const stats = room().stats?.[m.id];
                    return stats ? [{ ...stats, seq:m.seq, readers:m.audience?.targets.length }] : [];
                  })} channel={room().channel} agents={p.w.agents()} stateFor={p.w.avatarStateFor} memberThreads={room().members} memberName={memberName}
                    changed={channelChanged} close={closeDetails} />
                </Show>
              }
              report={p.w.report}
              insertToDraft={(snippet) => {
                if (!detail() || detail()?.channel.archivedAt) return false;
                writeDraft([current(), snippet].filter(Boolean).join("\n\n"));
                focusComposer();
                return true;
              }}
            />
          </>}
        </Show>
    </section>
  );
}

function DeliveryNotices(p: {
  room: ChannelSnapshot; prompt: string; agentName(id: string): string | undefined; refresh(): unknown;
}) {
  const [submitted, setSubmitted] = createSignal<string[]>([]);
  const failed = () => p.room.failed?.filter(f => f.prompt === p.prompt).map(f => f.agentId) ?? [];
  return <For each={[...new Set([...failed(), ...submitted()])]}>{key => {
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal("");
    const state = () => p.room.retryStates?.find(f => f.prompt === p.prompt && f.agentId === key)?.state;
    const name = () => p.agentName(key) ?? t("群成员", "Member");
    const clear = () => setSubmitted(ids => ids.filter(id => id !== key));
    createEffect(() => {
      if (!submitted().includes(key) || busy()) return;
      if (failed().includes(key) || !state() || state() === "cancelled" || state() === "exhausted") {
        clear();
      } else if (state() === "done") {
        const timer = setTimeout(clear, 2000);
        onCleanup(() => clearTimeout(timer));
      }
    });
    async function retry() {
      if (busy()) return;
      setBusy(true);
      setError("");
      const channel = p.room.channel.id;
      setSubmitted(ids => [...ids, key]);
      try {
        await api(`channels/${enc(channel)}/retry`, "POST", {agentId:key, prompt:p.prompt});
        if (channel === p.room.channel.id) await p.refresh();
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally { setBusy(false); }
    }
    return <Show when={!busy() && failed().includes(key)} fallback={
      <div class="delivery-note" role="status">{state() === "done" ? t(`已送达${name()}`,`Delivered to ${name()}`)
        : t(`正在重新投递给${name()}`,`Retrying delivery to ${name()}`)}</div>
    }>
      <div class="delivery-note" role="alert">
        <span>{t(`未能送达${name()}`, `Could not deliver to ${name()}`)}</span>
        <Show when={!p.room.channel.archivedAt}>
          <button type="button" onClick={retry}>{t("重试","Retry")}</button>
        </Show>
        <Show when={error()}><span class="error">{error()}</span></Show>
      </div>
    </Show>;
  }}</For>;
}
