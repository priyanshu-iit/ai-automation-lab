# ai-automation-lab

[![CI](https://github.com/priyanshu-iit/ai-automation-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/priyanshu-iit/ai-automation-lab/actions/workflows/ci.yml)

Daily open-source micro-tools, AI workflow utilities, and SaaS building blocks engineered & tested by **Priyanshu Gupta** (IIT Patna · [eligora.org](https://eligora.org)).

Every module in this repository is built to be **zero-bloat, production-clean, and covered by automated tests** before merging to `main`.

---

## Catalog

| # | Module | Stack | Description | Path |
|---|---|---|---|---|
| 001 | Webhook HMAC Verifier | TypeScript (Web Crypto) | Constant-time HMAC-SHA256 webhook signer & verifier for n8n/GitHub/WhatsApp payloads | [`tools/ts/001-webhook-hmac-verifier`](./tools/ts/001-webhook-hmac-verifier) |
| 002 | Rate Limiter | TypeScript (Zero-Dep) | Sliding-window log & token-bucket rate limiters with `Retry-After` and `X-RateLimit-*` headers | [`tools/ts/002-rate-limiter`](./tools/ts/002-rate-limiter) |
| 003 | CSV Lead Deduper | Python (Stdlib) | Email canonicalization, disposable/role filtering, smart field merge & MX pre-flight CLI | [`tools/python/003_csv_lead_deduper`](./tools/python/003_csv_lead_deduper) |
| 004 | LLM Retry Backoff | TypeScript (Zero-Dep) | Exponential backoff + jitter, `Retry-After` parser & `AbortSignal` wrapper for `429`/`5xx` LLM calls | [`tools/ts/004-llm-retry-backoff`](./tools/ts/004-llm-retry-backoff) |
| 005 | WhatsApp Webhook Parser | TypeScript (Zero-Dep) | Meta WhatsApp Cloud API challenge verifier & typed message/status/error normalizer | [`tools/ts/005-whatsapp-webhook-parser`](./tools/ts/005-whatsapp-webhook-parser) |
| 006 | Invoice Reminder Escalation | n8n Workflow | Scheduled/webhook overdue-invoice workflow with 4 escalation tiers, Email/WhatsApp/Slack & tests | [`workflows/n8n/006-invoice-reminder-n8n`](./workflows/n8n/006-invoice-reminder-n8n) |

---

## Structure

* `tools/ts/` — Zero-dependency TypeScript utilities (Node 22+ / Edge / Workers compatible)
* `tools/python/` — Python automation & data-cleaning utilities
* `workflows/n8n/` — Documented n8n AI workflow templates
* `DAILY_PLAYBOOK.md` — Rules & backlog for daily Antigravity builds
* `scripts/verify_and_push.ps1` — Runs test suites, commits, and pushes cleanly

## Run All Tests

```bash
npm test
python -m unittest discover -s tools/python -p "test_*.py"
```
