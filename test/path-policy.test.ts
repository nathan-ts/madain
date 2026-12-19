import { describe, expect, it } from "vitest";
import {
  canAccess,
  canEnumerateEntry,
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
    expect(canAccess(writeAgent, "agent-w/notes.md", "write", [])).toBe(true);
  });
  it("allows writes under shared/", () => {
    expect(canAccess(writeAgent, "shared/notes.md", "write", [])).toBe(true);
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
      write_agents_json: "[]",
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
        write_agents_json: '["agent-w"]',
        enabled: 1,
        reason: "",
      },
      {
        rule_id: "narrow",
        path: "shared/locked",
        match_type: "prefix",
        read_agents_json: '["agent-w"]',
        write_agents_json: "[]",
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
      write_agents_json: "[]",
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
      write_agents_json: "[]",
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
      write_agents_json: "[]",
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
      write_agents_json: "[]",
      enabled: 1,
      reason: "",
    };
    expect(canEnumerateEntry(readAgent, "shared/private", "dir", [rule])).toBe(
      true,
    );
  });
  it("allows enumerating a file the agent can read", () => {
    expect(canEnumerateEntry(readAgent, "agent-r/notes.md", "file", [])).toBe(
      true,
    );
  });
});

describe("canAccess", () => {
  it("default-denies reads outside the agent root and shared/", () => {
    expect(canAccess(agent, "muse/MEMORY.md", "read", [])).toBe(false);
    expect(canAccess(agent, "agent-a/MEMORY.md", "read", [])).toBe(true);
    expect(canAccess(agent, "shared/notes.md", "read", [])).toBe(true);
    // Segment boundary: a root-prefix lookalike is not the root.
    expect(canAccess(agent, "agent-a-evil/notes.md", "read", [])).toBe(false);
  });
  it("an explicit rule can grant a read outside the root, and only to listed agents", () => {
    const rule: PathRule = {
      rule_id: "r3",
      path: "muse/public",
      match_type: "prefix",
      read_agents_json: '["agent-a"]',
      write_agents_json: "[]",
      enabled: 1,
      reason: "grant",
    };
    expect(canAccess(agent, "muse/public/notes.md", "read", [rule])).toBe(true);
    expect(canAccess(agent, "muse/private/notes.md", "read", [rule])).toBe(
      false,
    );
  });
  it("limits writes to the agent root and shared tree", () => {
    expect(canAccess(agent, "agent-a/notes.md", "write", [])).toBe(true);
    expect(canAccess(agent, "shared/notes.md", "write", [])).toBe(true);
    expect(canAccess(agent, "agent-b/notes.md", "write", [])).toBe(false);
  });
  it("denies protected paths unless the identity is allowlisted", () => {
    const rule: PathRule = {
      rule_id: "r1",
      path: "shared/private",
      match_type: "prefix",
      read_agents_json: '["agent-b"]',
      write_agents_json: "[]",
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
        write_agents_json: "[]",
        enabled: 1,
        reason: "",
      },
      {
        rule_id: "narrow",
        path: "shared/locked",
        match_type: "prefix",
        read_agents_json: '["agent-b"]',
        write_agents_json: "[]",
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
      write_agents_json: "[]",
      enabled: 1,
      reason: "",
    };
    expect(canEnumerateEntry(agent, "shared/private", "dir", [rule])).toBe(
      false,
    );
  });
});
