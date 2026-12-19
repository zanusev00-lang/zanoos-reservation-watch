#!/usr/bin/env node
// Zanoos reservation watch — read-only checker.
// Discovers cabins via the site's public `fetch_packages` action, then reads each
// cabin's public price calendar (`room_price_calendar`) plus hotel-wide closed
// dates (`calendar_status`) from https://reserve.zanussev.ir/hotelname/api/app.ajaxer.php
// A night flipping available -> unavailable is recorded as a probable new booking;
// unavailable -> available as a reopening. Price changes alone are not events.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const force = args.has('--force') || process.env.FORCE === '1' || process.env.FORCE === 'true';
const dryRun = args.has('--dry-run');

const config = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'));
const statePath = join(root, 'data', 'state.json');
const state = JSON.parse(await readFile(statePath, 'utf8'));

if (!config.enabled && !force) {
  console.log('Monitoring is disabled (config.json enabled=false). Nothing to do.');
  process.exit(0);
}

const apiUrl = config.apiUrl;
const headers = {
  'user-agent': 'Mozilla/5.0 (compatible; zanoos-reservation-watch/1.0)',
  'content-type': 'application/x-www-form-urlencoded',
  referer: config.siteUrl,
  'x-requested-with': 'XMLHttpRequest',
};

async function api(params) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers,
        body: new URLSearchParams(params),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for action=${params.action}`);
      const data = await res.json();
      if (data.status !== true) throw new Error(`API status!=true for action=${params.action}`);
      return data;
    } catch (err) {
      lastError = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 3000));
    }
  }
  throw lastError;
}

// --- Jalali helpers (via Intl Persian calendar, Asia/Tehran) ---
const jalaliFmt = new Intl.DateTimeFormat('en-u-ca-persian', {
  timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit',
});
function jalaliOf(date) {
  const parts = Object.fromEntries(jalaliFmt.formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.year}/${parts.month}/${parts.day}`;
}
const isoOf = (date) => date.toISOString().slice(0, 10);

// "Today" in Tehran as a Gregorian date at UTC noon (stable for day arithmetic).
function tehranToday() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day, 12));
}

const today = tehranToday();
const horizonDays = config.horizonDays ?? 90;
const end = new Date(today.getTime() + horizonDays * 86400000);
const fromJalali = jalaliOf(today);
const toJalali = jalaliOf(end);

// Map Jalali date -> Gregorian ISO for every day in the horizon.
const gregorianByJalali = {};
for (let i = 0; i <= horizonDays; i++) {
  const d = new Date(today.getTime() + i * 86400000);
  gregorianByJalali[jalaliOf(d)] = isoOf(d);
}

// --- Fetch cabins ---
const packages = await api({
  action: 'fetch_packages',
  request: '{"1":{"number":"1","adult":"1","child":"0"}}',
  hotel_id: config.hotelId,
  entry_date: isoOf(today),
  staying_nights: '1',
  sort_by: '',
  lang: 'fa',
  is_search: 'false',
});
const cabins = [];
for (const pkg of packages.response.packages ?? []) for (const room of pkg.rooms ?? []) cabins.push(room);
for (const room of packages.response.unavailable_rooms ?? []) cabins.push(room);
if (!cabins.length) throw new Error('No cabins returned by fetch_packages');

// Hotel-wide closed dates override per-cabin availability (same rule as the site UI).
const calendarStatus = await api({ action: 'calendar_status', hotel_id: config.hotelId });
const closedDates = new Set(calendarStatus.response.unavailable ?? []);

// --- Build snapshot ---
const snapshot = {};
const cabinSummaries = [];
let totalNights = 0;
let availableNights = 0;
for (const cabin of cabins) {
  const cal = await api({
    action: 'room_price_calendar',
    room_kind_id: String(cabin.room_kind_id),
    diet_code: String(cabin.diet_code),
    hotel_id: config.hotelId,
    from: fromJalali,
    to: toJalali,
  });
  const nights = {};
  for (const [jalaliDate, day] of Object.entries(cal.response.days ?? {})) {
    const gregorian = gregorianByJalali[jalaliDate];
    if (!gregorian) continue; // outside horizon / past
    const available = Boolean(day.available) && !closedDates.has(jalaliDate);
    nights[jalaliDate] = { g: gregorian, a: available ? 1 : 0, p: day.price ?? null };
    totalNights++;
    if (available) availableNights++;
  }
  snapshot[String(cabin.room_kind_id)] = nights;
  cabinSummaries.push({
    id: String(cabin.room_kind_id),
    name: cabin.label,
    dietCode: cabin.diet_code,
    nights: Object.keys(nights).length,
    availableNights: Object.values(nights).filter((n) => n.a).length,
  });
}

const now = new Date();
const nowIso = now.toISOString();
// First enabled run (including re-enabling after a stop) records a fresh
// baseline so existing unavailability is never reported as new bookings.
const isBaseline =
  !state.baselineAt ||
  !Object.keys(state.snapshot ?? {}).length ||
  (config.enabled && state.enabled !== true);

// --- Diff against previous snapshot ---
const events = [];
if (!isBaseline) {
  for (const cabin of cabinSummaries) {
    const before = state.snapshot[cabin.id] ?? {};
    const after = snapshot[cabin.id] ?? {};
    const flips = [];
    for (const [jalaliDate, night] of Object.entries(after)) {
      const prev = before[jalaliDate];
      if (!prev || prev.a === night.a) continue; // only dates present in both
      flips.push({ jalaliDate, gregorian: night.g, type: night.a ? 'reopened' : 'booked', price: night.p });
    }
    flips.sort((x, y) => x.gregorian.localeCompare(y.gregorian));
    // Group consecutive nights of the same type into one event.
    let group = null;
    const flush = () => { if (group) events.push(group); group = null; };
    for (const flip of flips) {
      const prevDay = group ? new Date(Date.parse(group.toGregorian) + 86400000).toISOString().slice(0, 10) : null;
      if (group && group.type === flip.type && prevDay === flip.gregorian) {
        group.to = flip.jalaliDate;
        group.toGregorian = flip.gregorian;
        group.nights++;
        group.priceTotal = (group.priceTotal ?? 0) + (flip.price ?? 0);
      } else {
        flush();
        group = {
          id: `${nowIso}-${cabin.id}-${flip.gregorian}-${flip.type}`,
          at: nowIso,
          type: flip.type,
          cabinId: cabin.id,
          cabinName: cabin.name,
          from: flip.jalaliDate,
          to: flip.jalaliDate,
          fromGregorian: flip.gregorian,
          toGregorian: flip.gregorian,
          nights: 1,
          priceTotal: flip.price ?? null,
        };
      }
    }
    flush();
  }
}

const coverageDates = Object.values(snapshot).flatMap((nights) => Object.keys(nights)).sort();
const newState = {
  enabled: Boolean(config.enabled),
  baselineAt: isBaseline ? nowIso : state.baselineAt,
  lastCheckAt: nowIso,
  nextCheckAt: config.enabled ? new Date(now.getTime() + 30 * 60000).toISOString() : null,
  coverage: {
    from: coverageDates[0] ?? fromJalali,
    to: coverageDates[coverageDates.length - 1] ?? toJalali,
    horizonDays,
    cabins: cabinSummaries.length,
    nights: totalNights,
    availableNights,
  },
  cabins: cabinSummaries,
  snapshot,
  checks: [
    { at: nowIso, result: isBaseline ? 'baseline' : 'ok', changes: events.length },
    ...(state.checks ?? []),
  ].slice(0, 200),
  events: [...events, ...(state.events ?? [])].slice(0, 500),
};

console.log(JSON.stringify({
  baseline: isBaseline,
  cabins: cabinSummaries.map((c) => `${c.id} ${c.name} nights=${c.nights} available=${c.availableNights}`),
  coverage: newState.coverage,
  newEvents: events,
}, null, 2));

if (dryRun) {
  console.log('Dry run: state.json not written.');
} else {
  await writeFile(statePath, JSON.stringify(newState, null, 2) + '\n');
  console.log('Wrote data/state.json');
  // Probable new bookings -> notify.md, which the workflow turns into a
  // GitHub issue assigned to the repo owner (GitHub then notifies them).
  const booked = events.filter((e) => e.type === 'booked');
  if (booked.length) {
    const lines = booked.map((e) => {
      const price = e.priceTotal ? `، مبلغ تقریبی ${e.priceTotal.toLocaleString('fa-IR')} تومان` : '';
      return `- **${e.cabinName}**: ورود ${e.from}، ${e.nights} شب (آخرین شب ${e.to})${price}`;
    });
    const body = [
      'احتمال رزرو جدید در سایت رزرو زانوس تشخیص داده شد:',
      '',
      ...lines,
      '',
      'این تشخیص از تکمیل‌شدن شب‌های آزاد در سایت عمومی است و ممکن است رزرو آفلاین یا بستن دستی ظرفیت هم باشد؛ نام مهمان در سایت عمومی دیده نمی‌شود.',
      '',
      'داشبورد: https://zanusev00-lang.github.io/zanoos-reservation-watch/',
    ].join('\n');
    await writeFile(join(root, 'notify.md'), body + '\n');
    console.log(`Wrote notify.md with ${booked.length} booked event(s).`);
  }
}
