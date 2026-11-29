/**
 * Bring in a batch of researched leads with an authored email and a website
 * concept image each, then — only when a person has approved the drafts —
 * queue them as campaigns from a chosen mailbox.
 *
 * Two steps on purpose:
 *
 *   import  Leads arrive MANUAL, so nothing automated can write to them while
 *           the drafts are reviewed. Each row goes through `importLeads` (the
 *           same validation, exclusion and suppression as an upload), each
 *           draft through `importDrafts` (the same grounding guard as an AI
 *           draft), and each image becomes the lead's LeadAttachment, sent with
 *           the first email only.
 *
 *   launch  Switches the approved leads to AUTO and creates the campaigns in
 *           the same run, so there is no gap in which an autopilot lane could
 *           pick them up first. Campaigns are ordinary AUTO campaigns: pacing,
 *           the mailbox's warm-up ramp, the bounce guard, the send-day window
 *           and the legal gate all apply.
 *
 * Usage (inside the api container in production; --stdin so a file can be
 * piped over ssh without a writable path in the container):
 *   cat batch.json  | node scripts/import-concept-batch.mjs import --stdin [--dry-run]
 *   cat launch.json | node scripts/import-concept-batch.mjs launch --stdin [--dry-run]
 *
 * import shape:
 *   { "label": "Concept batch 1", "author": "Claude (assistant) for Abdul Majid",
 *     "service": "WEBSITE_DEV",
 *     "leads": [{ "ref": "A-03",
 *                 "row": { "company", "email", "phone", "website", "city", "country",
 *                          "industry", "contactName", "contactTitle", "hook", "notes", "sourceUrl" },
 *                 "draft": { "subject", "body", "followUps": ["…"] },
 *                 "image": { "filename", "mimeType", "base64" } }] }
 *
 * launch shape:
 *   { "accountEmail": "you@gmail.com", "author": "…", "signatureId": null,
 *     "campaigns": [{ "name", "leadIds": [], "tzOffsetMinutes", "windowStart", "windowEnd",
 *                     "dailyLimit", "sendDays": [1,2,3,4,5], "startAt": null }] }
 */
import "dotenv/config";
import { pathToFileURL } from "node:url";
import prisma from "../prismaClient.js";
import { importLeads } from "../lib/leads/importLeads.js";
import { importDrafts } from "../lib/research/compose.js";
import { createCampaign } from "../lib/outreach/campaigns.js";

const [mode] = process.argv.slice(2);
const dryRun = process.argv.includes("--dry-run");
const MAX_IMAGE_BYTES = 1_500_000;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png"]);

const readStdin = async () => {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return JSON.parse(text);
};

const fail = (message) => {
  console.log(JSON.stringify({ ok: false, error: message }));
  process.exit(1);
};

/** Problems with one batch entry that would only surface halfway through a write. */
export const entryProblems = (entry) => {
  const problems = [];
  if (!entry?.row?.company) problems.push("no company");
  if (!entry?.row?.email) problems.push("no email");
  if (!entry?.draft?.subject || !entry?.draft?.body) problems.push("no draft");
  if (entry?.image) {
    if (!IMAGE_TYPES.has(entry.image.mimeType)) problems.push(`image type ${entry.image.mimeType}`);
    const bytes = Buffer.byteLength(entry.image.base64 || "", "base64");
    if (!bytes) problems.push("empty image");
    if (bytes > MAX_IMAGE_BYTES) problems.push(`image ${Math.round(bytes / 1000)} kB, over ${MAX_IMAGE_BYTES / 1000} kB`);
  }
  return problems;
};

const runImport = async ({ label, author, service = "WEBSITE_DEV", leads = [] }) => {
  if (!leads.length) fail("No leads in the batch.");
  const invalid = leads.map((l, i) => ({ ref: l.ref || `#${i + 1}`, problems: entryProblems(l) })).filter((x) => x.problems.length);
  if (invalid.length) fail(`Fix these entries first: ${JSON.stringify(invalid)}`);
  if (dryRun) {
    console.log(JSON.stringify({ ok: true, dryRun: true, leads: leads.length, withImage: leads.filter((l) => l.image).length }));
    return;
  }

  const imported = await importLeads({
    rows: leads.map((l) => l.row), sendMode: "MANUAL", service, label, actor: { name: author },
  });

  const report = [];
  for (const [index, entry] of leads.entries()) {
    const result = imported.results.find((r) => r.line === index + 1);
    const line = { ref: entry.ref, company: entry.row.company, outcome: result?.outcome, leadId: result?.leadId || null };
    if (!result?.leadId) {
      report.push({ ...line, reason: result?.reason || "not imported" });
      continue;
    }
    // A company someone already marked do-not-contact keeps that verdict, and
    // gets no fresh draft or image that could tempt a send.
    const kept = (result.warnings || []).some((w) => /kept that way/.test(w));
    if (kept) {
      report.push({ ...line, reason: result.warnings.join(" ") });
      continue;
    }
    const drafted = await importDrafts({
      drafts: [{ leadId: result.leadId, subject: entry.draft.subject, body: entry.draft.body, followUps: entry.draft.followUps }],
      author,
    });
    line.draft = drafted.imported ? "saved" : `rejected: ${drafted.rejected[0]?.reason}`;
    if (entry.image) {
      const data = Buffer.from(entry.image.base64, "base64");
      await prisma.leadAttachment.create({
        data: { leadId: result.leadId, filename: entry.image.filename.slice(0, 120), mimeType: entry.image.mimeType, data, sizeBytes: data.length },
      });
      line.image = `${Math.round(data.length / 1000)} kB`;
    }
    report.push(line);
  }
  console.log(JSON.stringify({
    ok: true, runId: imported.runId, created: imported.created, updated: imported.updated, skipped: imported.skipped,
    drafts: report.filter((r) => r.draft === "saved").length, images: report.filter((r) => r.image).length, report,
  }));
};

const runLaunch = async ({ accountEmail, author, signatureId = null, campaigns = [] }) => {
  const account = await prisma.emailAccount.findUnique({ where: { email: accountEmail } });
  if (!account) fail(`No mailbox ${accountEmail} in LeadSignal.`);
  if (account.status !== "CONNECTED") fail(`Mailbox ${accountEmail} is ${account.status}, not CONNECTED.`);
  if (!campaigns.length) fail("No campaigns to create.");

  const results = [];
  for (const c of campaigns) {
    const leads = await prisma.lead.findMany({
      where: { id: { in: c.leadIds } },
      select: { id: true, emailDrafts: { take: 1, select: { id: true } }, attachments: { take: 1, select: { id: true } } },
    });
    const ready = leads.filter((l) => l.emailDrafts.length && l.attachments.length).map((l) => l.id);
    if (dryRun) {
      results.push({ name: c.name, requested: c.leadIds.length, ready: ready.length });
      continue;
    }
    await prisma.lead.updateMany({ where: { id: { in: ready }, sendMode: "MANUAL" }, data: { sendMode: "AUTO" } });
    const created = await createCampaign({
      name: c.name, leadIds: ready, channels: ["EMAIL"], accountId: account.id, mode: "AUTO",
      dailyLimit: c.dailyLimit, windowStart: c.windowStart ?? 9, windowEnd: c.windowEnd ?? 17,
      tzOffsetMinutes: c.tzOffsetMinutes ?? 0, sendDays: c.sendDays ?? [1, 2, 3, 4, 5],
      startAt: c.startAt ? new Date(c.startAt) : null, signatureId, createdBy: { name: author },
    });
    results.push({ name: c.name, requested: c.leadIds.length, ready: ready.length, ok: created.ok, error: created.error || null,
      campaignId: created.campaign?.id || null, skippedUpfront: created.skippedUpfront ?? null });
  }
  console.log(JSON.stringify({ ok: true, dryRun, account: account.email, results }));
};

const main = async () => {
  if (!["import", "launch"].includes(mode) || !process.argv.includes("--stdin")) {
    fail("Usage: node scripts/import-concept-batch.mjs import|launch --stdin [--dry-run]");
  }
  const input = await readStdin();
  if (mode === "import") await runImport(input);
  else await runLaunch(input);
};

// Run only as a script, so tests can import entryProblems without it reading stdin.
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main()
    .catch((err) => fail(err.message))
    .finally(() => prisma.$disconnect());
}
