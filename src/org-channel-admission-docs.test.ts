import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const guide = readFileSync(new URL("../docs/org-channel-admission.md", import.meta.url), "utf8");

describe("Artifact org channel setup documentation", () => {
  it("binds only the Artifact account's team group with no per-member sender allowlist", () => {
    const config = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(guide)![1]);
    const account = config.channels.telegram.accounts.artifact;
    const [binding] = config.bindings;
    expect(config.channels.telegram.enabled).toBe(true);
    expect(binding).toEqual({
      agentId: "artifact", match: {
        channel: "telegram", accountId: "artifact",
        peer: { kind: "group", id: "-1001234567890" },
      },
    });
    expect(account).toEqual({
      enabled: true, dmPolicy: "disabled", groupPolicy: "open", groupAllowFrom: ["*"],
      groups: { [binding.match.peer.id]: { requireMention: true } },
    });
    expect(guide).toContain("Settings → Advanced → raw JSON5 editor");
    expect(guide).toContain("**Apply**");
    expect(guide).toContain("Eric");
    expect(guide).toContain("Telegram allowlists are spam filters only");
  });

  it("names the exact per-member page/control and personal versus org acting identity", () => {
    for (const text of [
      "POST `/auth/api/channel-link/agent`", "/auth/channel-link/<token>",
      "Link your Telegram account", "**Approve**", "**Account linked**",
      "channel:speaker", "**Artifact bot's**", "**personal acting identity**",
      "**Artifact org acting identity**", "Each person repeats this",
    ]) expect(guide).toContain(text);
  });

  it("lists Imajin chat and the ordinary-binding receipt gap as follow-ups without overstating delivery", () => {
    expect(guide).toContain("**Imajin chat binding follow-up:**");
    expect(guide).toContain("ima-jin/imajin-ai#3231");
    expect(guide).toContain("run-correlated receipts for ordinary bindings is a #156 follow-up");
    expect(guide).toContain("no upstream issue has been filed");
  });
});
