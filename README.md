# Kairo

**A career CRM for students: it collects internships, jobs and programmes from hundreds of career pages, ranks them against your profile, and tracks every application from first read to offer.**

Live at [kairocareer.app](https://kairocareer.app) · app at [app.kairocareer.app](https://app.kairocareer.app)

Students applying for internships juggle dozens of career sites, deadlines that close without notice, recruiter e-mails scattered across an inbox, and a spreadsheet that is out of date by the second week. Kairo replaces that with one place: offers are collected and deduplicated automatically, each one is ranked with a reason you can read, dead postings are closed on their own, and recruiter e-mails move applications forward in the pipeline.

> This repository is a **curated excerpt** of the private production codebase, published so that engineers can read the architecture and judge the code. It is not runnable on its own: some modules it imports are not included, and the ranking prompts and weights are summarised below rather than published. Comments are in French; identifiers are in English.

---

## Architecture

```mermaid
flowchart LR
    subgraph Clients
        B[Browser]
        C[MCP clients<br/>Claude, ChatGPT]
    end

    subgraph Vercel
        APP[Next.js 15 app<br/>App Router, server actions,<br/>route handlers]
    end

    subgraph Supabase
        AUTH[Auth<br/>magic link + Google]
        DB[(Postgres<br/>RLS per account,<br/>restrictive paywall policy)]
        ST[(Storage)]
    end

    subgraph Railway
        MCP[MCP server<br/>stdio + Streamable HTTP]
        W[LLM worker<br/>llm_job queue]
        SCAN[Cron: scan / season<br/>sources, dedupe, liveness, ranking]
        DIG[Cron: daily digest]
        BAK[Cron: nightly backup]
        SEN[Sentinelle<br/>synthetic monitoring, Playwright]
    end

    subgraph External
        SRC[Job sources<br/>110 career pages on 20 ATS,<br/>JobSpy, JSearch, Devpost, MLH,<br/>research programmes]
        ANT[Anthropic API]
        STR[Stripe]
        RES[Resend]
        GG[Google OAuth / Gmail API]
        SEN2[Sentry]
    end

    B --> APP
    APP --> AUTH
    APP -->|reads via RLS| DB
    APP -->|enqueue llm_job| DB
    APP -->|Checkout, Billing portal| STR
    STR -->|webhook /api/billing/webhook| APP
    AUTH --> GG
    AUTH -->|SMTP| RES

    C -->|OAuth 2.1 bearer| MCP
    MCP -->|verify JWT| AUTH
    MCP -->|reads/writes via RLS| DB

    DB -->|NOTIFY on new job| W
    W --> ANT
    W --> DB

    SCAN --> SRC
    SCAN --> DB
    SCAN -->|mail sync| GG
    DIG --> DB
    DIG --> RES
    BAK --> ST

    SEN -->|login, checkout, pages| APP
    SEN --> RES
    APP -.-> SEN2
    W -.-> SEN2
    MCP -.-> SEN2
```

| Component | Where | What it does |
|---|---|---|
| Web app | `app/` | Next.js 15 (App Router), React 19, Tailwind 4. Reads only through the user's session and Postgres RLS; never calls an LLM itself, it enqueues a job. |
| Database | `supabase/` | Postgres with row-level security on every per-account table, a shared offer catalogue, and RPCs for the heavy screens. 147 migrations in production. |
| Collection and ranking | `scraper/` | Python 3.12. Daily scan of career pages and aggregators, deduplication, liveness checks, rule-based ranking, then an LLM pass whose output is only kept when it cites the posting. |
| LLM worker | `scraper/` (not included) | Consumes the `llm_job` queue, woken by `LISTEN/NOTIFY`; hard monthly spend cap. |
| MCP server | `mcp/` | Lets Claude or ChatGPT read and update the user's Kairo account (64 tools). Own JSON-RPC engine, stdio and HTTP transports, OAuth 2.1 resource server. |
| Sentinelle | `sentinelle/` | Hourly synthetic user: logs in, opens the paid pages, walks through Checkout, and e-mails an alert with hysteresis when something breaks. |

---

## Engineering choices worth discussing

**Two layers of access control, both in the database.** Every per-account table has an RLS policy keyed on `(select auth.uid())` — the sub-select makes Postgres evaluate it once per query (InitPlan) instead of once per row. On top of that, a `RESTRICTIVE` paywall policy is ANDed with every permissive one, so a forgotten check in application code cannot leak paid features. A pytest suite (`scraper/tests/test_paywall_db.py`) queries `pg_policies` and fails if a per-account table lacks the restrictive policy. See `supabase/migrations/033_tenancy_rls.sql`, `140_paywall.sql`, `app/src/lib/paywall.ts`.

**A pure TypeScript reference for each SQL screen.** The inbox is computed by a Postgres RPC for speed, and by `app/src/lib/inbox-view.ts` as a readable reference. `inbox-view-sql.test.mts` runs both on the same fixtures against an embedded Postgres and requires identical output, so a performance rewrite of the SQL cannot silently change behaviour.

**Query plans, not guesses.** `215_perf_rpc.sql` documents why the inbox queue took 1.6 to 7.7 s in production: the generic plan of a SQL function does not see its parameters, estimated two rows, and chose nested loops (36,000 index probes, then an anti-join redone row by row). The rewrite reads each input once through materialised CTEs and turns the anti-join into a hashed `NOT IN`, with identical output checked on two production accounts inside a rolled-back transaction. Timings are always taken under the `authenticated` role with a real token, since the service role bypasses RLS and gives misleading numbers.

**Queue wake-up without polling.** Workers used to poll the job tables, which cost database egress for nothing. `230_job_notify.sql` adds `NOTIFY` triggers with a payload that carries no user data; `scraper/wakeup.py` listens, with a slow poll kept as a safety net if the connection drops.

**Polite, honest crawling.** `scraper/sources/boards/http.py` honours robots.txt (RFC 9309) and `Crawl-delay`, identifies itself, and stops on a bot challenge instead of trying to get around it; the source is then reported as not covered, with the reason. URLs supplied by users go through an egress relay that resolves the name itself and refuses private addresses, so neither a redirect nor a DNS change can reach an internal host. Each ATS has a small connector behind one contract (`boards/core.py`); Greenhouse, Lever, Ashby and SmartRecruiters share `sources/ats.py`.

**Deduplication that never deletes.** `scraper/dedupe.py` hashes normalised title, company and location, clusters duplicates and elects one canonical row; the others point to it (`duplicate_of`), so a wrong merge can be undone.

**Closing dead offers.** `scraper/liveness.py` and `offers_health.py` close a posting only on positive evidence: absent from a complete listing of its board, or a 404/410 from the posting itself. A partial or failed listing never closes anything.

**LLM output must be sourced.** The ranking combines deterministic rules (eligibility, location, seniority, deadlines) with a short LLM pass. Any score, date or requirement returned by the model is kept only if it comes with a quotation that is found verbatim in the posting; otherwise it is dropped. The prompts and weights are not published here.

**Encrypted user secrets.** `app/src/lib/sealed.ts` seals tokens with AES-256-GCM, using the user id as additional authenticated data, so a ciphertext copied to another account fails to decrypt. Errors never echo the content.

**Agent writes are previewed and reversible.** In the MCP server, a write from a client that cannot ask the user a question first returns a before/after preview and runs only when called again with explicit confirmation (`mcp/src/core/confirmation.ts`). Every write returns an undo token valid for seven days (`mcp/src/kairo/annulation.ts`).

**An MCP engine independent of the SDK version.** `mcp/src/core/engine.ts` dispatches JSON-RPC for both the 2025-11-25 and 2026-07-28 protocol revisions, with conformance suites run over real stdio and HTTP processes. Authentication follows RFC 9728 (protected resource metadata) and RFC 6750 (bearer challenges), with Supabase Auth as the authorization server (`mcp/src/auth/http/`).

**Monitoring that behaves like a user.** Sentinelle runs the real login and checkout flows every hour. A failing step alerts once, is reminded once a day rather than every hour, and its recovery is announced; on Mondays a weekly summary is sent (`sentinelle/src/alerts.ts`, `schedule.ts`).

---

## Testing

| Package | Test runner | Test cases |
|---|---|---|
| `scraper/` | pytest | about 2,800 (219 files) |
| `app/` | `node:test` via tsx | about 1,270 (145 files) |
| `mcp/` | `node:test` via tsx | about 680 (84 files), including protocol conformance over stdio and HTTP |
| `sentinelle/` | `node:test` via tsx | about 60 |

Database behaviour is tested against a real Postgres, not mocks: `scraper/tests/pg/embedded.sh` starts a local Postgres with a stub of Supabase's `auth` schema, applies the migrations, and the SQL tests run as the `authenticated` role with two accounts to prove isolation. Tests that need that database are skipped when `KAIRO_TEST_DB_URL` is not set. Each package also runs typecheck and lint (ESLint, Biome, ruff) before build. The CI workflows used for the MCP server and Sentinelle are kept in `ci-reference/` for reading; they reference files that are not part of this excerpt.

---

## Stack

Next.js 15 · React 19 · TypeScript · Tailwind CSS 4 · Supabase (Postgres, Auth, Storage) · Python 3.12 · uv · psycopg 3 · httpx · python-jobspy · Anthropic API · Model Context Protocol SDK · Playwright · Stripe · Resend · Sentry · Vercel · Railway · Docker

---

## What is in this repository

```
app/
  src/lib/            paywall, RLS-aware data access, inbox reference, sealing, rate limiting,
                      application timeline, network paths (shortest and warmest introduction)
  src/lib/__tests__/  the matching tests
  src/app/api/        Stripe webhook, account export, Railway alert webhook, health, client errors
scraper/
  sources/            source contract, ATS connectors (Greenhouse, Lever, Ashby, Workday,
                      Eightfold, Oracle, Talentsoft, Jibe), polite HTTP client
  dedupe.py           clustering and election of duplicates
  liveness.py         evidence-based closing of dead offers
  offers_health.py
  wakeup.py           LISTEN/NOTIFY wake-up for workers
  mail/proof.py       proving that a sender writes on behalf of an employer
  tests/              pytest suites, embedded Postgres harness
supabase/migrations/  tenancy RLS, paywall, inbox RPC, query-plan fixes, job notifications
mcp/
  src/core/           JSON-RPC engine, registry, schemas, quotas, confirmation
  src/transport/      stdio and Streamable HTTP
  src/auth/           OAuth resource server (HTTP) and local session (stdio)
  src/extensions/     Tasks extension
  src/capabilities/   a sample of tools with their tests
  ARCHITECTURE.md     design notes (French)
sentinelle/           synthetic monitoring
ci-reference/         CI workflows, for reading
```

Not included: the ranking prompts and weights, the LLM worker, the application UI components, company-specific connectors, and operational scripts.

Source published for review. All rights reserved.
