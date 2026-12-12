package dev.entra.entra_client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BotLookTest {
    @Test fun offlineAppearanceKeepsTheOriginalTintAndAccessories() {
        val look = BotLook(color = "jade", shape = "cat", tint = "#33daee", accessory = "frost", glasses = "tea")
        assertEquals(look.copy(tint = "#949494"), look.forDisplay(true))
        assertEquals("#33daee", look.forDisplay(false).design().text("tint"))
        for (tint in listOf("#191919", "#808080", "#94949b", "#D5D5D5", "#eeeeee")) {
            val gray = look.copy(tint = tint)
            assertEquals(true, gray.reservedGray)
            assertEquals(gray, BotLook.from(gray.color, gray.design()))
        }
        for (tint in listOf(null, "#FFFFFF", "#000000", "#111112", "#1d8cff", "#fe8eaa")) {
            assertEquals(false, look.copy(tint = tint).reservedGray)
        }
    }

    @Test fun preservesGlanceAcrossMaterialChanges() {
        val look = BotLook("ocean", material = "flat")
        assertEquals("glance", look.design().text("eyes"))
        assertEquals(look, BotLook.from("ocean", look.design()))
        val plush = look.copy(material = "plush")
        assertEquals(plush, BotLook.from("ocean", plush.design()))
    }

    @Test fun preservesAppearanceAndAnExplicitlyEmptyPool() {
        for (moves in listOf(null, listOf("flip", "ears"), emptyList(), avatarTricks.keys.toList())) {
            val look = BotLook("ocean", "star", "short", "frost", "tea", "none", "#33daee", moves, "often")
            val saved = look.design()
            assertEquals(look, BotLook.from("ocean", saved))
        }
    }

    @Test fun retiresOldAccessoriesAndFinishesWithoutLosingTheOtherChoices() {
        for ((accessory, material) in listOf("beret" to "smooth", "bowtie" to "toon", "sprout" to "flat", "antenna" to "flat")) {
            val saved = BotLook("ocean", "star", material, accessory, "tea", tint = "#33daee").design()
            val look = BotLook.from("ocean", saved)
            assertEquals(BotLook("ocean", "star", "flat", "none", "tea", tint = "#33daee"), look)
            assertEquals(look, BotLook.from("ocean", look.design()))
        }
    }

    @Test fun restoresLegacyValuesAndDefaultsForNewBots() {
        val legacy = BotLook.from("jade", json("shape" to "square", "accessory" to "glasses", "eyes" to "classic"))
        assertEquals("flat", legacy.material)
        assertEquals("squircle", legacy.shape)
        assertEquals("round", legacy.glasses)
        assertEquals("none", legacy.accessory)
        assertNull(legacy.tricks)
        val fresh = BotLook.from("jade", null)
        assertEquals("plush", fresh.material)
        assertEquals("glance", fresh.design().text("eyes"))
        assertEquals("glance", legacy.design().text("eyes"))
    }
}
