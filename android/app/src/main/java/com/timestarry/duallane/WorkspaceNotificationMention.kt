package com.timestarry.duallane

private val broadcastMention = Regex("""(^|\s)@(all|所有人)(?=$|[\s,.!?，。！？])""", RegexOption.IGNORE_CASE)

/** The Go projection includes names and link labels in plainText. Only IDs identify members. */
internal fun matchesWorkspaceNotificationMention(
    viewerId: String,
    allowBroadcast: Boolean,
    plainText: String,
    blockCount: Int?,
    forwarded: Boolean,
    field: (index: Int, key: String) -> Any?,
): Boolean {
    if (forwarded || viewerId.isBlank()) return false
    // Older events may only have a summary. A standalone broadcast needs no name lookup.
    if (blockCount == null || blockCount == 0) {
        return allowBroadcast && broadcastMention.containsMatchIn(plainText)
    }
    for (index in 0 until blockCount) {
        when (field(index, "type")) {
            "mention" -> {
                val id = workspaceString(field(index, "userId"))
                if (id == viewerId || (allowBroadcast && id.equals("all", ignoreCase = true))) return true
            }
            "text" -> if (allowBroadcast) {
                val text = field(index, "text") as? String ?: continue
                if (broadcastMention.containsMatchIn(text)) return true
            }
        }
    }
    return false
}
