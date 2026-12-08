"use client";

import { useEffect, useMemo, useState } from "react";
import { withBase } from "@/lib/base";
import { nairaExact } from "@/lib/site";
import { CompanyPicker } from "@/components/CompanyPicker";
import { CompanySearch } from "@/components/CompanySearch";
import { LabelWithWhy, StepNote, Why } from "@/components/Why";
import { Check, SelectField, TextField } from "@/components/Field";
import { FileDrop } from "@/components/FileDrop";
import { ExtraDocs, extraProblems, type ExtraItem } from "@/components/ExtraDocs";
import { SignaturePad } from "@/components/SignaturePad";
import { PhotoIcon, PlusIcon, XIcon } from "@/components/icons";
import { BANK_GROUPS, OTHER_BANK, ALL_BANKS } from "@/lib/pilot/banks";
import { naira, successFeeParts } from "@/lib/domain/fees";
import { emptyProfile } from "@/lib/forms/registry";
import type { FormProfile } from "@/lib/forms/types";
import { resizeImage } from "@/lib/image";
import { DRAFT_TTL_MS, draftExpired, draftSafeProfile } from "@/lib/pilot/draft";
import { DEBIT_RATE, PAY_AHEAD_PER_COMPANY, PILOT_COMPANIES, PILOT_REGISTRARS, companiesFor, type PilotCompany, type PilotRegistrarId } from "@/lib/pilot/config";
import type { PaymentMethod, PilotInput } from "@/lib/pilot/types";
import { MAX_VARIANTS, pilotProblemsByStep, type PilotStep } from "@/lib/pilot/validate";
import { SITE } from "@/lib/site";
import { errorMessage } from "@/lib/util";

type Held = { registrarId: PilotRegistrarId; company: string };
const DRAFT_KEY = "dividendii-check-draft";
const DRAFT_SEEN_KEY = "dividendii-check-draft-seen"; // when the person last did anything on this form
const DRAFT_NOTE_KEY = "dividendii-check-draft-note"; // shown once after the details were cleared
const wipeDraft = () => { try { sessionStorage.removeItem(DRAFT_KEY); sessionStorage.removeItem(DRAFT_SEEN_KEY); } catch { /* ignore */ } };
interface Draft { v: 1; step: PilotStep; profile: FormProfile; variants: string[]; held: Held[]; at: typeof emptyAt; regName: string; lead: { id: string; demo: boolean } | null; token: string | null; bankOther: boolean }
interface Result {
  id: string; ref: string; sendStatus: "queued" | "sending" | "sent" | "partial" | "failed"; mode: "test" | "live";
  registrars: string[]; companyCount: number; byHand: string[]; payment: { method: PaymentMethod; amountDue: number };
  /** Set when online payment could not start: the forms are saved and we email a pay link. */
  payLater?: boolean;
}

const STEPS = ["You", "Your companies", "Your details", "Sign and send"] as const;
const emptyAt = { address: "", phone: "", nextOfKinName: "", nextOfKinRelationship: "", nextOfKinPhone: "" };

async function post<T>(url: string, body: unknown, timeoutMs?: number): Promise<T> {
  // A slow service must never trap the customer: with a time limit, we give up and the caller carries on.
  const ctl = timeoutMs ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  let res: Response;
  try { res = await fetch(withBase(url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl?.signal }); }
  finally { if (timer) clearTimeout(timer); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error ?? `That didn't work (${res.status}).`);
  return data as T;
}

interface PublicCfg { open: boolean; mode: "test" | "live"; registrars: { id: string; name: string }[]; payAheadPerCompany: number; debitRatePercent: number; payOnline?: boolean; payMode?: "off" | "test" | "live"; bankCheck?: boolean }
/** Used until the server answers, and if it can't: every registrar on, the standard prices. */
const DEFAULT_CFG: PublicCfg = { open: true, mode: "test", registrars: PILOT_REGISTRARS.map((r) => ({ id: r.id, name: r.name })), payAheadPerCompany: PAY_AHEAD_PER_COMPANY, debitRatePercent: DEBIT_RATE * 100 };

export default function PilotPage() {
  const [cfg, setCfg] = useState<PublicCfg>(DEFAULT_CFG);
  useEffect(() => { fetch(withBase("/api/pilot/config"), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((c) => { if (c) setCfg(c as PublicCfg); }).catch(() => { /* keep the defaults */ }); }, []);
  const rate = cfg.debitRatePercent;
  const perCompany = cfg.payAheadPerCompany;
  const [step, setStep] = useState<PilotStep>(1);
  // Step 1
  const [profile, setProfile] = useState<FormProfile>(emptyProfile());
  const [variants, setVariants] = useState<string[]>([]);
  const [pending, setPending] = useState("");
  const [lead, setLead] = useState<{ id: string; demo: boolean } | null>(null);
  const [code, setCode] = useState("");
  const [token, setToken] = useState<string | null>(null);
  // "The bank shows this account as ..." (free Monnify lookup). Only a clear "no such account" stops step 3; a name mismatch or a failed lookup never does.
  const [acctCheck, setAcctCheck] = useState<{ status: "found" | "not_found" | "unconfirmed" | "unavailable"; name: string | null; key: string } | null>(null);
  // Step 2
  const [regName, setRegName] = useState("");
  const [held, setHeld] = useState<Held[]>([]);
  // Step 3
  const [at, setAt] = useState(emptyAt);
  // Step 4
  const [photo, setPhoto] = useState<string | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  // Optional extra documents. Held in this tab only, sent unchanged to the registrars.
  const [extras, setExtras] = useState<ExtraItem[]>([]);
  const method: PaymentMethod = "pay_ahead";
  const [payAck, setPayAck] = useState(false);
  const [consent, setConsent] = useState(false);
  const [website, setWebsite] = useState(""); // honeypot
  // Shared
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);

  // Typed answers survive Back, Forward, a reload and a return from the payment page. They live in this tab only (sessionStorage), and never include the photo, signature or the ticks for consent. The draft is wiped as soon as the forms are saved.
  const [ready, setReady] = useState(false);
  const [bankOther, setBankOther] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // Clearing = wipe the tab's saved draft, then reload. A reload resets every field, the photo, the signature and the ticks in one go.
  const startAgain = (message: string) => { wipeDraft(); try { sessionStorage.setItem(DRAFT_NOTE_KEY, message); } catch { /* ignore */ } window.location.reload(); };
  // 30 minutes without a key press, tap or scroll: clear everything. Returning from the payment page is well inside that.
  useEffect(() => {
    let last = Date.now();
    let stamped = 0;
    const touch = () => {
      last = Date.now();
      if (last - stamped > 10_000) { stamped = last; try { sessionStorage.setItem(DRAFT_SEEN_KEY, String(last)); } catch { /* ignore */ } }
    };
    const evs = ["keydown", "pointerdown", "scroll", "input"] as const;
    evs.forEach((e) => window.addEventListener(e, touch, { passive: true }));
    touch();
    const t = window.setInterval(() => {
      if (draftExpired(last, Date.now(), DRAFT_TTL_MS)) startAgain("We cleared your details after 30 minutes without activity, to keep them safe. Please start again.");
    }, 30_000);
    return () => { evs.forEach((e) => window.removeEventListener(e, touch)); window.clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    try {
      const seen = Number(sessionStorage.getItem(DRAFT_SEEN_KEY));
      let d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? "null") as Draft | null;
      if (d && draftExpired(seen || null)) { wipeDraft(); d = null; setNote("We cleared your details after a while away, to keep them safe. Please start again."); }
      const clearedNote = sessionStorage.getItem(DRAFT_NOTE_KEY);
      if (clearedNote) { sessionStorage.removeItem(DRAFT_NOTE_KEY); setNote(clearedNote); }
      if (d && d.v === 1) {
        setProfile({ ...emptyProfile(), ...d.profile }); setVariants(d.variants ?? []); setHeld(d.held ?? []); setAt({ ...emptyAt, ...d.at });
        setRegName(d.regName ?? ""); setLead(d.lead ?? null); setToken(d.token ?? null); setBankOther(!!d.bankOther);
        const s = d.token && d.lead ? d.step : 1; // past step 1 only if the email was confirmed
        setStep(s);
        history.replaceState({ dvdStep: s }, "");
      } else history.replaceState({ dvdStep: 1 }, "");
    } catch { /* storage blocked: the form simply starts empty */ }
    setReady(true);
    const onPop = (e: PopStateEvent) => { const s = (e.state as { dvdStep?: PilotStep } | null)?.dvdStep; setStep(s ?? 1); setError(null); };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    if (!ready) return;
    try {
      const d: Draft = { v: 1, step, profile: draftSafeProfile(profile), variants, held, at, regName, lead, token, bankOther };
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify(d));
    } catch { /* storage full or blocked */ }
  }, [ready, step, profile, variants, held, at, regName, lead, token, bankOther]);

  const regId = cfg.registrars.find((r) => r.name === regName)?.id ?? "";
  const options = useMemo(
    () => companiesFor(regId).map((c) => c.company).filter((c) => !held.some((h) => h.registrarId === regId && h.company === c)),
    [regId, held],
  );
  // The company search only offers registrars that are switched on.
  const searchable = useMemo(() => PILOT_COMPANIES.filter((c) => cfg.registrars.some((r) => r.id === c.registrarId)), [cfg.registrars]);
  const isHeld = (c: PilotCompany) => held.some((h) => h.registrarId === c.registrarId && h.company === c.company);
  const addFound = (c: PilotCompany) => setHeld((h) => (h.some((x) => x.registrarId === c.registrarId && x.company === c.company) ? h : [...h, { registrarId: c.registrarId, company: c.company }]));
  const byRegistrar = PILOT_REGISTRARS.map((r) => ({ r, items: held.filter((h) => h.registrarId === r.id) })).filter((g) => g.items.length);
  const feeBeforeVat = held.length * perCompany;
  const total = Math.round(feeBeforeVat * 1.075 * 100) / 100;
  const vat = Math.round((total - feeBeforeVat) * 100) / 100;

  const input: PilotInput = { profile, atPurchase: at, variants, holdings: held, photo, signature, payment: { method, acknowledged: payAck }, consent };
  const problems = pilotProblemsByStep(input);
  const extraCompanies = held.map((h) => ({ company: h.company, registrar: PILOT_REGISTRARS.find((r) => r.id === h.registrarId)?.name ?? "" }));
  const extraIssues = extraProblems(extras, extraCompanies);
  const step4Problems = [...problems[4], ...extraIssues];

  const set = (k: keyof FormProfile) => (v: string) => setProfile((p) => ({ ...p, [k]: v }));
  const digits = (k: keyof FormProfile, n: number) => (v: string) => set(k)(v.replace(/\D/g, "").slice(0, n));
  const setA = (k: keyof typeof emptyAt) => (v: string) => setAt((a) => ({ ...a, [k]: v }));
  const go = (s: PilotStep) => { setStep(s); setError(null); try { history.pushState({ dvdStep: s }, ""); } catch { /* ignore */ } window.scrollTo({ top: 0, behavior: "smooth" }); };

  function addVariant() {
    const v = pending.trim();
    if (v && variants.length >= MAX_VARIANTS) { setError(`You can add up to ${MAX_VARIANTS} other spellings. That is the most we can pass on to a registrar.`); return; }
    if (v && !variants.some((x) => x.toLowerCase() === v.toLowerCase())) setVariants([...variants, v]);
    setError(null);
    setPending("");
  }
  function addCompanies(list: string[]) {
    if (!regId) return;
    setHeld((h) => [...h, ...list.filter((c) => !h.some((x) => x.registrarId === regId && x.company === c)).map((company) => ({ registrarId: regId as PilotRegistrarId, company }))]);
  }
  const bankListed = ALL_BANKS.includes(profile.bankName);

  /** Step 1: save what they've told us, then ask for the code. */
  async function sendCode() {
    setBusy(true); setError(null);
    try {
      const r = await post<{ leadId: string; demo: boolean }>("/api/pilot/start", {
        firstName: profile.firstName, surname: profile.surname, otherNames: profile.otherNames, variants, email: profile.email, chn: profile.chn, website,
      });
      setLead({ id: r.leadId, demo: r.demo }); setCode(""); setToken(null);
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  async function checkCode() {
    if (!lead) return;
    setBusy(true); setError(null);
    try {
      const r = await post<{ token: string }>("/api/pilot/verify", { leadId: lead.id, code });
      setToken(r.token);
      go(2);
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  async function submit() {
    setBusy(true); setError(null);
    try {
      const r = await post<Result>("/api/pilot/submit", { ...input, token, website });
      // Optional extra documents go up one at a time (a single request can't be over about 4.5MB), before the payment page opens.
      for (const x of extras) {
        const fd = new FormData();
        fd.set("token", token ?? ""); fd.set("id", r.id); fd.set("docType", x.docType);
        fd.set("scope", x.scope === "all" ? "all" : "company"); fd.set("company", x.scope === "all" ? "" : x.scope); fd.set("file", x.file);
        const res = await fetch(withBase("/api/pilot/extras"), { method: "POST", body: fd });
        const d = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`${x.file.name}: ${d?.error ?? `couldn't be added (${res.status}).`} Nothing has been sent or charged. You can remove it and try again.`);
      }
      if (cfg.payOnline) {
        // The forms are saved. Now the start fee: off to Paystack's page. The forms are sent once Paystack confirms the payment.
        try {
          const p = await post<{ url?: string; paid?: boolean }>("/api/pilot/pay", { id: r.id, token });
          if (p.url) { window.location.assign(p.url); return; } // keep the spinner while the browser leaves
        } catch {
          wipeDraft();
          setResult({ ...r, payLater: true });
          window.scrollTo({ top: 0, behavior: "smooth" });
          setBusy(false);
          return;
        }
      }
      wipeDraft();
      setResult(r); // the reference shows at once; the emails go out behind it
      window.scrollTo({ top: 0, behavior: "smooth" });
      if (r.sendStatus === "queued") {
        post<{ sendStatus: Result["sendStatus"] }>("/api/pilot/dispatch", { id: r.id, token })
          .then((d) => setResult((cur) => (cur ? { ...cur, sendStatus: d.sendStatus } : cur)))
          .catch(() => setResult((cur) => (cur ? { ...cur, sendStatus: "failed" } : cur)));
      }
      setBusy(false);
    } catch (e) { setError(errorMessage(e)); setBusy(false); }
  }

  // Hooks must all run before the early returns below, or React crashes once the result screen shows.
  useEffect(() => {
    const bank = profile.bankName, acct = profile.accountNumber;
    if (step !== 3 || !token || !bank || acct.length !== 10) { setAcctCheck(null); return; }
    let live = true;
    const key = bank + "|" + acct;
    const t = setTimeout(async () => {
      try {
        const r = await post<{ status: "found" | "not_found" | "unconfirmed" | "unavailable"; name: string | null }>("/api/pilot/lookup", { token, bank, accountNumber: acct }, 8000);
        if (live) setAcctCheck({ status: r.status, name: r.name, key });
      } catch { if (live) setAcctCheck({ status: "unavailable", name: null, key }); }
    }, 500);
    return () => { live = false; clearTimeout(t); };
  }, [step, token, profile.bankName, profile.accountNumber]);

  if (result) return <Done r={result} email={profile.email} first={profile.firstName} rate={rate} perCompany={perCompany} />;
  if (!cfg.open) return <div className="card" style={{ maxWidth: 560, margin: "48px auto" }}><h1 style={{ fontSize: 28 }}>We&apos;ve paused new submissions</h1><p className="lede">We aren&apos;t taking new forms for a short while. Please check back soon.</p></div>;

  // Account check for the current bank + number. Only "not_found" blocks; while we are still asking, the button waits a moment.
  const acctKey = profile.bankName + "|" + profile.accountNumber;
  const acctNow = acctCheck && acctCheck.key === acctKey ? acctCheck : null;
  const bankChosen = profile.bankName.trim().length > 0;
  const bankChecking = cfg.bankCheck && bankChosen && profile.accountNumber.length === 10 && !acctNow;
  const step3Problems = [
    ...problems[3],
    ...(acctNow?.status === "not_found" ? ["an account number the bank can find"] : []),
    ...(bankChecking ? ["a moment while we check the account"] : []),
  ];

  const waitingForCode = step === 1 && lead && !token;

  return (
    <div className="pwrap">
      {note && <p className="tiny sec-box" role="status">{note}</p>}
      {ready && (step > 1 || !!lead) && (
        <div className="btn-row" style={{ justifyContent: "flex-end", marginBottom: 8 }}>
          <button type="button" className="btn quiet sm" onClick={() => { if (window.confirm("Clear everything you have typed and start again for someone else?")) startAgain("Your details were cleared. You can start again."); }}>Start again for someone else</button>
        </div>
      )}
      <ol className="pstepper" aria-label="Progress">
        {STEPS.map((n, i) => (
          <li key={n} data-s={i + 1 < step ? "done" : i + 1 === step ? "now" : "todo"} aria-current={i + 1 === step ? "step" : undefined}>
            <div className="bar" /><span className="nm"><span className="num">{i + 1}</span><span className="txt">. {n}</span></span>
          </li>
        ))}
      </ol>

      {/* ---------------- Step 1 ---------------- */}
      {step === 1 && !waitingForCode && (
        <section className="card">
          <h1>First, who are you?</h1>
          <StepNote k={1} />
          <p className="lede">Give your name exactly as it appears on your ID. Then add any other ways it was written, because registers rarely match an ID exactly.</p>
          <div className="field-row three">
            <TextField why="firstName" label="First name" value={profile.firstName} onChange={set("firstName")} autoComplete="given-name" />
            <TextField why="otherNames" label="Other names" value={profile.otherNames} onChange={set("otherNames")} placeholder="Optional" autoComplete="additional-name" />
            <TextField why="surname" label="Surname" value={profile.surname} onChange={set("surname")} autoComplete="family-name" />
          </div>

          <div className="field">
            <LabelWithWhy htmlFor="variant" k="variants">Other ways your name was written</LabelWithWhy>
            <div className="tags" style={{ marginBottom: variants.length ? 8 : 0 }}>
              {variants.map((v) => (
                <button key={v} type="button" className="chip" onClick={() => setVariants(variants.filter((x) => x !== v))} aria-label={`Remove ${v}`}>{v} <XIcon /></button>
              ))}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <input id="variant" className="input" value={pending} placeholder="A maiden name, initials, or an old spelling"
                onChange={(e) => setPending(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addVariant(); } }} />
              <button type="button" className="icon-btn" onClick={addVariant} aria-label="Add this spelling"><PlusIcon /></button>
            </div>
            <div className="hint">For example A. B. Ogunyemi, Ogunyemi Adewale, or the name on an old share certificate. Optional.</div>
          </div>

          <div className="field-row">
            <TextField why="email" label="Email" value={profile.email} onChange={set("email")} type="email" inputMode="email" autoComplete="email" hint="We send a code here to confirm it's you." />
            <TextField why="chn" label="CHN or CSCS number" value={profile.chn} onChange={(v) => set("chn")(v.toUpperCase().slice(0, 20))} placeholder="Optional"
              hint="Find it on a dividend warrant or your CSCS statement." />
          </div>
          <input type="text" name="website" value={website} onChange={(e) => setWebsite(e.target.value)} tabIndex={-1} autoComplete="off" aria-hidden="true"
            style={{ position: "absolute", left: "-9999px", width: 1, height: 1, opacity: 0 }} />
          <p className="tiny">We save these as soon as you continue, so you don&apos;t lose your place. We use them only to process your claim.</p>
          <div className="pnav">
            <span className="note">{problems[1].length ? `Still needed: ${problems[1].join(", ")}.` : ""}</span>
            <button className="btn lg" disabled={busy || problems[1].length > 0} onClick={sendCode}>{busy ? <span className="spin" /> : "Continue"}</button>
          </div>
          {error && <div className="field-error">{error}</div>}
        </section>
      )}

      {waitingForCode && lead && (
        <section className="card">
          <h1>Check your email</h1>
          <StepNote k="code" />
          <p className="lede">We sent a 6-digit code to <b>{profile.email}</b>. It can take up to a minute. If you do not see it, check your spam or junk folder. Then enter it here to continue.</p>
          <div className="field">
            <LabelWithWhy htmlFor="code" k="code">Code</LabelWithWhy>
            <input id="code" className="input code-input" inputMode="numeric" autoComplete="one-time-code" value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} onKeyDown={(e) => { if (e.key === "Enter" && code.length === 6) void checkCode(); }} />
            {lead.demo && <div className="hint">Demo mode: the code is <b>123456</b>. No email is sent.</div>}
          </div>
          <div className="pnav">
            <button className="btn ghost" onClick={() => { setLead(null); setError(null); }}>Change my details</button>
            <span style={{ display: "flex", gap: 8 }}>
              <button className="btn quiet" disabled={busy} onClick={sendCode}>Send a new code</button>
              <button className="btn lg" disabled={busy || code.length !== 6} onClick={checkCode}>{busy ? <span className="spin" /> : "Confirm"}</button>
            </span>
          </div>
          {error && <div className="field-error">{error}</div>}
        </section>
      )}

      {/* ---------------- Step 2 ---------------- */}
      {step === 2 && (
        <section className="card">
          <h1>Where do you hold shares?</h1>
          <StepNote k={2} />
          <p className="lede">Type a company&apos;s name and we&apos;ll find its registrar for you. Or, if you already know your registrar, choose it below and tick your companies.</p>
          <p className="tiny sec-box">Not sure which companies owe you? Search your name on the official SEC unclaimed-dividends portal (<a href="https://eportal.sec.gov.ng/non-mandated" target="_blank" rel="noopener noreferrer">Non-Mandated Dividends</a>).</p>
          <CompanySearch companies={searchable} isHeld={isHeld} onAdd={addFound} />
          <p className="tiny" style={{ margin: "18px 0 10px", fontWeight: 600 }}>Or choose the registrar yourself</p>
          <SelectField why="registrar" label="Registrar" value={regName} onChange={(v) => { setRegName(v); }} options={cfg.registrars.map((r) => r.name)} placeholder="Choose a registrar" />
          <CompanyPicker key={regId} options={options} disabled={!regId} placeholder={regId ? "Tick your companies" : "Choose a registrar first"} onAdd={addCompanies} />

          {byRegistrar.length > 0 && (
            <div className="stack" style={{ marginTop: 20 }}>
              {byRegistrar.map(({ r, items }) => (
                <div key={r.id}>
                  <div className="tiny" style={{ fontWeight: 600 }}>{r.name} &middot; {items.length} {items.length === 1 ? "company" : "companies"}</div>
                  <div className="tags" style={{ marginTop: 6 }}>
                    {items.map((h) => (
                      <button key={h.company} type="button" className="chip" aria-label={`Remove ${h.company}`}
                        onClick={() => setHeld((all) => all.filter((x) => !(x.registrarId === h.registrarId && x.company === h.company)))}>{h.company} <XIcon /></button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
          {held.length > 0 && <p className="tiny" style={{ marginTop: 16 }}><b>Start fee so far:</b> {held.length} {held.length === 1 ? "company" : "companies"} × {naira(perCompany)} + 7.5% VAT = <b>{nairaExact(total)}</b>, paid at the last step. Then {rate}% plus VAT, only when a dividend reaches your account.</p>}
          <p className="tiny" style={{ marginTop: 12 }}>Not sure of your companies? <a href={`${SITE.whatsapp}?text=${encodeURIComponent("Hello Dividendii, I am not sure which companies I hold shares in.")}`} target="_blank" rel="noopener noreferrer">WhatsApp us</a> and we will help you find them.</p>
          <p className="tiny" style={{ marginTop: 16 }}>Not covered: companies whose registrar isn&apos;t in the list, and FBN Holdings (First Registrars&apos; form doesn&apos;t list it).</p>
          <Nav back={() => go(1)} next={() => go(3)} problems={problems[2]} />
        </section>
      )}

      {/* ---------------- Step 3 ---------------- */}
      {step === 3 && (
        <section className="card">
          <h1>Your details</h1>
          <StepNote k={3} />
          <p className="lede">The registrar needs these to match you to the register and to pay you. Write them as your bank holds them.</p>
          <div className="field">
            <LabelWithWhy htmlFor="bank" k="bank">Bank</LabelWithWhy>
            <select id="bank" className="input" value={bankOther ? OTHER_BANK : bankListed ? profile.bankName : ""}
              onChange={(e) => { const v = e.target.value; if (v === OTHER_BANK) { setBankOther(true); set("bankName")(""); } else { setBankOther(false); set("bankName")(v); } }}>
              <option value="">Choose your bank</option>
              {BANK_GROUPS.map((g) => <optgroup key={g.group} label={g.group}>{g.banks.map((b) => <option key={b} value={b}>{b}</option>)}</optgroup>)}
              <option value={OTHER_BANK}>{OTHER_BANK}</option>
            </select>
            {bankOther && <input className="input" style={{ marginTop: 8 }} placeholder="Type your bank's name" value={profile.bankName} onChange={(e) => set("bankName")(e.target.value)} />}
          </div>
          <div className="field-row">
            <TextField why="bvn" label="BVN" value={profile.bvn} onChange={digits("bvn", 11)} inputMode="numeric" placeholder="11 digits" />
            <TextField why="account" label="Account number" value={profile.accountNumber} onChange={digits("accountNumber", 10)} inputMode="numeric"
              disabled={!bankChosen} placeholder={bankChosen ? "10 digits" : "Choose your bank first"}
              hint={!bankChosen ? "Choose your bank first, then type the account number."
                : profile.accountNumber.length < 10 ? `${profile.accountNumber.length} of 10 digits`
                : bankChecking ? "Checking with your bank…"
                : acctNow?.status === "found" ? "Account found."
                : acctNow?.status === "unavailable" ? "10 digits. We couldn't check it with the bank just now, you can carry on."
                : acctNow?.status === "unconfirmed" ? "We couldn't confirm this account with the bank. Please double-check the number and the bank. If both are right, you can carry on."
                : "10 digits."}
              error={profile.accountNumber.length > 0 && profile.accountNumber.length < 10 ? "An account number has exactly 10 digits."
                : acctNow?.status === "not_found" ? "We couldn't find this account at this bank. Please check the number and the bank." : undefined} />
          </div>
          {acctNow?.status === "found" && acctNow.name && (() => {
            const shown = acctNow.name.toUpperCase();
            const looksRight = shown.includes(profile.surname.trim().toUpperCase()) || shown.includes(profile.firstName.trim().toUpperCase());
            return (
              <p className="tiny" role="status" style={{ marginTop: -4, marginBottom: 12 }}>
                The bank shows this account as <b>{acctNow.name}</b>. {looksRight ? "That looks like you." : "That doesn't look like your name. Please check the account number and the bank."}
              </p>
            );
          })()}
          <TextField why="nin" label="NIN (optional)" value={profile.nin ?? ""} onChange={digits("nin", 11)} inputMode="numeric" placeholder="11 digits, or leave blank"
            error={(profile.nin ?? "").length > 0 && (profile.nin ?? "").length < 11 ? "A NIN has exactly 11 digits. You can also leave it blank." : undefined} />
          <TextField why="address" label="Home address now" value={profile.address} onChange={set("address")} placeholder="House number, street and area" autoComplete="street-address" />
          <div className="field-row three">
            <TextField label="City or town" value={profile.city} onChange={set("city")} autoComplete="address-level2" />
            <TextField label="State" value={profile.state} onChange={set("state")} autoComplete="address-level1" />
            <TextField label="Country" value={profile.country} onChange={set("country")} autoComplete="country-name" />
          </div>
          <TextField why="mobile" label="Mobile number" value={profile.phone1} onChange={set("phone1")} type="tel" inputMode="tel" autoComplete="tel" placeholder="0803 123 4567" />

          <h2 style={{ marginTop: 28 }}>When you bought the shares <Why k="atPurchase" /></h2>
          <p className="tiny">The register holds what you gave back then. These help the registrar find your holding.</p>
          <TextField why="addressThen" label="Your home address at that time" value={at.address} onChange={setA("address")} placeholder="House number, street, area and city" hint="Not sure? Give your best guess, or write: I do not remember." />
          <TextField why="phoneThen" label="Your phone number at that time" value={at.phone} onChange={setA("phone")} type="tel" inputMode="tel" placeholder="Optional, if you remember it" />
          <div className="field-row three">
            <TextField why="kin" label="Next of kin at that time" value={at.nextOfKinName} onChange={setA("nextOfKinName")} placeholder="Full name" hint="The person you named on your share form. Not sure? Give your best guess, or write: I do not remember." />
            <TextField label="Relationship" value={at.nextOfKinRelationship} onChange={setA("nextOfKinRelationship")} placeholder="e.g. Spouse, mother" />
            <TextField label="Their phone" value={at.nextOfKinPhone} onChange={setA("nextOfKinPhone")} type="tel" inputMode="tel" placeholder="Optional" />
          </div>
          <Nav back={() => go(2)} next={() => go(4)} problems={step3Problems} />
        </section>
      )}

      {/* ---------------- Step 4 ---------------- */}
      {step === 4 && (
        <div className="stack">
          <section className="card">
            <h1>Sign and send</h1>
            <StepNote k={4} />
            <p className="lede">Add your photo and signature. They go on your mandate form and on your Power of Attorney.</p>
            <FileDrop why="photo" label="Passport photograph" accept="image/*" icon={<PhotoIcon />}
              hint="A clear, recent photo on a plain background. It goes in the passport box on the form."
              filledLabel={photo ? "Photo added. Tap to replace" : null} preview={photo}
              onFile={async (f) => setPhoto(await resizeImage(f))} />
            <div className="field" style={{ marginTop: 12 }}>
              <LabelWithWhy k="signature">Signature</LabelWithWhy>
              <SignaturePad value={signature} onChange={setSignature} />
              <p className="tiny">Sign the way you signed when you bought the shares. Registrars compare it with their specimen.</p>
            </div>
          </section>

          <ExtraDocs items={extras} onChange={setExtras} companies={extraCompanies} />

          <section className="card">
            <h2>Our fee, in plain words <Why k="fee" /></h2>
            <p className="tiny">You pay a small start fee now for each company. The registrar pays any dividend straight into your own account. Dividendii never holds your dividend.</p>
            <div className="ledger" style={{ margin: "10px 0" }}>
              <div className="row"><span className="k">Start fee: {naira(perCompany)} × {held.length} {held.length === 1 ? "company" : "companies"}</span><span className="v">{nairaExact(feeBeforeVat)}</span></div>
              <div className="row"><span className="k">VAT at 7.5%</span><span className="v">{nairaExact(vat)}</span></div>
              <div className="row"><span className="k"><b>To pay now</b></span><span className="v"><b>{nairaExact(total)}</b></span></div>
              <div className="row"><span className="k">Later, only when a dividend reaches your account</span><span className="v">{rate}% of that payment, plus 7.5% VAT</span></div>
            </div>
            <p className="tiny">
              {cfg.payOnline
                ? <>You pay on the payment gateway&apos;s secure page by card, bank transfer or USSD. We send your forms as soon as the payment is confirmed. </>
                : <>We will email you how to pay the start fee. </>}
              The start fee covers our work and is not a promise that money will be found. <b>The start fee is not refunded, even if the registrar finds nothing or only a small amount.</b> The {rate}% (plus VAT) is never taken before you are paid: we write to you and you pay it then. For example, on {nairaExact(100000)} received you would pay {nairaExact(successFeeParts(100000, rate).total)}.
            </p>
            <div style={{ marginTop: 12 }}>
              <Check checked={payAck} onToggle={() => setPayAck((v) => !v)}>
                <b>I understand the fees above.</b> I agree to pay {nairaExact(total)} now, which is not refunded, and {rate}% plus VAT of any dividend I receive.
              </Check>
            </div>
          </section>

          <section className="card">
            <h2>Your go-ahead <Why k="goAhead" /></h2>
            <Check checked={consent} onToggle={() => setConsent((v) => !v)}>
              <b>I let Dividendii act for me on the companies I listed.</b> That means completing my registrar mandate form, signing a Power of Attorney with the signature I drew, and emailing both, with my passport photo and the details I gave, to the registrar. It covers these holdings only. Dividendii can&apos;t sell or transfer my shares, and can&apos;t receive my money.
            </Check>
            <div className="psum" style={{ marginTop: 16 }}>
              <span>{held.length} {held.length === 1 ? "company" : "companies"} with {byRegistrar.map((g) => g.r.name).join(" and ")}</span>
              <b>{nairaExact(total)}</b>
            </div>
            <div className="pnav" style={{ marginTop: 0 }}>
              <button className="btn ghost" onClick={() => go(3)}>Back</button>
              <button className="btn gold lg" disabled={busy || step4Problems.length > 0} onClick={submit}>{busy ? <span className="spin" /> : cfg.payOnline ? `Pay ${nairaExact(total)} and send` : "Send my forms"}</button>
            </div>
            {step4Problems.length > 0 && <p className="tiny" style={{ marginTop: 8 }}>Still needed: {step4Problems.join(", ")}.</p>}
            {error && <div className="field-error">{error}</div>}
            <p className="tiny" style={{ marginTop: 12 }}>{cfg.payOnline ? "Nothing is sent until your payment is confirmed. Then we email the registrar for you, and send you a confirmation." : "Nothing is sent until you press the button. We email the registrar for you, and send you a confirmation."}</p>
          </section>
        </div>
      )}
    </div>
  );
}

function Nav({ back, next, problems }: { back: () => void; next: () => void; problems: string[] }) {
  return (
    <div className="pnav">
      <button className="btn ghost" onClick={back}>Back</button>
      <span className="note" style={{ textAlign: "right" }}>{problems.length ? `Still needed: ${problems.join(", ")}.` : ""}</span>
      <button className="btn lg" disabled={problems.length > 0} onClick={next}>Continue</button>
    </div>
  );
}

function Done({ r, email, first, rate, perCompany }: { r: Result; email: string; first: string; rate: number; perCompany: number }) {
  if (r.payLater) return (
    <div className="pwrap">
      <section className="card">
        <h1>Your forms are saved, {first}. One step left.</h1>
        <p className="lede">We couldn&apos;t open the payment page just now. Your details are safe under reference <b>{r.ref}</b>, and you don&apos;t need to fill this in again. We will email a payment link to <b>{email}</b>. Your forms go to {r.registrars.join(" and ")} as soon as the start fee of <b>{nairaExact(r.payment.amountDue)}</b> is paid.</p>
      </section>
    </div>
  );
  const ok = r.sendStatus === "sent";
  const pending = r.sendStatus === "queued" || r.sendStatus === "sending";
  return (
    <div className="pwrap">
      <section className="card">
        <h1>{pending ? `Got it, ${first}. Sending your forms now.` : ok ? `Done, ${first}. Your forms are on their way.` : r.sendStatus === "partial" ? "Part of your submission went out" : "We saved your details, but the email didn't go yet"}</h1>
        <p className="lede">
          {pending && <>Your details are saved under reference <b>{r.ref}</b>. We&apos;re emailing your completed mandate form and signed Power of Attorney to {r.registrars.join(" and ")} now. This takes a few seconds.</>}
          {ok && <>We sent your completed mandate form and signed Power of Attorney to {r.registrars.join(" and ")}. A confirmation is on its way to <b>{email}</b>.</>}
          {r.sendStatus === "partial" && <>One registrar&apos;s email didn&apos;t go. Your details are saved, and we&apos;ll send the rest. You don&apos;t need to do anything.</>}
          {r.sendStatus === "failed" && <>Nothing has reached the registrar yet. Your details are saved with us and we&apos;ll send them. You don&apos;t need to fill this in again.</>}
        </p>
        <div className="ledger" style={{ margin: "8px 0 16px" }}>
          <div className="row"><span className="k">Your reference</span><span className="v">{r.ref}</span></div>
          <div className="row"><span className="k">Companies</span><span className="v">{r.companyCount}</span></div>
          <div className="row"><span className="k">Our fee</span><span className="v">Start fee {nairaExact(r.payment.amountDue)} ({naira(perCompany)} + VAT per company): we will email you how to pay. Not refundable. Then {rate}% plus VAT, only when you are paid</span></div>
        </div>
        <h2>What happens next</h2>
        <ol className="pdone-steps">
          <li>The registrar checks its records and replies to us. We will send you a first update on WhatsApp or email within 24 hours.</li>
          <li>We follow up until each claim is paid or closed, and tell you when anything changes.</li>
          <li>Any dividend is paid by the registrar straight into your account.</li>
        </ol>
        {r.byHand.length > 0 && <p className="tiny" style={{ marginTop: 16 }}>Not printed on the registrar&apos;s form, so we listed them in the email for the registrar to add: {r.byHand.join(", ")}.</p>}
        <div className="acct-msg" style={{ marginTop: 16 }}>
          <span><b>Your account is ready.</b> Follow each registrar&apos;s progress and look around the investing demo.</span>
          <a className="btn gold sm" href={withBase("/account")}>Go to my account</a>
        </div>
        {r.mode === "test" && <p className="tiny"><b>Test mode:</b> the registrar emails went to our test inbox, not the registrar.</p>}
      </section>
    </div>
  );
}
