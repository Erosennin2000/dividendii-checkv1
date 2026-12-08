import "server-only";
import { EXTRA_MAX_BYTES, EXTRA_MAX_FILES, EXTRA_MAX_TOTAL, extraFilename, extraTypeLabel, mb, sniffExtra } from "./extras";
import type { PilotStore } from "./store";
import type { PilotSubmission, StoredFile } from "./types";
import type { PilotRegistrarId } from "./config";

export class ExtraError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export interface ExtraInput {
  docType: string;
  /** "all": every registrar on the submission. "company": only the registrar of `company`. */
  scope: string;
  company?: string;
  bytes: Uint8Array;
}

/** Documents already on a submission, one entry per upload (a general document is stored once per registrar). */
const uploads = (sub: PilotSubmission) => {
  const seen = new Map<number, number>();
  for (const f of sub.files) if (f.kind === "extra" && typeof f.upload === "number" && !seen.has(f.upload)) seen.set(f.upload, f.bytes ?? 0);
  return seen;
};

/**
 * Adds one optional document to a submission that has been saved but not yet paid for or sent.
 * The file is kept exactly as uploaded. One stored copy per registrar it will go to.
 */
export async function addExtraDocument(sub: PilotSubmission, input: ExtraInput, store: PilotStore): Promise<PilotSubmission> {
  if (sub.sendStatus !== "queued" || sub.payment.status !== "awaiting_payment") throw new ExtraError(409, "Your forms have already been sent, so we can't add more documents here. Reply to our confirmation email with them instead.");
  const label = extraTypeLabel(input.docType);
  if (!label) throw new ExtraError(400, "Choose what kind of document this is.");
  if (!input.bytes.length) throw new ExtraError(400, "That file is empty.");
  if (input.bytes.length > EXTRA_MAX_BYTES) throw new ExtraError(413, `That file is ${mb(input.bytes.length)}MB. The limit is ${mb(EXTRA_MAX_BYTES)}MB for each document.`);
  const kind = sniffExtra(input.bytes);
  if (!kind) throw new ExtraError(400, "We can only send PDF, JPG or PNG files.");

  const have = uploads(sub);
  if (have.size >= EXTRA_MAX_FILES) throw new ExtraError(400, `You can add up to ${EXTRA_MAX_FILES} documents.`);
  const used = [...have.values()].reduce((a, b) => a + b, 0);
  if (used + input.bytes.length > EXTRA_MAX_TOTAL) throw new ExtraError(413, `Your documents together can be at most ${mb(EXTRA_MAX_TOTAL)}MB, so the registrar's mailbox accepts the email. Remove one or use a smaller file.`);

  let targets: PilotRegistrarId[];
  let forCompany: string | null = null;
  if (input.scope === "company") {
    const h = sub.holdings.find((x) => x.company === input.company);
    if (!h) throw new ExtraError(400, "Choose which company this document is for.");
    targets = [h.registrarId];
    forCompany = h.company;
  } else if (input.scope === "all") {
    targets = [...new Set(sub.holdings.map((h) => h.registrarId))];
  } else throw new ExtraError(400, "Choose who this document is for.");

  const n = Math.max(0, ...have.keys()) + 1;
  const filename = extraFilename(label, forCompany, sub.ref, n, kind.ext);
  const files: StoredFile[] = targets.map((rid) => ({
    name: `extra-${n}-${rid}`, registrarId: rid, kind: "extra" as const,
    path: `pilot-submissions/${sub.id}/extra-${n}-${rid}-${filename}`, filename,
    contentType: kind.contentType, label, forCompany, upload: n, bytes: input.bytes.length,
  }));
  const next: PilotSubmission = { ...sub, files: [...sub.files, ...files] };
  await store.save(next, files.map((f) => ({ path: f.path, bytes: input.bytes, contentType: kind.contentType })));
  return next;
}

/** Best effort: removes the stored copies of extra documents from an earlier attempt that has been replaced. */
export async function dropExtraFiles(files: StoredFile[], store: PilotStore): Promise<void> {
  for (const f of files) if (f.kind === "extra") { try { await store.deleteFile(f.path); } catch (e) { console.error("[pilot] couldn't remove an old extra file", f.path, e); } }
}
