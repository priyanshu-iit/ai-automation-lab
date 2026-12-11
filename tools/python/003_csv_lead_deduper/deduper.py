"""Zero-dependency CSV lead deduplicator, email canonicalizer, and domain hygiene CLI."""

from __future__ import annotations

import argparse
import csv
import json
import re
import subprocess
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable, Iterable, Literal, Mapping, Sequence

KeepStrategy = Literal["first", "last", "richest"]
MxLookupFn = Callable[[str], bool]

_EMAIL_LOCAL_RE = re.compile(r"^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$")
_DOMAIN_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_EMAIL_COL_CANDIDATES = ("email", "e-mail", "work_email", "email_address", "mail")

_GMAIL_DOMAINS = frozenset({"gmail.com", "googlemail.com"})
_PLUS_TAG_DOMAINS = frozenset(
    {
        "gmail.com",
        "googlemail.com",
        "outlook.com",
        "hotmail.com",
        "live.com",
        "msn.com",
        "icloud.com",
        "me.com",
        "mac.com",
        "proton.me",
        "protonmail.com",
        "fastmail.com",
        "fastmail.fm",
        "yahoo.com",
        "ymail.com",
    }
)

DEFAULT_DISPOSABLE_DOMAINS: frozenset[str] = frozenset(
    {
        "10minutemail.com",
        "10minutemail.net",
        "burnermail.io",
        "dispostable.com",
        "fakeinbox.com",
        "getairmail.com",
        "getnada.com",
        "guerrillamail.biz",
        "guerrillamail.com",
        "guerrillamail.de",
        "guerrillamail.info",
        "guerrillamail.net",
        "guerrillamail.org",
        "harakirimail.com",
        "inboxkitten.com",
        "mailcatch.com",
        "maildrop.cc",
        "mailinator.com",
        "mailinator.net",
        "mailnesia.com",
        "mintemail.com",
        "mohmal.com",
        "mytemp.email",
        "sharklasers.com",
        "spam4.me",
        "spamgourmet.com",
        "temp-mail.io",
        "temp-mail.org",
        "tempail.com",
        "tempmail.com",
        "tempmail.dev",
        "tempmail.net",
        "tempmailo.com",
        "throwawaymail.com",
        "trashmail.com",
        "trashmail.net",
        "yopmail.com",
        "yopmail.fr",
        "yopmail.net",
    }
)

DEFAULT_ROLE_PREFIXES: frozenset[str] = frozenset(
    {
        "abuse",
        "admin",
        "billing",
        "contact",
        "donotreply",
        "hello",
        "help",
        "info",
        "marketing",
        "no-reply",
        "noreply",
        "office",
        "postmaster",
        "sales",
        "security",
        "support",
        "team",
    }
)


@dataclass(frozen=True, slots=True)
class EmailInfo:
    """Validated and canonicalized email metadata."""

    raw: str
    normalized: str
    canonical: str
    local_part: str
    domain: str
    is_disposable: bool
    is_role: bool


@dataclass(slots=True)
class DedupeStats:
    """Summary counters produced by a lead deduplication run."""

    total_rows: int = 0
    kept_rows: int = 0
    duplicates_removed: int = 0
    invalid_emails: int = 0
    disposable_blocked: int = 0
    role_blocked: int = 0
    mx_failed: int = 0
    unique_domains: int = 0

    def to_dict(self) -> dict[str, int]:
        return asdict(self)


@dataclass(slots=True)
class DedupeResult:
    """Output container with kept leads, rejected rows, and statistics."""

    kept: list[dict[str, str]] = field(default_factory=list)
    rejected: list[dict[str, str]] = field(default_factory=list)
    stats: DedupeStats = field(default_factory=DedupeStats)


def _is_valid_domain(domain: str) -> bool:
    if not domain or len(domain) > 253 or "." not in domain:
        return False
    labels = domain.split(".")
    if len(labels[-1]) < 2 or labels[-1].isdigit():
        return False
    return all(bool(_DOMAIN_LABEL_RE.match(label)) for label in labels)


def _is_valid_local_part(local: str) -> bool:
    if not local or len(local) > 64:
        return False
    if local.startswith(".") or local.endswith(".") or ".." in local:
        return False
    return bool(_EMAIL_LOCAL_RE.match(local))


def is_disposable_domain(
    domain: str,
    extra_domains: Iterable[str] | None = None,
) -> bool:
    """Return True if `domain` (or a parent domain) matches a known disposable email provider."""
    cleaned = domain.strip().lower().rstrip(".")
    if not cleaned:
        return False
    blocklist = DEFAULT_DISPOSABLE_DOMAINS if extra_domains is None else (
        DEFAULT_DISPOSABLE_DOMAINS | {d.strip().lower().lstrip("@") for d in extra_domains if d.strip()}
    )
    parts = cleaned.split(".")
    for idx in range(len(parts) - 1):
        candidate = ".".join(parts[idx:])
        if candidate in blocklist:
            return True
    return False


def is_role_email(
    local_part: str,
    extra_prefixes: Iterable[str] | None = None,
) -> bool:
    """Return True if the email local-part is a generic role/mailbox alias (e.g., info@, noreply@)."""
    base = local_part.strip().lower().split("+", 1)[0]
    if not base:
        return False
    prefixes = DEFAULT_ROLE_PREFIXES if extra_prefixes is None else (
        DEFAULT_ROLE_PREFIXES | {p.strip().lower() for p in extra_prefixes if p.strip()}
    )
    return base in prefixes


def normalize_email(
    raw_email: str,
    *,
    strip_plus_tags: bool = True,
    canonicalize_gmail: bool = True,
    extra_disposable_domains: Iterable[str] | None = None,
    extra_role_prefixes: Iterable[str] | None = None,
) -> EmailInfo | None:
    """Validate and canonicalize an email address; returns `None` if syntactically invalid."""
    if not isinstance(raw_email, str):
        return None
    trimmed = raw_email.strip()
    if trimmed.lower().startswith("mailto:"):
        trimmed = trimmed[7:].strip()
    if trimmed.count("@") != 1:
        return None

    local_raw, domain_raw = trimmed.split("@", 1)
    domain = domain_raw.strip().lower().rstrip(".")
    if not _is_valid_local_part(local_raw) or not _is_valid_domain(domain):
        return None

    local_lower = local_raw.lower()
    normalized = f"{local_lower}@{domain}"

    canon_domain = "gmail.com" if (canonicalize_gmail and domain in _GMAIL_DOMAINS) else domain
    canon_local = local_lower

    if strip_plus_tags and (canon_domain in _PLUS_TAG_DOMAINS or "+" in canon_local):
        # Strip +tag subaddressing globally when enabled (standard across modern SaaS CRMs).
        canon_local = canon_local.split("+", 1)[0]

    if canonicalize_gmail and canon_domain == "gmail.com":
        canon_local = canon_local.replace(".", "")

    if not canon_local:
        return None

    canonical = f"{canon_local}@{canon_domain}"
    return EmailInfo(
        raw=raw_email,
        normalized=normalized,
        canonical=canonical,
        local_part=local_lower,
        domain=domain,
        is_disposable=is_disposable_domain(domain, extra_disposable_domains),
        is_role=is_role_email(local_lower, extra_role_prefixes),
    )


def default_mx_lookup(domain: str, timeout_seconds: float = 3.0) -> bool:
    """Best-effort stdlib MX lookup via system `nslookup` (no third-party DNS packages)."""
    if not _is_valid_domain(domain):
        return False
    try:
        proc = subprocess.run(
            ["nslookup", "-type=MX", domain],
            capture_output=True,
            text=True,
            timeout=timeout_seconds,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False

    output = f"{proc.stdout}\n{proc.stderr}".lower()
    return "mail exchanger" in output or "mx preference" in output


def _non_empty_count(row: Mapping[str, str]) -> int:
    return sum(1 for v in row.values() if isinstance(v, str) and v.strip() != "")


def _merge_rows(existing: dict[str, str], incoming: dict[str, str], strategy: KeepStrategy) -> dict[str, str]:
    if strategy == "first":
        merged = dict(existing)
        for key, value in incoming.items():
            if (merged.get(key) or "").strip() == "" and (value or "").strip() != "":
                merged[key] = value
        return merged

    if strategy == "last":
        merged = dict(incoming)
        for key, value in existing.items():
            if (merged.get(key) or "").strip() == "" and (value or "").strip() != "":
                merged[key] = value
        return merged

    # "richest": prefer the row with more populated fields, breaking ties toward existing.
    if _non_empty_count(incoming) > _non_empty_count(existing):
        primary, secondary = incoming, existing
    else:
        primary, secondary = existing, incoming
    merged = dict(primary)
    for key, value in secondary.items():
        if (merged.get(key) or "").strip() == "" and (value or "").strip() != "":
            merged[key] = value
    return merged


def _resolve_email_column(fieldnames: Sequence[str], email_column: str | None) -> str:
    if email_column is not None:
        if email_column in fieldnames:
            return email_column
        lowered = {col.lower(): col for col in fieldnames}
        if email_column.lower() in lowered:
            return lowered[email_column.lower()]
        raise ValueError(f"Email column {email_column!r} not found in headers: {list(fieldnames)}")

    lowered = {col.strip().lower(): col for col in fieldnames}
    for candidate in _EMAIL_COL_CANDIDATES:
        if candidate in lowered:
            return lowered[candidate]
    raise ValueError(f"Could not auto-detect an email column in headers: {list(fieldnames)}")


def dedupe_leads(
    rows: Iterable[Mapping[str, str]],
    *,
    email_column: str = "email",
    keep: KeepStrategy = "first",
    drop_disposable: bool = True,
    drop_role_accounts: bool = False,
    strip_plus_tags: bool = True,
    canonicalize_gmail: bool = True,
    normalize_email_field: bool = True,
    extra_disposable_domains: Iterable[str] | None = None,
    extra_role_prefixes: Iterable[str] | None = None,
    mx_lookup: MxLookupFn | None = None,
) -> DedupeResult:
    """Deduplicate and filter an iterable of lead dictionaries by canonicalized email."""
    if keep not in ("first", "last", "richest"):
        raise ValueError(f"Unsupported keep strategy: {keep!r}")

    stats = DedupeStats()
    kept_by_key: dict[str, dict[str, str]] = {}
    rejected: list[dict[str, str]] = []
    mx_cache: dict[str, bool] = {}

    for raw_row in rows:
        stats.total_rows += 1
        row = {str(k): ("" if v is None else str(v)) for k, v in raw_row.items()}
        raw_email = row.get(email_column, "")
        info = normalize_email(
            raw_email,
            strip_plus_tags=strip_plus_tags,
            canonicalize_gmail=canonicalize_gmail,
            extra_disposable_domains=extra_disposable_domains,
            extra_role_prefixes=extra_role_prefixes,
        )

        if info is None:
            stats.invalid_emails += 1
            rejected.append({**row, "drop_reason": "invalid_email"})
            continue

        if drop_disposable and info.is_disposable:
            stats.disposable_blocked += 1
            rejected.append({**row, "drop_reason": "disposable_domain"})
            continue

        if drop_role_accounts and info.is_role:
            stats.role_blocked += 1
            rejected.append({**row, "drop_reason": "role_account"})
            continue

        if mx_lookup is not None:
            has_mx = mx_cache.get(info.domain)
            if has_mx is None:
                try:
                    has_mx = bool(mx_lookup(info.domain))
                except Exception:
                    has_mx = False
                mx_cache[info.domain] = has_mx
            if not has_mx:
                stats.mx_failed += 1
                rejected.append({**row, "drop_reason": "missing_mx"})
                continue

        if normalize_email_field:
            row[email_column] = info.normalized

        existing = kept_by_key.get(info.canonical)
        if existing is not None:
            stats.duplicates_removed += 1
            merged = _merge_rows(existing, row, keep)
            if keep == "last":
                # Move updated record to preserve insertion-order semantics for "last".
                del kept_by_key[info.canonical]
                kept_by_key[info.canonical] = merged
                rejected.append({**existing, "drop_reason": "duplicate"})
            else:
                kept_by_key[info.canonical] = merged
                rejected.append({**row, "drop_reason": "duplicate"})
            continue

        kept_by_key[info.canonical] = row

    kept = list(kept_by_key.values())
    stats.kept_rows = len(kept)
    stats.unique_domains = len(
        {
            info.domain
            for row in kept
            if (info := normalize_email(row.get(email_column, ""))) is not None
        }
    )
    return DedupeResult(kept=kept, rejected=rejected, stats=stats)


def dedupe_csv(
    input_path: str | Path,
    output_path: str | Path,
    *,
    rejected_path: str | Path | None = None,
    email_column: str | None = None,
    keep: KeepStrategy = "first",
    drop_disposable: bool = True,
    drop_role_accounts: bool = False,
    strip_plus_tags: bool = True,
    canonicalize_gmail: bool = True,
    normalize_email_field: bool = True,
    extra_disposable_domains: Iterable[str] | None = None,
    extra_role_prefixes: Iterable[str] | None = None,
    mx_lookup: MxLookupFn | None = None,
) -> DedupeResult:
    """Read a CSV file, deduplicate leads, write clean CSV (and optional rejected CSV), and return result."""
    src = Path(input_path)
    dst = Path(output_path)

    with src.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if not reader.fieldnames:
            raise ValueError(f"CSV file {src} has no header row")
        fieldnames = list(reader.fieldnames)
        resolved_col = _resolve_email_column(fieldnames, email_column)
        rows = list(reader)

    result = dedupe_leads(
        rows,
        email_column=resolved_col,
        keep=keep,
        drop_disposable=drop_disposable,
        drop_role_accounts=drop_role_accounts,
        strip_plus_tags=strip_plus_tags,
        canonicalize_gmail=canonicalize_gmail,
        normalize_email_field=normalize_email_field,
        extra_disposable_domains=extra_disposable_domains,
        extra_role_prefixes=extra_role_prefixes,
        mx_lookup=mx_lookup,
    )

    dst.parent.mkdir(parents=True, exist_ok=True)
    with dst.open("w", encoding="utf-8", newline="") as out_handle:
        writer = csv.DictWriter(out_handle, fieldnames=fieldnames, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(result.kept)

    if rejected_path is not None:
        rej = Path(rejected_path)
        rej.parent.mkdir(parents=True, exist_ok=True)
        rej_fields = [*fieldnames, "drop_reason"] if "drop_reason" not in fieldnames else fieldnames
        with rej.open("w", encoding="utf-8", newline="") as rej_handle:
            writer = csv.DictWriter(rej_handle, fieldnames=rej_fields, extrasaction="ignore")
            writer.writeheader()
            writer.writerows(result.rejected)

    return result


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="csv-lead-deduper",
        description="Clean, normalize, and deduplicate CSV lead lists with disposable/role filtering.",
    )
    parser.add_argument("input", help="Path to input CSV file")
    parser.add_argument("-o", "--output", required=True, help="Path to cleaned output CSV file")
    parser.add_argument("--rejected", help="Optional path to write rejected rows with drop_reason")
    parser.add_argument("--email-col", help="Email column name (auto-detected if omitted)")
    parser.add_argument(
        "--keep",
        choices=("first", "last", "richest"),
        default="first",
        help="Duplicate merge strategy (default: first)",
    )
    parser.add_argument("--allow-disposable", action="store_true", help="Keep disposable email domains")
    parser.add_argument("--drop-role", action="store_true", help="Drop role accounts (info@, noreply@, etc.)")
    parser.add_argument("--keep-plus-tags", action="store_true", help="Do not strip +tag when deduplicating")
    parser.add_argument("--check-mx", action="store_true", help="Verify domain MX records via nslookup")
    parser.add_argument("--json", action="store_true", help="Print summary stats as JSON")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    result = dedupe_csv(
        args.input,
        args.output,
        rejected_path=args.rejected,
        email_column=args.email_col,
        keep=args.keep,
        drop_disposable=not args.allow_disposable,
        drop_role_accounts=args.drop_role,
        strip_plus_tags=not args.keep_plus_tags,
        mx_lookup=default_mx_lookup if args.check_mx else None,
    )

    if args.json:
        print(json.dumps(result.stats.to_dict(), indent=2))
    else:
        s = result.stats
        print(
            f"Processed {s.total_rows} rows -> kept {s.kept_rows} "
            f"(duplicates={s.duplicates_removed}, invalid={s.invalid_emails}, "
            f"disposable={s.disposable_blocked}, role={s.role_blocked}, "
            f"mx_failed={s.mx_failed}, unique_domains={s.unique_domains})"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
