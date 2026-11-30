package dev.entra.entra_client

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.provider.Settings
import go.Seq
import java.io.File
import java.net.NetworkInterface
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import org.json.JSONArray
import org.json.JSONObject
import run.entropyzero.tailnet.tailnet.Client
import run.entropyzero.tailnet.tailnet.Network as GoNetwork
import run.entropyzero.tailnet.tailnet.Tailnet

internal class TailnetSession {
    companion object {
        // Keep engine teardown ahead of native calls from a replacement engine.
        private val channelExecutor = Executors.newSingleThreadExecutor()
    }

    private var client: Client? = null
    private var manager: ConnectivityManager? = null
    private var callback: ConnectivityManager.NetworkCallback? = null

    fun execute(operation: () -> Unit) {
        channelExecutor.execute(operation)
    }

    fun dispose() {
        execute { runCatching { close() } }
    }

    // Network callbacks may run concurrently with the channel executor.
    @Synchronized
    fun status(context: Context): String = open(context).status()

    @Synchronized
    fun startProxy(context: Context, host: String, port: Int): Int =
        open(context).startProxy(host, port.toLong()).toInt()

    @Synchronized
    fun probe(context: Context, host: String, port: Int): String =
        open(context).probe(host, port.toLong())

    @Synchronized
    fun stopProxy() {
        client?.stopProxy()
    }

    fun logout() {
        val active = detach() ?: return
        val result = runCatching { awaitNative("logout", 10) { active.logout() } }
        if (result.isFailure) {
            runCatching { awaitNative("close", 2) { active.close() } }
            result.getOrThrow()
        }
    }

    fun close() {
        val active = detach() ?: return
        runCatching { awaitNative("close", 2) { active.close() } }.getOrThrow()
    }

    private fun awaitNative(name: String, seconds: Long, operation: () -> Unit) {
        val task = FutureTask(operation, Unit)
        Thread(task, "entra-tailnet-$name").apply { isDaemon = true }.start()
        try {
            task.get(seconds, TimeUnit.SECONDS)
        } catch (_: TimeoutException) {
            // A timeout bounds the channel wait even if JNI cannot be interrupted.
            throw IllegalStateException("Tailnet $name timed out")
        } catch (error: ExecutionException) {
            throw error.cause ?: error
        }
    }

    private fun open(context: Context): Client {
        client?.let { return it }
        Seq.setContext(context.applicationContext)
        val id = Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
        val hostname = if (id.isNullOrEmpty()) "entra-android" else "entra-android-${id.takeLast(6)}"
        val directory = File(context.noBackupFilesDir, "entra-tailnet")
        val opened = Tailnet.open(directory.absolutePath, hostname, GoNetwork { snapshot() })
        try {
            watchNetwork(context, opened)
            client = opened
            return opened
        } catch (error: Throwable) {
            detach()
            runCatching { awaitNative("close", 2) { opened.close() } }
            throw error
        }
    }

    @Synchronized
    private fun detach(): Client? {
        val active = client
        val connectivity = manager
        val watcher = callback
        client = null
        manager = null
        callback = null
        if (connectivity != null && watcher != null) {
            runCatching { connectivity.unregisterNetworkCallback(watcher) }
        }
        return active
    }

    private fun watchNetwork(context: Context, opened: Client) {
        val connectivity = context.getSystemService(ConnectivityManager::class.java) ?: return
        val watcher = object : ConnectivityManager.NetworkCallback() {
            private var active: Network? = null

            override fun onAvailable(network: Network) {
                active = network
            }

            override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
                if (network == active) updateRoute(opened, properties.interfaceName.orEmpty())
            }

            override fun onLost(network: Network) {
                if (network == active) {
                    active = null
                    updateRoute(opened, "")
                }
            }
        }
        connectivity.registerDefaultNetworkCallback(watcher)
        manager = connectivity
        callback = watcher
    }

    @Synchronized
    private fun updateRoute(opened: Client, interfaceName: String) {
        if (client === opened) opened.updateDefaultRoute(interfaceName)
    }

    private fun snapshot(): String = runCatching {
        val entries = JSONArray()
        for (network in NetworkInterface.getNetworkInterfaces() ?: return "[]") {
            val addresses = JSONArray()
            for (address in network.interfaceAddresses) {
                val host = address.address.hostAddress?.substringBefore('%') ?: continue
                addresses.put("$host/${address.networkPrefixLength}")
            }
            entries.put(
                JSONObject()
                    .put("Name", network.name)
                    .put("Index", network.index)
                    .put("Up", network.isUp)
                    .put("Loopback", network.isLoopback)
                    .put("Addresses", addresses),
            )
        }
        entries.toString()
    }.getOrDefault("[]")
}
