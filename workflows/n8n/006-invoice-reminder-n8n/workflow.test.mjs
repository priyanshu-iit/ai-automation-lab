import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workflowPath = path.join(here, "workflow.json");
const workflow = JSON.parse(fs.readFileSync(workflowPath, "utf8"));

describe("006-invoice-reminder-n8n", () => {
  it("has valid n8n workflow structure, unique node IDs/names, and valid connections", () => {
    assert.equal(typeof workflow.name, "string");
    assert.ok(Array.isArray(workflow.nodes) && workflow.nodes.length >= 8);
    assert.equal(typeof workflow.connections, "object");

    const ids = new Set();
    const names = new Set();
    for (const node of workflow.nodes) {
      assert.ok(node.id && !ids.has(node.id), `Duplicate or missing node id: ${node.id}`);
      assert.ok(node.name && !names.has(node.name), `Duplicate or missing node name: ${node.name}`);
      assert.ok(typeof node.type === "string" && node.type.startsWith("n8n-nodes-base."));
      assert.ok(Array.isArray(node.position) && node.position.length === 2);
      ids.add(node.id);
      names.add(node.name);
    }

    for (const [sourceName, outputs] of Object.entries(workflow.connections)) {
      assert.ok(names.has(sourceName), `Connection source does not exist: ${sourceName}`);
      for (const branches of Object.values(outputs)) {
        for (const branch of branches) {
          for (const edge of branch) {
            assert.ok(names.has(edge.node), `Connection target does not exist: ${edge.node}`);
          }
        }
      }
    }
  });

  it("contains no hardcoded API keys or bearer tokens", () => {
    const rawText = fs.readFileSync(workflowPath, "utf8");
    assert.equal(/\bsk-[A-Za-z0-9]{16,}/.test(rawText), false);
    assert.equal(/\bghp_[A-Za-z0-9]{20,}/.test(rawText), false);
    assert.equal(/Bearer\s+[A-Za-z0-9._-]{16,}/.test(rawText), false);
    assert.ok(rawText.includes("$env.INVOICE_API_TOKEN"));
    assert.ok(rawText.includes("$env.WHATSAPP_ACCESS_TOKEN"));
  });

  it("executes the Code node tier classification and idempotency guard accurately", () => {
    const codeNode = workflow.nodes.find((n) => n.id === "node-classify-escalation");
    assert.ok(codeNode, "Missing Code node");

    const dayOffsetIso = (offsetDays) => {
      const d = new Date(Date.now() + offsetDays * 86400000);
      return d.toISOString().slice(0, 10);
    };

    const samplePayload = {
      invoices: [
        {
          id: "inv_paid",
          status: "paid",
          dueDate: dayOffsetIso(-20),
          amount: 100,
          customerEmail: "paid@example.com",
        },
        {
          id: "inv_future",
          status: "unpaid",
          dueDate: dayOffsetIso(3),
          amount: 100,
          customerEmail: "future@example.com",
        },
        {
          id: "inv_already_sent",
          status: "overdue",
          dueDate: dayOffsetIso(-8),
          amount: 200,
          customerEmail: "dup@example.com",
          lastReminderRank: 2,
        },
        {
          id: "inv_t1",
          invoiceNumber: "INV-1",
          status: "unpaid",
          dueDate: dayOffsetIso(-3),
          amount: 150,
          currency: "USD",
          customerName: "Alice",
          customerEmail: "alice@example.com",
          customerPhone: "919999999999",
        },
        {
          id: "inv_t2",
          invoiceNumber: "INV-2",
          status: "overdue",
          dueDate: dayOffsetIso(-10),
          amount: 350,
          currency: "INR",
          customerName: "Bob",
          customerEmail: "bob@example.com",
          customerPhone: "918888888888",
          lastReminderRank: 1,
        },
        {
          id: "inv_t4",
          invoiceNumber: "INV-4",
          status: "overdue",
          dueDate: dayOffsetIso(-35),
          amount: 1200,
          currency: "USD",
          customerName: "Charlie",
          customerEmail: "charlie@example.com",
          paymentUrl: "https://pay.example.com/inv4",
        },
      ],
    };

    const runner = new Function("$input", codeNode.parameters.jsCode);
    const output = runner({
      all: () => [{ json: samplePayload }],
    });

    assert.equal(output.length, 3);

    const [t1, t2, t4] = output.map((item) => item.json);
    assert.equal(t1.invoiceId, "inv_t1");
    assert.equal(t1.tier, "tier_1_gentle");
    assert.equal(t1.tierRank, 1);
    assert.equal(t1.sendWhatsApp, false);
    assert.equal(t1.escalateSlack, false);

    assert.equal(t2.invoiceId, "inv_t2");
    assert.equal(t2.tier, "tier_2_followup");
    assert.equal(t2.tierRank, 2);
    assert.equal(t2.sendWhatsApp, true);
    assert.equal(t2.escalateSlack, false);

    assert.equal(t4.invoiceId, "inv_t4");
    assert.equal(t4.tier, "tier_4_collections");
    assert.equal(t4.tierRank, 4);
    assert.equal(t4.sendWhatsApp, false); // No customerPhone provided
    assert.equal(t4.escalateSlack, true);
    assert.ok(t4.emailBody.includes("https://pay.example.com/inv4"));
  });
});
