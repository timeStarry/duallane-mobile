package com.timestarry.duallane

import com.timestarry.duallane.NotificationPermissionPrompt.Action
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationPermissionPromptTest {
    @Test fun dismissalDoesNotNavigateAndOnlyANewTapOpensSettings() {
        val prompt = NotificationPermissionPrompt()
        assertFalse(prompt.settingsOnly(canPrompt = true))
        assertEquals(Action.REQUEST, prompt.begin(canPrompt = true, enabled = false))
        assertEquals(Action.IGNORE, prompt.begin(canPrompt = true, enabled = false))
        prompt.finish(granted = false)
        assertTrue(prompt.settingsOnly(canPrompt = true))
        assertEquals(Action.SETTINGS, prompt.begin(canPrompt = true, enabled = false))
    }

    @Test fun olderAndroidAndDisabledChannelsNeedSettingsButEnabledNotificationsNeedNoAction() {
        val prompt = NotificationPermissionPrompt()
        assertTrue(prompt.settingsOnly(canPrompt = false))
        assertEquals(Action.SETTINGS, prompt.begin(canPrompt = false, enabled = false))
        assertEquals(Action.IGNORE, prompt.begin(canPrompt = false, enabled = true))
    }

    @Test fun grantedRequestDoesNotOpenSettingsOrStartAnotherRequest() {
        val prompt = NotificationPermissionPrompt()
        assertEquals(Action.REQUEST, prompt.begin(canPrompt = true, enabled = false))
        prompt.finish(granted = true)
        assertEquals(Action.IGNORE, prompt.begin(canPrompt = false, enabled = true))
    }
}
