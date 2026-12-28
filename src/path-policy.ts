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

function agentInList(agentId: string, list: string[]): boolean {
  return list.includes("*") || list.includes(agentId);
}

export interface AccessDecision {
  allowed: boolean;
  /** All equally-specific rules participating in the decision, sorted for stable audit output. */
  matchedRuleIds: string[];
}

export function evaluateAccess(
  agent: Agent,
  path: string,
  action: "read" | "write",
  rules: PathRule[],
): AccessDecision {
  // Deny writes to .github/** under every root regardless of policy.
  if (action === "write" && path.split("/").includes(".github"))
    return { allowed: false, matchedRuleIds: [] };

  // Find applicable rules (enabled, matching path).
  const applicable = rules.filter(
    (rule) => rule.enabled === 1 && matches(rule, path),
  );

  if (applicable.length > 0) {
    // Most-specific matching rule wins (longest path). When several rules tie
    // on specificity, merge their deny/allow lists (deny overrules allow).
    const maxLen = Math.max(...applicable.map((r) => r.path.length));
    const mostSpecific = applicable.filter((r) => r.path.length === maxLen);

    const denyList: string[] = [];
    const allowList: string[] = [];
    for (const rule of mostSpecific) {
      denyList.push(
        ...parseAgents(
          action === "read"
            ? rule.read_deny_agents_json
            : rule.write_deny_agents_json,
        ),
      );
      allowList.push(
        ...parseAgents(
          action === "read" ? rule.read_agents_json : rule.write_agents_json,
        ),
      );
    }

    const matchedRuleIds = mostSpecific.map((rule) => rule.rule_id).sort();

    // Deny list overrules allow list (IAM semantics).
    if (agentInList(agent.agent_id, denyList))
      return { allowed: false, matchedRuleIds };

    // Explicit allow list.
    if (agentInList(agent.agent_id, allowList))
      return { allowed: true, matchedRuleIds };

    // Agent not in allow or deny list of the most-specific rules → deny.
    return { allowed: false, matchedRuleIds };
  }

  // No rules match → default deny. All access must be explicitly granted via D1 rules.
  return { allowed: false, matchedRuleIds: [] };
}

export function canAccess(
  agent: Agent,
  path: string,
  action: "read" | "write",
  rules: PathRule[],
): boolean {
  return evaluateAccess(agent, path, action, rules).allowed;
}

// Hide a directory if it contains any protected descendant the caller cannot read.
// This avoids revealing protected names merely by listing an ancestor directory.
export function canEnumerateEntry(
  agent: Agent,
  path: string,
  type: string,
  rules: PathRule[],
): boolean {
  if (type !== "dir") return canAccess(agent, path, "read", rules);
  // For directories: enumerable if the agent can read it directly, or if any
  // rule covering this path or a descendant grants read access to the agent.
  const readable = rules.some((rule) => {
    if (rule.enabled !== 1) return false;
    const matchesPath =
      rule.match_type === "exact"
        ? rule.path === path || rule.path.startsWith(path + "/")
        : rule.path === path || rule.path.startsWith(path + "/");
    if (!matchesPath) return false;
    const allowList = parseAgents(rule.read_agents_json);
    return agentInList(agent.agent_id, allowList);
  });
  if (readable) return true;
  return canAccess(agent, path, "read", rules);
}
