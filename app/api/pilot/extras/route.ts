import { NextResponse } from "next/server";
import { ExtraError, addExtraDocument } from "@/lib/pilot/extraDocs";
import { EXTRA_MAX_BYTES } from "@/lib/pilot/extras";
import { tooMany } from "@/lib/pilot/rateLimit";
import { getPilotStore } from "@/lib/pilot/store";
import { verifyToken } from "@/lib/pilot/token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Public, needs the token from the email check. Adds ONE optional document (PDF, JPG or PNG) to a submission that is saved but not yet sent.
 * Sent as multipart form data, one file per request, because Vercel refuses any single request over about 4.5MB.
 * Fields: token, id, docType, scope ("all" or "company"), company (when scope is "company"), file.
 */
export async function POST(req: Request) {
  try {
    const ip = (req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
    if (tooMany(`extras:${ip}`, 60)) return NextResponse.json({ error: "Too many tries from this connection. Try again in an hour." }, { status: 429 });
    if (Number(req.headers.get("content-length") ?? 0) > EXTRA_MAX_BYTES + 200_000) return NextResponse.json({ error: "That file is too big. The limit is 4MB for each document." }, { status: 413 });
    const form = await req.formData().catch(() => null);
    if (!form) return NextResponse.json({ error: "We couldn't read that upload. Try again." }, { status: 400 });
    const who = verifyToken(form.get("token"));
    if (!who) return NextResponse.json({ error: "Please confirm your email again to continue." }, { status: 401 });
    const id = String(form.get("id") ?? "");
    const store = await getPilotStore();
    const sub = id ? await store.get(id) : null;
    if (!sub || sub.leadId !== who.leadId) return NextResponse.json({ error: "Submission not found." }, { status: 404 });
    const file = form.get("file");
    if (!(file instanceof File)) return NextResponse.json({ error: "No file came through. Try again." }, { status: 400 });
    if (file.size > EXTRA_MAX_BYTES) return NextResponse.json({ error: "That file is too big. The limit is 4MB for each document." }, { status: 413 });
    const out = await addExtraDocument(sub, {
      docType: String(form.get("docType") ?? ""), scope: String(form.get("scope") ?? ""), company: String(form.get("company") ?? ""),
      bytes: new Uint8Array(await file.arrayBuffer()),
    }, store);
    return NextResponse.json({ ok: true, documents: new Set(out.files.filter((f) => f.kind === "extra").map((f) => f.upload)).size });
  } catch (e) {
    if (e instanceof ExtraError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("[pilot] extra document failed", e);
    return NextResponse.json({ error: "We couldn't save that document just now. Try again, or send the form without it." }, { status: 500 });
  }
}
