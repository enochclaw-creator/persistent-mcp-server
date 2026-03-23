# Persistent Semantic Memory — Custom MCP Server

A production MCP (Model Context Protocol) server that gives AI systems **persistent, searchable memory across sessions** with a **self-improving feedback loop** that continuously trains its own retrieval quality.

> **The Problem:** AI conversations are stateless — every session starts from zero. This system solves it by capturing decisions, context, and observations into a semantic vector database, making them retrievable by meaning rather than keyword.

## Architecture
```
┌─────────────────────────────────────────────────────────────────────┐
│                        MCP CLIENT (AI Agent)                        │
│                     JSON-RPC 2.0 over HTTPS                         │
└──────────────────────────────┬──────────────────────────────────────┘
                               │
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                    SUPABASE EDGE FUNCTION (Deno)                    │
│  ┌───────────────────────────────────────────────────────────────┐  │
│  │            Hand-written JSON-RPC 2.0 Handler                  │  │
│  │       (SDK eliminated — native Deno, spec-compliant)          │  │
│  └───────────────────────────┬───────────────────────────────────┘  │
│                              │                                      │
│  ┌───────────┬───────────┬───┴────┬────────────┬────────────────┐  │
│  │  capture  │  search   │ browse │   spark    │   feedback     │  │
│  │  _thought │ _thoughts │_thoughts│(analysis) │  (quality      │  │
│  │           │           │        │           │   training)    │  │
│  ├───────────┼───────────┼────────┼───────────┼────────────────┤  │
│  │  update   │  delete   │ brain  │ scorecard │                │  │
│  │  _thought │ _thought  │ _stats │(self-grade)│               │  │
│  └───────────┴───────────┴────────┴───────────┴────────────────┘  │
│                              │                                      │
│  ┌───────────────────────────┴───────────────────────────────────┐  │
│  │              INTERNAL MODEL ROUTING                            │  │
│  │  Extraction: lightweight model  │  Analysis: mid-tier model   │  │
│  │  Narrative: lightweight model   │  < $0.10/day total          │  │
│  └───────────────────────────────────────────────────────────────┘  │
└──────────────────────────────┬──────────────────────────────────────┘
                               │
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                   SUPABASE POSTGRESQL + pgvector                    │
│                                                                     │
│  ┌─────────────┐  ┌──────────────┐  ┌───────────────────────────┐  │
│  │  thoughts   │  │  embeddings  │  │  feedback_log             │  │
│  │  (content,  │  │  (pgvector   │  │  (query, thought_id,      │  │
│  │   metadata, │  │   1536-dim)  │  │   useful, context)        │  │
│  │   project)  │  │              │  │                           │  │
│  └─────────────┘  └──────────────┘  └───────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────┘
```

## The Feedback Loop

This isn't a static knowledge store. The system **learns which retrievals were actually useful** and improves over time through three layers:
```
┌──────────────────────────────────────────────────────────────┐
│                  SELF-IMPROVEMENT LOOP                        │
│                                                              │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  LAYER 1: Retrieval Quality Training                   │  │
│  │                                                        │  │
│  │  search query ──► results returned ──► user rates      │  │
│  │  each result as useful / not useful ──► stored with    │  │
│  │  original query + document ID ──► growing dataset of   │  │
│  │  "what good retrieval looks like" ──► informs          │  │
│  │  threshold tuning + surfaces embedding blind spots     │  │
│  └────────────────────────────────────────────────────────┘  │
│                          │                                    │
│                          ▼                                    │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  LAYER 2: Nightly Automated Health Checks (12-step)   │  │
│  │                                                        │  │
│  │  1. Canary searches (known query → must return         │  │
│  │     known result, else regression detected)            │  │
│  │  2. Rotating quality benchmarks (pool of 15 queries,   │  │
│  │     random subset each night — prevents false          │  │
│  │     confidence from static tests)                      │  │
│  │  3. Retrieval quality scoring from accumulated         │  │
│  │     feedback data                                      │  │
│  │  4. Regression detection across nightly runs           │  │
│  │  5. Compound grade computation (A–F)                   │  │
│  └────────────────────────────────────────────────────────┘  │
│                          │                                    │
│                          ▼                                    │
│  ┌────────────────────────────────────────────────────────┐  │
│  │  LAYER 3: Weekly Intelligence Audits                   │  │
│  │                                                        │  │
│  │  Higher-tier AI model reviews random sample for:       │  │
│  │  • Staleness (outdated information)                    │  │
│  │  • Contradiction (conflicting entries)                 │  │
│  │  • Relevance decay (no longer applicable)              │  │
│  │  Flags entries for update or archival.                  │  │
│  │  Prevents knowledge rot at scale.                      │  │
│  └────────────────────────────────────────────────────────┘  │
│                                                              │
│  Score trending: 62 → 63 → 69 → 70 → 71 (first week)      │
│  Validates feedback loop drives measurable improvement.      │
└──────────────────────────────────────────────────────────────┘
```

## Tools (9 Production Endpoints)

| Tool | Description |
|------|-------------|
| `capture_thought` | Store a new entry with auto-generated embeddings, metadata extraction, and project tagging |
| `search_thoughts` | Semantic similarity search via pgvector with tunable thresholds (optimized at 0.30–0.35) |
| `browse_thoughts` | List recent entries with optional project/date/type filters |
| `brain_stats` | Overview: entry counts by project, recent activity, top topics, agent metrics |
| `spark` | Intelligence engine — cross-references patterns, surfaces unresolved items, detects dormant areas |
| `update_thought` | Edit existing entries (re-embeds automatically on content change) |
| `delete_thought` | Soft-delete with audit trail (not permanent removal) |
| `scorecard` | Self-assessment: grades retrieval quality, benchmark pass rates, feedback ratios |
| `feedback` | Rate whether a search result was useful — trains retrieval quality over time |

## Multi-Agent Serving

The server isn't a single-user tool. It serves as **shared institutional memory** for multiple independent AI agents simultaneously:

- **Per-project isolation** via tag-based filtering — each consuming agent queries only its relevant domain while the underlying vector store remains unified, enabling cross-domain pattern detection when needed
- **Multi-tenant rate limiting** — per-service API keys with independent rate caps prevent any single consumer from starving others
- **Three-tier caching** — hot (in-memory, sub-50ms), warm (pgvector search, 200–500ms), cold (archived entries 90+ days)

## Technical Decisions & Tradeoffs

### Why hand-write JSON-RPC 2.0?

The official MCP SDK's `StreamableHTTPServerTransport` is incompatible with Deno's edge runtime. Rather than fight the abstraction, I eliminated the SDK entirely and wrote a spec-compliant handler from scratch. This gave me full control over request validation, error serialization, and graceful degradation — and removed a dependency that would have blocked deployment.

### Why Supabase Edge Functions over GCP Cloud Run?

The original design used GCP Cloud Run + Upstash Vector + Roaring Bitmaps. After discovering embedding dimension mismatches in Upstash Vector, I scrapped two weeks of architecture rather than patch around a fundamental limitation. Supabase bundles DB + pgvector + auth + edge compute in one platform — the right tradeoff for operational simplicity as a solo developer.

### Why tunable similarity thresholds?

The default pgvector similarity threshold (0.65) was too strict — relevant results were being filtered out because semantic similarity doesn't always correlate with surface-level keyword overlap. After testing with production data, 0.30–0.35 was the sweet spot for high-recall retrieval without drowning in noise.

### Schema Evolution

8 deployment versions so far. Major migrations include:
- Upstash Vector → Supabase pgvector (dimension mismatch)
- Added project enum values as new consuming agents came online
- Introduced feedback tracking tables for retrieval quality training

## Key Bugs Fixed

| Bug | Root Cause | Fix |
|-----|-----------|-----|
| Infinite recursion in Markdown fallback | `sendMessage()` passed `undefined` instead of `null` on fallback, re-triggering the same code path | Explicit `null` parameter on plaintext retry |
| N+1 query in search endpoint | 20 sequential DB calls per search request | Planned batch query refactor targeting sub-500ms |
| Silent nightly report failures | Model names with underscores broke Telegram's Markdown parser | Try Markdown first, catch 400, retry plaintext, log to `silent-failures.log` as last resort |
| Stale model string references | Hardcoded model versions in two files not updated after model upgrade | Universal `.env` config chain — change one value, propagates everywhere |

## Trust & Safety Architecture

Autonomous operations use a three-tier risk classification:

| Tier | Action | Example |
|------|--------|---------|
| **AUTO** | Execute immediately | Threshold adjustments, restarts, captures |
| **APPROVE** | Requires human confirmation via Telegram | Config modifications, memory updates |
| **NEVER** | Hard-blocked regardless of context | Deletions, credential changes, safety constraint modifications |

## Stack

| Component | Technology |
|-----------|-----------|
| Runtime | Deno (Supabase Edge Functions) |
| Protocol | JSON-RPC 2.0 (hand-written, MCP-compliant) |
| Database | PostgreSQL (Supabase) |
| Vector Search | pgvector (1536-dim embeddings) |
| AI Models | Via OpenRouter — lightweight for extraction, mid-tier for analysis |
| Process Management | PM2 (nightly loops, health checks) |
| Alerting | Telegram Bot API |
| Deployment | Supabase CLI (`supabase functions deploy`) |

## Production Metrics

- **9 tools** operational in production
- **8 schema versions** deployed
- **165+ entries** indexed
- **Health score** trending 62 → 71 over first production week
- **AI cost** < $0.10/day
- **Zero hardcoded secrets** — universal env config chain

---

*Built by [Chigozie Okeke](https://linkedin.com/in/YOUR-LINKEDIN-URL) — CS @ Florida A&M University*
