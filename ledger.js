// The money rules for TallyUp: winnings, who owes whom, currency conversion
// and settling up. No page code, so every rule can be tested on its own.

export const STORAGE_KEY = "tallyup.v1";
const BACKUP_FORMAT = "tallyup-backup-1";
// A file with every book in it (see buildBooksBackup).
const BOOKS_BACKUP_FORMAT = "tallyup-books-1";
const RECORD_TYPES = ["card", "bet", "split", "payment"];
// "pending": recorded before the game, the result is filled in later.
const BET_RESULTS = ["pending", "win", "lose", "cashout"];

// The kinds of record a book can be set to keep, in the order their buttons show.
export const BOOK_TYPES = ["card", "bet", "split"];

// The kinds a book keeps: the ones chosen for it, or all of them for a book
// (or backup) from before they could be chosen.
export function bookTypes(settings) {
  const chosen = Array.isArray(settings?.types) ? BOOK_TYPES.filter((type) => settings.types.includes(type)) : [];
  return chosen.length ? chosen : BOOK_TYPES;
}

export function emptyBook() {
  return { members: [], records: [], settings: { lang: "zh", currency: "CNY" }, rates: null };
}

// Rounds to cents, so 0.1 + 0.2 shows as 0.3. A half cent rounds away from
// zero either way (0.125 is 0.13 and -0.125 is -0.13), so a win and the same
// loss stay equal; Math.round alone would make -0.125 into -0.12. Never -0.
export function roundMoney(amount) {
  const cents = Math.round((Math.abs(amount) + Number.EPSILON) * 100);
  return amount < 0 && cents ? -cents / 100 : cents / 100;
}

// Reads what someone typed as an amount, or NaN if it isn't one. Accepts
// "12", "12.5", "1,200", full-width digits like "３０", and a decimal comma
// ("12,5" is 12.5, never 125). decimalMark is the language's own: with ","
// (Spanish), "1.200" is twelve hundred and "1,2" is one point two. Rounded
// to cents.
export function parseAmount(text, decimalMark = ".") {
  const cleaned = String(text ?? "").normalize("NFKC").replace(/\s/g, "");
  if (!/^[\d.,]*\d[\d.,]*$/.test(cleaned)) {
    return NaN;
  }
  const lastDot = cleaned.lastIndexOf(".");
  const lastComma = cleaned.lastIndexOf(",");
  let decimalAt = -1;
  if (lastDot >= 0 && lastComma >= 0) {
    // Both marks: the last one is the decimal point, as in 1.234,56 or 1,234.56.
    decimalAt = Math.max(lastDot, lastComma);
  } else if (lastDot >= 0 || lastComma >= 0) {
    const mark = lastDot >= 0 ? "." : ",";
    const at = cleaned.lastIndexOf(mark);
    const usedOnce = cleaned.indexOf(mark) === at;
    // One mark before exactly three digits groups thousands, unless it's this
    // language's decimal mark.
    const groupsThousands = cleaned.length - at - 1 === 3 && mark !== decimalMark;
    if (usedOnce && !groupsThousands) {
      decimalAt = at;
    }
  }
  const whole = decimalAt >= 0 ? cleaned.slice(0, decimalAt) : cleaned;
  const fraction = decimalAt >= 0 ? cleaned.slice(decimalAt + 1) : "";
  // Any marks left in the whole number must group it in threes: 1,200 or 1.200.000.
  if (!/^(\d*|\d{1,3}([.,]\d{3})+)$/.test(whole) || !/^\d*$/.test(fraction)) {
    return NaN;
  }
  return roundMoney(Number(`${whole.replace(/[.,]/g, "") || "0"}.${fraction || "0"}`));
}

export function isRealDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text ?? "");
  if (!match) {
    return false;
  }
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(0);
  date.setFullYear(year, month - 1, day);
  return year >= 1 && date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

// The local calendar date as YYYY-MM-DD.
export function localDateKey(date) {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// What one bet means for the person who placed it. The max payout includes
// the stake (Thomas, 2026-11-11), so a win gains the payout minus the stake,
// a loss loses the stake, and a cash out gains (or loses) the cash-out amount
// minus the stake. A bet still waiting for its result is worth 0 so far.
export function betResult({ stake, payout, result, cashout }) {
  if (result === "pending") {
    return 0;
  }
  if (result === "win") {
    return roundMoney(payout - stake);
  }
  if (result === "lose") {
    return roundMoney(-stake);
  }
  return roundMoney(cashout - stake);
}

// Whether a record is a bet still waiting for its result.
export function isPending(record) {
  return record.type === "bet" && record.result === "pending";
}

// Each member's win (+) or loss (-) from one record, in the record's
// currency. An AA split is spending and a payment is paying back, not
// winning, so neither counts for anybody; nor does a bet waiting for its result.
export function recordWinnings(record) {
  if (record.type === "card") {
    return { ...record.amounts };
  }
  if (record.type === "bet" && !isPending(record)) {
    return { [record.bettorId]: betResult(record) };
  }
  return {};
}

// What each member should receive (+) or pay (-) because of one record.
// Bets are settled afterwards between the bettor and the account holder: the
// holder pays out a gain and collects a loss. A bet on the holder's own
// account needs no transfer, and one waiting for its result none yet.
export function recordBalances(record) {
  if (record.type === "card") {
    return { ...record.amounts };
  }
  if (record.type === "bet") {
    if (record.bettorId === record.holderId || isPending(record)) {
      return {};
    }
    const result = betResult(record);
    return { [record.bettorId]: result, [record.holderId]: roundMoney(-result) };
  }
  // A payment ("已付" on the settle page): the payer has paid part of what
  // they owe, so they owe that much less and the receiver is owed that much less.
  if (record.type === "payment") {
    return { [record.fromId]: record.amount, [record.toId]: roundMoney(-record.amount) };
  }
  // AA split: the payer is owed the whole amount, and each person in the
  // split owes their share (the payer too, if they're in it). Everything is
  // in cents so nothing is lost to rounding.
  const balances = { [record.payerId]: Math.round(record.amount * 100) };
  for (const [id, cents] of Object.entries(shareCents(record))) {
    balances[id] = (balances[id] ?? 0) - cents;
  }
  for (const id of Object.keys(balances)) {
    balances[id] = balances[id] / 100;
  }
  return balances;
}

// What each person in an AA split spends: their share, in the record's
// currency. Empty for any other kind of record.
export function recordShares(record) {
  if (record.type !== "split") {
    return {};
  }
  return Object.fromEntries(Object.entries(shareCents(record)).map(([id, cents]) => [id, cents / 100]));
}

// Each share of an AA split in cents: as typed in, or equal shares where the
// cents left over go one each to the payer first, then in order, so ¥100
// three ways is 33.34 for the payer and 33.33 for the others.
function shareCents(record) {
  if (record.shares) {
    return Object.fromEntries(Object.entries(record.shares).map(([id, share]) => [id, Math.round(share * 100)]));
  }
  const cents = Math.round(record.amount * 100);
  const people = [...record.participantIds].sort((a, b) => (b === record.payerId) - (a === record.payerId));
  const baseShare = Math.floor(cents / people.length);
  let leftover = cents - baseShare * people.length;
  const shares = {};
  for (const id of people) {
    shares[id] = baseShare + (leftover > 0 ? 1 : 0);
    leftover -= 1;
  }
  return shares;
}

// The smallest and largest share in an equal AA split, as recordBalances
// works them out: [30, 30] for ¥90 three ways, [66.66, 66.67] for ¥200,
// where the cents left over go one each to the payer first.
export function equalShareRange(record) {
  const cents = Math.round(record.amount * 100);
  const base = Math.floor(cents / record.participantIds.length);
  const extra = cents % record.participantIds.length ? 1 : 0;
  return [base / 100, (base + extra) / 100];
}

// rates: { base: "EUR", rates: { USD: 1.08, CNY: 7.7, ... } }, meaning
// 1 unit of base equals that many of each currency. Returns null when a rate
// isn't known, so a missing rate is never treated as 1 or 0.
export function convert(amount, from, to, rates) {
  if (from === to) {
    return amount;
  }
  const rateOf = (code) => (rates && code === rates.base ? 1 : rates?.rates?.[code]);
  const fromRate = rateOf(from);
  const toRate = rateOf(to);
  if (!fromRate || !toRate) {
    return null;
  }
  return (amount / fromRate) * toRate;
}

// A record in another currency can carry lockedRates, the rates (same shape)
// from the day it was saved, so its converted amount stays the same when the
// rates change later. Without them, or if they can't convert this pair, the
// current rates are used.
export function convertRecord(amount, record, to, rates) {
  const locked = convert(amount, record.currency, to, record.lockedRates);
  return Number.isFinite(locked) ? locked : convert(amount, record.currency, to, rates);
}

// True when the record's own locked rates convert it into this currency.
export function hasLockedRate(record, to) {
  return record.currency !== to && Number.isFinite(convert(1, record.currency, to, record.lockedRates));
}

// Adds up, per member, the amounts that pick(record) gives, converted to one
// currency. Records whose currency can't be converted are listed in missing.
export function sumByMember(records, pick, currency, rates) {
  const totals = {};
  const missing = new Set();
  for (const record of records) {
    for (const [id, amount] of Object.entries(pick(record))) {
      const converted = convertRecord(amount, record, currency, rates);
      if (converted === null) {
        missing.add(record.currency);
        continue;
      }
      totals[id] = (totals[id] ?? 0) + converted;
    }
  }
  return { totals: roundTogether(totals), missing: [...missing] };
}

// Rounds each total to the cent so that together they still add up to their
// rounded sum. Rounding each on its own can leave a cent over after
// converting currencies: someone owed ¥481.58 while the others owe ¥481.57
// between them. The spare cents go to the totals that rounding moved most.
function roundTogether(exact) {
  const ids = Object.keys(exact);
  const cents = ids.map((id) => Math.round(roundMoney(exact[id]) * 100));
  const target = Math.round(roundMoney(ids.reduce((sum, id) => sum + exact[id], 0)) * 100);
  let spare = target - cents.reduce((sum, value) => sum + value, 0);
  // How far rounding moved each total down, in cents (negative when up).
  const movedDown = ids.map((id, i) => exact[id] * 100 - cents[i]);
  const order = ids.map((id, i) => i).sort((a, b) => (spare > 0 ? movedDown[b] - movedDown[a] : movedDown[a] - movedDown[b]));
  for (const i of order) {
    if (spare === 0) {
      break;
    }
    const step = Math.sign(spare);
    cents[i] += step;
    spare -= step;
  }
  return Object.fromEntries(ids.map((id, i) => [id, cents[i] / 100 || 0]));
}

// Each month's wins and losses per member, in the main currency, newest
// month first: [{ month: "2026-11", totals: { id: amount }, missing: [...] }].
// Only cards and bets count, as in the overall totals; a month with no wins or
// losses at all is left out.
export function monthlyWinnings(records, currency, rates) {
  const byMonth = new Map();
  for (const record of records) {
    const month = record.date.slice(0, 7);
    byMonth.set(month, [...(byMonth.get(month) ?? []), record]);
  }
  return [...byMonth.keys()]
    .sort()
    .reverse()
    .map((month) => ({ month, ...sumByMember(byMonth.get(month), recordWinnings, currency, rates) }))
    .filter(({ totals }) => Object.values(totals).some((amount) => Math.abs(amount) >= 0.005));
}

// Turns balances (+ receive, - pay) into a short list of transfers: the
// person who owes the most pays the person owed the most, and so on. Amounts
// under half a cent are treated as settled.
export function settleUp(balances) {
  const people = Object.entries(balances).map(([id, amount]) => ({ id, amount: roundMoney(amount) }));
  const creditors = people.filter((person) => person.amount >= 0.005).sort((a, b) => b.amount - a.amount);
  const debtors = people
    .filter((person) => person.amount <= -0.005)
    .map((person) => ({ id: person.id, amount: -person.amount }))
    .sort((a, b) => b.amount - a.amount);
  const transfers = [];
  let c = 0;
  let d = 0;
  while (c < creditors.length && d < debtors.length) {
    const amount = roundMoney(Math.min(creditors[c].amount, debtors[d].amount));
    if (amount >= 0.01) {
      transfers.push({ from: debtors[d].id, to: creditors[c].id, amount });
    }
    creditors[c].amount = roundMoney(creditors[c].amount - amount);
    debtors[d].amount = roundMoney(debtors[d].amount - amount);
    if (creditors[c].amount < 0.005) {
      c += 1;
    }
    if (debtors[d].amount < 0.005) {
      d += 1;
    }
  }
  return transfers;
}

// The settle page's plan for the unsettled records, in the main currency:
// { balances, transfers, missing }. A transfer marked refund: true is money
// going back to someone who paid too much. That happens when a payment was
// recorded and then the records changed (an AA share made smaller, or an AA
// deleted): the payment stays, so the payer ends up owed money. Refunds go
// back to the person they paid, as long as that doesn't take more transfers
// than settleUp would; otherwise settleUp's shortest list is used.
export function settlementPlan(records, currency, rates) {
  const unsettled = records.filter((record) => !record.settled);
  const { totals: balances, missing } = sumByMember(unsettled, recordBalances, currency, rates);
  const shortest = settleUp(balances);
  const refunds = refundTransfers(unsettled, balances, currency, rates);
  if (!refunds.length) {
    return { balances, transfers: shortest, missing };
  }
  const rest = { ...balances };
  for (const refund of refunds) {
    rest[refund.to] = roundMoney(rest[refund.to] - refund.amount);
    rest[refund.from] = roundMoney(rest[refund.from] + refund.amount);
  }
  const withRefunds = [...refunds, ...settleUp(rest)];
  return { balances, transfers: withRefunds.length <= shortest.length ? withRefunds : shortest, missing };
}

// Someone who is owed money and has paid someone else (net of anything paid
// back) gets the smaller of the two back from the person they paid.
function refundTransfers(unsettled, balances, currency, rates) {
  const paid = new Map();
  const add = (from, to, amount) => paid.set(`${from}\n${to}`, (paid.get(`${from}\n${to}`) ?? 0) + amount);
  for (const record of unsettled) {
    if (record.type !== "payment") {
      continue;
    }
    const amount = convertRecord(record.amount, record, currency, rates);
    if (amount !== null) {
      add(record.fromId, record.toId, amount);
      add(record.toId, record.fromId, -amount);
    }
  }
  const owed = { ...balances };
  const refunds = [];
  for (const [pair, net] of paid) {
    const [payer, receiver] = pair.split("\n");
    const amount = roundMoney(Math.min(net, owed[payer] ?? 0));
    if (amount >= 0.01) {
      refunds.push({ from: receiver, to: payer, amount, refund: true });
      owed[payer] = roundMoney(owed[payer] - amount);
    }
  }
  return refunds;
}

export function cardTotal(amounts) {
  return roundMoney(Object.values(amounts).reduce((sum, amount) => sum + amount, 0));
}

function isCurrencyCode(code) {
  return typeof code === "string" && /^[A-Z]{3}$/.test(code);
}

const isAmount = (value) => Number.isFinite(value) && value >= 0;

// Why a record can't be saved, as a message key, or null if it's fine.
export function recordProblem(record, members) {
  const known = new Set(members.map((member) => member.id));
  if (!isRealDate(record.date)) {
    return "needDate";
  }
  if (!isCurrencyCode(record.currency)) {
    return "needCurrency";
  }
  if (record.type === "card") {
    const ids = Object.keys(record.amounts ?? {});
    if (ids.length < 2) {
      return "cardNeedTwo";
    }
    // Kept by points: amounts are points × pointValue, in money.
    if ("pointValue" in record && !(Number.isFinite(record.pointValue) && record.pointValue > 0)) {
      return "pointValueBad";
    }
    if (!ids.every((id) => known.has(id) && Number.isFinite(record.amounts[id]))) {
      return "badAmount";
    }
    return Math.abs(cardTotal(record.amounts)) < 0.005 ? null : "cardNotZero";
  }
  if (record.type === "bet") {
    if (!known.has(record.bettorId) || !known.has(record.holderId)) {
      return "betNeedPeople";
    }
    if (!(isAmount(record.stake) && record.stake > 0)) {
      return "needStake";
    }
    if (!isAmount(record.payout)) {
      return "needPayout";
    }
    if (record.payout < record.stake) {
      return "payoutBelowStake";
    }
    if (!BET_RESULTS.includes(record.result)) {
      return "needResult";
    }
    if (record.result === "cashout" && !isAmount(record.cashout)) {
      return "needCashout";
    }
    return null;
  }
  if (record.type === "split") {
    if (!known.has(record.payerId)) {
      return "splitNeedPayer";
    }
    if (!(isAmount(record.amount) && record.amount > 0)) {
      return "needAmount";
    }
    const people = Array.isArray(record.participantIds) ? record.participantIds : [];
    if (!people.length || new Set(people).size !== people.length || !people.every((id) => known.has(id))) {
      return "splitNeedPeople";
    }
    if (record.shares !== undefined) {
      return splitSharesProblem(record);
    }
    return null;
  }
  if (record.type === "payment") {
    if (!known.has(record.fromId) || !known.has(record.toId) || record.fromId === record.toId) {
      return "paymentNeedPeople";
    }
    return isAmount(record.amount) && record.amount > 0 ? null : "needAmount";
  }
  return "badType";
}

// For an AA split with an amount per person: everyone in the split has a
// share, and the shares add up exactly to the amount.
function splitSharesProblem(record) {
  const shares = record.shares;
  if (!shares || typeof shares !== "object" || Array.isArray(shares)) {
    return "splitNeedShares";
  }
  const ids = Object.keys(shares);
  if (ids.length !== record.participantIds.length || !record.participantIds.every((id) => id in shares)) {
    return "splitNeedShares";
  }
  if (!Object.values(shares).every(isAmount)) {
    return "splitNeedShares";
  }
  return splitSharesLeft(record) === 0 ? null : "splitSharesNotTotal";
}

// How much of an AA amount isn't given to anyone yet (negative when the
// shares add up to more than the amount). Shares that aren't numbers yet
// count as 0.
export function splitSharesLeft(record) {
  const given = Object.values(record.shares ?? {}).reduce((sum, share) => sum + (Number.isFinite(share) ? Math.round(share * 100) : 0), 0);
  return (Math.round(record.amount * 100) - given) / 100;
}

// Every amount of money typed into a record, whatever its kind.
export function recordMoney(record) {
  const values = [record.amount, record.stake, record.payout, record.cashout, record.pointValue, ...Object.values(record.amounts ?? {}), ...Object.values(record.shares ?? {})];
  return values.filter((value) => Number.isFinite(value));
}

// Everyone a record involves.
export function peopleIn(record) {
  if (record.type === "card") {
    return Object.keys(record.amounts);
  }
  if (record.type === "bet") {
    return [record.bettorId, record.holderId];
  }
  if (record.type === "payment") {
    return [record.fromId, record.toId];
  }
  return [record.payerId, ...record.participantIds];
}

// Whether a member appears in any record, so deleting them would break it.
// Moving a record into another book: each person in it is matched by name
// (any case) with a member there, and anyone missing is added under the same
// name. names maps this book's member ids to names; newId makes new ids.
// Returns that book's members, the record as it is there, and who was added.
export function moveRecordInto(record, names, target, newId) {
  const members = [...target.members];
  const idThere = new Map();
  const added = [];
  for (const id of peopleIn(record)) {
    if (idThere.has(id)) {
      continue;
    }
    const name = names.get(id);
    let match = members.find((member) => member.name.toLocaleLowerCase() === name.toLocaleLowerCase());
    if (!match) {
      match = { id: newId(), name };
      members.push(match);
      added.push(name);
    }
    idThere.set(id, match.id);
  }
  const to = (id) => idThere.get(id);
  const byPerson = (amounts) => Object.fromEntries(Object.entries(amounts).map(([id, amount]) => [to(id), amount]));
  const moved = { ...record };
  if (record.type === "card") {
    moved.amounts = byPerson(record.amounts);
  } else if (record.type === "bet") {
    moved.bettorId = to(record.bettorId);
    moved.holderId = to(record.holderId);
  } else if (record.type === "payment") {
    moved.fromId = to(record.fromId);
    moved.toId = to(record.toId);
  } else {
    moved.payerId = to(record.payerId);
    moved.participantIds = record.participantIds.map(to);
    if (record.shares) {
      moved.shares = byPerson(record.shares);
    }
  }
  if (target.records.some((other) => other.id === record.id)) {
    moved.id = newId();
  }
  return { members, record: moved, added };
}

export function memberIsUsed(memberId, records) {
  return records.some((record) => peopleIn(record).includes(memberId));
}

// Rows of cells as CSV text (RFC 4180): commas between cells, CRLF between
// rows, and quotes around any cell with a comma, quote or line break. Text
// starting with = + - @ gets a leading ' so a spreadsheet won't run it as a
// formula. Numbers are written as they are.
export function csvText(rows) {
  const cell = (value) => {
    if (typeof value === "number") {
      return String(value);
    }
    let text = String(value ?? "");
    if (/^[=+\-@\t\r]/.test(text)) {
      text = `'${text}`;
    }
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return rows.map((row) => row.map(cell).join(",")).join("\r\n");
}

// One member's record at cards and bets. games and wins count card games
// they played (a 0 is played, not won); best and worst are their biggest
// card win and loss, compared in the main currency (null if none). bets and
// betWins count bets they placed themselves and that have a result; a
// cash-out above the stake wins.
export function memberStats(records, memberId, currency, rates) {
  const stats = { games: 0, wins: 0, best: null, worst: null, bets: 0, betWins: 0 };
  for (const record of records) {
    if (record.type === "card" && memberId in record.amounts) {
      const amount = record.amounts[memberId];
      stats.games += 1;
      stats.wins += amount > 0 ? 1 : 0;
      const value = convertRecord(amount, record, currency, rates);
      if (value === null) {
        continue;
      }
      if (amount > 0 && (!stats.best || value > stats.best.value)) {
        stats.best = { record, amount, value };
      }
      if (amount < 0 && (!stats.worst || value < stats.worst.value)) {
        stats.worst = { record, amount, value };
      }
    } else if (record.type === "bet" && record.bettorId === memberId && !isPending(record)) {
      stats.bets += 1;
      stats.betWins += betResult(record) > 0 ? 1 : 0;
    }
  }
  return stats;
}

// The amounts used most in the last `recent` card games (win or loss alike),
// up to `count` of them, smallest first. Ties go to the smaller amount.
export function commonAmounts(records, { recent = 30, count = 3 } = {}) {
  const uses = new Map();
  for (const record of records.filter((item) => item.type === "card").slice(-recent)) {
    for (const amount of Object.values(record.amounts)) {
      const size = Math.abs(amount);
      if (size > 0) {
        uses.set(size, (uses.get(size) ?? 0) + 1);
      }
    }
  }
  return [...uses]
    .sort(([a, aUses], [b, bUses]) => bUses - aUses || a - b)
    .slice(0, count)
    .map(([size]) => size)
    .sort((a, b) => a - b);
}

// The records dated from..to, both days included. An empty end is open.
// Dates are "YYYY-MM-DD", so comparing the text compares the days.
export function recordsBetween(records, from = "", to = "") {
  return records.filter((record) => (!from || record.date >= from) && (!to || record.date <= to));
}

// The dates for a quick range on the settle page: "week" is Monday to today,
// "month" the 1st to today, and "lastMonth" all of last month.
export function presetRange(kind, today) {
  const [year, month, day] = [today.getFullYear(), today.getMonth(), today.getDate()];
  if (kind === "week") {
    const sinceMonday = (today.getDay() + 6) % 7;
    return { from: localDateKey(new Date(year, month, day - sinceMonday)), to: localDateKey(today) };
  }
  if (kind === "month") {
    return { from: localDateKey(new Date(year, month, 1)), to: localDateKey(today) };
  }
  // Day 0 of this month is the last day of last month.
  return { from: localDateKey(new Date(year, month - 1, 1)), to: localDateKey(new Date(year, month, 0)) };
}

// Each bettor's net result from bets dated in the last `days` days, today
// included, in the main currency: { totals, missing }, where wins make up for
// losses and missing lists currencies that couldn't be converted. For the bet
// reminder; a bet waiting for its result counts for nothing.
export function recentBetResults(records, today, currency, rates, days = 7) {
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1));
  const bets = recordsBetween(records, localDateKey(start), localDateKey(today)).filter((record) => record.type === "bet");
  return sumByMember(bets, recordWinnings, currency, rates);
}

// The records matching a search, newest first. text matches the note or the
// name of anyone in the record, ignoring case; type and memberId narrow it
// down. Empty fields don't filter.
export function filterRecords(records, members, { text = "", type = "", memberId = "" } = {}) {
  const query = text.normalize("NFKC").trim().toLocaleLowerCase();
  const names = new Map(members.map((member) => [member.id, member.name]));
  const matchesText = (record) =>
    [record.note ?? "", ...peopleIn(record).map((id) => names.get(id) ?? "")].some((field) => field.normalize("NFKC").toLocaleLowerCase().includes(query));
  // Newest first: later dates first, and on one day the last one recorded first.
  return records
    .map((record, index) => [record, index])
    .filter(([record]) => (!type || record.type === type) && (!memberId || peopleIn(record).includes(memberId)) && (!query || matchesText(record)))
    .sort(([a, i], [b, j]) => b.date.localeCompare(a.date) || j - i)
    .map(([record]) => record);
}

// Reads a backup file. Returns { ok: true, book, name, exportedAt } for one
// book (name is "" in files made before books had names in them, exportedAt
// null if unreadable), { ok: true, books } for a file with every book, or { ok: false, error } with a message
// key. Every record is checked, so a damaged file never replaces good data.
export function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: "backupNotJson" };
  }
  if (data?.format === BOOKS_BACKUP_FORMAT) {
    return parseBooksBackup(data);
  }
  if (!data || data.format !== BACKUP_FORMAT || !data.book) {
    return { ok: false, error: "backupWrongFormat" };
  }
  const book = parseBookData(data.book);
  return book ? { ok: true, book, name: backupName(data.name), exportedAt: backupTime(data.exportedAt) } : { ok: false, error: "backupDamaged" };
}

function backupName(name) {
  return typeof name === "string" ? name.trim().slice(0, 40) : "";
}

function backupTime(time) {
  return typeof time === "string" && !Number.isNaN(Date.parse(time)) ? time : null;
}

// A file with every book: { ok: true, books: [{ name, meId, book }],
// exportedAt } (exportedAt is null if the file's time can't be read), or an
// error if any book in it is damaged, so nothing is restored by halves.
function parseBooksBackup(data) {
  if (!Array.isArray(data.books) || !data.books.length) {
    return { ok: false, error: "backupDamaged" };
  }
  const books = [];
  for (const item of data.books) {
    const book = item ? parseBookData(item.book) : null;
    if (!book) {
      return { ok: false, error: "backupDamaged" };
    }
    const name = backupName(item.name);
    const meId = book.members.some((member) => member.id === item.meId) ? item.meId : null;
    books.push({ name, meId, book });
  }
  return { ok: true, books, exportedAt: backupTime(data.exportedAt) };
}

// One book from a backup, checked record by record; null if anything is wrong.
function parseBookData(data) {
  const { members, records, settings } = data ?? {};
  if (!Array.isArray(members) || !Array.isArray(records)) {
    return null;
  }
  const membersOk = members.every((member) => typeof member?.id === "string" && typeof member.name === "string" && member.name.trim());
  const ids = new Set(members.map((member) => member?.id));
  if (!membersOk || ids.size !== members.length) {
    return null;
  }
  const recordsOk = records.every(
    (record) =>
      typeof record?.id === "string" &&
      RECORD_TYPES.includes(record.type) &&
      (record.note === undefined || typeof record.note === "string") &&
      recordProblem(record, members) === null,
  );
  if (!recordsOk || new Set(records.map((record) => record.id)).size !== records.length) {
    return null;
  }
  const book = emptyBook();
  book.members = members.map(({ id, name }) => ({ id, name: name.trim() }));
  book.records = records;
  // Only settings the page can use; anything else keeps the default.
  if (typeof settings?.lang === "string") {
    book.settings.lang = settings.lang;
  }
  if (isCurrencyCode(settings?.currency)) {
    book.settings.currency = settings.currency;
  }
  if (Array.isArray(settings?.types)) {
    book.settings.types = bookTypes(settings);
  }
  if (Number.isFinite(settings?.betLimit) && settings.betLimit > 0) {
    book.settings.betLimit = settings.betLimit;
  }
  return book;
}

// Every book in one file, in the order they're listed: entries are
// { name, meId, book }, where meId is who "me" is in that book (or null).
export function buildBooksBackup(entries, exportedAt = new Date()) {
  return {
    format: BOOKS_BACKUP_FORMAT,
    app: "TallyUp",
    exportedAt: exportedAt.toISOString(),
    books: entries.map(({ name, meId, book }) => ({ name, meId, book: { members: book.members, records: book.records, settings: book.settings } })),
  };
}

// One book in a file. Its name, if it has one, goes along, so the file can be
// restored as a new book with the same name.
export function buildBackup(book, exportedAt = new Date(), name = "") {
  return {
    format: BACKUP_FORMAT,
    app: "TallyUp",
    exportedAt: exportedAt.toISOString(),
    ...(name ? { name } : {}),
    book: { members: book.members, records: book.records, settings: book.settings },
  };
}

// Reads a saved book (the first one is at STORAGE_KEY); anything unreadable
// starts a fresh one, and the unreadable text is returned so it can be kept
// rather than overwritten.
export function loadBook(storage, key = STORAGE_KEY) {
  const text = storage.getItem(key);
  if (text === null) {
    return { book: emptyBook(), savedText: null, unreadable: null };
  }
  try {
    const data = JSON.parse(text);
    const book = { ...emptyBook(), ...data, settings: { ...emptyBook().settings, ...(data.settings ?? {}) } };
    if (!Array.isArray(book.members) || !Array.isArray(book.records)) {
      throw new Error("not a book");
    }
    return { book, savedText: text, unreadable: null };
  } catch {
    return { book: emptyBook(), savedText: text, unreadable: text };
  }
}
