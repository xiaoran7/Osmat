package dev.tanner.osmat

import android.content.res.Configuration
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class InitialSystemBarAppearanceTest {
    @Test
    fun initialSystemBarIconsFollowTheSameNightMaskAsTheSurface() {
        assertFalse(useDarkInitialSystemBarIcons(Configuration.UI_MODE_NIGHT_YES))
        assertTrue(useDarkInitialSystemBarIcons(Configuration.UI_MODE_NIGHT_NO))
        assertTrue(useDarkInitialSystemBarIcons(Configuration.UI_MODE_NIGHT_UNDEFINED))
        assertFalse(useDarkInitialSystemBarIcons(Configuration.UI_MODE_NIGHT_YES or Configuration.UI_MODE_TYPE_DESK))
        assertTrue(useDarkInitialSystemBarIcons(Configuration.UI_MODE_NIGHT_NO or Configuration.UI_MODE_TYPE_DESK))
    }
}
