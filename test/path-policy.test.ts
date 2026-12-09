import { describe, expect, it } from "vitest";
import { canAccess, canEnumerateEntry, normalizeRepoPath } from "../src/path-policy";
import type { Agent, PathRule } from "../src/types";

const agent: Agent = {
  agent_id: "agent-a", display_name: "Agent A", token_hash: "not-a-real-token",
  root_path: "other-connector", scopes_json: '["memory:read","memory:write"]', status: "active"
};

describe("normalizeRepoPath", () => {
  it("accepts canonical relative paths, including legitimate dotfiles", () => {
    expect(normalizeRepoPath("shared/notes.md")).toBe("shared/notes.md");
    expect(normalizeRepoPath(".github/workflows/ci.yml")).toBe(".github/workflows/ci.yml");
  });
  it.each(["../secret", "a/../secret", "/absolute", "a//b", "a\\b", "%2e%2e/secret", ".git/config", "a/./b"])(
    "rejects unsafe path %s", (path) => expect(() => normalizeRepoPath(path)).toThrow()
  );
});

describe("canAccess", () => {
  it("allows default reads", () => expect(canAccess(agent, "another-client/MEMORY.md", "read", [])).toBe(true));
  it("limits writes to the agent root and shared tree", () => {
    expect(canAccess(agent, "other-connector/notes.md", "write", [])).toBe(true);
    expect(canAccess(agent, "shared/notes.md", "write", [])).toBe(true);
    expect(canAccess(agent, "another-client/notes.md", "write", [])).toBe(false);
  });
  it("denies protected paths unless the identity is allowlisted", () => {
    const rule: PathRule = {
      rule_id: "r1", path: "shared/private", match_type: "prefix",
      read_agents_json: '["agent-b"]', write_agents_json: "[]", enabled: 1, reason: "protected"
    };
    expect(canAccess(agent, "shared/private/notes.md", "read", [rule])).toBe(false);
  });
  it("uses the most specific matching rule", () => {
    const rules: PathRule[] = [
      { rule_id:"broad", path:"shared", match_type:"prefix", read_agents_json:'["agent-a"]', write_agents_json:"[]", enabled:1, reason:"" },
      { rule_id:"narrow", path:"shared/locked", match_type:"prefix", read_agents_json:'["agent-b"]', write_agents_json:"[]", enabled:1, reason:"" }
    ];
    expect(canAccess(agent, "shared/locked/file.md", "read", rules)).toBe(false);
  });
  it("hides directory entries that contain unreadable protected descendants", () => {
    const rule: PathRule = {
      rule_id:"r2", path:"shared/private/secret.md", match_type:"exact",
      read_agents_json:"[]", write_agents_json:"[]", enabled:1, reason:""
    };
    expect(canEnumerateEntry(agent, "shared/private", "dir", [rule])).toBe(false);
  });
});
