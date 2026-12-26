package dev.tanner.osmat

import android.content.res.Configuration

/** Dark system-bar icons are readable on the initial light surface, not the night surface. */
internal fun useDarkInitialSystemBarIcons(uiMode: Int): Boolean =
    (uiMode and Configuration.UI_MODE_NIGHT_MASK) != Configuration.UI_MODE_NIGHT_YES
