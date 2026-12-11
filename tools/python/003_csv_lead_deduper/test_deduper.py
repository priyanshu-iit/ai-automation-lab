"""Unit tests for 003_csv_lead_deduper."""

from __future__ import annotations

import csv
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

from deduper import (  # noqa: E402
    dedupe_csv,
    dedupe_leads,
    is_disposable_domain,
    is_role_email,
    main,
    normalize_email,
)


class NormalizeEmailTests(unittest.TestCase):
    def test_normalizes_whitespace_case_and_mailto_prefix(self) -> None:
        info = normalize_email("  mailto:Priyanshu.Gupta+CRM@Example.COM ")
        self.assertIsNotNone(info)
        assert info is not None
        self.assertEqual(info.normalized, "priyanshu.gupta+crm@example.com")
        self.assertEqual(info.canonical, "priyanshu.gupta@example.com")
        self.assertEqual(info.domain, "example.com")
        self.assertFalse(info.is_disposable)
        self.assertFalse(info.is_role)

    def test_canonicalizes_gmail_dots_and_googlemail_alias(self) -> None:
        a = normalize_email("p.riyan.shu+news@gmail.com")
        b = normalize_email("priyanshu@googlemail.com")
        self.assertIsNotNone(a)
        self.assertIsNotNone(b)
        assert a is not None and b is not None
        self.assertEqual(a.canonical, "priyanshu@gmail.com")
        self.assertEqual(b.canonical, "priyanshu@gmail.com")

    def test_rejects_invalid_emails(self) -> None:
        invalid_cases = [
            "",
            "   ",
            "missing-at.com",
            "a@@b.com",
            ".leadingdot@example.com",
            "trailingdot.@example.com",
            "double..dot@example.com",
            "user@localhost",
            "user@-bad.com",
            "user@123.456",
            "+onlytag@gmail.com",
            f"{'a' * 65}@example.com",
        ]
        for raw in invalid_cases:
            with self.subTest(raw=raw):
                self.assertIsNone(normalize_email(raw))

    def test_detects_disposable_subdomains_and_role_prefixes(self) -> None:
        self.assertTrue(is_disposable_domain("sub.mailinator.com"))
        self.assertTrue(is_disposable_domain("custom-temp.org", extra_domains=["custom-temp.org"]))
        self.assertFalse(is_disposable_domain("eligora.org"))

        self.assertTrue(is_role_email("NoReply+tag"))
        self.assertTrue(is_role_email("founder", extra_prefixes=["founder"]))
        self.assertFalse(is_role_email("priyanshu"))


class DedupeLeadsTests(unittest.TestCase):
    def test_dedupes_canonical_variants_and_merges_missing_fields(self) -> None:
        rows = [
            {"email": "A.B+ads@gmail.com", "name": "Alice", "company": ""},
            {"email": "ab@googlemail.com", "name": "", "company": "Acme AI"},
            {"email": "bob@mailinator.com", "name": "Bob", "company": "Temp"},
            {"email": "bad-email", "name": "Invalid", "company": "None"},
            {"email": "info+crm@eligora.org", "name": "Info", "company": "Eligora"},
        ]

        result = dedupe_leads(rows, keep="first", drop_disposable=True, drop_role_accounts=True)
        self.assertEqual(len(result.kept), 1)
        self.assertEqual(result.kept[0]["email"], "a.b+ads@gmail.com")
        self.assertEqual(result.kept[0]["name"], "Alice")
        self.assertEqual(result.kept[0]["company"], "Acme AI")

        self.assertEqual(result.stats.total_rows, 5)
        self.assertEqual(result.stats.kept_rows, 1)
        self.assertEqual(result.stats.duplicates_removed, 1)
        self.assertEqual(result.stats.disposable_blocked, 1)
        self.assertEqual(result.stats.invalid_emails, 1)
        self.assertEqual(result.stats.role_blocked, 1)
        self.assertEqual(result.stats.unique_domains, 1)

        reasons = [row["drop_reason"] for row in result.rejected]
        self.assertEqual(reasons, ["duplicate", "disposable_domain", "invalid_email", "role_account"])

    def test_keep_richest_and_keep_last_strategies(self) -> None:
        rows = [
            {"email": "lead@acme.io", "name": "", "phone": ""},
            {"email": "LEAD+web@acme.io", "name": "Priyanshu", "phone": "+91-99999"},
            {"email": "lead@acme.io", "name": "Priyanshu G", "phone": ""},
        ]

        richest = dedupe_leads(rows, keep="richest")
        self.assertEqual(len(richest.kept), 1)
        self.assertEqual(richest.kept[0]["name"], "Priyanshu")
        self.assertEqual(richest.kept[0]["phone"], "+91-99999")

        last = dedupe_leads(rows, keep="last")
        self.assertEqual(len(last.kept), 1)
        self.assertEqual(last.kept[0]["name"], "Priyanshu G")
        self.assertEqual(last.kept[0]["phone"], "+91-99999")

    def test_mx_lookup_caches_domain_and_handles_exceptions(self) -> None:
        calls: list[str] = []

        def fake_mx(domain: str) -> bool:
            calls.append(domain)
            if domain == "error.test":
                raise RuntimeError("dns timeout")
            return domain == "valid.io"

        rows = [
            {"email": "u1@valid.io"},
            {"email": "u2@valid.io"},
            {"email": "u3@nomx.org"},
            {"email": "u4@error.test"},
        ]

        result = dedupe_leads(rows, mx_lookup=fake_mx)
        self.assertEqual([r["email"] for r in result.kept], ["u1@valid.io", "u2@valid.io"])
        self.assertEqual(result.stats.mx_failed, 2)
        self.assertEqual(calls, ["valid.io", "nomx.org", "error.test"])


class CsvAndCliTests(unittest.TestCase):
    def test_dedupe_csv_with_bom_autodetect_and_cli_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            src = root / "leads.csv"
            dst = root / "clean.csv"
            rej = root / "rejected.csv"

            # Write UTF-8 with BOM and mixed-case "Work_Email" header
            with src.open("w", encoding="utf-8-sig", newline="") as handle:
                writer = csv.DictWriter(handle, fieldnames=["Work_Email", "Name", "Plan"])
                writer.writeheader()
                writer.writerow({"Work_Email": "Founder+test@gmail.com", "Name": "Ada", "Plan": ""})
                writer.writerow({"Work_Email": "f.o.u.n.d.e.r@gmail.com", "Name": "", "Plan": "Pro"})
                writer.writerow({"Work_Email": "spam@yopmail.com", "Name": "Bot", "Plan": "Free"})
                writer.writerow({"Work_Email": "sales@eligora.org", "Name": "Sales", "Plan": "Team"})

            stdout = io.StringIO()
            with redirect_stdout(stdout):
                exit_code = main(
                    [
                        str(src),
                        "-o",
                        str(dst),
                        "--rejected",
                        str(rej),
                        "--drop-role",
                        "--json",
                    ]
                )
            self.assertEqual(exit_code, 0)
            payload = json.loads(stdout.getvalue())
            self.assertEqual(payload["kept_rows"], 1)
            self.assertEqual(payload["duplicates_removed"], 1)
            self.assertEqual(payload["disposable_blocked"], 1)
            self.assertEqual(payload["role_blocked"], 1)

            with dst.open("r", encoding="utf-8", newline="") as handle:
                kept_rows = list(csv.DictReader(handle))
            self.assertEqual(len(kept_rows), 1)
            self.assertEqual(kept_rows[0]["Work_Email"], "founder+test@gmail.com")
            self.assertEqual(kept_rows[0]["Name"], "Ada")
            self.assertEqual(kept_rows[0]["Plan"], "Pro")

            with rej.open("r", encoding="utf-8", newline="") as handle:
                rej_rows = list(csv.DictReader(handle))
            self.assertEqual([r["drop_reason"] for r in rej_rows], ["duplicate", "disposable_domain", "role_account"])

    def test_dedupe_csv_raises_on_missing_email_column(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            src = Path(tmpdir) / "no_email.csv"
            dst = Path(tmpdir) / "out.csv"
            src.write_text("name,company\nAda,Acme\n", encoding="utf-8")

            with self.assertRaises(ValueError):
                dedupe_csv(src, dst)


if __name__ == "__main__":
    unittest.main()
