const { pool } = require('../config/db');
const { extractPlaceholders, guessDataType } = require('../utils/placeholderParser');
const { recordAudit } = require('../utils/auditLog');

/**
 * FR-017: "DRAFT" is not a valid template-level watermark choice — it's an automatic,
 * status-driven watermark the system stamps onto any unapproved document regardless of
 * template config (see resolveWatermarkForStatus in documentAssembler.js). If an admin
 * (or a direct API call bypassing the UI, which no longer offers "DRAFT" as an option —
 * see TemplateForm.jsx) saved "DRAFT" as a template's permanent watermark, a signed/
 * final document would still show "DRAFT" forever, since that literal value would be
 * carried straight through post-approval. Reject it outright here so the bad value can
 * never even reach the database, whichever client sent the request.
 */
function normalizeWatermarkText(watermarkText) {
  if (!watermarkText) return { ok: true, value: null };
  const trimmed = String(watermarkText).trim();
  if (trimmed.toUpperCase() === 'DRAFT') {
    return {
      ok: false,
      message: '"DRAFT" can\'t be set as a template\'s watermark — it\'s applied automatically to every unapproved document. Choose CONFIDENTIAL, FINAL, or leave it unset.',
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * GET /api/templates
 * Returns only the LATEST version in each template lineage.
 * A row is "latest" if no other row points to it via parent_template_id.
 * (FR-006: editing creates a new version; list should show current versions.)
 */
async function listTemplates(req, res) {
  try {
    const { category, status } = req.query;

    const conditions = [
      `NOT EXISTS (SELECT 1 FROM templates child WHERE child.parent_template_id = t.id)`,
      `t.deleted_at IS NULL`, // Exclude soft-deleted templates
    ];
    const params = [];
    let paramIndex = 1;

    if (category) {
      conditions.push(`t.category = $${paramIndex}`);
      params.push(category);
      paramIndex++;
    }
    if (status) {
      conditions.push(`t.status = $${paramIndex}`);
      params.push(status);
      paramIndex++;
    }

    const [rows] = await pool.query(
      `SELECT t.id, t.name, t.category, t.description, t.version, t.status,
              t.watermark_text, t.page_orientation, t.data_source_table, t.data_source_connection_id,
              t.workflow_config, t.created_at, t.updated_at, u.full_name AS created_by_name
       FROM templates t
       LEFT JOIN users u ON u.id = t.created_by
       WHERE ${conditions.join(' AND ')}
       ORDER BY t.updated_at DESC`,
      params
    );

    // Parse workflow_config for each template
    const templates = rows.map(template => {
      if (template.workflow_config) {
        template.workflow_config = typeof template.workflow_config === 'string'
          ? JSON.parse(template.workflow_config)
          : template.workflow_config;
      }
      return template;
    });

    return res.status(200).json({
      success: true,
      message: 'Templates fetched successfully.',
      data: templates,
    });
  } catch (err) {
    console.error('[templates] list error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch templates.' });
  }
}

/**
 * GET /api/templates/:id
 * Full structured data for View and for Edit-mode prefill.
 */
async function getTemplateById(req, res) {
  try {
    const { id } = req.params;

    const [rows] = await pool.query(
      `SELECT t.*, u.full_name AS created_by_name
       FROM templates t
       LEFT JOIN users u ON u.id = t.created_by
       WHERE t.id = $1 AND t.deleted_at IS NULL LIMIT 1`,
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Template not found.' });
    }

    const template = rows[0];
    
    // Parse workflow_config if it's a string (for backward compatibility)
    if (template.workflow_config) {
      template.workflow_config = typeof template.workflow_config === 'string' 
        ? JSON.parse(template.workflow_config) 
        : template.workflow_config;
    }
    if (template.data_source_config) {
      template.data_source_config = typeof template.data_source_config === 'string'
        ? JSON.parse(template.data_source_config)
        : template.data_source_config;
    }

    const [placeholders] = await pool.query(
      `SELECT id, field_path, data_type, is_loopable, default_value
       FROM template_placeholders WHERE template_id = $1`,
      [id]
    );

    return res.status(200).json({
      success: true,
      message: 'Template fetched successfully.',
      data: { ...template, placeholders },
    });
  } catch (err) {
    console.error('[templates] getById error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch template.' });
  }
}

// These are injected automatically at render time (see templateRenderer.js withAutoDates)
// and are never mapped to a data source column, so they should never be stored as
// template_placeholders rows — doing so would make them show up as "missing field"
// in the bulk validation report even though they're always auto-filled.
// Note: there is no auto-injected "effective_date" — only the generation date
// (Gregorian and Ethiopian calendar) is ever auto-filled.
const AUTO_INJECTED_FIELDS = new Set(['generation_date', 'generation_date_gc', 'generation_date_ec', 'generation_date_am', 'generation_date_ec_am']);

/**
 * Template names must be unique (case-insensitive, whitespace-trimmed) so the same
 * document type — e.g. "Employee Certificate" — never gets created twice.
 * Matches across ALL rows (any version/status), because versioning goes through
 * updateTemplate (which reuses the same name on purpose) rather than createTemplate.
 * `excludeIds`, when given, exempts a specific set of row ids from the check — used by
 * updateTemplate so renaming a template doesn't collide with its own version lineage.
 */
async function findDuplicateTemplateName(connection, name, excludeIds = []) {
  const trimmed = (name || '').trim();
  if (!trimmed) return null;

  let sql = 'SELECT id, name, version, status FROM templates WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND deleted_at IS NULL';
  const params = [trimmed];
  if (excludeIds.length > 0) {
    const placeholders = excludeIds.map((_, i) => `$${i + 2}`).join(',');
    sql += ` AND id NOT IN (${placeholders})`;
    params.push(...excludeIds);
  }
  sql += ' LIMIT 1';

  const [rows] = await connection.query(sql, params);
  return (rows && rows[0]) || null;
}

/**
 * Walks a template's full version lineage (both older and newer versions, following
 * parent_template_id in both directions) and returns every row id in it. Used so an
 * edit/rename can be checked against *other* templates without flagging itself or its
 * own past/future versions as a "duplicate". Versioning in this app is a linear chain,
 * but this walks defensively in case that ever changes.
 */
async function getLineageIds(connection, startId) {
  const ids = new Set([startId]);

  // Walk upward through parents.
  let current = startId;
  for (let i = 0; i < 100; i++) {
    const [rows] = await connection.query(
      'SELECT parent_template_id FROM templates WHERE id = $1',
      [current]
    );
    const row = rows && rows[0];
    if (!row || !row.parent_template_id || ids.has(row.parent_template_id)) break;
    ids.add(row.parent_template_id);
    current = row.parent_template_id;
  }

  // Walk downward through children, repeatedly, until no new rows are found.
  let grew = true;
  while (grew) {
    grew = false;
    const idList = Array.from(ids);
    const placeholders = idList.map((_, idx) => `$${idx + 1}`).join(',');
    const [children] = await connection.query(
      `SELECT id FROM templates WHERE parent_template_id IN (${placeholders})`,
      idList
    );
    for (const child of children || []) {
      if (!ids.has(child.id)) {
        ids.add(child.id);
        grew = true;
      }
    }
  }

  return Array.from(ids);
}

/**
 * Rolls back a transaction defensively. If the underlying connection has already
 * died (e.g. MySQL reset it mid-query because the payload exceeded max_allowed_packet),
 * connection.rollback() itself throws — and if that throw isn't caught here, the
 * caller's catch block never reaches its res.status(...).json(...) line, so the
 * client never gets a response and the UI hangs forever (e.g. stuck on "Saving").
 * This must ALWAYS be called from inside a try/catch in the caller, never bare.
 */
async function safeRollback(connection, context) {
  try {
    await connection.rollback();
  } catch (rollbackErr) {
    console.error(`[templates] ${context}: rollback failed (connection likely already lost):`, rollbackErr.message);
  }
}

/**
 * Turns a raw DB error into a message that actually tells the user what to do.
 * A dropped connection (ECONNRESET / PROTOCOL_CONNECTION_LOST) during a template
 * save is, in practice, almost always caused by an embedded image (logo/signature)
 * in the header/body/footer HTML being large enough to exceed MySQL's
 * max_allowed_packet, which makes the server kill the connection outright.
 */
function describeSaveError(err) {
  const isConnectionLoss =
    err.code === 'ECONNRESET' ||
    err.code === 'PROTOCOL_CONNECTION_LOST' ||
    err.code === 'ER_NET_PACKET_TOO_LARGE' ||
    err.fatal === true;

  if (isConnectionLoss) {
    return 'The database connection was reset while saving. This usually means an inserted image (logo/signature) is too large — try using a smaller image, or ask an admin to increase MySQL\'s max_allowed_packet setting.';
  }
  return null; // caller falls back to its own generic message
}

async function savePlaceholders(connection, templateId, headerHtml, bodyHtml, footerHtml) {
  const fieldPaths = extractPlaceholders(headerHtml, bodyHtml, footerHtml)
    .filter((fp) => !AUTO_INJECTED_FIELDS.has(fp));
  if (fieldPaths.length === 0) return;

  const values = fieldPaths.map((fp) => ({
    template_id: templateId,
    field_path: fp,
    data_type: guessDataType(fp),
    is_loopable: fp.includes('[]') || fp.toLowerCase().includes('each') ? 1 : 0,
    default_value: null,
  }));

  // Use pool directly if no connection provided (async mode)
  const db = connection || pool;
  
  // PostgreSQL multi-row insert
  for (const val of values) {
    await db.query(
      `INSERT INTO template_placeholders (template_id, field_path, data_type, is_loopable, default_value)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (template_id, field_path) DO NOTHING`,
      [val.template_id, val.field_path, val.data_type, val.is_loopable, val.default_value]
    );
  }
}

/**
 * Validates and normalizes A4 page orientation ('portrait' | 'landscape').
 * Defaults to 'portrait' when omitted/null for backward compatibility.
 */
function normalizePageOrientation(raw, fallback = 'portrait') {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: fallback === 'landscape' ? 'landscape' : 'portrait' };
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized !== 'portrait' && normalized !== 'landscape') {
    return { ok: false, message: 'Page orientation must be either "portrait" or "landscape".' };
  }
  return { ok: true, value: normalized };
}

/**
 * POST /api/templates  (FR-001, FR-002, FR-008)
 */
async function createTemplate(req, res) {
  const {
    name, category, description, header_html, body_html, footer_html,
    watermark_text, page_orientation, data_source_table, data_source_connection_id, data_source_config, logo_path,
    workflow_config,
  } = req.body;

  if (!name || !category) {
    return res.status(400).json({ success: false, message: 'Name and category are required.' });
  }

  const watermarkCheck = normalizeWatermarkText(watermark_text);
  if (!watermarkCheck.ok) {
    return res.status(400).json({ success: false, message: watermarkCheck.message });
  }

  const orientationCheck = normalizePageOrientation(page_orientation, 'portrait');
  if (!orientationCheck.ok) {
    return res.status(400).json({ success: false, message: orientationCheck.message });
  }

  try {
    // Check if a template with this name already exists (case-insensitive, whitespace-trimmed)
    const duplicate = await findDuplicateTemplateName(pool, name);
    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: 'This template name already exists. Please choose another name.',
      });
    }

    // Single INSERT without transaction for better performance
    // Note: pool.query wrapper returns MySQL-style [rows, fields] format
    const [rows] = await pool.query(
      `INSERT INTO templates
        (name, category, description, version, header_html, body_html, footer_html,
         watermark_text, page_orientation, data_source_table, data_source_connection_id, data_source_config, logo_path,
         workflow_config, status, created_by)
       VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'active', $14)
       RETURNING id, version`,
      [name, category, description || null, header_html || '', body_html || '', footer_html || '',
        watermarkCheck.value, orientationCheck.value, data_source_table || null, data_source_connection_id || null,
        data_source_config ? (typeof data_source_config === 'string' ? data_source_config : JSON.stringify(data_source_config)) : null,
        logo_path || null,
        workflow_config ? JSON.stringify(workflow_config) : null,
        req.user.id]
    );

    const newId = rows[0].id;
    
    console.log('[templates] Template created successfully, id:', newId);
    
    // Async audit logging (non-blocking)
    recordAudit({ 
      userId: req.user.id, 
      docId: null, 
      action: 'CREATE_TEMPLATE', 
      details: { templateId: newId, name }, 
      req 
    }).catch(err => console.error('[audit] failed to log template creation:', err));

    // Async placeholder extraction (non-blocking) - can be done in background
    savePlaceholders(null, newId, header_html, body_html, footer_html)
      .catch(err => console.error('[placeholders] failed to save:', err));

    return res.status(201).json({
      success: true,
      message: 'Template created successfully.',
      data: { id: newId, version: 1 },
    });
  } catch (err) {
    console.error('[templates] create error:', err);
    console.error('[templates] error stack:', err.stack);
    
    // Handle duplicate name error
    if (err.code === '23505') { // PostgreSQL unique violation
      return res.status(409).json({
        success: false,
        message: 'This template name already exists. Please choose another name.',
      });
    }
    
    return res.status(500).json({
      success: false,
      message: err.message || 'Failed to create template.',
    });
  }
}

/**
 * PUT /api/templates/:id  (FR-006: editing creates a NEW VERSION, doesn't mutate the old one)
 * The old row is preserved untouched (existing generated_docs keep pointing at it).
 * A new row is inserted with version + 1 and parent_template_id = old id.
 */
async function updateTemplate(req, res) {
  const { id } = req.params;
  const {
    name, category, description, header_html, body_html, footer_html,
    watermark_text, page_orientation, data_source_table, data_source_connection_id, data_source_config, logo_path,
    workflow_config,
  } = req.body;

  if (!name || !category) {
    return res.status(400).json({ success: false, message: 'Name and category are required.' });
  }

  const watermarkCheck = normalizeWatermarkText(watermark_text);
  if (!watermarkCheck.ok) {
    return res.status(400).json({ success: false, message: watermarkCheck.message });
  }

  try {
    // Get existing template
    const [existingRows] = await pool.query('SELECT * FROM templates WHERE id = $1 LIMIT 1', [id]);
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Template not found.' });
    }
    const existing = existingRows[0];

    const orientationCheck = normalizePageOrientation(page_orientation, existing.page_orientation || 'portrait');
    if (!orientationCheck.ok) {
      return res.status(400).json({ success: false, message: orientationCheck.message });
    }

    // For editing/updating an existing template, do not restrict or ask to change the template name.
    // Name uniqueness check applies strictly when creating a new template (createTemplate).

    // Single INSERT for new version without mutating past versions
    const [rows] = await pool.query(
      `INSERT INTO templates
        (name, category, description, version, parent_template_id, header_html, body_html, footer_html,
         watermark_text, page_orientation, data_source_table, data_source_connection_id, data_source_config, logo_path,
         workflow_config, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       RETURNING id, version`,
      [
        name, category, description || null,
        existing.version + 1, existing.id,
        header_html || '', body_html || '', footer_html || '',
        watermarkCheck.value, orientationCheck.value, data_source_table || null, data_source_connection_id || null,
        data_source_config ? (typeof data_source_config === 'string' ? data_source_config : JSON.stringify(data_source_config)) : (existing.data_source_config || null),
        logo_path || null,
        workflow_config ? JSON.stringify(workflow_config) : null,
        existing.status,
        req.user.id,
      ]
    );

    const newId = rows[0].id;
    const newVersion = rows[0].version;
    
    console.log('[templates] Template updated successfully, new id:', newId, 'version:', newVersion);
    
    // Async placeholder extraction (non-blocking)
    savePlaceholders(null, newId, header_html, body_html, footer_html)
      .catch(err => console.error('[placeholders] failed to save:', err));

    // Async audit logging (non-blocking)
    recordAudit({
      userId: req.user.id, action: 'UPDATE_TEMPLATE',
      details: { previousTemplateId: existing.id, newTemplateId: newId, newVersion },
      req,
    }).catch(err => console.error('[audit] failed to log template update:', err));

    return res.status(200).json({
      success: true,
      message: `Template updated — new version v${newVersion} created.`,
      data: { id: newId, version: newVersion, previousId: existing.id },
    });
  } catch (err) {
    console.error('[templates] update error:', err);
    console.error('[templates] error stack:', err.stack);
    
    return res.status(500).json({
      success: false,
      message: err.message || 'Failed to update template.',
    });
  }
}

/**
 * DELETE /api/templates/:id
 * Soft delete - marks the template as deleted without removing it from the database.
 * This preserves referential integrity for documents that were generated from this template,
 * while hiding it from the UI immediately.
 */
async function deleteTemplate(req, res) {
  const { id } = req.params;
  try {
    // Check if template exists and is not already deleted
    const [[template]] = await pool.query(
      'SELECT id, name, deleted_at FROM templates WHERE id = ?',
      [id]
    );

    if (!template) {
      return res.status(404).json({ success: false, message: 'Template not found.' });
    }

    if (template.deleted_at) {
      return res.status(410).json({ success: false, message: 'Template has already been deleted.' });
    }

    // Soft delete the template
    const [result] = await pool.query(
      'UPDATE templates SET deleted_at = NOW() WHERE id = ?',
      [id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Template not found.' });
    }

    await recordAudit({ userId: req.user.id, action: 'DELETE_TEMPLATE', details: { templateId: Number(id), templateName: template.name }, req });

    return res.status(200).json({ success: true, message: 'Template deleted successfully.' });
  } catch (err) {
    console.error('[templates] delete error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete template.' });
  }
}

/**
 * PATCH /api/templates/:id/status   body: { status: 'active' | 'archived' }  (FR-007)
 */
async function updateTemplateStatus(req, res) {
  const { id } = req.params;
  const { status } = req.body;

  if (!['active', 'archived'].includes(status)) {
    return res.status(400).json({ success: false, message: "Status must be 'active' or 'archived'." });
  }

  try {
    const [result] = await pool.query('UPDATE templates SET status = ? WHERE id = ?', [status, id]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Template not found.' });
    }

    await recordAudit({
      userId: req.user.id,
      action: status === 'archived' ? 'ARCHIVE_TEMPLATE' : 'UPDATE_TEMPLATE',
      details: { templateId: Number(id), status },
      req,
    });

    return res.status(200).json({ success: true, message: `Template marked as ${status}.`, data: { id: Number(id), status } });
  } catch (err) {
    console.error('[templates] status update error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update template status.' });
  }
}

module.exports = {
  listTemplates,
  getTemplateById,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  updateTemplateStatus,
  findDuplicateTemplateName,
  getLineageIds,
};

