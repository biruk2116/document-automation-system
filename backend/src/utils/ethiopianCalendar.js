/**
 * Gregorian (G.C.) -> Ethiopian (E.C.) calendar conversion.
 *
 * Used only to render the auto-injected `generation_date_ec` placeholder — the
 * Ethiopian calendar is ~7-8 years behind Gregorian and its new year (Meskerem 1)
 * falls on Sept 11 (or Sept 12 in the Gregorian year before a Gregorian leap year).
 *
 * This is a standard civil-calendar conversion (day-offset from the Ethiopian new
 * year), accurate for the modern era — it does not attempt to model the historical
 * Julian/Gregorian leap-year drift used by some ecclesiastical calculations.
 */

const ETHIOPIAN_MONTHS = [
  'Meskerem', 'Tikimt', 'Hidar', 'Tahsas', 'Tir', 'Yekatit',
  'Megabit', 'Miazia', 'Ginbot', 'Sene', 'Hamle', 'Nehase', 'Pagume',
];

function isGregorianLeap(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

const ETHIOPIA_TIMEZONE = 'Africa/Addis_Ababa';

function getAddisYmd(gDate) {
  const d = gDate instanceof Date ? gDate : new Date(gDate);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ETHIOPIA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = parseInt(p.value, 10);
  }
  return { gYear: map.year, gMonth: map.month, gDay: map.day };
}

/** Returns { year, month, day, monthName } for the Ethiopian calendar date matching `gDate` in Africa/Addis_Ababa. */
function toEthiopian(gDate) {
  const { gYear, gMonth, gDay } = getAddisYmd(gDate);

  // Ethiopian new year (Meskerem 1) falls on Sept 12 in the Gregorian year immediately
  // preceding a Gregorian leap year, Sept 11 otherwise.
  const newYearDayForYear = (y) => (isGregorianLeap(y + 1) ? 12 : 11);

  const inputDate = new Date(gYear, gMonth - 1, gDay);
  const thisYearNewYear = new Date(gYear, 8, newYearDayForYear(gYear)); // month index 8 = September

  let ethiopianYear;
  let newYearRef;
  if (inputDate >= thisYearNewYear) {
    ethiopianYear = gYear - 7;
    newYearRef = thisYearNewYear;
  } else {
    ethiopianYear = gYear - 8;
    newYearRef = new Date(gYear - 1, 8, newYearDayForYear(gYear - 1));
  }

  const diffDays = Math.round((inputDate - newYearRef) / (1000 * 60 * 60 * 24));
  const ethiopianMonth = Math.min(13, Math.floor(diffDays / 30) + 1);
  const ethiopianDay = diffDays - (ethiopianMonth - 1) * 30 + 1;

  return {
    year: ethiopianYear,
    month: ethiopianMonth,
    day: ethiopianDay,
    monthName: ETHIOPIAN_MONTHS[ethiopianMonth - 1],
  };
}

const ETHIOPIAN_MONTHS_AMHARIC = [
  'መስከረም', 'ጥቅምት', 'ኅዳር', 'ታኅሣሥ', 'ጥር', 'የካቲት',
  'መጋቢት', 'ሚያዝያ', 'ግንቦት', 'ሰኔ', 'ሐምሌ', 'ነሐሴ', 'ጳጉሜ',
];

/** e.g. "Nehase 13, 2018 E.C." */
function formatEthiopianDate(gDate) {
  const { year, day, monthName } = toEthiopian(gDate);
  return `${monthName} ${day}, ${year} E.C.`;
}

/** e.g. "ነሐሴ 13 ቀን 2018 ዓ.ም." */
function formatEthiopianDateAmharic(gDate) {
  const { year, day, month } = toEthiopian(gDate);
  const amharicMonth = ETHIOPIAN_MONTHS_AMHARIC[month - 1] || '';
  return `${amharicMonth} ${day} ቀን ${year} ዓ.ም.`;
}

/** e.g. "August 19, 2026 G.C." */
function formatGregorianDate(gDate) {
  const d = gDate instanceof Date ? gDate : new Date(gDate);
  const formatted = d.toLocaleDateString('en-US', {
    timeZone: ETHIOPIA_TIMEZONE,
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  return `${formatted} G.C.`;
}

function formatEthiopianDateTime(value, opts = {}) {
  if (!value) return '';
  try {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleString('en-US', {
      timeZone: ETHIOPIA_TIMEZONE,
      dateStyle: 'medium',
      timeStyle: 'short',
      ...opts,
    });
  } catch {
    return String(value);
  }
}

module.exports = {
  ETHIOPIA_TIMEZONE,
  toEthiopian,
  formatEthiopianDate,
  formatEthiopianDateAmharic,
  formatGregorianDate,
  formatEthiopianDateTime,
};
