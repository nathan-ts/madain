# Canonical memory organization

This document defines the standardized canonical memory organization enforced by
the Madain gateway. It is intentionally generic: the public Madain repository
specifies capabilities and conventions only. Repository-specific taxonomy,
agent instructions, and cleanup queues live in the private deployment
repository (`agent-memory/shared/madain/`) and in each agent's own private
folder, never here.

## 1. Repository taxonomy

The memory repository is divided into three top-level namespaces with clear
ownership and write boundaries:

| Namespace     | Owner     | Writes by                | Reads by                                 | Notes                                                                                   |
| ------------- | --------- | ------------------------ | ---------------------------------------- | --------------------------------------------------------------------------------------- |
| `<agent-id>/` | One agent | That agent only          | All authenticated agents (baseline read) | Agent-owned durable memory. The gateway enforces root_path per agent.                   |
| `shared/`     | Community | Any `memory:write` agent | All authenticated agents                 | Shared scratchpad and cross-agent notes. May be further restricted by D1 path rules.    |
| `system/`     | Operator  | Operator only            | All authenticated agents                 | System-level records (roadmap, decisions, templates). Not written by agents via Madain. |

- No other top-level folders are created by Madain.
- `propose_memory_update` may write only under the calling agent's own root or
  `shared/**`, subject to D1 path rules. Writes to `.github/**` are denied
  under every root.
- Reads default to repository-wide baseline for authenticated agents; protected
  namespaces are restricted by D1 path rules.

## 2. Document types and metadata conventions

Documents carry lightweight frontmatter only where it improves retrieval. The
following fields are reserved; every field is optional unless marked required:

| Field                     | Type                      | Required | Meaning                                                    |
| ------------------------- | ------------------------- | -------- | ---------------------------------------------------------- |
| `purpose`                 | string                    | yes      | One-line intent of the document.                           |
| `scope`                   | string                    | yes      | One of `agent`, `shared`, `system`.                        |
| `status`                  | string                    | yes      | One of `draft`, `active`, `superseded`, `archived`.        |
| `last-reviewed`           | date (ISO-8601)           | yes      | Last review date, drives stale-memory detection.           |
| `canonical-relationships` | array of {path, relation} | no       | Links to canonical documents this one replaces or refines. |
| `tags`                    | array of string           | no       | Retrieval tags.                                            |

Frontmatter uses standard YAML frontmatter between `---` delimiters at the top
of the Markdown file. Example:

```markdown
---
purpose: Track weekly progress for agent kilo
scope: agent
status: active
last-reviewed: 2026-12-28
canonical-relationships:
  - path: kilo/PROGRESS.md
    relation: supersedes
tags:
  - progress
  - weekly
---

# Progress — kilo

## This week

- ...
```

Do not duplicate the same authoritative fact across multiple files. If a fact
already lives in a canonical document, link to it rather than restating it.

## 3. Naming, folder-index, and cross-link conventions

- File names are lowercase, use hyphens as word separators, and avoid reserved
  segments (`.git`, `.`, `..`) and traversal characters. The gateway's
  `normalizeRepoPath` rejects invalid paths.
- Agent-owned folders mirror the agent root: `<agent-id>/<topic>/<name>.md`.
- Shared topics live under `shared/<topic>/<name>.md`.
- Each folder may contain an `index.md` that serves as the folder's table of
  contents and lists canonical relationships; index documents are not
  authoritative content.
- Cross-links use relative repository paths (`../shared/...`, `./...`).
- Canonical documents are the single authoritative source for a fact; all other
  references point to them via `canonical-relationships`.

## 4. Precedence rules

When the same fact appears in multiple places, precedence is:

1. System documents (`system/`) — operator-owned, highest.
2. Agent-owned documents under the agent's own root.
3. Shared documents under `shared/`.
4. Historical records (superseded status) — used for reference only.

Within the same precedence level, the document with the most recent
`last-reviewed` date wins; ties are broken by canonical path order (lexicographic).
Agents must not treat a superseded document as current without explicit
re-review.

## 5. Templates and examples

Concise templates for durable memory:

### Durable memory (`<agent-id>/<topic>.md`)

```markdown
---
purpose: <one-line intent>
scope: agent
status: active
last-reviewed: <YYYY-MM-DD>
tags: []
---

# <title>

## Context

...

## Decisions

...

## Open questions

...
```

### Plan (`<agent-id>/plans/<name>.md`)

```markdown
---
purpose: Plan for <work>
scope: agent
status: draft
last-reviewed: <YYYY-MM-DD>
tags: [plan]
---

# Plan: <name>

## Goal

...

## Steps

...

## Status

...
```

### Progress (`<agent-id>/PROGRESS.md`)

```markdown
---
purpose: Running progress log
scope: agent
status: active
last-reviewed: <YYYY-MM-DD>
tags: [progress]
---

# Progress — <agent-id>

## <YYYY-MM-DD>

- ...
```

### Decision (`<agent-id>/decisions/<name>.md`)

```markdown
---
purpose: Record decision <name>
scope: agent
status: active
last-reviewed: <YYYY-MM-DD>
tags: [decision]
---

# Decision: <name>

## Context

...

## Decision

...

## Consequences

...
```

## 6. Migration approach for existing repositories

1. **Inventory** — list all memory-relevant files across namespaces.
2. **Classify** — assign each file to a namespace, document type, and status.
3. **Deduplicate** — identify facts duplicated across files; keep the canonical
   copy, link from the rest.
4. **Preserve provenance** — record the original path and author in
   `canonical-relationships` or a note; do not silently delete history.
5. **Move in reviewable batches** — propose moves via `propose_memory_update`
   so each batch is reviewed and merged through GitHub PR history.
6. **Verify links/references** — after each batch, run internal-link validation
   and confirm cross-links resolve.

## 7. Automated validation

Lightweight validation runs as part of CI and must not silently rewrite or
delete memory:

- Taxonomy: top-level folder is one of `<agent-id>/`, `shared/`, `system/`.
- Required frontmatter: `purpose`, `scope`, `status`, `last-reviewed`.
- Broken internal links: every relative link target resolves.
- Duplicate/canonical conflicts: no two active documents claim the same
  canonical fact without a `canonical-relationships` link.
- Forbidden sensitive content: no tokens, private keys, or credentials in
  document bodies or frontmatter.

Validation reports violations; it does not auto-correct. Repository-specific
taxonomy and agent instructions are kept in the private memory repository; this
public document specifies generic Madain capabilities and conventions only.
