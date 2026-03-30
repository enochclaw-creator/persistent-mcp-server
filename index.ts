// ============================================================
// Persistent MCP Server — Semantic Memory with Self-Improving Retrieval
// Supabase Edge Function — Deno runtime
// ============================================================
// A Model Context Protocol (MCP) server that gives AI agents
// persistent, searchable memory across conversations.
//
// Features:
//   - Semantic search via pgvector embeddings
//   - Auto-extracted metadata (topics, people, action items)
//   - Multi-agent auth with scoped permissions
//   - Self-assessment scorecard with 7 scoring dimensions
//   - Spark intelligence engine (analyze, research, dashboard)
//   - Explicit + implicit retrieval feedback loop
//   - Full audit trail on every operation
//
// Deploy: supabase functions deploy persistent-mcp --no-verify-jwt
// ============================================================

import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { zodToJsonSchema } from "npm:zod-to-json-schema@3.23.5";

// ── Configuration ──────────────────────────────────────────
// Customize these for your own deployment

/** Projects your system tracks. Add/remove as needed, then redeploy. */
const PROJECTS: string[] = [
  "default",
  "personal",
  "work",
  "research",
  "infrastructure",
];

/** Spark intelligence engine modes */
const SPARK_MODES = ["analyze", "research", "dashboard", "full"] as const;

/** Models used via OpenRouter — swap to any compatible model */
const EMBEDDING_MODEL = "openai/text-embedding-3-small";
const EXTRACTION_MODEL = "openai/gpt-4o-mini";
const ANALYSIS_MODEL = "anthropic/claude-haiku-4-5";
const NARRATIVE_MODEL = "openai/gpt-4o-mini";

// ── Supabase Client ────────────────────────────────────────

function getSupabase() {
  return createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );
}

// ── OpenRouter Helpers ─────────────────────────────────────

const OPENROUTER_KEY = () => Deno.env.get("OPENROUTER_API_KEY")!;

async function generateEmbedding(text: string): Promise<number[]> {
  const res = await fetch("https://openrouter.ai/api/v1/embeddings", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_KEY()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: EMBEDDING_MODEL, input: text }),
  });
  if (!res.ok)
    throw new Error(`Embedding failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.data[0].embedding;
}

async function llmCall(
  prompt: string,
  model = EXTRACTION_MODEL,
  systemPrompt?: string
): Promise<string> {
  const messages: { role: string; content: string }[] = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: prompt });

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_KEY()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, messages, max_tokens: 2000 }),
  });
  if (!res.ok)
    throw new Error(`LLM call failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.choices[0].message.content;
}

// ── Auth & Audit ───────────────────────────────────────────

async function authenticateAgent(supabase: any, rawKey: string) {
  const encoder = new TextEncoder();
  const data = encoder.encode(rawKey);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const keyHash = hashArray
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const { data: agent, error } = await supabase
    .from("agents")
    .select("id, name, scopes, project_filter, active")
    .eq("key_hash", keyHash)
    .eq("active", true)
    .single();

  if (error || !agent) return null;

  await supabase
    .from("agents")
    .update({ last_seen_at: new Date().toISOString() })
    .eq("id", agent.id);

  return agent;
}

function agentCanUseTool(agent: any, toolName: string): boolean {
  const scopes = agent.scopes;
  if (scopes.includes("master")) return true;

  const toolScopeMap: Record<string, string[]> = {
    capture_thought: ["capture-only", "capture"],
    search_thoughts: ["read-only", "search", "read"],
    browse_thoughts: ["read-only", "browse", "read"],
    brain_stats: ["read-only", "stats", "read"],
    spark: ["spark-only", "spark"],
    update_thought: ["write", "update"],
    delete_thought: ["write", "delete"],
    scorecard: ["read-only", "stats", "spark", "scorecard"],
    feedback: ["capture-only", "capture", "write", "feedback"],
  };

  const allowed = toolScopeMap[toolName] || [];
  return scopes.some((s: string) => allowed.includes(s));
}

async function auditLog(supabase: any, entry: Record<string, any>) {
  await supabase.from("agent_audit_log").insert(entry);
}

// ── Metadata Extraction ────────────────────────────────────

async function extractMetadata(content: string) {
  const projectList = PROJECTS.join("|");
  const prompt = `Extract metadata from this thought. Return ONLY valid JSON, no markdown.

Thought: "${content}"

Return this exact JSON structure (omit empty arrays):
{
  "type": "observation|decision|action_item|idea|reference|question|build_log|signal",
  "topics": ["topic1", "topic2"],
  "people": ["person1"],
  "action_items": ["action1"],
  "project_hint": "${projectList}|null",
  "importance": 5,
  "summary": "one-line summary"
}`;

  try {
    const raw = await llmCall(prompt);
    const cleaned = raw
      .replace(/```json\n?/g, "")
      .replace(/```\n?/g, "")
      .trim();
    return JSON.parse(cleaned);
  } catch {
    return { type: "observation", topics: [], extraction_error: true };
  }
}

// ── Telegram Helper (optional) ─────────────────────────────

async function sendTelegram(text: string): Promise<boolean> {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN");
  const chatId = Deno.env.get("TELEGRAM_CHAT_ID");
  if (!token || !chatId) return false;

  try {
    const res = await fetch(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text: text.substring(0, 4096),
          parse_mode: "Markdown",
        }),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

// ── Spark Engine ───────────────────────────────────────────

async function sparkAnalyze(supabase: any, project?: string) {
  let query = supabase
    .from("thoughts")
    .select("content, project, metadata, importance, created_at")
    .eq("is_deleted", false)
    .order("created_at", { ascending: false })
    .limit(30);

  if (project) query = query.eq("project", project);

  const { data: thoughts } = await query;
  if (!thoughts || thoughts.length === 0) {
    return { status: "empty", message: "No memories found to analyze." };
  }

  const thoughtsText = thoughts
    .map(
      (t: any, i: number) =>
        `[${i + 1}] (${t.project}) [imp:${t.importance}] ${t.content}`
    )
    .join("\n");

  const analysis = await llmCall(
    `Analyze these ${thoughts.length} memories from the system.

MEMORIES:
${thoughtsText}

Provide a structured analysis:
1. PATTERNS: What topics dominate? What's recurring?
2. GAPS: Projects with memories but no recent activity?
3. CHRONIC BLOCKERS: Items deferred 3+ times
4. CROSS-PROJECT CONNECTIONS: Insights linking multiple projects
5. TIME PATTERNS: When are decisions being made vs deferred?
6. TOP 3 RECOMMENDED ACTIONS: Specific, actionable next steps

Return as structured JSON with these exact keys:
{ "patterns": [...], "gaps": [...], "chronic_blockers": [...], "cross_project": [...], "time_patterns": [...], "recommended_actions": [...], "summary": "2-3 sentence executive summary" }`,
    ANALYSIS_MODEL,
    "You are an intelligence analysis engine for a persistent memory system. Be direct, specific, actionable. No filler."
  );

  try {
    const cleaned = analysis
      .replace(/```json\n?/g, "")
      .replace(/```\n?/g, "")
      .trim();
    return JSON.parse(cleaned);
  } catch {
    return { raw_analysis: analysis, parse_error: true };
  }
}

async function sparkDashboard(supabase: any) {
  const [
    { data: health },
    { data: sessions },
    { data: actionThoughts },
    { data: agentActivity },
  ] = await Promise.all([
    supabase.rpc("project_health"),
    supabase
      .from("build_sessions")
      .select("*")
      .order("started_at", { ascending: false })
      .limit(10),
    supabase
      .from("thoughts")
      .select("content, project, metadata, created_at")
      .eq("is_deleted", false)
      .not("metadata->action_items", "eq", "[]")
      .order("created_at", { ascending: false })
      .limit(50),
    supabase
      .from("agent_audit_log")
      .select("agent_name, tool_name, created_at")
      .order("created_at", { ascending: false })
      .limit(20),
  ]);

  return {
    project_health: health || [],
    recent_sessions: sessions || [],
    action_items: (actionThoughts || []).map((t: any) => ({
      content: t.content,
      project: t.project,
      actions: t.metadata?.action_items || [],
      captured_at: t.created_at,
    })),
    agent_activity: agentActivity || [],
    generated_at: new Date().toISOString(),
  };
}

async function sparkResearch(supabase: any, project?: string) {
  let query = supabase
    .from("thoughts")
    .select("content, project, metadata")
    .eq("is_deleted", false)
    .order("created_at", { ascending: false })
    .limit(10);

  if (project) query = query.eq("project", project);

  const { data: recent } = await query;
  const context = (recent || [])
    .map((t: any) => `(${t.project}) ${t.content}`)
    .join("\n");

  const researchPrompt = `Based on recent memories${project ? ` about ${project}` : ""}, generate a research brief.

Recent context:
${context}

Provide:
- Key themes and patterns
- Gaps in knowledge or execution
- Suggested research directions
- Priority items to investigate

Return as JSON: { "project": "${project || "all"}", "findings": [...], "priority_items": [...], "summary": "..." }`;

  const research = await llmCall(
    researchPrompt,
    ANALYSIS_MODEL,
    "You are a research engine for a persistent memory system. Provide actionable intelligence, not generic advice."
  );

  try {
    const cleaned = research
      .replace(/```json\n?/g, "")
      .replace(/```\n?/g, "")
      .trim();
    return JSON.parse(cleaned);
  } catch {
    return { raw_research: research, parse_error: true };
  }
}

// ── Tool Registration ──────────────────────────────────────

function registerTools(agent: any, supabase: any) {
  const tools: any[] = [];

  function addTool(
    name: string,
    description: string,
    schema: Record<string, any>,
    handler: (args: any) => Promise<any>
  ) {
    const zodObj = z.object(schema);
    const jsonSchema = zodToJsonSchema(zodObj, { target: "jsonSchema7" });
    tools.push({ name, description, inputSchema: jsonSchema, handler });
  }

  // ── Tool 1: capture_thought ─────────────────────────────

  addTool(
    "capture_thought",
    "Store a memory with auto-embedding, metadata extraction, and project tagging",
    {
      content: z
        .string()
        .describe("The thought, decision, observation, or note to capture"),
      project: z
        .enum(PROJECTS as [string, ...string[]])
        .optional()
        .describe("Project tag (auto-detected if omitted)"),
      importance: z
        .number()
        .min(1)
        .max(10)
        .optional()
        .describe("Importance 1-10 (auto-detected if omitted)"),
    },
    async ({ content, project, importance }) => {
      if (!agentCanUseTool(agent, "capture_thought")) {
        return {
          content: [{ type: "text", text: "⛔ Agent lacks capture permission." }],
        };
      }

      try {
        const [embedding, metadata] = await Promise.all([
          generateEmbedding(content),
          extractMetadata(content),
        ]);

        const resolvedProject = project || metadata.project_hint || "default";
        const resolvedImportance = importance || metadata.importance || 5;
        delete metadata.project_hint;

        const { data, error } = await supabase
          .from("thoughts")
          .insert({
            content,
            embedding: JSON.stringify(embedding),
            project: resolvedProject,
            metadata,
            source_agent: agent.id,
            importance: resolvedImportance,
          })
          .select("id, project, metadata, importance, created_at")
          .single();

        if (error) throw error;

        await auditLog(supabase, {
          agent_id: agent.id,
          agent_name: agent.name,
          tool_name: "capture_thought",
          input_summary: content.substring(0, 200),
          success: true,
        });

        return {
          content: [
            {
              type: "text",
              text: `✅ Captured

🆔 ${data.id}
📂 Project: ${data.project}
⚡ Importance: ${data.importance}/10
🏷️ Type: ${data.metadata.type || "observation"}
📌 Topics: ${data.metadata.topics?.join(", ") || "none"}
👤 People: ${data.metadata.people?.join(", ") || "none"}
📋 Actions: ${data.metadata.action_items?.join("; ") || "none"}`,
            },
          ],
        };
      } catch (err) {
        await auditLog(supabase, {
          agent_id: agent.id,
          agent_name: agent.name,
          tool_name: "capture_thought",
          input_summary: content.substring(0, 200),
          success: false,
          error_message: String(err),
        });
        return {
          content: [{ type: "text", text: `❌ Capture failed: ${err}` }],
        };
      }
    }
  );

  // ── Tool 2: search_thoughts ─────────────────────────────

  addTool(
    "search_thoughts",
    "Semantic search across memories by meaning, with optional project and metadata filters",
    {
      query: z.string().describe("Natural language search query"),
      project: z
        .enum(PROJECTS as [string, ...string[]])
        .optional()
        .describe("Filter to specific project"),
      threshold: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Similarity threshold 0-1 (default 0.65, lower = wider net)"),
      limit: z
        .number()
        .min(1)
        .max(50)
        .optional()
        .describe("Max results (default 10)"),
    },
    async ({ query, project, threshold, limit }) => {
      if (!agentCanUseTool(agent, "search_thoughts")) {
        return {
          content: [{ type: "text", text: "⛔ Agent lacks search permission." }],
        };
      }

      try {
        const embedding = await generateEmbedding(query);

        const { data, error } = await supabase.rpc("match_thoughts", {
          query_embedding: JSON.stringify(embedding),
          match_threshold: threshold || 0.65,
          match_count: limit || 10,
          filter_project: project || null,
          filter_metadata: {},
        });

        if (error) throw error;

        await auditLog(supabase, {
          agent_id: agent.id,
          agent_name: agent.name,
          tool_name: "search_thoughts",
          input_summary: query.substring(0, 200),
          success: true,
        });

        if (!data || data.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `🔍 No matches for "${query}"${project ? ` in ${project}` : ""}. Try lowering threshold or broader terms.`,
              },
            ],
          };
        }

        // Track retrieval counts + implicit feedback
        const ids = data.map((t: any) => t.id);
        await Promise.all([
          ...ids.map((tid: string) =>
            supabase.rpc("increment_retrieval", { tid })
          ),
          supabase.from("thought_feedback").insert(
            data.map((t: any) => ({
              thought_id: t.id,
              query: query,
              similarity: t.similarity,
              was_useful: true,
              feedback_type: "implicit",
              agent_id: agent.id,
            }))
          ),
        ]);

        const results = data
          .map(
            (t: any, i: number) =>
              `**${i + 1}.** [${t.similarity.toFixed(2)}] (${t.project}) ⚡${t.importance}\n${t.content}\n🏷️ ${t.metadata?.topics?.join(", ") || "—"} | 📅 ${new Date(t.created_at).toLocaleDateString()}`
          )
          .join("\n\n");

        return {
          content: [
            {
              type: "text",
              text: `🔍 Found ${data.length} match${data.length === 1 ? "" : "es"} for "${query}"${project ? ` in ${project}` : ""}:\n\n${results}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `❌ Search failed: ${err}` }],
        };
      }
    }
  );

  // ── Tool 3: browse_thoughts ─────────────────────────────

  addTool(
    "browse_thoughts",
    "List recent memories with optional project/date/type filters",
    {
      project: z
        .enum(PROJECTS as [string, ...string[]])
        .optional()
        .describe("Filter by project"),
      type: z
        .string()
        .optional()
        .describe(
          "Filter by type (observation, decision, action_item, idea, build_log, etc.)"
        ),
      days: z
        .number()
        .optional()
        .describe("Only show thoughts from last N days (default 7)"),
      limit: z
        .number()
        .min(1)
        .max(100)
        .optional()
        .describe("Max results (default 20)"),
    },
    async ({ project, type, days, limit: maxResults }) => {
      if (!agentCanUseTool(agent, "browse_thoughts")) {
        return {
          content: [{ type: "text", text: "⛔ Agent lacks browse permission." }],
        };
      }

      try {
        let query = supabase
          .from("thoughts")
          .select("id, content, project, metadata, importance, created_at")
          .eq("is_deleted", false)
          .order("created_at", { ascending: false })
          .limit(maxResults || 20);

        if (project) query = query.eq("project", project);
        if (days) {
          const since = new Date(
            Date.now() - days * 86400000
          ).toISOString();
          query = query.gte("created_at", since);
        }
        if (type) query = query.contains("metadata", { type });

        const { data, error } = await query;
        if (error) throw error;

        await auditLog(supabase, {
          agent_id: agent.id,
          agent_name: agent.name,
          tool_name: "browse_thoughts",
          input_summary: `project=${project || "all"} type=${type || "all"} days=${days || 7}`,
          success: true,
        });

        if (!data || data.length === 0) {
          return {
            content: [{ type: "text", text: "📭 No thoughts match those filters." }],
          };
        }

        const results = data
          .map(
            (t: any) =>
              `• (${t.project}) ⚡${t.importance} — ${t.content.substring(0, 150)}${t.content.length > 150 ? "…" : ""}\n  📅 ${new Date(t.created_at).toLocaleDateString()} | 🏷️ ${t.metadata?.type || "—"}`
          )
          .join("\n\n");

        return {
          content: [
            {
              type: "text",
              text: `📋 ${data.length} recent thought${data.length === 1 ? "" : "s"}:\n\n${results}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `❌ Browse failed: ${err}` }],
        };
      }
    }
  );

  // ── Tool 4: brain_stats ─────────────────────────────────

  addTool(
    "brain_stats",
    "System overview: thought counts by project, recent activity, top topics, agent usage",
    {},
    async () => {
      if (!agentCanUseTool(agent, "brain_stats")) {
        return {
          content: [{ type: "text", text: "⛔ Agent lacks stats permission." }],
        };
      }

      try {
        const { data: health } = await supabase.rpc("project_health");
        const { count: totalCount } = await supabase
          .from("thoughts")
          .select("*", { count: "exact", head: true })
          .eq("is_deleted", false);

        const { data: recentAgents } = await supabase
          .from("agent_audit_log")
          .select("agent_name, tool_name")
          .order("created_at", { ascending: false })
          .limit(10);

        await auditLog(supabase, {
          agent_id: agent.id,
          agent_name: agent.name,
          tool_name: "brain_stats",
          input_summary: "stats request",
          success: true,
        });

        const healthText = (health || [])
          .map(
            (h: any) =>
              `📂 **${h.project}**: ${h.total_thoughts} total | ${h.thoughts_last_7d} (7d) | ${h.thoughts_last_30d} (30d) | avg imp: ${h.avg_importance} | actions: ${h.unresolved_actions}`
          )
          .join("\n");

        const agentText = (recentAgents || [])
          .map((a: any) => `  ${a.agent_name} → ${a.tool_name}`)
          .join("\n");

        return {
          content: [
            {
              type: "text",
              text: `🧠 Brain Stats\n\n📊 Total memories: ${totalCount || 0}\n\n${healthText || "No data yet."}\n\n🤖 Recent agent activity:\n${agentText || "  No activity yet."}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `❌ Stats failed: ${err}` }],
        };
      }
    }
  );

  // ── Tool 5: spark ───────────────────────────────────────

  addTool(
    "spark",
    "Intelligence engine. Modes: analyze (patterns/gaps), research (project intel), dashboard (health metrics), full (analyze+dashboard). Returns structured reports, optionally pushes to Telegram.",
    {
      mode: z
        .enum(SPARK_MODES)
        .optional()
        .describe("Intelligence mode (default: full)"),
      project: z
        .enum(PROJECTS as [string, ...string[]])
        .optional()
        .describe("Focus on specific project (default: all)"),
      push_telegram: z
        .boolean()
        .optional()
        .describe("Push report to Telegram (default: true for full mode)"),
    },
    async ({ mode: sparkMode, project, push_telegram }) => {
      if (!agentCanUseTool(agent, "spark")) {
        return {
          content: [{ type: "text", text: "⛔ Agent lacks spark permission." }],
        };
      }

      const selectedMode = sparkMode || "full";
      const shouldPush = push_telegram ?? selectedMode === "full";

      try {
        const report: Record<string, any> = {};
        let summaryText = "";

        if (selectedMode === "analyze" || selectedMode === "full") {
          const analysis = await sparkAnalyze(supabase, project);
          report.analysis = analysis;
          summaryText += `📊 *Spark — Analysis*\n${analysis.summary || "Analysis complete."}\n\n`;
        }

        if (selectedMode === "dashboard" || selectedMode === "full") {
          const dashboard = await sparkDashboard(supabase);
          report.dashboard = dashboard;
          const healthSummary = (dashboard.project_health || [])
            .map(
              (h: any) =>
                `• ${h.project}: ${h.total_thoughts} memories, ${h.unresolved_actions} open actions`
            )
            .join("\n");
          summaryText += `📋 *Dashboard*\n${healthSummary || "No data."}\n\n`;
        }

        if (selectedMode === "research") {
          const research = await sparkResearch(supabase, project);
          report.research = research;
          summaryText += `🔬 *Research Brief*${project ? ` (${project})` : ""}\n${research.summary || "Research complete."}\n\n`;
        }

        await supabase.from("spark_reports").insert({
          mode: selectedMode,
          project: project || null,
          report,
          summary: summaryText,
          delivered_to_telegram: false,
        });

        if (shouldPush) {
          const delivered = await sendTelegram(
            `🔮 *SPARK — ${selectedMode.toUpperCase()}*\n${new Date().toLocaleDateString()}\n\n${summaryText}`
          );
          if (delivered) {
            summaryText += "📨 Pushed to Telegram.";
          }
        }

        await auditLog(supabase, {
          agent_id: agent.id,
          agent_name: agent.name,
          tool_name: "spark",
          input_summary: `mode=${selectedMode} project=${project || "all"}`,
          success: true,
        });

        return {
          content: [
            {
              type: "text",
              text:
                summaryText + `\n\n📊 Full report stored in spark_reports.`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `❌ Spark failed: ${err}` }],
        };
      }
    }
  );

  // ── Tool 6: update_thought ──────────────────────────────

  addTool(
    "update_thought",
    "Edit an existing memory. Re-embeds automatically if content changes.",
    {
      thought_id: z
        .string()
        .uuid()
        .describe("UUID of the thought to update"),
      content: z
        .string()
        .optional()
        .describe("New content (re-embeds if changed)"),
      project: z
        .enum(PROJECTS as [string, ...string[]])
        .optional()
        .describe("Change project tag"),
      importance: z
        .number()
        .min(1)
        .max(10)
        .optional()
        .describe("Change importance"),
      resolved: z
        .boolean()
        .optional()
        .describe("Mark action items as resolved"),
    },
    async ({ thought_id, content, project, importance, resolved }) => {
      if (!agentCanUseTool(agent, "update_thought")) {
        return {
          content: [{ type: "text", text: "⛔ Agent lacks update permission." }],
        };
      }

      try {
        const updates: Record<string, any> = {};

        if (content) {
          const [embedding, metadata] = await Promise.all([
            generateEmbedding(content),
            extractMetadata(content),
          ]);
          updates.content = content;
          updates.embedding = JSON.stringify(embedding);
          updates.metadata = metadata;
        }
        if (project) updates.project = project;
        if (importance) updates.importance = importance;
        if (resolved !== undefined) {
          const { data: existing } = await supabase
            .from("thoughts")
            .select("metadata")
            .eq("id", thought_id)
            .single();
          updates.metadata = { ...(existing?.metadata || {}), resolved };
        }

        const { data, error } = await supabase
          .from("thoughts")
          .update(updates)
          .eq("id", thought_id)
          .eq("is_deleted", false)
          .select("id, content, project, importance, updated_at")
          .single();

        if (error) throw error;
        if (!data) throw new Error("Thought not found or already deleted.");

        await auditLog(supabase, {
          agent_id: agent.id,
          agent_name: agent.name,
          tool_name: "update_thought",
          input_summary: `id=${thought_id} fields=${Object.keys(updates).join(",")}`,
          success: true,
        });

        return {
          content: [
            {
              type: "text",
              text: `✏️ Updated thought ${data.id}\n📂 ${data.project} | ⚡${data.importance} | 🕐 ${data.updated_at}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `❌ Update failed: ${err}` }],
        };
      }
    }
  );

  // ── Tool 7: delete_thought ──────────────────────────────

  addTool(
    "delete_thought",
    "Soft-delete a memory. Marked as deleted with audit trail, not permanently removed.",
    {
      thought_id: z
        .string()
        .uuid()
        .describe("UUID of the thought to delete"),
      reason: z
        .string()
        .optional()
        .describe("Why this is being deleted (logged)"),
    },
    async ({ thought_id, reason }) => {
      if (!agentCanUseTool(agent, "delete_thought")) {
        return {
          content: [{ type: "text", text: "⛔ Agent lacks delete permission." }],
        };
      }

      try {
        const { data, error } = await supabase
          .from("thoughts")
          .update({
            is_deleted: true,
            deleted_at: new Date().toISOString(),
          })
          .eq("id", thought_id)
          .eq("is_deleted", false)
          .select("id, content")
          .single();

        if (error) throw error;
        if (!data) throw new Error("Thought not found or already deleted.");

        await auditLog(supabase, {
          agent_id: agent.id,
          agent_name: agent.name,
          tool_name: "delete_thought",
          input_summary: `id=${thought_id} reason=${reason || "none"}`,
          success: true,
        });

        return {
          content: [
            {
              type: "text",
              text: `🗑️ Soft-deleted thought ${data.id}\n📝 "${data.content.substring(0, 80)}…"\n${reason ? `📎 Reason: ${reason}` : ""}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `❌ Delete failed: ${err}` }],
        };
      }
    }
  );

  // ── Tool 8: scorecard ────────────────────────────────────

  addTool(
    "scorecard",
    "Self-assessment scoring. Measures capture velocity, retrieval precision, project coverage, action completion, memory freshness, and more. Returns an overall grade (S/A/B/C/D/F) with specific recommendations.",
    {
      days: z
        .number()
        .min(1)
        .max(365)
        .optional()
        .describe("Analysis period in days (default 30)"),
      verbose: z
        .boolean()
        .optional()
        .describe("Include detailed breakdown and LLM narrative (default true)"),
    },
    async ({ days, verbose }) => {
      if (!agentCanUseTool(agent, "scorecard")) {
        return {
          content: [{ type: "text", text: "⛔ Agent lacks scorecard permission." }],
        };
      }

      const period = days || 30;
      const isVerbose = verbose !== false;

      try {
        const { data: rawMetrics, error: metricsErr } = await supabase.rpc(
          "mcp_raw_metrics",
          { days_back: period }
        );
        if (metricsErr) throw metricsErr;

        const m = rawMetrics;

        // 1. Capture Velocity
        const avgPerDay = m.avg_thoughts_per_day || 0;
        const daysWithCaptures = m.days_with_captures || 0;
        const captureConsistency = Math.min(
          (daysWithCaptures / period) * 100,
          100
        );
        const captureVolume = Math.min(avgPerDay * 20, 100);
        const captureVelocity = Math.round(
          captureConsistency * 0.6 + captureVolume * 0.4
        );

        // 2. Retrieval Precision
        const precisionPct = m.retrieval_precision_pct;
        const feedbackTotal = m.feedback_total || 0;
        const neverRetrievedPct = m.never_retrieved_pct || 0;
        let retrievalPrecision: number;
        if (feedbackTotal === 0) {
          const searches = m.total_searches || 0;
          const thoughts = m.thoughts_in_period || 0;
          retrievalPrecision =
            searches > 0 && thoughts > 0
              ? Math.min(
                  Math.round(
                    (1 - neverRetrievedPct / 100) * 70 + 30
                  ),
                  100
                )
              : 0;
        } else {
          retrievalPrecision = Math.round(
            (precisionPct || 0) * 0.7 + (100 - neverRetrievedPct) * 0.3
          );
        }

        // 3. Project Coverage
        const activeProjects = (m.projects_active || []).length;
        const dormantProjects = (m.projects_dormant || []).length;
        const totalProjects = activeProjects + dormantProjects;
        const projectCoverage =
          totalProjects > 0
            ? Math.round((activeProjects / totalProjects) * 100)
            : 0;

        // 4. Action Completion
        const totalActions = m.total_action_items || 0;
        const resolvedActions = m.resolved_actions || 0;
        const actionCompletion =
          totalActions > 0
            ? Math.round((resolvedActions / totalActions) * 100)
            : 50;

        // 5. Spark Engagement
        const sparkTotal = m.spark_reports_total || 0;
        const sparkEngagement = Math.min(sparkTotal * 15, 100);

        // 6. Memory Freshness
        const stalePct = m.stale_thoughts_pct || 0;
        const lastCaptureHours = m.last_capture_ago_hours || 999;
        const freshnessFromStale = Math.max(100 - stalePct, 0);
        const freshnessFromRecency =
          lastCaptureHours < 24
            ? 100
            : lastCaptureHours < 72
              ? 75
              : lastCaptureHours < 168
                ? 50
                : lastCaptureHours < 336
                  ? 25
                  : 0;
        const memoryFreshness = Math.round(
          freshnessFromStale * 0.5 + freshnessFromRecency * 0.5
        );

        // 7. Agent Diversity
        const totalAgents = m.total_agents || 0;
        const activeAgentsCount = m.agents_active_in_period || 0;
        const agentDiversity = Math.min(
          Math.round(activeAgentsCount * 30 + (totalAgents > 1 ? 20 : 0)),
          100
        );

        // Overall Score (weighted)
        const overall = Math.round(
          captureVelocity * 0.25 +
            retrievalPrecision * 0.2 +
            projectCoverage * 0.15 +
            actionCompletion * 0.15 +
            sparkEngagement * 0.08 +
            memoryFreshness * 0.1 +
            agentDiversity * 0.07
        );

        const grade =
          overall >= 90
            ? "S"
            : overall >= 75
              ? "A"
              : overall >= 60
                ? "B"
                : overall >= 45
                  ? "C"
                  : overall >= 30
                    ? "D"
                    : "F";

        // Recommendations
        const recommendations: string[] = [];
        if (captureVelocity < 40)
          recommendations.push(
            "🔴 Capture velocity is low. Try capturing at least 3 thoughts/day."
          );
        if (captureConsistency < 50)
          recommendations.push(
            "🟡 Inconsistent usage — capturing some days but going dark on others."
          );
        if (retrievalPrecision < 50 && feedbackTotal > 3)
          recommendations.push(
            "🔴 Search results aren't landing. Use the feedback tool to train retrieval quality."
          );
        if (neverRetrievedPct > 60)
          recommendations.push(
            `🟡 ${Math.round(neverRetrievedPct)}% of memories have never been retrieved.`
          );
        if (projectCoverage < 60) {
          const dormant = m.projects_dormant || [];
          recommendations.push(
            `🟡 Projects going dark: ${dormant.join(", ")}.`
          );
        }
        if (actionCompletion < 30 && totalActions > 5)
          recommendations.push(
            "🔴 Action items piling up. Use update_thought to mark them resolved."
          );
        if (sparkEngagement < 30)
          recommendations.push(
            "🟡 Try: spark mode=analyze — it finds patterns you'd miss manually."
          );
        if (memoryFreshness < 40)
          recommendations.push(
            "🔴 Memory is going stale. Fresh captures keep the system relevant."
          );
        if (agentDiversity < 30)
          recommendations.push(
            "🟡 Only one client connected. More agents feeding the same brain = more value."
          );
        if (overall >= 75)
          recommendations.push(
            "🟢 System is earning its keep. Capturing consistently and retrieving effectively."
          );

        // LLM Narrative
        let sentiment = "";
        if (isVerbose) {
          try {
            sentiment = await llmCall(
              `Based on these metrics, write a 3-4 sentence honest assessment of how useful this memory system is being. Be direct.

Overall: ${overall}/100 (${grade})
Capture velocity: ${captureVelocity}/100 (${avgPerDay} thoughts/day, ${daysWithCaptures}/${period} days active)
Retrieval precision: ${retrievalPrecision}/100 (${feedbackTotal} feedback signals, ${neverRetrievedPct}% never retrieved)
Project coverage: ${projectCoverage}/100 (${activeProjects} active, ${dormantProjects} dormant)
Action completion: ${actionCompletion}/100 (${resolvedActions}/${totalActions} resolved)
Spark engagement: ${sparkEngagement}/100 (${sparkTotal} reports in period)
Memory freshness: ${memoryFreshness}/100 (${stalePct}% stale, last capture ${lastCaptureHours}h ago)
Agent diversity: ${agentDiversity}/100 (${activeAgentsCount} active agents of ${totalAgents} registered)`,
              NARRATIVE_MODEL,
              "You are a self-assessment engine for a persistent memory system. Speak in first person. Be honest and direct. 3-4 sentences max."
            );
          } catch {
            sentiment =
              "Narrative generation failed — check OpenRouter credits.";
          }
        }

        // Trend
        const { data: prevScore } = await supabase
          .from("workflow_scores")
          .select("overall_score")
          .order("created_at", { ascending: false })
          .limit(1)
          .single();

        const scoreDelta = prevScore
          ? Number((overall - prevScore.overall_score).toFixed(2))
          : 0;
        const trend = !prevScore
          ? "new"
          : scoreDelta > 3
            ? "improving"
            : scoreDelta < -3
              ? "declining"
              : "stable";

        // Store
        await supabase.from("workflow_scores").insert({
          overall_score: overall,
          grade,
          capture_velocity: captureVelocity,
          retrieval_precision: retrievalPrecision,
          project_coverage: projectCoverage,
          action_completion: actionCompletion,
          spark_engagement: sparkEngagement,
          memory_freshness: memoryFreshness,
          agent_diversity: agentDiversity,
          raw_metrics: m,
          sentiment_summary: sentiment,
          recommendations,
          score_delta: scoreDelta,
          trend,
          period_start: m.period_start,
          period_end: m.period_end,
        });

        await auditLog(supabase, {
          agent_id: agent.id,
          agent_name: agent.name,
          tool_name: "scorecard",
          input_summary: `period=${period}d verbose=${isVerbose}`,
          success: true,
        });

        const trendIcon =
          trend === "improving"
            ? "📈"
            : trend === "declining"
              ? "📉"
              : trend === "new"
                ? "🆕"
                : "➡️";

        const bar = (score: number) => {
          const filled = Math.round(score / 5);
          return "█".repeat(filled) + "░".repeat(20 - filled) + ` ${score}`;
        };

        let output = `🔮 SCORECARD — ${grade} (${overall}/100) ${trendIcon} ${trend}
${scoreDelta !== 0 ? `Δ ${scoreDelta > 0 ? "+" : ""}${scoreDelta} from last` : "First scorecard"}
Period: ${period} days

📊 COMPONENT SCORES
Capture Velocity   ${bar(captureVelocity)}
Retrieval Precision${bar(retrievalPrecision)}
Project Coverage   ${bar(projectCoverage)}
Action Completion  ${bar(actionCompletion)}
Spark Engagement   ${bar(sparkEngagement)}
Memory Freshness   ${bar(memoryFreshness)}
Agent Diversity    ${bar(agentDiversity)}

📋 KEY METRICS
Thoughts: ${m.total_thoughts} total | ${m.thoughts_in_period} in period | ${avgPerDay}/day
Searches: ${m.total_searches} | Never retrieved: ${neverRetrievedPct}%
Actions: ${resolvedActions}/${totalActions} resolved
Spark reports: ${sparkTotal} | Agents: ${activeAgentsCount}/${totalAgents} active`;

        if (recommendations.length > 0) {
          output += `\n\n💡 RECOMMENDATIONS\n${recommendations.join("\n")}`;
        }
        if (sentiment) {
          output += `\n\n🧠 SELF-ASSESSMENT\n${sentiment}`;
        }

        return { content: [{ type: "text", text: output }] };
      } catch (err) {
        return {
          content: [{ type: "text", text: `❌ Scorecard failed: ${err}` }],
        };
      }
    }
  );

  // ── Tool 9: feedback ────────────────────────────────────

  addTool(
    "feedback",
    "Rate whether a retrieved memory was useful. Feeds into the self-scoring system to train retrieval quality.",
    {
      thought_id: z
        .string()
        .uuid()
        .describe("UUID of the thought being rated"),
      useful: z.boolean().describe("Was this memory useful in context?"),
      query: z
        .string()
        .optional()
        .describe("The search query that surfaced this thought"),
      context: z
        .string()
        .optional()
        .describe("Brief note on why useful or not"),
    },
    async ({ thought_id, useful, query, context: feedbackContext }) => {
      if (!agentCanUseTool(agent, "feedback")) {
        return {
          content: [{ type: "text", text: "⛔ Agent lacks feedback permission." }],
        };
      }

      try {
        await supabase.from("thought_feedback").insert({
          thought_id,
          query: query || "unspecified",
          was_useful: useful,
          feedback_type: "explicit",
          context: feedbackContext || null,
          agent_id: agent.id,
        });

        if (useful) {
          await supabase.rpc("increment_retrieval", { tid: thought_id });
        }

        await auditLog(supabase, {
          agent_id: agent.id,
          agent_name: agent.name,
          tool_name: "feedback",
          input_summary: `thought=${thought_id} useful=${useful}`,
          success: true,
        });

        return {
          content: [
            {
              type: "text",
              text: `${useful ? "👍" : "👎"} Feedback recorded for ${thought_id}. ${useful ? "This trains the system to surface similar content." : "Noted — this helps identify low-value captures."}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `❌ Feedback failed: ${err}` }],
        };
      }
    }
  );

  return tools;
}

// ── HTTP Server & JSON-RPC Handler ─────────────────────────

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, x-api-key, Authorization, Mcp-Session-Id",
    "Access-Control-Expose-Headers": "Mcp-Session-Id",
  };
}

function jsonRpc(id: any, result: any) {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function jsonRpcError(id: any, code: number, message: string) {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleJsonRpcMessage(msg: any, tools: any[]) {
  const { method, id, params } = msg;

  if (id === undefined || id === null) return null;

  switch (method) {
    case "initialize": {
      return jsonRpc(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "persistent-mcp-server", version: "1.0.0" },
      });
    }
    case "tools/list": {
      const toolList = tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      return jsonRpc(id, { tools: toolList });
    }
    case "tools/call": {
      const toolName = params?.name || "";
      const toolArgs = params?.arguments || {};
      const tool = tools.find((t) => t.name === toolName);
      if (!tool) return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
      try {
        const result = await tool.handler(toolArgs);
        return jsonRpc(id, result);
      } catch (err) {
        return jsonRpcError(id, -32000, `Tool execution failed: ${err}`);
      }
    }
    case "ping": {
      return jsonRpc(id, {});
    }
    default: {
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
    }
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const headers = { ...corsHeaders(), "Content-Type": "application/json" };

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  if (req.method === "GET") {
    return new Response(
      JSON.stringify({
        status: "online",
        version: "1.0.0",
        protocol: "mcp-jsonrpc",
      }),
      { status: 200, headers }
    );
  }

  if (req.method === "DELETE") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers,
    });
  }

  // Auth — accept key via query param or header
  const rawKey =
    url.searchParams.get("key") || req.headers.get("x-api-key") || "";
  if (!rawKey) {
    return new Response(JSON.stringify({ error: "Missing API key" }), {
      status: 401,
      headers,
    });
  }

  const supabase = getSupabase();
  const agent = await authenticateAgent(supabase, rawKey);
  if (!agent) {
    return new Response(
      JSON.stringify({ error: "Invalid or inactive API key" }),
      { status: 403, headers }
    );
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return new Response(
      jsonRpcError(null, -32700, "Parse error: invalid JSON"),
      { status: 400, headers }
    );
  }

  const tools = registerTools(agent, supabase);

  // Handle batched or single JSON-RPC messages
  if (Array.isArray(body)) {
    const results: string[] = [];
    for (const msg of body) {
      const res = await handleJsonRpcMessage(msg, tools);
      if (res !== null) results.push(res);
    }
    if (results.length === 0) {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    return new Response(`[${results.join(",")}]`, { status: 200, headers });
  }

  const result = await handleJsonRpcMessage(body, tools);
  if (result === null) {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  return new Response(result, { status: 200, headers });
});
