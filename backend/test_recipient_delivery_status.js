/**
 * Automated Verification Suite: Recipient Page Download Button Removal & Delivery Status Mapping
 * Covers all 7 testing requirements cleanly without mutating production DB state.
 */
'use strict';

require('dotenv').config();
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const { pool } = require('./src/config/db');
const {
  syncRequestDocStatus,
  computeWorkflowProgress,
} = require('./src/controllers/documentRequestController');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    failed++;
  }
}

(async () => {
  console.log('\n=== Recipient Delivery Status & UI Fix Verification ===\n');

  const frontendUtilUrl = pathToFileURL(
    path.resolve(__dirname, '..', 'frontend', 'src', 'utils', 'recipientDeliveryStatus.js')
  ).href;
  const { resolveRecipientDeliveryStatus } = await import(frontendUtilUrl);

  // ── Frontend Helper Tests (Cases 1–5) ───────────────────────────────────
  await test('Case 1 (Frontend): Successfully delivered document displays Delivered + delivery timestamp', () => {
    const ts = '2026-12-05T12:00:00.000Z';
    const info = resolveRecipientDeliveryStatus({
      status: 'Delivered',
      delivery_email_status: 'sent',
      delivery_sent_at: ts,
      workflow_progress: { delivery_status_label: 'Delivered', delivered_at: ts },
    });
    assert.strictEqual(info.label, 'Delivered');
    assert.strictEqual(info.isDelivered, true);
    assert.strictEqual(info.deliveredAt, ts);
  });

  await test('Case 2 (Frontend): Approved but not delivered never displays Delivered or Ready to Delivery', () => {
    const info = resolveRecipientDeliveryStatus({
      status: 'Approved',
      doc_status: 'final',
      delivery_email_status: null,
      workflow_progress: { delivery_status_label: 'Pending Delivery' },
    });
    assert.strictEqual(info.label, 'Pending Delivery');
    assert.strictEqual(info.isDelivered, false);
    assert.strictEqual(info.deliveredAt, null);
    assert.ok(!/ready to delivery|ready for delivery/i.test(info.label));
  });

  await test('Case 3 (Frontend): Failed email delivery attempt never displays Delivered', () => {
    const info = resolveRecipientDeliveryStatus({
      status: 'Approved',
      delivery_email_status: 'failed',
      delivery_sent_at: null,
    });
    assert.strictEqual(info.label, 'Delivery Failed');
    assert.strictEqual(info.isDelivered, false);
    assert.strictEqual(info.deliveredAt, null);

    // Even if stale status='Delivered' arrived alongside delivery_email_status='failed' without confirmation
    const stale = resolveRecipientDeliveryStatus({
      status: 'Delivered',
      delivery_email_status: 'failed',
      delivery_ownership_status: 'PENDING',
      delivery_downloaded_at: null,
    });
    assert.strictEqual(stale.label, 'Delivery Failed');
    assert.strictEqual(stale.isDelivered, false);
  });

  await test('Case 4 (Frontend): Processing / In Progress / Assigned documents display Processing', () => {
    for (const st of ['In Progress', 'Assigned', 'Processing']) {
      const info = resolveRecipientDeliveryStatus({ status: st });
      assert.strictEqual(info.label, 'Processing');
      assert.strictEqual(info.isDelivered, false);
    }
  });

  await test('Case 5 (Frontend): Pending delivery / Pending review displays accurate non-Delivered status', () => {
    const pendingInfo = resolveRecipientDeliveryStatus({ status: 'Pending' });
    assert.strictEqual(pendingInfo.label, 'Pending');
    assert.strictEqual(pendingInfo.isDelivered, false);

    const underReviewInfo = resolveRecipientDeliveryStatus({ status: 'Under Review' });
    assert.strictEqual(underReviewInfo.label, 'Under Review');
    assert.strictEqual(underReviewInfo.isDelivered, false);
  });

  // ── UI & Role Access Regression Checks (Cases 6–7) ──────────────────────
  await test('Case 6 (UI): RecipientRequestsPage has no Download PDF button/handlers and no Ready to Delivery label', () => {
    const recipientJsx = fs.readFileSync(
      path.resolve(__dirname, '..', 'frontend', 'src', 'pages', 'RecipientRequestsPage.jsx'),
      'utf8'
    );
    assert.ok(!/Download PDF/i.test(recipientJsx), 'Download PDF text must not exist on Recipient page');
    assert.ok(!/handleDownloadDoc/i.test(recipientJsx), 'handleDownloadDoc handler must be removed');
    assert.ok(!/downloadingId/i.test(recipientJsx), 'downloadingId state must be removed');
    assert.ok(!/IconDownload/i.test(recipientJsx), 'IconDownload import must be removed');
    assert.ok(!/Ready to Delivery|Ready for Delivery|Delivered & Ready/i.test(recipientJsx), 'Stale Ready label must be removed');
    assert.ok(/Successfully delivered document/.test(recipientJsx), 'Delivered confirmation label must be present');
    assert.ok(/Verification Code/.test(recipientJsx), 'Verification Code metadata must be displayed');
    assert.ok(/Document ID/.test(recipientJsx), 'Document ID metadata must be displayed');
  });

  await test('Case 7 (RBAC): Other authorized roles preserve PDF download functionality', () => {
    const docTracking = fs.readFileSync(
      path.resolve(__dirname, '..', 'frontend', 'src', 'pages', 'DocumentTrackingPage.jsx'),
      'utf8'
    );
    const genDocView = fs.readFileSync(
      path.resolve(__dirname, '..', 'frontend', 'src', 'pages', 'GeneratorDocumentViewPage.jsx'),
      'utf8'
    );
    const docRoutes = fs.readFileSync(
      path.resolve(__dirname, 'src', 'routes', 'documentRoutes.js'),
      'utf8'
    );
    assert.ok(/documentService\.download/.test(docTracking), 'Generator DocumentTrackingPage download preserved');
    assert.ok(/downloadDocumentViaNotifyToken|handleDownload/.test(genDocView), 'GeneratorDocumentViewPage download preserved');
    assert.ok(/\/:id\/download/.test(docRoutes), 'Backend PDF download route preserved');
  });

  // ── Backend Controller Sync & Workflow Progress Tests ───────────────────
  await test('Backend Sync & Workflow Progress: Accurately reflects Delivered, Approved (Pending Delivery), Failed Email, Processing, Pending', async () => {
    const origQuery = pool.query;
    try {
      const scenarios = [
        {
          name: 'delivered',
          doc: { id: 10, status: 'delivered', generated_at: new Date(), finalized_at: new Date(), doc_uuid: 'DOC-1', verification_code: 'DAS-2026-AAA11111' },
          deliv: { id: 1, email_status: 'sent', delivery_status: 1, delivery_method: 'secure_link_otp', sent_at: new Date('2026-12-05T12:00:00Z'), ownership_status: 'PENDING', ownership_confirmed_at: null, downloaded_at: null },
          initialStatus: 'Delivered',
          expectStatus: 'Delivered',
          expectLabel: 'Delivered',
        },
        {
          name: 'approved_pending_delivery',
          doc: { id: 11, status: 'final', generated_at: new Date(), finalized_at: new Date(), doc_uuid: 'DOC-2', verification_code: 'DAS-2026-BBB22222' },
          deliv: null,
          initialStatus: 'Approved',
          expectStatus: 'Approved',
          expectLabel: 'Pending Delivery',
        },
        {
          name: 'failed_email_never_delivered',
          doc: { id: 12, status: 'delivered', generated_at: new Date(), finalized_at: new Date(), doc_uuid: 'DOC-3', verification_code: 'DAS-2026-CCC33333' },
          deliv: { id: 2, email_status: 'failed', delivery_status: 0, delivery_method: 'email_attachment', sent_at: new Date(), ownership_status: 'PENDING', ownership_confirmed_at: null, downloaded_at: null },
          initialStatus: 'Delivered',
          expectStatus: 'Approved',
          expectLabel: 'Delivery Failed',
        },
        {
          name: 'processing',
          doc: { id: 13, status: 'pending', generated_at: new Date(), finalized_at: null, doc_uuid: 'DOC-4', verification_code: null },
          deliv: null,
          initialStatus: 'In Progress',
          expectStatus: 'In Progress',
          expectLabel: 'Processing',
        },
      ];

      for (const sc of scenarios) {
        pool.query = async (sql) => {
          if (sql.includes('FROM generated_docs')) return [[sc.doc]];
          if (sql.includes('FROM signature_requests')) return [[{ status: sc.doc.status === 'pending' ? 'pending' : 'approved', approver_name: 'Biruk Belay' }]];
          if (sql.includes('FROM document_deliveries')) return [sc.deliv ? [sc.deliv] : []];
          return [[]];
        };

        const reqRow = { id: 500 + sc.doc.id, status: sc.initialStatus, generated_doc_id: sc.doc.id, created_at: new Date(), updated_at: new Date() };
        const synced = await syncRequestDocStatus(reqRow);
        assert.strictEqual(synced, sc.expectStatus, `${sc.name}: expected status ${sc.expectStatus}, got ${synced}`);

        const prog = computeWorkflowProgress(reqRow);
        assert.strictEqual(prog.delivery_status_label, sc.expectLabel, `${sc.name}: expected label ${sc.expectLabel}, got ${prog.delivery_status_label}`);
        assert.ok(!/Ready to Delivery|Delivered & Ready/i.test(JSON.stringify(prog)), `${sc.name}: Invalid Ready to Delivery label leaked in workflow_progress`);
        assert.ok(!/Ready for Delivery/i.test(prog.delivery_status_label), `${sc.name}: delivery_status_label must stay "${sc.expectLabel}"`);
      }

      // Pending without generated_doc_id
      const pendingProg = computeWorkflowProgress({ id: 599, status: 'Pending', created_at: new Date() });
      assert.strictEqual(pendingProg.delivery_status_label, 'Pending');
    } finally {
      pool.query = origQuery;
    }
  });

  await pool.end();
  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
