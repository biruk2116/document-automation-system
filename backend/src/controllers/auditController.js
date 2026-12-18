const { pool } = require('../config/db');
const { buildFileName } = require('../utils/fileStorage');
const { signDocViewToken } = require('../utils/jwt');

/**
 * GET /api/audit-logs?doc_id=&doc_uuid=&user_id=&action=&from=&to=
 * FR-036: full audit trail, filterable. `doc_uuid` (the human-facing DOC-YYYYMMDD-XXXXX
 * ID) is accepted alongside the internal numeric `doc_id` so the Audit Trail search box
 * can look a document up the same way a user would type it.
 */
async function getAuditTrail(req, res) {
  const { doc_id, doc_uuid, user_id, action, from, to } = req.query;
  const conditions = [];
  const params = [];

  if (doc_id) { conditions.push('al.doc_id = ?'); params.push(doc_id); }
  if (doc_uuid) { conditions.push('gd.doc_uuid = ?'); params.push(doc_uuid.trim()); }
  if (user_id) { conditions.push('al.user_id = ?'); params.push(user_id); }
  if (action) { conditions.push('al.action = ?'); params.push(action); }
  if (from) { conditions.push('al.timestamp >= ?'); params.push(from); }
  if (to) { conditions.push('al.timestamp <= ?'); params.push(to); }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const [rows] = await pool.query(
      `SELECT al.*, u.full_name AS user_name, u.role AS user_role, gd.doc_uuid
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.user_id
       LEFT JOIN generated_docs gd ON gd.id = al.doc_id
       ${whereClause}
       ORDER BY al.timestamp DESC, al.id DESC`,
      params
    );
    return res.status(200).json({ success: true, message: 'Audit trail fetched.', data: rows });
  } catch (err) {
    console.error('[audit] trail error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch audit trail.' });
  }
}

/**
 * GET /api/audit-logs/export?doc_id=&doc_uuid=&user_id=&action=&from=&to=
 * Full-information CSV export of the audit trail — same filters as getAuditTrail
 * above (so exporting a filtered/searched view exports exactly what's on screen),
 * but every column of the underlying record, not just what the table UI shows.
 */
async function getAuditTrailCsv(req, res) {
  const { doc_id, doc_uuid, user_id, action, from, to } = req.query;
  const conditions = [];
  const params = [];

  if (doc_id) { conditions.push('al.doc_id = ?'); params.push(doc_id); }
  if (doc_uuid) { conditions.push('gd.doc_uuid = ?'); params.push(doc_uuid.trim()); }
  if (user_id) { conditions.push('al.user_id = ?'); params.push(user_id); }
  if (action) { conditions.push('al.action = ?'); params.push(action); }
  if (from) { conditions.push('al.timestamp >= ?'); params.push(from); }
  if (to) { conditions.push('al.timestamp <= ?'); params.push(to); }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const [rows] = await pool.query(
      `SELECT al.id, al.timestamp, al.action, al.user_id, u.full_name AS user_name, u.role AS user_role,
              u.email AS user_email, al.doc_id, gd.doc_uuid, gd.record_identifier, gd.status AS doc_status,
              al.ip_address, al.user_agent, al.action_details
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.user_id
       LEFT JOIN generated_docs gd ON gd.id = al.doc_id
       ${whereClause}
       ORDER BY al.timestamp DESC
       LIMIT 5000`,
      params
    );

    const escapeCsv = (val) => {
      if (val === null || val === undefined) return '';
      const str = typeof val === 'object' ? JSON.stringify(val) : String(val);
      return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
    };

    const columns = [
      'id', 'timestamp', 'action', 'user_id', 'user_name', 'user_role', 'user_email',
      'doc_id', 'doc_uuid', 'record_identifier', 'doc_status', 'ip_address', 'user_agent', 'action_details',
    ];
    const csvLines = [columns.join(',')];
    for (const row of rows) {
      csvLines.push(columns.map((col) => escapeCsv(row[col])).join(','));
    }

    const csv = csvLines.join('\n');
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="audit_trail_${stamp}.csv"`);
    return res.status(200).send(csv);
  } catch (err) {
    console.error('[audit] trail CSV export error:', err);
    return res.status(500).json({ success: false, message: 'Failed to export the audit trail.' });
  }
}

/**
 * GET /api/dashboard/kpis
 * FR-037: docs generated today, avg approval time, top 5 template usage.
 */
async function getDashboardKpis(req, res) {
  try {
    // Documents generated today - PostgreSQL syntax
    const [docsRows] = await pool.query(
      `SELECT COUNT(*) AS "docsToday" 
       FROM generated_docs 
       WHERE DATE(generated_at) = CURRENT_DATE 
         AND deleted_at IS NULL`
    );
    const docsToday = parseInt(docsRows[0].docsToday) || 0;

    // Average approval time in seconds - PostgreSQL EXTRACT syntax
    const [avgRows] = await pool.query(
      `SELECT AVG(EXTRACT(EPOCH FROM (sr.approved_at - sr.created_at))) AS "avgApprovalSeconds"
       FROM signature_requests sr 
       WHERE sr.status = 'approved' 
         AND sr.approved_at IS NOT NULL`
    );
    const avgApprovalSeconds = avgRows[0]?.avgApprovalSeconds;

    // Top 5 templates by usage - grouped by name across versions
    const [topTemplates] = await pool.query(
      `SELECT MIN(t.id) AS id, 
              t.name, 
              COUNT(gd.id) AS "usageCount"
       FROM generated_docs gd
       JOIN templates t ON t.id = gd.template_id
       WHERE gd.deleted_at IS NULL
       GROUP BY t.name
       ORDER BY "usageCount" DESC
       LIMIT 5`
    );

    console.log('[audit] KPIs calculated:', {
      docsToday,
      avgApprovalSeconds,
      topTemplatesCount: topTemplates.length
    });

    return res.status(200).json({
      success: true,
      message: 'Dashboard KPIs fetched.',
      data: {
        docsGeneratedToday: docsToday,
        avgApprovalTimeMinutes: avgApprovalSeconds ? Math.round(avgApprovalSeconds / 60) : null,
        topTemplates: topTemplates.map(t => ({
          id: t.id,
          name: t.name,
          usageCount: parseInt(t.usageCount) || 0
        })),
      },
    });
  } catch (err) {
    console.error('[audit] kpis error:', err);
    console.error('[audit] kpis error stack:', err.stack);
    return res.status(500).json({ success: false, message: 'Failed to fetch dashboard KPIs.' });
  }
}

/**
 * Shared query backing both the on-screen preview and the CSV export for the
 * FR-038 monthly department report, so the numbers a user sees before exporting
 * are guaranteed to match what actually downloads.
 */
async function buildMonthlyReportRows(month) {
  const { getAppSettings } = require('../utils/appSettings');
  const { minutesSavedPerDoc } = getAppSettings();

  const [rows] = await pool.query(
    `SELECT t.category AS department,
            COUNT(gd.id) AS documents_generated,
            SUM(CASE WHEN gd.status IN ('final', 'signed', 'delivered') THEN 1 ELSE 0 END) AS documents_signed
     FROM generated_docs gd
     JOIN templates t ON t.id = gd.template_id
     WHERE TO_CHAR(gd.generated_at, 'YYYY-MM') = $1 AND gd.deleted_at IS NULL
     GROUP BY t.category`,
    [month]
  );

  return rows.map((r) => ({
    department: r.department,
    documents_generated: r.documents_generated,
    documents_signed: r.documents_signed,
    estimated_minutes_saved: r.documents_generated * minutesSavedPerDoc,
  }));
}

/**
 * GET /api/reports/monthly/preview?month=YYYY-MM
 * FR-038: on-screen preview (signed count + estimated time saved per department)
 * shown before the person commits to exporting the CSV.
 */
async function getMonthlyReportPreview(req, res) {
  const { month } = req.query;
  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    return res.status(400).json({ success: false, message: 'Provide month as YYYY-MM.' });
  }
  try {
    const rows = await buildMonthlyReportRows(month);
    const totals = rows.reduce((acc, r) => ({
      documents_generated: acc.documents_generated + r.documents_generated,
      documents_signed: acc.documents_signed + r.documents_signed,
      estimated_minutes_saved: acc.estimated_minutes_saved + r.estimated_minutes_saved,
    }), { documents_generated: 0, documents_signed: 0, estimated_minutes_saved: 0 });

    return res.status(200).json({
      success: true,
      message: 'Monthly report preview fetched.',
      data: { month, departments: rows, totals },
    });
  } catch (err) {
    console.error('[audit] monthly report preview error:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate report preview.' });
  }
}

/**
 * GET /api/reports/monthly?month=YYYY-MM
 * FR-038: CSV export per department (category), count signed, estimated time saved.
 * Time-saved estimate: assumes each manually-produced document would have taken
 * `minutesSavedPerDoc` (System Settings) minutes.
 */
async function getMonthlyReportCsv(req, res) {
  const { month } = req.query; // format YYYY-MM
  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    return res.status(400).json({ success: false, message: 'Provide month as YYYY-MM.' });
  }

  try {
    const rows = await buildMonthlyReportRows(month);

    const csvLines = ['Department,Documents Generated,Documents Signed,Estimated Minutes Saved'];
    for (const r of rows) {
      csvLines.push(`${r.department},${r.documents_generated},${r.documents_signed},${r.estimated_minutes_saved}`);
    }

    const csv = csvLines.join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="report_${month}.csv"`);
    return res.status(200).send(csv);
  } catch (err) {
    console.error('[audit] monthly report error:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate report.' });
  }
}

/**
 * GET /api/documents/search?template_id=&date_from=&date_to=&status=&generated_by=&approver_id=
 * FR-039
 */
async function searchDocuments(req, res) {
  const { template_name, date_from, date_to, status, generated_by, approver_id, id } = req.query;
  const conditions = [];
  const params = [];

  // CRITICAL: Always exclude soft-deleted documents from the list
  conditions.push('gd.deleted_at IS NULL');

  let paramIndex = 1;
  
  // Role-based credential access control:
  // If the authenticated user is NOT an admin (super_admin or system_admin):
  // - Generator role: restricted to their own generated documents
  // - Approver role: restricted to documents assigned to them
  if (req.user) {
    if (req.user.role === 'generator') {
      conditions.push(`gd.generated_by = $${paramIndex}`);
      params.push(req.user.id);
      paramIndex++;
    } else if (req.user.role === 'approver') {
      conditions.push(`EXISTS (SELECT 1 FROM signature_requests sr_role WHERE sr_role.doc_id = gd.id AND sr_role.approver_id = $${paramIndex})`);
      params.push(req.user.id);
      paramIndex++;
    }
  }

  // Single-doc lookup by numeric id
  if (id) { 
    conditions.push(`gd.id = $${paramIndex}`); 
    params.push(id); 
    paramIndex++;
  }
  
  if (template_name) {
    // Match exact/whitespace-normalized template name AND all ancestor/descendant versions in its lineage
    // (e.g. if a template was edited or renamed like "CERTIFICATE  OF PARTICIPATION" -> "Certeficate  Of Participation").
    const normalizedTarget = String(template_name).trim().replace(/\s+/g, ' ').toLowerCase();
    let lineageIds = [];
    try {
      const [allTpls] = await pool.query('SELECT id, name, parent_template_id FROM templates');
      const byId = new Map(allTpls.map((r) => [Number(r.id), r]));
      const childrenMap = new Map();
      for (const r of allTpls) {
        if (r.parent_template_id) {
          const p = Number(r.parent_template_id);
          if (!childrenMap.has(p)) childrenMap.set(p, []);
          childrenMap.get(p).push(Number(r.id));
        }
      }
      const seeds = allTpls.filter(
        (r) => String(r.name || '').trim().replace(/\s+/g, ' ').toLowerCase() === normalizedTarget
      );
      const visited = new Set();
      const queue = seeds.map((s) => Number(s.id));
      while (queue.length > 0) {
        const cur = queue.shift();
        if (visited.has(cur)) continue;
        visited.add(cur);
        const row = byId.get(cur);
        if (row?.parent_template_id && !visited.has(Number(row.parent_template_id))) {
          queue.push(Number(row.parent_template_id));
        }
        for (const ch of childrenMap.get(cur) || []) {
          if (!visited.has(ch)) queue.push(ch);
        }
      }
      lineageIds = Array.from(visited);
    } catch { /* fallback below */ }

    if (lineageIds.length > 0) {
      conditions.push(`gd.template_id = ANY($${paramIndex}::int[])`);
      params.push(lineageIds);
    } else {
      conditions.push(`LOWER(REGEXP_REPLACE(TRIM(t.name), '\\s+', ' ', 'g')) = $${paramIndex}`);
      params.push(normalizedTarget);
    }
    paramIndex++;
  }
  
  if (date_from) { 
    const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date_from).trim())
      ? new Date(`${String(date_from).trim()}T00:00:00.000+03:00`)
      : date_from;
    conditions.push(`gd.generated_at >= $${paramIndex}`); 
    params.push(fromDate); 
    paramIndex++;
  }
  
  if (date_to) { 
    const toDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date_to).trim())
      ? new Date(`${String(date_to).trim()}T23:59:59.999+03:00`)
      : `${date_to} 23:59:59.999`;
    conditions.push(`gd.generated_at <= $${paramIndex}`); 
    params.push(toDate); 
    paramIndex++;
  }
  
  if (status) { 
    conditions.push(`gd.status = $${paramIndex}`); 
    params.push(status); 
    paramIndex++;
  }
  
  // Filter by generator (for admin roles who can search by generator)
  if (generated_by && (!req.user || req.user.role === 'super_admin' || req.user.role === 'system_admin')) { 
    conditions.push(`gd.generated_by = $${paramIndex}`); 
    params.push(generated_by); 
    paramIndex++;
  }
  
  // Filter by approver (for admin roles who can search by approver)
  if (approver_id && (!req.user || req.user.role === 'super_admin' || req.user.role === 'system_admin')) {
    conditions.push(`EXISTS (SELECT 1 FROM signature_requests sr WHERE sr.doc_id = gd.id AND sr.approver_id = $${paramIndex})`);
    params.push(approver_id);
    paramIndex++;
  }

  const whereClause = `WHERE ${conditions.join(' AND ')}`;

  try {
    const [rows] = await pool.query(
      `SELECT gd.id, gd.doc_uuid, gd.record_identifier, gd.status, gd.generated_at,
              gd.verification_code, gd.finalized_at, gd.is_locked,
              gd.recipient_name, gd.recipient_email,
              gd.archive_status, gd.deleted_at, gd.template_id, gd.generated_by, t.data_source_table,
              gd.metadata->>'fileName' AS meta_file_name,
              t.name AS template_name, t.category AS template_category, COALESCE(u.full_name, 'Unknown Generator') AS generated_by_name,
              latest_sr.approver_id, approver_u.full_name AS approver_name,
              latest_sr.status AS signature_status, latest_sr.rejection_reason,
              latest_sr.created_at AS sent_for_approval_at, latest_sr.approved_at,
              EXTRACT(EPOCH FROM (latest_sr.approved_at - latest_sr.created_at))/60 AS approval_time_minutes,
              latest_dd.id AS latest_delivery_id,
              latest_dd.recipient_email AS delivered_to, latest_dd.recipient_name AS delivered_to_name,
              latest_dd.sent_at AS delivered_at, latest_dd.email_status AS delivery_email_status,
              latest_dd.ownership_status, latest_dd.downloaded_at,
              latest_dd.workflow_acknowledged_at, latest_dd.workflow_user_signed_at,
              latest_dd.workflow_completed_at, latest_dd.workflow_response,
              latest_dd.workflow_signature_data
       FROM generated_docs gd
       JOIN templates t ON t.id = gd.template_id
       LEFT JOIN users u ON u.id = gd.generated_by
       LEFT JOIN LATERAL (
         SELECT sr2.id, sr2.approver_id, sr2.status, sr2.rejection_reason, 
                sr2.created_at, sr2.approved_at
         FROM signature_requests sr2
         WHERE sr2.doc_id = gd.id
         ORDER BY sr2.created_at DESC
         LIMIT 1
       ) latest_sr ON true
       LEFT JOIN users approver_u ON approver_u.id = latest_sr.approver_id
       LEFT JOIN LATERAL (
         SELECT dd2.id, dd2.recipient_email, dd2.recipient_name, dd2.sent_at, dd2.email_status,
                dd2.ownership_status, dd2.downloaded_at,
                dd2.workflow_acknowledged_at, dd2.workflow_user_signed_at,
                dd2.workflow_completed_at, dd2.workflow_response, dd2.workflow_signature_data
         FROM document_deliveries dd2
         WHERE dd2.doc_id = gd.id
           AND (dd2.email_status = 'sent'
                OR dd2.workflow_completed_at IS NOT NULL
                OR dd2.workflow_user_signed_at IS NOT NULL
                OR dd2.workflow_acknowledged_at IS NOT NULL
                OR dd2.workflow_response IS NOT NULL)
         ORDER BY (dd2.workflow_completed_at IS NOT NULL OR dd2.workflow_user_signed_at IS NOT NULL OR dd2.workflow_acknowledged_at IS NOT NULL OR dd2.workflow_response IS NOT NULL) DESC,
                  dd2.sent_at DESC NULLS LAST, dd2.id DESC
         LIMIT 1
       ) latest_dd ON true
       ${whereClause}
       ORDER BY gd.generated_at DESC`,
      params
    );
    
    const enrichedRows = rows.map((row) => {
      const dateObj = row.generated_at ? new Date(row.generated_at) : new Date();
      const rawName = (row.meta_file_name && row.meta_file_name !== 'document.pdf')
        ? row.meta_file_name
        : buildFileName(row.template_name || 'Document', row.record_identifier || row.doc_uuid || String(row.id), dateObj);
      const friendlyName = String(rawName).trim().replace(/["\\\r\n/]/g, '_') || 'document.pdf';
      let viewUrl = null;
      if (req.user && !row.deleted_at) {
        const viewToken = signDocViewToken({ id: req.user.id, role: req.user.role, docId: row.id });
        viewUrl = `/api/documents/${row.id}/view/${encodeURIComponent(friendlyName)}?token=${encodeURIComponent(viewToken)}`;
      }
      return {
        ...row,
        file_name: friendlyName,
        view_url: viewUrl,
      };
    });

    console.log(`[audit] searchDocuments: Found ${enrichedRows.length} document(s) for user ${generated_by || 'all'}`);
    
    return res.status(200).json({ success: true, message: 'Documents fetched.', data: enrichedRows });
  } catch (err) {
    console.error('[audit] search error:', err);
    console.error('[audit] error stack:', err.stack);
    return res.status(500).json({ success: false, message: 'Failed to search documents.' });
  }
}

/**
 * FR-040: docs older than 2 years auto-move to cold storage.
 * Called periodically by the scheduler.
 */
async function archiveOldDocuments() {
  const fs = require('fs');
  const path = require('path');
  const { getAppSettings } = require('../utils/appSettings');
  const archiveDir = path.join(__dirname, '..', '..', 'storage', 'archive');
  if (!fs.existsSync(archiveDir)) fs.mkdirSync(archiveDir, { recursive: true });

  try {
    const { archiveYears } = getAppSettings();
    const [rows] = await pool.query(
      `SELECT id, file_path FROM generated_docs
       WHERE generated_at < (NOW() - INTERVAL ? YEAR) AND archive_status = 'active'`,
      [archiveYears]
    );

    let movedCount = 0;
    for (const row of rows) {
      // The row (and its searchable metadata) always stays in generated_docs — FR-040
      // only ever relocates the underlying file to cold storage, never the DB index.
      const newPath = fs.existsSync(row.file_path)
        ? path.join(archiveDir, path.basename(row.file_path))
        : row.file_path;
      if (fs.existsSync(row.file_path)) fs.renameSync(row.file_path, newPath);
      await pool.query(
        `UPDATE generated_docs SET file_path = ?, archive_status = 'archived', archived_at = NOW() WHERE id = ?`,
        [newPath, row.id]
      );
      movedCount += 1;
    }

    if (movedCount > 0) console.log(`[scheduler] Archived ${movedCount} document(s) older than ${archiveYears} year(s).`);
    return movedCount;
  } catch (err) {
    console.error('[scheduler] archiveOldDocuments error:', err.message);
    return 0;
  }
}

/**
 * GET /api/dashboard/trends
 * Backs the KPI Dashboard's charts: documents generated per day over the last 14 days,
 * plus a current breakdown of documents by status, so the module doesn't have to ship
 * a charting library — the frontend renders these as lightweight inline SVG charts.
 */
async function getDashboardTrends(req, res) {
  try {
    // Last 14 days of document generation - PostgreSQL syntax
    const [dailyRows] = await pool.query(
      `SELECT DATE(generated_at) AS day, COUNT(*) AS count
       FROM generated_docs
       WHERE generated_at >= (CURRENT_DATE - INTERVAL '13 days') 
         AND deleted_at IS NULL
       GROUP BY DATE(generated_at)
       ORDER BY day ASC`
    );

    // Fill in any gaps so the chart always shows a full, continuous 14-day axis.
    const byDay = new Map(dailyRows.map((r) => [
      (r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day)), 
      parseInt(r.count) || 0,
    ]));
    const daily = [];
    for (let i = 13; i >= 0; i -= 1) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toISOString().slice(0, 10);
      daily.push({ day: key, count: byDay.get(key) || 0 });
    }

    // Status breakdown - count by current status
    const [statusRows] = await pool.query(
      `SELECT status, COUNT(*) AS count 
       FROM generated_docs 
       WHERE deleted_at IS NULL 
       GROUP BY status
       ORDER BY count DESC`
    );

    console.log('[audit] Trends calculated:', {
      dailyDays: daily.length,
      statusBreakdownCount: statusRows.length,
      totalDocs: statusRows.reduce((sum, r) => sum + (parseInt(r.count) || 0), 0)
    });

    return res.status(200).json({
      success: true,
      message: 'Dashboard trends fetched.',
      data: { 
        daily, 
        statusBreakdown: statusRows.map(r => ({
          status: r.status,
          count: parseInt(r.count) || 0
        }))
      },
    });
  } catch (err) {
    console.error('[audit] trends error:', err);
    console.error('[audit] trends error stack:', err.stack);
    return res.status(500).json({ success: false, message: 'Failed to fetch dashboard trends.' });
  }
}

/**
 * GET /api/reports/filter-options
 * FR-039: populates the Template / Generator / Approver dropdowns on the Reports &
 * Document Search screen. Scoped to this admin-only module rather than reusing
 * GET /api/users (super_admin only) so system_admin — who also has audit access —
 * isn't locked out of the filters.
 */
async function getReportFilterOptions(req, res) {
  try {
    // 1. Templates: ONLY the exact latest non-deleted templates found on the Templates page
    const [templates] = await pool.query(
      `SELECT MIN(t.id) AS id, t.name, MIN(t.category) AS category
       FROM templates t
       WHERE t.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM templates child
           WHERE child.parent_template_id = t.id
         )
       GROUP BY t.name
       ORDER BY t.name ASC`
    );

    // 2. Generators: ALL active registered 'generator' users + 'super_admin' (common across lists)
    const [generators] = await pool.query(
      `SELECT id, full_name, email, role
       FROM users
       WHERE is_active = 1
         AND role IN ('generator', 'super_admin')
       ORDER BY full_name ASC, id ASC`
    );

    // 3. Approvers: ALL active registered 'approver' users + 'super_admin' (common across lists)
    const [approvers] = await pool.query(
      `SELECT id, full_name, email, role
       FROM users
       WHERE is_active = 1
         AND role IN ('approver', 'super_admin')
       ORDER BY full_name ASC, id ASC`
    );

    return res.status(200).json({
      success: true,
      message: 'Filter options fetched.',
      data: { templates, generators, approvers },
    });
  } catch (err) {
    console.error('[audit] filter options error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch filter options.' });
  }
}

/**
 * GET /api/archive/overview
 * FR-040: everything Archive Management needs — documents approaching the retention
 * window, documents already over it (awaiting the next scheduler pass), and documents
 * already moved to cold storage — each with its DB index status (always "indexed":
 * the row and its searchable metadata stay in generated_docs regardless of where the
 * underlying file lives, which is the whole point of FR-040).
 */
async function getArchiveOverview(req, res) {
  try {
    const { archiveYears } = require('../utils/appSettings').getAppSettings();
    const WARNING_DAYS = 60; // documents entering this window show as "approaching"
    const retentionDays = archiveYears * 365;

    // PostgreSQL query with INTERVAL syntax
    const [rows] = await pool.query(
      `SELECT gd.id, gd.doc_uuid, gd.record_identifier, gd.status, gd.archive_status,
              gd.archived_at, gd.file_path, gd.generated_at, t.name AS template_name,
              EXTRACT(DAY FROM (NOW() - gd.generated_at)) AS age_days
       FROM generated_docs gd
       JOIN templates t ON t.id = gd.template_id
       WHERE gd.deleted_at IS NULL AND (
          gd.archive_status = 'archived'
          OR gd.generated_at <= (NOW() - INTERVAL '${retentionDays - WARNING_DAYS} days')
       )
       ORDER BY gd.generated_at ASC`
    );

    const data = rows.map((r) => {
      const ageDays = parseInt(r.age_days) || 0;
      let retentionState;
      if (r.archive_status === 'archived') retentionState = 'archived';
      else if (ageDays >= retentionDays) retentionState = 'overdue';
      else retentionState = 'approaching';

      return {
        id: r.id,
        doc_uuid: r.doc_uuid,
        record_identifier: r.record_identifier,
        template_name: r.template_name,
        status: r.status,
        retention_state: retentionState,
        age_days: ageDays,
        generated_at: r.generated_at,
        archived_at: r.archived_at,
        storage_location: r.archive_status === 'archived'
          ? 'Cold storage (file-system archive)'
          : 'Primary storage',
        file_path: r.file_path,
        db_index_status: 'Indexed', // metadata/index row is never removed — only the file moves
      };
    });

    console.log('[getArchiveOverview] Archive data calculated:', {
      retentionYears: archiveYears,
      totalDocuments: data.length,
      approaching: data.filter((d) => d.retention_state === 'approaching').length,
      overdue: data.filter((d) => d.retention_state === 'overdue').length,
      archived: data.filter((d) => d.retention_state === 'archived').length
    });

    return res.status(200).json({
      success: true,
      message: data.length > 0 
        ? 'Archive overview fetched.' 
        : 'No documents matching archive criteria found.',
      data: {
        retentionYears: archiveYears,
        documents: data,
        summary: {
          approaching: data.filter((d) => d.retention_state === 'approaching').length,
          overdue: data.filter((d) => d.retention_state === 'overdue').length,
          archived: data.filter((d) => d.retention_state === 'archived').length,
        },
      },
    });
  } catch (err) {
    console.error('[audit] archive overview error:', err);
    console.error('[audit] archive overview stack:', err.stack);
    return res.status(500).json({ success: false, message: 'Failed to fetch archive overview.' });
  }
}

/**
 * POST /api/archive/run
 * FR-040: lets an admin trigger the archive sweep on demand (in addition to the daily
 * scheduled job in scheduler.js) — e.g. right after lowering the retention window, or
 * to confirm overdue documents are moved without waiting for the next scheduled run.
 */
async function runArchiveNow(req, res) {
  try {
    const movedCount = await archiveOldDocuments();
    return res.status(200).json({
      success: true,
      message: movedCount > 0
        ? `Archived ${movedCount} document(s) older than the retention period.`
        : 'No documents are currently over the retention period.',
      data: { movedCount },
    });
  } catch (err) {
    console.error('[audit] manual archive run error:', err);
    return res.status(500).json({ success: false, message: 'Archive run failed.' });
  }
}

module.exports = {
  getAuditTrail,
  getAuditTrailCsv,
  getDashboardKpis,
  getDashboardTrends,
  getMonthlyReportCsv,
  getMonthlyReportPreview,
  searchDocuments,
  getReportFilterOptions,
  getArchiveOverview,
  runArchiveNow,
  archiveOldDocuments,
};
