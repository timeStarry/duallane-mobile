package com.timestarry.duallane

/** Only an explicit tap can start a prompt or open Settings, never a result callback. */
internal class NotificationPermissionPrompt {
    enum class Action { REQUEST, SETTINGS, IGNORE }

    private enum class State { READY, PENDING, DISMISSED }

    // The settings summary is read on the JavaScript bridge thread.
    @Volatile private var state = State.READY

    fun settingsOnly(canPrompt: Boolean): Boolean = !canPrompt || state == State.DISMISSED

    fun begin(canPrompt: Boolean, enabled: Boolean): Action {
        if (enabled || state == State.PENDING) return Action.IGNORE
        if (settingsOnly(canPrompt)) return Action.SETTINGS
        state = State.PENDING
        return Action.REQUEST
    }

    fun finish(granted: Boolean) {
        state = if (granted) State.READY else State.DISMISSED
    }
}
