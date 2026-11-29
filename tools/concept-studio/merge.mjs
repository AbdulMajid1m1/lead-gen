/**
 * Combines the research files (one per segment) into one list: each lead gets
 * a ref and the concept design for its kind of business, duplicates across
 * segments are dropped, and companies someone on the team already contacted
 * are left out so nobody gets a second approach.
 *
 * Usage: node merge.mjs <leadsDir> <out.json> [--keep <previous.json>]
 *
 * With --keep, every lead already in the previous list keeps its ref (drafts
 * and concept images are filed by ref), and leads from segments that arrived
 * later are numbered after it.
 */
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const keepAt = args.indexOf("--keep");
const keepFile = keepAt >= 0 ? args.splice(keepAt, 2)[1] : null;
const [dir, out] = args;
if (!dir || !out) {
  console.error("Usage: node merge.mjs <leadsDir> <out.json>");
  process.exit(1);
}

// File prefix → which concept design fits that kind of business.
const KIND = { A: "trade", B: "service", C: "export", D: "export", E: "trade" };
// Already approached by Idrees (November 2026); one approach per company.
const ALREADY_CONTACTED = /airtron|babbage|mid ?coast metal|mcoastmetalworks|emima|\bj ?& ?s\b/i;
// The source prints two spellings of the address; a guess would bounce.
const UNSURE_EMAIL = /mahederfoods?@gmail\.com/i;

const norm = (s) => String(s || "").toLowerCase().replace(/\b(pty|ltd|limited|co|company)\b/g, "").replace(/[^a-z0-9]+/g, "");
const seenEmail = new Set();
const seenCompany = new Set();
const merged = [];
const dropped = [];
const lastNo = {};
if (keepFile) {
  for (const lead of JSON.parse(fs.readFileSync(keepFile, "utf8"))) {
    merged.push(lead);
    seenEmail.add(lead.email);
    seenCompany.add(norm(lead.company));
    const [p, n] = lead.ref.split("-");
    lastNo[p] = Math.max(lastNo[p] || 0, Number(n));
  }
}

for (const file of fs.readdirSync(dir).filter((f) => /^[A-E]-.*\.json$/.test(f)).sort()) {
  const prefix = file[0];
  const leads = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  let n = lastNo[prefix] || 0;
  for (const lead of leads) {
    const email = String(lead.email || "").trim().toLowerCase();
    const key = norm(lead.company);
    if (keepFile && seenEmail.has(email) && merged.some((m) => m.email === email && m.segment === file.replace(/\.json$/, ""))) continue;
    if (!email) { dropped.push({ company: lead.company, why: "no email" }); continue; }
    if (UNSURE_EMAIL.test(email)) { dropped.push({ company: lead.company, why: "source prints two different emails" }); continue; }
    if (ALREADY_CONTACTED.test(`${lead.company} ${email} ${lead.contact_name || ""}`)) { dropped.push({ company: lead.company, why: "already contacted by Idrees" }); continue; }
    if (seenEmail.has(email) || seenCompany.has(key)) { dropped.push({ company: lead.company, why: "duplicate" }); continue; }
    seenEmail.add(email);
    seenCompany.add(key);
    n += 1;
    merged.push({ ref: `${prefix}-${String(n).padStart(2, "0")}`, kind: KIND[prefix], segment: file.replace(/\.json$/, ""), ...lead, email });
  }
}

fs.writeFileSync(out, JSON.stringify(merged, null, 2));
const by = (k) => merged.reduce((m, l) => ((m[l[k]] = (m[l[k]] || 0) + 1), m), {});
console.log(JSON.stringify({ leads: merged.length, bySegment: by("segment"), byConfidence: by("confidence"), dropped }));
