package dev.entra.entra_client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChatComposerTest {
    @Test fun orderedListContinuesAndExitsOnEmptyItem() {
        assertEquals("1. First\n2. ", continueOrderedList("1. First", 8))
        assertEquals("1. First\n", continueOrderedList("1. First\n2. ", 12))
    }

    @Test fun ordinaryNewlinesAndFencedCodeRemainUnchanged() {
        assertNull(continueOrderedList("Plain text", 10))
        assertNull(continueOrderedList("```\n1. Code", 11))
        assertNull(continueOrderedList("1. First", 5))
    }
}
