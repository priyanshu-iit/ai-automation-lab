# 003_csv_lead_deduper

Zero-dependency Python utility and CLI for **cleaning, canonicalizing, and deduplicating CSV lead lists**.

## Features
- **Email validation & canonicalization:** Trims whitespace and `mailto:` prefixes, lowercases domains, strips `+tag` subaddressing, and normalizes Gmail dot-insensitivity (`a.b@googlemail.com` → `ab@gmail.com`).
- **Domain & role hygiene:** Filters built-in disposable email providers (`mailinator.com`, `yopmail.com`, etc.) with subdomain matching, plus optional role-prefix filtering (`info@`, `noreply@`, etc.).
- **Smart duplicate merging:** Supports `first`, `last`, and `richest` merge strategies so non-empty fields from duplicate records fill missing columns.
- **Optional MX pre-flight check:** Supports `--check-mx` (via stdlib `nslookup` or an injected `mx_lookup` callback).
- **Audit trail:** Writes rejected rows to `--rejected` with a `drop_reason` column (`invalid_email`, `disposable_domain`, `role_account`, `missing_mx`, `duplicate`).

## CLI Usage

```bash
python tools/python/003_csv_lead_deduper/deduper.py leads.csv -o clean.csv --rejected rejected.csv --drop-role --json
```

## Python Usage

```python
from deduper import dedupe_leads

result = dedupe_leads(rows, keep="richest", drop_disposable=True)
print(result.stats.to_dict())
```
