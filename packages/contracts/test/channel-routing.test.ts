import { expect, it } from "vitest";
import { channelAudience, filterOpenRecipients } from "../src/channel-routing.js";
const roster = [
  { id: "dev", name: "开发" },
  { id: "qa", name: "测试" },
  { id: "pm", name: "Product" },
];

it("resolves adjacent mentions, quotes, self, aliases and explicit scopes", () => {
  for (const text of ["@开发@测试 验收", "@开发帮忙 @测试", "@开发 @测试 @开发", "@dev@qa"]) {
    expect(channelAudience(roster, text).targets).toEqual(roster.slice(0, 2));
  }
  for (const text of ["@所有人", "@all", "@everyone"]) {
    expect(channelAudience(roster, text, { sender: "qa" }).targets).toEqual([roster[0], roster[2]]);
    expect(channelAudience(roster, text, { targetAgentIds: ["qa"] }).targets).toEqual([roster[1]]);
  }
  expect(channelAudience(roster, "@测试", { quoted: "dev" }).targets).toEqual(roster.slice(0, 2));
  expect(channelAudience(roster, "@测试", { sender: "qa" }).targets).toEqual([]);
  expect(channelAudience(roster, "a@example.com `@dev`\n> @qa\n```@all```").kind).toBe("open");
  expect(channelAudience(roster, "@没有").invalid).toBe(true);
  expect(channelAudience([...roster, { id: "new", name: "测试" }], "@测试").invalid).toBe(true);
  expect(channelAudience(roster, "@all", { targetAgentIds: ["removed"] }).invalid).toBe(true);
});

it("narrows explicit public role greetings and preserves ambiguous questions on missing data", () => {
  const roles = (id:string) => id === "qa" ? "Tester" : "Developer";
  expect(filterOpenRecipients(roster, "Tester: check this", roles)).toEqual([roster[1]]);
  expect(filterOpenRecipients(roster, "请Developer，看看", roles)).toEqual([roster[0], roster[2]]);
  expect(filterOpenRecipients(roster, "谢谢大家！", roles)).toEqual([]);
  expect(filterOpenRecipients(roster, "谢谢，有人能帮忙吗？", roles)).toEqual(roster);
  expect(filterOpenRecipients(roster, "Tester: help", () => { throw Error("unavailable"); })).toEqual(roster);
  expect(filterOpenRecipients(roster, "Tester: help", () => undefined)).toEqual(roster);
});
