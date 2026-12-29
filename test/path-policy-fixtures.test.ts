import { describe, expect, it } from "vitest";
import {
  canAccess,
  evaluateAccess,
  normalizeRepoPath,
} from "../src/path-policy";
import type { Agent, PathRule } from "../src/types";

const agent: Agent = {
  agent_id: "agent-a",
  display_name: "Agent A",
  token_hash: "not-a-real-token",
  root_path: "agent-a",
  scopes_json: '["memory:read","memory:write"]',
  status: "active",
};

const otherAgent: Agent = {
  ...agent,
  agent_id: "agent-b",
  root_path: "agent-b",
};

function rule(
  rule_id: string,
  path: string,
  match_type: PathRule["match_type"],
  readAllow: string[],
  readDeny: string[],
  writeAllow: string[],
  writeDeny: string[],
  enabled = 1,
): PathRule {
  return {
    rule_id,
    path,
    match_type,
    read_agents_json: JSON.stringify(readAllow),
    read_deny_agents_json: JSON.stringify(readDeny),
    write_agents_json: JSON.stringify(writeAllow),
    write_deny_agents_json: JSON.stringify(writeDeny),
    enabled,
    reason: "test",
  };
}

describe("Section F: deterministic policy model fixtures", () => {
  describe("deny precedence over allow", () => {
    const rules = [
      rule("allow-root", "agent-a", "prefix", ["agent-a"], [], ["agent-a"], []),
      rule(
        "deny-secret",
        "agent-a/secrets",
        "prefix",
        [],
        ["agent-a"],
        [],
        ["agent-a"],
      ),
    ];

    it("deny overrides allow for overlapping equally-specific rules", () => {
      const res = evaluateAccess(
        agent,
        "agent-a/secrets/keys.md",
        "write",
        rules,
      );
      expect(res.allowed).toBe(false);
      expect(res.matchedRuleIds).toEqual(["deny-secret"]);
    });

    it("canAccess reflects deny precedence", () => {
      expect(canAccess(agent, "agent-a/secrets/keys.md", "write", rules)).toBe(
        false,
      );
      expect(canAccess(agent, "agent-a/notes.md", "write", rules)).toBe(true);
    });
  });

  describe("overlapping / equal-specificity rules", () => {
    const rules = [
      rule("broad", "agent-a", "prefix", ["*"], [], ["*"], []),
      rule(
        "narrow",
        "agent-a/notes",
        "prefix",
        ["agent-a"],
        [],
        ["agent-a"],
        [],
      ),
    ];

    it("most-specific matching rule wins", () => {
      const res = evaluateAccess(agent, "agent-a/notes/x.md", "write", rules);
      expect(res.allowed).toBe(true);
      expect(res.matchedRuleIds).toEqual(["narrow"]);
    });

    it("tied equally-specific rules both participate in audit attribution", () => {
      const tied = [
        rule("tie-a", "agent-a/notes", "prefix", ["agent-a"], [], ["*"], []),
        rule("tie-b", "agent-a/notes", "prefix", [], [], ["*"], []),
      ];
      const res = evaluateAccess(agent, "agent-a/notes/x.md", "write", tied);
      expect(res.matchedRuleIds.sort()).toEqual(["tie-a", "tie-b"]);
    });
  });

  describe("missing / malformed policy", () => {
    it("default-denies when no rules match", () => {
      const res = evaluateAccess(agent, "agent-a/notes.md", "write", []);
      expect(res.allowed).toBe(false);
      expect(res.matchedRuleIds).toEqual([]);
    });

    it("denies when policy data is invalid (malformed agents json)", () => {
      const bad: PathRule[] = [
        {
          rule_id: "bad",
          path: "agent-a",
          match_type: "prefix",
          read_agents_json: "[]",
          read_deny_agents_json: "[]",
          write_agents_json: "{}",
          write_deny_agents_json: "[]",
          enabled: 1,
          reason: "test",
        },
      ];
      expect(() => evaluateAccess(agent, "agent-a/x.md", "write", bad)).toThrow(
        "INVALID_POLICY",
      );
    });
  });

  describe("read vs write separation", () => {
    const rules = [
      rule("read-only-agent", "agent-a", "prefix", ["agent-a"], [], [], []),
    ];

    it("read allowed where write is not", () => {
      expect(canAccess(agent, "agent-a/notes.md", "read", rules)).toBe(true);
      expect(canAccess(agent, "agent-a/notes.md", "write", rules)).toBe(false);
    });
  });

  describe("audit attribution recorded at decision time", () => {
    const rules = [
      rule("allow-root", "agent-a", "prefix", ["agent-a"], [], ["agent-a"], []),
      rule(
        "deny-secret",
        "agent-a/secrets",
        "prefix",
        [],
        ["agent-a"],
        [],
        ["agent-a"],
      ),
    ];

    it("records the rule IDs that participated in an allow decision", () => {
      const res = evaluateAccess(agent, "agent-a/notes.md", "write", rules);
      expect(res.allowed).toBe(true);
      expect(res.matchedRuleIds).toEqual(["allow-root"]);
    });

    it("records the rule IDs that participated in a deny decision", () => {
      const res = evaluateAccess(
        agent,
        "agent-a/secrets/keys.md",
        "write",
        rules,
      );
      expect(res.allowed).toBe(false);
      expect(res.matchedRuleIds).toEqual(["deny-secret"]);
    });

    it("default-deny records no granting rule IDs", () => {
      const res = evaluateAccess(agent, "agent-b/notes.md", "write", rules);
      expect(res.allowed).toBe(false);
      expect(res.matchedRuleIds).toEqual([]);
    });
  });

  describe(".github hard deny", () => {
    const rules = [
      rule("allow-all", "agent-a", "prefix", ["*"], [], ["*"], []),
    ];

    it("denies writes to .github/** under every root regardless of policy", () => {
      const res = evaluateAccess(
        agent,
        "agent-a/.github/workflows/ci.yml",
        "write",
        rules,
      );
      expect(res.allowed).toBe(false);
      expect(res.matchedRuleIds).toEqual([]);
    });

    it("reads to .github are governed by policy, not hard denied", () => {
      expect(
        canAccess(agent, "agent-a/.github/workflows/ci.yml", "read", rules),
      ).toBe(true);
    });
  });

  describe("normalizeRepoPath", () => {
    it("rejects traversal and encoded separators", () => {
      expect(() => normalizeRepoPath("../secret")).toThrow("INVALID_PATH");
      expect(() => normalizeRepoPath("a/../b")).toThrow("INVALID_PATH");
      expect(() => normalizeRepoPath("a%2fb")).toThrow("INVALID_PATH");
    });

    it("rejects non-NFC and control characters", () => {
      // "cafe\u0301" is decomposed (non-NFC) é; "caf\u00e9" is precomposed NFC.
      expect(() => normalizeRepoPath("cafe\u0301")).toThrow("INVALID_PATH");
      expect(() => normalizeRepoPath("a\u0001b")).toThrow("INVALID_PATH");
    });

    it("accepts canonical relative paths", () => {
      expect(normalizeRepoPath("shared/notes.md")).toBe("shared/notes.md");
      expect(normalizeRepoPath("agent-a/notes.md")).toBe("agent-a/notes.md");
    });
  });
});
