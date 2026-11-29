import { describe, it, expect, vi } from "vitest";

// The autopilot's lead query is the thing under test, so Prisma only records it.
const findMany = vi.fn(async () => []);
vi.mock("../../prismaClient.js", () => ({ default: { lead: { findMany } } }));

const { toMailAttachments } = await import("../../lib/outreach/mailer.js");
const { eligibleLeads, LANES } = await import("../../lib/outreach/autopilot.js");
const { entryProblems } = await import("../../scripts/import-concept-batch.mjs");

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64");
const entry = (over = {}) => ({
  ref: "A-01",
  row: { company: "Mid Coast Metal Works", email: "hello@example.com" },
  draft: { subject: "A website concept for Mid Coast Metal Works", body: "Hi Jack" },
  image: { filename: "concept.jpg", mimeType: "image/jpeg", base64: JPEG },
  ...over,
});

describe("toMailAttachments", () => {
  it("hands nodemailer the stored bytes with their name and type", () => {
    const [a] = toMailAttachments([{ filename: "concept.jpg", mimeType: "image/jpeg", data: Uint8Array.from([1, 2, 3]) }]);
    expect(a.filename).toBe("concept.jpg");
    expect(a.contentType).toBe("image/jpeg");
    expect(Buffer.isBuffer(a.content)).toBe(true);
    expect([...a.content]).toEqual([1, 2, 3]);
  });

  it("is empty when the lead has no concept", () => {
    expect(toMailAttachments([])).toEqual([]);
  });
});

describe("entryProblems", () => {
  it("accepts a complete entry", () => {
    expect(entryProblems(entry())).toEqual([]);
  });

  it("names what is missing before anything is written", () => {
    expect(entryProblems(entry({ row: { company: "X" }, draft: { subject: "s" } }))).toEqual(["no email", "no draft"]);
  });

  it("refuses an image that is not a JPEG or PNG, or is too big to email", () => {
    expect(entryProblems(entry({ image: { filename: "c.gif", mimeType: "image/gif", base64: JPEG } }))).toContain("image type image/gif");
    const big = Buffer.alloc(1_600_000).toString("base64");
    expect(entryProblems(entry({ image: { filename: "c.jpg", mimeType: "image/jpeg", base64: big } }))[0]).toMatch(/over 1500 kB/);
  });
});

describe("eligibleLeads", () => {
  it("leaves alone a lead someone queued in another live campaign", async () => {
    await eligibleLeads({ lane: LANES[0], settings: { channels: ["EMAIL"] } });
    const { where } = findMany.mock.calls[0][0];
    expect(where.campaignRecipients).toEqual({ none: { campaign: { status: { in: ["SCHEDULED", "RUNNING", "PAUSED"] } } } });
    expect(where.sendMode).toBe("AUTO");
  });
});
