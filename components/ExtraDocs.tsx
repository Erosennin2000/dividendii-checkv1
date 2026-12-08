"use client";

import { useRef, useState } from "react";
import { EXTRA_MAX_BYTES, EXTRA_MAX_FILES, EXTRA_MAX_TOTAL, EXTRA_TYPES, mb } from "@/lib/pilot/extras";

export interface ExtraItem {
  key: string;
  file: File;
  docType: string;
  /** "all" = every registrar on this submission. Otherwise the company it is for. Empty = not chosen yet. */
  scope: string;
}

export interface ExtraCompany { company: string; registrar: string }

const okType = (f: File) => /\.(pdf|jpe?g|png)$/i.test(f.name) || /^(application\/pdf|image\/jpeg|image\/png)$/.test(f.type);

/** What still needs fixing before the form can be sent, in plain words. Empty when all is well. */
export function extraProblems(items: ExtraItem[], companies: ExtraCompany[]): string[] {
  const out: string[] = [];
  if (items.some((x) => !x.scope)) out.push("who each extra document is for");
  if (items.some((x) => x.scope && x.scope !== "all" && !companies.some((c) => c.company === x.scope))) out.push("a company for each extra document (you changed your companies)");
  return out;
}

/**
 * Optional documents on the last step. They are sent to the registrars exactly as uploaded: never resized or edited.
 * The files are held in this tab until the form is sent, so a reload or the 30-minute clear removes them.
 */
export function ExtraDocs({ items, onChange, companies }: { items: ExtraItem[]; onChange: (next: ExtraItem[]) => void; companies: ExtraCompany[] }) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const total = items.reduce((a, x) => a + x.file.size, 0);

  function add(list: FileList | null) {
    if (!list?.length) return;
    setError(null);
    const next = [...items];
    let sum = total;
    for (const file of Array.from(list)) {
      if (next.length >= EXTRA_MAX_FILES) { setError(`You can add up to ${EXTRA_MAX_FILES} documents.`); break; }
      if (!okType(file)) { setError(`${file.name}: we can only send PDF, JPG or PNG files.`); continue; }
      if (file.size > EXTRA_MAX_BYTES) { setError(`${file.name} is ${mb(file.size)}MB. The limit is ${mb(EXTRA_MAX_BYTES)}MB for each document. Try scanning it as a PDF, or take the photo again at a lower quality.`); continue; }
      if (sum + file.size > EXTRA_MAX_TOTAL) { setError(`Your documents together can be at most ${mb(EXTRA_MAX_TOTAL)}MB. Remove one or use a smaller file.`); continue; }
      sum += file.size;
      next.push({ key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, file, docType: "share_certificate", scope: companies.length === 1 ? companies[0].company : "" });
    }
    onChange(next);
    if (input.current) input.current.value = "";
  }

  const patch = (key: string, p: Partial<ExtraItem>) => onChange(items.map((x) => (x.key === key ? { ...x, ...p } : x)));

  return (
    <section className="card">
      <h2>Other documents (optional)</h2>
      <p className="tiny">
        Have a share certificate, a change-of-name document or anything else that helps the registrar find your shares? Add it here. <b>We send it to the registrar exactly as you upload it</b>, together with your forms. You can skip this.
      </p>
      <p className="tiny">PDF, JPG or PNG. Up to {mb(EXTRA_MAX_BYTES)}MB each, {EXTRA_MAX_FILES} documents and {mb(EXTRA_MAX_TOTAL)}MB in all.</p>

      {items.map((x) => (
        <div key={x.key} className="card" style={{ padding: 12, marginTop: 10 }}>
          <div className="row-between" style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline" }}>
            <b style={{ overflowWrap: "anywhere" }}>{x.file.name}</b>
            <span className="tiny">{mb(x.file.size)}MB</span>
          </div>
          <div className="field-row" style={{ marginTop: 8 }}>
            <div className="field">
              <label htmlFor={`dt-${x.key}`}>What is it?</label>
              <select id={`dt-${x.key}`} className="input" value={x.docType}
                onChange={(e) => patch(x.key, { docType: e.target.value, ...(e.target.value === "name_change" && !x.scope ? { scope: "all" } : {}) })}>
                {EXTRA_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor={`sc-${x.key}`}>Who is it for?</label>
              <select id={`sc-${x.key}`} className="input" value={x.scope} onChange={(e) => patch(x.key, { scope: e.target.value })}>
                <option value="">Choose…</option>
                <option value="all">All my registrars (for example a change of name)</option>
                {companies.map((c) => <option key={c.company} value={c.company}>Only for: {c.company} ({c.registrar})</option>)}
              </select>
            </div>
          </div>
          <button type="button" className="btn ghost sm" onClick={() => onChange(items.filter((y) => y.key !== x.key))}>Remove</button>
        </div>
      ))}

      {items.length < EXTRA_MAX_FILES && (
        <div style={{ marginTop: 12 }}>
          <input ref={input} type="file" multiple accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" className="visually-hidden" tabIndex={-1} onChange={(e) => add(e.target.files)} />
          <button type="button" className="btn ghost" onClick={() => input.current?.click()}>{items.length ? "Add another document" : "Add a document"}</button>
        </div>
      )}
      {error && <div className="field-error" role="alert" style={{ marginTop: 8 }}>{error}</div>}
      {extraProblems(items, companies).length > 0 && <p className="tiny" style={{ marginTop: 8 }}>Still needed: {extraProblems(items, companies).join(", ")}.</p>}
    </section>
  );
}
