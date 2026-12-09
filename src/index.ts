import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { authenticate } from "./auth";
import { audit } from "./audit";
import { getContents } from "./github";
import { canAccess, canEnumerateEntry, normalizeRepoPath } from "./path-policy";
import type { Agent, Env, PathRule } from "./types";

async function loadRules(env: Env): Promise<PathRule[]> {
  const result = await env.DB.prepare(
    "SELECT rule_id,path,match_type,read_agents_json,write_agents_json,enabled,reason FROM path_rules WHERE enabled=1"
  ).all<PathRule>();
  if (!result.success) throw new Error("POLICY_UNAVAILABLE");
  for (const rule of result.results) {
    normalizeRepoPath(rule.path);
    if (rule.match_type !== "exact" && rule.match_type !== "prefix") throw new Error("INVALID_POLICY");
    for (const json of [rule.read_agents_json, rule.write_agents_json]) {
      const parsed: unknown = JSON.parse(json);
      if (!Array.isArray(parsed) || parsed.some((value) => typeof value !== "string")) throw new Error("INVALID_POLICY");
    }
  }
  return result.results;
}

function hasScope(agent: Agent, scope: string): boolean {
  const scopes: unknown = JSON.parse(agent.scopes_json);
  return Array.isArray(scopes) && scopes.includes(scope);
}

function createServer(env: Env, agent: Agent) {
  const server = new McpServer({ name: "madain", version: "0.1.0" });
  server.registerTool("whoami", {
    description: "Return the authenticated agent identity and effective repository root."
  }, async () => ({
    content: [{ type: "text", text: JSON.stringify({
      agent_id: agent.agent_id, display_name: agent.display_name, root_path: agent.root_path,
      scopes: JSON.parse(agent.scopes_json)
    }) }]
  }));

  server.registerTool("memory_read", {
    description: "Read one text file from the private memory repository, subject to path policy.",
    inputSchema: { path: z.string().min(1).max(512) }
  }, async ({ path }) => {
    if (!hasScope(agent, "memory:read")) return { isError: true, content: [{ type: "text", text: "Access denied." }] };
    let canonical: string;
    try { canonical = normalizeRepoPath(path); }
    catch { return { isError: true, content: [{ type: "text", text: "Invalid path." }] }; }
    try {
      const rules = await loadRules(env);
      if (!canAccess(agent, canonical, "read", rules)) {
        await audit(env, agent.agent_id, "read", canonical, "deny", "POLICY_DENIED");
        return { isError: true, content: [{ type: "text", text: "Access denied." }] };
      }
      const item = await getContents(env, canonical) as { type?: string; content?: string; encoding?: string };
      if (item.type !== "file" || typeof item.content !== "string" || item.encoding !== "base64") {
        return { isError: true, content: [{ type: "text", text: "Path is not a supported text file." }] };
      }
      const binary = atob(item.content.replace(/\n/g, ""));
      const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
      const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      await audit(env, agent.agent_id, "read", canonical, "allow");
      return { content: [{ type: "text", text: content }] };
    } catch (error) {
      await audit(env, agent.agent_id, "read", canonical, "error", error instanceof Error ? error.message : "UNKNOWN");
      return { isError: true, content: [{ type: "text", text: "Read failed." }] };
    }
  });

  server.registerTool("memory_list", {
    description: "List visible entries under a repository directory. Unauthorized entries and protected directory names are omitted.",
    inputSchema: { path: z.string().default("shared") }
  }, async ({ path }) => {
    if (!hasScope(agent, "memory:read")) return { isError: true, content: [{ type: "text", text: "Access denied." }] };
    let canonical: string;
    try { canonical = normalizeRepoPath(path); }
    catch { return { isError: true, content: [{ type: "text", text: "Invalid path." }] }; }
    try {
      const rules = await loadRules(env);
      if (!canAccess(agent, canonical, "read", rules)) {
        await audit(env, agent.agent_id, "list", canonical, "deny", "POLICY_DENIED");
        return { isError: true, content: [{ type: "text", text: "Access denied." }] };
      }
      const result = await getContents(env, canonical);
      if (!Array.isArray(result)) return { isError: true, content: [{ type: "text", text: "Path is not a directory." }] };
      const visible: Array<{name:string;path:string;type:string}> = [];
      for (const item of result as Array<{name:string;path:string;type:string}>) {
        try {
          const itemPath = normalizeRepoPath(item.path);
          if (canEnumerateEntry(agent, itemPath, item.type, rules)) visible.push({ name:item.name, path:itemPath, type:item.type });
        } catch { /* Omit invalid and reserved entries. */ }
      }
      await audit(env, agent.agent_id, "list", canonical, "allow");
      return { content: [{ type: "text", text: JSON.stringify(visible) }] };
    } catch {
      await audit(env, agent.agent_id, "list", canonical, "error", "LIST_FAILED");
      return { isError: true, content: [{ type: "text", text: "List failed." }] };
    }
  });
  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ status: "ok", service: "madain" });
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
    if (!["POST","GET","DELETE"].includes(request.method)) return new Response("Method not allowed", { status: 405 });
    try {
      const agent = await authenticate(request, env);
      if (!agent) return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      await loadRules(env);
      return createMcpHandler(() => createServer(env, agent))(request, env, ctx);
    } catch {
      return new Response("Gateway unavailable", { status: 503 });
    }
  }
};
