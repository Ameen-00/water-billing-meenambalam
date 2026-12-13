import { useEffect } from "react";
import { QRCodeSVG } from "qrcode.react";
import { scheme, money, upiUri, amountInWords, readerLabel } from "./billing";
import { Button, Modal } from "./ui";
import { useLang } from "./i18n";

function L({ l, r, bold }) {
  return (
    <div className={`flex justify-between gap-2 ${bold ? "text-[14px] font-bold" : ""}`}>
      <span className="text-left">{l}</span>
      <span className="text-right">{r}</span>
    </div>
  );
}

function Dashed() {
  return <div className="my-1 border-t border-dashed border-slate-400" />;
}

// Keep dates short so a line never wraps on 48mm paper: "21 Jul 2026" -> "21 Jul 26"
function shortDate(d) {
  return String(d || "").replace(/\s(\d{2})(\d{2})$/, " $2");
}

function Head({ title }) {
  return (
    <div className="text-center">
      <div className="text-[13px] font-bold leading-tight">{scheme.malayalamName}</div>
      <div className="text-[13px] font-bold leading-tight">{scheme.name}</div>
      <div className="text-[10px]">{scheme.subtitle}</div>
      <div className="text-[10px]">Ph: {scheme.phone}</div>
      <div className="mt-1 inline-block rounded bg-black px-2 text-[12px] font-bold tracking-wider text-white">{title}</div>
    </div>
  );
}

// Pay-by-UPI QR sized for 58mm thermal paper: big (~40mm), a white quiet zone
// that scanners need, and hard pixel edges so the printer doesn't smear grey.
function PayQR({ value }) {
  return <QRCodeSVG value={value} size={150} level="M" marginSize={4} shapeRendering="crispEdges" />;
}

// Stamp for reprints of an older bill/receipt (amounts are as of that date).
function Duplicate({ what }) {
  return (
    <div className="mt-1 text-center">
      <div className="inline-block border border-black px-1 text-[11px] font-bold tracking-wider">DUPLICATE COPY</div>
      <div className="text-[9px] leading-tight">Old {what} — amounts as on that date. Check current due before paying.</div>
    </div>
  );
}

function Paper({ children }) {
  return (
    <div
      id="receipt-print"
      className="mx-auto bg-white p-3 font-mono text-[12px] font-medium leading-snug text-black shadow-inner ring-1 ring-slate-200"
      style={{ width: "48mm" }}
    >
      {children}
    </div>
  );
}

export function BillReceipt({ data }) {
  const { consumer, charge, billNo, arrears, totalDue, date, dueNoFine, dueWithFine, readerName, currReadingDate, prevReadingDate, arrearsInfo, duplicate } = data;
  const arrLabel = { water: "Water", meter: "Meter", other: "Other", fine: "Fine" };
  const qr = upiUri({ amount: totalDue, note: consumer.consumerNo });
  // Paid ahead: show "Advance credit" / "Credit left" instead of minus amounts.
  const payable = Math.max(0, totalDue);
  return (
    <Paper>
      <Head title="WATER BILL / NOTICE" />
      {duplicate && <Duplicate what="bill" />}
      <Dashed />
      <L l="Bill No" r={billNo} />
      <L l="Date" r={date} />
      <L l="Con. No" r={consumer.consumerNo} />
      <L l="Name" r={consumer.name} />
      {consumer.address && <div className="text-[10px] leading-tight">{consumer.address}</div>}
      {consumer.phone && <L l="Mobile" r={consumer.phone} />}
      <L l="Meter" r={consumer.meterNo} />
      <Dashed />
      {charge.disconnected ? (
        <L l="Connection" r="Disconnected" />
      ) : charge.absent ? (
        <>
          <L l="Reading" r="not taken" />
          <div className="text-[10px]">Owner not home — minimum charge</div>
        </>
      ) : charge.metered ? (
        <>
          {/* short labels + short dates so nothing wraps on 48mm paper */}
          <L
            l="Prev"
            r={`${charge.prevReading}${prevReadingDate && prevReadingDate !== "—" ? "  " + shortDate(prevReadingDate) : ""}`}
          />
          <L l="Curr" r={`${charge.currentReading}  ${shortDate(currReadingDate)}`} />
          {charge.meterReset && <L l="" r="(meter reset)" />}
          <L l="Used" r={`${charge.consumption.toLocaleString("en-IN")} L`} />
        </>
      ) : (
        <L l="Connection" r="Flat-rate (no meter)" />
      )}
      <Dashed />
      {charge.parts.map((p, i) => (
        <div key={i}>
          <L l={p.label} r={money(p.amount)} />
          {p.detail && <div className="pl-1 text-[10px]">{p.detail}</div>}
        </div>
      ))}
      <L l="Water charge" r={money(charge.waterCharge)} />
      <L l="Meter fee" r={money(charge.meterFee)} />
      {charge.fine > 0 && <L l="Fine" r={money(charge.fine)} />}
      {charge.other > 0 && <L l={charge.otherReason ? `Other (${charge.otherReason})` : "Other charges"} r={money(charge.other)} />}
      {charge.season && <L l="Season" r={charge.season} />}
      <Dashed />
      <L l="This bill" r={money(charge.currentCharge)} bold />
      {arrears < 0 ? <L l="Advance credit" r={money(-arrears)} /> : <L l="Arrears" r={money(arrears)} />}
      {arrearsInfo && arrearsInfo.rows.map((r) => (
        <div key={r.key} className="flex justify-between pl-2 text-[10px]">
          <span>· {arrLabel[r.key]}{r.key === "other" && arrearsInfo.reason ? ` (${arrearsInfo.reason})` : ""}</span>
          <span>{money(r.amount)}</span>
        </div>
      ))}
      <Dashed />
      <L l="TOTAL PAYABLE" r={money(payable)} bold />
      <div className="mt-1 text-[10px] italic">({amountInWords(payable)})</div>
      {totalDue < 0 && <L l="Credit left" r={money(-totalDue)} />}
      <Dashed />
      <div className="text-[10px]">
        <div>Pay by {dueNoFine} — no fine</div>
        <div>Pay by {dueWithFine} — with fine</div>
      </div>
      {scheme.showUpi && payable > 0 && !duplicate && (
        <>
          <Dashed />
          <div className="flex flex-col items-center gap-0.5 py-0.5">
            <PayQR value={qr} />
            <div className="text-center text-[10px] font-semibold">Scan to pay · UPI · {scheme.upi.vpa}</div>
          </div>
        </>
      )}
      <Dashed />
      {readerName && <div className="text-[10px]">Reader: {readerLabel(readerName)}</div>}
      <div className="mt-1 text-[10px]">Signature: ____________</div>
      <div className="text-center text-[10px]">Thank you!</div>
    </Paper>
  );
}

export function PaymentReceipt({ data }) {
  const { consumer, amount, payerName, reference, mode, receiptNo, balanceAfter, date, alliedFor, spotBillNo, lastCharge, duplicate } = data;
  const remaining = balanceAfter > 0 ? balanceAfter : 0;
  const credit = balanceAfter < 0 ? -balanceAfter : 0;
  return (
    <Paper>
      <Head title="RECEIPT" />
      {duplicate && <Duplicate what="receipt" />}
      <Dashed />
      <L l="Receipt No" r={receiptNo} />
      <L l="Date" r={date} />
      <L l="Con. No" r={consumer.consumerNo} />
      {spotBillNo && <L l="Spot Bill No" r={spotBillNo} />}
      <L l="From" r={payerName || consumer.name} />
      <Dashed />
      <L l="Received Rs" r={money(amount)} bold />
      <L l="Mode" r={mode} />
      {payerName && payerName !== consumer.name && <L l="(for)" r={consumer.name} />}
      {reference && <L l="Ref" r={reference} />}
      {alliedFor && <L l="Allied for" r={alliedFor} />}
      <Dashed />
      {credit > 0 ? <L l="Advance credit" r={money(credit)} bold /> : <L l="Balance due" r={money(remaining)} bold />}
      {lastCharge && (
        <>
          <Dashed />
          <div className="text-[10px] font-bold">Bill charges (ref)</div>
          <L l="Water charge" r={money(lastCharge.waterCharge)} />
          <L l="Meter fee" r={money(lastCharge.meterFee)} />
          <L l="Total" r={money(lastCharge.currentCharge)} bold />
        </>
      )}
      <div className="mt-1 text-[10px] italic">({amountInWords(amount)} received)</div>
      <Dashed />
      <div className="text-center text-[11px] font-bold tracking-wider">✓ PAID</div>
      {scheme.showUpi && remaining > 0 && !duplicate && (
        <div className="mt-1 flex flex-col items-center gap-1">
          <PayQR value={upiUri({ amount: remaining, note: consumer.consumerNo })} />
          <div className="text-[10px]">Scan to pay balance</div>
        </div>
      )}
      <Dashed />
      <div className="text-center text-[10px]">Cashier ______</div>
    </Paper>
  );
}

// Print ONLY the receipt, in its own clean page. Nothing from the app layout is
// on that page, so it can't truncate, duplicate, or leave a big blank gap.
// We INLINE all CSS text (not <link>s) so there is no async stylesheet load to
// race against — every phone renders identically before printing.
function printReceipt() {
  const node = document.getElementById("receipt-print");
  if (!node) { window.print(); return; }

  let css = "";
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      css += Array.from(sheet.cssRules).map((r) => r.cssText).join("\n") + "\n";
    } catch { /* cross-origin sheet — skip */ }
  }

  const html =
    '<!doctype html><html><head><meta charset="utf-8"><style>' + css +
    '\nhtml,body{margin:0 !important;padding:0 !important;background:#fff}' +
    '#receipt-print{position:static !important;top:auto !important;left:auto !important;' +
    'width:48mm !important;margin:0 !important;padding:1mm 1.5mm !important;' +
    'box-shadow:none !important;outline:none !important;--tw-ring-shadow:0 0 #0000 !important;visibility:visible !important}' +
    '#receipt-print *{visibility:visible !important}' +
    '</style></head><body>' + node.outerHTML + '</body></html>';

  // Real width so the slip lays out (and measures) correctly at 48mm.
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.cssText = "position:fixed;right:0;bottom:0;width:58mm;height:10px;border:0;opacity:0;";
  document.body.appendChild(iframe);
  const doc = iframe.contentWindow.document;
  doc.open(); doc.write(html); doc.close();
  setTimeout(() => {
    // Measure the rendered slip and force ONE page exactly that tall. Phones that
    // ignore "size:auto" (Poco/MIUI/HyperOS) split a long strip into pages and
    // print only page 1 (cut at "Prev"); an explicit single-page height stops that.
    const r = doc.getElementById("receipt-print");
    const px = r ? r.getBoundingClientRect().height : 0;
    const mm = Math.max(40, Math.ceil((px / 96) * 25.4) + 3);
    const st = doc.createElement("style");
    st.textContent = "@page{size:58mm " + mm + "mm;margin:0}";
    doc.head.appendChild(st);
    iframe.style.height = Math.ceil(px) + "px";
    try { iframe.contentWindow.focus(); iframe.contentWindow.print(); }
    catch { window.print(); }
    setTimeout(() => iframe.remove(), 3000);
  }, 300);
}

export function ReceiptModal({ receipt, onClose, onPay }) {
  const { t } = useLang();
  const isBill = receipt.kind === "bill";

  // Thermal roll: explicit width + AUTO length = one continuous strip. 58mm
  // matches the physical roll so it lines up with the driver's 58mm setting and
  // the WHOLE bill prints (48mm fought the driver and truncated it at "Prev").
  // Removed on close so A4 report printing still works.
  useEffect(() => {
    document.body.classList.add("printing-receipt");
    const style = document.createElement("style");
    style.textContent = "@page { size: 58mm auto; margin: 0; }";
    document.head.appendChild(style);
    return () => {
      document.body.classList.remove("printing-receipt");
      style.remove();
    };
  }, []);
  return (
    <Modal
      title={receipt.data.reprint
        ? (isBill ? `Copy of bill ${receipt.data.billNo || ""}` : `Copy of receipt ${receipt.data.receiptNo || ""}`)
        : (isBill ? "Bill Ready" : "Payment Received")}
      subtitle={`${receipt.data.consumer.name} · ${receipt.data.consumer.consumerNo}`}
      onClose={onClose}
    >
      <div className="max-h-[55vh] overflow-y-auto rounded-2xl bg-slate-100 p-4">
        {isBill ? <BillReceipt data={receipt.data} /> : <PaymentReceipt data={receipt.data} />}
      </div>
      <div className="mt-4 flex gap-2">
        <Button variant="ghost" className="flex-1" onClick={onClose}>Close</Button>
        <Button className="flex-1" onClick={printReceipt}>🖨 Print</Button>
      </div>
      {/* Only right after a NEW bill — a reprinted (possibly already paid) bill must not invite a second payment. */}
      {isBill && onPay && !receipt.data.reprint && (
        <Button variant="gold" className="mt-2 w-full" onClick={() => onPay(receipt.data.consumer)}>
          💵 {t("recordPayment")}
        </Button>
      )}
      <p className="mt-2 text-center text-xs text-slate-400">
        On the reader's phone, Print sends this to the Bluetooth printer via RawBT.
      </p>
    </Modal>
  );
}
