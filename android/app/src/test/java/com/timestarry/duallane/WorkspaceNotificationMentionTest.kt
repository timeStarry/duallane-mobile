package com.timestarry.duallane

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceNotificationMentionTest {
    private fun matches(
        plainText: String,
        vararg blocks: Map<String, Any?>,
        group: Boolean = true,
        viewer: String = "me",
        forwarded: Boolean = false,
    ): Boolean = matchesWorkspaceNotificationMention(
        viewer, group, plainText, blocks.size.takeIf { it > 0 }, forwarded,
    ) { index, key -> blocks[index][key] }

    private fun mention(id: String, label: String) =
        mapOf("type" to "mention", "userId" to id, "label" to label)

    private fun text(body: String) = mapOf("type" to "text", "text" to body)

    @Test
    fun aForwardNeverCountsAsAnotherMention() {
        assertFalse(matches("@all", forwarded = true))
        assertFalse(matches("@所有人", text("@所有人"), forwarded = true))
        assertFalse(matches("@林", mention("me", "林"), forwarded = true))
        assertTrue(matches("@林", mention("me", "林")))
    }

    @Test
    fun sameNameAndPrefixDoNotOverrideTheSelectedMemberOrBot() {
        assertFalse(matches("@林", mention("bot", "林")))
        assertFalse(matches("@林溪", mention("peer", "林溪")))
        assertFalse(matches("@林", text("@林")))
        assertFalse(matches("@林", mention("ME", "林")))
        assertTrue(matches("其他摘要", mention("bot", "林"), mention("me", "旧名称")))
        assertTrue(matches("机器人提醒", mention("bot", "林"), viewer = "bot"))
        assertTrue(matches("私聊", mention("me", "林"), group = false))
    }

    @Test
    fun aDisplayLabelCannotTurnAnOrdinaryMentionIntoABroadcast() {
        assertFalse(matches("@所有人", mention("peer", "所有人")))
        assertFalse(matches("@all", mention("peer", "all")))
        assertFalse(matches("@所有人", mapOf("type" to "mention", "label" to "所有人")))
        assertFalse(matches("@所有人", mapOf("type" to "link", "label" to "@所有人")))
        assertFalse(matches("@所有人", mapOf("type" to "mention", "userId" to 42)))
        assertFalse(matches("@所有人", mention("all", "所有人"), viewer = ""))
    }

    @Test
    fun structuredAndTextBroadcastsRemainIndependentOfOtherMentions() {
        assertTrue(matches("通知", mention("all", "全体")))
        assertTrue(matches("通知", mention("ALL", "全体")))
        assertTrue(matches("通知", mention("peer", "林"), text(" 请查收\n@所有人，下午见")))
        assertTrue(matches("通知", text("@All!"), mention("peer", "林")))
        assertFalse(matches("@所有人", mention("all", "所有人"), group = false))
        assertFalse(matches("@所有人", text("@所有人"), group = false))
    }

    @Test
    fun legacySummariesRecognizeOnlyStandaloneBroadcastsAndNeverGuessAnIdentity() {
        assertTrue(matches("通知 @所有人。"))
        assertTrue(matches("@ALL"))
        assertTrue(matchesWorkspaceNotificationMention("me", true, "@所有人", 0, forwarded = false) { _, _ -> error("empty") })
        assertFalse(matches("@林"))
        assertFalse(matches("@所有人", group = false))
        for (body in listOf("name@all", "@alliance", "@所有人员", "转@所有人", "@all_members")) {
            assertFalse(matches(body))
            assertFalse(matches(body, text(body)))
        }
    }
}
