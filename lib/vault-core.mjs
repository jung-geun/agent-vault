import fs from "node:fs";
import { mkdir, readFile, writeFile, stat, readdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// A configured vault path that is blank or still holds a template placeholder such as ${user_config.vault_path} means a host failed to
// substitute a setting. Falling back to another vault would silently read and write the wrong memory, so those values are errors.
const PLACEHOLDER = /\$\{[^}]*\}/;
function assertConcretePath(value, source) {
  if (PLACEHOLDER.test(value)) throw new Error(`${source} holds an unresolved placeholder (${value}); configure the vault path before using Agent Vault.`);
}

export function resolveVaultPath(explicitPath) {
  if (explicitPath !== undefined && explicitPath !== null) {
    if (typeof explicitPath !== "string" || !explicitPath.trim()) throw new Error("The vault path option is empty; give a vault path or omit the option to use the default vault.");
    assertConcretePath(explicitPath, "The vault path option");
    return path.resolve(explicitPath.replace(/^~(?=$|\/|\\)/, os.homedir()));
  }

  if (process.env.OMP_VAULT_PATH) {
    assertConcretePath(process.env.OMP_VAULT_PATH, "OMP_VAULT_PATH");
    return path.resolve(process.env.OMP_VAULT_PATH.replace(/^~(?=$|\/|\\)/, os.homedir()));
  }

  // Check current working directory for local .vaultrc or .omp/vault.json
  const localVaultrc = path.resolve(process.cwd(), ".vaultrc");
  if (fs.existsSync(localVaultrc)) {
    try {
      const content = fs.readFileSync(localVaultrc, "utf8").trim();
      if (content) return path.resolve(content.replace(/^~(?=$|\/|\\)/, os.homedir()));
    } catch {}
  }

  const localOmpVault = path.resolve(process.cwd(), ".omp/vault.json");
  if (fs.existsSync(localOmpVault)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localOmpVault, "utf8"));
      if (parsed.vaultPath) return path.resolve(parsed.vaultPath.replace(/^~(?=$|\/|\\)/, os.homedir()));
    } catch {}
  }

  // Check user home for ~/.vaultrc
  const homeVaultrc = path.resolve(os.homedir(), ".vaultrc");
  if (fs.existsSync(homeVaultrc)) {
    try {
      const content = fs.readFileSync(homeVaultrc, "utf8").trim();
      if (content) return path.resolve(content.replace(/^~(?=$|\/|\\)/, os.homedir()));
    } catch {}
  }

  // Default fallback
  return path.resolve(os.homedir(), ".vault");
}

export async function initVault(vaultPath) {
  await mkdir(vaultPath, { recursive: true });

  // 1. Obsidian App configuration
  const obsidianDir = path.join(vaultPath, ".obsidian");
  await mkdir(obsidianDir, { recursive: true });
  const appJsonPath = path.join(obsidianDir, "app.json");
  if (!fs.existsSync(appJsonPath)) {
    await writeFile(
      appJsonPath,
      JSON.stringify(
        {
          useMarkdownLinks: false,
          newFileLocation: "current",
          attachmentFolderPath: "shared/attachments",
          alwaysUpdateLinks: true,
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
  }

  // 2. _meta directory
  const metaDir = path.join(vaultPath, "_meta");
  await mkdir(metaDir, { recursive: true });

  const configPath = path.join(metaDir, "config.json");
  if (!fs.existsSync(configPath)) {
    await writeFile(
      configPath,
      JSON.stringify(
        {
          vaultVersion: "1.0.0",
          name: "Agent LLM Wiki Vault",
          initializedAt: new Date().toISOString(),
          defaultLanguage: "ko",
          authorityModel: "normative-derived-evidence-historical",
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
  }

  const schemaPath = path.join(metaDir, "SCHEMA.md");
  if (!fs.existsSync(schemaPath)) {
    await writeFile(
      schemaPath,
      `---
id: meta-schema
title: Vault Metadata Schema & Governance
type: spec
status: active
summary: Standard schema v2, authority levels, and link conventions for this Obsidian LLM Wiki.
created: ${new Date().toISOString().slice(0, 10)}
updated: ${new Date().toISOString().slice(0, 10)}
tags: [schema, governance, llm-wiki]
sources: []
confidence: high
reviewed_at: ${new Date().toISOString().slice(0, 10)}
authority: normative
---

# Vault Metadata Schema & Governance

## 1. Authority Hierarchy

1. **Normative** (\`authority: normative\`): Active specifications (\`specs/\`) and approved decisions.
2. **Derived** (\`authority: derived\`): Synthesized concept notes, agent memories, and project indices.
3. **Evidence** (\`authority: evidence\`): Raw capture logs, dated session notes, test outputs, and handoffs.
4. **Historical** (\`authority: historical\`): Archived changes (\`changes/archive/\`) and superseded documents.

## 2. Canonical Frontmatter Sequence

Every durable note MUST maintain YAML frontmatter with this exact key sequence:

\`\`\`yaml
---
id: <kebab-id>
title: <Title Text>
type: spec | project | concept | decision | source | report | index | template
status: active | draft | contested | superseded | archived
summary: <One concise sentence>
created: YYYY-MM-DD
updated: YYYY-MM-DD
tags: [<tags...>]
sources: []
confidence: high | medium | low
reviewed_at: YYYY-MM-DD
authority: normative | derived | evidence | historical
---
\`\`\`

## 3. Link Conventions

- Use Obsidian wikilinks: \`[[projects/<project-id>/specs/<spec-file>|Display Text]]\`.
- Use vault-relative paths. Never write machine-specific absolute file paths in notes.

## 4. Wiki Notes

Curated notes under \`projects/<project-id>/wiki/\` and \`shared/knowledge/\` are checked by \`vault-cli tidy --wiki\`. Each belongs in its folder's \`index.md\` (or the project's \`index.md\`). These frontmatter fields are optional and follow the canonical sequence:

\`\`\`yaml
aliases: ["Other Name", "short-name"]   # other names for the same subject; each names one note only
provenance: claim                       # every bullet fact line carries a source marker
superseded_by: "[[projects/<project-id>/wiki/<new-note>]]"   # with status: superseded
wiki: true | false                      # opt a note into or out of the wiki checks
\`\`\`

With \`provenance: claim\`, end each fact line with its source and date, and keep disagreements visible instead of overwriting them:

\`\`\`markdown
- Search timeout is 2 000 ms. [source: spec.md §11.3 | as-of: 2026-11-18]
- CONFLICT: README says 3 [source: README.md | as-of: 2026-10-01]; spec says 5 [source: spec.md | as-of: 2026-11-18]
\`\`\`

A note longer than about 20 KB opens with a \`## Current picture\` or \`## Summary\` section.
`,
      "utf8"
    );
  }

  // 3. user directory
  const userDir = path.join(vaultPath, "user");
  await mkdir(userDir, { recursive: true });

  const profilePath = path.join(userDir, "profile.md");
  if (!fs.existsSync(profilePath)) {
    await writeFile(
      profilePath,
      `---
id: user-profile
title: User Profile & Interaction Preferences
type: concept
status: active
summary: Core user preferences, working habits, and engineering principles.
created: ${new Date().toISOString().slice(0, 10)}
updated: ${new Date().toISOString().slice(0, 10)}
tags: [user, profile, preferences]
sources: []
confidence: high
reviewed_at: ${new Date().toISOString().slice(0, 10)}
authority: derived
---

# User Profile & Interaction Preferences

## Interaction Preferences

## Work Context

## Privacy & Retention Preferences
`,
      "utf8"
    );
  }

  const codingStandardsPath = path.join(userDir, "coding-standards.md");
  if (!fs.existsSync(codingStandardsPath)) {
    await writeFile(
      codingStandardsPath,
      `---
id: user-coding-standards
title: User Coding Standards & Invariants
type: concept
status: active
summary: Language standards, architectural preferences, and testing rules.
created: ${new Date().toISOString().slice(0, 10)}
updated: ${new Date().toISOString().slice(0, 10)}
tags: [user, coding-standards, rules]
sources: []
confidence: high
reviewed_at: ${new Date().toISOString().slice(0, 10)}
authority: normative
---

# User Coding Standards & Invariants

## Engineering Principles
- Prefer correctness, maintainability, and explicit tradeoffs.
- Do not claim tests or deployments ran unless this session observed them.

## Preferred Languages & Toolchains

## Testing & Verification Expectations

## Repository Boundaries
`,
      "utf8"
    );
  }

  // 4. shared/templates directory
  const templatesDir = path.join(vaultPath, "shared", "templates");
  await mkdir(templatesDir, { recursive: true });

  const projectTemplatePath = path.join(templatesDir, "project.md");
  if (!fs.existsSync(projectTemplatePath)) {
    await writeFile(
      projectTemplatePath,
      `---
id: template-project
title: Project Index Template
type: template
status: active
summary: Standard layout and dashboard for project-scoped knowledge.
created: ${new Date().toISOString().slice(0, 10)}
updated: ${new Date().toISOString().slice(0, 10)}
tags: [template, project]
sources: []
confidence: high
reviewed_at: ${new Date().toISOString().slice(0, 10)}
authority: derived
---

# <Project Title> — Project Memory

## Summary & Objectives

## Architecture & Specs
- [[projects/<project-id>/specs/spec-system-architecture|System Architecture]]

## Agent Memories
- Coordinator: [[projects/<project-id>/agents/coordinator/short-term|Coordinator Working Memory]]
- Builder: [[projects/<project-id>/agents/builder/short-term|Builder Working Memory]]
- Investigator: [[projects/<project-id>/agents/investigator/short-term|Investigator Working Memory]]
- Reviewer: [[projects/<project-id>/agents/reviewer/short-term|Reviewer Working Memory]]

## History
- Query SQLite with \`history\`; human-readable weekly views live in \`projects/<project-id>/weekly/\`.
`,
      "utf8"
    );
  }

  // 5. projects directory
  await mkdir(path.join(vaultPath, "projects"), { recursive: true });

  // 6. Root README
  const rootReadmePath = path.join(vaultPath, "README.md");
  if (!fs.existsSync(rootReadmePath)) {
    await writeFile(
      rootReadmePath,
      `---
id: vault-root-readme
title: Agent LLM Wiki Vault Dashboard
type: index
status: active
summary: Unified cross-project knowledge base and persistent AI agent memory vault.
created: ${new Date().toISOString().slice(0, 10)}
updated: ${new Date().toISOString().slice(0, 10)}
tags: [vault, root, dashboard]
sources: []
confidence: high
reviewed_at: ${new Date().toISOString().slice(0, 10)}
authority: derived
---

# Agent LLM Wiki Vault Dashboard

Welcome to the central Obsidian LLM Wiki and persistent memory vault for OMP and autonomous AI agents.

## Navigation Hub

| Section | Description | Path |
|---|---|---|
| **User Profile** | Global preferences, engineering style | [[user/profile|User Profile]] |
| **Coding Standards** | Language rules, invariants, and guidelines | [[user/coding-standards|Coding Standards]] |
| **Schema & Rules** | Frontmatter specs and authority levels | [[_meta/SCHEMA|Schema v2]] |
| **Shared Templates** | Project, spec, change, and agent memory templates | \`shared/templates/\` |
| **Projects** | Isolated namespaces for active and archived projects | \`projects/\` |
`,
      "utf8"
    );
  }

  return { ok: true, vaultPath };
}

export function roleShortTermTemplate(projectId, title, role, today = new Date().toISOString().slice(0, 10)) {
  return `---
id: short-term-${projectId}-${role}
title: ${title} - ${role} Working Memory
type: project
status: active
summary: Current working state for the ${role} role in ${title}.
created: ${today}
updated: ${today}
tags: [short-term, ${projectId}, ${role}]
sources: ["[[projects/${projectId}/index]]"]
confidence: low
reviewed_at: ${today}
authority: derived
---

# ${title} — ${role} Working Memory

## Current State

## Open Questions

## Next Steps
`;
}

export async function scaffoldProject(vaultPath, projectId, title) {
  if (!projectId || !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(projectId)) {
    throw new Error(`Invalid project ID '${projectId}'. Must be kebab-case (e.g. 'omp-core', 'my-project').`);
  }

  const projTitle = title || projectId;
  const today = new Date().toISOString().slice(0, 10);
  const projDir = path.join(vaultPath, "projects", projectId);
  await mkdir(projDir, { recursive: true });

  // Subdirectories
  await mkdir(path.join(projDir, "specs"), { recursive: true });
  await mkdir(path.join(projDir, "changes", "archive"), { recursive: true });
  await mkdir(path.join(projDir, "wiki", "concepts"), { recursive: true });
  await mkdir(path.join(projDir, "wiki", "decisions"), { recursive: true });
  await mkdir(path.join(projDir, "weekly"), { recursive: true });
  await mkdir(path.join(projDir, "agents", "coordinator"), { recursive: true });
  await mkdir(path.join(projDir, "agents", "builder"), { recursive: true });
  await mkdir(path.join(projDir, "agents", "investigator"), { recursive: true });
  await mkdir(path.join(projDir, "agents", "reviewer"), { recursive: true });

  const files = [
    {
      filePath: path.join(projDir, "index.md"),
      content: `---
id: project-${projectId}
title: ${projTitle} Project Memory
type: project
status: active
summary: Living LLM wiki, OpenSpec specs, and agent memory root for ${projTitle}.
created: ${today}
updated: ${today}
tags: [project, ${projectId}, shared-memory]
sources: ["[[_meta/SCHEMA]]", "[[user/coding-standards]]"]
confidence: high
reviewed_at: ${today}
authority: derived
---

# ${projTitle} — Project Memory

Entry point and unified memory space for **${projTitle}**.

## 1. Directory Structure & Boundaries

- All project modifications MUST be scoped inside \`projects/${projectId}/\`.
- System architecture changes must use OpenSpec changes under \`changes/\`.

| Layer | Path | Description |
|---|---|---|
| Living Specs | [[projects/${projectId}/specs/spec-system-architecture|System Architecture]] | Normative capability specs |
| Changes | \`projects/${projectId}/changes/\` | Active & archived OpenSpec changes |
| Wiki | \`projects/${projectId}/wiki/\` | Distilled concepts and decisions |
| Weekly views | \`projects/${projectId}/weekly/YYYY-WW.md\` | Retention-limited projections of SQLite history |
| Agent Memories | \`projects/${projectId}/agents/\` | Role short-term notes; durable knowledge lives in SQLite |
| Journals and handoffs | \`history\` | SQLite entries with dates, kinds, roles and worktree metadata |

## 2. Agent Memories

- Coordinator: [[projects/${projectId}/agents/coordinator/short-term|Coordinator Working Memory]]
- Builder: [[projects/${projectId}/agents/builder/short-term|Builder Working Memory]]
- Investigator: [[projects/${projectId}/agents/investigator/short-term|Investigator Working Memory]]
- Reviewer: [[projects/${projectId}/agents/reviewer/short-term|Reviewer Working Memory]]

## Related

- [[user/coding-standards]]
- [[README]]
`,
    },
    {
      filePath: path.join(projDir, "specs", "spec-system-architecture.md"),
      content: `---
id: spec-${projectId}-system-architecture
title: ${projTitle} System Architecture Specification
type: spec
status: draft
summary: Initial OpenSpec location for ${projTitle}; no project-specific requirements have been verified or recorded yet.
created: ${today}
updated: ${today}
tags: [spec, ${projectId}, architecture, openspec]
sources: []
confidence: low
reviewed_at: ${today}
authority: derived
---

# ${projTitle} — System Architecture Specification

## Purpose

This note marks the starting location for project-specific architecture requirements. It contains no verified system behavior.

## Requirements

No normative requirements have been recorded. Establish requirements from repository evidence and reviewed change proposals before treating this note as authoritative.

## Related

- [[projects/${projectId}/index]]
`,
    },
    ...["coordinator", "builder", "investigator", "reviewer"].map((role) => ({
      filePath: path.join(projDir, "agents", role, "short-term.md"),
      content: roleShortTermTemplate(projectId, projTitle, role, today),
    })),
  ];

  for (const f of files) {
    if (!fs.existsSync(f.filePath)) {
      await writeFile(f.filePath, f.content, "utf8");
    }
  }

  return { ok: true, projectId, projectDir: projDir };
}

export async function getVaultStatus(vaultPath, projectFilter) {
  if (!fs.existsSync(vaultPath)) {
    return { ok: false, error: "vault-not-found", vaultPath };
  }

  const projectsDir = path.join(vaultPath, "projects");
  const projects = [];
  const { countMemories, openVaultMemoryDb } = await import("./memory-db.mjs");
  let db;
  let memoryDatabaseError;
  try {
    db = await openVaultMemoryDb(vaultPath, { existing: true });
  } catch (error) {
    memoryDatabaseError = { code: error.code ?? "database_unavailable", message: error.message };
  }

  if (fs.existsSync(projectsDir)) {
    const entries = await readdir(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        if (projectFilter && entry.name !== projectFilter) continue;

        const pDir = path.join(projectsDir, entry.name);
        const hasIndex = fs.existsSync(path.join(pDir, "index.md"));
        const hasSpecs = fs.existsSync(path.join(pDir, "specs"));
        const specsCount = hasSpecs ? (await readdir(path.join(pDir, "specs"))).filter((f) => f.endsWith(".md")).length : 0;
        let agentMemoryCount = memoryDatabaseError ? null : 0;
        if (db) {
          for (const role of ["coordinator", "builder", "investigator", "reviewer"]) {
            if (countMemories(db, { scope: "project", project: entry.name, role }) > 0) agentMemoryCount++;
          }
        }

        projects.push({
          id: entry.name,
          hasIndex,
          specsCount,
          agentMemoryCount,
        });
      }
    }
  }

  return {
    ok: true,
    vaultPath,
    isObsidianVault: fs.existsSync(path.join(vaultPath, ".obsidian")),
    projectsCount: projects.length,
    projects,
    ...(memoryDatabaseError ? { memoryDatabaseError } : {}),
  };
}
