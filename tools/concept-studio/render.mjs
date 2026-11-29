/**
 * Renders an independent website concept for each lead: a desktop homepage
 * and a phone screen built around the enquiry that business actually gets.
 * Everything on the image comes from the lead's own record (name, services,
 * region), so the business sees itself, spelled right. The caption says it is
 * an illustrative concept, not a live site.
 *
 * Usage: node render.mjs <leads.json> <outDir> [--heroes <dir>]
 *   leads.json: [{ ref, kind: "trade"|"service"|"export", company, category,
 *                  country, city_region, services: [], concept_angle }]
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const clip = (s, n) => {
  const t = String(s || "").replace(/\s*\(.*?\)\s*/g, " ").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).replace(/[\s,;-]+\S*$/, "")}…` : t;
};
const sentence = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const brandName = (company) => company.replace(/\s*\([^)]*\)/g, " ").replace(/\b(Pty\.?|Ltd\.?|Limited|PLC|Co\.|Company|T Ltd)(?=\s|$)/gi, "").replace(/\s+/g, " ").trim();
// What an exporter sells, short enough for a headline and never cut mid-word:
// "cashew kernels in 15 grades (about 45 t a month)" -> "cashew kernels".
const productNoun = (lead) => {
  if (/tea/i.test(lead.category)) return "tea";
  if (/coffee/i.test(lead.category)) return "green coffee";
  const first = String(lead.services[0] || lead.category).replace(/\s*\([^)]*\)/g, "").split(/\s+(?:in|for|from|with|to)\s+|[,;:]/)[0].trim().toLowerCase();
  const words = first.split(/\s+/);
  while (words.join(" ").length > 28 || /^(and|or|&)$/.test(words[0])) words.shift();
  return words.join(" ");
};
// A trade's headline names its main work in full or not at all: the first
// service if it fits, else the business category, else the service cut at a
// natural break. Never an ellipsis in a headline.
const tidy = (t) => String(t || "").replace(/\s*\([^)]*\)/g, "").replace(/\s+([,;])/g, "$1").replace(/\s+/g, " ").trim();
const firstPart = (t) => t.split(/\s+(?:including|for|with)\s+|[,;:]/)[0].trim();
const tradeHeadline = (lead) => {
  const svc = tidy(lead.services[0]), cat = tidy(lead.category);
  const fits = (t) => t && t.length <= 44 && t.split(" ").length >= 2;
  return [svc, cat, firstPart(cat), firstPart(svc)].find(fits) || cat || svc;
};
// Card titles get two lines; a long list is cut at its last comma, not mid-word.
const cardTitle = (s) => {
  const t = tidy(s);
  if (t.length <= 52) return t;
  const cut = t.slice(0, 52).lastIndexOf(",");
  return cut > 15 ? t.slice(0, cut) : clip(t, 52);
};
// Hero photos (generated without text) live in a folder as hero-<ref>-<keyword>.jpg.
// A lead gets the photo named for its own ref, else one whose keyword appears in
// what it sells, else the plain gradient.
let HEROES = [];
export const loadHeroes = (dir) => {
  HEROES = dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^hero-.+\.jpe?g$/i.test(f)).map((f) => {
    const [, ref, keyword] = f.replace(/\.jpe?g$/i, "").match(/^hero-([A-Z]-\d+)-(.+)$/) || [];
    return { file: path.join(dir, f), ref, keyword };
  }) : [];
};
const heroFor = (lead) => {
  const own = HEROES.find((h) => h.ref === lead.ref);
  if (own) return own.file;
  // Match the product the headline names, so the photo never shows something else.
  const sells = lead.kind === "export" ? productNoun(lead) : "";
  return HEROES.find((h) => h.keyword && sells.includes(h.keyword))?.file || null;
};
const DEMONYM = { Tanzania: "Tanzanian", Uganda: "Ugandan", Kenya: "Kenyan", Ethiopia: "Ethiopian", Rwanda: "Rwandan", Burundi: "Burundian" };
const place = (lead) => (lead.kind === "export" ? lead.country : String(lead.city_region || lead.country).split(",")[0].trim());

const domainOf = (lead) => {
  try { return lead.website ? new URL(lead.website.startsWith("http") ? lead.website : `https://${lead.website}`).hostname.replace(/^www\./, "") : null; } catch { return null; }
};

const PALETTES = {
  trade: [["#0f1b2d", "#f26b1d"], ["#141414", "#f2a71b"], ["#10233a", "#2bb673"]],
  service: [["#0d2233", "#18a7c9"], ["#1a1f2b", "#4f8cff"], ["#0f2a24", "#21c39b"]],
  export: [["#2b1a10", "#c8893b"], ["#16261a", "#8fbf4a"], ["#2a1f14", "#d9a441"]],
};

const ICONS = {
  tool: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.2L3 17.8 6.2 21l6.3-6.3a4 4 0 0 0 5.2-5.4l-2.6 2.6-2.4-.6-.6-2.4z"/>',
  bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
  truck: '<path d="M3 6h11v9H3zM14 9h4l3 3v3h-7z"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/>',
  leaf: '<path d="M5 19c0-8 6-14 15-14 0 9-6 15-14 15"/><path d="M5 19 13 11"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
  box: '<path d="M3 7l9-4 9 4v10l-9 4-9-4z"/><path d="M3 7l9 4 9-4M12 11v10"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
};
const icon = (name, color) => `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;

/** The fields of the one form this business most needs, chosen from what it does. */
const formFor = (lead) => {
  // The category decides; services only when the category is generic. An auto
  // electrician who also wires boats still gets a call-out form, not a boat one.
  const category = String(lead.category || "").toLowerCase();
  const generic = !/hire|boat|marine|slip|weld|fabric|metal|steel|boilermak|mower|small engine|chainsaw|electric|mechanic|diesel/.test(category);
  const text = generic ? `${category} ${lead.services.join(" ")} ${lead.concept_angle}`.toLowerCase() : category;
  if (lead.kind === "export") {
    const gradeHint = /coffee/i.test(lead.category) ? "e.g. Arabica AA, AB, PB" : /tea/i.test(lead.category) ? "e.g. BP1, PF1, PD" : `e.g. ${productNoun(lead)}`;
    return { title: "Request samples & quote", button: "Send request", fields: [
      ["Product / grade", gradeHint], ["Quantity", "e.g. 2 containers (38 t)"],
      ["Incoterm", "FOB · CIF · CFR"], ["Destination port", "e.g. Hamburg"], ["Company & email", ""] ] };
  }
  if (lead.kind === "service") {
    return { title: "Book a service", button: "Send service request", fields: [
      ["Fleet / vehicle no.", "e.g. Bus 214"], ["Unit / model", "Unit make & model"],
      ["Location", "Depot or roadside address"], ["What's wrong?", "Describe the fault"], ["Photos", "Add fault photos"] ] };
  }
  if (/hire/.test(text)) {
    return { title: "Check availability", button: "Request a quote", fields: [
      ["Machine", clip(lead.services[0], 26) || "Excavator, loader…"], ["Dates", "From – to"],
      ["Site location", "Suburb or property"], ["Dry or wet hire", "With or without operator"], ["Notes", ""] ] };
  }
  if (/boat|marine|slip/.test(text)) {
    return { title: "Book your boat in", button: "Send request", fields: [
      ["Boat make & length", "e.g. 6.2 m Quintrex"], ["Engine", "Outboard / inboard"],
      ["Where is it?", "Marina, ramp or home"], ["What does it need?", "Service, repair, slipway"], ["Photos", "Add photos"] ] };
  }
  if (/weld|fabric|metal|steel|boilermak/.test(text)) {
    return { title: "Tell us about the job", button: "Send enquiry", fields: [
      ["Job type", "Breakdown repair · Fabrication"], ["Location", "Site or suburb"],
      ["Material", "Steel, stainless, aluminium"], ["Size / dimensions", "Rough measurements"], ["Photos", "Add photos or drawings"] ] };
  }
  if (/mower|small engine|chainsaw/.test(text)) {
    return { title: "Book a repair", button: "Send request", fields: [
      ["Machine", "Mower, chainsaw, brushcutter"], ["Make & model", "e.g. Honda HRU19"],
      ["What's wrong?", "Won't start, runs rough…"], ["Pick-up or drop-off", "Choose one"], ["Photos", "Add photos"] ] };
  }
  return { title: "Request a call-out", button: "Send request", fields: [
    ["Vehicle / machine", "Make & model"], ["Location", "Suburb or property"],
    ["What's happening?", "Describe the fault"], ["When", "Today · this week"], ["Photos", "Add photos"] ] };
};

const dashboardRows = (lead) => (lead.kind === "export"
  ? (/coffee|tea/i.test(lead.category)
    ? [["Roaster · Hamburg", "Samples sent", "#c8893b"], ["Importer · Seattle", "Quote requested", "#4f8cff"], ["Trader · Dubai", "New enquiry", "#21c39b"], ["Roaster · Tokyo", "Contract draft", "#8fbf4a"]]
    : [["Importer · Rotterdam", "Samples sent", "#c8893b"], ["Wholesaler · Dubai", "Quote requested", "#4f8cff"], ["Processor · Mumbai", "New enquiry", "#21c39b"], ["Buyer · Shanghai", "Contract draft", "#8fbf4a"]])
  : [["Bus 214 · Depot A", "Booked Tue", "#4f8cff"], ["Coach 31 · Roadside", "Urgent", "#f26b1d"], ["Truck 7 · Yard", "Quote sent", "#21c39b"], ["Bus 118 · Depot B", "Done", "#8a94a6"]]);

const withServices = (lead) => ({ ...lead, services: lead.services?.length ? lead.services : [lead.category] });

const cardTitles = (lead) => {
  const services = lead.services.slice(0, 3).map((s) => sentence(cardTitle(s)));
  const FILLERS = { export: ["Samples on request", "Export documentation", "Quality & grading"], trade: ["Fast quotes", "Local & reliable", "Clear pricing"], service: ["Scheduled servicing", "Breakdown support", "Parts & repairs"] };
  for (const f of FILLERS[lead.kind]) if (services.length < 3 && !services.includes(f)) services.push(f);
  return services;
};
const headlineFor = (lead) => (lead.kind === "export"
  ? `${DEMONYM[place(lead)] || place(lead)} ${productNoun(lead)}, straight from origin.`
  : lead.kind === "service" ? "Service requests, sorted." : `${sentence(tradeHeadline(lead))}.`);

/**
 * Exactly what the image shows, in words, so the email describes the picture
 * the reader is looking at and nothing that is not on it.
 */
export const conceptSpec = (raw) => {
  const lead = withServices(raw);
  const form = formFor(lead);
  const board = lead.kind !== "trade";
  return {
    homepage_headline: headlineFor(lead),
    homepage_cards: cardTitles(lead).slice(0, board ? 2 : 3),
    phone_form_title: form.title,
    phone_form_fields: form.fields.map(([label]) => label),
    sample_dashboard: board ? (lead.kind === "export" ? "Buyer enquiries list with statuses (sample data)" : "Service requests list with statuses (sample data)") : null,
  };
};

const html = (lead) => {
  const [dark, accent] = PALETTES[lead.kind][hash(lead.company) % 3];
  const brand = brandName(lead.company);
  const where = place(lead);
  const services = cardTitles(lead);
  const headline = headlineFor(lead);
  const heroFile = heroFor(lead);
  const photo = heroFile ? fs.readFileSync(heroFile).toString("base64") : null;
  const sub = lead.kind === "export"
    ? "Browse grades, request samples and get a quote in one place."
    : lead.kind === "service" ? `${sentence(clip(String(lead.category).split(/[/(]/)[0], 44))} in ${where}. Send the details once, get booked faster.`
    : `Serving ${where} and surrounds. Send your job details and photos in under a minute.`;
  const cta = lead.kind === "export" ? ["View catalogue", "Request samples"] : lead.kind === "service" ? ["Book a service", "Our work"] : ["Request a job", "Call us"];
  const icons = lead.kind === "export" ? ["leaf", "globe", "box"] : lead.kind === "service" ? ["gear", "truck", "tool"] : ["tool", "bolt", "truck"];
  const form = formFor(lead);
  const showBoard = lead.kind !== "trade";
  const nameSize = brand.length > 26 ? 15 : 18;

  return `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{width:1600px;height:1000px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;background:linear-gradient(135deg,#eef1f5,#dfe5ec);position:relative;overflow:hidden;color:#1d2433}
.desk{position:absolute;left:60px;top:70px;width:1100px;height:780px;background:#fff;border-radius:14px;box-shadow:0 30px 70px rgba(16,24,40,.25);overflow:hidden}
.bar{height:38px;background:#e9edf2;display:flex;align-items:center;padding:0 16px;gap:8px}
.dot{width:11px;height:11px;border-radius:50%;background:#c9d1db}
.url{margin-left:16px;flex:1;height:22px;border-radius:6px;background:#fff;font-size:11px;color:#8a94a6;display:flex;align-items:center;padding-left:10px}
.nav{display:flex;align-items:center;justify-content:space-between;padding:18px 40px;background:${dark};color:#fff}
.logo{font-weight:800;font-size:${nameSize}px;letter-spacing:.2px;display:flex;align-items:center;gap:10px}
.mark{width:28px;height:28px;border-radius:7px;background:${accent};display:flex;align-items:center;justify-content:center}
.links{display:flex;gap:26px;font-size:13px;opacity:.85}
.navcta{background:${accent};color:#fff;font-size:12px;font-weight:700;padding:8px 14px;border-radius:7px}
.hero{height:340px;background:${photo ? `linear-gradient(90deg,${dark} 0%,${dark}f2 34%,${dark}99 52%,${dark}00 78%),url(data:image/jpeg;base64,${photo}) right center/cover no-repeat,${dark}` : `radial-gradient(circle at 78% 40%,${accent}55,transparent 45%),linear-gradient(120deg,${dark} 0%,${dark}ee 55%,${accent}66 100%)`};color:#fff;padding:54px 40px;position:relative;overflow:hidden}
.hero h1{font-size:44px;line-height:1.08;max-width:620px;font-weight:800;letter-spacing:-.5px}
.hero p{margin-top:16px;font-size:16px;max-width:520px;opacity:.88;line-height:1.45}
.btns{margin-top:26px;display:flex;gap:12px}
.b1{background:${accent};padding:12px 20px;border-radius:8px;font-weight:700;font-size:14px}
.b2{border:1.5px solid rgba(255,255,255,.6);padding:11px 20px;border-radius:8px;font-weight:600;font-size:14px}
.ghost{position:absolute;right:50px;top:40px;opacity:.16}
.cards{display:flex;gap:18px;padding:30px 40px}
.card{flex:1;border:1px solid #e3e8ef;border-radius:12px;padding:20px;min-height:150px}
.card .ic{width:42px;height:42px;border-radius:10px;background:${accent}22;display:flex;align-items:center;justify-content:center;margin-bottom:14px}
.card h3{font-size:16px;line-height:1.25}
.card p{font-size:12.5px;color:#5b6577;margin-top:8px;line-height:1.45}
.strip{display:flex;justify-content:space-between;padding:0 40px;font-size:12px;color:#5b6577}
.board{flex:1.15;background:#fff;border:1px solid #e3e8ef;border-radius:12px;padding:14px 16px;box-shadow:0 10px 24px rgba(16,24,40,.08)}
.board h4{font-size:13px;margin-bottom:8px;display:flex;justify-content:space-between}
.row{display:flex;justify-content:space-between;align-items:center;font-size:12px;padding:6px 0;border-top:1px solid #f0f2f5}
.pill{font-size:10.5px;font-weight:700;padding:3px 8px;border-radius:999px;color:#fff}
.phone{position:absolute;right:70px;top:110px;width:330px;height:690px;background:#111;border-radius:44px;padding:12px;box-shadow:0 30px 70px rgba(16,24,40,.35)}
.screen{width:100%;height:100%;background:#fff;border-radius:34px;overflow:hidden}
.ptop{background:${dark};color:#fff;padding:34px 20px 18px}
.ptop .logo{font-size:15px}
.ptop h2{margin-top:16px;font-size:21px;line-height:1.2}
.ptop p{font-size:11.5px;opacity:.8;margin-top:6px}
.fields{padding:16px 18px}
.f{margin-bottom:11px}
.f label{display:block;font-size:11px;font-weight:700;color:#3b4456;margin-bottom:4px}
.f div{height:36px;border:1px solid #d7dde6;border-radius:9px;font-size:11.5px;color:#9aa3b2;display:flex;align-items:center;padding:0 10px}
.f.ph div{height:56px;border-style:dashed;justify-content:center}
.send{margin:6px 18px 0;background:${accent};color:#fff;text-align:center;padding:13px;border-radius:10px;font-weight:700;font-size:14px}
.cap{position:absolute;left:60px;bottom:40px;font-size:15px;color:#4a5466}
.cap b{color:#1d2433}
</style></head><body>
<div class="desk">
  <div class="bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="url">${esc(domainOf(lead) || `${brand.toLowerCase().replace(/[^a-z0-9]+/g, "")}.com`)} · concept</span></div>
  <div class="nav"><div class="logo"><span class="mark">${icon(icons[0], "#fff")}</span>${esc(brand)}</div>
    <div class="links"><span>${lead.kind === "export" ? "Catalogue" : "Services"}</span><span>${lead.kind === "export" ? "Origins" : "Our work"}</span><span>About</span><span>Contact</span></div>
    <div class="navcta">${esc(cta[0])}</div></div>
  <div class="hero">${photo ? "" : `<div class="ghost">${icon(icons[0], "#fff").replace('width="22" height="22"', 'width="300" height="300"')}</div>`}
    <h1>${esc(headline)}</h1><p>${esc(sub)}</p>
    <div class="btns"><span class="b1">${esc(cta[0])}</span><span class="b2">${esc(cta[1])}</span></div></div>
  <div class="cards">${services.slice(0, showBoard ? 2 : 3).map((s, i) => `<div class="card"><div class="ic">${icon(icons[i], accent)}</div><h3>${esc(s)}</h3><p>${esc(lead.kind === "export" ? "Specs, lot details and availability, with samples on request." : "Clear details, quick quotes and photos of the job before we arrive.")}</p></div>`).join("")}${showBoard ? `<div class="board"><h4><span>${lead.kind === "export" ? "Buyer enquiries" : "Service requests"}</span><span style="color:#9aa3b2;font-weight:500">sample data</span></h4>${dashboardRows(lead).map(([a, b, c]) => `<div class="row"><span>${esc(a)}</span><span class="pill" style="background:${c}">${esc(b)}</span></div>`).join("")}</div>` : ""}</div>
  <div class="strip"><span>${esc(where)}${lead.kind === "export" ? " · Export worldwide" : " · Local service"}</span><span>Enquiries answered same day</span></div>
</div>
<div class="phone"><div class="screen">
  <div class="ptop"><div class="logo"><span class="mark" style="width:24px;height:24px">${icon(icons[0], "#fff")}</span>${esc(brand.length > 22 ? `${brand.slice(0, 21)}…` : brand)}</div><h2>${esc(form.title)}</h2><p>${esc(lead.kind === "export" ? "We reply with availability and pricing." : "We'll get back to you quickly.")}</p></div>
  <div class="fields">${form.fields.map(([l, p]) => `<div class="f${/photo/i.test(l) ? " ph" : ""}"><label>${esc(l)}</label><div>${esc(p)}</div></div>`).join("")}</div>
  <div class="send">${esc(form.button)}</div>
</div></div>
<div class="cap"><b>Independent website concept for ${esc(brand)}</b> · illustrative design and sample data, not a live site</div>
</body></html>`;
};

const main = async () => {
  const args = process.argv.slice(2);
  const at = args.indexOf("--heroes");
  if (at >= 0) loadHeroes(args.splice(at, 2)[1]);
  const [input, outDir] = args;
  if (!input || !outDir) {
    console.error("Usage: node render.mjs <leads.json> <outDir>");
    process.exit(1);
  }
  const leads = JSON.parse(fs.readFileSync(input, "utf8"));
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  const results = [];
  for (const lead of leads) {
    await page.setContent(html(withServices(lead)), { waitUntil: "load" });
    const file = path.join(outDir, `${lead.ref}.jpg`);
    await page.screenshot({ path: file, type: "jpeg", quality: 82 });
    results.push({ ref: lead.ref, file, kb: Math.round(fs.statSync(file).size / 1000) });
  }
  await browser.close();
  console.log(JSON.stringify(results));
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
