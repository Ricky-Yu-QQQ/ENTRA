import { composePromptPrefix } from "@entra/cognition";
import type { Agent, ConversationThread } from "@entra/contracts";
import { expect, it } from "vitest";
import { sessionPromptBudget, sessionPromptSections } from "../src/run-prompt.js";

const agent = {
  id: "agent-1",
  name: "Test Bot",
  role: "Assistant",
  memoryScopes: ["agent.private"],
  skillScopes: ["agent"],
} as unknown as Agent;

it("includes concise Formatting instructions across all thread kinds and tool modes", () => {
  const kinds: (ConversationThread["kind"] | undefined)[] = [undefined, "main", "channel", "side", "task"];
  for (const kind of kinds) {
    for (const localTools of [false, true]) {
      const sections = sessionPromptSections(agent, localTools, kind);
      const formatting = sections.find((section) => section.text?.startsWith("## Formatting\n"))?.text;
      expect(formatting, `kind=${String(kind)} localTools=${String(localTools)}`).toBeTruthy();
      expect(formatting).toContain("headings, nested lists, and **bold**");
      expect(formatting).toContain("[basename](file:///path/to/workspace/file)");
      expect(formatting).toContain("[basename](file:///path/to/workspace/worker.py#L10-L20)");
      expect(formatting).toContain("inline `code`");
      expect(formatting).toContain("**`bold inline code`**");
      expect(formatting).toContain("**`19.20 → 13.49`**");
      expect(formatting).toContain("fenced code blocks with an explicit language tag");
      expect(Buffer.byteLength(formatting!, "utf8")).toBeLessThan(550);

      const composed = composePromptPrefix({
        conversationId: "conv-1",
        compactionEpoch: 0,
        sessionSections: sections,
        maxSessionBytes: sessionPromptBudget,
        userInput: "hello",
      });
      expect(composed.systemPrompt).toContain("## Formatting");
      expect(Buffer.byteLength(composed.systemPrompt, "utf8")).toBeLessThan(sessionPromptBudget);
    }
  }
});
