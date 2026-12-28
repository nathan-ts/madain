import { describe, expect, it } from "vitest";
import {
  canAccess,
  canEnumerateEntry,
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

describe("normalizeRepoPath", () => {
  it("accepts canonical relative paths, including legitimate dotfiles", () => {
    expect(normalizeRepoPath("shared/notes.md")).toBe("shared/notes.md");
    expect(normalizeRepoPath(".github/workflows/ci.yml")).toBe(
      ".github/workflows/ci.yml",
    );
  });
  it.each([
    "../secret",
    "a/../secret",
    "/absolute",
    "a//b",
    "a\\b",
    "%2e%2e/secret",
    ".git/config",
    "a/./b",
  ])("rejects unsafe path %s", (path) =>
    expect(() => normalizeRepoPath(path)).toThrow(),
  );
  it("rejects percent-encoded separators and control characters", () => {
    expect(() => normalizeRepoPath("a%2Fb")).toThrow();
    expect(() => normalizeRepoPath("a%00b")).toThrow();
    expect(() => normalizeRepoPath("a%7fb")).toThrow();
  });
  it("rejects whitespace-padded segments", () => {
    expect(() => normalizeRepoPath("a /b")).toThrow();
    expect(() => normalizeRepoPath("a/ b")).toThrow();
  });
  it("rejects non-NFC Unicode", () => {
    const decomposed = "e\u0301"; // e + combining acute accent (NFD)
    expect(() => normalizeRepoPath(decomposed)).toThrow();
  });
});

describe("canAccess write boundaries", () => {
  const writeAgent: Agent = {
    agent_id: "agent-w",
    display_name: "Agent W",
    token_hash: "not-a-real-token",
    root_path: "agent-w",
    scopes_json: '["memory:read","memory:write"]',
    status: "active",
  };

  it("allows writes under own root", () => {
    const rule: PathRule = {
      rule_id: "r1",
      path: "agent-w",
      match_type: "prefix",
      read_agents_json: "[]",
      read_deny_agents_json: "[]",
      write_agents_json: '["agent-w"]',
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "grant-write-root",
    };
    expect(canAccess(writeAgent, "agent-w/notes.md", "write", [rule])).toBe(
      true,
    );
  });
  it("allows writes under shared/", () => {
    const rule: PathRule = {
      rule_id: "r2",
      path: "shared",
      match_type: "prefix",
      read_agents_json: "[]",
      read_deny_agents_json: "[]",
      write_agents_json: '["agent-w"]',
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "grant-write-shared",
    };
    expect(canAccess(writeAgent, "shared/notes.md", "write", [rule])).toBe(
      true,
    );
  });
  it("denies writes under another agent's root", () => {
    expect(canAccess(writeAgent, "agent-b/notes.md", "write", [])).toBe(false);
  });
  it("denies writes to .github/** under every root", () => {
    expect(
      canAccess(writeAgent, "agent-w/.github/workflows/ci.yml", "write", []),
    ).toBe(false);
    expect(canAccess(writeAgent, "shared/.github/secret", "write", [])).toBe(
      false,
    );
    expect(canAccess(writeAgent, ".github/secret", "write", [])).toBe(false);
  });
  it("segment-boundary: shared-evil/ is not shared/", () => {
    expect(canAccess(writeAgent, "shared-evil/notes.md", "write", [])).toBe(
      false,
    );
  });
  it("segment-boundary: agent-w2/ is not agent-w/", () => {
    const agentW2: Agent = {
      ...writeAgent,
      agent_id: "agent-w2",
      root_path: "agent-w2",
    };
    expect(canAccess(agentW2, "agent-w/notes.md", "write", [])).toBe(false);
  });
  it("protected write rule denies write even under own root", () => {
    const rule: PathRule = {
      rule_id: "r3",
      path: "agent-w/secret",
      match_type: "prefix",
      read_agents_json: "[]",
      read_deny_agents_json: "[]",
      write_agents_json: "[]",
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "protected",
    };
    expect(
      canAccess(writeAgent, "agent-w/secret/notes.md", "write", [rule]),
    ).toBe(false);
  });
  it("most-specific write rule wins", () => {
    const rules: PathRule[] = [
      {
        rule_id: "broad",
        path: "shared",
        match_type: "prefix",
        read_agents_json: '["agent-w"]',
        read_deny_agents_json: "[]",
        write_agents_json: '["agent-w"]',
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "",
      },
      {
        rule_id: "narrow",
        path: "shared/locked",
        match_type: "prefix",
        read_agents_json: '["agent-w"]',
        read_deny_agents_json: "[]",
        write_agents_json: "[]",
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "",
      },
    ];
    expect(canAccess(writeAgent, "shared/locked/file.md", "write", rules)).toBe(
      false,
    );
  });
  it("empty write allowlist denies all under matching rule", () => {
    const rule: PathRule = {
      rule_id: "r4",
      path: "shared",
      match_type: "prefix",
      read_agents_json: '["agent-w"]',
      read_deny_agents_json: "[]",
      write_agents_json: "[]",
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "",
    };
    expect(canAccess(writeAgent, "shared/notes.md", "write", [rule])).toBe(
      false,
    );
  });
});

describe("canEnumerateEntry protected-descendant hiding", () => {
  const readAgent: Agent = {
    agent_id: "agent-r",
    display_name: "Agent R",
    token_hash: "not-a-real-token",
    root_path: "agent-r",
    scopes_json: '["memory:read"]',
    status: "active",
  };

  it("hides a directory containing an unreadable protected exact descendant", () => {
    const rule: PathRule = {
      rule_id: "r5",
      path: "shared/private/secret.md",
      match_type: "exact",
      read_agents_json: "[]",
      read_deny_agents_json: "[]",
      write_agents_json: "[]",
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "",
    };
    expect(canEnumerateEntry(readAgent, "shared/private", "dir", [rule])).toBe(
      false,
    );
  });
  it("hides a directory containing an unreadable protected prefix descendant", () => {
    const rule: PathRule = {
      rule_id: "r6",
      path: "shared/classified",
      match_type: "prefix",
      read_agents_json: "[]",
      read_deny_agents_json: "[]",
      write_agents_json: "[]",
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "",
    };
    expect(canEnumerateEntry(readAgent, "shared", "dir", [rule])).toBe(false);
  });
  it("does not hide a directory when the agent can read the protected descendant", () => {
    const rule: PathRule = {
      rule_id: "r7",
      path: "shared/private/secret.md",
      match_type: "exact",
      read_agents_json: '["agent-r"]',
      read_deny_agents_json: "[]",
      write_agents_json: "[]",
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "",
    };
    expect(canEnumerateEntry(readAgent, "shared/private", "dir", [rule])).toBe(
      true,
    );
  });
  it("allows enumerating a file the agent can read", () => {
    const rule: PathRule = {
      rule_id: "r7",
      path: "agent-r",
      match_type: "prefix",
      read_agents_json: '["agent-r"]',
      read_deny_agents_json: "[]",
      write_agents_json: "[]",
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "grant-read-root",
    };
    expect(
      canEnumerateEntry(readAgent, "agent-r/notes.md", "file", [rule]),
    ).toBe(true);
  });
});

describe("canAccess", () => {
  it("default-denies reads when no rules match", () => {
    expect(canAccess(agent, "muse/MEMORY.md", "read", [])).toBe(false);
    expect(canAccess(agent, "agent-a/MEMORY.md", "read", [])).toBe(false);
    expect(canAccess(agent, "shared/notes.md", "read", [])).toBe(false);
    // Segment boundary: a root-prefix lookalike is not the root.
    expect(canAccess(agent, "agent-a-evil/notes.md", "read", [])).toBe(false);
  });
  it("an explicit rule can grant a read outside the root, and only to listed agents", () => {
    const rule: PathRule = {
      rule_id: "r3",
      path: "muse/public",
      match_type: "prefix",
      read_agents_json: '["agent-a"]',
      read_deny_agents_json: "[]",
      write_agents_json: "[]",
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "grant",
    };
    expect(canAccess(agent, "muse/public/notes.md", "read", [rule])).toBe(true);
    expect(canAccess(agent, "muse/private/notes.md", "read", [rule])).toBe(
      false,
    );
  });
  it("limits writes to the agent root and shared tree", () => {
    const rootRule: PathRule = {
      rule_id: "r5",
      path: "agent-a",
      match_type: "prefix",
      read_agents_json: "[]",
      read_deny_agents_json: "[]",
      write_agents_json: '["agent-a"]',
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "grant-write-root",
    };
    const sharedRule: PathRule = {
      rule_id: "r6",
      path: "shared",
      match_type: "prefix",
      read_agents_json: "[]",
      read_deny_agents_json: "[]",
      write_agents_json: '["agent-a"]',
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "grant-write-shared",
    };
    expect(canAccess(agent, "agent-a/notes.md", "write", [rootRule])).toBe(
      true,
    );
    expect(canAccess(agent, "shared/notes.md", "write", [sharedRule])).toBe(
      true,
    );
    expect(canAccess(agent, "agent-b/notes.md", "write", [])).toBe(false);
  });
  it("denies protected paths unless the identity is allowlisted", () => {
    const rule: PathRule = {
      rule_id: "r1",
      path: "shared/private",
      match_type: "prefix",
      read_agents_json: '["agent-b"]',
      read_deny_agents_json: "[]",
      write_agents_json: "[]",
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "protected",
    };
    expect(canAccess(agent, "shared/private/notes.md", "read", [rule])).toBe(
      false,
    );
  });
  it("uses the most specific matching rule", () => {
    const rules: PathRule[] = [
      {
        rule_id: "broad",
        path: "shared",
        match_type: "prefix",
        read_agents_json: '["agent-a"]',
        read_deny_agents_json: "[]",
        write_agents_json: "[]",
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "",
      },
      {
        rule_id: "narrow",
        path: "shared/locked",
        match_type: "prefix",
        read_agents_json: '["agent-b"]',
        read_deny_agents_json: "[]",
        write_agents_json: "[]",
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "",
      },
    ];
    expect(canAccess(agent, "shared/locked/file.md", "read", rules)).toBe(
      false,
    );
  });
  it("hides directory entries that contain unreadable protected descendants", () => {
    const rule: PathRule = {
      rule_id: "r2",
      path: "shared/private/secret.md",
      match_type: "exact",
      read_agents_json: "[]",
      read_deny_agents_json: "[]",
      write_agents_json: "[]",
      write_deny_agents_json: "[]",
      enabled: 1,
      reason: "",
    };
    expect(canEnumerateEntry(agent, "shared/private", "dir", [rule])).toBe(
      false,
    );
  });

  describe("IAM: deny overrules allow", () => {
    it("deny list overrules allow list for read", () => {
      const rule: PathRule = {
        rule_id: "r8",
        path: "shared",
        match_type: "prefix",
        read_agents_json: '["agent-a"]',
        read_deny_agents_json: '["agent-a"]',
        write_agents_json: "[]",
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "deny-overrides-allow",
      };
      expect(canAccess(agent, "shared/notes.md", "read", [rule])).toBe(false);
    });

    it("deny list overrules allow list for write", () => {
      const rule: PathRule = {
        rule_id: "r9",
        path: "agent-a",
        match_type: "prefix",
        read_agents_json: "[]",
        read_deny_agents_json: "[]",
        write_agents_json: '["agent-a"]',
        write_deny_agents_json: '["agent-a"]',
        enabled: 1,
        reason: "deny-overrides-allow",
      };
      expect(canAccess(agent, "agent-a/notes.md", "write", [rule])).toBe(false);
    });

    it("agent in allow but not deny is allowed", () => {
      const rule: PathRule = {
        rule_id: "r10",
        path: "muse/public",
        match_type: "prefix",
        read_agents_json: '["agent-a"]',
        read_deny_agents_json: "[]",
        write_agents_json: "[]",
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "allow-only",
      };
      expect(canAccess(agent, "muse/public/notes.md", "read", [rule])).toBe(
        true,
      );
    });
  });

  describe("IAM: default deny when no rules match", () => {
    it("denies reads with no rules", () => {
      expect(canAccess(agent, "muse/MEMORY.md", "read", [])).toBe(false);
      expect(canAccess(agent, "agent-b/notes.md", "read", [])).toBe(false);
      expect(canAccess(agent, "agent-a/MEMORY.md", "read", [])).toBe(false);
      expect(canAccess(agent, "shared/notes.md", "read", [])).toBe(false);
    });

    it("denies writes with no rules", () => {
      expect(canAccess(agent, "agent-a/notes.md", "write", [])).toBe(false);
      expect(canAccess(agent, "shared/notes.md", "write", [])).toBe(false);
    });
  });

  describe("IAM: explicit allow grants access", () => {
    it("allow list grants read outside root/shared", () => {
      const rule: PathRule = {
        rule_id: "r12",
        path: "muse/public",
        match_type: "prefix",
        read_agents_json: '["agent-a"]',
        read_deny_agents_json: "[]",
        write_agents_json: "[]",
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "grant-read",
      };
      expect(canAccess(agent, "muse/public/notes.md", "read", [rule])).toBe(
        true,
      );
    });

    it("allow list grants write to own root", () => {
      const rule: PathRule = {
        rule_id: "r13",
        path: "agent-a",
        match_type: "prefix",
        read_agents_json: "[]",
        read_deny_agents_json: "[]",
        write_agents_json: '["agent-a"]',
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "grant-write",
      };
      expect(canAccess(agent, "agent-a/notes.md", "write", [rule])).toBe(true);
    });

    it("allow list grants write to shared", () => {
      const rule: PathRule = {
        rule_id: "r14",
        path: "shared",
        match_type: "prefix",
        read_agents_json: "[]",
        read_deny_agents_json: "[]",
        write_agents_json: '["agent-a"]',
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "grant-write-shared",
      };
      expect(canAccess(agent, "shared/notes.md", "write", [rule])).toBe(true);
    });
  });

  describe("wildcard * allow/deny", () => {
    it("allow list with * grants read to any agent", () => {
      const rule: PathRule = {
        rule_id: "r15",
        path: "shared",
        match_type: "prefix",
        read_agents_json: '["*"]',
        read_deny_agents_json: "[]",
        write_agents_json: "[]",
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "wildcard-read",
      };
      const other: Agent = { ...agent, agent_id: "agent-z" };
      expect(canAccess(other, "shared/notes.md", "read", [rule])).toBe(true);
    });

    it("allow list with * grants write to any agent", () => {
      const rule: PathRule = {
        rule_id: "r16",
        path: "shared",
        match_type: "prefix",
        read_agents_json: "[]",
        read_deny_agents_json: "[]",
        write_agents_json: '["*"]',
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "wildcard-write",
      };
      const other: Agent = { ...agent, agent_id: "agent-z" };
      expect(canAccess(other, "shared/notes.md", "write", [rule])).toBe(true);
    });

    it("deny list with * denies read to any agent", () => {
      const rule: PathRule = {
        rule_id: "r17",
        path: "shared",
        match_type: "prefix",
        read_agents_json: '["*"]',
        read_deny_agents_json: '["*"]',
        write_agents_json: "[]",
        write_deny_agents_json: "[]",
        enabled: 1,
        reason: "wildcard-deny-read",
      };
      expect(canAccess(agent, "shared/notes.md", "read", [rule])).toBe(false);
    });

    it("deny list with * denies write to any agent", () => {
      const rule: PathRule = {
        rule_id: "r18",
        path: "shared",
        match_type: "prefix",
        read_agents_json: "[]",
        read_deny_agents_json: "[]",
        write_agents_json: '["*"]',
        write_deny_agents_json: '["*"]',
        enabled: 1,
        reason: "wildcard-deny-write",
      };
      expect(canAccess(agent, "shared/notes.md", "write", [rule])).toBe(false);
    });
  });
});

describe("evaluateAccess audit attribution", () => {
  const rule = (rule_id: string, path: string, agents: string[]): PathRule => ({
    rule_id,
    path,
    match_type: "prefix",
    read_agents_json: "[]",
    read_deny_agents_json: "[]",
    write_agents_json: JSON.stringify(agents),
    write_deny_agents_json: "[]",
    enabled: 1,
    reason: "test",
  });

  it("returns the exact most-specific rule that allowed a write", () => {
    expect(
      evaluateAccess(agent, "shared/notes/extra.md", "write", [
        rule("broad", "shared", ["*"]),
        rule("specific", "shared/notes", ["agent-a"]),
      ]),
    ).toEqual({ allowed: true, matchedRuleIds: ["specific"] });
  });

  it("returns every equally-specific rule participating in a decision", () => {
    expect(
      evaluateAccess(agent, "shared/notes.md", "write", [
        rule("rule-b", "shared", ["agent-a"]),
        rule("rule-a", "shared", ["agent-a"]),
      ]),
    ).toEqual({ allowed: true, matchedRuleIds: ["rule-a", "rule-b"] });
  });

  it("attributes a most-specific deny without granting access", () => {
    const deny: PathRule = {
      ...rule("deny-secret", "shared/secret", ["agent-a"]),
      write_deny_agents_json: '["agent-a"]',
    };
    expect(
      evaluateAccess(agent, "shared/secret/file.md", "write", [deny]),
    ).toEqual({ allowed: false, matchedRuleIds: ["deny-secret"] });
  });

  it("returns no rule IDs for default-deny and hard-deny decisions", () => {
    expect(evaluateAccess(agent, "unruled/file.md", "write", [])).toEqual({
      allowed: false,
      matchedRuleIds: [],
    });
    expect(
      evaluateAccess(agent, ".github/workflows/ci.yml", "write", [
        rule("would-allow", ".github", ["*"]),
      ]),
    ).toEqual({ allowed: false, matchedRuleIds: [] });
  });
});
