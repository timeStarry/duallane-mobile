package com.timestarry.duallane

internal const val PRIVATE_FILE_MAX_BYTES = 8 * 1024 * 1024
internal const val PRIVATE_FILE_MAX_BASE64 = ((PRIVATE_FILE_MAX_BYTES + 2) / 3) * 4

// Remote file names are suggestions only. Remove path, control and bidi marks
// before displaying the name to the user in the system document dialog.
internal fun privateFileName(raw: String): String =
    raw.substringAfterLast('/').substringAfterLast('\\')
        .filterNot { it.isISOControl() || it.category == CharCategory.FORMAT }
        .trim(' ', '.').take(120).ifBlank { "直连文件" }
