import { NextResponse } from "next/server";
import { AdminError, requirePilotAdmin } from "@/lib/pilot/admin";
import { getPilotStore } from "@/lib/pilot/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Staff only: one of the files that went out, e.g. ?name=mandate-coronation, ?name=authority-first or ?name=extra-1-first. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  try {
    await requirePilotAdmin(req);
    const name = new URL(req.url).searchParams.get("name") ?? "";
    const store = await getPilotStore();
    const sub = await store.get(id);
    const file = sub?.files.find((f) => f.name === name);
    if (!sub || !file) throw new AdminError(404, "That file isn't on this submission.");
    const bytes = await store.readFile(file.path);
    return new NextResponse(Buffer.from(bytes), {
      headers: { "content-type": file.contentType ?? "application/pdf", "content-disposition": `${new URL(req.url).searchParams.get("inline") ? "inline" : "attachment"}; filename="${file.filename}"` },
    });
  } catch (e) {
    if (e instanceof AdminError) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("[pilot] file failed", e);
    return NextResponse.json({ error: "Couldn't load that file." }, { status: 500 });
  }
}
