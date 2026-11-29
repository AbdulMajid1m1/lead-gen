import { describe, it, expect, vi, beforeEach } from "vitest";

const upsert = vi.fn(async () => ({}));
const updateMany = vi.fn(async () => ({ count: 1 }));
const findUnique = vi.fn();
vi.mock("../../prismaClient.js", () => ({
  default: { suppressionEntry: { upsert }, contact: { updateMany }, lead: { findUnique } },
}));
vi.mock("../../lib/scoring/scoreEngine.js", () => ({ setStatus: vi.fn(async () => ({})) }));

const { onOptOut } = await import("../../lib/outreach/leadStatus.js");
const written = () => upsert.mock.calls.map(([q]) => `${q.create.kind}:${q.create.value}`);

describe("onOptOut", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findUnique.mockImplementation(async ({ select }) => (select.company
      ? { company: { domains: [{ domain: "kingsleyevans.co.uk" }] } }
      : { status: "CONTACTED" }));
  });

  it("suppresses the address written to, the colleague who answered, and the company's own domain", async () => {
    await onOptOut({ leadId: "l1", channel: "EMAIL", address: "info@kingsleyevans.co.uk", replyFrom: "HolmesA@kingsleyevans.co.uk", verdict: { kind: "UNSUBSCRIBE", phrase: "Unsubscribe" } });
    expect(written()).toEqual(["EMAIL:info@kingsleyevans.co.uk", "EMAIL:holmesa@kingsleyevans.co.uk", "DOMAIN:kingsleyevans.co.uk"]);
  });

  it("never blocks a shared Gmail or ISP domain", async () => {
    findUnique.mockImplementation(async ({ select }) => (select.company
      ? { company: { domains: [{ domain: "jurienautoelectrics.com.au" }] } }
      : { status: "CONTACTED" }));
    await onOptOut({ leadId: "l1", channel: "EMAIL", address: "jurienautoelec@bigpond.com", replyFrom: "jurienautoelec@bigpond.com", verdict: { kind: "UNSUBSCRIBE", phrase: "Unsubscribe" } });
    expect(written()).toEqual(["EMAIL:jurienautoelec@bigpond.com"]);
  });

  it("blocks only the addresses, not the company, on a polite no", async () => {
    await onOptOut({ leadId: "l1", channel: "EMAIL", address: "info@kingsleyevans.co.uk", verdict: { kind: "DECLINE", phrase: "No thank you" } });
    expect(written()).toEqual(["EMAIL:info@kingsleyevans.co.uk"]);
  });
});
