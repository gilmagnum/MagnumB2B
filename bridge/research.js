// TEMPORARY one-shot READ-ONLY research for the stock-sync spec (LOCAL replies 125-127). Runs ONCE,
// only between 20:00 and 06:00 (office idle - the no-heavy-research rule of 10-07), on the single
// background connection with MAXDOP 1, every query bounded by date / Stock.ID. Writes
// logs/research-stocksync.json. No writes to magnum12.
import fs from 'node:fs';
import path from 'node:path';
import { query } from './db.js';

const APP = "N'הזמנת אפליקציה'";
const bg = async (text, params = {}) => {
  const t = Date.now();
  try {
    const rows = await query(`${text} OPTION (MAXDOP 1)`, params, 'bg');
    return { ms: Date.now() - t, rows };
  } catch (err) {
    return { ms: Date.now() - t, error: err.message };
  }
};

async function stockSync() {
  const started = Date.now();
  const out = {};
  out.docDefs = await bg('SELECT DocumentID, DocName, StockUpdate, StockInOut, SalesDoc, ProductDoc, ForseenOrder FROM DocumentsDef');
  out.columns = await bg(
    `SELECT OBJECT_NAME(c.object_id) AS tbl, c.name, t.name AS type FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
     WHERE c.object_id IN (OBJECT_ID('Stock'), OBJECT_ID('StockMoves'))`,
  );
  const bounds = await bg(
    `SELECT (SELECT MIN(ID) FROM Stock WHERE IssueDate >= DATEADD(day, -30, CAST(GETDATE() AS date))) AS min30,
            (SELECT MIN(ID) FROM Stock WHERE IssueDate >= DATEADD(day, -60, CAST(GETDATE() AS date))) AS min60,
            (SELECT MIN(ID) FROM Stock WHERE IssueDate >= DATEADD(day, -90, CAST(GETDATE() AS date))) AS min90`,
  );
  out.bounds = bounds;
  const b = bounds.rows?.[0] ?? {};
  const min30 = Number(b.min30) || 2147483647;
  const min60 = Number(b.min60) || 2147483647;

  // 125.1 warehouse 10830: name + today's balance
  out.wh10830Name = await bg('SELECT NameID, Name FROM AgentWarehouseNames WHERE NameID = 10830');
  out.wh10830Balance = await bg(
    `SELECT COUNT(*) AS items, SUM(ITEMWARHBAL) AS units, SUM(CASE WHEN ITEMWARHBAL < 0 THEN 1 ELSE 0 END) AS negativeItems,
            SUM(CASE WHEN ITEMWARHBAL < 0 THEN ITEMWARHBAL ELSE 0 END) AS negativeUnits,
            SUM(CASE WHEN ITEMWARHBAL > 0 THEN 1 ELSE 0 END) AS positiveItems
     FROM vBalItemWarehouse WHERE WAREHOUSE = 10830`,
  );
  // 125.2 the site's documents (account 10830, not transfers): latest 12 with line counts
  out.siteDocs = await bg(
    `SELECT TOP 12 s.ID, s.DocumentID, s.DocNumber, s.IssueDate, s.Status, s.Warehouse,
            (SELECT COUNT(*) FROM StockMoves m WHERE m.StockID = s.ID) AS lines
     FROM Stock s WHERE s.AccountKey = '10830' AND s.DocumentID <> 19 ORDER BY s.ID DESC`,
  );
  // 125.3 transfers (doc 19) in the last 3 months, per week and status
  out.transfers90 = await bg(
    `SELECT DATEPART(year, IssueDate) AS y, DATEPART(week, IssueDate) AS wk, Status, COUNT(*) AS docs, MIN(IssueDate) AS firstDay
     FROM Stock WHERE DocumentID = 19 AND IssueDate >= DATEADD(month, -3, CAST(GETDATE() AS date))
     GROUP BY DATEPART(year, IssueDate), DATEPART(week, IssueDate), Status ORDER BY 1, 2`,
  );
  // 125.5 open temp documents with warehouse-1 lines, by type and age
  out.openTemp = await bg(
    `SELECT s.DocumentID, CASE WHEN s.IssueDate >= DATEADD(day, -30, CAST(GETDATE() AS date)) THEN 'last30d' ELSE 'older' END AS age,
            CASE WHEN s.ExtraText3 = ${APP} THEN 'app' ELSE 'other' END AS src,
            COUNT(DISTINCT s.ID) AS docs, SUM(m.Quantity) AS units
     FROM Stock s JOIN StockMoves m ON m.StockID = s.ID
     WHERE s.Status = 0 AND m.Warehouse = 1
     GROUP BY s.DocumentID, CASE WHEN s.IssueDate >= DATEADD(day, -30, CAST(GETDATE() AS date)) THEN 'last30d' ELSE 'older' END,
              CASE WHEN s.ExtraText3 = ${APP} THEN 'app' ELSE 'other' END`,
  );
  // 125.4 / 127: order -> first produced document (days), last 60 days, app vs other
  out.orderToProduced = await bg(
    `SELECT o.ID, o.DocumentID, CASE WHEN o.ExtraText3 = ${APP} THEN 'app' ELSE 'other' END AS src,
            o.IssueDate AS orderDate, MIN(p.IssueDate) AS producedDate, MIN(p.DocumentID) AS producedType
     FROM Stock o JOIN StockMoves b ON b.StockID = o.ID
     JOIN StockMoves m ON m.BaseMoveID = b.ID AND m.StockID >= @min60
     JOIN Stock p ON p.ID = m.StockID
     WHERE o.ID >= @min60 AND o.DocumentID IN (6, 11) AND o.Status <> 0
     GROUP BY o.ID, o.DocumentID, o.ExtraText3, o.IssueDate`,
    { min60 },
  );
  // 127: produced documents (last 30 days): made from an order vs directly
  out.producedOrigin = await bg(
    `SELECT p.DocumentID, CASE WHEN EXISTS (SELECT 1 FROM StockMoves m JOIN StockMoves b ON b.ID = m.BaseMoveID
                                            WHERE m.StockID = p.ID AND b.DocumentID IN (6, 11)) THEN 'fromOrder' ELSE 'direct' END AS origin,
            COUNT(*) AS docs
     FROM Stock p WHERE p.ID >= @min30 AND p.Status <> 0 AND p.DocumentID NOT IN (6, 11, 19)
     GROUP BY p.DocumentID, CASE WHEN EXISTS (SELECT 1 FROM StockMoves m JOIN StockMoves b ON b.ID = m.BaseMoveID
                                            WHERE m.StockID = p.ID AND b.DocumentID IN (6, 11)) THEN 'fromOrder' ELSE 'direct' END`,
    { min30 },
  );
  // 126.1 / 126.4 / 126.5 warehouse-1 lines of produced documents, last 30 days, per day and type
  out.wh1LinesByDay = await bg(
    `SELECT CAST(s.IssueDate AS date) AS d, s.DocumentID, COUNT(*) AS lines, SUM(m.Quantity) AS units,
            SUM(CASE WHEN m.ItemKey LIKE 'K%' OR m.ItemKey LIKE 'BR%' THEN 1 ELSE 0 END) AS siteLines
     FROM Stock s JOIN StockMoves m ON m.StockID = s.ID
     WHERE s.ID >= @min30 AND s.Status <> 0 AND m.Warehouse = 1
     GROUP BY CAST(s.IssueDate AS date), s.DocumentID`,
    { min30 },
  );
  // 126.2 size on ruler lines: Details vs ItemName, app vs other, last 60 days
  out.rulerLines = await bg(
    `SELECT s.DocumentID, CASE WHEN s.ExtraText3 = ${APP} THEN 'app' ELSE 'other' END AS src, COUNT(*) AS lines,
            SUM(CASE WHEN LTRIM(RTRIM(ISNULL(m.Details, ''))) <> '' THEN 1 ELSE 0 END) AS withDetails,
            SUM(CASE WHEN m.ItemName LIKE N'%מידה%' THEN 1 ELSE 0 END) AS nameHasSize
     FROM Stock s JOIN StockMoves m ON m.StockID = s.ID
     WHERE s.ID >= @min60 AND m.ItemKey IN (SELECT KeF FROM ExtraNotes WHERE NoteID = 25 AND LTRIM(RTRIM(ISNULL(Note, ''))) <> '')
     GROUP BY s.DocumentID, CASE WHEN s.ExtraText3 = ${APP} THEN 'app' ELSE 'other' END`,
    { min60 },
  );
  out.rulerSamples = await bg(
    `SELECT TOP 15 s.DocumentID, m.ItemKey, m.Details, m.ItemName
     FROM Stock s JOIN StockMoves m ON m.StockID = s.ID
     WHERE s.ID >= @min60 AND s.Status <> 0 AND ISNULL(s.ExtraText3, '') <> ${APP}
       AND m.ItemKey IN (SELECT KeF FROM ExtraNotes WHERE NoteID = 25 AND LTRIM(RTRIM(ISNULL(Note, ''))) <> '')
     ORDER BY s.ID DESC`,
    { min60 },
  );
  // 125.6 K catalog split (active items)
  out.kCatalog = await bg(
    `SELECT COUNT(*) AS activeK,
            SUM(CASE WHEN EXISTS (SELECT 1 FROM IMatrixItems f WHERE f.FItemKey = i.ItemKey) THEN 1 ELSE 0 END) AS matrixModels,
            SUM(CASE WHEN EXISTS (SELECT 1 FROM IMatrixItems c WHERE c.ItemKey = i.ItemKey) THEN 1 ELSE 0 END) AS matrixCells,
            SUM(CASE WHEN EXISTS (SELECT 1 FROM ExtraNotes n WHERE n.KeF = i.ItemKey AND n.NoteID = 25 AND LTRIM(RTRIM(ISNULL(n.Note, ''))) <> '') THEN 1 ELSE 0 END) AS withRuler
     FROM Items i WHERE ISNULL(i.Dumi, 0) <> 1 AND i.ItemKey LIKE 'K%'`,
  );
  out.kPlainSamples = await bg(
    `SELECT TOP 20 i.ItemKey FROM Items i
     WHERE ISNULL(i.Dumi, 0) <> 1 AND i.ItemKey LIKE 'K%'
       AND NOT EXISTS (SELECT 1 FROM IMatrixItems f WHERE f.FItemKey = i.ItemKey OR f.ItemKey = i.ItemKey)
     ORDER BY i.ID DESC`,
  );
  out.ms = Date.now() - started;
  return out;
}

// Runs once, after 20:00 (or before 06:00), whenever the bridge is up then.
export function scheduleStockSyncResearch(logsDir, { log = console } = {}) {
  const file = path.join(logsDir, 'research-stocksync.json');
  if (fs.existsSync(file)) return;
  let done = false;
  const check = async () => {
    const h = new Date().getHours();
    if (done || fs.existsSync(file) || !(h >= 20 || h < 6)) return;
    done = true;
    log.log('research (stock-sync spec): starting, read-only, off-hours');
    let out;
    try {
      out = { ok: true, at: new Date().toISOString(), result: await stockSync() };
    } catch (err) {
      out = { ok: false, at: new Date().toISOString(), error: err.message };
    }
    fs.writeFileSync(file, JSON.stringify(out, null, 1), 'utf8');
    log.log(`research written: ${file} (${out.ok ? `ok, ${out.result.ms}ms` : `error: ${out.error}`})`);
  };
  setInterval(() => check().catch(() => {}), 10 * 60_000).unref();
  check().catch(() => {});
}
