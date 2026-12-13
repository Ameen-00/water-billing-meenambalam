import { useEffect, useMemo, useState } from "react";
import {
  scheme, initialTariff, money, balanceOf, calculateCharge, docNo, categoryLabel, minimumCharge, arrearsBreakdown, duesBreakdown, splitPaidAmount, consumerCharges, matchesConsumer, applyExtras, pendingLocks,
} from "./billing";
import { supabase, isConfigured } from "./lib/supabase";
import * as db from "./lib/db";
import { WaterDrop, Avatar, Card, Button, Field, inputClass, Modal, BalancePill } from "./ui";
import { AdminArea } from "./admin";
import { ReceiptModal } from "./receipts";
import { Toaster, toast } from "./toast";
import { LangProvider, useLang } from "./i18n";

function today() {
  return new Date().toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

function addDays(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

// A fixed day of THIS month (e.g. the 20th) — used for the bill's due dates.
function dueDay(n) {
  const d = new Date();
  d.setDate(n);
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

export default function App() {
  return (
    <LangProvider>
      <AppInner />
    </LangProvider>
  );
}

function AppInner() {
  const [session, setSession] = useState(undefined); // undefined=checking, null=logged out
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(null);

  const [role, setRole] = useState("reader");
  const [consumers, setConsumers] = useState([]);
  const [tariff, setTariff] = useState(initialTariff);
  const [txns, setTxns] = useState([]);
  const [seq, setSeq] = useState({ bill: 0, receipt: 0 });
  const [receipt, setReceipt] = useState(null);
  const [paying, setPaying] = useState(null);

  // Watch the login session.
  useEffect(() => {
    if (!isConfigured) return;
    supabase.auth.getSession().then(({ data }) => setSession(data.session ?? null));
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  // Load data once logged in.
  useEffect(() => {
    if (!session) return;
    let alive = true;
    setLoaded(false);
    setLoadError(null);
    db.fetchAll()
      .then((d) => {
        if (!alive) return;
        setConsumers(d.consumers);
        setTxns(d.txns);
        setTariff({ ...initialTariff, ...(d.tariff || {}) });
        // Next number = highest number already used + 1 (a count would reuse a
        // number after a cancelled bill/receipt).
        const highest = (type, key) => d.txns
          .filter((t) => t.type === type)
          .reduce((m, t) => Math.max(m, parseInt(String(t.meta?.[key] || "").replace(/\D/g, ""), 10) || 0), 0);
        setSeq({ bill: highest("bill", "billNo"), receipt: highest("payment", "receiptNo") });
        setLoaded(true);
      })
      .catch((e) => alive && setLoadError(e.message));
    return () => { alive = false; };
  }, [session]);

  async function generateBill(consumer, charge) {
    try {
      const arrears = balanceOf(consumer, txns);
      const totalDue = arrears + charge.currentCharge;
      const billNo = docNo("B", seq.bill + 1);
      const lastBill = [...txns].reverse().find((t) => t.consumerId === consumer.id && t.type === "bill");
      const receiptData = {
        consumer, charge, billNo, arrears, totalDue, date: today(),
        arrearsInfo: arrearsBreakdown(consumer, arrears),
        currReadingDate: today(),
        prevReadingDate: lastBill?.date || "—",
        dueNoFine: dueDay(tariff.dueDayNoFine ?? 20),
        dueWithFine: dueDay(tariff.dueDayWithFine ?? 25),
        readerName: session?.user?.email || "",
      };
      // Save everything needed to RE-PRINT this exact bill later (printer failed,
      // customer wants another copy) without re-entering the reading.
      const { consumer: _c, charge: _ch, ...snapshot } = receiptData;
      const meta = { billNo, charge, snapshot };
      const txn = await db.insertTransaction({ consumerId: consumer.id, type: "bill", amount: charge.currentCharge, date: today(), meta });
      setTxns((p) => [...p, txn]);
      // Advance the meter baseline:
      //  - owner away  -> DON'T advance; the lock is trued up at the next real reading
      //                   (baseline stays put, so the next reading captures the true gap)
      //  - normal read -> move to the new reading, but never DOWN (keeps pre-paid credit)
      if (charge.absent) {
        // no baseline change — pendingReconcile handles it at the next reading
      } else if (charge.metered && charge.currentReading != null) {
        // On a meter reset the new unit counts from 0, so the baseline must drop to
        // the new reading. Otherwise Math.max keeps the OLD meter's higher number and
        // the customer stays stuck on the minimum until the new meter climbs past it.
        const newPrev = charge.meterReset ? charge.currentReading : Math.max(consumer.prevReading, charge.currentReading);
        await db.updatePrevReading(consumer.id, newPrev);
        setConsumers((p) => p.map((c) => (c.id === consumer.id ? { ...c, prevReading: newPrev } : c)));
      }
      // Any fine charged this month adds to the running unpaid fine (drives next month's +₹5).
      if ((charge.fine || 0) > 0) {
        const newFine = (consumer.fineDue || 0) + charge.fine;
        await db.updateFineDue(consumer.id, newFine);
        setConsumers((p) => p.map((c) => (c.id === consumer.id ? { ...c, fineDue: newFine } : c)));
      }
      setSeq((s) => ({ ...s, bill: s.bill + 1 }));
      setReceipt({ kind: "bill", data: receiptData });
      toast.success(`Bill ${billNo} saved`);
    } catch (e) {
      toast.error("Could not save the bill: " + e.message);
    }
  }

  // Cancel a wrong bill: delete it AND undo the meter-baseline advance it caused,
  // so the reader can take the correct reading and bill again.
  async function cancelBill(consumer, txn) {
    if (!txn || txn.type !== "bill") return;
    try {
      const ch = txn.meta?.charge || {};
      await db.deleteTransaction(txn.id);
      setTxns((p) => p.filter((t) => t.id !== txn.id));
      let restore = null;
      // New locks don't advance the baseline (nothing to restore). Old-style locks did
      // (+assumedAdvance), so only those roll back. Normal bills restore their prevReading.
      if (ch.absent) restore = ch.assumedAdvance ? consumer.prevReading - ch.assumedAdvance : null;
      else if (ch.metered && ch.prevReading != null) restore = ch.prevReading;
      if (restore != null && restore !== consumer.prevReading) {
        await db.updatePrevReading(consumer.id, restore);
        setConsumers((p) => p.map((c) => (c.id === consumer.id ? { ...c, prevReading: restore } : c)));
      }
      if (receipt?.data?.consumer?.id === consumer.id) setReceipt(null);
      toast.success(`Bill ${txn.meta?.billNo || ""} cancelled`);
    } catch (e) {
      toast.error("Could not cancel the bill: " + e.message);
    }
  }

  // Cancel a wrong payment: delete it. The balance/due goes back up on its own
  // (balanceOf recomputes), so a mis-recorded payment can be undone and re-entered.
  async function cancelPayment(consumer, txn) {
    if (!txn || txn.type !== "payment") return;
    try {
      await db.deleteTransaction(txn.id);
      setTxns((p) => p.filter((t) => t.id !== txn.id));
      if (receipt?.data?.consumer?.id === consumer.id) setReceipt(null);
      toast.success(`Payment ${txn.meta?.receiptNo || ""} cancelled`);
    } catch (e) {
      toast.error("Could not cancel the payment: " + e.message);
    }
  }

  // Re-open a past bill/receipt for printing again — no re-entering the reading.
  function reprintTxn(consumer, txn) {
    const m = txn.meta || {};
    if (!m.snapshot) { toast.error("This older entry has no saved copy to reprint."); return; }
    // Anything older than this consumer's latest bill/receipt prints as a marked
    // duplicate with no QR, so nobody pays an old bill's amount by mistake.
    const latest = [...txns].reverse().find((t) => t.consumerId === consumer.id && t.type === txn.type);
    const duplicate = !!latest && latest.id !== txn.id;
    // reprint: true -> the popup is titled as a copy and offers no "Record Payment".
    if (txn.type === "bill") setReceipt({ kind: "bill", data: { consumer, charge: m.charge, ...m.snapshot, duplicate, reprint: true } });
    else setReceipt({ kind: "payment", data: { consumer, ...m.snapshot, duplicate, reprint: true } });
  }

  async function recordPayment(consumer, { amount, split, payerName, reference, mode, alliedFor }) {
    try {
      const before = balanceOf(consumer, txns);
      const balanceAfter = before - amount;
      const receiptNo = docNo("R", seq.receipt + 1);
      const lastBill = [...txns].reverse().find((t) => t.consumerId === consumer.id && t.type === "bill");
      const receiptData = {
        consumer, amount, split, payerName, reference, mode, alliedFor, receiptNo, balanceAfter, date: today(),
        spotBillNo: lastBill?.meta?.billNo || "—",
        lastCharge: lastBill?.meta?.charge || null,
      };
      const { consumer: _pc, ...snapshot } = receiptData;
      const meta = { receiptNo, payerName, reference, mode, alliedFor, split, snapshot };
      const txn = await db.insertTransaction({ consumerId: consumer.id, type: "payment", amount, date: today(), meta });
      setTxns((p) => [...p, txn]);
      // Paid up in full → clear the unpaid fine so the +₹5/month stops.
      if (balanceAfter <= 0 && (consumer.fineDue || 0) > 0) {
        await db.updateFineDue(consumer.id, 0);
        setConsumers((p) => p.map((c) => (c.id === consumer.id ? { ...c, fineDue: 0 } : c)));
      }
      setSeq((s) => ({ ...s, receipt: s.receipt + 1 }));
      setReceipt({ kind: "payment", data: receiptData });
      toast.success(`Payment ${receiptNo} recorded`);
    } catch (e) {
      toast.error("Could not save the payment: " + e.message);
    }
  }

  async function persistTariff(t) {
    setTariff(t);
    try {
      await db.saveTariffToDb(t);
      toast.success("Rates updated");
    } catch (e) {
      toast.error("Could not save rates: " + e.message);
    }
  }

  async function setConsumerStatus(consumer, status) {
    try {
      await db.updateConsumerStatus(consumer.id, status);
      setConsumers((p) => p.map((c) => (c.id === consumer.id ? { ...c, status } : c)));
      toast.success(status === "disconnected" ? `${consumer.name} disconnected` : `${consumer.name} reactivated`);
    } catch (e) {
      toast.error("Could not update status: " + e.message);
    }
  }

  async function editConsumerDetails(consumer, details) {
    try {
      await db.updateConsumerDetails(consumer.id, details);
      setConsumers((p) => p.map((c) => (c.id === consumer.id ? { ...c, ...details } : c)));
      toast.success(`${consumer.consumerNo} details updated`);
      return true;
    } catch (e) {
      toast.error("Could not update details: " + e.message);
      return false;
    }
  }

  async function addConsumer(data) {
    try {
      const c = await db.insertConsumer(data);
      setConsumers((p) => [...p, c]);
      toast.success(`Connection ${c.consumerNo} added`);
      return true;
    } catch (e) {
      toast.error("Could not add connection: " + e.message);
      return false;
    }
  }

  // Role: a mobile login (…@kolayil.local) is the Admin; a real email is a Reader.
  const userRole = session?.user?.email?.toLowerCase().endsWith("@kolayil.local") ? "admin" : "reader";

  // ---- gates ----
  let content;
  if (!isConfigured) content = <FullScreen title="Not connected" msg="Supabase keys are missing (.env.local)." />;
  else if (session === undefined) content = <FullScreen title="Loading" msg="Checking your login…" spinner />;
  else if (session === null) content = <Login />;
  else if (loadError) content = <FullScreen title="Could not load data" msg={loadError} />;
  else if (!loaded) content = <FullScreen title="Loading" msg="Fetching your consumers…" spinner />;
  else
    content = (
      <div id="app-root" className="min-h-screen bg-gradient-to-b from-slate-50 to-slate-100 text-slate-800">
        {/* Hidden entirely while printing a receipt, so only the 48mm slip prints (no 2nd page / duplicate). */}
        <div id="app-shell">
          <TopBar role={role} setRole={setRole} email={session.user?.email} userRole={userRole} />

          <main key={role} className="animate-fade-in mx-auto max-w-5xl px-4 pb-24 pt-5">
            {userRole === "admin" && role === "admin" ? (
              <AdminArea consumers={consumers} txns={txns} tariff={tariff} setTariff={persistTariff} onPay={setPaying} onAddConsumer={addConsumer} onSetStatus={setConsumerStatus} onReprint={reprintTxn} onCancelBill={cancelBill} onEditDetails={editConsumerDetails} />
            ) : (
              <ReaderFlow consumers={consumers} txns={txns} tariff={tariff} onGenerate={generateBill} onPay={setPaying} onReprint={reprintTxn} onCancelBill={cancelBill} onCancelPayment={cancelPayment} />
            )}
          </main>
        </div>

        {paying && (
          <PaymentModal
            consumer={paying}
            balance={balanceOf(paying, txns)}
            txns={txns}
            onClose={() => setPaying(null)}
            onConfirm={(payload) => { recordPayment(paying, payload); setPaying(null); }}
          />
        )}
          {receipt && (
          <ReceiptModal
            receipt={receipt}
            onClose={() => setReceipt(null)}
            onPay={(consumer) => { setReceipt(null); setPaying(consumer); }}
          />
        )}
      </div>
    );

  return (
    <>
      {content}
      <Toaster />
    </>
  );
}

// ---------------------------------------------------------------------------
function FullScreen({ title, msg, spinner }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-gradient-to-b from-slate-50 to-slate-100 p-6 text-center">
      {spinner ? (
        <div className="relative flex h-14 w-14 items-center justify-center">
          <div className="absolute inset-0 animate-spin rounded-full border-4 border-blue-100 border-t-blue-600" />
          <WaterDrop className="h-6 w-6 text-blue-600" />
        </div>
      ) : (
        <WaterDrop className="h-12 w-12 text-blue-600" />
      )}
      <h1 className="text-lg font-bold text-slate-800">{title}</h1>
      <p className="max-w-sm text-sm text-slate-500">{msg}</p>
    </div>
  );
}

function Login() {
  const [identifier, setIdentifier] = useState("");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    const id = identifier.trim();
    // Mobile number -> internal email; a real email is used as-is.
    const email = id.includes("@") ? id : `${id.replace(/\D/g, "")}@kolayil.local`;
    const { error } = await supabase.auth.signInWithPassword({ email, password: pw });
    if (error) { setErr(error.message); toast.error("Sign in failed"); }
    setBusy(false);
  }

  return (
    <div className="animate-gradient relative flex min-h-screen items-center justify-center overflow-hidden bg-gradient-to-br from-blue-800 via-blue-700 to-sky-600 p-4">
      {/* decorative layered waves */}
      <svg className="pointer-events-none absolute bottom-0 left-0 w-full text-white/10" viewBox="0 0 1440 220" preserveAspectRatio="none" fill="currentColor">
        <path d="M0 120 Q 360 40 720 120 T 1440 120 L1440 220 L0 220 Z" />
      </svg>
      <svg className="pointer-events-none absolute bottom-0 left-0 w-full text-white/10" viewBox="0 0 1440 160" preserveAspectRatio="none" fill="currentColor">
        <path d="M0 90 Q 360 150 720 90 T 1440 90 L1440 160 L0 160 Z" />
      </svg>
      <form onSubmit={submit} className="animate-slide-up relative z-10 w-full max-w-sm rounded-3xl bg-white p-6 shadow-2xl">
        <div className="mb-5 flex flex-col items-center gap-2 text-center">
          <div className="animate-floaty flex h-14 w-14 items-center justify-center rounded-2xl bg-blue-50 text-blue-700">
            <WaterDrop className="h-8 w-8" />
          </div>
          <h1 className="text-lg font-bold">{scheme.name}</h1>
          <p className="text-xs text-slate-500">Water Billing System · Staff Login</p>
        </div>
        <div className="space-y-3">
          <Field label="Mobile number or email">
            <input type="text" value={identifier} onChange={(e) => setIdentifier(e.target.value)} className={inputClass} placeholder="mobile number or email" autoFocus />
          </Field>
          <Field label="Password">
            <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} className={inputClass} placeholder="••••••••" />
          </Field>
          {err && <p className="rounded-lg bg-rose-50 p-2 text-center text-sm text-rose-600">{err}</p>}
          <Button type="submit" className="w-full py-3" disabled={busy}>
            {busy ? "Signing in…" : "Sign in"}
          </Button>
        </div>
      </form>
    </div>
  );
}

function TopBar({ role, setRole, email, userRole }) {
  const { lang, setLang, t } = useLang();
  const [showPw, setShowPw] = useState(false);
  return (
    <>
    <header className="animate-gradient relative overflow-hidden bg-gradient-to-r from-blue-800 via-blue-700 to-sky-600 text-white shadow-lg">
      <div className="relative z-10 mx-auto flex max-w-5xl flex-col gap-3 px-4 pb-6 pt-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:pb-7 sm:pt-4">
        {/* brand — single line, never wraps */}
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white/15 ring-1 ring-white/25 backdrop-blur sm:h-10 sm:w-10">
            <WaterDrop className="h-5 w-5 text-white" />
          </div>
          <div className="min-w-0">
            <h1 className="truncate text-sm font-bold leading-tight sm:text-base">{scheme.name}</h1>
            <p className="truncate text-[11px] leading-tight text-blue-100">
              {scheme.malayalamName}
              <span className="hidden sm:inline"> · {t("billingSystem")}</span>
            </p>
          </div>
        </div>

        {/* controls — own row on mobile, inline on desktop */}
        <div className="flex items-center gap-2">
          {userRole === "admin" ? (
            <div className="flex flex-1 rounded-xl bg-black/15 p-1 text-xs font-semibold ring-1 ring-white/15 sm:flex-none">
              {["reader", "admin"].map((r) => (
                <button
                  key={r}
                  onClick={() => setRole(r)}
                  className={`flex-1 whitespace-nowrap rounded-lg px-3 py-1.5 transition sm:flex-none ${role === r ? "bg-white text-blue-800 shadow" : "text-blue-50 hover:bg-white/10"}`}
                >
                  {r === "reader" ? "Meter Reader" : "Admin"}
                </button>
              ))}
            </div>
          ) : (
            <span className="flex-1 rounded-lg bg-white/15 px-3 py-1.5 text-center text-xs font-semibold ring-1 ring-white/15 sm:flex-none">
              Meter Reader
            </span>
          )}
          <button
            onClick={() => setLang(lang === "en" ? "ml" : "en")}
            className="shrink-0 rounded-lg bg-white/15 px-2.5 py-1.5 text-xs font-bold ring-1 ring-white/15 hover:bg-white/25"
          >
            {lang === "en" ? "മല" : "EN"}
          </button>
          <button
            onClick={() => setShowPw(true)}
            title="Change password"
            className="shrink-0 rounded-lg bg-white/15 p-2 ring-1 ring-white/15 hover:bg-white/25"
          >
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21 2l-2 2m-7.6 7.6a5 5 0 1 0-1.4 1.4l2.6-2.6m0 0L15 13l2-2-2-2m-1.6 1.6L15 9" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <button
            onClick={() => supabase.auth.signOut()}
            title={email ? `Sign out (${email})` : "Sign out"}
            className="shrink-0 rounded-lg bg-black/15 p-2 ring-1 ring-white/15 hover:bg-black/25"
          >
            <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      </div>
      <svg className="absolute bottom-0 left-0 h-6 w-full text-slate-50" viewBox="0 0 1440 40" preserveAspectRatio="none" fill="currentColor">
        <path d="M0 40 L0 24 Q 180 44 360 24 T 720 24 T 1080 24 T 1440 24 L1440 40 Z" opacity="0.5" />
      </svg>
    </header>
    {showPw && <ChangePasswordModal email={email} onClose={() => setShowPw(false)} />}
    </>
  );
}

// Any logged-in user can change their own password here (works for the
// mobile @kolayil.local accounts too, which have no real inbox for email reset).
function ChangePasswordModal({ email, onClose }) {
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const canSave = pw.length >= 6 && pw === pw2 && !busy;

  async function save() {
    setBusy(true);
    const { error } = await supabase.auth.updateUser({ password: pw });
    setBusy(false);
    if (error) { toast.error(error.message); return; }
    toast.success("Password changed");
    onClose();
  }

  return (
    <Modal title="Change password" subtitle={email} onClose={onClose}>
      <div className="space-y-3">
        <Field label="New password" hint="At least 6 characters">
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} className={inputClass} autoFocus />
        </Field>
        <Field label="Confirm new password">
          <input type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} className={inputClass} />
        </Field>
        {pw2 && pw !== pw2 && <p className="text-xs text-rose-600">Passwords don't match.</p>}
        {pw && pw.length < 6 && <p className="text-xs text-amber-600">Use at least 6 characters.</p>}
      </div>
      <div className="mt-4 flex gap-2">
        <Button variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
        <Button className="flex-1" disabled={!canSave} onClick={save}>Save</Button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// METER READER FLOW
// ---------------------------------------------------------------------------
function ReaderFlow({ consumers, txns, tariff, onGenerate, onPay, onReprint, onCancelBill, onCancelPayment }) {
  const { t: tr } = useLang();
  const [selected, setSelected] = useState(null);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("all"); // all | due | settled | disc
  const [area, setArea] = useState("all");

  // Compute every balance + "billed this month" ONCE by scanning transactions a
  // single time (instead of re-scanning all txns per consumer per render). Keeps
  // the 135-row list snappy on modest phones and as bills accumulate.
  const monthKey = new Date().toISOString().slice(0, 7);
  const { balById, billedIds } = useMemo(() => {
    const bal = new Map();
    for (const c of consumers) bal.set(c.id, c.openingArrears || 0);
    const billed = new Set();
    for (const t of txns) {
      if (bal.has(t.consumerId)) bal.set(t.consumerId, bal.get(t.consumerId) + (t.type === "bill" ? t.amount : -t.amount));
      if (t.type === "bill" && (t.createdAt || "").slice(0, 7) === monthKey) billed.add(t.consumerId);
    }
    return { balById: bal, billedIds: billed };
  }, [consumers, txns, monthKey]);

  if (selected) {
    return (
      <ReadingEntry
        consumer={selected}
        tariff={tariff}
        txns={txns}
        arrears={balanceOf(selected, txns)}
        onBack={() => setSelected(null)}
        onPay={onPay}
        onReprint={onReprint}
        onCancelBill={onCancelBill}
        onCancelPayment={onCancelPayment}
        onGenerate={(charge) => { onGenerate(selected, charge); setSelected(null); }}
      />
    );
  }

  // "Done this cycle" = billed in the current calendar month. Order-independent,
  // so the reader can walk in any direction and still see who is left. Both use
  // the precomputed maps above — O(1) lookups, no per-consumer txn scan.
  const isDone = (c) => billedIds.has(c.id);
  const doneCount = consumers.filter(isDone).length;
  const hasDue = (c) => (balById.get(c.id) ?? 0) > 0;
  const dueCount = consumers.filter(hasDue).length;
  const isDisc = (c) => c.status === "disconnected";
  const discCount = consumers.filter(isDisc).length;
  const total = consumers.length;
  const pct = total ? Math.round((doneCount / total) * 100) : 0;

  // Locality taken from the address, so the reader can work one area at a time.
  const areaOf = (c) => {
    const a = String(c.address || "").replace(/\(?\s*P\.?\s*O\.?\s*\)?\s*$/i, "").trim();
    const parts = a.split(",").map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return "—";
    return parts.length >= 3 ? parts[parts.length - 2] : parts[parts.length - 1];
  };
  const shortNo = (c) => String(c.consumerNo).replace(/\D/g, "") || String(c.consumerNo);

  const areaCounts = {};
  for (const c of consumers) areaCounts[areaOf(c)] = (areaCounts[areaOf(c)] || 0) + 1;
  const areaList = Object.entries(areaCounts).sort((a, b) => b[1] - a[1]);

  const s = q.trim().toLowerCase();
  const list = consumers
    .filter((c) => {
      if (area !== "all" && areaOf(c) !== area) return false;
      if (s && !matchesConsumer(c, s)) return false;
      if (filter === "tobill") return !isDone(c);
      if (filter === "done") return isDone(c);
      if (filter === "due") return hasDue(c);
      if (filter === "settled") return !hasDue(c);
      if (filter === "disc") return isDisc(c);
      return true; // all
    })
    // 1, 2, 3 … not 1, 10, 100 (consumer numbers are text in the database)
    .sort((a, b) => Number(shortNo(a)) - Number(shortNo(b)));

  const settledCount = total - dueCount;
  const chips = [
    { key: "all", label: `${tr("all")} (${total})` },
    { key: "tobill", label: `${tr("toBill")} (${total - doneCount})` },
    { key: "done", label: `${tr("billedChip")} (${doneCount})` },
    { key: "due", label: `${tr("dueOnly")} (${dueCount})` },
    { key: "settled", label: `${tr("settledOnly")} (${settledCount})` },
    { key: "disc", label: `${tr("discOnly")} (${discCount})` },
  ];
  const chipTone = { all: "neutral", tobill: "blue", done: "teal", due: "amber", settled: "green", disc: "slate" };
  const TONE = {
    neutral: ["bg-slate-800 text-white ring-slate-800", "bg-white text-slate-600 ring-slate-200"],
    blue: ["bg-blue-700 text-white ring-blue-700", "bg-white text-slate-600 ring-slate-200"],
    teal: ["bg-teal-600 text-white ring-teal-600", "bg-teal-50 text-teal-700 ring-teal-200"],
    amber: ["bg-amber-500 text-white ring-amber-500", "bg-amber-50 text-amber-700 ring-amber-200"],
    green: ["bg-emerald-600 text-white ring-emerald-600", "bg-emerald-50 text-emerald-700 ring-emerald-200"],
    slate: ["bg-slate-600 text-white ring-slate-600", "bg-slate-100 text-slate-600 ring-slate-300"],
  };

  return (
    <div className="mx-auto max-w-md">
      {/* progress */}
      <div className="mb-3">
        <h2 className="text-lg font-bold">{tr("meterReading")}</h2>
        <p className="text-sm text-slate-500">{tr("monthProgress")}</p>
        <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-200">
          <div className="h-full rounded-full bg-blue-600 transition-all" style={{ width: pct + "%" }} />
        </div>
        <p className="mt-1 text-xs text-slate-500">{doneCount} {tr("of")} {total} {tr("billedWord")} ({pct}%)</p>
      </div>

      {/* sticky controls so they stay reachable while scrolling */}
      <div className="sticky top-0 z-10 -mx-4 space-y-2 bg-slate-50/95 px-4 pb-2 pt-2 backdrop-blur">
        <div className="flex items-center gap-2 rounded-xl bg-white p-2.5 shadow-sm ring-1 ring-slate-200">
          <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0 text-slate-400" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="11" cy="11" r="7" /><path d="M21 21l-4-4" strokeLinecap="round" />
          </svg>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={tr("searchHouse")}
            className="w-full bg-transparent text-sm outline-none placeholder:text-slate-400"
          />
          {q && (
            <button onClick={() => setQ("")} className="shrink-0 text-slate-400" aria-label="clear">✕</button>
          )}
        </div>

        <div className="flex flex-wrap gap-1.5">
          {chips.map((ch) => {
            const cls = TONE[chipTone[ch.key]][filter === ch.key ? 0 : 1];
            return (
              <button
                key={ch.key}
                onClick={() => setFilter(ch.key)}
                className={`flex-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-[11px] font-semibold ring-1 transition ${cls}`}
              >
                {ch.label}
              </button>
            );
          })}
        </div>

        {/* area chips — the big win for a long list */}
        <div className="flex gap-2 overflow-x-auto pb-1">
          <button
            onClick={() => setArea("all")}
            className={`shrink-0 whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-semibold ring-1 transition ${area === "all" ? "bg-slate-800 text-white ring-slate-800" : "bg-white text-slate-600 ring-slate-200"}`}
          >
            {tr("all")} ({total})
          </button>
          {areaList.map(([name, count]) => (
            <button
              key={name}
              onClick={() => setArea(name)}
              className={`shrink-0 whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-semibold ring-1 transition ${area === name ? "bg-slate-800 text-white ring-slate-800" : "bg-white text-slate-600 ring-slate-200"}`}
            >
              {name} ({count})
            </button>
          ))}
        </div>
      </div>

      <p className="mb-2 mt-1 text-xs text-slate-400">{list.length} / {total}</p>

      {/* compact rows */}
      <div className="space-y-2">
        {list.map((c) => {
          const bal = balById.get(c.id) ?? 0;
          const done = isDone(c);
          return (
            <Card key={c.id} className="flex items-center gap-3 p-3" onClick={() => setSelected(c)}>
              <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl font-mono text-sm font-bold ring-1 ${done ? "bg-sky-50 text-sky-700 ring-sky-100" : "bg-blue-50 text-blue-700 ring-blue-100"}`}>
                {shortNo(c)}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate font-semibold">{c.name}</span>
                  {done && <span className="shrink-0 text-xs text-sky-600">✓</span>}
                  {c.status === "disconnected" && (
                    <span className="shrink-0 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">DC</span>
                  )}
                </div>
                <div className="truncate text-xs text-slate-500">{areaOf(c)}</div>
              </div>
              <BalancePill amount={bal} />
            </Card>
          );
        })}
        {list.length === 0 && (
          <div className="rounded-xl bg-white p-6 text-center text-sm text-slate-400 ring-1 ring-slate-200">{tr("noHouses")}</div>
        )}
      </div>
    </div>
  );
}

function ReadingEntry({ consumer, tariff, txns, arrears, onBack, onGenerate, onPay, onReprint, onCancelBill, onCancelPayment }) {
  const { t: tr } = useLang();
  const [reading, setReading] = useState("");
  const [reset, setReset] = useState(false);
  const [resetStart, setResetStart] = useState("0"); // new meter's start reading (install/testing)
  // Fine auto-fills ₹5 for a consumer who already has an unpaid fine (reader can clear it).
  const [fine, setFine] = useState(consumer.fineDue > 0 ? "5" : "");
  const [other, setOther] = useState("");
  const [otherReason, setOtherReason] = useState("");
  const extras = { fine, other, otherReason };
  // Door-lock true-up: if the last month(s) were "owner not home", subtract one slab-0
  // cushion per locked month from this real reading (they were paid via their minimums).
  const locks = pendingLocks(consumer, txns);
  const perLock = Number((tariff.slabs && tariff.slabs[0] && tariff.slabs[0].upTo) ?? 7000);
  const lockCushion = reset ? 0 : locks * perLock;
  const charge = applyExtras(calculateCharge(consumer, reading, tariff, reset, undefined, reset ? Number(resetStart) || 0 : 0, lockCushion), extras);
  const totalDue = arrears + charge.currentCharge;
  const arrInfo = arrearsBreakdown(consumer, arrears);
  const oldSplit = duesBreakdown(consumer, txns);
  const [showSplit, setShowSplit] = useState(false);

  const isDisc = consumer.status === "disconnected";
  // A reading below the previous baseline is allowed — it just bills the minimum.
  const readingLow = !isDisc && consumer.metered && !reset && reading !== "" && Number(reading) < consumer.prevReading;
  const canSave = isDisc || !consumer.metered || reading !== "";

  // Last 3 by default; "Show all" lists every past bill/payment so any of them can be reprinted.
  const allEntries = txns.filter((t) => t.consumerId === consumer.id).reverse();
  const [showAllHistory, setShowAllHistory] = useState(false);
  const recent = showAllHistory ? allEntries : allEntries.slice(0, 3);
  // Only the newest bill can be cancelled (so restoring the meter reading is safe).
  const lastBillId = [...txns].reverse().find((t) => t.type === "bill" && t.consumerId === consumer.id)?.id;
  const lastPaymentId = [...txns].reverse().find((t) => t.type === "payment" && t.consumerId === consumer.id)?.id;

  // --- edge-case guards -------------------------------------------------
  // 1) Already billed this calendar month -> warn before making a second bill.
  const monthKey = new Date().toISOString().slice(0, 7);
  const billedThisMonth = txns.find(
    (t) => t.type === "bill" && t.consumerId === consumer.id && (t.createdAt || "").slice(0, 7) === monthKey
  );
  // 2) Reading that looks wrong (far above this house's own history).
  const history = txns
    .filter((t) => t.type === "bill" && t.consumerId === consumer.id && t.meta?.charge?.consumption != null)
    .map((t) => t.meta.charge.consumption)
    .slice(-3);
  const avgUse = history.length ? history.reduce((a, b) => a + b, 0) / history.length : 0;
  const highUsage =
    !isDisc && charge.consumption > 0 &&
    ((avgUse > 0 && charge.consumption > avgUse * 3) || charge.consumption > 50000);

  return (
    <div className="mx-auto max-w-md space-y-3">
      <button onClick={onBack} className="text-sm font-medium text-blue-700 hover:underline">{tr("backToRoute")}</button>

      {/* Customer profile */}
      <Card className="p-4">
        <div className="flex items-center gap-3">
          <Avatar name={consumer.name} size="h-12 w-12" />
          <div className="min-w-0 flex-1">
            <div className="truncate font-bold">{consumer.name}</div>
            <div className="truncate text-xs text-slate-500">{consumer.consumerNo} · {consumer.meterNo}</div>
          </div>
          <BalancePill amount={arrears} />
        </div>

        <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
          <Detail label={tr("category")} value={categoryLabel(consumer.category)} />
          <Detail label={tr("connection")} value={consumer.metered ? tr("metered") : tr("flatRate")} />
          <Detail label={tr("statusL")} value={consumer.status} />
          <Detail
            label={tr("phone")}
            value={consumer.phone ? <a href={`tel:${consumer.phone}`} className="font-medium text-blue-700 underline">{consumer.phone}</a> : "—"}
          />
          <div className="col-span-2"><Detail label={tr("address")} value={consumer.address || "—"} /></div>
        </div>

        {arrears > 0 && (
          <div className="mt-3 rounded-xl bg-rose-50 px-3 py-2 text-sm ring-1 ring-rose-200">
            <button
              type="button"
              onClick={() => oldSplit.rows.length && setShowSplit((v) => !v)}
              className="flex w-full items-center justify-between text-left"
            >
              <span className="text-slate-600">
                {tr("outstandingDues")}
                {oldSplit.rows.length > 0 && <span className="ml-1 text-xs text-rose-400">{showSplit ? "▲" : "▼ breakdown"}</span>}
              </span>
              <span className="font-bold text-rose-600">{money(arrears)}</span>
            </button>
            {oldSplit.rows.length > 0 && showSplit && (
              <div className="mt-2 space-y-2 border-t border-rose-200 pt-2">
                <div>
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-rose-500">By charge</div>
                  {oldSplit.rows.map((r) => (
                    <div key={r.key} className="flex justify-between text-xs">
                      <span className="text-slate-500">{tr("arr_" + r.key)}</span>
                      <span className="font-medium text-slate-700">{money(r.amount)}</span>
                    </div>
                  ))}
                  <div className="flex justify-between border-t border-rose-100 pt-0.5 text-xs font-semibold">
                    <span className="text-slate-600">Total</span>
                    <span className="text-rose-600">{money(oldSplit.total)}</span>
                  </div>
                </div>
                <div>
                  <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-rose-500">By month</div>
                  {oldSplit.items.filter((it) => it.remainTotal > 0 || it.status !== "paid").map((it, i) => (
                    <div key={i} className="flex justify-between text-xs">
                      <span className="text-slate-500">
                        {it.kind === "old" ? `Old dues${it.period ? ` (${it.period}${it.months ? ` · ${it.months}` : ""})` : ""}` : `${it.date || it.month} · ${it.label}`}
                        {it.status === "partial" && <span className="ml-1 text-amber-600">part-paid</span>}
                      </span>
                      <span className="font-medium text-slate-700">{money(it.remainTotal)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
        {onPay && (
          <Button variant="gold" className="mt-3 w-full" onClick={() => onPay(consumer)}>
            {tr("recordPayment")}
          </Button>
        )}
      </Card>

      {/* Warnings — catch mistakes before they become real bills */}
      {billedThisMonth && (
        <div className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800 ring-1 ring-amber-200">
          <div className="font-semibold">⚠ {tr("alreadyBilled")}</div>
          <div className="mt-0.5 text-xs">
            {billedThisMonth.meta?.billNo} · {billedThisMonth.date} — {tr("alreadyBilledHint")}
          </div>
        </div>
      )}
      {highUsage && (
        <div className="rounded-xl bg-rose-50 p-3 text-sm text-rose-700 ring-1 ring-rose-200">
          <div className="font-semibold">⚠ {tr("highUsage")}</div>
          {avgUse > 0 && (
            <div className="mt-0.5 text-xs">
              Usual ≈ {Math.round(avgUse).toLocaleString("en-IN")} L · now {charge.consumption.toLocaleString("en-IN")} L
            </div>
          )}
        </div>
      )}

      {/* Recent activity — tap any row to PRINT IT AGAIN (no re-entering the reading) */}
      {recent.length > 0 && (
        <Card className="p-4">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">{tr("recentActivity")}</h3>
          {recent.map((t) => {
            const canReprint = onReprint && t.meta?.snapshot;
            const canCancel = onCancelBill && t.type === "bill" && t.id === lastBillId;
            const canCancelPay = onCancelPayment && t.type === "payment" && t.id === lastPaymentId;
            return (
              <div key={t.id} className="flex items-center justify-between gap-1 py-1">
                <button
                  type="button"
                  disabled={!canReprint}
                  onClick={() => canReprint && onReprint(consumer, t)}
                  className={`flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg px-1 py-1 text-left text-sm ${canReprint ? "hover:bg-slate-50" : "cursor-default"}`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-slate-700">
                      {t.type === "bill" ? `${tr("bill")} ${t.meta?.billNo || ""}` : `${tr("payment")} ${t.meta?.receiptNo || ""}`}
                      {canReprint && <span className="text-[10px] font-semibold text-blue-600">🖨 {tr("reprint")}</span>}
                    </div>
                    <div className="truncate text-xs text-slate-400">
                      {t.date}
                      {t.type === "bill" && t.meta?.charge?.metered ? ` · ${t.meta.charge.prevReading}→${t.meta.charge.currentReading}${t.meta.charge.consumption != null ? ` (${t.meta.charge.consumption} L)` : ""}` : ""}
                      {t.type === "payment" && t.meta?.mode ? ` · ${t.meta.mode}` : ""}
                    </div>
                  </div>
                  <span className={`shrink-0 font-medium ${t.type === "bill" ? "text-rose-600" : "text-sky-600"}`}>
                    {t.type === "bill" ? "+" : "−"}{money(t.amount)}
                  </span>
                </button>
                {canCancel && (
                  <button
                    type="button"
                    onClick={() => { if (window.confirm(tr("cancelBillConfirm"))) onCancelBill(consumer, t); }}
                    className="shrink-0 rounded-lg border border-rose-200 px-2 py-1 text-[11px] font-semibold text-rose-600 hover:bg-rose-50"
                  >
                    ✕ {tr("cancelBill")}
                  </button>
                )}
                {canCancelPay && (
                  <button
                    type="button"
                    onClick={() => { if (window.confirm("Cancel this payment? The amount goes back to what they owe.")) onCancelPayment(consumer, t); }}
                    className="shrink-0 rounded-lg border border-rose-200 px-2 py-1 text-[11px] font-semibold text-rose-600 hover:bg-rose-50"
                  >
                    ✕ Cancel payment
                  </button>
                )}
              </div>
            );
          })}
          {allEntries.length > 3 && (
            <button
              type="button"
              onClick={() => setShowAllHistory((v) => !v)}
              className="mt-1 w-full rounded-lg py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-50"
            >
              {showAllHistory ? tr("showLess") : `${tr("showAll")} (${allEntries.length})`}
            </button>
          )}
        </Card>
      )}

      {/* Reading entry */}
      <Card className="p-4">
        {isDisc ? (
          <div className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800 ring-1 ring-amber-200">
            {tr("disconnectedNote")}
          </div>
        ) : consumer.metered ? (
          <div className="space-y-3">
            {reset ? (
              <div className="rounded-xl bg-sky-50 px-3 py-2 ring-1 ring-sky-200">
                <div className="mb-1 text-xs font-semibold text-sky-700">🔄 {tr("meterReset")}</div>
                <Field label={tr("newMeterStart")} hint={tr("newMeterStartHint")}>
                  <input
                    type="number" inputMode="numeric" value={resetStart}
                    onChange={(e) => setResetStart(e.target.value)}
                    className={inputClass}
                  />
                </Field>
              </div>
            ) : (
              <div className="flex items-center justify-between rounded-xl bg-slate-50 px-3 py-2 text-sm ring-1 ring-slate-200">
                <span className="text-slate-500">{tr("prevReading")}</span>
                <span className="font-semibold">{consumer.prevReading}</span>
              </div>
            )}
            <Field label={tr("currReading")}>
              <input
                type="number" inputMode="numeric" value={reading}
                onChange={(e) => setReading(e.target.value)}
                placeholder={reset ? "e.g. 305" : `e.g. ${consumer.prevReading + 10}`}
                className={inputClass + " text-lg"} autoFocus
              />
            </Field>
            {!reset && locks > 0 && (
              <p className="rounded-lg bg-sky-50 px-2 py-1 text-xs text-sky-700 ring-1 ring-sky-200">
                🔄 {locks} {tr("lockReconcile")} (−{(locks * perLock).toLocaleString("en-IN")} L)
              </p>
            )}
            {readingLow && (
              <p className="text-xs text-amber-700">{tr("readingLowMin")}</p>
            )}
            <label className="flex items-center gap-2 text-sm text-slate-600">
              <input type="checkbox" checked={reset} onChange={(e) => setReset(e.target.checked)} className="h-4 w-4 rounded" />
              {tr("meterReset")}
            </label>

            <div className="border-t border-dashed border-slate-200 pt-3">
              <button
                type="button"
                disabled={!!billedThisMonth}
                onClick={() => onGenerate(applyExtras(minimumCharge(tariff), extras))}
                className="w-full rounded-xl border border-amber-300 bg-amber-50 py-2.5 text-sm font-semibold text-amber-800 transition hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {tr("ownerNotHome")}
              </button>
            </div>
          </div>
        ) : (
          <div className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800 ring-1 ring-amber-200">
            {tr("flatNote")}
          </div>
        )}
      </Card>

      {/* Fine / Other charges — can apply to any consumer */}
      <Card className="p-4">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">{tr("extraCharges")}</h3>
        {consumer.fineDue > 0 && (
          <div className="mb-2 rounded-lg bg-amber-50 px-3 py-1.5 text-xs text-amber-700 ring-1 ring-amber-200">
            {tr("finePending")}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label={tr("fine")}>
            <input type="number" inputMode="numeric" value={fine} onChange={(e) => setFine(e.target.value)} placeholder="0" className={inputClass} />
          </Field>
          <Field label={tr("otherCharges")}>
            <input type="number" inputMode="numeric" value={other} onChange={(e) => setOther(e.target.value)} placeholder="0" className={inputClass} />
          </Field>
        </div>
        {Number(other) > 0 && (
          <div className="mt-3">
            <Field label={tr("otherReason")} hint={tr("otherReasonHint")}>
              <input value={otherReason} onChange={(e) => setOtherReason(e.target.value)} className={inputClass} />
            </Field>
          </div>
        )}
      </Card>

      {/* Bill preview */}
      <Card className="p-4">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">{tr("billPreview")}</h3>
        <Line l={tr("consumption")} v={charge.disconnected ? "—" : `${charge.consumption.toLocaleString("en-IN")} L`} />
        <div className="my-2 border-t border-dashed border-slate-200" />
        {charge.parts.map((p, i) => (
          <div key={i} className="py-1">
            <div className="flex items-center justify-between text-sm">
              <span className="text-slate-600">{p.label}</span>
              <span className="font-medium">{money(p.amount)}</span>
            </div>
            {p.detail && <div className="text-xs text-slate-400">{p.detail}</div>}
          </div>
        ))}
        <Line l={tr("waterCharge")} v={money(charge.waterCharge)} />
        <Line l={tr("meterFee")} v={money(charge.meterFee)} />
        {charge.fine > 0 && <Line l={tr("fine")} v={money(charge.fine)} />}
        {charge.other > 0 && <Line l={charge.otherReason ? `${tr("otherCharges")} — ${charge.otherReason}` : tr("otherCharges")} v={money(charge.other)} />}
        <div className="my-2 border-t border-dashed border-slate-200" />
        <Line l={tr("thisBill")} v={money(charge.currentCharge)} />
        {arrears < 0
          ? <Line l={tr("advanceCredit")} v={money(-arrears)} />
          : <Line l={tr("prevArrears")} v={money(arrears)} />}
        {arrInfo && (
          <div className="mb-1 rounded-lg bg-slate-50 px-3 py-1.5">
            {arrInfo.rows.map((r) => (
              <div key={r.key} className="flex items-center justify-between py-0.5 text-xs text-slate-500">
                <span>{r.key === "other" && arrInfo.reason ? `${tr("arr_" + r.key)} — ${arrInfo.reason}` : tr("arr_" + r.key)}</span>
                <span className="font-medium text-slate-600">{money(r.amount)}</span>
              </div>
            ))}
          </div>
        )}
        <div className="my-2 border-t border-dashed border-slate-200" />
        <Line l={tr("totalPayable")} v={money(Math.max(0, totalDue))} bold />
        {totalDue < 0 && <Line l={tr("creditLeft")} v={money(-totalDue)} />}
      </Card>

      {billedThisMonth && (
        <div className="rounded-xl bg-rose-50 p-3 text-center text-sm font-medium text-rose-700 ring-1 ring-rose-200">
          Already billed this month ({billedThisMonth.meta?.billNo}). To re‑bill, cancel that bill first (below).
        </div>
      )}
      <Button className="w-full py-3 text-base" disabled={!canSave || !!billedThisMonth} onClick={() => onGenerate(charge)}>
        {billedThisMonth ? "Already billed this month" : tr("savePrintBill")}
      </Button>
    </div>
  );
}

function Detail({ label, value }) {
  return (
    <div>
      <div className="text-xs text-slate-400">{label}</div>
      <div className="font-medium capitalize text-slate-700">{value}</div>
    </div>
  );
}

function Line({ l, v, bold }) {
  return (
    <div className="flex items-center justify-between py-1 text-sm">
      <span className={bold ? "font-bold" : "text-slate-600"}>{l}</span>
      <span className={bold ? "text-lg font-bold text-blue-700" : "font-medium"}>{v}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// PAYMENT MODAL
// ---------------------------------------------------------------------------
function PaymentModal({ consumer, balance, txns, onClose, onConfirm }) {
  // Suggest a split of the current due (this-month bill first); reader can edit.
  const suggested = splitPaidAmount(consumerCharges(consumer, txns || []), Math.max(0, balance));
  const owed = duesBreakdown(consumer, txns || []).byComponent; // what is owed per charge (reference)
  const [water, setWater] = useState(String(suggested.water || 0));
  const [meter, setMeter] = useState(String(suggested.meter || 0));
  const [fine, setFine] = useState(String(suggested.fine || 0));
  const [other, setOther] = useState(String(suggested.other || 0));
  const [payerName, setPayerName] = useState(consumer.name);
  const [reference, setReference] = useState("");
  const [alliedFor, setAlliedFor] = useState("");
  const [mode, setMode] = useState("Cash");
  const [advance, setAdvance] = useState("0");
  const nW = Number(water) || 0, nM = Number(meter) || 0, nF = Number(fine) || 0, nO = Number(other) || 0, nAdv = Number(advance) || 0;
  const dueValue = nW + nM + nF + nO;        // paid against charges
  const value = dueValue + nAdv;             // total cash received (charges + advance)
  const after = balance - value;

  // Safety checks before saving — they only warn and ask; nothing is saved unless confirmed.
  const nothingDue = balance <= 0;
  const today = new Date().toDateString();
  const sameToday = (txns || []).filter((t) => t.type === "payment" && t.consumerId === consumer.id
    && new Date(t.createdAt).toDateString() === today && Number(t.amount) === value);
  const sameTodayNos = sameToday.map((t) => t.meta?.receiptNo).filter(Boolean).join(", ");
  function confirmAndSave() {
    if (nothingDue && !window.confirm(`Nothing is due for ${consumer.consumerNo}.\n\n${money(value)} will be saved as ADVANCE CREDIT.\n\nSave it?`)) return;
    if (sameToday.length && !window.confirm(`${money(value)} was already recorded today for ${consumer.consumerNo}${sameTodayNos ? ` (${sameTodayNos})` : ""}.\n\nRecord it AGAIN?`)) return;
    onConfirm({ amount: value, split: { water: nW, meter: nM, fine: nF, other: nO }, payerName: payerName.trim() || consumer.name, reference: reference.trim(), mode, alliedFor: alliedFor.trim() });
  }

  return (
    <Modal title="Record Payment" subtitle={`${consumer.name} · ${consumer.consumerNo}`} onClose={onClose}>
      <div className="mb-3 flex items-center justify-between rounded-xl bg-rose-50 px-3 py-2 text-sm ring-1 ring-rose-200">
        <span className="text-slate-600">Current due</span>
        <span className="font-bold text-rose-600">{money(Math.max(0, balance))}</span>
      </div>

      <div className="space-y-3">
        <div className="rounded-xl bg-amber-50 px-3 py-2 ring-1 ring-amber-200">
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-amber-700">Due breakdown (for reference)</div>
          <div className="grid grid-cols-4 gap-1 text-center">
            {[["Water", owed.water], ["Meter", owed.meter], ["Fine", owed.fine], ["Other", owed.other]].map(([lbl, amt]) => (
              <div key={lbl} className="rounded-lg bg-white/70 py-1">
                <div className="text-[10px] uppercase text-slate-400">{lbl}</div>
                <div className="text-sm font-bold text-slate-700">{money(amt || 0)}</div>
              </div>
            ))}
          </div>
        </div>

        <div>
          <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Split the payment (edit as needed)</div>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Water ₹"><input type="number" inputMode="numeric" value={water} onChange={(e) => setWater(e.target.value)} className={inputClass} autoFocus /></Field>
            <Field label="Meter ₹"><input type="number" inputMode="numeric" value={meter} onChange={(e) => setMeter(e.target.value)} className={inputClass} /></Field>
            <Field label="Fine ₹"><input type="number" inputMode="numeric" value={fine} onChange={(e) => setFine(e.target.value)} className={inputClass} /></Field>
            <Field label="Other ₹"><input type="number" inputMode="numeric" value={other} onChange={(e) => setOther(e.target.value)} className={inputClass} /></Field>
          </div>
        </div>
        <div className="rounded-xl bg-sky-50 px-3 py-2 ring-1 ring-sky-200">
          <Field label="Advance ₹" hint="extra paid beyond dues — kept as credit for the next bill">
            <input type="number" inputMode="numeric" value={advance} onChange={(e) => setAdvance(e.target.value)} className={inputClass} />
          </Field>
        </div>
        <div className="flex items-center justify-between rounded-xl bg-emerald-50 px-3 py-2 text-sm ring-1 ring-emerald-200">
          <span className="text-slate-600">Total received (Water + Meter + Fine + Other + Advance)</span>
          <span className="text-lg font-bold text-emerald-700">{money(value)}</span>
        </div>

        <div className="grid grid-cols-3 gap-2">
          {["Cash", "UPI", "Bank"].map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={`rounded-xl border py-2 text-sm font-medium transition ${mode === m ? "border-blue-600 bg-blue-50 text-blue-700" : "border-slate-300 text-slate-600 hover:bg-slate-50"}`}
            >
              {m}
            </button>
          ))}
        </div>

        <Field label="Paid by (if different from consumer)" hint="e.g. paid via son's / tenant's account">
          <input value={payerName} onChange={(e) => setPayerName(e.target.value)} className={inputClass} />
        </Field>

        <Field label="Reference / notes (optional)" hint="UPI txn id, cheque no, remark">
          <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="e.g. UPI 4432 (son's a/c)" className={inputClass} />
        </Field>

        <Field label="Allied charge for (optional)" hint="e.g. new connection, reconnection">
          <input value={alliedFor} onChange={(e) => setAlliedFor(e.target.value)} className={inputClass} />
        </Field>

        <div className={`rounded-xl px-3 py-2 text-sm ring-1 ${after < 0 ? "bg-sky-50 ring-sky-200" : "bg-slate-50 ring-slate-200"}`}>
          {after < 0 ? (
            <span className="text-sky-700">Overpayment — <b>{money(-after)}</b> kept as advance credit.</span>
          ) : (
            <span className="text-slate-600">Balance after payment: <b>{money(after)}</b></span>
          )}
        </div>

        {nothingDue && (
          <div className="rounded-xl bg-rose-50 px-3 py-2 text-sm font-semibold text-rose-700 ring-1 ring-rose-200">
            ⚠️ Nothing is due. Anything saved here becomes advance credit.
          </div>
        )}
        {sameToday.length > 0 && (
          <div className="rounded-xl bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-800 ring-1 ring-amber-200">
            ⚠️ {money(value)} was already recorded today{sameTodayNos ? ` (${sameTodayNos})` : ""}. Make sure this isn't the same payment.
          </div>
        )}
      </div>

      <div className="mt-4 flex gap-2">
        <Button variant="ghost" className="flex-1" onClick={onClose}>Cancel</Button>
        <Button variant="gold" className="flex-1" disabled={value <= 0} onClick={confirmAndSave}>
          Confirm & Print Receipt
        </Button>
      </div>
    </Modal>
  );
}
