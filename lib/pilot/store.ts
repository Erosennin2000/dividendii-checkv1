import "server-only";
import type { StoredSettings } from "./settingsShared";
import type { PilotFeedback, PilotLead, PilotSubmission } from "./types";

export const PILOT_COLLECTION = "pilotSubmissions";
export const LEADS_COLLECTION = "pilotLeads";
export const SETTINGS_COLLECTION = "pilotSettings";
export const SETTINGS_DOC = "main";
export const FEEDBACK_COLLECTION = "pilotFeedback";

export interface PilotStore {
  /** Writes the record and its files together. The record is saved before any email goes out. */
  save(sub: PilotSubmission, files: { path: string; bytes: Uint8Array; contentType: string }[]): Promise<void>;
  update(id: string, patch: Partial<PilotSubmission>): Promise<void>;
  /** Removes the record and every file it points to (the staff "Delete" button; keeps the privacy promise). */
  deleteSubmission(id: string): Promise<void>;
  get(id: string): Promise<PilotSubmission | null>;
  /** Newest first. */
  list(limit?: number): Promise<PilotSubmission[]>;
  /** Removes this person's account (lead) and feedback, matched on email. Used after their last submission is deleted. */
  deletePersonData(email: string): Promise<void>;
  /** How many submissions exist in all. */
  countSubmissions(): Promise<number>;
  /** One person's submissions, newest first. */
  listByEmail(email: string): Promise<PilotSubmission[]>;
  saveFeedback(f: PilotFeedback): Promise<void>;
  /** Newest first. */
  listFeedback(limit?: number): Promise<PilotFeedback[]>;
  readFile(path: string): Promise<Uint8Array>;
  /** Removes one stored file. A file that is already gone counts as removed. */
  deleteFile(path: string): Promise<void>;
  /** Insert or replace a lead (one per email). */
  saveLead(lead: PilotLead): Promise<void>;
  getLead(id: string): Promise<PilotLead | null>;
  /** Newest activity first. */
  listLeads(limit?: number): Promise<PilotLead[]>;
  /** What the admin saved on the settings page, or null if nothing yet. */
  getSettings(): Promise<StoredSettings | null>;
  saveSettings(s: StoredSettings): Promise<void>;
  /** One page of a whole table for the staff backup, oldest first so pages don't shift as new rows arrive. Max 500 a page. */
  exportPage(kind: ExportKind, offset: number, limit: number): Promise<unknown[]>;
}

export type ExportKind = "submissions" | "leads" | "feedback";
export const EXPORT_KINDS: ExportKind[] = ["submissions", "leads", "feedback"];

const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)); // Firestore rejects undefined fields

/** Local dev with no database: lives in the server process, gone on restart. */
export function memoryStore(): PilotStore {
  const g = globalThis as unknown as { __pilotMem?: { subs: Map<string, PilotSubmission>; files: Map<string, Uint8Array>; leads: Map<string, PilotLead> } };
  const mem = (g.__pilotMem ??= { subs: new Map(), files: new Map(), leads: new Map() }) as { subs: Map<string, PilotSubmission>; files: Map<string, Uint8Array>; leads: Map<string, PilotLead>; feedback?: Map<string, PilotFeedback> };
  mem.leads ??= new Map();
  mem.feedback ??= new Map();
  const fb = mem.feedback;
  const gs = globalThis as unknown as { __pilotSettings?: StoredSettings | null };
  return {
    async save(sub, files) {
      mem.subs.set(sub.id, plain(sub));
      for (const f of files) mem.files.set(f.path, f.bytes);
    },
    async update(id, patch) {
      const cur = mem.subs.get(id);
      if (!cur) throw new Error("Submission not found.");
      mem.subs.set(id, plain({ ...cur, ...patch }));
    },
    async deleteSubmission(id) {
      const cur = mem.subs.get(id);
      if (!cur) throw new Error("Submission not found.");
      for (const f of cur.files ?? []) mem.files.delete(f.path);
      mem.subs.delete(id);
    },
    async get(id) { const s = mem.subs.get(id); return s ? plain(s) : null; },
    async countSubmissions() { return mem.subs.size; },
    async deletePersonData(email) {
      const e = email.trim().toLowerCase();
      for (const [k, l] of [...mem.leads]) if (l.email.trim().toLowerCase() === e) mem.leads.delete(k);
      for (const [k, x] of [...fb]) if (x.email.trim().toLowerCase() === e) fb.delete(k);
    },
    async list(limit = 500) {
      return [...mem.subs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit).map(plain);
    },
    async listByEmail(email) {
      const e = email.trim().toLowerCase();
      return [...mem.subs.values()].filter((s) => s.profile.email.trim().toLowerCase() === e).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(plain);
    },
    async saveFeedback(f) { fb.set(f.id, plain(f)); },
    async listFeedback(limit = 500) { return [...fb.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit).map(plain); },
    async exportPage(kind, offset, limit) {
      const rows = kind === "submissions" ? [...mem.subs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        : kind === "leads" ? [...mem.leads.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        : [...fb.values()].sort((a, b) => a.at.localeCompare(b.at));
      return rows.slice(offset, offset + limit).map(plain);
    },
    async readFile(path) {
      const f = mem.files.get(path);
      if (!f) throw new Error("File not found.");
      return f;
    },
    async deleteFile(path) { mem.files.delete(path); },
    async getSettings() { return gs.__pilotSettings ? plain(gs.__pilotSettings) : null; },
    async saveSettings(st) { gs.__pilotSettings = plain(st); },
    async saveLead(lead) { mem.leads.set(lead.id, plain(lead)); },
    async getLead(id) { const l = mem.leads.get(id); return l ? plain(l) : null; },
    async listLeads(limit = 1000) {
      return [...mem.leads.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit).map(plain);
    },
  };
}

/**
 * Supabase Postgres for the records (one jsonb document per submission, with the searchable bits as real columns),
 * Supabase Storage for the PDFs. Tables and bucket are created by supabase/pilot.sql.
 */
export async function supabaseStore(): Promise<PilotStore> {
  const { selectRows, upsertRow, uploadObject, downloadObject, deleteObject, deleteRow, countRows } = await import("./supabase");
  const subRow = (s: PilotSubmission) => ({ id: s.id, ref: s.ref, created_at: s.createdAt, email: s.profile.email, send_status: s.sendStatus, mode: s.mode, data: plain(s) });
  const leadRow = (l: PilotLead) => ({ id: l.id, email: l.email, updated_at: l.updatedAt, data: plain(l) });
  const one = async (id: string) => (await selectRows<{ data: PilotSubmission }>("pilot_submissions", `select=data&id=eq.${encodeURIComponent(id)}&limit=1`))[0]?.data ?? null;
  return {
    async save(sub, files) {
      for (const f of files) await uploadObject(f.path, f.bytes, f.contentType); // files first: a record must never point at a missing PDF
      await upsertRow("pilot_submissions", subRow(sub));
    },
    async update(id, patch) {
      const cur = await one(id);
      if (!cur) throw new Error("Submission not found.");
      await upsertRow("pilot_submissions", subRow({ ...cur, ...patch }));
    },
    async deleteSubmission(id) {
      const cur = await one(id);
      if (!cur) throw new Error("Submission not found.");
      for (const f of cur.files ?? []) await deleteObject(f.path); // files first: if one fails, the record stays so staff can retry
      await deleteRow("pilot_submissions", id);
    },
    get: one,
    countSubmissions: () => countRows("pilot_submissions"),
    async deletePersonData(email) {
      const e = email.trim().toLowerCase();
      // ilike would treat "_" in an address as a wildcard, so fetch the candidates and delete only exact matches, by id.
      for (const table of ["pilot_leads", "pilot_feedback"]) {
        const rows = await selectRows<{ id: string; email: string | null }>(table, `select=id,email&email=ilike.${encodeURIComponent(e.replace(/[%*\\]/g, "_"))}&limit=1000`);
        for (const r of rows) if ((r.email ?? "").trim().toLowerCase() === e) await deleteRow(table, r.id);
      }
    },
    async list(limit = 500) {
      return (await selectRows<{ data: PilotSubmission }>("pilot_submissions", `select=data&order=created_at.desc&limit=${limit}`)).map((r) => r.data);
    },
    async listByEmail(email) {
      const e = encodeURIComponent(email.trim().toLowerCase());
      return (await selectRows<{ data: PilotSubmission }>("pilot_submissions", `select=data&email=eq.${e}&order=created_at.desc&limit=100`)).map((r) => r.data)
        .filter((x) => x.profile.email.trim().toLowerCase() === email.trim().toLowerCase()); // exact match, never a pattern
    },
    async saveFeedback(f) {
      try { await upsertRow("pilot_feedback", { id: f.id, at: f.at, email: f.email, read: !!f.readAt, data: plain(f) }); }
      catch (e) { throw new Error("Couldn't save feedback. In Supabase, open SQL Editor and run supabase/pilot.sql once more to create the feedback table. " + (e instanceof Error ? e.message.slice(0, 120) : "")); }
    },
    async listFeedback(limit = 500) {
      try { return (await selectRows<{ data: PilotFeedback }>("pilot_feedback", `select=data&order=at.desc&limit=${limit}`)).map((r) => r.data); }
      catch (e) { console.error("[pilot] feedback read failed (has supabase/pilot.sql been run again?)", e); return []; }
    },
    readFile: (path) => downloadObject(path),
    deleteFile: (path) => deleteObject(path),
    async getSettings() {
      // If the settings table hasn't been created yet, behave as "nothing saved" so the pilot keeps running on the environment defaults.
      try { return (await selectRows<{ data: StoredSettings }>("pilot_settings", "select=data&id=eq.main&limit=1"))[0]?.data ?? null; } catch (e) { console.error("[pilot] settings read failed (has supabase/pilot.sql been run again?)", e); return null; }
    },
    async saveSettings(st) {
      try { await upsertRow("pilot_settings", { id: "main", updated_at: new Date().toISOString(), data: plain(st) }); }
      catch (e) { throw new Error("Couldn't save settings. In Supabase, open SQL Editor and run supabase/pilot.sql once more to create the settings table. " + (e instanceof Error ? e.message.slice(0, 120) : "")); }
    },
    async exportPage(kind, offset, limit) {
      const [table, order] = kind === "submissions" ? ["pilot_submissions", "created_at.asc,id.asc"] : kind === "leads" ? ["pilot_leads", "updated_at.asc,id.asc"] : ["pilot_feedback", "at.asc,id.asc"];
      return (await selectRows<{ data: unknown }>(table, `select=data&order=${order}&limit=${limit}&offset=${offset}`)).map((r) => r.data);
    },
    async saveLead(lead) { await upsertRow("pilot_leads", leadRow(lead)); },
    async getLead(id) { return (await selectRows<{ data: PilotLead }>("pilot_leads", `select=data&id=eq.${encodeURIComponent(id)}&limit=1`))[0]?.data ?? null; },
    async listLeads(limit = 1000) {
      return (await selectRows<{ data: PilotLead }>("pilot_leads", `select=data&order=updated_at.desc&limit=${limit}`)).map((r) => r.data);
    },
  };
}

/** PILOT_STORE picks it: supabase or memory. With nothing set: Supabase if its keys are there, else memory (test runs only). */
export async function getPilotStore(): Promise<PilotStore> {
  const want = (process.env.PILOT_STORE ?? "").trim().toLowerCase();
  if (want === "supabase" || (!want && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)) return supabaseStore();
  return memoryStore();
}
