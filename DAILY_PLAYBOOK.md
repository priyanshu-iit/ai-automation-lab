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

## Backlog Ideas for Daily Runs
- `002-rate-limiter`: Sliding-window token bucket limiter for AI endpoints (TS)
- `003-csv-lead-deduper`: Email/domain deduplication & RFC MX pre-flight cleaner (Python)
- `004-llm-retry-backoff`: Exponential backoff + jitter wrapper for LLM API calls (TS)
- `005-whatsapp-webhook-parser`: Inbound WhatsApp Cloud API message normalizer (TS)
- `006-invoice-reminder-n8n`: Fee/invoice reminder workflow template (n8n JSON)
- `007-json-schema-validator`: Lightweight strict structured-output guard for LLM JSON (TS)
