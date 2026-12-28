package dev.entra.entra_client

import android.app.Application
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import org.json.JSONArray

internal data class Transcript(
    val messages: List<Message> = emptyList(),
    val before: Long? = null,
    val loaded: Boolean = false,
    val working: Boolean = false,
    val error: String? = null,
    val canReplyToParts: Boolean = false,
    val editableMessageId: String? = null,
    val approvals: Map<String, JSONObject> = emptyMap(),
    val queuedPrompts: List<QueuedPrompt> = emptyList(),
    val promptFailures: Map<String, String> = emptyMap(),
    val channelFailures: List<ChannelFailure> = emptyList(),
    val channelRetryStates: List<ChannelRetryState> = emptyList(),
    val channelTaskActivities: List<ChannelTaskActivity> = emptyList(),
    val channelRunsCount: Int = 0,
    val historyVersion: String? = null,
    val replyTargets: Map<String, ReplyTarget> = emptyMap(),
)

internal fun parseTranscript(
    result: JSONObject,
    group: Boolean,
    merged: List<Message>,
    nextBefore: Long?,
    historyVersion: String? = null,
    replyTargets: Map<String, ReplyTarget> = transcriptReplyTargets(result),
): Transcript {
    val failuresMap = if (group) emptyMap() else result.optJSONObject("promptFailures")?.let { obj ->
        obj.keys().asSequence().mapNotNull { id -> obj.string(id)?.let { id to it } }.toMap()
    }.orEmpty()
    return Transcript(
        messages = merged.distinctBy(Message::rowId),
        before = nextBefore,
        loaded = true,
        working = true,
        canReplyToParts = result.optBoolean("canReplyToParts"),
        editableMessageId = result.string("editableMessageId"),
        approvals = result.objects("approvals").associateBy { it.text("id") },
        queuedPrompts = if (group) emptyList() else result.objects("queuedPrompts").mapNotNull(QueuedPrompt::from),
        promptFailures = failuresMap,
        channelFailures = if (group) result.objects("failed").mapNotNull(ChannelFailure::from) else emptyList(),
        channelRetryStates = if (group) result.objects("retryStates").mapNotNull(ChannelRetryState::from) else emptyList(),
        channelTaskActivities = if (group) result.objects("taskActivities").mapNotNull(ChannelTaskActivity::from) else emptyList(),
        channelRunsCount = if (group) result.optJSONObject("runs")?.length() ?: 0 else 0,
        historyVersion = historyVersion,
        replyTargets = replyTargets,
    )
}

internal data class LiveReply(
    val id: String,
    val parts: Map<String, String> = emptyMap(),
    val surfaces: Map<String, JSONObject> = emptyMap(),
    val working: Boolean = false,
    val runningSteps: Map<String, String> = emptyMap(),
    val steps: List<JSONObject> = emptyList(),
) {
    // Replayed tool calls may belong to an already finished run. Only the live
    // index can confirm them until the journal reaches its high-water mark.
    fun visibleDuringSync(caughtUp: Boolean, serverRunId: String?) = caughtUp || id == serverRunId

    fun updateSteps(payload: JSONObject): LiveReply {
        val active = runningSteps.toMutableMap()
        val ordered = LinkedHashMap<String, JSONObject>()
        for (existing in steps) {
            existing.string("id")?.let { ordered[it] = existing }
        }
        val changed = if (payload.has("traceSteps")) payload.objects("traceSteps") else listOfNotNull(payload.optJSONObject("step"))
        for (step in changed) {
            val id = step.string("id") ?: continue
            ordered[id] = step
            val label = step.text("label").trim()
            if (step.string("status") == "running" && label.isNotEmpty()) active[id] = label
            else active.remove(id)
        }
        return copy(working = true, runningSteps = active, steps = ordered.values.toList())
    }

    fun append(itemId: String?, delta: String): LiveReply {
        if (delta.isEmpty()) return this
        val key = itemId.orEmpty()
        return copy(parts = parts + (key to (parts[key].orEmpty() + delta)))
    }
}

internal fun needsNotificationRefresh(data: JSONObject, latest: JSONObject?): Boolean {
    val receipt = data.optJSONObject("notification") ?: return false
    val id = receipt.optString("messageId")
    return latest != null && id.isNotEmpty() && id == latest.optString("messageId") &&
        receipt.optLong("version") > latest.optLong("version")
}

internal class WorkbenchViewModel(app: Application) : AndroidViewModel(app) {
    val workbench = Workbench(app, viewModelScope)

    override fun onCleared() = workbench.close()
}

internal enum class WorkspaceConnection(val label: Int) {
    Connecting(R.string.workspace_connecting),
    Connected(R.string.workspace_connected),
    Offline(R.string.workspace_offline),
}

internal class Workbench(
    private val app: Application,
    private val scope: CoroutineScope,
    private val parent: Workbench? = null,
    private val peerId: String? = null,
    private val peerKey: String? = null,
) {
    private val daemon: Daemon = parent?.daemon ?: Daemon(app)
    private val local = app.getSharedPreferences("native-workbench", 0)
    private val cache: WorkspaceCache = parent?.cache ?: WorkspaceCache(app.noBackupFilesDir)
    private var cacheBinding: String? = null
    val updates: AndroidUpdates = parent?.updates ?: AndroidUpdates(app, scope, ::updateSources, ::connectionRejected)
    private var topology by mutableStateOf<MobileWorkspace?>(null)
    private val peers = mutableStateMapOf<String, Workbench>()
    private var selectedPeer by mutableStateOf<Workbench?>(null)
    private var gatewayJob: Job? = null
    private var eventsJob: Job? = null
    private var peerEndpoint: HttpUrl? = null
    private var indexRestored = false

    val rootWorkbench: Workbench get() = parent ?: this
    val chatWorkbenches: List<Workbench> get() = topology?.hosts?.mapNotNull { peers[it.id] } ?: listOf(this)
    val selectedWorkbench: Workbench get() = selectedPeer ?: this
    val creationWorkbench: Workbench get() = topology?.gateway?.let(peers::get) ?: this
    val workspaceName: String? get() = topology?.hosts?.find { it.id == topology?.gateway }?.name
    val canInviteWorkspace: Boolean get() = topology != null && connected
    val hostLabel: String? get() = parent?.topology?.hosts?.find { it.id == peerId }?.name
    val displayHost: String? get() = hostLabel ?: workspaceName ?: credentials?.host?.host
    val hostKey: String get() = peerId ?: credentials?.host.toString()

    private var usageState by mutableStateOf<UsageReport?>(null)
    val usageReport: UsageReport? get() = parent?.usageReport ?: usageState
    private var usageBusy by mutableStateOf(false)
    val usageLoading: Boolean get() = parent?.usageLoading ?: usageBusy
    private var usageFailure by mutableStateOf<String?>(null)
    val usageError: String? get() = parent?.usageError ?: usageFailure
    private var usageJob: Job? = null

    private val quotaStates = mutableStateMapOf<Pair<String, String>, QuotaEntry>()
    private val quotaBusy = mutableStateMapOf<Pair<String, String>, Boolean>()
    private var quotasJob: Job? = null
    private var quotasFetchedAt = 0L

    fun quotaEntry(hostKey: String, provider: String): QuotaEntry? =
        if (parent != null) parent.quotaEntry(hostKey, provider) else quotaStates[hostKey to provider]

    fun isQuotaRefreshing(hostKey: String, provider: String): Boolean =
        if (parent != null) parent.isQuotaRefreshing(hostKey, provider) else quotaBusy[hostKey to provider] == true

    var appearance by mutableStateOf(ThemeChoice.load(local))
        private set

    fun chooseAppearance(theme: ThemeChoice) {
        appearance = theme
        local.edit { putString("appearance.theme", theme.name) }
    }
    private var showReplyBackground by mutableStateOf(local.getBoolean("appearance.replyBackground", true))
    val replyBackground: Boolean get() = parent?.replyBackground ?: showReplyBackground

    fun chooseReplyBackground(enabled: Boolean) {
        if (parent != null) return parent.chooseReplyBackground(enabled)
        showReplyBackground = enabled
        local.edit { putBoolean("appearance.replyBackground", enabled) }
    }

    private var selectedChatFontSize by mutableStateOf(ChatFontSize.load(local))
    val chatFontSize: ChatFontSize get() = parent?.chatFontSize ?: selectedChatFontSize

    fun chooseChatFontSize(size: ChatFontSize) {
        if (parent != null) return parent.chooseChatFontSize(size)
        selectedChatFontSize = size
        local.edit { putString("appearance.chatFontSize", size.key) }
    }

    var reduceMotion by mutableStateOf(local.getBoolean("appearance.reduceMotion", false))
        private set

    fun chooseReducedMotion(reduce: Boolean) {
        reduceMotion = reduce
        local.edit { putBoolean("appearance.reduceMotion", reduce) }
    }

    private var connection: Connection? = null
    private var socket: WebSocket? = null
    private var cursor = JournalCursor()
    private var caughtUp by mutableStateOf(false)
    private var connectJob: Job? = null
    private var pairingJob: Job? = null
    private var refreshJob: Job? = null
    private var refreshAgain = false
    private var reconnects = 0
    private var session = 0
    private val transcriptReloads = mutableSetOf<ChatKey>()
    private val forcedTranscriptReloads = mutableSetOf<ChatKey>()
    private val catchup = RemoteChatCatchupController(scope)
    private val transcripts = mutableStateMapOf<ChatKey, Transcript>()
    private val drafts = mutableStateMapOf<String, String>()
    private val runs = mutableStateMapOf<String, LiveReply>()
    private val reactions = mutableStateMapOf<String, Pair<String, String>>()
    private val opening = mutableSetOf<String>()
    private val pins = mutableStateMapOf<String, Boolean>()
    private val read = mutableStateMapOf<String, Long>()
    private val groupRepliesSeq = mutableStateMapOf<String, Long>()

    var credentials: Credentials? by mutableStateOf(parent?.credentials)
        private set
    private var connectionState by mutableStateOf(WorkspaceConnection.Connecting)
    val connected get() = connectionState == WorkspaceConnection.Connected
    val workspaceConnection: WorkspaceConnection
        get() {
            if (topology == null || peers.isEmpty()) return connectionState
            return when {
                connected || peers.values.any { it.connected } -> WorkspaceConnection.Connected
                connectionState == WorkspaceConnection.Connecting ||
                    peers.values.any { it.connectionState == WorkspaceConnection.Connecting } -> WorkspaceConnection.Connecting
                else -> WorkspaceConnection.Offline
            }
        }
    var busy by mutableStateOf(parent == null)
        private set
    var unlinking by mutableStateOf(false)
        private set
    var unlinkError by mutableStateOf<String?>(null)
        private set
    var issue by mutableStateOf<String?>(null)
        private set
    var loginUrl by mutableStateOf<String?>(null)
        private set
    var pairingProgress by mutableStateOf<PairingProgress?>(null)
        private set
    var browserLogin by mutableStateOf<HttpUrl?>(null)
        private set
    var notice by mutableStateOf<String?>(null)
        private set
    var resourceRevision by mutableStateOf(0)
        private set
    var bots by mutableStateOf<List<Bot>>(emptyList())
        private set
    var threads by mutableStateOf<List<Thread>>(emptyList())
        private set
    var groups by mutableStateOf<List<Group>>(emptyList())
        private set
    private var taskSnapshot by mutableStateOf<List<JSONObject>>(emptyList())
    private val promptTasks = mutableStateMapOf<String, Boolean>()
    val tasks: List<JSONObject> get() = taskSnapshot.filter { promptTasks[it.text("id")] != true }
    val pending = mutableStateMapOf<String, Pending>()
    private val approvalDecisions = mutableStateMapOf<String, String>()
    private var previews by mutableStateOf(JSONObject())
    private var groupPreviews by mutableStateOf(JSONObject())
    private var replies by mutableStateOf(JSONObject())
    var foreground = false
    var alertMode by mutableStateOf(local.getString("alerts.mode", null) ?: "quiet")
        private set
    var alertNight by mutableStateOf(local.getBoolean("alerts.night", false))
        private set
    private val alertClient = local.getString("alerts.client", null) ?: UUID.randomUUID().toString().also { id ->
        local.edit { putString("alerts.client", id) }
    }
    private var pendingAlert: String? = null
    private val attempts = mutableMapOf<String, String>()
    private var notifications = JSONObject()

    fun chooseAlerts(mode: String) {
        alertMode = mode
        local.edit { putString("alerts.mode", mode) }
        chatWorkbenches.forEach { it.refresh() }
    }

    fun chooseAlertNight(enabled: Boolean) {
        alertNight = enabled
        local.edit { putBoolean("alerts.night", enabled) }
    }

    private fun token(id: String) = UUID.nameUUIDFromBytes("$alertClient:$peerId:$id".toByteArray()).toString()

    fun followAlert(value: String) {
        if (value.length != 36) return
        pendingAlert = value
        chatWorkbenches.forEach { it.refresh() }
    }

    private fun deliverAlert(thread: String, item: JSONObject) {
        val root = rootWorkbench
        val source = connection ?: return
        val id = item.string("messageId") ?: return
        val tag = token(thread)
        if (item.optBoolean("read") || root.alertMode == "quiet") {
            app.getSystemService(android.app.NotificationManager::class.java).cancel(tag, 1)
            return
        }
        if (root.pendingAlert == token(id) && threads.any { it.id == thread && !it.archived }) {
            root.pendingAlert = null
            openResult(thread, id)
            return
        }
        if (!shouldAttemptNotification(item, attempts[thread])) return
        attempts[thread] = id
        fun visible() = root.foreground && root.selectedWorkbench === this && activeChat?.id == thread
        val path = "api/conversations/$thread/notifications/delivery"
        val request = JSONObject().put("messageId", id).put("version", item.optInt("version"))
            .put("client", alertClient).put("mode", root.alertMode).put("foreground", visible())
            .put("zone", java.util.TimeZone.getDefault().id)
        if (root.alertNight) request.put("start", 1320).put("end", 480)
        scope.launch {
            try {
                val response = withContext(Dispatchers.IO) { source.call(path, request) }
                if (response.optString("decision") != "deliver" || source !== connection) return@launch
                val current = notifications.optJSONObject(thread)
                val result = if (visible() || root.alertMode == "quiet" || current?.string("messageId") != id ||
                    current.optBoolean("read")) "suppressed" else try {
                    postSystemAlert(app, tag, token(id))
                } catch (_: SecurityException) { "denied" }
                withContext(Dispatchers.IO) { source.call(path, request.put("result", result)) }
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { if (attempts[thread] == id) attempts.remove(thread) }
        }
    }
    var lastOpenedChat by mutableStateOf<ChatKey?>(null)
        private set

    var activeChat by mutableStateOf<ChatKey?>(null)
        private set
    var messageLink by mutableStateOf<ChatMessageLink?>(null)
        private set

    init {
        if (peerId != null && credentials?.deviceId != null) {
            runCatching {
                val cached = JSONArray(local.getString(storagePrefix() + "bots", "[]"))
                bots = List(cached.length()) { Bot(cached.getJSONObject(it)) }
            }
        }
        if (parent == null) scope.launch {
            try {
                val restored = daemon.restore()
                prepareCache(restored)
                credentials = restored
                if (restored != null) {
                    val current = restored
                    val directory = local.getString(directoryKey(current), null)?.let { saved ->
                        runCatching { MobileWorkspace.decode(JSONObject(saved)) }.getOrNull()
                    }
                    if (directory == null) restoreIndex() else updateDirectory(directory)
                    restoreUsageAndQuotas()
                }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                issue = "无法读取配对信息，请重新配对"
            } finally {
                busy = false
            }
            if (credentials != null) reconnect()
        }
    }

    fun clearNotice() { notice = null }
    fun report(message: String) { notice = message }

    fun reconnect() {
        if (unlinking) return
        if (parent == null) {
            reconnectGateway(showProgress = true)
        } else {
            parent.topology?.hosts?.find { it.id == peerId }?.let { bindPeer(it, retry = true) }
            if (!parent.connected) parent.reconnect()
        }
    }

    private fun reconnectGateway(showProgress: Boolean) {
        val current = credentials ?: return
        if (unlinking || connectJob?.isActive == true) return
        detachGateway(if (showProgress) WorkspaceConnection.Connecting else WorkspaceConnection.Offline)
        if (showProgress) {
            issue = null
            loginUrl = null
        }
        connectJob = scope.launch {
            try {
                connectGateway(current)
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                if (error is ApiError && error.status == 401) {
                    unpair(true)
                    return@launch
                }
                issue = message(error)
                loginUrl = (error as? TailnetLogin)?.url?.toString()
                connectionState = WorkspaceConnection.Offline
                scheduleReconnect()
            }
        }
    }

    private suspend fun connectGateway(current: Credentials) {
        val directory = topology
        val gateway = findWorkspaceGateway(current, directory) { candidate ->
            val route = daemon.connect(candidate, verify = candidate.key.isNotBlank())
            val expected = directory?.id?.takeUnless { directory.hosts.size == 1 && candidate.key == current.key }
            MobileGateway(candidate, route, discover(route, candidate, expected, requireWorkspace = directory != null))
        }
        attachGateway(gateway.connection, gateway.candidate, gateway.directory)
    }

    private suspend fun discover(route: Connection, candidate: Credentials, expected: String?, requireWorkspace: Boolean = expected != null): MobileWorkspace? =
        withContext(Dispatchers.IO) {
            val found = try {
                MobileWorkspace.decode(route.probe().call("api/workspace/mobile", JSONObject()))
            } catch (error: ApiError) {
                if (error.status == 404 && !requireWorkspace) return@withContext null
                throw error
            }
            require(expected == null || expected == found.id) { "设备已离开此工作区" }
            val gateway = found.hosts.first { it.id == found.gateway }
            require(candidate.key.isBlank() || gateway.key == candidate.key) { "工作区主机身份不一致" }
            found.copy(hosts = found.hosts.map { host ->
                if (host.id == found.gateway) host.copy(endpoint = host.endpoint ?: candidate.host) else host
            })
        }

    private fun attachGateway(route: Connection, candidate: Credentials, directory: MobileWorkspace?) {
        connection = route
        if (directory != null) {
            updateDirectory(directory)
            gatewayJob = scope.launch {
                while (isActive && connection === route) {
                    delay(3_000)
                    try {
                        val current = discover(route, candidate, directory.id) ?: continue
                        if (connection === route) updateDirectory(current)
                    } catch (error: Exception) {
                        if (error is CancellationException) throw error
                        if (connection === route) {
                            issue = message(error)
                            detachGateway()
                            scheduleReconnect()
                        }
                    }
                }
            }
        }
        listen(route)
        updates.check()
        if (directory == null) refresh()
    }

    private fun updateSources(): List<Connection> {
        val gateway = connection
        val gatewayId = topology?.gateway
        return listOfNotNull(gateway) + peers.values.mapNotNull { peer ->
            peer.connection.takeUnless { gateway != null && peer.peerId == gatewayId }
        }
    }

    private fun updateDirectory(directory: MobileWorkspace) {
        if (topology?.encode()?.toString() != directory.encode().toString()) {
            credentials?.let { current -> local.edit { putString(directoryKey(current), directory.encode().toString()) } }
        }
        topology = directory
        for (host in directory.hosts) {
            val peer = peers.getOrPut(host.id) { Workbench(app, scope, this, host.id, host.key) }
            peer.bindPeer(host)
        }
        val ids = directory.hosts.map(MobileHost::id).toSet()
        peers.keys.filterNot(ids::contains).forEach { id ->
            val removed = peers.remove(id)
            if (removed === selectedPeer) selectedPeer = null
            removed?.forgetCachedHost()
        }
    }

    private fun bindPeer(host: MobileHost, retry: Boolean = false) {
        val endpoint = host.endpoint
        if (!retry && peerEndpoint == endpoint && (eventsJob?.isActive == true || endpoint == null && indexRestored)) return
        eventsJob?.cancel()
        peerEndpoint = endpoint
        connection = null
        connectionState = if (endpoint == null) WorkspaceConnection.Offline else WorkspaceConnection.Connecting
        clearRuns()
        val pairing = credentials ?: return
        eventsJob = scope.launch {
            restoreIndex()
            if (endpoint == null) return@launch
            val candidate = pairing.copy(host = endpoint, key = host.key)
            while (isActive) {
                try {
                    val previous = connection
                    val route = previous ?: daemon.connect(candidate, verify = true)
                    val query = cursor.query()
                    val batch = withContext(Dispatchers.IO) { route.events(host.id, query) }
                    connection = route
                    if (previous == null) {
                        catchup.reset()
                        updates.check()
                    }
                    if (batch.optBoolean("reset")) cursor.read(json("type" to "sync_required"), ::resync)
                    cursor.read(json("type" to "journal", "journalGeneration" to batch.text("journalGeneration"),
                        "maxSeq" to batch.optLong("maxSeq")), ::resync)
                    batch.objects("events").forEach { row -> cursor.read(json("event" to row), ::resync)?.let(::apply) }
                    caughtUp = cursor.caughtUp
                    connectionState = WorkspaceConnection.Connected
                    if (previous == null) refresh()
                } catch (error: Exception) {
                    if (error is CancellationException) throw error
                    if (error is ApiError && error.status == 401) {
                        forgetCachedHost()
                        return@launch
                    }
                    connection = null
                    connectionState = WorkspaceConnection.Offline
                    clearRuns()
                    catchup.cancel()
                    delay(2_500)
                    continue
                }
                if (cursor.caughtUp) delay(1_600)
                else delay(120)
            }
        }
    }

    private fun directoryKey(current: Credentials) = "workspace.directory|${current.key}|${current.deviceId.orEmpty()}"

    private suspend fun prepareCache(credentials: Credentials?) {
        val binding = credentials?.token?.let(::cacheId)
        cache.activate(binding)
        cacheBinding = binding
    }

    private fun cachedHost(): CachedHost? {
        val binding = (parent?.cacheBinding ?: cacheBinding) ?: return null
        val current = credentials ?: return null
        return CachedHost(binding, peerKey ?: current.key.ifBlank { current.host.toString() })
    }

    private suspend fun restoreIndex() {
        if (indexRestored) return
        val host = cachedHost() ?: return
        val stamp = session
        val saved = cache.read(host)
        if (stamp != session) return
        indexRestored = true
        if (saved != null) runCatching {
            applyChatIndex(saved.objects("agents"), saved.getJSONObject("chats"), saved.getJSONObject("channels"), cached = true)
        }
    }

    private fun forgetCachedHost() {
        val host = cachedHost()
        local.edit { remove(storagePrefix() + "bots") }
        reset()
        if (host != null) scope.launch { cache.remove(host) }
    }

    private fun detachGateway(state: WorkspaceConnection = WorkspaceConnection.Offline) {
        gatewayJob?.cancel()
        gatewayJob = null
        socket?.cancel()
        socket = null
        connection = null
        connectionState = state
        clearRuns()
        catchup.cancel()
    }

    private fun scheduleReconnect() {
        scope.launch {
            val current = connectJob
            delay((1L shl reconnects.coerceAtMost(4)) * 1_000)
            if (connection != null || credentials == null || unlinking || current !== connectJob || connectJob?.isActive == true) return@launch
            reconnects++
            reconnectGateway(showProgress = false)
        }
    }

    private fun connectionRejected() {
        if (parent != null) {
            forgetCachedHost()
        }
        else if (topology == null) unpair(true)
        else if (!unlinking && connectJob?.isActive != true) reconnectGateway(showProgress = false)
    }

    fun beginPairing(input: String, address: String = "") {
        if (busy || credentials != null) return
        issue = null
        val request = try {
            PairingRequest.parse(input, address)
        } catch (failure: IllegalArgumentException) {
            issue = failure.message ?: "无法识别配对信息"
            return
        }
        busy = true
        pairingProgress = PairingProgress.Starting
        pairingJob = scope.launch {
            var offeredLogin = false
            try {
                val paired = daemon.pair(request) { progress ->
                    pairingProgress = progress
                    if (progress is PairingProgress.Login && !offeredLogin) {
                        offeredLogin = true
                        browserLogin = progress.url
                    } else if (progress !is PairingProgress.Login) {
                        browserLogin = null
                    }
                }
                reset()
                prepareCache(paired.credentials)
                credentials = paired.credentials
                connectionState = WorkspaceConnection.Connecting
                val directory = discover(paired.connection, paired.credentials, null)
                attachGateway(paired.connection, paired.credentials, directory)
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                issue = when {
                    error is ApiError && error.status == 400 -> "配对码已失效，请在桌面端生成新的二维码"
                    error is ApiError && error.status == 429 -> "配对请求过于频繁，请稍后再试"
                    error is TailnetNotReady -> error.message ?: "Tailscale 暂未就绪"
                    else -> message(error)
                }
                if (credentials != null) {
                    connectionState = WorkspaceConnection.Offline
                    scheduleReconnect()
                }
            } finally {
                browserLogin = null
                pairingProgress = null
                busy = false
            }
        }
    }

    fun browserOpened(url: HttpUrl, opened: Boolean) {
        if (browserLogin == url) browserLogin = null
        if (pairingProgress is PairingProgress.Login) {
            issue = if (opened) null else "无法打开浏览器，请点「打开 Tailscale 登录」重试"
        }
    }

    fun cancelPairing() {
        if (pairingProgress != PairingProgress.Redeeming) pairingJob?.cancel()
    }

    fun unpair(revoked: Boolean = false) {
        if (parent != null) {
            parent.unpair(revoked)
            return
        }
        val previous = credentials ?: return
        if (unlinking) return
        unlinking = true
        unlinkError = null
        val route = connection
        scope.launch {
            try {
                daemon.unlink(previous, route, revoked)
                reset()
                credentials = null
                prepareCache(null)
                local.edit {
                    val prefix = "${previous.host}|${previous.deviceId.orEmpty()}|"
                    remove(directoryKey(previous))
                    local.all.keys.filter {
                        it.startsWith(prefix) || previous.deviceId?.let { id -> it.split('|', limit = 3).getOrNull(1) == id } == true
                    }.forEach { remove(it) }
                }
                issue = if (revoked) "此设备的访问已被撤销，请重新配对" else null
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                unlinkError = message(error)
                loginUrl = (error as? TailnetLogin)?.url?.toString()
            } finally {
                unlinking = false
            }
        }
    }

    private fun reset() {
        session++
        if (parent == null) updates.clear()
        detachGateway()
        eventsJob?.cancel()
        peerEndpoint = null
        peers.values.forEach { it.reset() }
        peers.clear()
        topology = null
        selectedPeer = null
        connectJob?.cancel()
        refreshJob?.cancel()
        refreshJob = null
        refreshAgain = false
        reconnects = 0
        indexRestored = false
        cursor = JournalCursor()
        clearRuns()
        pending.clear()
        approvalDecisions.clear()
        drafts.clear()
        pins.clear()
        opening.clear()
        read.clear()
        groupRepliesSeq.clear()
        transcripts.clear()
        transcriptReloads.clear()
        forcedTranscriptReloads.clear()
        catchup.cancel()
        submittingChats.clear()
        activeChat = null
        lastOpenedChat = null
        bots = emptyList()
        threads = emptyList()
        groups = emptyList()
        taskSnapshot = emptyList()
        promptTasks.clear()
        resourceRevision++
        previews = JSONObject()
        groupPreviews = JSONObject()
        replies = JSONObject()
        attempts.clear()
        notifications = JSONObject()
        if (parent == null) {
            usageJob?.cancel()
            usageJob = null
            usageState = null
            usageBusy = false
            usageFailure = null
            quotasJob?.cancel()
            quotasJob = null
            quotasFetchedAt = 0L
            quotaStates.clear()
            quotaBusy.clear()
        }
    }

    private suspend fun restoreUsageAndQuotas() {
        val host = cachedHost() ?: return
        val stamp = session
        val savedUsage = cache.readNamed(host, "usage-365")
        val savedQuotas = cache.readNamed(host, "quotas")
        if (stamp != session) return
        if (savedUsage != null && usageState == null) {
            usageState = runCatching { UsageReport.fromJson(savedUsage) }.getOrNull()
        }
        if (savedQuotas != null) {
            for (key in savedQuotas.keys()) {
                val sep = key.indexOf('|')
                if (sep <= 0) continue
                val pair = key.substring(0, sep) to key.substring(sep + 1)
                if (pair in quotaStates) continue
                savedQuotas.optJSONObject(key)?.let { obj ->
                    runCatching { QuotaEntry.fromJson(obj) }.getOrNull()?.let { quotaStates[pair] = it }
                }
            }
        }
    }

    fun ensureUsageLoaded() {
        if (parent != null) return parent.ensureUsageLoaded()
        val stale = usageState == null || System.currentTimeMillis() - (usageState?.updatedAtMs ?: 0L) > 60_000L
        if (stale && !usageBusy) refreshUsage()
    }

    fun refreshUsage() {
        if (parent != null) return parent.refreshUsage()
        if (usageJob?.isActive == true) return
        val targets = chatWorkbenches
        if (targets.isEmpty() || targets.none { it.connected }) return
        val stamp = session
        val host = cachedHost()
        usageBusy = true
        usageFailure = null
        usageJob = scope.launch {
            try {
                val results = coroutineScope {
                    targets.map { owner ->
                        async {
                            val name = owner.displayHost ?: owner.hostKey
                            if (!owner.connected) return@async Triple(owner, name, null as JSONObject?)
                            val data = runCatching { owner.resource("api/usage", mapOf("days" to "365")) }
                                .onFailure { if (it is CancellationException) throw it }
                                .getOrNull()
                            Triple(owner, name, data)
                        }
                    }.map { it.await() }
                }
                if (stamp != session) return@launch
                val included = mutableListOf<String>()
                val unavailable = mutableListOf<String>()
                val rows = mutableListOf<UsageRow>()
                var from = ""
                var until = ""
                for ((owner, name, data) in results) {
                    if (data == null) {
                        unavailable.add(name)
                    } else {
                        included.add(name)
                        if (data.text("until") > until) {
                            until = data.text("until")
                            from = data.text("from")
                        }
                        for (row in data.objects("usage")) rows.add(UsageRow.fromApi(row, owner.hostKey, name))
                    }
                }
                if (included.isEmpty()) {
                    if (usageState == null) usageFailure = "无法读取用量数据，请重试"
                } else {
                    val report = UsageReport(from, until, rows, included, unavailable, System.currentTimeMillis())
                    usageState = report
                    usageFailure = null
                    if (host != null) cache.writeNamed(host, "usage-365", report.toJson())
                }
            } finally {
                if (stamp == session) usageBusy = false
            }
        }
    }

    fun ensureQuotasLoaded() {
        if (parent != null) return parent.ensureQuotasLoaded()
        val stale = quotasFetchedAt == 0L || System.currentTimeMillis() - quotasFetchedAt > 60_000L
        if (stale && quotasJob?.isActive != true) refreshQuotas()
    }

    fun refreshQuotas() {
        if (parent != null) return parent.refreshQuotas()
        if (quotasJob?.isActive == true) return
        val targets = chatWorkbenches
        if (targets.isEmpty() || targets.none { it.connected }) return
        val stamp = session
        val host = cachedHost()
        quotasJob = scope.launch {
            try {
                coroutineScope {
                    for (owner in targets) {
                        if (!owner.connected) continue
                        for (provider in quotaProviders) {
                            launch {
                                val key = owner.hostKey to provider
                                quotaBusy[key] = true
                                try {
                                    val data = owner.quotaResource(provider)
                                    if (stamp != session) return@launch
                                    val status = data.text("status")
                                    val prev = quotaStates[key]
                                    if (status == "failed" && prev?.status == "ready") {
                                        quotaStates[key] = prev.copy(stale = true)
                                    } else {
                                        quotaStates[key] = QuotaEntry(data, System.currentTimeMillis(), stale = false, status = status)
                                    }
                                } catch (error: Exception) {
                                    if (error is CancellationException) throw error
                                    if (stamp != session) return@launch
                                    val prev = quotaStates[key]
                                    when {
                                        error is ApiError && error.status == 403 ->
                                            quotaStates[key] = QuotaEntry(json("status" to "unsupported_daemon"), System.currentTimeMillis(), status = "unsupported_daemon")
                                        error is ApiError && error.status == 404 ->
                                            quotaStates[key] = QuotaEntry(json("status" to "unsupported"), System.currentTimeMillis(), status = "unsupported")
                                        prev?.status == "ready" ->
                                            quotaStates[key] = prev.copy(stale = true)
                                        else ->
                                            quotaStates[key] = QuotaEntry(json("status" to "failed"), System.currentTimeMillis(), status = "failed")
                                    }
                                } finally {
                                    if (stamp == session) quotaBusy.remove(key)
                                }
                            }
                        }
                    }
                }
                if (stamp == session) {
                    quotasFetchedAt = System.currentTimeMillis()
                    if (host != null) {
                        val saved = JSONObject()
                        for ((pair, entry) in quotaStates) {
                            if (entry.status == "ready") saved.put("${pair.first}|${pair.second}", entry.toJson())
                        }
                        cache.writeNamed(host, "quotas", saved)
                    }
                }
            } finally {
                if (stamp == session) quotasJob = null
            }
        }
    }

    suspend fun quotaResource(providerId: String): JSONObject {
        val route = connection ?: throw IOException("尚未连接工作区")
        try {
            return withContext(Dispatchers.IO) { route.quota(providerId) }.also {
                if (route !== connection) throw CancellationException("Workspace changed")
            }
        } catch (error: ApiError) {
            if (route === connection && error.status == 401) connectionRejected()
            throw error
        }
    }

    private fun listen(route: Connection) {
        socket = route.socket(cursor, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = onSocket(webSocket) {
                connectionState = WorkspaceConnection.Connected
                reconnects = 0
                issue = null
                catchup.reset()
                if (topology == null) refresh()
            }

            override fun onMessage(webSocket: WebSocket, text: String) = onSocket(webSocket) {
                val frame = runCatching { JSONObject(text) }.getOrNull() ?: return@onSocket
                val event = cursor.read(frame, ::resync)
                caughtUp = cursor.caughtUp
                if (topology == null || event?.type == "android_update_published") event?.let(::apply)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
                lost(webSocket, code == 4003)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                lost(webSocket, response?.code == 401)
        })
    }

    private fun onSocket(source: WebSocket, operation: () -> Unit) {
        scope.launch { if (source === socket) operation() }
    }

    private fun lost(source: WebSocket, revoked: Boolean) = onSocket(source) {
        if (unlinking) {
            socket = null
            connectionState = WorkspaceConnection.Offline
            return@onSocket
        }
        if (revoked && topology == null) {
            unpair(true)
        } else {
            detachGateway()
            scheduleReconnect()
        }
    }

    private fun clearRuns() {
        caughtUp = false
        threads = threads.map { it.copy(runId = null) }
        runs.clear()
        reactions.clear()
    }

    private fun resync() {
        pending.clear()
        approvalDecisions.clear()
        clearRuns()
        catchup.reset()
        promptTasks.clear()
        if (topology == null) {
            resetRead()
            refresh()
        }
    }

    private fun apply(event: Event) {
        val data = event.payload
        val conversation = event.conversationId
        val run = event.runId
        when (event.type) {
            "approval_requested", "human_interrupt" -> Pending.from(event)?.let { pending[it.id] = it }
            "approval_resolved" -> {
                val approval = data.optJSONObject("approval")
                (approval?.string("id") ?: data.string("approvalId"))?.let { id ->
                    pending.remove(id)
                    if (cursor.caughtUp) recordApprovalDecision(id, approval?.string("status"))
                }
                if (cursor.caughtUp) activeChat?.let { load(it) }
            }
            "run_started" -> if (conversation != null && run != null) {
                reactions.remove(conversation)
                runs[conversation] = LiveReply(run)
            }
            "tool_call", "tool_update", "plan_updated" -> if (conversation != null) {
                val current = runs[conversation]
                if (current != null && current.id == run) runs[conversation] = current.updateSteps(data)
            }
            "message_delta" -> if (conversation != null && run != null) {
                val current = runs[conversation]?.takeIf { it.id == run } ?: LiveReply(run)
                runs[conversation] = current.append(data.string("itemId"), data.text("delta"))
            }
            "a2ui_surface" -> if (conversation != null && run != null) {
                val current = runs[conversation]?.takeIf { it.id == run } ?: LiveReply(run)
                val surface = data.optJSONObject("surface")
                val surfaces = when {
                    surface != null -> current.surfaces + (surface.text("surfaceId") to surface)
                    data.optBoolean("deleted") -> current.surfaces - data.text("surfaceId")
                    else -> current.surfaces
                }
                runs[conversation] = current.copy(surfaces = surfaces)
            }
            "run_finished", "run_cancelled", "run_failed" -> {
                if (conversation != null && run != null && threads.any { it.id == conversation && it.runId == run }) {
                    threads = threads.map { if (it.id == conversation) it.copy(runId = null) else it }
                }
                if (conversation != null && run != null && runs[conversation]?.id == run) {
                    runs.remove(conversation)
                    if (cursor.caughtUp && event.type != "run_cancelled") {
                        val reaction = run to if (event.type == "run_failed") "error" else "success"
                        reactions[conversation] = reaction
                        scope.launch {
                            delay(2_450)
                            if (reactions[conversation] === reaction) reactions.remove(conversation)
                        }
                    }
                }
                if (run != null) pending.values.filter { it.run == run }.forEach { pending.remove(it.id) }
                if (event.type == "run_failed" && activeChat?.id == conversation && cursor.caughtUp) {
                    notice = data.string("message") ?: data.string("error") ?: "本次运行失败"
                }
                if (cursor.caughtUp) resourceRevision++
                refresh()
            }
            "task_updated" -> {
                data.optJSONObject("task")?.let { task ->
                    val id = task.text("id")
                    // Prompt runs are created in RUNNING. Explicit tasks first publish CREATED or QUEUED.
                    if (id.isNotBlank() && id !in promptTasks) {
                        promptTasks[id] = run != null && task.text("status") == "RUNNING" &&
                            task.optInt("attemptCount") == 1 && task.text("createdAt") == task.text("updatedAt")
                    }
                    if (cursor.caughtUp) resourceRevision++
                }
                refresh()
            }
            "channel_updated" -> {
                val id = data.optJSONObject("channel")?.string("id")
                val message = data.optJSONObject("message")
                if (id != null && message?.string("authorAgentId") != null) {
                    groupRepliesSeq[id] = event.seq
                    val chat = ChatKey(id, group = true)
                    if (chat == activeChat) markRead(chat)
                }
                refresh()
            }
            "message_added", "thread_updated" -> refresh()
            "workspace_updated" -> if (conversation != null && needsNotificationRefresh(data, notifications.optJSONObject(conversation))) refresh()
            "routine_updated", "outcome_updated", "skill_updated", "device_updated" -> resourceRevision++
            "android_update_published" -> updates.publication(data.text("applicationId"), data.optLong("versionCode"))
        }
    }

    fun refresh() {
        if (connection == null) return
        if (refreshJob?.isActive == true) {
            refreshAgain = true
            return
        }
        refreshJob = scope.launch {
            do {
                refreshAgain = false
                delay(160)
                val route = connection ?: break
                try {
                    coroutineScope {
                        val agents = async(Dispatchers.IO) { route.call("api/agents").objects("agents") }
                        val chats = async(Dispatchers.IO) { route.call("api/conversations", query = mapOf(
                            "threads" to "1", "previews" to "1", "replies" to "1",
                        )) }
                        val channels = async(Dispatchers.IO) { route.call("api/channels", query = mapOf("previews" to "1")) }
                        val work = async(Dispatchers.IO) { route.call("api/tasks").objects("tasks") }
                        val agentList = agents.await()
                        val chatList = chats.await()
                        val channelList = channels.await()
                        val taskList = work.await()
                        if (route !== connection) return@coroutineScope
                        applyChatIndex(agentList, chatList, channelList)
                        taskSnapshot = taskList
                        activeChat?.let { chat ->
                            val targetSeq = expectedSeq(chat)
                            if (!chat.group && targetSeq > latestVisibleMessageSeq(transcript(chat).messages)) {
                                catchup.schedule(catchupKey(chat), targetSeq, inFlight = true) {}
                            }
                            load(chat)
                            markRead(chat)
                        }
                        if (connected) issue = null
                        cachedHost()?.let {
                            val saved = cache.write(it, json("agents" to JSONArray(agentList), "chats" to chatList, "channels" to channelList))
                            if (saved && route === connection && peerId != null) local.edit { remove(storagePrefix() + "bots") }
                        }
                    }
                } catch (error: Exception) {
                    if (error is CancellationException) throw error
                    if (route === connection) fail(error, global = true)
                }
            } while (refreshAgain)
        }
    }

    private fun applyChatIndex(agents: List<JSONObject>, chats: JSONObject, channels: JSONObject, cached: Boolean = false) {
        val meta = chats.objects("threads").associateBy { it.text("id") }
        val nextBots = agents.map(::Bot)
        val nextThreads = chats.objects("conversations").map {
            Thread(it, meta[it.text("id")], cached)
        }
        val nextGroups = channels.objects("channels").filter { it.string("archivedAt") == null }.map(::Group)
        bots = nextBots
        threads = nextThreads
        groups = nextGroups
        previews = chats.optJSONObject("previews") ?: JSONObject()
        groupPreviews = channels.optJSONObject("previews") ?: JSONObject()
        replies = chats.optJSONObject("replySeqs") ?: JSONObject()
        notifications = chats.optJSONObject("notifications") ?: JSONObject()
        notifications.keys().forEach { id ->
            val item = notifications.optJSONObject(id) ?: return@forEach
            if (!cached) deliverAlert(id, item)
            val key = key(ChatKey(id, group = false), "read")
            if (item.optBoolean("read") && item.optLong("seq") > (read[key] ?: local.getLong(key, 0L))) {
                read[key] = item.optLong("seq")
                local.edit { putLong(key, item.optLong("seq")) }
            }
        }
    }

    fun main(botId: String): Thread? = threads.filter {
        it.botId == botId && it.kind == "main" && !it.archived
    }.maxByOrNull(Thread::updated)

    fun workspaces(botId: String): List<Thread> = threads.listedWorkspaces(botId)

    private fun visibleThreads(botId: String) = threads.filter { it.botId == botId && it.kind != "channel" && !it.archived && !it.temporary }

    fun sidebarThread(botId: String): Thread? {
        val choices = visibleThreads(botId)
        val current = (activeChat ?: lastOpenedChat)?.takeUnless { it.group }
        return choices.find { it.id == current?.id } ?: main(botId) ?: choices.maxByOrNull(Thread::updated)
    }

    fun assistantUnread(botId: String): Boolean = visibleThreads(botId).any(::unread)

    fun preview(thread: Thread?): String {
        val row = previews.optJSONObject(thread?.id.orEmpty()) ?: return ""
        return row.text("content").ifBlank { row.optInt("attachmentCount").takeIf { it > 0 }?.let { "$it 个附件" }.orEmpty() }
    }

    fun preview(group: Group): String = groupPreviews.text(group.id)

    fun group(chat: ChatKey): Group? = groups.find { it.id == chat.id }

    fun groupMembers(group: Group?): List<Bot> =
        group?.members.orEmpty().mapNotNull { id -> botWithAddress(id)?.let { if (it.id == id) it else it.copy(id = id) } }

    fun allWorkspaceBots(includePaused: Boolean = false, includeDot: Boolean = false): List<WorkspaceBotOption> {
        val root = parent ?: this
        return root.chatWorkbenches.flatMap { owner ->
            owner.bots.filter { bot ->
                (includePaused || bot.status != "paused") &&
                    (includeDot || bot.provider != "external-dot-mcp")
            }.map { bot ->
                val addressed = if (owner === this) bot.id else "${owner.hostKey}~${bot.id}"
                WorkspaceBotOption(addressed, if (bot.id == addressed) bot else bot.copy(id = addressed), owner.displayHost.takeIf { owner !== this })
            }
        }
    }

    fun groupThread(group: Group, botId: String): Thread? =
        threads.find { it.kind == "channel" && it.spaceId == group.spaceId && it.botId == botId }

    fun acceptBot(response: JSONObject) {
        val bot = response.optJSONObject("agent")?.let(::Bot) ?: return
        bots = bots.map { if (it.id == bot.id) bot else it }
    }

    fun acceptGroup(response: JSONObject) {
        val channel = response.optJSONObject("channel") ?: return
        val group = Group(channel)
        groups = groups.mapNotNull {
            if (it.id != group.id) it else group.takeIf { channel.string("archivedAt") == null }
        }
    }

    fun avatarState(bot: Bot?, chat: ChatKey? = null): String {
        if (!connected || bot?.status == "paused") return "sleep"
        val ids = if (chat != null) listOf(chat.id) else threads.filter { it.botId == bot?.id }.map { it.id }
        if (pending.values.any { it.conversationId in ids }) return "waiting"
        val active = ids.firstOrNull { reactions[it] == null && isRunning(ChatKey(it)) }
        if (active != null) {
            val current = live(ChatKey(active))
            return if (current != null && (current.working || current.parts.isNotEmpty() || current.surfaces.isNotEmpty())) "working" else "thinking"
        }
        return ids.firstNotNullOfOrNull { reactions[it]?.second } ?: "idle"
    }

    fun assistantRunning(botId: String): Boolean =
        threads.any { it.botId == botId && isRunning(ChatKey(it.id)) }

    fun bot(chat: ChatKey): Bot? =
        threads.find { it.id == chat.id }?.let { thread -> bots.find { it.id == thread.botId } }

    fun source(conversationId: String): ChatKey {
        val thread = threads.find { it.id == conversationId && it.kind == "channel" }
        val group = thread?.spaceId?.let { space -> groups.find { it.spaceId == space } }
        return group?.let { ChatKey(it.id, group = true) } ?: ChatKey(conversationId)
    }

    fun title(chat: ChatKey): String = if (chat.group) {
        groups.find { it.id == chat.id }?.name ?: "群聊"
    } else bot(chat)?.name ?: threads.find { it.id == chat.id }?.title ?: "对话"

    fun isRunning(chat: ChatKey): Boolean =
        connected && !chat.group && activeRunId(chat) != null

    private fun activeRunId(chat: ChatKey) = live(chat)?.id ?: threads.find { it.id == chat.id }?.runId

    fun live(chat: ChatKey): LiveReply? {
        val reply = runs[chat.id] ?: return null
        val serverRun = if (caughtUp) null else threads.find { it.id == chat.id }?.runId
        return reply.takeIf { it.visibleDuringSync(caughtUp, serverRun) }
    }

    fun groupReplies(chat: ChatKey): List<Pair<Thread, LiveReply>> {
        if (!chat.group) return emptyList()
        val space = groups.find { it.id == chat.id }?.spaceId ?: return emptyList()
        return threads.filter { it.kind == "channel" && it.spaceId == space }.mapNotNull { thread ->
            live(ChatKey(thread.id))?.let { thread to it }
        }
    }

    fun transcript(chat: ChatKey) = transcripts[chat] ?: Transcript()

    fun approvalStatus(id: String, snapshot: JSONObject?): String? =
        approvalDecisions[id] ?: snapshot?.string("status") ?: if (id in pending) "pending" else null

    fun pendingApproval(id: String, snapshot: JSONObject?): Pending? =
        if (approvalStatus(id, snapshot) == "pending") pending[id] ?: snapshot?.let { Pending.from(it) } else null

    private fun recordApprovalDecision(id: String, status: String?) {
        if (status != "approved" && status != "rejected") return
        pending.remove(id)
        approvalDecisions[id] = status
        if (approvalDecisions.size > 128) approvalDecisions.remove(approvalDecisions.keys.first { it != id })
    }

    private val unreadAnchors = mutableStateMapOf<ChatKey, String>()
    private val pendingUnreadSeq = mutableMapOf<ChatKey, Long>()
    private val draftAttachments = mutableStateMapOf<String, List<DraftAttachment>>()
    private val pinnedWorkspaces = mutableStateMapOf<String, Boolean>()

    fun firstUnreadMessageId(chat: ChatKey): String? = unreadAnchors[chat]

    fun open(chat: ChatKey, link: ChatMessageLink? = null) {
        parent?.let { owner ->
            if (owner.selectedPeer !== this) owner.selectedWorkbench.leave()
            owner.selectedPeer = this
        }
        if (activeChat != chat) catchup.cancel()
        val readKey = key(chat, "read")
        val prevSeq = read[readKey] ?: local.getLong(readKey, 0L)
        val hasUnread = if (chat.group) group(chat)?.let(::groupUnread) == true
            else threads.find { it.id == chat.id }?.let(::unread) == true
        if (hasUnread) {
            pendingUnreadSeq[chat] = prevSeq
            unreadAnchors.remove(chat)
        } else {
            pendingUnreadSeq.remove(chat)
            unreadAnchors.remove(chat)
        }
        messageLink = link
        activeChat = chat
        lastOpenedChat = chat
        load(chat)
        markRead(chat)
    }

    fun clearMessageLink() { messageLink = null }

    fun openResult(conversationId: String, messageId: String?) {
        val chat = source(conversationId)
        open(chat, messageId?.let { ChatMessageLink(chat, it, "", "reply", null) })
    }

    fun leave() {
        catchup.cancel()
        activeChat?.let {
            unreadAnchors.remove(it)
            pendingUnreadSeq.remove(it)
        }
        activeChat = null
        messageLink = null
    }

    fun botWithAddress(id: String): Bot? {
        val parts = id.split('~', limit = 2)
        if (parts.size == 1) return bots.find { it.id == id }
        val host = (parent ?: this).peers[parts[0]]
        return host?.bots?.find { it.id == parts[1] }
    }

    fun openCreatedBot(result: JSONObject) {
        val bot = Bot(result.getJSONObject("agent"))
        bots = bots.filterNot { it.id == bot.id } + bot
        val conversation = result.optJSONObject("conversation")
        if (conversation == null) {
            open(bot)
            return
        }
        val thread = Thread(conversation, result.optJSONObject("thread"))
        threads = threads.filterNot { it.id == thread.id } + thread
        open(ChatKey(thread.id))
    }

    fun open(bot: Bot) {
        val existing = main(bot.id)
        if (existing != null) {
            open(ChatKey(existing.id))
            return
        }
        if (!opening.add(bot.id)) return
        mutate("api/conversations", json("agentId" to bot.id, "title" to bot.name), done = { opening.remove(bot.id) }) {
            val row = it.getJSONObject("conversation")
            val thread = Thread(row, it.optJSONObject("thread"))
            threads = threads + thread
            open(ChatKey(thread.id))
        }
    }

    private fun storagePrefix(): String {
        val host = if (peerId == null || peerKey == credentials?.key) credentials?.host else peerId
        return "$host|${credentials?.deviceId.orEmpty()}|"
    }

    private fun key(chat: ChatKey, item: String) = storagePrefix() + "$item|${chat.group}|${chat.id}"

    fun draft(chat: ChatKey): String {
        val key = key(chat, "draft")
        return drafts[key] ?: local.getString(key, "").orEmpty()
    }

    fun draft(chat: ChatKey, value: String) {
        val key = key(chat, "draft")
        drafts[key] = value
        local.edit { putString(key, value) }
    }

    fun attachments(chat: ChatKey): List<DraftAttachment> = draftAttachments[key(chat, "attachments")].orEmpty()

    fun addAttachments(chat: ChatKey, files: List<DraftAttachment>) {
        if (files.isEmpty()) return
        val slot = key(chat, "attachments")
        val existing = draftAttachments[slot].orEmpty()
        val seen = existing.map(DraftAttachment::id).toHashSet()
        draftAttachments[slot] = (existing + files.filter { seen.add(it.id) }).take(MAX_CHAT_ATTACHMENTS)
    }

    fun removeAttachment(chat: ChatKey, id: String) {
        val slot = key(chat, "attachments")
        val updated = draftAttachments[slot].orEmpty().filterNot { it.id == id }
        if (updated.isEmpty()) draftAttachments.remove(slot) else draftAttachments[slot] = updated
    }

    fun clearAttachments(chat: ChatKey) {
        draftAttachments.remove(key(chat, "attachments"))
    }

    fun pinnedWorkspace(thread: Thread): Boolean {
        val key = storagePrefix() + "pin-ws|${thread.id}"
        return pinnedWorkspaces[key] ?: local.getBoolean(key, false)
    }

    fun togglePinWorkspace(thread: Thread) {
        val key = storagePrefix() + "pin-ws|${thread.id}"
        val value = !pinnedWorkspace(thread)
        pinnedWorkspaces[key] = value
        local.edit { putBoolean(key, value) }
    }

    fun pinned(bot: Bot): Boolean {
        val key = key(ChatKey(bot.id), "pinned")
        return pins[key] ?: local.getBoolean(key, false)
    }

    fun pin(bot: Bot) {
        val key = key(ChatKey(bot.id), "pinned")
        val value = !pinned(bot)
        pins[key] = value
        local.edit { putBoolean(key, value) }
    }

    fun anchor(chat: ChatKey): Pair<String, Int>? {
        val key = key(chat, "anchor")
        val id = local.getString(key, null) ?: return null
        return id to local.getInt("$key|offset", 0)
    }

    fun saveAnchor(chat: ChatKey, id: String?, offset: Int) {
        val key = key(chat, "anchor")
        local.edit {
            if (id == null) {
                remove(key)
                remove("$key|offset")
            } else {
                putString(key, id)
                putInt("$key|offset", offset)
            }
        }
    }

    fun unread(thread: Thread): Boolean {
        val key = key(ChatKey(thread.id), "read")
        return replies.optLong(thread.id) > (read[key] ?: local.getLong(key, 0L))
    }

    fun groupUnread(group: Group): Boolean {
        val chat = ChatKey(group.id, group = true)
        val readKey = key(chat, "read")
        return (groupRepliesSeq[group.id] ?: 0) > (read[readKey] ?: local.getLong(readKey, 0))
    }

    private fun markRead(chat: ChatKey) {
        val key = key(chat, "read")
        val seq = if (chat.group) groupRepliesSeq[chat.id] ?: return else replies.optLong(chat.id)
        if (seq <= (read[key] ?: local.getLong(key, 0L))) return
        read[key] = seq
        local.edit { putLong(key, seq) }
    }

    private fun resetRead() {
        read.clear()
        groupRepliesSeq.clear()
        val prefix = storagePrefix() + "read|"
        local.edit { local.all.keys.filter { it.startsWith(prefix) }.forEach { remove(it) } }
    }

    private fun catchupKey(chat: ChatKey) = ChatCatchupKey(hostKey, chat)

    private fun expectedSeq(chat: ChatKey) = if (chat.group) 0L else expectedSummarySeq(previews, replies, chat.id)

    fun onForeground() {
        val target = selectedWorkbench
        target.activeChat?.let(target::revalidateChat) ?: if (connected || peers.values.any { it.connected }) {
            chatWorkbenches.forEach { if (it.connected) it.refresh() }
        } else {
            reconnect()
        }
    }

    fun revalidateChat(chat: ChatKey) {
        if (!chat.group) catchup.reset(catchupKey(chat))
        if (connection != null) {
            refresh()
            load(chat, force = true)
        } else {
            reconnect()
        }
    }

    fun load(chat: ChatKey, earlier: Boolean = false, force: Boolean = false) {
        val current = transcript(chat)
        val before = if (earlier) current.before ?: return else null
        if (earlier && !connected) return
        if (force && !earlier && !chat.group) catchup.reset(catchupKey(chat))
        if (current.working) {
            if (!earlier) {
                transcriptReloads.add(chat)
                if (force) forcedTranscriptReloads.add(chat)
            }
            return
        }
        val stamp = session
        val host = cachedHost()
        val requestHistoryVersion = if (!earlier && !chat.group) current.historyVersion else null
        transcripts[chat] = current.copy(working = true, error = null)
        scope.launch {
            var route: Connection? = null
            var catchupTargetSeq: Long? = null
            try {
                if (!current.loaded && host != null) {
                    val saved = cache.read(host, chat)?.let { runCatching { it.cachedTranscript(chat.group) }.getOrNull() }
                    if (stamp != session) return@launch
                    if (saved != null) transcripts[chat] = saved.copy(working = true)
                }
                val source = connection ?: return@launch
                route = source
                val result = withContext(Dispatchers.IO) {
                    source.call(
                        if (chat.group) "api/channels/${chat.id}" else "api/conversations/${chat.id}/messages",
                        query = transcriptQuery(chat, requestHistoryVersion, before),
                    )
                }
                if (stamp != session || route !== connection) return@launch
                val previous = transcript(chat)
                val reconciled = reconcileTranscriptResponse(
                    chat = chat,
                    earlier = earlier,
                    previous = previous,
                    requestHistoryVersion = requestHistoryVersion,
                    result = result,
                    expectedSeq = expectedSeq(chat),
                )
                when (reconciled) {
                    is TranscriptReconciliation.RejectMismatch -> {
                        catchupTargetSeq = reconciled.catchupTargetSeq
                    }
                    is TranscriptReconciliation.KeepPrevious -> {
                        catchupTargetSeq = reconciled.catchupTargetSeq
                        if (catchupTargetSeq == null && !earlier && !chat.group) catchup.markCaughtUp(catchupKey(chat))
                    }
                    is TranscriptReconciliation.Apply -> {
                        val updated = reconciled.transcript
                        catchupTargetSeq = reconciled.catchupTargetSeq
                        transcripts[chat] = updated
                        if (catchupTargetSeq == null && !earlier && !chat.group) catchup.markCaughtUp(catchupKey(chat))
                        val notification = notifications.optJSONObject(chat.id)
                        if (rootWorkbench.foreground && !earlier && !chat.group && activeChat == chat && notification != null && !notification.optBoolean("read")
                            && updated.messages.any { it.id == notification.optString("messageId") }) {
                            val messageId = notification.optString("messageId")
                            scope.launch {
                                try {
                                    if (stamp == session && source === connection) withContext(Dispatchers.IO) {
                                        source.call("api/conversations/${chat.id}/notifications/read", JSONObject().put("messageId", messageId))
                                    }
                                } catch (e: CancellationException) { throw e }
                                catch (_: Exception) { /* Reconcile on next refresh. */ }
                            }
                        }
                        val prevSeq = pendingUnreadSeq[chat]
                        if (!earlier && prevSeq != null && unreadAnchors[chat] == null) {
                            val anchor = updated.messages.firstOrNull { !it.mine && (it.sequence ?: 0L) > prevSeq }
                            if (anchor != null) {
                                unreadAnchors[chat] = anchor.rowId
                                pendingUnreadSeq.remove(chat)
                            } else if (updated.messages.isNotEmpty() && updated.messages.none { (it.sequence ?: 0L) > prevSeq }) {
                                pendingUnreadSeq.remove(chat)
                            }
                        }
                        if (host != null) cache.writeTranscript(host, chat, updated)
                    }
                }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                if (stamp == session && route === connection) {
                    when {
                        error is ApiError && error.status == 401 -> connectionRejected()
                        error is ApiError && error.status in setOf(403, 404) -> {
                            catchup.cancel(catchupKey(chat))
                            transcripts[chat] = Transcript(error = message(error))
                            if (host != null) cache.remove(host, chat)
                        }
                        else -> {
                            transcripts[chat] = transcript(chat).copy(error = message(error))
                            if (!earlier && !chat.group && activeChat == chat) {
                                catchupTargetSeq = maxOf(expectedSeq(chat), 1L)
                            }
                        }
                    }
                }
            } finally {
                if (stamp == session) {
                    val updated = transcript(chat)
                    if (updated.working) transcripts[chat] = updated.copy(working = false)
                    val reload = transcriptReloads.remove(chat)
                    val forceReload = forcedTranscriptReloads.remove(chat)
                    if (reload && connection != null) {
                        load(chat, force = forceReload)
                    } else if (catchupTargetSeq != null && !earlier && !chat.group && activeChat == chat && connection != null) {
                        catchup.schedule(catchupKey(chat), catchupTargetSeq, inFlight = false) {
                            if (activeChat == chat && connection != null) load(chat)
                        }
                    }
                }
            }
        }
    }

    private val submittingChats = mutableStateMapOf<ChatKey, String>()
    private val stoppingChats = mutableStateMapOf<ChatKey, Boolean>()
    fun sending(chat: ChatKey) = chat in submittingChats
    fun stopping(chat: ChatKey) = chat in stoppingChats

    fun send(
        chat: ChatKey,
        value: String,
        files: List<DraftAttachment>,
        replyTo: MessageReference?,
        followUpMode: String? = null,
        accepted: () -> Unit,
    ) {
        val running = isRunning(chat)
        if ((value.isBlank() && files.isEmpty()) || sending(chat) || (chat.group && running)) return
        if (!chat.group && running && followUpMode == null) return
        val request = json("content" to value.trim())
        if (files.isNotEmpty()) request.put("attachments", JSONArray(files.map(DraftAttachment::toRequestJson)))
        replyTo?.writeTo(request)
        val runId = UUID.randomUUID().toString()
        if (chat.group) {
            request.put("requestId", runId)
        } else {
            request.put("runId", runId)
            if (running && followUpMode != null) {
                request.put("allowFollowUp", true)
                request.put("followUpMode", followUpMode)
            }
        }
        val sentIds = files.map(DraftAttachment::id).toSet()
        submittingChats[chat] = runId
        val path = if (chat.group) "api/channels/${chat.id}/messages" else "api/conversations/${chat.id}/prompt"
        mutate(path, request, done = { submittingChats.remove(chat) }) {
            if (draft(chat) == value) draft(chat, "")
            if (sentIds.isNotEmpty()) {
                val slot = key(chat, "attachments")
                val remaining = draftAttachments[slot].orEmpty().filterNot { it.id in sentIds }
                if (remaining.isEmpty()) draftAttachments.remove(slot) else draftAttachments[slot] = remaining
            }
            unreadAnchors.remove(chat)
            pendingUnreadSeq.remove(chat)
            accepted()
            load(chat)
        }
    }

    fun steerQueued(chat: ChatKey, requestId: String, runId: String) {
        if (chat.group || !connected) return
        mutate("api/conversations/${chat.id}/steer-queued", json("requestId" to requestId, "runId" to runId)) {
            load(chat)
        }
    }

    fun stopChannel(chat: ChatKey) {
        if (!chat.group || stopping(chat)) return
        stoppingChats[chat] = true
        mutate("api/channels/${chat.id}/stop", null, done = { stoppingChats.remove(chat) }) {
            load(chat)
        }
    }

    fun retryChannelMember(chat: ChatKey, prompt: String, agentId: String) {
        if (!chat.group || !connected) return
        mutate("api/channels/${chat.id}/retry", json("prompt" to prompt, "agentId" to agentId)) {
            load(chat)
        }
    }

    fun switchWorkspaceRuntime(
        chat: ChatKey,
        override: RuntimeOverride?,
        done: () -> Unit = {},
        onError: (String) -> Unit = {},
        applied: () -> Unit = {},
    ) {
        mutate(
            "api/conversations/${chat.id}/runtime",
            json("runtime" to (override?.toRequestJson() ?: JSONObject.NULL)),
            method = "PATCH",
            done = done,
            onError = onError,
        ) { result ->
            val updated = result.optJSONObject("conversation")
            val nextOverride = RuntimeOverride.from(updated?.optJSONObject("runtimeOverride"))
            threads = threads.map { row -> if (row.id == chat.id) row.copy(runtimeOverride = nextOverride) else row }
            applied()
        }
    }

    suspend fun readCachedMeta(name: String): JSONObject? = cachedHost()?.let { cache.readNamed(it, name) }

    suspend fun writeCachedMeta(name: String, value: JSONObject) {
        cachedHost()?.let { cache.writeNamed(it, name, value) }
    }

    fun stop(chat: ChatKey) {
        if (chat.group || stopping(chat)) return
        val runId = submittingChats[chat] ?: activeRunId(chat) ?: return
        stoppingChats[chat] = true
        mutate("api/conversations/${chat.id}/cancel", json("runId" to runId), done = { stoppingChats.remove(chat) })
    }

    fun reprocess(chat: ChatKey, message: Message, content: String, done: () -> Unit, error: (String) -> Unit, accepted: () -> Unit) {
        mutate(
            "api/conversations/${chat.id}/messages/${message.id}/reprocess",
            json("content" to content.trim(), "expectedRunId" to message.run),
            done = done, onError = error,
        ) {
            accepted()
            load(chat)
        }
    }

    fun createWorkspace(
        chat: ChatKey, title: String, branchMessageId: String? = null,
        done: () -> Unit = {}, error: ((String) -> Unit)? = null, opened: () -> Unit = {},
    ) = mutate(
        "api/conversations/${chat.id}/side-threads", json("title" to title).apply {
            branchMessageId?.let { put("branchMessageId", it) }
        }, done = done, onError = error,
    ) {
        val thread = Thread(it.getJSONObject("conversation"), it.getJSONObject("thread"))
        threads = threads.filterNot { row -> row.id == thread.id } + thread
        open(ChatKey(thread.id))
        opened()
    }

    fun setWorkspaceArchive(chat: ChatKey, archived: Boolean? = null, autoArchive: Boolean? = null, applied: () -> Unit = {}) = mutate(
        "api/conversations/${chat.id}/archive", JSONObject().apply {
            archived?.let { put("archived", it) }
            autoArchive?.let { put("autoArchive", it) }
        }, method = "PATCH",
    ) { result ->
        val current = threads.find { it.id == chat.id }
        val updated = result.getJSONObject("thread")
        threads = threads.map { if (it.id == chat.id) it.copy(
            archived = updated.string("archivedAt") != null,
            autoArchive = updated.opt("autoArchive") as? Boolean,
        ) else it }
        if (archived == true && activeChat == chat) current?.let { main(it.botId) }?.let { open(ChatKey(it.id)) }
        applied()
    }

    suspend fun resource(path: String, query: Map<String, String> = emptyMap()): JSONObject {
        val route = connection ?: throw IOException("尚未连接工作区")
        try {
            return withContext(Dispatchers.IO) { route.call(path, query = query) }.also {
                if (route !== connection) throw CancellationException("Workspace changed")
            }
        } catch (error: ApiError) {
            if (route === connection && error.status == 401) connectionRejected()
            throw error
        }
    }

    private fun artifactConnection(id: String): Connection? =
        peerScopedConnection(id).first

    private fun peerScopedConnection(id: String): Pair<Connection?, String> =
        if ('~' in id) {
            val host = id.substringBefore('~')
            val raw = id.substringAfter('~')
            (parent ?: this).peers[host]?.connection to raw
        } else {
            connection to id
        }

    internal fun resolveArtifactStream(id: String): Pair<Connection, String>? {
        val (route, rawId) = peerScopedConnection(id)
        if (route == null || rawId.isBlank()) return null
        return route to "api/artifacts/$rawId"
    }

    suspend fun readImagePreview(id: String, maxSide: Int): androidx.compose.ui.graphics.ImageBitmap? {
        val (route, rawId) = peerScopedConnection(id)
        if (route == null || rawId.isBlank()) return null
        val result = withContext(Dispatchers.IO) { route.readImageCancellable(rawId, maxSide) }
        return result.takeIf { route === artifactConnection(id) }
    }

    suspend fun loadArtifactPreview(file: JSONObject): ArtifactPreviewState {
        val id = file.text("id")
        val name = file.string("displayName") ?: file.text("name").ifBlank { "附件" }
        val mimeType = file.string("mimeType")?.substringBefore(';')?.trim()?.takeIf(String::isNotBlank)
            ?: "application/octet-stream"
        val sizeBytes = ((file.opt("sizeBytes") as? Number)?.toLong()
            ?: (file.opt("size") as? Number)?.toLong())
            ?.takeIf { it >= 0L }
        val (route, rawId) = peerScopedConnection(id)
        if (route == null || rawId.isBlank()) {
            return ArtifactPreviewState.Failed(null, "尚未连接工作区，无法预览附件")
        }
        val streamPath = "api/artifacts/$rawId"
        val kind = classifyPreviewKind(name, mimeType)
        if (kind == PreviewKind.AUDIO || kind == PreviewKind.VIDEO) {
            return ArtifactPreviewState.MediaStream(
                route = route,
                streamPath = streamPath,
                name = name,
                mimeType = mimeType,
                sizeBytes = sizeBytes,
                artifactId = id,
            )
        }
        if (kind == PreviewKind.BINARY) {
            return ArtifactPreviewState.Binary(
                artifactId = id,
                name = name,
                mimeType = mimeType,
                sizeBytes = sizeBytes,
            )
        }
        return try {
            withContext(Dispatchers.IO) {
                if (kind == PreviewKind.IMAGE) {
                    val bitmap = route.readImageCancellable(rawId, 3072)
                        ?: return@withContext ArtifactPreviewState.Failed(413, formatMessageFileError(413, null))
                    return@withContext ArtifactPreviewState.Ready(
                        artifactId = id,
                        name = name,
                        mimeType = mimeType,
                        bytes = null,
                        textContent = null,
                        image = bitmap,
                        sizeBytes = sizeBytes,
                    )
                }
                val bytes = route.readPathBytesCancellable(streamPath)
                    ?: return@withContext ArtifactPreviewState.Failed(413, formatMessageFileError(413, null))
                val textContent = decodePreviewText(bytes, mimeType)
                if (textContent == null) {
                    ArtifactPreviewState.Binary(
                        artifactId = id,
                        name = name,
                        mimeType = mimeType,
                        sizeBytes = sizeBytes ?: bytes.size.toLong(),
                    )
                } else {
                    ArtifactPreviewState.Ready(
                        artifactId = id,
                        name = name,
                        mimeType = mimeType,
                        bytes = bytes,
                        textContent = textContent,
                        image = null,
                        sizeBytes = sizeBytes ?: bytes.size.toLong(),
                    )
                }
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: ApiError) {
            if (route === connection && error.status == 401) connectionRejected()
            ArtifactPreviewState.Failed(error.status, formatMessageFileError(error.status, error.message))
        } catch (error: Exception) {
            ArtifactPreviewState.Failed(null, message(error))
        }
    }

    suspend fun readMessageFile(messageId: String, link: ParsedFileLink): MessageFilePreviewState {
        val (route, rawMessageId) = peerScopedConnection(messageId)
        if (route == null) return MessageFilePreviewState.Failed(null, "尚未连接工作区，无法预览文件")
        val hostPrefix = if ('~' in messageId) "${messageId.substringBefore('~')}~" else ""
        return try {
            withContext(Dispatchers.IO) {
                val hintKind = classifyPreviewKind(link.fileName, null)
                if (hintKind == PreviewKind.AUDIO || hintKind == PreviewKind.VIDEO) {
                    val streamMeta = try {
                        route.openMessageFileStreamCancellable(rawMessageId, link.rawUrl)
                    } catch (error: ApiError) {
                        if (error.status != 404) throw error
                        null
                    }
                    if (streamMeta != null) {
                        val streamPath = streamMeta.string("streamPath")?.trimStart('/')?.takeIf(String::isNotBlank)
                        val streamId = streamMeta.string("id")?.takeIf(String::isNotBlank)
                        if (streamPath != null && streamId != null) {
                            val name = streamMeta.string("name")?.takeIf(String::isNotBlank) ?: link.fileName
                            val mimeType = streamMeta.string("mimeType")?.takeIf(String::isNotBlank)
                                ?: if (hintKind == PreviewKind.VIDEO) "video/mp4" else "audio/mpeg"
                            val sizeBytes = (streamMeta.opt("sizeBytes") as? Number)?.toLong()?.takeIf { it >= 0L }
                            return@withContext MessageFilePreviewState.MediaStream(
                                route = route,
                                streamPath = streamPath,
                                temporaryStreamId = streamId,
                                name = name,
                                mimeType = mimeType,
                                sizeBytes = sizeBytes,
                                artifactId = null,
                            )
                        }
                    }
                }
                val meta = route.readMessageFileCancellable(rawMessageId, link.rawUrl)
                val name = meta.string("name")?.takeIf(String::isNotBlank) ?: link.fileName
                val mimeType = meta.string("mimeType")?.takeIf(String::isNotBlank) ?: "application/octet-stream"
                val sizeBytes = (meta.opt("sizeBytes") as? Number)?.toLong()?.takeIf { it >= 0L }
                val remoteId = meta.string("id")
                val resolvedKind = classifyPreviewKind(name, mimeType)
                if (remoteId != null && (resolvedKind == PreviewKind.AUDIO || resolvedKind == PreviewKind.VIDEO)) {
                    return@withContext MessageFilePreviewState.MediaStream(
                        route = route,
                        streamPath = "api/artifacts/$remoteId",
                        temporaryStreamId = null,
                        name = name,
                        mimeType = mimeType,
                        sizeBytes = sizeBytes,
                        artifactId = "$hostPrefix$remoteId",
                    )
                }
                val artifactId: String?
                val bytes: ByteArray
                val inlineBase64 = meta.string("content")
                when {
                    inlineBase64 != null -> {
                        artifactId = null
                        bytes = java.util.Base64.getDecoder().decode(inlineBase64)
                    }
                    remoteId != null -> {
                        artifactId = "$hostPrefix$remoteId"
                        bytes = route.readPathBytesCancellable("api/artifacts/$remoteId")
                            ?: return@withContext MessageFilePreviewState.Failed(413, formatMessageFileError(413, null))
                    }
                    else -> return@withContext MessageFilePreviewState.Failed(null, "服务端未返回可预览的文件内容")
                }
                val normalizedMime = mimeType.substringBefore(';').trim().lowercase()
                val image = if (normalizedMime in previewImageMimes) decodeAttachment(bytes, 3072) else null
                val textContent = if (image == null) decodePreviewText(bytes, mimeType) else null
                MessageFilePreviewState.Ready(artifactId, name, mimeType, bytes, textContent, image)
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: ApiError) {
            if (route === connection && error.status == 401) connectionRejected()
            MessageFilePreviewState.Failed(error.status, formatMessageFileError(error.status, error.message))
        } catch (error: Exception) {
            MessageFilePreviewState.Failed(null, message(error))
        }
    }

    suspend fun readWebPage(url: String): WebReaderState {
        val safeTarget = safeExternalHttpUrl(url) ?: url
        val route = connection ?: rootWorkbench.connection
            ?: return WebReaderState.Failed(null, null, "尚未连接工作区，可直接在外部浏览器打开。", safeTarget)
        return try {
            val result = withContext(Dispatchers.IO) { route.readWebPageCancellable(url) }
            if (result.status == 401 && route === connection) connectionRejected()
            parseWebReaderResponse(result.status, result.body, url)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            WebReaderState.Failed(null, null, formatWebReaderError(null, message(error), null), safeTarget)
        }
    }

    suspend fun prepareExternalShareFile(
        artifactId: String?,
        streamRoute: Connection?,
        streamPath: String?,
        fileName: String,
        inlineBytes: ByteArray?,
    ): java.io.File = withContext(Dispatchers.IO) {
        val dir = java.io.File(app.cacheDir, "preview-share").apply { mkdirs() }
        val cutoff = System.currentTimeMillis() - 30L * 60L * 1000L
        val existing = dir.listFiles().orEmpty().sortedByDescending { it.lastModified() }
        existing.forEachIndexed { idx, f ->
            if (f.lastModified() < cutoff || idx >= 16) f.delete()
        }
        val safeName = sanitizeAttachmentName(fileName)
        val uniqueDir = java.io.File(dir, UUID.randomUUID().toString().take(8)).apply { mkdirs() }
        val target = java.io.File(uniqueDir, safeName)
        try {
            when {
                inlineBytes != null -> target.writeBytes(inlineBytes)
                streamRoute != null && !streamPath.isNullOrBlank() -> {
                    java.io.FileOutputStream(target).use { out ->
                        streamRoute.streamPathToFile(streamPath, out)
                    }
                }
                !artifactId.isNullOrBlank() -> {
                    val (route, path) = resolveArtifactStream(artifactId)
                        ?: throw IOException("尚未连接工作区，无法获取文件")
                    java.io.FileOutputStream(target).use { out ->
                        route.streamPathToFile(path, out)
                    }
                }
                else -> throw IOException("没有可供分享的文件源")
            }
            target
        } catch (error: Throwable) {
            target.delete()
            uniqueDir.delete()
            throw error
        }
    }

    suspend fun readImage(id: String, maxSide: Int): androidx.compose.ui.graphics.ImageBitmap? {
        val route = artifactConnection(id) ?: return null
        val result = withContext(Dispatchers.IO) { route.readImage(id.substringAfter('~'), maxSide) }
        return result.takeIf { route === artifactConnection(id) }
    }

    fun saveArtifact(id: String, uri: Uri) {
        val route = artifactConnection(id) ?: return
        scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    app.contentResolver.openOutputStream(uri)?.use { route.artifact(id.substringAfter('~'), it) }
                        ?: throw IOException("无法写入文件")
                }
                notice = "已保存附件"
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                fail(error)
            }
        }
    }

    fun resolve(item: Pending, approved: Boolean, values: Map<String, Any>, result: (String?) -> Unit) =
        mutate("api/approvals/${item.id}/resolve",
            json("approved" to approved, "parameters" to JSONObject(values)),
            onError = result) {
            recordApprovalDecision(item.id, it.optJSONObject("approval")?.string("status"))
            result(null)
        }

    fun mutate(
        path: String,
        body: JSONObject?,
        method: String = "POST",
        done: () -> Unit = {},
        onError: ((String) -> Unit)? = null,
        query: Map<String, String> = emptyMap(),
        success: (JSONObject) -> Unit = {},
    ) {
        val route = connection
        if (route == null) {
            done()
            (onError ?: { notice = it })("尚未连接工作区")
            return
        }
        val stamp = session
        scope.launch {
            try {
                val result = withContext(Dispatchers.IO) { route.call(path, body, query, method) }
                if (stamp == session) {
                    success(result)
                    resourceRevision++
                    refresh()
                }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                if (stamp == session) {
                    if (error is ApiError && error.status == 401) connectionRejected()
                    else if (onError != null) onError(message(error)) else fail(error)
                    refresh()
                }
            } finally {
                done()
            }
        }
    }

    private fun fail(error: Exception, global: Boolean = false) {
        if (error is ApiError && error.status == 401) connectionRejected()
        else if (global) issue = message(error) else notice = message(error)
    }

    fun close() {
        catchup.cancel()
        detachGateway()
        daemon.close()
    }
}

internal data class WorkspaceBotOption(val id: String, val bot: Bot, val hostName: String?)

internal fun canonicalChannelKey(ownerHostKey: String, groupId: String): Pair<String, String> =
    if ('~' in groupId) groupId.substringBefore('~') to groupId.substringAfter('~')
    else ownerHostKey to groupId

internal fun <T> deduplicateGroupEntries(
    entries: List<T>,
    ownerHostKey: (T) -> String,
    groupId: (T) -> String,
    updated: (T) -> String,
    connected: (T) -> Boolean,
): List<T> {
    val best = LinkedHashMap<Pair<String, String>, T>()
    for (entry in entries) {
        val key = canonicalChannelKey(ownerHostKey(entry), groupId(entry))
        val existing = best[key]
        if (existing == null || prefersGroupEntry(entry, existing, groupId, updated, connected)) {
            best[key] = entry
        }
    }
    return best.values.toList()
}

private fun <T> prefersGroupEntry(
    candidate: T,
    existing: T,
    groupId: (T) -> String,
    updated: (T) -> String,
    connected: (T) -> Boolean,
): Boolean {
    val candidateDirect = '~' !in groupId(candidate)
    val existingDirect = '~' !in groupId(existing)
    if (candidateDirect != existingDirect) return candidateDirect
    val candidateOnline = connected(candidate)
    val existingOnline = connected(existing)
    if (candidateOnline != existingOnline) return candidateOnline
    return updated(candidate) > updated(existing)
}

internal fun message(error: Exception): String = when (error) {
    is ApiError, is TailnetLogin, is IllegalArgumentException -> error.message ?: "操作失败"
    is IOException -> "无法连接工作区，请检查网络后重试"
    else -> "无法读取工作区数据，请重试"
}
