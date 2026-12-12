package dev.entra.entra_client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BotLookTest {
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
