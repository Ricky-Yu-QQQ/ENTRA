package dev.entra.entra_client

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class GitHubAccessTest {
    @Test fun repositoryAccessAndRevocation() {
        val data = JSONObject("""{"connectionId":"test","name":"Bot","agentId":"a","access":"write",
            "repositories":["team/a","team/b"],"writeRepositories":["team/b"]}""")
        val entries = gitHubAccess(data)
        assertEquals(listOf(false, true), entries.map { it.writable })
        val payload = entries[0].removal()
        assertEquals("team/a", payload.getString("repository"))
        assertEquals("a", payload.getString("agentId"))
        assertEquals("test", payload.getString("connectionId"))
        assertEquals(3, payload.length())
        data.put("access", "read")
        assertTrue(gitHubAccess(data).none { it.writable })
    }
}
