"""Zero-dependency CSV lead deduplication, email normalization, and hygiene utility."""

from .deduper import (
    DEFAULT_DISPOSABLE_DOMAINS,
    DEFAULT_ROLE_PREFIXES,
    DedupeResult,
    DedupeStats,
    EmailInfo,
    dedupe_csv,
    dedupe_leads,
    is_disposable_domain,
    is_role_email,
    normalize_email,
)

__all__ = [
    "DEFAULT_DISPOSABLE_DOMAINS",
    "DEFAULT_ROLE_PREFIXES",
    "DedupeResult",
    "DedupeStats",
    "EmailInfo",
    "dedupe_csv",
    "dedupe_leads",
    "is_disposable_domain",
    "is_role_email",
    "normalize_email",
]
