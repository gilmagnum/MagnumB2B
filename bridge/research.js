// TEMPORARY one-shot READ-ONLY research, round 2 (LOCAL replies 128, 129, 131 + two fixes from round
// 1). Runs ONCE, only between 18:00 and 06:00, on the single background connection with MAXDOP 1,
// every query bounded by date / Stock.ID. Writes logs/research-stocksync2.json. No writes to magnum12.
import fs from 'node:fs';
import path from 'node:path';
import { query } from './db.js';

const APP = "N'הזמנת אפליקציה'";
const GO_LIVE = "'20261007'";
const bg = async (text, params = {}) => {
  const t = Date.now();
  try {
    const rows = await query(`${text} OPTION (MAXDOP 1)`, params, 'bg');
    return { ms: Date.now() - t, rows };
  } catch (err) {
    return { ms: Date.now() - t, error: err.message };
  }
};
// For catalog/DMV reads that may be denied or don't take a query hint.
const plain = async (text) => {
  const t = Date.now();
  try {
    return { ms: Date.now() - t, rows: await query(text, {}, 'bg') };
  } catch (err) {
    return { ms: Date.now() - t, error: err.message };
  }
};

async function round2() {
  const started = Date.now();
  const out = {};
  const b = (await bg(
    `SELECT (SELECT MIN(ID) FROM Stock WHERE IssueDate >= DATEADD(day, -30, CAST(GETDATE() AS date))) AS min30,
            (SELECT MIN(ID) FROM Stock WHERE IssueDate >= DATEADD(month, -6, CAST(GETDATE() AS date))) AS min180,
            (SELECT MIN(ID) FROM Stock WHERE IssueDate >= '20260808') AS minPre,
            (SELECT MIN(ID) FROM Stock WHERE IssueDate >= ${GO_LIVE}) AS minLive`,
  )).rows?.[0] ?? {};
  out.bounds = b;
  const min30 = Number(b.min30) || 2147483647;
  const min180 = Number(b.min180) || 2147483647;
  const minPre = Number(b.minPre) || 2147483647;

  // --- 128: per-item wholesale aggregate, last 6 months, warehouse 1, produced stock-reducing documents
  // (DocumentsDef.StockUpdate = -1), excluding account 10830 and transfers. Lines that were produced
  // FROM another stock-reducing line (invoice made from a delivery note) are counted separately so
  // they are not double-counted.
  out.agg6mo = await bg(
    `SELECT LTRIM(RTRIM(m.ItemKey)) AS itemkey,
            SUM(CASE WHEN bd.StockUpdate = -1 THEN 0 ELSE m.Quantity END) AS units,
            SUM(CASE WHEN bd.StockUpdate = -1 THEN 0 ELSE 1 END) AS lines,
            SUM(CASE WHEN bd.StockUpdate = -1 THEN m.Quantity ELSE 0 END) AS unitsFromDeliveryNotes,
            MAX(s.IssueDate) AS lastMove
     FROM Stock s
     JOIN DocumentsDef d ON d.DocumentID = s.DocumentID AND d.StockUpdate = -1
     JOIN StockMoves m ON m.StockID = s.ID
     LEFT JOIN StockMoves bm ON bm.ID = NULLIF(m.BaseMoveID, 0)
     LEFT JOIN DocumentsDef bd ON bd.DocumentID = bm.DocumentID
     WHERE s.ID >= @min180 AND s.Status <> 0 AND m.Warehouse = 1
       AND s.AccountKey <> '10830' AND s.DocumentID NOT IN (18, 19, 55, 56)
     GROUP BY LTRIM(RTRIM(m.ItemKey))`,
    { min180 },
  );
  // returns in the same window (credit / return documents that put stock back into warehouse 1)
  out.returns6mo = await bg(
    `SELECT LTRIM(RTRIM(m.ItemKey)) AS itemkey, SUM(m.Quantity) AS units, COUNT(*) AS lines
     FROM Stock s JOIN StockMoves m ON m.StockID = s.ID
     WHERE s.ID >= @min180 AND s.Status <> 0 AND m.Warehouse = 1 AND s.DocumentID IN (3, 5, 73, 74)
       AND s.AccountKey <> '10830'
     GROUP BY LTRIM(RTRIM(m.ItemKey))`,
    { min180 },
  );

  // --- round-1 fixes
  out.producedOrigin = await bg(
    `SELECT x.DocumentID, x.origin, COUNT(*) AS docs FROM (
       SELECT p.DocumentID, CASE WHEN EXISTS (SELECT 1 FROM StockMoves m JOIN StockMoves bm ON bm.ID = m.BaseMoveID
                                              WHERE m.StockID = p.ID AND bm.DocumentID IN (6, 11)) THEN 'fromOrder' ELSE 'direct' END AS origin
       FROM Stock p JOIN DocumentsDef d ON d.DocumentID = p.DocumentID AND d.StockUpdate = -1
       WHERE p.ID >= @min30 AND p.Status <> 0 AND p.DocumentID NOT IN (18, 19, 55, 56)
     ) x GROUP BY x.DocumentID, x.origin`,
    { min30 },
  );
  out.kCatalog = await bg(
    `SELECT COUNT(*) AS activeK, SUM(x.isModel) AS matrixModels, SUM(x.isCell) AS matrixCells, SUM(x.hasRuler) AS withRuler,
            SUM(CASE WHEN x.isModel = 0 AND x.isCell = 0 THEN 1 ELSE 0 END) AS plain,
            SUM(CASE WHEN x.isModel = 0 AND x.isCell = 0 AND x.hasRuler = 1 THEN 1 ELSE 0 END) AS plainWithRuler
     FROM (
       SELECT CASE WHEN EXISTS (SELECT 1 FROM IMatrixItems f WHERE f.FItemKey = i.ItemKey) THEN 1 ELSE 0 END AS isModel,
              CASE WHEN EXISTS (SELECT 1 FROM IMatrixItems c WHERE c.ItemKey = i.ItemKey) THEN 1 ELSE 0 END AS isCell,
              CASE WHEN EXISTS (SELECT 1 FROM ExtraNotes n WHERE n.KeF = i.ItemKey AND n.NoteID = 25
                                AND LTRIM(RTRIM(ISNULL(n.Note, ''))) <> '') THEN 1 ELSE 0 END AS hasRuler
       FROM Items i WHERE ISNULL(i.Dumi, 0) <> 1 AND i.ItemKey LIKE 'K%'
     ) x`,
  );

  // --- 129: INV_ATARKEDS (info only): any object or small-table value by that name
  out.atarObjects = await plain(
    `SELECT name, type_desc FROM sys.objects WHERE name LIKE '%ATAR%' OR name LIKE '%KEDS%' OR name LIKE 'INV[_]%' OR name LIKE '%IMOVEIN%' OR name LIKE '%Import%'`,
  );
  const cols = await plain(
    `SELECT t.name AS tbl, c.name AS col
     FROM sys.tables t JOIN sys.columns c ON c.object_id = t.object_id
     JOIN sys.types ty ON ty.user_type_id = c.user_type_id
     JOIN (SELECT object_id, SUM(rows) AS n FROM sys.partitions WHERE index_id IN (0, 1) GROUP BY object_id) p ON p.object_id = t.object_id
     WHERE p.n BETWEEN 1 AND 20000 AND ty.name IN ('varchar', 'nvarchar', 'char', 'nchar') AND c.max_length BETWEEN 10 AND 400`,
  );
  out.atarValueHits = [];
  const scanStart = Date.now();
  for (const { tbl, col } of cols.rows ?? []) {
    if (Date.now() - scanStart > 120_000) {
      out.atarValueHits.push({ stopped: 'time cap' });
      break;
    }
    const r = await plain(`SELECT TOP 3 * FROM [${tbl}] WHERE [${col}] LIKE '%ATARKEDS%'`);
    if (r.rows?.length) out.atarValueHits.push({ tbl, col, rows: r.rows });
  }

  // --- 131: who writes orders. Fingerprint by the header's own audit-like columns, before and after
  // go-live (2026-10-07). No customer names / remarks text - only counts and marker columns.
  const fingerprint = (where, p) => bg(
    `SELECT s.DocumentID, s.UseFID, LTRIM(RTRIM(ISNULL(s.StationID, ''))) AS station,
            LTRIM(RTRIM(ISNULL(s.ExtraText3, ''))) AS extraText3,
            CASE WHEN LTRIM(RTRIM(ISNULL(s.ExtraText1, ''))) = '' THEN 0 ELSE 1 END AS hasExtraText1,
            CASE WHEN ISNULL(s.KUTime, 0) = 0 THEN 0 ELSE 1 END AS hasKuTime,
            CASE WHEN s.ExtraDate1 = '19970101' THEN 1 ELSE 0 END AS extraDate1997,
            CASE WHEN LTRIM(RTRIM(ISNULL(s.${'AdtText1'}, ''))) = '' THEN 0 ELSE 1 END AS hasAdtText1,
            COUNT(*) AS docs, MIN(s.ID) AS firstId, MAX(s.ID) AS lastId, MAX(s.IssueDate) AS lastDate,
            SUM(CASE WHEN s.Status = 0 THEN 1 ELSE 0 END) AS stillTemp
     FROM Stock s
     WHERE ${where} AND s.DocumentID IN (6, 11)
     GROUP BY s.DocumentID, s.UseFID, LTRIM(RTRIM(ISNULL(s.StationID, ''))), LTRIM(RTRIM(ISNULL(s.ExtraText3, ''))),
              CASE WHEN LTRIM(RTRIM(ISNULL(s.ExtraText1, ''))) = '' THEN 0 ELSE 1 END,
              CASE WHEN ISNULL(s.KUTime, 0) = 0 THEN 0 ELSE 1 END,
              CASE WHEN s.ExtraDate1 = '19970101' THEN 1 ELSE 0 END,
              CASE WHEN LTRIM(RTRIM(ISNULL(s.AdtText1, ''))) = '' THEN 0 ELSE 1 END`,
    p,
  );
  out.ordersPreGoLive = await fingerprint(`s.ID >= @minPre AND s.IssueDate < ${GO_LIVE}`, { minPre });
  out.ordersSinceGoLive = await fingerprint(`s.IssueDate >= ${GO_LIVE}`, {});
  // per week since go-live for every non-app writer signature (is anything still arriving?)
  out.nonAppOrdersByWeek = await bg(
    `SELECT DATEPART(year, s.IssueDate) AS y, DATEPART(week, s.IssueDate) AS wk, s.DocumentID, s.UseFID,
            LTRIM(RTRIM(ISNULL(s.StationID, ''))) AS station, COUNT(*) AS docs, MAX(s.ID) AS lastId
     FROM Stock s WHERE s.IssueDate >= ${GO_LIVE} AND s.DocumentID IN (6, 11) AND ISNULL(s.ExtraText3, '') <> ${APP}
     GROUP BY DATEPART(year, s.IssueDate), DATEPART(week, s.IssueDate), s.DocumentID, s.UseFID, LTRIM(RTRIM(ISNULL(s.StationID, '')))`,
  );
  // --- 134 / 135: what the OLD SITE wrote, by document type. Its signature (from write_actions.php):
  // ExtraText1 = the site's order id, UseFID = 2, PayDate = 1990-01-01, and never our app marker.
  const OLD_SIG = `LTRIM(RTRIM(ISNULL(s.ExtraText1, ''))) <> '' AND s.UseFID = 2 AND s.PayDate = '19900101' AND ISNULL(s.ExtraText3, '') <> ${APP}`;
  const byType = (where, p = {}) => bg(
    `SELECT s.DocumentID, d.DocName, COUNT(*) AS docs, SUM(CASE WHEN s.Status = 0 THEN 1 ELSE 0 END) AS stillTemp,
            MIN(s.IssueDate) AS firstDate, MAX(s.IssueDate) AS lastDate, MAX(s.ID) AS lastId
     FROM Stock s LEFT JOIN DocumentsDef d ON d.DocumentID = s.DocumentID
     WHERE ${where} AND ${OLD_SIG} GROUP BY s.DocumentID, d.DocName`,
    p,
  );
  out.oldSiteByTypePre = await byType(`s.IssueDate >= '20260707' AND s.IssueDate < ${GO_LIVE}`);
  out.oldSiteByTypeSince = await byType(`s.IssueDate >= ${GO_LIVE}`);
  out.oldSiteByWeekSince = await bg(
    `SELECT DATEPART(year, s.IssueDate) AS y, DATEPART(week, s.IssueDate) AS wk, s.DocumentID, COUNT(*) AS docs, MAX(s.ID) AS lastId
     FROM Stock s WHERE s.IssueDate >= ${GO_LIVE} AND ${OLD_SIG}
     GROUP BY DATEPART(year, s.IssueDate), DATEPART(week, s.IssueDate), s.DocumentID`,
  );
  // latest examples per type (no names / remarks): id, type, number, date, status, account key, lines
  const examples = (where) => bg(
    `SELECT x.* FROM (
       SELECT s.ID, s.DocumentID, s.DocNumber, s.IssueDate, s.Status, LTRIM(RTRIM(s.AccountKey)) AS accountKey, s.Warehouse, s.TransStore,
              LTRIM(RTRIM(ISNULL(s.ExtraText2, ''))) AS extraText2, LTRIM(RTRIM(ISNULL(s.ExtraText3, ''))) AS extraText3,
              (SELECT COUNT(*) FROM StockMoves m WHERE m.StockID = s.ID) AS lines,
              ROW_NUMBER() OVER (PARTITION BY s.DocumentID ORDER BY s.ID DESC) AS rn
       FROM Stock s WHERE ${where} AND ${OLD_SIG}
     ) x WHERE x.rn <= 5`,
  );
  out.oldSiteExamplesPre = await examples(`s.IssueDate >= '20260707' AND s.IssueDate < ${GO_LIVE}`);
  out.oldSiteExamplesSince = await examples(`s.IssueDate >= ${GO_LIVE}`);
  // the OLD PICKING screen (setOrderDone): ExtraText3 = 'הזמנת אתר' + ExtraText2 'לוקט - <name>'.
  // Is it still used since go-live, and on which documents?
  out.oldPickerSince = await bg(
    `SELECT DATEPART(year, s.IssueDate) AS y, DATEPART(week, s.IssueDate) AS wk, s.DocumentID, COUNT(*) AS docs, MAX(s.ID) AS lastId, MAX(s.IssueDate) AS lastDate
     FROM Stock s WHERE s.IssueDate >= ${GO_LIVE} AND s.ExtraText3 = N'הזמנת אתר'
     GROUP BY DATEPART(year, s.IssueDate), DATEPART(week, s.IssueDate), s.DocumentID`,
  );
  out.oldPickerPre = await bg(
    `SELECT s.DocumentID, COUNT(*) AS docs FROM Stock s
     WHERE s.IssueDate >= '20260707' AND s.IssueDate < ${GO_LIVE} AND s.ExtraText3 = N'הזמנת אתר' GROUP BY s.DocumentID`,
  );
  // our app's own pick finishes since go-live, for comparison (marker + picked)
  out.appPickedSince = await bg(
    `SELECT COUNT(*) AS docs FROM Stock s WHERE s.IssueDate >= ${GO_LIVE} AND s.ExtraText2 LIKE N'לוקט%' AND ISNULL(s.ExtraText3, '') <> N'הזמנת אתר'`,
  );
  // duplicates: an old-site order since go-live with an app order of the same account, same day,
  // same number of lines and same total quantity.
  out.duplicates = await bg(
    `SELECT TOP 40 o.ID AS oldId, o.DocumentID AS oldType, a.ID AS appId, o.IssueDate, LTRIM(RTRIM(o.AccountKey)) AS accountKey, ol.lines, ol.qty
     FROM Stock o
     CROSS APPLY (SELECT COUNT(*) AS lines, SUM(Quantity) AS qty FROM StockMoves m WHERE m.StockID = o.ID) ol
     JOIN Stock a ON a.AccountKey = o.AccountKey AND a.IssueDate = o.IssueDate AND a.ExtraText3 = ${APP} AND a.ID <> o.ID
     CROSS APPLY (SELECT COUNT(*) AS lines, SUM(Quantity) AS qty FROM StockMoves m WHERE m.StockID = a.ID) al
     WHERE o.IssueDate >= ${GO_LIVE} AND o.DocumentID IN (6, 11) AND LTRIM(RTRIM(ISNULL(o.ExtraText1, ''))) <> '' AND o.UseFID = 2
       AND o.PayDate = '19900101' AND ISNULL(o.ExtraText3, '') <> ${APP} AND al.lines = ol.lines AND al.qty = ol.qty
     ORDER BY o.ID DESC`,
  );

  // the Hashavshevet users behind UseFID (names of program users, not customers)
  out.userTables = await plain(`SELECT name FROM sys.tables WHERE name LIKE 'Use%' OR name LIKE '%Users%' OR name LIKE '%UseF%'`);
  for (const t of ['Users', 'UseF', 'UsefNames', 'UseFNames']) {
    const r = await plain(`SELECT TOP 60 * FROM [${t}]`);
    if (!r.error) out[`table_${t}`] = { ms: r.ms, rows: r.rows.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !/pass|pwd|hash|secret/i.test(k)))) };
  }
  // server side (each may be denied to magnum_ro - the error text is the answer then)
  out.sessions = await plain(
    `SELECT s.login_name, s.host_name, s.program_name, c.client_net_address, COUNT(*) AS sessions, MAX(s.last_request_end_time) AS lastRequest
     FROM sys.dm_exec_sessions s LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id
     WHERE s.is_user_process = 1 GROUP BY s.login_name, s.host_name, s.program_name, c.client_net_address`,
  );
  out.serverLogins = await plain(`SELECT name, type_desc, is_disabled, create_date, modify_date FROM sys.server_principals WHERE type IN ('S', 'U', 'G')`);
  out.dbUsers = await plain(`SELECT name, type_desc, create_date, modify_date FROM sys.database_principals WHERE type IN ('S', 'U', 'G') AND name NOT LIKE '##%'`);
  out.dbWritePermissions = await plain(
    `SELECT pr.name AS principal, pe.permission_name, pe.state_desc, ISNULL(OBJECT_NAME(pe.major_id), CASE pe.class WHEN 0 THEN '(database)' ELSE '' END) AS obj
     FROM sys.database_permissions pe JOIN sys.database_principals pr ON pr.principal_id = pe.grantee_principal_id
     WHERE pe.permission_name IN ('INSERT', 'UPDATE', 'DELETE', 'CONTROL', 'ALTER', 'EXECUTE') AND pr.name NOT LIKE '##%'`,
  );
  out.roleMembers = await plain(
    `SELECT r.name AS role, m.name AS member FROM sys.database_role_members rm
     JOIN sys.database_principals r ON r.principal_id = rm.role_principal_id
     JOIN sys.database_principals m ON m.principal_id = rm.member_principal_id`,
  );
  out.linkedServers = await plain(`SELECT name, product, provider, data_source, is_linked FROM sys.servers`);
  out.serverInfo = await plain(
    `SELECT SERVERPROPERTY('Edition') AS edition, SERVERPROPERTY('ProductVersion') AS version,
            (SELECT value_in_use FROM sys.configurations WHERE name = 'max server memory (MB)') AS maxMemMb,
            (SELECT value_in_use FROM sys.configurations WHERE name = 'min server memory (MB)') AS minMemMb,
            (SELECT value_in_use FROM sys.configurations WHERE name = 'remote access') AS remoteAccess`,
  );
  out.ms = Date.now() - started;
  return out;
}

// Runs once, after 18:00 (Gil, reply 136; RESEARCH_FROM_HOUR) or before 06:00, whenever the bridge is up then.
const FROM_HOUR = Number(process.env.RESEARCH_FROM_HOUR || 18);
export function scheduleStockSyncResearch(logsDir, { log = console } = {}) {
  const file = path.join(logsDir, 'research-stocksync2.json');
  if (fs.existsSync(file)) return;
  let done = false;
  const check = async () => {
    const h = new Date().getHours();
    if (done || fs.existsSync(file) || !(h >= FROM_HOUR || h < 6)) return;
    done = true;
    log.log('research (round 2): starting, read-only, off-hours');
    let out;
    try {
      out = { ok: true, at: new Date().toISOString(), result: await round2() };
    } catch (err) {
      out = { ok: false, at: new Date().toISOString(), error: err.message };
    }
    fs.writeFileSync(file, JSON.stringify(out, null, 1), 'utf8');
    log.log(`research written: ${file} (${out.ok ? `ok, ${out.result.ms}ms` : `error: ${out.error}`})`);
  };
  setInterval(() => check().catch(() => {}), 10 * 60_000).unref();
  check().catch(() => {});
}
