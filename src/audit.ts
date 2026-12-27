import type { Env } from "./types";

export async function audit(
  env: Env,
  agentId: string,
  action: string,
  path: string | null,
  outcome: "allow" | "deny" | "error",
  detailCode?: string,
  commitSha?: string,
  authorizationRuleIds: string[] = [],
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO audit_log (event_id, agent_id, action, path, outcome, detail_code, github_commit_sha, authorization_rule_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
      crypto.randomUUID(),
      agentId,
      action,
      path,
      outcome,
      detailCode ?? null,
      commitSha ?? null,
      JSON.stringify(authorizationRuleIds),
    )
    .run();
}
