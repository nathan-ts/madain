import type { Agent, PathRule } from "./types";

export function normalizeRepoPath(input: string): string {
  if (
    !input ||
    input.length > 512 ||
    input.startsWith("/") ||
    input.includes("\\") ||
    /[%\u0000-\u001f\u007f]/u.test(input) ||
    input.normalize("NFC") !== input ||
    input
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part.trim() !== part ||
          part === ".git",
      )
  ) {
    throw new Error("INVALID_PATH");
  }
  return input;
}

function matches(rule: PathRule, path: string): boolean {
  return rule.match_type === "exact"
    ? path === rule.path
    : path === rule.path || path.startsWith(rule.path.replace(/\/$/, "") + "/");
}

function parseAgents(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed) || parsed.some((v) => typeof v !== "string"))
    throw new Error("INVALID_POLICY");
  return parsed;
}

export function canAccess(
  agent: Agent,
  path: string,
  action: "read" | "write",
  rules: PathRule[],
): boolean {
  const root = agent.root_path.replace(/\/$/, "");
  const inOwnRoot = path === root || path.startsWith(root + "/");
  const inShared = path === "shared" || path.startsWith("shared/");
  // Deny writes to .github/** under every root regardless of D3 (finding 6).
  if (action === "write" && path.split("/").includes(".github")) return false;
  const applicable = rules
    .filter((rule) => rule.enabled === 1 && matches(rule, path));
  if (applicable.length > 0) {
    // Most-specific matching rule takes precedence (longest path wins).
    // Ties at the same specificity: if any tied rule grants the action,
    // the agent is allowed (OR semantics for equal specificity).
    const maxLen = Math.max(...applicable.map((r) => r.path.length));
    const mostSpecific = applicable.filter((r) => r.path.length === maxLen);
    const allowed = mostSpecific.some((rule) => {
      const list = parseAgents(
        action === "read" ? rule.read_agents_json : rule.write_agents_json,
      );
      return list.includes(agent.agent_id);
    });
    return allowed;
  }
  // Default-deny: without an explicit allowlist rule, an agent may only
  // reach its own root and shared/. Other agents' roots are never readable
  // by default. An applicable rule above remains the explicit-grant path.
  return inOwnRoot || inShared;
}

// Hide a directory if it contains any protected descendant the caller cannot read.
// This avoids revealing protected names merely by listing an ancestor directory.
export function canEnumerateEntry(
  agent: Agent,
  path: string,
  type: string,
  rules: PathRule[],
): boolean {
  if (!canAccess(agent, path, "read", rules)) return false;
  if (type !== "dir") return true;
  return !rules.some((rule) => {
    const descendant =
      rule.match_type === "exact"
        ? rule.path.startsWith(path + "/")
        : rule.path === path || rule.path.startsWith(path + "/");
    return (
      rule.enabled === 1 &&
      descendant &&
      !parseAgents(rule.read_agents_json).includes(agent.agent_id)
    );
  });
}
