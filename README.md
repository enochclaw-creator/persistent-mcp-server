# Persistent MCP Server

**Semantic Memory with Self-Improving Retrieval for AI Agents**

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that gives AI agents persistent, searchable memory across conversations. Built on Supabase Edge Functions with pgvector for semantic search.

## Why This Exists

AI assistants forget everything between conversations. This server fixes that. It stores thoughts, decisions, and observations as vector embeddings, then retrieves them semantically when relevant. A built-in feedback loop improves retrieval quality over time. A self-assessment scorecard grades how effectively you're using the system.

### Key Capabilities

- **Semantic Search** — Find memories by meaning, not keywords, via pgvector embeddings
- **Auto-Extracted Metadata** — Topics, people, action items, and importance are extracted by LLM on every capture
- **Multi-Agent Auth** — Multiple AI clients connect with scoped permissions (read-only, capture-only, full access)
- **Self-Assessment Scorecard** — 7-dimension scoring system grades usage with letter grades (S through F)
- **Spark Intelligence Engine** — Pattern analysis, gap detection, cross-project connections, research briefs
- **Retrieval Feedback Loop** — Explicit and implicit signals train the system to surface better results
- **Full Audit Trail** — Every operation logged with agent identity and timestamps
- **Telegram Notifications** — Optional push alerts for Spark reports

## Architecture

```
┌─────────────────────────────────────────────────┐
│  AI Clients (Claude, ChatGPT, custom agents)    │
│  Connect via MCP JSON-RPC over HTTPS            │
└──────────────────────┬──────────────────────────┘
                       │
         ┌─────────────▼─────────────┐
         │   Supabase Edge Function  │
         │   (Deno runtime)          │
         │                           │
         │  ┌─────────────────────┐  │
         │  │  Auth + Audit Layer │  │
         │  │  (SHA-256 key hash) │  │
         │  └────────┬────────────┘  │
         │           │               │
         │  ┌────────▼────────────┐  │
         │  │  9 MCP Tools        │  │
         │  │  capture, search,   │  │
         │  │  browse, stats,     │  │
         │  │  spark, update,     │  │
         │  │  delete, scorecard, │  │
         │  │  feedback           │  │
         │  └────────┬────────────┘  │
         │           │               │
         └───────────┼───────────────┘
                     │
    ┌────────────────┼────────────────┐
    │                │                │
    ▼                ▼                ▼
┌────────┐   ┌────────────┐   ┌───────────┐
│Supabase│   │ OpenRouter  │   │ Telegram  │
│Postgres│   │ (embeddings │   │ (optional │
│+pgvector│  │  + LLM)     │   │  alerts)  │
└────────┘   └────────────┘   └───────────┘
```

## Tools Reference

| Tool | Description |
|------|-------------|
| `capture_thought` | Store a memory with auto-embedding and metadata extraction |
| `search_thoughts` | Semantic search across memories by meaning |
| `browse_thoughts` | List recent memories with project/date/type filters |
| `brain_stats` | System overview — counts by project, activity, agent usage |
| `spark` | Intelligence engine — analyze patterns, research briefs, dashboard |
| `update_thought` | Edit a memory (re-embeds automatically if content changes) |
| `delete_thought` | Soft-delete with audit trail (nothing is permanently removed) |
| `scorecard` | Self-assessment with 7 scoring dimensions and letter grade |
| `feedback` | Rate retrieval quality to improve future search results |

---

## Deployment Guide

### Prerequisites

You need three things:

1. **A Supabase account** — [supabase.com](https://supabase.com) (free tier works)
2. **An OpenRouter API key** — [openrouter.ai](https://openrouter.ai) (for embeddings and LLM calls)
3. **Supabase CLI installed** — [installation guide](https://supabase.com/docs/guides/cli/getting-started)

Optional:
- **Telegram bot** — for push notifications on Spark reports

### Step 1: Create a Supabase Project

1. Go to [supabase.com/dashboard](https://supabase.com/dashboard)
2. Click **New Project**
3. Choose a name and set a database password
4. Select a region close to you
5. Wait for the project to finish provisioning (~2 minutes)
6. Note your **project ref** (visible in the URL: `supabase.com/dashboard/project/<YOUR_REF>`)

### Step 2: Set Up the Database

1. In your Supabase dashboard, go to **SQL Editor** (left sidebar)
2. Click **New Query**
3. Paste the entire contents of [`schema.sql`](schema.sql) from this repo
4. Click **Run**

This creates all required tables (`thoughts`, `agents`, `agent_audit_log`, `thought_feedback`, `spark_reports`, `workflow_scores`, `build_sessions`), functions (`match_thoughts`, `increment_retrieval`, `project_health`, `mcp_raw_metrics`), and indexes including the pgvector IVFFlat index for semantic search.

**Note:** The schema enables the `vector` and `pgcrypto` extensions automatically. If you get an error about `vector` not existing, go to **Database → Extensions** in your dashboard and enable it manually.

### Step 3: Create an Agent API Key

Every client that connects needs an API key. Run this in the SQL Editor:

```sql
INSERT INTO agents (name, key_hash, scopes, active)
VALUES (
  'my-first-agent',
  encode(digest('replace-with-your-secret-key', 'sha256'), 'hex'),
  '{"master"}',
  true
);
```

Replace `replace-with-your-secret-key` with any string you want as your key. **Save this string** — the database only stores the SHA-256 hash, so you can't recover it later.

To create agents with restricted access:

```sql
-- Read-only agent (search and browse only)
INSERT INTO agents (name, key_hash, scopes, active)
VALUES (
  'readonly-agent',
  encode(digest('your-readonly-key', 'sha256'), 'hex'),
  '{"read-only"}',
  true
);

-- Capture-only agent (store memories and give feedback, no delete)
INSERT INTO agents (name, key_hash, scopes, active)
VALUES (
  'capture-agent',
  encode(digest('your-capture-key', 'sha256'), 'hex'),
  '{"capture-only", "feedback"}',
  true
);
```

### Step 4: Set Environment Variables

In your Supabase dashboard:

1. Go to **Edge Functions** (left sidebar)
2. Click **Manage Secrets** (you may need to deploy the function first in Step 5, then come back)
3. Add:

| Secret Name | Value |
|-------------|-------|
| `OPENROUTER_API_KEY` | Your OpenRouter API key |

Optional (for Telegram notifications):

| Secret Name | Value |
|-------------|-------|
| `TELEGRAM_BOT_TOKEN` | Bot token from [@BotFather](https://t.me/BotFather) |
| `TELEGRAM_CHAT_ID` | Your chat ID (get it from [@userinfobot](https://t.me/userinfobot)) |

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are automatically available in Edge Functions — you don't need to set them.

### Step 5: Deploy

```bash
git clone https://github.com/YOUR_USERNAME/persistent-mcp-server.git
cd persistent-mcp-server

# Link to your Supabase project
supabase link --project-ref YOUR_PROJECT_REF

# Deploy
supabase functions deploy persistent-mcp --no-verify-jwt
```

The `--no-verify-jwt` flag is required because authentication is handled via API keys, not Supabase JWT tokens.

Your server is now live at:
```
https://YOUR_PROJECT_REF.supabase.co/functions/v1/persistent-mcp
```

### Step 6: Verify

```bash
# Health check
curl https://YOUR_PROJECT_REF.supabase.co/functions/v1/persistent-mcp
# Expected: {"status":"online","version":"1.0.0","protocol":"mcp-jsonrpc"}

# Test a capture
curl -X POST \
  "https://YOUR_PROJECT_REF.supabase.co/functions/v1/persistent-mcp?key=your-secret-key" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "capture_thought",
      "arguments": { "content": "Test memory — server is working!" }
    }
  }'

# Test a search
curl -X POST \
  "https://YOUR_PROJECT_REF.supabase.co/functions/v1/persistent-mcp?key=your-secret-key" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/call",
    "params": {
      "name": "search_thoughts",
      "arguments": { "query": "test memory" }
    }
  }'
```

### Step 7: Connect to an AI Client

#### Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "memory": {
      "url": "https://YOUR_PROJECT_REF.supabase.co/functions/v1/persistent-mcp?key=your-secret-key"
    }
  }
}
```

#### Claude.ai

Go to **Settings → Connected Apps** and add the MCP server URL.

#### Any MCP Client

The server speaks standard MCP JSON-RPC 2.0 over HTTP POST. Any compatible client can connect using the URL with the API key as a query parameter or via the `x-api-key` header.

---

## Customization Guide

### Changing Projects

Edit the `PROJECTS` array in `index.ts`:

```typescript
const PROJECTS: string[] = [
  "default",
  "personal",
  "work",
  "research",
  "infrastructure",
  // Add your own:
  "side-project",
  "health",
  "finances",
];
```

Redeploy after changes:

```bash
supabase functions deploy persistent-mcp --no-verify-jwt
```

### Swapping LLM Models

All LLM calls go through [OpenRouter](https://openrouter.ai). Change these constants in `index.ts`:

```typescript
const EMBEDDING_MODEL = "openai/text-embedding-3-small";   // Must output 1536-dim vectors
const EXTRACTION_MODEL = "openai/gpt-4o-mini";             // Cheap + fast for metadata
const ANALYSIS_MODEL = "anthropic/claude-haiku-4-5";        // Smarter = better Spark insights
const NARRATIVE_MODEL = "openai/gpt-4o-mini";               // Scorecard personality
```

**If you change the embedding model** to one with different dimensions (e.g., 768 instead of 1536), update the database:

```sql
ALTER TABLE thoughts ALTER COLUMN embedding TYPE VECTOR(768);
-- Also update the match_thoughts function parameter type
```

### Agent Scope Reference

| Scope | Tools Granted |
|-------|--------------|
| `master` | All tools |
| `capture-only` | `capture_thought`, `feedback` |
| `capture` | `capture_thought`, `feedback` |
| `read-only` | `search_thoughts`, `browse_thoughts`, `brain_stats`, `scorecard` |
| `read` | `search_thoughts`, `browse_thoughts`, `brain_stats` |
| `search` | `search_thoughts` |
| `browse` | `browse_thoughts` |
| `stats` | `brain_stats`, `scorecard` |
| `write` | `update_thought`, `delete_thought`, `feedback` |
| `update` | `update_thought` |
| `delete` | `delete_thought` |
| `spark-only` | `spark` |
| `spark` | `spark`, `scorecard` |
| `scorecard` | `scorecard` |
| `feedback` | `feedback` |

Combine scopes freely:

```sql
INSERT INTO agents (name, key_hash, scopes, active)
VALUES (
  'custom-agent',
  encode(digest('my-key', 'sha256'), 'hex'),
  '{"capture", "read", "spark"}',
  true
);
```

### Tuning Semantic Search

Two parameters control search behavior:

- **`match_threshold`** (default 0.65) — Minimum cosine similarity. Lower catches more results. Higher is more precise.
- **`match_count`** (default 10) — Maximum results returned.

For large datasets (10,000+ memories), rebuild the IVFFlat index:

```sql
DROP INDEX IF EXISTS idx_thoughts_embedding;
CREATE INDEX idx_thoughts_embedding
  ON thoughts USING ivfflat (embedding vector_cosine_ops)
  WITH (lists = 300);  -- target: sqrt(total_rows)
```

### Customizing Metadata Extraction

Edit the prompt in the `extractMetadata()` function. The extracted JSON is stored in the `metadata` JSONB column, so you can add any fields without schema changes:

```typescript
// Example: adding an "urgency" field
const prompt = `Extract metadata. Return ONLY valid JSON.
{
  "type": "observation|decision|action_item|idea",
  "topics": ["topic1"],
  "urgency": "low|medium|high|critical",
  "importance": 5,
  "summary": "one-line summary"
}`;
```

### Adding Custom Tools

In the `registerTools` function:

```typescript
addTool(
  "my_tool",
  "What this tool does",
  {
    param1: z.string().describe("Description"),
    param2: z.number().optional().describe("Optional param"),
  },
  async ({ param1, param2 }) => {
    // Your logic here
    return {
      content: [{ type: "text", text: `Result: ${param1}` }],
    };
  }
);
```

Then add it to `toolScopeMap` in `agentCanUseTool`:

```typescript
my_tool: ["write", "my-custom-scope"],
```

### Disabling Telegram

Don't set the `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` secrets. The function silently skips Telegram when they're missing.

---

## Scorecard Dimensions

| Dimension | Weight | What It Measures |
|-----------|--------|-----------------|
| Capture Velocity | 25% | How often and consistently you capture memories |
| Retrieval Precision | 20% | Whether searches return useful results |
| Project Coverage | 15% | Whether all projects are actively tracked |
| Action Completion | 15% | Whether action items get resolved |
| Spark Engagement | 8% | Whether intelligence reports are generated |
| Memory Freshness | 10% | Whether content is current or stale |
| Agent Diversity | 7% | Whether multiple clients feed the system |

**Grades:** **S** (90+) → **A** (75+) → **B** (60+) → **C** (45+) → **D** (30+) → **F** (<30)

---

## Cost Estimate

| Service | Free Tier | Typical Monthly Cost |
|---------|-----------|---------------------|
| Supabase | 500MB DB, 500K edge function calls | $0 for most users |
| OpenRouter | Pay-per-use | $3-8 (5-10 captures + 10-20 searches/day) |
| Telegram | Unlimited | $0 |

---

## Alternative Deployment Options

The default deployment uses Supabase Edge Functions + OpenRouter. But you can run this server in other configurations depending on your needs.

### Option A: Local Development (Your Computer)

Run the server locally for testing or personal use without any cloud services.

**What you need:**
- [Deno](https://deno.land/) installed (`curl -fsSL https://deno.land/install.sh | sh`)
- PostgreSQL with pgvector extension
- An OpenRouter API key (or see Option C for local embeddings)

**Step 1: Set up local Postgres with pgvector**

```bash
# macOS (Homebrew)
brew install postgresql@16
brew install pgvector

# Ubuntu/Debian
sudo apt install postgresql postgresql-contrib
# Then install pgvector from source:
git clone https://github.com/pgvector/pgvector.git
cd pgvector && make && sudo make install
```

Start Postgres and create a database:

```bash
createdb mcp_memory
psql mcp_memory < schema.sql
```

**Step 2: Set environment variables**

```bash
export SUPABASE_URL="http://localhost:54321"  # or your local Postgres connection
export SUPABASE_SERVICE_ROLE_KEY="not-needed-locally"
export OPENROUTER_API_KEY="your-openrouter-key"
```

**Step 3: Adapt the Supabase client for local Postgres**

The server uses the Supabase JS client. For a pure local setup, you have two options:

**Option A1 — Run Supabase locally (easiest):**

```bash
# Install Supabase CLI
npm install -g supabase

# Initialize and start local Supabase (includes Postgres + pgvector + API)
supabase init
supabase start
```

This gives you a full local Supabase stack at `http://localhost:54321`. The server code works as-is — just set `SUPABASE_URL` to the local URL and `SUPABASE_SERVICE_ROLE_KEY` to the key printed by `supabase start`.

Then run the function directly:

```bash
supabase functions serve persistent-mcp --no-verify-jwt --env-file .env
```

**Option A2 — Swap out Supabase client for direct Postgres:**

Replace the Supabase client with a direct Postgres driver like `postgres` (Deno-compatible). This requires more code changes but removes the Supabase dependency entirely:

```typescript
// Replace getSupabase() with:
import postgres from "https://deno.land/x/postgresjs/mod.js";

const sql = postgres({
  host: "localhost",
  port: 5432,
  database: "mcp_memory",
  username: "postgres",
  password: "your-password",
});
```

You'd also need to rewrite the query builder calls (`.from().select().eq()`) to raw SQL. This is more work but gives you a zero-dependency local server.

**Step 4: Run with Deno**

```bash
deno run --allow-net --allow-env index.ts
```

The server starts on `http://localhost:8000` (or whatever port Deno assigns).

---

### Option B: Cloud Deployment (Non-Supabase)

You can deploy to any cloud that runs Deno or Node.js.

**Fly.io (recommended for simplicity):**

```bash
# Install flyctl
curl -L https://fly.io/install.sh | sh

# Launch
fly launch --name my-mcp-server
fly secrets set OPENROUTER_API_KEY=your-key
fly secrets set DATABASE_URL=your-postgres-connection-string
fly deploy
```

You'd need a managed Postgres with pgvector. Options:
- **Neon** — Free tier, pgvector included ([neon.tech](https://neon.tech))
- **Railway** — Simple setup, pgvector available ([railway.app](https://railway.app))
- **Render** — Free Postgres tier ([render.com](https://render.com))
- **Supabase** — Use just the database, not the Edge Functions

For Fly.io/Railway/Render, you'd adapt the server to use `Deno.serve()` directly (already in the code) or wrap it in a Node.js HTTP server with minor changes.

**AWS EC2 / Any VPS:**

```bash
# SSH into your server
# Install Deno
curl -fsSL https://deno.land/install.sh | sh

# Install Postgres + pgvector
sudo apt install postgresql postgresql-contrib
git clone https://github.com/pgvector/pgvector.git
cd pgvector && make && sudo make install

# Set up the database
sudo -u postgres createdb mcp_memory
sudo -u postgres psql mcp_memory < schema.sql

# Set environment variables
export SUPABASE_URL="postgresql://postgres:password@localhost:5432/mcp_memory"
export OPENROUTER_API_KEY="your-key"

# Run with PM2 for persistence
npm install -g pm2
pm2 start "deno run --allow-net --allow-env index.ts" --name mcp-server
pm2 save
```

**Docker:**

```dockerfile
FROM denoland/deno:latest
WORKDIR /app
COPY index.ts .
EXPOSE 8000
CMD ["run", "--allow-net", "--allow-env", "index.ts"]
```

```bash
docker build -t persistent-mcp .
docker run -p 8000:8000 \
  -e OPENROUTER_API_KEY=your-key \
  -e SUPABASE_URL=your-db-url \
  -e SUPABASE_SERVICE_ROLE_KEY=your-key \
  persistent-mcp
```

---

### Option C: Replace OpenRouter (Local or Alternative Embeddings)

OpenRouter is convenient but costs money and requires internet access. Here are alternatives:

**Local embeddings with Ollama:**

```bash
# Install Ollama
curl -fsSL https://ollama.com/install.sh | sh

# Pull an embedding model
ollama pull nomic-embed-text
```

Then modify `generateEmbedding()` in `index.ts`:

```typescript
async function generateEmbedding(text: string): Promise<number[]> {
  const res = await fetch("http://localhost:11434/api/embeddings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "nomic-embed-text",
      prompt: text,
    }),
  });
  const data = await res.json();
  return data.embedding;
}
```

**Important:** `nomic-embed-text` outputs 768-dimension vectors, not 1536. Update your schema:

```sql
-- Change vector dimensions
ALTER TABLE thoughts ALTER COLUMN embedding TYPE VECTOR(768);

-- Update the match_thoughts function signature
-- Change VECTOR(1536) to VECTOR(768) in the function parameter
```

**Local LLM for metadata extraction:**

Modify `llmCall()` to hit your local Ollama instance:

```typescript
async function llmCall(
  prompt: string,
  model = "llama3.2",
  systemPrompt?: string
): Promise<string> {
  const messages = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: prompt });

  const res = await fetch("http://localhost:11434/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, stream: false }),
  });
  const data = await res.json();
  return data.message.content;
}
```

**Alternative hosted providers (instead of OpenRouter):**

| Provider | Embeddings | LLM | Notes |
|----------|-----------|-----|-------|
| OpenAI directly | `text-embedding-3-small` | `gpt-4o-mini` | Requires OpenAI API key, change base URL to `api.openai.com` |
| Anthropic directly | — | `claude-haiku-4-5` | No embeddings API — use OpenAI or local for embeddings, Anthropic for LLM |
| Cohere | `embed-english-v3.0` | `command-r` | Good free tier for embeddings |
| Voyage AI | `voyage-3-lite` | — | Embedding-only, high quality |
| Google Vertex | `text-embedding-004` | `gemini-2.0-flash` | Free tier available |

For any provider swap, you only need to change `generateEmbedding()` and `llmCall()` — the rest of the server doesn't care where the vectors and text come from.

---

### Option D: Fully Offline (Zero Cloud Dependencies)

For a completely self-contained setup with no external API calls:

1. **Postgres + pgvector** — local install (see Option A)
2. **Ollama** — local embeddings + local LLM (see Option C)
3. **Deno** — runs the server locally

Total cost: $0. Requires a machine with decent RAM (8GB+ for Ollama models). Works offline, works air-gapped, works on a plane.

The trade-off is quality — local embedding models and small LLMs produce worse metadata extraction and less precise semantic search than OpenAI/Anthropic models. For personal use this is usually fine. For production with many users, hosted models are worth the cost.

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `Embedding failed: 401` | OpenRouter API key missing or invalid — check Edge Function secrets |
| `Invalid or inactive API key` | Your key doesn't match any agent — verify the SHA-256 hash |
| `No matches found` | Lower `threshold` to 0.4 for broader results |
| Scorecard shows zeros | Capture some memories and run searches first — needs data |
| Slow first request | Edge Function cold start (1-2s) — set up a cron ping to keep warm |
| `vector` extension error | Enable pgvector: `CREATE EXTENSION vector;` or install from source |
| Ollama connection refused | Make sure Ollama is running: `ollama serve` |
| Wrong vector dimensions | Embedding model dimensions must match `VECTOR(N)` in schema |

---

## License

MIT — see [LICENSE](LICENSE).
