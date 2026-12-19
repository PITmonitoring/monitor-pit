// Silnik obliczen PIT. Czyste funkcje, bez zaleznosci i bez dostepu do sieci.
export const PARAMS_2026 = Object.freeze({
  year: 2026, threshold: 120000, rateLow: 0.12, rateHigh: 0.32,
  reduction: 3600, ikzeLimit: 11304, zfssExempt: 1000,
});

const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
// Zaokraglenie do pelnych zlotych: 50 gr i wiecej w gore.
export const roundZl = (x) => Math.floor(r2(x) + 0.5);

// Podatek roczny od podstawy opodatkowania (skala).
export function annualTax(baseRaw, p = PARAMS_2026) {
  const base = Math.max(0, roundZl(baseRaw));
  const lowPart = Math.min(base, p.threshold);
  const highPart = Math.max(0, base - p.threshold);
  const raw = Math.max(0, p.rateLow * lowPart - p.reduction) + p.rateHigh * highPart;
  return { base, lowPart, highPart, tax: roundZl(raw), usedPct: r2((base / p.threshold) * 100) };
}

// Przychod z wyplaty. Skladnik zwolniony (pitExempt) pomijamy; ZFS liczymy z rocznym limitem.
export function taxableIncome(components, zfss = { remaining: 0 }) {
  let income = 0;
  for (const c of components) {
    if (c.pitExempt) continue;
    if (c.category === 'zfss') {
      const used = Math.min(zfss.remaining, c.amount);
      zfss.remaining -= used;
      income += c.amount - used;
    } else income += c.amount;
  }
  return r2(income);
}

// Podstawa opodatkowania wyplaty = przychod - koszty - skladki spoleczne (bez zdrowotnej).
export function paymentBase(payment, zfss) {
  const income = taxableIncome(payment.components, zfss);
  return r2(income - (payment.costs || 0) - (payment.social || 0));
}

export const controlAdvance = (base, pit2Reduction = 0, rate = 0.12) =>
  Math.max(0, roundZl(rate * roundZl(base) - pit2Reduction));

// Porownanie z paskiem. Nie zmienia danych, tylko zwraca status.
export function compareValue(control, actual, tolerance = 1) {
  const diff = r2(control - actual);
  const status = diff === 0 ? 'ok' : Math.abs(diff) <= tolerance ? 'rounding' : 'warning';
  return { control, actual, diff, status };
}

export function calculateYear(payments, { deductions = [], includeForecast = true, params = PARAMS_2026 } = {}) {
  const used = payments
    .filter((x) => includeForecast || x.kind !== 'forecast')
    .sort((a, b) => a.date.localeCompare(b.date));
  const zfss = { remaining: params.zfssExempt };
  const months = {};
  let totalBase = 0, totalIncome = 0, advances = 0;
  for (const x of used) {
    const income = taxableIncome(x.components, zfss);
    const b = r2(income - (x.costs || 0) - (x.social || 0));
    totalIncome += income;
    totalBase += b;
    advances += x.advance || 0;
    const m = x.date.slice(0, 7);
    months[m] = r2((months[m] || 0) + b);
  }
  let cum = 0, thresholdMonth = null;
  const cumulative = Object.keys(months).sort().map((m) => {
    cum = r2(cum + months[m]);
    if (thresholdMonth === null && cum > params.threshold) thresholdMonth = m;
    return { month: m, base: months[m], cumulative: cum };
  });
  const ikze = Math.min(deductions.filter((d) => d.type === 'ikze').reduce((s, d) => s + d.amount, 0), params.ikzeLimit);
  const baseAfter = r2(totalBase - ikze);
  const t = annualTax(baseAfter, params);
  return {
    totalIncome: r2(totalIncome), totalBase: r2(totalBase), ikzeDeducted: ikze, baseAfterDeductions: baseAfter,
    ...t, advances: r2(advances), difference: r2(t.tax - advances), // >0 doplata, <0 nadplata
    thresholdMonth, cumulative,
    trace: [
      ['suma podstaw z wyplat', r2(totalBase)], ['odliczenie IKZE', ikze],
      ['podstawa po odliczeniach (zaokr.)', t.base], ['podatek roczny', t.tax],
      ['suma zaliczek', r2(advances)], ['dopłata (+) / nadpłata (-)', r2(t.tax - advances)],
    ],
  };
}

// ---- Prognozy i symulacje ----
const estAdvance = (base, kind, pit2) => Math.max(0, roundZl(0.12 * roundZl(base) - (kind === 'etat' && pit2 ? 300 : 0)));
// Scenariusze: etat bez zmian, zlecenia jako odsetek dotychczasowej sredniej miesiecznej.
export const SCENARIOS = Object.freeze({
  ostrozny: { etat: 1, zlecenie: 0.5 }, realistyczny: { etat: 1, zlecenie: 1 }, optymistyczny: { etat: 1, zlecenie: 1.5 },
});

// Rzeczywiste wyplaty + reczne prognozy + ekstrapolacja pozostalych miesiecy (srednia miesieczna platnika x wspolczynnik).
// ZFSS i inne jednorazowe swiadczenia nie sa ekstrapolowane. Wpisy 'forecast' sa zawsze wliczane.
export function projectYear(payments, { year, asOf, factors = { etat: 1, zlecenie: 1 }, deductions = [], params = PARAMS_2026 }) {
  const actual = payments.filter((x) => x.kind === 'actual' && x.date <= asOf);
  const manual = payments.filter((x) => x.kind === 'forecast').map((x) =>
    x.advance ? x : { ...x, advance: estAdvance(paymentBase(x, { remaining: params.zfssExempt }), x.payerKind, x.pit2) });
  const last = actual.reduce((m, x) => (x.date > m ? x.date : m), '');
  const elapsed = last ? +last.slice(5, 7) : 0;
  const recurring = (x) => paymentBase({ ...x, components: x.components.filter((c) => c.category !== 'zfss') }, { remaining: 0 });
  const byPayer = {};
  for (const x of actual) {
    const k = x.payerId ?? 'x';
    (byPayer[k] ??= { kind: x.payerKind, pit2: x.pit2, sum: 0 }).sum += recurring(x);
  }
  const manualKeys = new Set(manual.map((x) => `${x.payerId ?? 'x'}|${x.date.slice(0, 7)}`));
  const synth = [];
  for (const [k, v] of Object.entries(byPayer)) {
    const base = r2((v.sum / elapsed) * (factors[v.kind] ?? 1));
    for (let m = elapsed + 1; m <= 12; m++) {
      const mm = `${year}-${String(m).padStart(2, '0')}`;
      if (manualKeys.has(`${k}|${mm}`)) continue;
      synth.push({ date: `${mm}-28`, kind: 'forecast', components: [{ name: 'prognoza', amount: base }], costs: 0, social: 0, advance: estAdvance(base, v.kind, v.pit2) });
    }
  }
  return calculateYear([...actual, ...manual, ...synth], { deductions, params });
}

// Wplyw dodatkowego przychodu na podatek roczny. Zalozenia: premia obciazona skladkami pracownika 13,71%
// (bez zdrowotnej, ktora nie obniza podstawy); zlecenie z 20% kosztow, bez skladek spolecznych.
export function simulateExtra(payments, extra, opts) {
  const { type, amount, date } = extra;
  const social = type === 'premia' ? r2(amount * 0.1371) : 0;
  const costs = type === 'zlecenie' ? r2(amount * 0.2) : 0;
  const added = { date, kind: 'forecast', components: [{ name: 'symulacja', amount }], costs, social, advance: 1 };
  const before = projectYear(payments, opts), after = projectYear([...payments, added], opts);
  const extraBase = r2(amount - social - costs);
  return { extraBase, baseBefore: before.base, baseAfter: after.base, taxBefore: before.tax, taxAfter: after.tax,
    deltaTax: after.tax - before.tax, marginalPct: r2(((after.tax - before.tax) / amount) * 100) };
}
