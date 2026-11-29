import { describe, it, expect, vi } from "vitest";

vi.mock("../../prismaClient.js", () => ({ default: {} }));
const { signatureForRecipient, renderSignatureText } = await import("../../lib/outreach/signature.js");

const sig = {
  fullName: "Zubair Khan", title: "Full-stack developer", website: "deventiatech.com",
  email: "zubair.khan@deventiahq.com", postalAddress: "Office 1, Blue Area, Islamabad, Pakistan",
};

describe("signatureForRecipient", () => {
  it("prints the postal address only where the law asks for it", () => {
    expect(renderSignatureText(signatureForRecipient(sig, "US"))).toContain("Islamabad");
    expect(renderSignatureText(signatureForRecipient(sig, "CA"))).toContain("Islamabad");
    for (const country of ["AU", "NZ", "GB", "SA", "KE", null]) {
      const text = renderSignatureText(signatureForRecipient(sig, country));
      expect(text).not.toContain("Islamabad");
      expect(text).toContain("deventiatech.com");
    }
  });

  it("leaves the stored signature untouched and passes empty ones through", () => {
    signatureForRecipient(sig, "AU");
    expect(sig.postalAddress).toContain("Islamabad");
    expect(signatureForRecipient(null, "US")).toBeNull();
    const noAddress = { ...sig, postalAddress: null };
    expect(signatureForRecipient(noAddress, "AU")).toBe(noAddress);
  });
});
