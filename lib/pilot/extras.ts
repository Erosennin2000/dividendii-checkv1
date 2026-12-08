/**
 * Optional extra documents (share certificate, change of name, ...) a shareholder can add on the last step.
 * Safe to import in the browser and on the server: no secrets, no server-only code.
 * They are sent to the registrar exactly as uploaded. We never resize or edit them.
 */
export const EXTRA_MAX_FILES = 5;
export const EXTRA_MAX_BYTES = 4 * 1024 * 1024;
export const EXTRA_MAX_TOTAL = 8 * 1024 * 1024;

export const EXTRA_TYPES = [
  { id: "share_certificate", label: "Share certificate" },
  { id: "name_change", label: "Change of name document" },
  { id: "other", label: "Other document" },
] as const;
export type ExtraTypeId = (typeof EXTRA_TYPES)[number]["id"];
export const extraTypeLabel = (id: string) => EXTRA_TYPES.find((t) => t.id === id)?.label ?? null;

export type ExtraKind = { ext: "pdf" | "jpg" | "png"; contentType: "application/pdf" | "image/jpeg" | "image/png" };

/** What the file really is, judged by its first bytes. The name and the type the browser reports are not trusted. */
export function sniffExtra(b: Uint8Array): ExtraKind | null {
  if (b.length > 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return { ext: "pdf", contentType: "application/pdf" };
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg", contentType: "image/jpeg" };
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return { ext: "png", contentType: "image/png" };
  return null;
}

const slug = (s: string, max: number) => s.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/g, "");

/** The attachment name the registrar sees, e.g. Share-certificate-MTN-Nigeria-Communication-DVD-ABC123-1.pdf */
export function extraFilename(label: string, company: string | null, ref: string, n: number, ext: string): string {
  return [slug(label, 40), company ? slug(company, 32) : "", ref, String(n)].filter(Boolean).join("-") + "." + ext;
}

export const mb = (bytes: number) => (bytes / 1048576).toFixed(1);
