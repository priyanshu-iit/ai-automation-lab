# 006-invoice-reminder-n8n

Production-ready **n8n workflow template** for automated overdue-invoice reminders with **4-tier escalation**, **idempotency guards**, and **Email + WhatsApp + Slack** routing.

## Workflow Architecture

```mermaid
flowchart LR
  S["Daily 09:00 Schedule"] --> Fetch["Fetch Unpaid Invoices"]
  W["On-Demand Webhook Trigger"] --> Fetch
  Fetch --> Code["Filter & Classify Escalation Tier"]
  Code --> Switch["Route by Escalation Tier"]
  Switch -->|Tier 1| Email["Send Reminder Email"]
  Switch -->|Tier 2| Email
  Switch -->|Tier 2| IfWA{"Should Send WhatsApp?"}
  Switch -->|Tier 3-4| Email
  Switch -->|Tier 3-4| IfWA
  Switch -->|Tier 3-4| IfSlack{"Should Escalate to Slack?"}
  IfWA -->|true| WA["Send WhatsApp Reminder"]
  IfSlack -->|true| Slack["Escalate to Finance Slack"]
  Email --> Persist["Persist Reminder Tier State"]
  Persist --> Resp["Respond to Webhook"]
```

## Triggers
1. **Daily 09:00 Schedule** (`n8n-nodes-base.scheduleTrigger`) — Cron `0 9 * * *`.
2. **On-Demand Webhook Trigger** (`n8n-nodes-base.webhook`) — `POST /invoice-reminder-run` with `headerAuth`.

## Escalation Tiers

| Tier | `daysOverdue` | `tierRank` | Channels |
|---|---|---|---|
| `tier_1_gentle` | `1 – 6` | `1` | Email |
| `tier_2_followup` | `7 – 14` | `2` | Email + WhatsApp |
| `tier_3_urgent` | `15 – 29` | `3` | Email + WhatsApp + Finance Slack |
| `tier_4_collections` | `>= 30` | `4` | Email + WhatsApp + Finance Slack (Final Notice) |

> **Idempotency Guard:** Invoices whose `lastReminderRank >= tierRank` (or status `paid` / `void` / `cancelled`) are skipped automatically so repeat daily runs never spam customers for the same tier.

## Expected Invoice Payload Shape

```json
{
  "invoices": [
    {
      "id": "inv_101",
      "invoiceNumber": "INV-2026-101",
      "status": "overdue",
      "dueDate": "2026-12-01",
      "amount": 499,
      "currency": "USD",
      "customerName": "Acme Labs",
      "customerEmail": "billing@acmelabs.io",
      "customerPhone": "919876543210",
      "paymentUrl": "https://pay.example.com/inv_101",
      "lastReminderRank": 0
    }
  ]
}
```

## Required Environment Variables

| Variable | Description |
|---|---|
| `INVOICE_API_URL` | Base URL for your billing/invoice API |
| `INVOICE_API_TOKEN` | Bearer token for `GET /invoices` and `PATCH /invoices/:id` |
| `EMAIL_WEBHOOK_URL` | Transactional email API/webhook endpoint (e.g., Resend / Postmark / Mailgun) |
| `EMAIL_API_KEY` | Bearer API key for the email service |
| `BILLING_FROM_EMAIL` | Sender address (e.g., `billing@yourdomain.com`) |
| `WHATSAPP_PHONE_NUMBER_ID` | Meta WhatsApp Cloud API phone number ID |
| `WHATSAPP_ACCESS_TOKEN` | Meta Cloud API bearer token |
| `SLACK_WEBHOOK_URL` | Incoming Slack webhook URL for Finance escalation alerts |

## Import & Validate
1. In n8n, open **Workflows → Import from File** and select `workflow.json`.
2. Configure the Header Auth credential on **On-Demand Webhook Trigger** and set the environment variables above.
3. Validate the workflow graph and embedded Code node logic locally with:
   ```bash
   node --test workflows/n8n/006-invoice-reminder-n8n/workflow.test.mjs
   ```
