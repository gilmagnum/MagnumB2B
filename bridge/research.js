// TEMPORARY one-shot READ-ONLY probe (LOCAL replies 145-147; Gil's OK 2026-12-16): which document
// types really carry collections / credits in Stock. Runs ONCE, two minutes after the bridge starts
// (so the start-up reads are done), on the single background connection with MAXDOP 1, every query
// bounded to the last 90 days by Stock.ID. Writes logs/research-doctypes.json. No writes to magnum12.
// Remove this file and its line in server.js once the result is reported.
import fs from 'node:fs';
import path from 'node:path';
import { query } from './db.js';
import { CUSTOMER_SORT_GROUPS } from './config.js';

const TYPES = [31, 43, 3, 73, 32, 2, 87]; // receipts, bank transfer, credits, agent receipt, invoice-receipts
const GROUPS = CUSTOMER_SORT_GROUPS.map(Number).filter(Number.isInteger).join(',') || '0';

const run = async (text, params = {}, hint = true) => {
  const t = Date.now();
  try {
    return { ms: Date.now() - t, rows: await query(hint ? `${text} OPTION (MAXDOP 1)` : text, params, 'bg') };
  } catch (err) {
    return { ms: Date.now() - t, error: err.message };
  }
};

export async function docTypeProbe() {
  const started = Date.now();
  const out = {};
  out.bounds = await run(
    `SELECT (SELECT MIN(ID) FROM Stock WHERE IssueDate >= DATEADD(day, -90, CAST(GETDATE() AS date))) AS min90,
            (SELECT MAX(ID) FROM Stock) AS maxId`,
  );
  const min90 = Number(out.bounds.rows?.[0]?.min90);
  if (!Number.isInteger(min90)) return { ...out, ms: Date.now() - started, error: 'no 90-day bound' };
  const p = { min90 };

  // 1. Every document type in Stock over the last 90 days: volume, how many sit on customer accounts.
  out.countsByType = await run(
    `SELECT x.DocumentID, d.DocName, x.docs, x.onCustomerAccounts, x.cancelled, x.stillTemp, x.firstDate, x.lastDate, x.total
     FROM (SELECT s.DocumentID, COUNT(*) AS docs,
                  SUM(CASE WHEN a.SortGroup IN (${GROUPS}) THEN 1 ELSE 0 END) AS onCustomerAccounts,
                  SUM(CASE WHEN ISNULL(s.DocCancel, 0) <> 0 THEN 1 ELSE 0 END) AS cancelled,
                  SUM(CASE WHEN s.Status = 0 THEN 1 ELSE 0 END) AS stillTemp,
                  MIN(s.IssueDate) AS firstDate, MAX(s.IssueDate) AS lastDate, SUM(s.TFtal) AS total
           FROM Stock s LEFT JOIN Accounts a ON a.AccountKey = s.AccountKey
           WHERE s.ID >= @min90
           GROUP BY s.DocumentID) x
     LEFT JOIN DocumentsDef d ON d.DocumentID = x.DocumentID
     ORDER BY x.docs DESC`,
    p,
  );

  // 2. The collection / credit types: by account sort group (is 73 on customer accounts?).
  out.bySortGroup = await run(
    `SELECT s.DocumentID, a.SortGroup, COUNT(*) AS docs, SUM(s.TFtal) AS total
     FROM Stock s LEFT JOIN Accounts a ON a.AccountKey = s.AccountKey
     WHERE s.ID >= @min90 AND s.DocumentID IN (${TYPES.join(',')})
     GROUP BY s.DocumentID, a.SortGroup`,
    p,
  );

  // 3. Do they carry lines (StockMoves)? Positive / negative totals (which sign does a credit have)?
  out.linesByType = await run(
    `SELECT x.DocumentID, COUNT(*) AS docs, SUM(x.hasLines) AS docsWithLines,
            SUM(CASE WHEN x.TFtal > 0 THEN 1 ELSE 0 END) AS positiveTotal,
            SUM(CASE WHEN x.TFtal < 0 THEN 1 ELSE 0 END) AS negativeTotal,
            SUM(CASE WHEN ISNULL(x.TFtal, 0) = 0 THEN 1 ELSE 0 END) AS zeroTotal
     FROM (SELECT s.DocumentID, s.TFtal,
                  CASE WHEN EXISTS (SELECT 1 FROM StockMoves m WHERE m.StockID = s.ID) THEN 1 ELSE 0 END AS hasLines
           FROM Stock s WHERE s.ID >= @min90 AND s.DocumentID IN (${TYPES.join(',')})) x
     GROUP BY x.DocumentID`,
    p,
  );

  // 4. The latest 3 of each type (no customer identity: sort group and agent only).
  out.samples = await run(
    `SELECT y.ID, y.DocumentID, y.DocNumber, y.IssueDate, y.Status, y.DocCancel, y.TFtal, y.SortGroup, y.Agent,
            (SELECT COUNT(*) FROM StockMoves m WHERE m.StockID = y.ID) AS lines
     FROM (SELECT s.ID, s.DocumentID, s.DocNumber, s.IssueDate, s.Status, s.DocCancel, s.TFtal, a.SortGroup, a.Agent,
                  ROW_NUMBER() OVER (PARTITION BY s.DocumentID ORDER BY s.ID DESC) AS rn
           FROM Stock s LEFT JOIN Accounts a ON a.AccountKey = s.AccountKey
           WHERE s.ID >= @min90 AND s.DocumentID IN (${TYPES.join(',')})) y
     WHERE y.rn <= 3 ORDER BY y.DocumentID, y.ID DESC`,
    p,
  );

  // 5. If receipts turn out not to live in Stock: names of tables that could hold them (catalog only).
  out.receiptTables = await run(
    `SELECT name FROM sys.tables
     WHERE name LIKE '%Receipt%' OR name LIKE '%Kabal%' OR name LIKE '%Cheq%' OR name LIKE '%Check%' OR name LIKE '%Kupa%'
     ORDER BY name`,
    {},
    false,
  );
  out.ms = Date.now() - started;
  return out;
}

export function scheduleDocTypeProbe(logsDir, { log = console, delayMs = 120_000 } = {}) {
  const file = path.join(logsDir, 'research-doctypes.json');
  if (fs.existsSync(file)) return;
  setTimeout(async () => {
    if (fs.existsSync(file)) return;
    log.log('doc-type probe: starting (read-only, one-shot)');
    let out;
    try {
      out = { ok: true, at: new Date().toISOString(), result: await docTypeProbe() };
    } catch (err) {
      out = { ok: false, at: new Date().toISOString(), error: err.message };
    }
    try {
      fs.writeFileSync(file, JSON.stringify(out, null, 1), 'utf8');
      log.log(`doc-type probe written: ${file} (${out.ok ? `${out.result.ms}ms` : `error: ${out.error}`})`);
    } catch (err) {
      log.error(`doc-type probe: cannot write ${file}: ${err.message}`);
    }
  }, delayMs).unref();
}
