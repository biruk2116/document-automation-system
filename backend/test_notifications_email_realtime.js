/**
 * Comprehensive verification suite for:
 *  1. Role-aware notification routing, unauthorized/deleted guards & persistent READ dismissal
 *  2. Simplified Approver->Recipient approval email (no PDF attachment, no internal details, atomic idempotency)
 *  3. Authenticated opaque recipient approved-document viewer (401/403/410/200 + inline PDF)
 *  4. Real-time SSE stream isolation & 10-stage recipient workflow progress tracking
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { pathToFileURL } = require('url');
const jwt = require('jsonwebtoken');

require('dotenv').config({ path: path.resolve(__dirname, '.env') });

const { pool } = require('./src/config/db');
const app = require('./src/app');
const { templates } = require('./src/utils/emailService');
const { sha256 } = require('./src/utils/documentIntegrity');
const { closeBrowser } = require('./src/utils/pdfGenerator');
const {
  subscribeUserStream,
  publishRecipientProgress,
  publishNotificationEvent,
} = require('./src/utils/realtimeEvents');
const {
  getNotifications,
  markNotificationRead,
  markAllNotificationsRead,
} = require('./src/controllers/notificationController');
const { resolveAuthorizedApprovedDocByToken } = require('./src/controllers/documentController');
const {
  syncRequestDocStatus,
  computeWorkflowProgress,
  recordRequestMilestoneOnce,
  emitRequestProgressUpdate,
  getMyRequests,
} = require('./src/controllers/documentRequestController');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  FAIL  ${name}\n        ${err.stack || err.message}`);
    failed += 1;
  }
}

function makeMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    chunks: [],
    ended: false,
    onCloseCallbacks: [],
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
    end() {
      this.ended = true;
      for (const cb of this.onCloseCallbacks) cb();
    },
    on(evt, cb) {
      if (evt === 'close') this.onCloseCallbacks.push(cb);
    },
    flushHeaders() {},
  };
  return res;
}

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, body: buf });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  console.log('\n=== DAS Notifications, Approval Email & Real-Time Progress Test Suite ===\n');

  // --------------------------------------------------------------------------
  // 1. Centralized Notification Routing (All 6 Roles + Unauthorized + Deleted)
  // --------------------------------------------------------------------------
  const navModuleUrl = pathToFileURL(
    path.resolve(__dirname, '..', 'frontend', 'src', 'utils', 'notificationNavigation.js')
  ).href;
  const { resolveNotificationDestination } = await import(navModuleUrl);

  await test('Notification Routing: All 6 roles navigate to authorized destinations cleanly', () => {
    const reqAlert = { notification_type: 'request_alert', request_id: 123, target_url: '/admin/document-requests?request=123' };
    const sigWait = { notification_type: 'awaiting_your_signature', signature_request_id: 77, doc_id: 10 };
    const docApproved = { notification_type: 'your_document_approved', doc_id: 55 };

    assert.strictEqual(resolveNotificationDestination(reqAlert, { role: 'super_admin' }).url, '/admin/document-requests/123');
    assert.strictEqual(resolveNotificationDestination(reqAlert, { role: 'system_admin' }).url, '/admin/document-requests/123');
    assert.strictEqual(resolveNotificationDestination(reqAlert, { role: 'generator' }).url, '/admin/document-requests/123');
    assert.strictEqual(resolveNotificationDestination(docApproved, { role: 'generator' }).url, '/document-tracking?doc=55');
    assert.strictEqual(resolveNotificationDestination(sigWait, { role: 'approver' }).url, '/approvals?open=77');
    assert.strictEqual(resolveNotificationDestination(reqAlert, { role: 'recipient' }).url, '/my-requests/123');

    const viewerBlock = resolveNotificationDestination(reqAlert, { role: 'viewer' });
    assert.strictEqual(viewerBlock.authorized, false);
    assert.strictEqual(viewerBlock.url, null);

    const recipientSigBlock = resolveNotificationDestination(sigWait, { role: 'recipient' });
    assert.strictEqual(recipientSigBlock.authorized, false);
    assert.strictEqual(recipientSigBlock.url, null);

    const deletedRes = resolveNotificationDestination({ ...reqAlert, request_deleted: true }, { role: 'super_admin' });
    assert.strictEqual(deletedRes.unavailable, true);
    assert.strictEqual(deletedRes.url, null);
  });

  // --------------------------------------------------------------------------
  // 2. Notification Persistent Read State + Derived Key Isolation (Live DB)
  // --------------------------------------------------------------------------
  const createdUserIds = [];
  const createdDocIds = [];
  const createdReqIds = [];
  const createdTplIds = [];
  const createdNotifIds = [];
  const createdReadKeys = [];
  let tempPdfPath = null;

  const uniqueSuffix = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const JWT_SECRET = process.env.JWT_SECRET || 'fallback_dev_secret_change_in_prod';

  try {
    // Clean any leftover test rows from interrupted prior runs
    await pool.query("DELETE FROM notifications WHERE message = 'Persistent request alert'").catch(() => {});
    await pool.query("DELETE FROM users WHERE email LIKE 'test_%@example.test'").catch(() => {});

    // Seed isolated test users: generator, approver, recipientA, recipientB, superAdmin
    const insertTestUser = async (role, tag) => {
      const [r] = await pool.query(
        `INSERT INTO users (email, password_hash, full_name, role, is_active)
         VALUES ($1, $2, $3, $4, 1) RETURNING id, email, full_name, role`,
        [`test_${tag}_${uniqueSuffix}@example.test`, 'not_used_hash', `Test ${tag}`, role]
      );
      createdUserIds.push(r[0].id);
      return r[0];
    };

    const superAdminUser = await insertTestUser('super_admin', 'SuperAdmin');
    const generatorUser = await insertTestUser('generator', 'Generator');
    const approverUser = await insertTestUser('approver', 'Approver');
    const recipientA = await insertTestUser('recipient', 'RecipientA');
    const recipientB = await insertTestUser('recipient', 'RecipientB');

    await test('Notifications DB: Derived notification markRead persists without mutating unrelated notification row & survives refresh', async () => {
      // Create a direct notification row whose numeric id might collide with an audit/derived numeric id
      const [nRes] = await pool.query(
        `INSERT INTO notifications (user_id, message, request_id, sender_id, link, is_read, created_at)
         VALUES ($1, $2, NULL, $3, $4, FALSE, CURRENT_TIMESTAMP) RETURNING id`,
        [superAdminUser.id, 'Persistent request alert', generatorUser.id, '/admin/document-requests/1']
      );
      const notifId = nRes[0].id;
      createdNotifIds.push(notifId);

      // 1) Mark a derived key (NOT request_alert) with the SAME numeric id as read
      const derivedKey = `awaiting_your_signature-${notifId}`;
      createdReadKeys.push({ userId: superAdminUser.id, key: derivedKey });
      const res1 = makeMockRes();
      await markNotificationRead(
        { params: { type: 'awaiting_your_signature', id: String(notifId) }, user: superAdminUser },
        res1
      );
      assert.strictEqual(res1.statusCode, 200);

      // Verify notifications row is STILL is_read = FALSE!
      const [checkNotif] = await pool.query('SELECT is_read FROM notifications WHERE id = $1', [notifId]);
      assert.strictEqual(Boolean(checkNotif[0].is_read), false, 'Derived markRead must NOT mutate direct notifications row');

      // 2) Now mark the request_alert itself read (only after click)
      const directKey = `notification-${notifId}`;
      createdReadKeys.push({ userId: superAdminUser.id, key: directKey });
      const res2 = makeMockRes();
      await markNotificationRead(
        { params: { type: 'request_alert', id: String(notifId) }, user: superAdminUser },
        res2
      );
      assert.strictEqual(res2.statusCode, 200);

      const [afterRead] = await pool.query('SELECT is_read FROM notifications WHERE id = $1', [notifId]);
      assert.strictEqual(Boolean(afterRead[0].is_read), true, 'request_alert markRead must persist is_read = TRUE');

      // 3) Simulate page refresh / re-login: unread badge count excludes it while notification history preserves is_read = true
      const resRefresh = makeMockRes();
      await getNotifications({ user: superAdminUser }, resRefresh);
      assert.strictEqual(resRefresh.statusCode, 200);
      const refreshedList = resRefresh.body?.data || [];
      const foundItem = refreshedList.find(
        (x) => x.notification_type === 'request_alert' && Number(x.id) === Number(notifId)
      );
      assert.ok(foundItem, 'Dismissed notification history entry should still exist with is_read=true');
      assert.strictEqual(Boolean(foundItem.is_read), true, 'Dismissed notification must stay persistently READ after refresh');
      const unreadCountAfterRefresh = refreshedList.filter((x) => !x.is_read).length;
      assert.strictEqual(
        refreshedList.some((x) => x.notification_type === 'request_alert' && Number(x.id) === Number(notifId) && !x.is_read),
        false,
        `Unread feed must not contain dismissed item (unread count: ${unreadCountAfterRefresh})`
      );

      // 4) markAllNotificationsRead persists explicit derived keys too
      const bulkKey = `your_document_approved-999${notifId}`;
      createdReadKeys.push({ userId: superAdminUser.id, key: bulkKey });
      const resBulk = makeMockRes();
      await markAllNotificationsRead({ body: { keys: [bulkKey] }, user: superAdminUser }, resBulk);
      assert.strictEqual(resBulk.statusCode, 200);
      const [nrRows] = await pool.query(
        'SELECT 1 FROM notification_reads WHERE user_id = $1 AND notification_key = $2',
        [superAdminUser.id, bulkKey]
      );
      assert.strictEqual(nrRows.length, 1, 'markAllNotificationsRead must persist derived keys in notification_reads');
    });

    // ------------------------------------------------------------------------
    // 3. Simplified Approval Email + Atomic Idempotency + Auth Recipient Access
    // ------------------------------------------------------------------------
    await test('Approval Email Template: Clean subject/body, View link only, zero PDF attachment or internal paths', () => {
      const viewUrl = 'http://localhost:5173/approved-document/testToken123456';
      const mail = templates.recipientApprovedDocument({
        recipientName: 'Abebe Bikila',
        viewUrl,
      });

      assert.strictEqual(mail.subject, 'Your Document Is Ready to View');
      assert.ok(mail.html.includes('Dear Abebe Bikila,'), 'Greeting expected');
      assert.ok(mail.html.includes('View Approved Document'), 'CTA text expected');
      assert.ok(mail.html.includes(viewUrl), 'View URL expected');
      assert.ok(!mail.attachments, 'Email must NOT contain PDF attachments');
      assert.ok(!/uploads|file_path|database|generated_docs|DAS-20/i.test(mail.html), 'No internal technical details leaked');
    });

    // Create sample template + PDF + approved generated_docs row for endpoint & token tests
    const [enumRows] = await pool.query(
      "SELECT enumlabel FROM pg_enum e JOIN pg_type t ON e.enumtypid = t.oid WHERE t.typname = 'template_category' LIMIT 1"
    );
    const validCategory = enumRows[0]?.enumlabel || 'Certificate';
    const [empRows] = await pool.query('SELECT id, employee_id FROM employees ORDER BY id ASC LIMIT 1').catch(() => [[]]);
    const validRecordId = empRows?.[0]?.employee_id || String(empRows?.[0]?.id || 'EMP001');
    const [tplRes] = await pool.query(
      `INSERT INTO templates (name, category, status, data_source_table, header_html, body_html, footer_html, created_by)
       VALUES ($1, $2, 'active', 'employees', '<p>Header</p>', '<p>Body</p>', '<p>Footer</p>', $3) RETURNING id`,
      [`Test Template ${uniqueSuffix}`, validCategory, superAdminUser.id]
    );
    const tplId = tplRes[0].id;
    createdTplIds.push(tplId);

    const { buildStoragePath } = require('./src/utils/fileStorage');
    tempPdfPath = buildStoragePath(`test_approved_${uniqueSuffix}.pdf`);
    fs.writeFileSync(tempPdfPath, Buffer.from('%PDF-1.4\n%Test Approved PDF\n%%EOF\n', 'utf8'));

    const rawViewToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = sha256(Buffer.from(rawViewToken, 'utf8'));
    const expiryFuture = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const [docRes] = await pool.query(
      `INSERT INTO generated_docs
        (doc_uuid, verification_code, template_id, generated_by, recipient_id, recipient_email, recipient_name,
         record_identifier, file_path, file_hash, status, signed_at, finalized_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'final', NOW(), NOW())
       RETURNING id`,
      [
        `DOC-TEST-${uniqueSuffix}`,
        `DAS-2026-${uniqueSuffix.slice(0, 8).toUpperCase()}`,
        tplId,
        generatorUser.id,
        recipientA.id,
        recipientA.email,
        recipientA.full_name,
        'EMP-TEST-1',
        tempPdfPath,
        sha256(Buffer.from('dummy')),
      ]
    );
    const docId = docRes[0].id;
    createdDocIds.push(docId);

    await test('Approval Email Idempotency: Atomic claim guard prevents duplicate sends on retry', async () => {
      const claim1 = await pool.query(
        `UPDATE generated_docs
         SET approval_view_token_hash = $1, approval_view_token_expiry = $2, approval_email_sent_at = CURRENT_TIMESTAMP
         WHERE id = $3 AND approval_email_sent_at IS NULL RETURNING id`,
        [tokenHash, expiryFuture, docId]
      );
      assert.strictEqual(claim1[0].length, 1, 'First claim must win');

      const claim2 = await pool.query(
        `UPDATE generated_docs
         SET approval_view_token_hash = $1, approval_view_token_expiry = $2, approval_email_sent_at = CURRENT_TIMESTAMP
         WHERE id = $3 AND approval_email_sent_at IS NULL RETURNING id`,
        ['otherhash', expiryFuture, docId]
      );
      assert.strictEqual(claim2[0].length, 0, 'Duplicate retry claim must be rejected');
    });

    await test('Authenticated Recipient Link Security: Unauthenticated=401, WrongUser=403, Expired=410, IntendedRecipient=200 Inline PDF', async () => {
      // Unit RBAC checks
      const noAuth = await resolveAuthorizedApprovedDocByToken(rawViewToken, null);
      assert.strictEqual(noAuth.ok, false);
      assert.strictEqual(noAuth.status, 401);

      const wrongUser = await resolveAuthorizedApprovedDocByToken(rawViewToken, recipientB);
      assert.strictEqual(wrongUser.ok, false);
      assert.strictEqual(wrongUser.status, 403);

      const badToken = await resolveAuthorizedApprovedDocByToken('invalid_short_token', recipientA);
      assert.strictEqual(badToken.ok, false);
      assert.strictEqual(badToken.status, 401);

      // Start ephemeral Express server for real HTTP end-to-end verification
      const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const port = server.address().port;

      try {
        const jwtA = jwt.sign({ id: recipientA.id, email: recipientA.email, role: recipientA.role }, JWT_SECRET, { expiresIn: '15m' });
        const jwtB = jwt.sign({ id: recipientB.id, email: recipientB.email, role: recipientB.role }, JWT_SECRET, { expiresIn: '15m' });

        // Unauthenticated meta request -> 401
        const rUnauth = await httpRequest(port, { reqPath: `/api/documents/approved-view/${rawViewToken}` });
        assert.strictEqual(rUnauth.status, 401);

        // Unauthorized user B -> 403
        const rForbidden = await httpRequest(port, {
          reqPath: `/api/documents/approved-view/${rawViewToken}`,
          headers: { Authorization: `Bearer ${jwtB}` },
        });
        assert.strictEqual(rForbidden.status, 403);

        // Authorized intended recipient A -> 200 metadata (no internal file_path leaked)
        const rOk = await httpRequest(port, {
          reqPath: `/api/documents/approved-view/${rawViewToken}`,
          headers: { Authorization: `Bearer ${jwtA}` },
        });
        assert.strictEqual(rOk.status, 200);
        const metaJson = JSON.parse(rOk.body.toString('utf8'));
        assert.strictEqual(metaJson.success, true);
        assert.strictEqual(metaJson.data.doc_uuid, `DOC-TEST-${uniqueSuffix}`);
        assert.strictEqual(metaJson.data.file_path, undefined, 'Internal file_path must not be exposed');

        // Authorized PDF stream -> 200 inline PDF
        const rPdf = await httpRequest(port, {
          reqPath: `/api/documents/approved-view/${rawViewToken}/pdf`,
          headers: { Authorization: `Bearer ${jwtA}` },
        });
        assert.strictEqual(rPdf.status, 200);
        assert.ok(String(rPdf.headers['content-type']).includes('application/pdf'));
        assert.ok(String(rPdf.headers['content-disposition']).startsWith('inline;'));
        assert.ok(rPdf.body.toString('utf8').startsWith('%PDF-1.4'));

        // Expired token -> 410
        await pool.query(
          `UPDATE generated_docs SET approval_view_token_expiry = NOW() - INTERVAL '1 hour' WHERE id = $1`,
          [docId]
        );
        const rExpired = await httpRequest(port, {
          reqPath: `/api/documents/approved-view/${rawViewToken}`,
          headers: { Authorization: `Bearer ${jwtA}` },
        });
        assert.strictEqual(rExpired.status, 410);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    // ------------------------------------------------------------------------
    // 4. Real-Time SSE Per-User Isolation + HTTP SSE Stream + 10-Stage Progress
    // ------------------------------------------------------------------------
    await test('Real-Time SSE Isolation: Recipient A receives progress events; Recipient B receives nothing', () => {
      const resA = makeMockRes();
      const resB = makeMockRes();

      const unsubA = subscribeUserStream(recipientA.id, resA);
      const unsubB = subscribeUserStream(recipientB.id, resB);

      try {
        publishRecipientProgress(recipientA.id, { requestId: 901, status: 'Approved' });
        publishNotificationEvent(recipientA.id, { id: 88, message: 'Hello A' });

        const aText = resA.chunks.join('');
        const bText = resB.chunks.join('');
        assert.ok(aText.includes('event: request_progress'), 'Recipient A must receive request_progress SSE');
        assert.ok(aText.includes('event: notification'), 'Recipient A must receive notification SSE');
        assert.ok(!bText.includes('event: request_progress'), 'Recipient B must receive zero request_progress events from Recipient A');
        assert.ok(!bText.includes('event: notification'), 'Recipient B must receive zero notification events from Recipient A');
      } finally {
        unsubA();
        unsubB();
      }
    });

    await test('SSE HTTP Endpoint (/api/document-requests/my/stream): Rejects unauthenticated and streams per-user events', async () => {
      const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const port = server.address().port;

      try {
        const unauthRes = await httpRequest(port, { reqPath: '/api/document-requests/my/stream' });
        assert.strictEqual(unauthRes.status, 401);

        const jwtA = jwt.sign({ id: recipientA.id, email: recipientA.email, role: recipientA.role }, JWT_SECRET, { expiresIn: '15m' });
        const received = await new Promise((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port,
              method: 'GET',
              path: '/api/document-requests/my/stream',
              headers: { Authorization: `Bearer ${jwtA}`, Accept: 'text/event-stream' },
            },
            (res) => {
              assert.strictEqual(res.statusCode, 200);
              assert.ok(String(res.headers['content-type']).includes('text/event-stream'));
                let pushed = false;
                let buf = '';
                res.on('data', (chunk) => {
                  buf += chunk.toString('utf8');
                  if (!pushed && buf.includes('event: connected')) {
                    pushed = true;
                    // Push an event after initial handshake
                    publishRecipientProgress(recipientA.id, { requestId: 777, status: 'Approved' });
                    publishRecipientProgress(recipientB.id, { requestId: 888, status: 'SecretForB' });
                  }
                  const idx = buf.indexOf('event: request_progress');
                  if (idx !== -1 && buf.slice(idx).includes('\n\n')) {
                    req.destroy();
                    resolve(buf);
                  }
                });
            }
          );
          req.on('error', reject);
          req.end();
        });

        assert.ok(received.includes('777'), 'Recipient A live SSE stream must receive own event');
        assert.ok(!received.includes('SecretForB'), 'Recipient A SSE stream must NEVER receive Recipient B event');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    await test('5-Milestone Real-Time Progress & Exceptional States: Exact percentages, SSE transitions, refresh persistence & independent tracking', async () => {
      const now = new Date();

      // 1) Exceptional state: Request Rejected (5 milestones only, milestone 1 Rejected/failed, progress stays 0%)
      const rej = computeWorkflowProgress({ id: 1, status: 'Rejected', rejection_reason: 'Invalid ID', created_at: now });
      assert.strictEqual(rej.stages.length, 5);
      assert.strictEqual(rej.stages[0].title, 'Request Received');
      assert.strictEqual(rej.stages[0].status, 'Rejected');
      assert.strictEqual(rej.stages[0].failed, true);
      assert.strictEqual(rej.progress_percent, 0);
      assert.strictEqual(rej.current_stage, 'request_rejected');
      assert.strictEqual(rej.delivery_status_label, 'Rejected');

      // 2) Exceptional state: Digital Signature Failed (never marks Digital Signature or Delivery complete; stays at 40% since approval rolled back)
      const sigFail = computeWorkflowProgress({
        id: 2,
        status: 'In Progress',
        generated_doc_id: 99,
        assigned_to: 1,
        signature_status: 'pending',
        latest_sig_started_at: now,
        latest_sig_failure: { at: now, message: 'Certificate check failed' },
        created_at: now,
      });
      assert.strictEqual(sigFail.current_stage, 'digital_signature_failed');
      assert.strictEqual(sigFail.stages.length, 5);
      assert.strictEqual(sigFail.stages.find((s) => s.id === 'digital_signature').completed, false);
      assert.strictEqual(sigFail.stages.find((s) => s.id === 'delivery').completed, false);
      assert.strictEqual(sigFail.progress_percent, 40);

      // 3) Exceptional state: Document Generation Failed (stays at 20%)
      const genFail = computeWorkflowProgress({
        id: 3,
        status: 'In Progress',
        assigned_to: 1,
        latest_gen_failure: { at: now, message: 'Render timeout' },
        created_at: now,
      });
      assert.strictEqual(genFail.current_stage, 'generation_failed');
      assert.strictEqual(genFail.stages.find((s) => s.id === 'document_processing').completed, false);
      assert.strictEqual(genFail.progress_percent, 20);

      // 4) Live PostgreSQL End-to-End Document Request Lifecycle (2 independent requests for Recipient A + isolation from Recipient B)
      const [reqARes] = await pool.query(
        `INSERT INTO document_requests
          (request_number, user_id, requester_name, requester_email, employee_id, document_type, purpose, status)
         VALUES ($1, $2, $3, $4, 'EMP-A1', 'Transcript', 'End-to-end live lifecycle test A', 'Submitted')
         RETURNING id`,
        [`REQ-E2E-A-${uniqueSuffix}`, recipientA.id, recipientA.full_name, recipientA.email]
      );
      const reqIdA = reqARes[0].id;
      createdReqIds.push(reqIdA);

      const [reqBRes] = await pool.query(
        `INSERT INTO document_requests
          (request_number, user_id, requester_name, requester_email, employee_id, document_type, purpose, status)
         VALUES ($1, $2, $3, $4, 'EMP-A2', 'Certificate', 'Independent request B', 'Submitted')
         RETURNING id`,
        [`REQ-E2E-B-${uniqueSuffix}`, recipientA.id, recipientA.full_name, recipientA.email]
      );
      const reqIdB = reqBRes[0].id;
      createdReqIds.push(reqIdB);

      const resStreamA = makeMockRes();
      const resStreamB = makeMockRes();
      const unsubA = subscribeUserStream(recipientA.id, resStreamA);
      const unsubB = subscribeUserStream(recipientB.id, resStreamB);

      try {
        // Milestone 1 active (0%): Request Submitted -> Received -> Under Review
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'Submitted', actionName: 'REQUEST_SUBMITTED', userFacingMessage: 'Submitted' });
        let snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.stages.length, 5);
        assert.strictEqual(snap.workflow_progress.progress_percent, 0);

        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'Submitted', actionName: 'REQUEST_RECEIVED', userFacingMessage: 'Received' });
        snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.progress_percent, 0);

        await pool.query("UPDATE document_requests SET status = 'Under Review', reviewed_by = $1, reviewed_at = NOW() WHERE id = $2", [superAdminUser.id, reqIdA]);
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'Under Review', actionName: 'REQUEST_UNDER_REVIEW', userFacingMessage: 'Under review' });
        snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.progress_percent, 0);

        // Milestone 1 completed (20%) & Milestone 2 active: Generator Assigned -> Processing
        await pool.query("UPDATE document_requests SET status = 'Assigned', assigned_to = $1, assigned_at = NOW() WHERE id = $2", [generatorUser.id, reqIdA]);
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'Assigned', actionName: 'REQUEST_ACCEPTED', userFacingMessage: 'Generator assigned' });
        snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.current_stage, 'document_processing');
        assert.strictEqual(snap.workflow_progress.progress_percent, 20);

        await pool.query("UPDATE document_requests SET status = 'In Progress' WHERE id = $1", [reqIdA]);
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'In Progress', actionName: 'DOCUMENT_GENERATION_STARTED', userFacingMessage: 'Gen started' });
        snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.progress_percent, 20);

        // Milestone 2 completed (40%) & Milestone 3 active: Document Generated -> Sent to Approver -> Approver Received -> Reviewing
        const [e2eDocIns] = await pool.query(
          `INSERT INTO generated_docs
            (doc_uuid, template_id, generated_by, recipient_id, recipient_email, recipient_name, record_identifier, file_path, file_hash, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'EMP-A1', $7, $8, 'draft')
           RETURNING id`,
          [`DOC-E2E-${uniqueSuffix}`, tplId, generatorUser.id, recipientA.id, recipientA.email, recipientA.full_name, tempPdfPath, sha256(Buffer.from('e2e'))]
        );
        const e2eDocId = e2eDocIns[0].id;
        createdDocIds.push(e2eDocId);

        await pool.query('UPDATE document_requests SET generated_doc_id = $1 WHERE id = $2', [e2eDocId, reqIdA]);
        await pool.query("UPDATE generated_docs SET status = 'pending' WHERE id = $1", [e2eDocId]);
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'In Progress', actionName: 'DOCUMENT_GENERATED', userFacingMessage: 'Generated' });
        const [sigIns] = await pool.query(
          `INSERT INTO signature_requests (doc_id, approver_id, otp_code, otp_expiry, status)
           VALUES ($1, $2, '123456', NOW() + INTERVAL '5 minutes', 'pending') RETURNING id`,
          [e2eDocId, approverUser.id]
        );
        const sigReqId = sigIns[0].id;
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'In Progress', actionName: 'APPROVAL_INITIATED', userFacingMessage: 'Sent to approver' });
        snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.current_stage, 'approval');
        assert.strictEqual(snap.workflow_progress.progress_percent, 40);

        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'In Progress', actionName: 'APPROVER_RECEIVED', userFacingMessage: 'Approver received' });
        snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.progress_percent, 40);

        await pool.query('UPDATE signature_requests SET view_token_used_at = NOW(), otp_verified_at = NOW() WHERE id = $1', [sigReqId]);
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'In Progress', actionName: 'APPROVAL_IN_PROGRESS', userFacingMessage: 'Approving' });
        snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.progress_percent, 40);

        // Milestone 4 processing (stays at 40% until approval + cryptographic verification succeed)
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'In Progress', actionName: 'DIGITAL_SIGNATURE_PROCESSING', userFacingMessage: 'Signing' });
        snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.current_stage, 'digital_signature');

        // Milestone 3 (60%) & Milestone 4 (80%) completed, Milestone 5 Delivery active (Ready for Delivery, NOT Delivered!)
        await pool.query("UPDATE signature_requests SET status = 'approved', approved_at = NOW() WHERE id = $1", [sigReqId]);
        await pool.query("UPDATE generated_docs SET status = 'final' WHERE id = $1", [e2eDocId]);
        await pool.query("UPDATE document_requests SET status = 'Approved' WHERE id = $1", [reqIdA]);
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'Approved', actionName: 'DOCUMENT_APPROVED', userFacingMessage: 'Approved' });
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'Approved', actionName: 'DIGITAL_SIGNATURE_APPLIED', userFacingMessage: 'Signed' });
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'Approved', actionName: 'DIGITAL_SIGNATURE_VERIFIED', userFacingMessage: 'Verified' });
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'Approved', actionName: 'READY_FOR_DELIVERY', userFacingMessage: 'Ready' });
        snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.current_stage, 'delivery');
        assert.strictEqual(snap.workflow_progress.progress_percent, 80);
        assert.strictEqual(snap.workflow_progress.stages.find((s) => s.id === 'delivery').completed, false);

        // Milestone 5 active: Delivery in Progress (queued — still 80%!)
        const [delIns] = await pool.query(
          `INSERT INTO document_deliveries
            (doc_id, recipient_email, recipient_name, delivery_method, secure_token_hash, token_expiry, otp_code, otp_expiry, email_status, created_by)
           VALUES ($1, $2, $3, 'secure_link_otp', $4, NOW() + INTERVAL '1 day', 'otp', NOW() + INTERVAL '1 hour', 'queued', $5)
           RETURNING id`,
          [e2eDocId, recipientA.email, recipientA.full_name, `tok_${uniqueSuffix}`, generatorUser.id]
        );
        const delivId = delIns[0].id;
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'Approved', actionName: 'DELIVERY_IN_PROGRESS', userFacingMessage: 'Sending' });
        snap = await emitRequestProgressUpdate(reqIdA);
        assert.strictEqual(snap.workflow_progress.current_stage, 'delivery_in_progress');
        assert.strictEqual(snap.workflow_progress.progress_percent, 80);
        assert.strictEqual(snap.workflow_progress.stages.find((s) => s.id === 'delivery').completed, false);

        // Milestone 5 completed: DELIVERED (100% ONLY now!)
        await pool.query("UPDATE document_deliveries SET email_status = 'sent', delivery_status = 1, sent_at = NOW() WHERE id = $1", [delivId]);
        await pool.query("UPDATE generated_docs SET status = 'delivered' WHERE id = $1", [e2eDocId]);
        await pool.query("UPDATE document_requests SET status = 'Delivered' WHERE id = $1", [reqIdA]);
        await recordRequestMilestoneOnce({ requestId: reqIdA, toStatus: 'Delivered', actionName: 'DOCUMENT_DELIVERED', userFacingMessage: 'Delivered' });
        snap = await emitRequestProgressUpdate(reqIdA);

        assert.strictEqual(snap.workflow_progress.current_stage, 'delivered');
        assert.strictEqual(snap.workflow_progress.delivery_status_label, 'Delivered');
        assert.strictEqual(snap.workflow_progress.progress_percent, 100);
        assert.deepStrictEqual(
          snap.workflow_progress.stages.map((s) => s.title),
          [
            'Request Received',
            'Document Processing',
            'Approval',
            'Digital Signature',
            'Delivery',
          ]
        );
        assert.deepStrictEqual(
          snap.workflow_progress.stages.map((s) => s.percent),
          [20, 40, 60, 80, 100]
        );
        assert.ok(snap.workflow_progress.stages.every((s) => s.completed === true));

        // Verify sidebar generation auto-links request B (when generated WITHOUT request_id)
        await pool.query(
          "UPDATE document_requests SET status = 'Assigned', assigned_to = $1, employee_id = $2, assigned_at = NOW() WHERE id = $3",
          [generatorUser.id, validRecordId, reqIdB]
        );
        const serverGen = await new Promise((resolve) => {
          const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const portGen = serverGen.address().port;
        try {
          const jwtGen = jwt.sign({ id: generatorUser.id, email: generatorUser.email, role: generatorUser.role }, JWT_SECRET, { expiresIn: '15m' });
          const genRes = await new Promise((resolve, reject) => {
            const postData = JSON.stringify({ template_id: tplId, record_id: validRecordId });
            const reqG = http.request(
              {
                hostname: '127.0.0.1',
                port: portGen,
                method: 'POST',
                path: '/api/documents/generate',
                headers: {
                  Authorization: `Bearer ${jwtGen}`,
                  'Content-Type': 'application/json',
                  'Content-Length': Buffer.byteLength(postData),
                },
              },
              (resG) => {
                const chunks = [];
                resG.on('data', (c) => chunks.push(c));
                resG.on('end', () => resolve({ status: resG.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
              }
            );
            reqG.on('error', reject);
            reqG.write(postData);
            reqG.end();
          });
          assert.strictEqual(genRes.status, 201, `Sidebar generation without request_id must succeed (got ${genRes.status}: ${genRes.body?.message})`);
          const genDocId = genRes.body?.data?.id;
          if (genDocId) {
            createdDocIds.push(genDocId);
            const [genDocFile] = await pool.query('SELECT file_path FROM generated_docs WHERE id = $1', [genDocId]);
            if (genDocFile[0]?.file_path && fs.existsSync(genDocFile[0].file_path)) {
              // Remove generated test PDF on cleanup below
              resStreamA.chunks.push(''); // harmless
            }
          }
          const [reqBAfter] = await pool.query('SELECT generated_doc_id, status FROM document_requests WHERE id = $1', [reqIdB]);
          assert.strictEqual(Number(reqBAfter[0].generated_doc_id), Number(genDocId), 'Auto-linking must connect generated_doc_id to assigned request even when generated without request_id');

          // Also verify initiating signature + approver receiving advances Request B automatically
          const sigCtrl = require('./src/controllers/signatureController');
          const initRes = await sigCtrl.runInitiateSignature({ docId: genDocId, approverId: approverUser.id, userId: generatorUser.id, req: null, note: 'Test B' });
          assert.strictEqual(initRes.ok, true);
          const snapB1 = await emitRequestProgressUpdate(reqIdB);
          assert.strictEqual(snapB1.workflow_progress.current_stage, 'approval');
          assert.strictEqual(snapB1.workflow_progress.progress_percent, 40);

          const jwtApp = jwt.sign({ id: approverUser.id, email: approverUser.email, role: approverUser.role }, JWT_SECRET, { expiresIn: '15m' });
          await httpRequest(portGen, { reqPath: '/api/signatures/pending', headers: { Authorization: `Bearer ${jwtApp}` } });
          // Allow non-blocking APPROVER_RECEIVED milestone write to settle against remote PostgreSQL
          let snapB2 = null;
          for (let attempt = 0; attempt < 15; attempt++) {
            await new Promise((r) => setTimeout(r, 250));
            snapB2 = await emitRequestProgressUpdate(reqIdB);
            if (snapB2.workflow_progress.detailed_status.includes('Approver Received Document')) break;
          }
          assert.strictEqual(snapB2.workflow_progress.current_stage, 'approval');
          assert.strictEqual(snapB2.workflow_progress.progress_percent, 40);
          assert.ok(snapB2.workflow_progress.detailed_status.includes('Approver Received Document'));
        } finally {
          await new Promise((resolve) => serverGen.close(resolve));
        }

        // Check SSE stream contents + cross-recipient isolation + monotonic sequence
        const sseEventsA = resStreamA.chunks.join('');
        const sseEventsB = resStreamB.chunks.join('');
        assert.ok(sseEventsA.includes('"delivery_in_progress"') && sseEventsA.includes('"delivered"'));
        assert.ok(sseEventsA.includes('"sequence":'), 'SSE events must carry monotonic sequence');
        assert.ok(!sseEventsB.includes('request_progress'), 'Recipient B must receive zero progress events for Recipient A');

        // Refresh persistence + independent tracking: getMyRequests preserves DELIVERED for A and SUBMITTED for B
        const refreshRes = makeMockRes();
        await getMyRequests({ user: recipientA }, refreshRes);
        assert.strictEqual(refreshRes.statusCode, 200);
        const myList = refreshRes.body?.data || [];
        const reloadedA = myList.find((x) => Number(x.id) === Number(reqIdA));
        const reloadedB = myList.find((x) => Number(x.id) === Number(reqIdB));
        assert.strictEqual(reloadedA.workflow_progress.current_stage, 'delivered', 'Refresh preserves DELIVERED state');
        assert.strictEqual(reloadedA.workflow_progress.progress_percent, 100);
        assert.strictEqual(reloadedB.workflow_progress.current_stage, 'approval', 'Independent request B tracked automatically at Approval (40%)');
        assert.strictEqual(reloadedB.workflow_progress.progress_percent, 40);
      } finally {
        unsubA();
        unsubB();
        await pool.query('DELETE FROM document_deliveries WHERE doc_id = $1', [docId]).catch(() => {});
        await pool.query('DELETE FROM signature_requests WHERE doc_id = $1', [docId]).catch(() => {});
        await pool.query('DELETE FROM document_request_history WHERE request_id = ANY($1::int[])', [[reqIdA, reqIdB]]).catch(() => {});
      }
    });

    await test('Recipient-Only Step-by-Step Progress UI: Super Admin & Generator pages omit progress tracker; Recipient renders focused stepper', () => {
      const adminReviewJsx = fs.readFileSync(
        path.resolve(__dirname, '..', 'frontend', 'src', 'pages', 'SuperAdminReviewPage.jsx'),
        'utf8'
      );
      const adminListJsx = fs.readFileSync(
        path.resolve(__dirname, '..', 'frontend', 'src', 'pages', 'SuperAdminRequestsPage.jsx'),
        'utf8'
      );
      const docTrackJsx = fs.readFileSync(
        path.resolve(__dirname, '..', 'frontend', 'src', 'pages', 'DocumentTrackingPage.jsx'),
        'utf8'
      );
      const trackerJsx = fs.readFileSync(
        path.resolve(__dirname, '..', 'frontend', 'src', 'components', 'common', 'WorkflowProgressTracker.jsx'),
        'utf8'
      );
      const recipientJsx = fs.readFileSync(
        path.resolve(__dirname, '..', 'frontend', 'src', 'pages', 'RecipientRequestsPage.jsx'),
        'utf8'
      );

      assert.ok(!/WorkflowProgressTracker/.test(adminReviewJsx), 'SuperAdminReviewPage must NOT render WorkflowProgressTracker');
      assert.ok(!/WorkflowProgressTracker/.test(adminListJsx), 'SuperAdminRequestsPage must NOT render WorkflowProgressTracker');
      assert.ok(!/WorkflowProgressTracker/.test(docTrackJsx), 'Generator DocumentTrackingPage must NOT render WorkflowProgressTracker');
      assert.ok(/stages\.length/.test(trackerJsx) && /computedPercent/.test(trackerJsx), 'WorkflowProgressTracker must display milestone progress & percentages');
      assert.ok(!/Real-Time Progress Stages/.test(recipientJsx), 'RecipientRequestsPage must NOT render multi-card grid of all stages');
      assert.ok(/WorkflowProgressTracker/.test(recipientJsx), 'RecipientRequestsPage must render dynamic WorkflowProgressTracker');
    });

    await test('Generator Assignment, Review -> My Documents Navigation & Unassigned Generator RBAC Protection', async () => {
      const otherGenerator = await insertTestUser('generator', 'OtherGenerator');
      const [reqCRes] = await pool.query(
        `INSERT INTO document_requests
          (request_number, user_id, requester_name, requester_email, employee_id, document_type, purpose, status, assigned_to)
         VALUES ($1, $2, $3, $4, $5, 'Transcript', 'Assigned generator routing test', 'Assigned', $6)
         RETURNING id`,
        [`REQ-GEN-RBAC-${uniqueSuffix}`, recipientA.id, recipientA.full_name, recipientA.email, validRecordId, generatorUser.id]
      );
      const reqIdC = reqCRes[0].id;
      createdReqIds.push(reqIdC);

      const serverRbac = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const portRbac = serverRbac.address().port;
      try {
        const jwtAssignedGen = jwt.sign({ id: generatorUser.id, email: generatorUser.email, role: generatorUser.role }, JWT_SECRET, { expiresIn: '15m' });
        const jwtOtherGen = jwt.sign({ id: otherGenerator.id, email: otherGenerator.email, role: otherGenerator.role }, JWT_SECRET, { expiresIn: '15m' });

        // 1) Assigned Generator sees reqIdC in /api/document-requests/all; unassigned Generator does NOT
        const resAllAssigned = await httpRequest(portRbac, { reqPath: '/api/document-requests/all', headers: { Authorization: `Bearer ${jwtAssignedGen}` } });
        const listAssigned = JSON.parse(resAllAssigned.body.toString('utf8')).data || [];
        assert.ok(listAssigned.some((r) => Number(r.id) === Number(reqIdC)), 'Assigned generator must see assigned request');

        const resAllOther = await httpRequest(portRbac, { reqPath: '/api/document-requests/all', headers: { Authorization: `Bearer ${jwtOtherGen}` } });
        const listOther = JSON.parse(resAllOther.body.toString('utf8')).data || [];
        assert.ok(!listOther.some((r) => Number(r.id) === Number(reqIdC)), 'Unassigned generator must NOT see another generator request');

        // 2) Unassigned Generator is blocked from loading or generating for reqIdC (403)
        const resGetOther = await httpRequest(portRbac, { reqPath: `/api/document-requests/${reqIdC}`, headers: { Authorization: `Bearer ${jwtOtherGen}` } });
        assert.strictEqual(resGetOther.status, 403, 'Unassigned generator must receive 403 on GET /document-requests/:id');

        const postForbidden = JSON.stringify({ template_id: tplId, record_id: validRecordId, request_id: reqIdC });
        const resGenOther = await new Promise((resolve, reject) => {
          const rG = http.request(
            {
              hostname: '127.0.0.1',
              port: portRbac,
              method: 'POST',
              path: '/api/documents/generate',
              headers: {
                Authorization: `Bearer ${jwtOtherGen}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postForbidden),
              },
            },
            (resG) => {
              const chunks = [];
              resG.on('data', (c) => chunks.push(c));
              resG.on('end', () => resolve({ status: resG.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
            }
          );
          rG.on('error', reject);
          rG.write(postForbidden);
          rG.end();
        });
        assert.strictEqual(resGenOther.status, 403, 'Unassigned generator must receive 403 on POST /documents/generate with request_id');

        // 3) Assigned Generator fetches reqIdC by actual ID and generates successfully with request_id
        const resGetAssigned = await httpRequest(portRbac, { reqPath: `/api/document-requests/${reqIdC}`, headers: { Authorization: `Bearer ${jwtAssignedGen}` } });
        assert.strictEqual(resGetAssigned.status, 200);
        const fetchedReq = JSON.parse(resGetAssigned.body.toString('utf8')).data?.request;
        assert.strictEqual(Number(fetchedReq.id), Number(reqIdC));

        const resGenAssigned = await new Promise((resolve, reject) => {
          const rG = http.request(
            {
              hostname: '127.0.0.1',
              port: portRbac,
              method: 'POST',
              path: '/api/documents/generate',
              headers: {
                Authorization: `Bearer ${jwtAssignedGen}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postForbidden),
              },
            },
            (resG) => {
              const chunks = [];
              resG.on('data', (c) => chunks.push(c));
              resG.on('end', () => resolve({ status: resG.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
            }
          );
          rG.on('error', reject);
          rG.write(postForbidden);
          rG.end();
        });
        assert.strictEqual(resGenAssigned.status, 201);
        const docCId = resGenAssigned.body?.data?.id;
        if (docCId) createdDocIds.push(docCId);

        // 4) Duplicate generation attempt on the same request is blocked (409)
        const resGenDup = await new Promise((resolve, reject) => {
          const rG = http.request(
            {
              hostname: '127.0.0.1',
              port: portRbac,
              method: 'POST',
              path: '/api/documents/generate',
              headers: {
                Authorization: `Bearer ${jwtAssignedGen}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(postForbidden),
              },
            },
            (resG) => {
              const chunks = [];
              resG.on('data', (c) => chunks.push(c));
              resG.on('end', () => resolve({ status: resG.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
            }
          );
          rG.on('error', reject);
          rG.write(postForbidden);
          rG.end();
        });
        assert.strictEqual(resGenDup.status, 409, 'Duplicate generation for already-generated request must return 409');

        // 4.5) Assigned Generator can open the generated document in My Documents (/documents/search?id= & /documents/:id/download?disposition=inline); unassigned Generator is blocked
        const resSearchAssigned = await httpRequest(portRbac, {
          reqPath: `/api/documents/search?id=${docCId}`,
          headers: { Authorization: `Bearer ${jwtAssignedGen}` },
        });
        assert.strictEqual(resSearchAssigned.status, 200);
        const searchAssignedData = JSON.parse(resSearchAssigned.body.toString('utf8')).data || [];
        assert.ok(searchAssignedData.some((d) => Number(d.id) === Number(docCId)), 'Assigned generator must retrieve generated document by ID for My Documents');

        const resSearchOther = await httpRequest(portRbac, {
          reqPath: `/api/documents/search?id=${docCId}`,
          headers: { Authorization: `Bearer ${jwtOtherGen}` },
        });
        assert.strictEqual(resSearchOther.status, 200);
        const searchOtherData = JSON.parse(resSearchOther.body.toString('utf8')).data || [];
        assert.strictEqual(searchOtherData.length, 0, 'Unassigned generator must not retrieve another generator document');

        const resPdfAssigned = await httpRequest(portRbac, {
          reqPath: `/api/documents/${docCId}/download?disposition=inline`,
          headers: { Authorization: `Bearer ${jwtAssignedGen}` },
        });
        assert.strictEqual(resPdfAssigned.status, 200, 'Assigned generator must be able to open generated PDF inline');
        assert.ok(resPdfAssigned.body.slice(0, 5).toString('utf8') === '%PDF-', 'Inline view must stream valid PDF bytes');

        const resPdfOther = await httpRequest(portRbac, {
          reqPath: `/api/documents/${docCId}/download?disposition=inline`,
          headers: { Authorization: `Bearer ${jwtOtherGen}` },
        });
        assert.strictEqual(resPdfOther.status, 403, 'Unassigned generator must get 403 opening generated PDF');

        // 5) Verify frontend wiring: Assigned Documents has Generate -> /documents?requestId=... without Start button or pre-generation; MyDocumentsPage preserves existing generation cleanly
        const sidebarJsx = fs.readFileSync(
          path.resolve(__dirname, '..', 'frontend', 'src', 'components', 'common', 'Sidebar.jsx'),
          'utf8'
        );
        const adminListJsx = fs.readFileSync(
          path.resolve(__dirname, '..', 'frontend', 'src', 'pages', 'SuperAdminRequestsPage.jsx'),
          'utf8'
        );
        const adminReviewJsx = fs.readFileSync(
          path.resolve(__dirname, '..', 'frontend', 'src', 'pages', 'SuperAdminReviewPage.jsx'),
          'utf8'
        );
        const myDocsJsx = fs.readFileSync(
          path.resolve(__dirname, '..', 'frontend', 'src', 'pages', 'MyDocumentsPage.jsx'),
          'utf8'
        );
        assert.ok(/Assigned Documents/.test(sidebarJsx), 'Generator sidebar entry must be named Assigned Documents');
        assert.ok(/isGenerator \? 'Assigned Documents'/.test(adminListJsx), 'Generator page heading must be Assigned Documents');
        assert.ok(/\/documents\?requestId=\$\{encodeURIComponent\(r\.id\)\}/.test(adminListJsx), 'Generator Generate button must navigate directly to /documents?requestId=...');
        assert.ok(!/documentService\.generate|acceptAssignment|Start Processing/.test(adminListJsx), 'Assigned Documents must not trigger document generation or show Start button');
        assert.ok(
          adminReviewJsx.indexOf('const [request, setRequest]') < adminReviewJsx.indexOf('const isAssignedGenerator'),
          'SuperAdminReviewPage must declare request state before referencing it in isAssignedGenerator (TDZ guard)'
        );
        assert.ok(!/Start Processing|acceptAssignment|documentService\.generate/.test(adminReviewJsx), 'SuperAdminReviewPage must not render Start button or trigger document generation');
        assert.ok(!/Fulfilling Request|highlightedDoc|openedPdfUrl/.test(myDocsJsx), 'MyDocumentsPage must stay minimal without extra assigned-document banners or extra sections');
        assert.ok(/documentService\.generate\(payload\)/.test(myDocsJsx) && /isEligibleForRequestGeneration/.test(myDocsJsx), 'MyDocumentsPage must preserve existing generation workflow and RBAC');

        // 6) Verify compact Notification dropdown & Super Admin Validate/Request Info removal
        const bellJsx = fs.readFileSync(
          path.resolve(__dirname, '..', 'frontend', 'src', 'components', 'common', 'NotificationsBell.jsx'),
          'utf8'
        );
        assert.ok(/width:\s*300/.test(bellJsx) && /maxHeight:\s*320/.test(bellJsx) && /calc\(100%\s*\+\s*4px\)/.test(bellJsx), 'Notification dropdown must stay compact and positioned neatly below the bell icon');
        assert.ok(/handleOpenNotification/.test(bellJsx) && /handleMarkAsRead/.test(bellJsx) && /handleMarkAllAsRead/.test(bellJsx) && /handleDismissNotification/.test(bellJsx), 'Notification dropdown must preserve view/read/dismiss interactions');
        assert.ok(!/Validate Request|Request Info|handleValidate|showClarifyModal/.test(adminReviewJsx), 'Super Admin review page must completely omit Validate Request and Request Info buttons/modals');
        assert.ok(!/Validate Request|Request Info/.test(adminListJsx), 'Super Admin requests page must not display Validate Request or Request Info buttons');
        assert.ok(/Assign Generator/.test(adminReviewJsx) && /Reject Request/.test(adminReviewJsx) && /Delete Request/.test(adminReviewJsx), 'Remaining Super Admin actions must stay intact');
      } finally {
        await new Promise((resolve) => serverRbac.close(resolve));
      }
    });
  } finally {
    // Clean up temporary test artifacts & DB rows safely
    for (const rk of createdReadKeys) {
      await pool.query('DELETE FROM notification_reads WHERE user_id = $1 AND notification_key = $2', [rk.userId, rk.key]).catch(() => {});
    }
    if (createdNotifIds.length > 0) {
      await pool.query('DELETE FROM notifications WHERE id = ANY($1::int[])', [createdNotifIds]).catch(() => {});
    }
    if (createdReqIds.length > 0) {
      await pool.query('DELETE FROM document_request_history WHERE request_id = ANY($1::int[])', [createdReqIds]).catch(() => {});
      await pool.query('DELETE FROM document_requests WHERE id = ANY($1::int[])', [createdReqIds]).catch(() => {});
    }
    if (createdDocIds.length > 0) {
      const [fileRows] = await pool.query('SELECT file_path FROM generated_docs WHERE id = ANY($1::int[])', [createdDocIds]).catch(() => [[]]);
      for (const fr of fileRows || []) {
        if (fr?.file_path && fs.existsSync(fr.file_path)) {
          try { fs.unlinkSync(fr.file_path); } catch {}
        }
      }
      await pool.query('DELETE FROM document_deliveries WHERE doc_id = ANY($1::int[])', [createdDocIds]).catch(() => {});
      await pool.query('DELETE FROM signature_requests WHERE doc_id = ANY($1::int[])', [createdDocIds]).catch(() => {});
      await pool.query('DELETE FROM generated_docs WHERE id = ANY($1::int[])', [createdDocIds]).catch(() => {});
    }
    if (createdTplIds.length > 0) {
      await pool.query('DELETE FROM templates WHERE id = ANY($1::int[])', [createdTplIds]).catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [createdUserIds]).catch(() => {});
    }
    if (tempPdfPath && fs.existsSync(tempPdfPath)) {
      try { fs.unlinkSync(tempPdfPath); } catch {}
    }
    await closeBrowser().catch(() => {});
    await pool.end();
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
})();
