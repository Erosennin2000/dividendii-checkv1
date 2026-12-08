import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { ExtraError, addExtraDocument, dropExtraFiles } from "@/lib/pilot/extraDocs";
import { EXTRA_MAX_BYTES, extraFilename, sniffExtra } from "@/lib/pilot/extras";
import { draftSafeProfile } from "@/lib/pilot/draft";
import type { MailMessage, Mailer } from "@/lib/pilot/mail";
import { resetRateLimit } from "@/lib/pilot/rateLimit";
import { memoryStore } from "@/lib/pilot/store";
import { chasePilot, createPilot, dispatchPilot, resendPilot } from "@/lib/pilot/submit";
import { parsePilotInput, pilotProblems } from "@/lib/pilot/validate";

const photo = "data:image/jpeg;base64," + readFileSync("tests/fixtures/photo.jpg").toString("base64");
const signature = "data:image/png;base64," + readFileSync("tests/fixtures/signature.png").toString("base64");

const raw = (profileOver: Record<string, unknown> = {}) => ({
  profile: {
    surname: "Ogunyemi", firstName: "Adewale", otherNames: "", bvn: "22154874718", bankName: "Guaranty Trust Bank",
    accountNumber: "0123456213", address: "14 Bourdillon Close, Ikoyi", city: "Lagos", state: "Lagos", country: "Nigeria",
    previousAddress: "", chn: "", phone1: "08031234567", phone2: "", email: "adewale@example.com", ...profileOver,
  },
  atPurchase: { address: "22 Awolowo Road, Ikoyi", phone: "", nextOfKinName: "Funke Ogunyemi", nextOfKinRelationship: "Spouse", nextOfKinPhone: "" },
  variants: [],
  holdings: [
    { registrarId: "coronation", company: "MTN Nigeria Communication PLC" },
    { registrarId: "first", company: "CADBURY NIGERIA PLC" },
  ],
  photo, signature, payment: { method: "pay_ahead", acknowledged: true }, consent: true,
});

class FakeMailer implements Mailer {
  sent: MailMessage[] = [];
  async send(m: MailMessage) { this.sent.push(m); return { messageId: `id-${this.sent.length}` }; }
}

// A tiny valid-looking PDF, JPG and PNG: only the first bytes matter to the check.
const pdf = (n = 2000) => { const b = new Uint8Array(n).fill(0x20); b.set(new TextEncoder().encode("%PDF-1.4\n")); return b; };
const jpg = (n = 3000) => { const b = new Uint8Array(n).fill(7); b.set([0xff, 0xd8, 0xff, 0xe0]); return b; };
const png = (n = 3000) => { const b = new Uint8Array(n).fill(9); b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); return b; };

beforeEach(() => {
  Object.assign(process.env, { PILOT_MODE: "test", PILOT_TEST_EMAIL: "tester@example.com", PILOT_ADMIN_EMAIL: "admin@example.com", MAIL_FROM: "Dividendii <dami@dividendii.com>" });
  resetRateLimit();
  delete (globalThis as { __pilotSettings?: unknown }).__pilotSettings;
});

async function fresh() {
  const store = memoryStore(), mailer = new FakeMailer();
  const sub = await createPilot(parsePilotInput(raw()), { store, mailer });
  return { store, mailer, sub };
}

describe("NIN", () => {
  it("is optional, and 11 digits when given", () => {
    expect(pilotProblems(parsePilotInput(raw()) as never)).toEqual([]);
    expect(parsePilotInput(raw({ nin: "40218879034" })).profile.nin).toBe("40218879034");
    expect(parsePilotInput(raw({ nin: "402 188-79034" })).profile.nin).toBe("40218879034");
    expect(() => parsePilotInput(raw({ nin: "4021887" }))).toThrow(/11-digit NIN/);
  });
  it("is kept on the saved record for staff but never printed on a form or put in a registrar email", async () => {
    const store = memoryStore(), mailer = new FakeMailer();
    const sub = await createPilot(parsePilotInput(raw({ nin: "40218879034" })), { store, mailer });
    expect((await store.get(sub.id))!.profile.nin).toBe("40218879034");
    await dispatchPilot(sub.id, { store, mailer });
    for (const m of mailer.sent) { expect(m.text).not.toContain("40218879034"); expect(m.html).not.toContain("40218879034"); }
  });
  it("is not kept in the browser draft, like the BVN", () => {
    expect(draftSafeProfile({ bvn: "1", nin: "2", firstName: "Ada" })).toEqual({ bvn: "", nin: "", firstName: "Ada" });
    expect(draftSafeProfile({ bvn: "1", firstName: "Ada" })).toEqual({ bvn: "", firstName: "Ada" });
  });
});

describe("extra documents", () => {
  it("recognises PDF, JPG and PNG by their first bytes and nothing else", () => {
    expect(sniffExtra(pdf())?.ext).toBe("pdf");
    expect(sniffExtra(jpg())?.ext).toBe("jpg");
    expect(sniffExtra(png())?.ext).toBe("png");
    expect(sniffExtra(new TextEncoder().encode("MZ this is a program"))).toBeNull();
    expect(sniffExtra(new TextEncoder().encode("<html><script>alert(1)</script>"))).toBeNull();
  });

  it("a general document is kept once for every registrar; a specific one only for its own", async () => {
    const { store, sub } = await fresh();
    let s = await addExtraDocument(sub, { docType: "name_change", scope: "all", bytes: pdf() }, store);
    s = await addExtraDocument(s, { docType: "share_certificate", scope: "company", company: "CADBURY NIGERIA PLC", bytes: jpg() }, store);
    const extras = s.files.filter((f) => f.kind === "extra");
    expect(extras.filter((f) => f.registrarId === "coronation").map((f) => f.label)).toEqual(["Change of name document"]);
    expect(extras.filter((f) => f.registrarId === "first").map((f) => f.label).sort()).toEqual(["Change of name document", "Share certificate"]);
    expect((await store.get(sub.id))!.files.filter((f) => f.kind === "extra").length).toBe(3);
  });

  it("goes out unchanged, with the mandate and Power of Attorney, to the right registrar only, and is named in the email", async () => {
    const { store, mailer, sub } = await fresh();
    const cert = jpg(2500); cert[100] = 42;
    let s = await addExtraDocument(sub, { docType: "name_change", scope: "all", bytes: pdf(1800) }, store);
    s = await addExtraDocument(s, { docType: "share_certificate", scope: "company", company: "CADBURY NIGERIA PLC", bytes: cert }, store);
    await dispatchPilot(sub.id, { store, mailer });
    const toCoronation = mailer.sent.find((m) => m.text.includes("Dear Coronation"))!;
    const first = mailer.sent.find((m) => m.text.includes("Dear First"))!;
    expect(toCoronation.attachments!.map((a) => a.contentType)).toEqual(["application/pdf", "application/pdf", "application/pdf"]);
    expect(toCoronation.text).toContain("Change of name document (applies to all the holdings above)");
    expect(toCoronation.text).not.toContain("Share certificate");
    expect(first.attachments!.map((a) => a.contentType)).toEqual(["application/pdf", "application/pdf", "application/pdf", "image/jpeg"]);
    expect(first.text).toContain("Share certificate (for CADBURY NIGERIA PLC)");
    expect(first.html).toContain("Share certificate (for CADBURY NIGERIA PLC)");
    const sentCert = first.attachments!.find((a) => a.contentType === "image/jpeg")!;
    expect(Buffer.from(sentCert.content).equals(Buffer.from(cert))).toBe(true); // byte for byte
    expect(sentCert.filename).toMatch(/^Share-certificate-CADBURY-NIGERIA-PLC-DVD-[A-Z0-9]+-2\.jpg$/);
  });

  it("with no extra documents the registrar emails are exactly as before", async () => {
    const { store, mailer, sub } = await fresh();
    await dispatchPilot(sub.id, { store, mailer });
    const toRegistrars = mailer.sent.filter((x) => x.text.includes("Dear "));
    expect(toRegistrars.length).toBe(2);
    for (const m of toRegistrars) {
      expect(m.attachments!.length).toBe(2); // the mandate and the Power of Attorney, nothing more
      expect(m.text).not.toContain("Additional documents");
      expect(m.text).not.toContain("3. ");
    }
  });

  it("is included again on resend and on a chase", async () => {
    const { store, mailer, sub } = await fresh();
    await addExtraDocument(sub, { docType: "other", scope: "all", bytes: png() }, store);
    await dispatchPilot(sub.id, { store, mailer });
    mailer.sent.length = 0;
    await resendPilot(sub.id, "coronation", { store, mailer, now: () => new Date(Date.now() + 60_000) });
    expect(mailer.sent[0].attachments!.map((a) => a.contentType)).toContain("image/png");
    mailer.sent.length = 0;
    await chasePilot(sub.id, "first", "", { store, mailer });
    expect(mailer.sent[0].attachments!.map((a) => a.contentType)).toContain("image/png");
  });

  it("refuses anything that is not a real PDF, JPG or PNG, however it is named", async () => {
    const { store, sub } = await fresh();
    await expect(addExtraDocument(sub, { docType: "other", scope: "all", bytes: new TextEncoder().encode("MZ definitely not a pdf.exe") }, store)).rejects.toThrow(/PDF, JPG or PNG/);
  });

  it("enforces 4MB a file, 5 files and 8MB in all", async () => {
    const { store, sub } = await fresh();
    await expect(addExtraDocument(sub, { docType: "other", scope: "all", bytes: pdf(EXTRA_MAX_BYTES + 1) }, store)).rejects.toThrow(/limit is 4\.0MB/);
    let s = sub;
    s = await addExtraDocument(s, { docType: "other", scope: "all", bytes: pdf(EXTRA_MAX_BYTES) }, store);
    s = await addExtraDocument(s, { docType: "other", scope: "all", bytes: pdf(EXTRA_MAX_BYTES) }, store);
    await expect(addExtraDocument(s, { docType: "other", scope: "all", bytes: pdf(1000) }, store)).rejects.toThrow(/at most 8\.0MB/);
    const { store: st2, sub: sub2 } = await fresh();
    let t = sub2;
    for (let i = 0; i < 5; i++) t = await addExtraDocument(t, { docType: "other", scope: "all", bytes: pdf(1000) }, st2);
    await expect(addExtraDocument(t, { docType: "other", scope: "all", bytes: pdf(1000) }, st2)).rejects.toThrow(/up to 5/);
  });

  it("needs a real type and a real company", async () => {
    const { store, sub } = await fresh();
    await expect(addExtraDocument(sub, { docType: "passport", scope: "all", bytes: pdf() }, store)).rejects.toThrow(/what kind/);
    await expect(addExtraDocument(sub, { docType: "other", scope: "company", company: "A Company Not On The Form", bytes: pdf() }, store)).rejects.toThrow(/which company/);
    await expect(addExtraDocument(sub, { docType: "other", scope: "everyone", bytes: pdf() }, store)).rejects.toThrow(/who this document is for/);
  });

  it("cannot be added once the forms are sent", async () => {
    const { store, mailer, sub } = await fresh();
    await dispatchPilot(sub.id, { store, mailer });
    const sent = (await store.get(sub.id))!;
    const err = await addExtraDocument(sent, { docType: "other", scope: "all", bytes: pdf() }, store).catch((e) => e);
    expect(err).toBeInstanceOf(ExtraError);
    expect(err.status).toBe(409);
  });

  it("is deleted with the submission, and old copies can be dropped", async () => {
    const { store, sub } = await fresh();
    const s = await addExtraDocument(sub, { docType: "other", scope: "all", bytes: pdf() }, store);
    const paths = s.files.filter((f) => f.kind === "extra").map((f) => f.path);
    await dropExtraFiles(s.files, store);
    for (const p of paths) await expect(store.readFile(p)).rejects.toThrow();
    const s2 = await addExtraDocument(sub, { docType: "other", scope: "all", bytes: pdf() }, store);
    const p2 = s2.files.filter((f) => f.kind === "extra").map((f) => f.path);
    await store.deleteSubmission(sub.id);
    for (const p of p2) await expect(store.readFile(p)).rejects.toThrow();
  });

  it("names attachments safely", () => {
    expect(extraFilename("Share certificate", "A/B <Bank> PLC", "DVD-ABC123", 3, "pdf")).toBe("Share-certificate-A-B-Bank-PLC-DVD-ABC123-3.pdf");
    expect(extraFilename("Other document", null, "DVD-ABC123", 1, "png")).toBe("Other-document-DVD-ABC123-1.png");
  });
});
