# Daily Agent Shipping Playbook

This repository is designed to be opened in **Antigravity** (or executed via an Antigravity Scheduled Automation) to ship **one real, tested engineering contribution per day**.

## Rules for Every Daily Contribution

1. **No Fake or Empty Commits:** Never push empty commits, trivial whitespace changes, or placeholder logs. Every commit must add a genuine utility, workflow template, bugfix, test suite, or meaningful feature.
2. **Pick One Concrete Module per Run:**
   - **TypeScript Utility (`tools/ts/<NNN>-<slug>/`):** Zero-dependency Web Standards / Node 22+ TypeScript module (`index.ts` + `index.test.ts` using `node:test`).
   - **Python Utility (`tools/python/<NNN>_<slug>/`):** Clean standard-library Python module + `test_*.py` using `unittest`.
   - **n8n / AI Workflow Template (`workflows/n8n/<NNN>-<slug>/`):** Validated workflow JSON + `README.md` documenting triggers, nodes, and env vars.
3. **Update the Catalog:** Add the new row to the **Catalog** table in `README.md`.
4. **Verify Before Committing:** Run `scripts/verify_and_push.ps1 -Message "feat(...): ..."` (or `npm test` + `python -m unittest discover -s tools/python -p "test_*.py"`). Never commit or push failing tests.
5. **Security:** Never hardcode API keys, tokens, or personal credentials anywhere in the repo.

## December 2026 Roadmap (Modules `002`–`024`)

### Week 1 (Dec 8–13): Core AI API & Webhook Reliability
- [x] `001-webhook-hmac-verifier` (TS) — Constant-time HMAC-SHA256 webhook signer & verifier
- [ ] `002-rate-limiter` (TS) — Sliding-window + token-bucket limiter with `Retry-After` headers
- [ ] `003_csv_lead_deduper` (Python) — Email/domain normalization, disposable-domain filter & deduplication CLI
- [ ] `004-llm-retry-backoff` (TS) — Exponential backoff + full jitter wrapper for `429`/`5xx` LLM calls
- [ ] `005-whatsapp-webhook-parser` (TS) — Inbound Meta WhatsApp Cloud API message & status normalizer
- [ ] `006-invoice-reminder-n8n` (n8n) — Scheduled overdue-invoice reminder workflow JSON with escalation tiers

### Week 2 (Dec 14–20): Structured LLM Outputs, Streaming & Cost Control
- [ ] `007-json-schema-validator` (TS) — Strict JSON schema validator & fenced-block extractor for LLM outputs
- [ ] `008-sse-stream-parser` (TS) — Incremental `text/event-stream` parser for OpenAI/Gemini streaming responses
- [ ] `009_token_budget_chunker` (Python) — Structure-aware Markdown/text chunker with overlap & token estimator
- [ ] `010-pii-redactor` (TS) — Reversible/irreversible PII scrubber before sending prompts to LLMs
- [ ] `011_prompt_eval_runner` (Python) — Deterministic eval harness (exact/regex/JSON-match) with Markdown report
- [ ] `012-prompt-template-engine` (TS) — Type-safe prompt template renderer with missing-variable guards
- [ ] `013-lead-capture-router-n8n` (n8n) — Webhook → dedupe → AI classification → CRM/Slack/WhatsApp router

### Week 3 (Dec 21–27): SaaS & Agent Infrastructure Primitives
- [ ] `014-idempotency-store` (TS) — Request deduplication & in-flight lock guard for payment/webhook endpoints
- [ ] `015-circuit-breaker` (TS) — State-machine circuit breaker (`CLOSED`/`OPEN`/`HALF_OPEN`) for upstream APIs
- [ ] `016_rss_changelog_digest` (Python) — Atom/RSS fetcher & diff/digest generator for release monitoring
- [ ] `017-jwt-ed25519-helper` (TS) — Zero-dependency Web Crypto Ed25519/HS256 JWT signer & verifier
- [ ] `018-cron-expression-matcher` (TS) — Zero-dependency 5-field cron parser & next-run-time calculator
- [ ] `019_jsonl_dataset_sanitizer` (Python) — Fine-tuning/eval `.jsonl` schema validator & outlier reporter
- [ ] `020-support-triage-n8n` (n8n) — Inbound ticket AI triage + priority tagging + draft-reply approval flow

### Week 4 (Dec 28–31): Agent Tooling, Packaging & December Release
- [ ] `021-mcp-tool-router` (TS) — Lightweight JSON-RPC 2.0 tool-dispatch & schema-validation micro-router
- [ ] `022_robots_sitemap_auditor` (Python) — Clean-URL, canonical, redirect-loop & `sitemap.xml` SEO health CLI
- [ ] `023-async-task-pool` (TS) — Bounded-concurrency async worker pool with per-task timeouts & error aggregation
- [ ] `024` (Release) — Add `tsc --noEmit` type-checking to CI and tag `v2026.12` December release
