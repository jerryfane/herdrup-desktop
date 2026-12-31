package dev.mygo

import org.json.JSONObject

/** Ends the process of the app's pages, which its windows' web views share. */
class WebProcessPlugin : MyGoPlugin {
    override fun call(method: String, args: JSONObject, reply: PluginReply) {
        val ended = method == "end" && HostImpl.windows.values.filterIsInstance<WebWindow>().any { it.endProcess() }
        if (ended) reply.success(null) else reply.failure(PluginFailure("unsupported", "this web view can't end its page's process"))
    }
}
