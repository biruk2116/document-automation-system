const fs = require('fs');
const path = require('path');
const { pool } = require('../config/db');
const { STORAGE_ROOT } = require('./fileStorage');
const { assembleDocumentHtml, resolveWatermarkForStatus } = require('./documentAssembler');
const { htmlToPdfBuffer } = require('./pdfGenerator');

/**
 * Validates that a buffer is a non-empty, genuine PDF document.
 *
 * @param {Buffer|Uint8Array} rawData - Data to validate
 * @param {string} context - Context for error messages
 * @returns {Buffer} Normalized Node.js Buffer
 */
function validatePdfBuffer(rawData, context = 'PDF Document') {
  if (!rawData) {
    throw new Error(`${context}: PDF buffer is missing or undefined.`);
  }

  // Normalize Uint8Array or ArrayBuffer to Node.js Buffer
  let buffer = rawData;
  if (!Buffer.isBuffer(buffer)) {
    if (buffer instanceof Uint8Array || ArrayBuffer.isView(buffer)) {
      buffer = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    } else if (buffer instanceof ArrayBuffer) {
      buffer = Buffer.from(buffer);
    } else {
      throw new Error(`${context}: Invalid PDF data type (${typeof buffer}). Expected Buffer or Uint8Array.`);
    }
  }

  // Check size
  if (buffer.length === 0) {
    throw new Error(`${context}: PDF buffer is empty (0 bytes).`);
  }

  // Check PDF magic header (%PDF-)
  const magic = buffer.subarray(0, 5).toString('ascii');
  if (magic !== '%PDF-') {
    throw new Error(`${context}: Invalid PDF format. File begins with "${magic.replace(/[\x00-\x1F\x7F-\xFF]/g, '?')}" instead of "%PDF-".`);
  }

  return buffer;
}

/**
 * Resiliently retrieves the original PDF file bytes as a validated Node.js Buffer.
 *
 * Execution Order:
 * 1. Checks existing generated PDF file at doc.file_path directly.
 * 2. Checks STORAGE_ROOT with basename(doc.file_path) (handles environment redeployments).
 * 3. Checks STORAGE_ROOT with doc.doc_uuid.pdf.
 * 4. Checks relative path from backend directory.
 * 5. If missing from storage, falls back to dynamic regeneration using doc.metadata.renderPieces.
 * 6. Validates buffer type, size > 0, and %PDF- magic header.
 *
 * @param {Object} doc - Database row from generated_docs
 * @returns {Promise<{ buffer: Buffer, resolvedPath: string, source: string }>}
 */
async function retrieveDocumentPdfBuffer(doc, options = {}) {
  const dbClient = options.dbClient || pool;
  if (!doc) {
    throw new Error('Document record is required for PDF retrieval.');
  }

  const docIdStr = doc.doc_uuid || `DOC_ID_${doc.id}`;
  console.log(`[documentPdfService] Retrieving PDF for doc #${doc.id} (${docIdStr})...`);

  // Ensure storage directory exists
  if (!fs.existsSync(STORAGE_ROOT)) {
    fs.mkdirSync(STORAGE_ROOT, { recursive: true });
  }

  // Candidate paths to check for the existing PDF file
  const candidatePaths = [];

  if (doc.file_path) {
    // 1. Direct path from DB
    candidatePaths.push({ path: doc.file_path, label: 'db_file_path' });

    // 2. STORAGE_ROOT + basename
    const filename = path.basename(doc.file_path);
    const storageRootPath = path.join(STORAGE_ROOT, filename);
    if (storageRootPath !== doc.file_path) {
      candidatePaths.push({ path: storageRootPath, label: 'storage_root_basename' });
    }

    // 3. Relative path resolution from backend root
    const relPath = path.resolve(__dirname, '..', '..', doc.file_path);
    if (relPath !== doc.file_path && relPath !== storageRootPath) {
      candidatePaths.push({ path: relPath, label: 'relative_path' });
    }
  }

  // 4. STORAGE_ROOT + doc_uuid.pdf
  if (doc.doc_uuid) {
    const uuidPath = path.join(STORAGE_ROOT, `${doc.doc_uuid}.pdf`);
    candidatePaths.push({ path: uuidPath, label: 'storage_root_uuid' });
  }

  // Try candidate paths in order (strictly confined to STORAGE_ROOT regular .pdf files)
  const resolvedRoot = path.resolve(STORAGE_ROOT);
  const cmpRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  for (const candidate of candidatePaths) {
    try {
      if (!candidate.path || path.extname(candidate.path).toLowerCase() !== '.pdf') continue;
      const resolvedCandidate = path.resolve(candidate.path);
      const cmpCandidate = process.platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;
      const rel = path.relative(cmpRoot, cmpCandidate);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        console.warn(`[documentPdfService] Rejected path outside STORAGE_ROOT [${candidate.label}]: ${candidate.path}`);
        continue;
      }
      if (fs.existsSync(resolvedCandidate) && fs.statSync(resolvedCandidate).isFile()) {
        console.log(`[documentPdfService] Found existing PDF file at [${candidate.label}]: ${resolvedCandidate}`);
        const rawBytes = fs.readFileSync(resolvedCandidate);

        // Validate buffer length and %PDF- header
        const validatedBuffer = validatePdfBuffer(rawBytes, `Document ${docIdStr} [${candidate.label}]`);
        console.log(`[documentPdfService] ✓ PDF buffer verified from disk: ${validatedBuffer.length} bytes, %PDF- header intact.`);

        // Sync DB file_path if it changed to the working location (uses active tx client if provided)
        if (resolvedCandidate !== doc.file_path) {
          await dbClient.query('UPDATE generated_docs SET file_path = $1 WHERE id = $2', [resolvedCandidate, doc.id]).catch(() => {});
        }

        return {
          buffer: validatedBuffer,
          resolvedPath: resolvedCandidate,
          source: candidate.label,
        };
      }
    } catch (readErr) {
      console.warn(`[documentPdfService] Could not read candidate path ${candidate.path}:`, readErr.message);
    }
  }

  // Fallback: If existing physical file is missing, attempt dynamic regeneration
  console.log(`[documentPdfService] Existing file not found on disk. Attempting dynamic regeneration for ${docIdStr}...`);

  const meta = typeof doc.metadata === 'string' ? JSON.parse(doc.metadata) : (doc.metadata || {});
  const pieces = meta.renderPieces || {};

  if (!pieces.bodyHtml && !pieces.headerHtml && !doc.template_id) {
    throw new Error(`PDF file missing from storage and cannot be regenerated for document ${docIdStr}. Missing render pieces and template.`);
  }

  // Assemble HTML
  const assembledHtml = assembleDocumentHtml({
    ...pieces,
    watermarkText: resolveWatermarkForStatus(doc.status || 'draft', pieces.watermarkText),
    signatureHtml: pieces.signatureHtml || '',
  });

  if (!assembledHtml || assembledHtml.trim().length === 0) {
    throw new Error(`PDF regeneration failed for document ${docIdStr}: assembled HTML is empty.`);
  }

  console.log(`[documentPdfService] Rendering PDF buffer dynamically via Puppeteer for ${docIdStr}...`);
  const rawGenerated = await htmlToPdfBuffer(assembledHtml);

  // Validate generated buffer
  const validatedGeneratedBuffer = validatePdfBuffer(rawGenerated, `Regenerated Document ${docIdStr}`);

  // Cache to disk
  const targetFilename = doc.file_path ? path.basename(doc.file_path) : `${doc.doc_uuid || `doc_${doc.id}`}.pdf`;
  const targetPath = path.join(STORAGE_ROOT, targetFilename);
  fs.writeFileSync(targetPath, validatedGeneratedBuffer);
  console.log(`[documentPdfService] ✓ Regenerated PDF cached to disk: ${targetPath} (${validatedGeneratedBuffer.length} bytes)`);

  // Update DB file_path using active tx client when present (avoids FOR UPDATE row-lock deadlock)
  await dbClient.query('UPDATE generated_docs SET file_path = $1 WHERE id = $2', [targetPath, doc.id]).catch(() => {});

  return {
    buffer: validatedGeneratedBuffer,
    resolvedPath: targetPath,
    source: 'dynamically_regenerated',
  };
}

module.exports = {
  validatePdfBuffer,
  retrieveDocumentPdfBuffer,
};
