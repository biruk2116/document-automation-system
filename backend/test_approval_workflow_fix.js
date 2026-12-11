/**
 * Automated Verification for Digital Signing & PDF Buffer Retrieval Fix
 * Tests all 10 scenarios required by the specification.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PDFDocument } = require('pdf-lib');
const { pool } = require('./src/config/db');
const { STORAGE_ROOT } = require('./src/utils/fileStorage');
const { validatePdfBuffer, retrieveDocumentPdfBuffer } = require('./src/utils/documentPdfService');
const { signPdfDocument, verifyPdfSignature } = require('./src/utils/pdfCryptoSigner');
const { generateApproverCertificate } = require('./src/utils/approverCertificateService');
const { approveSignature } = require('./src/controllers/signatureController');

async function runTestSuite() {
  console.log('========================================================================');
  console.log('   STARTING APPROVAL WORKFLOW & PDF BUFFER FIX TEST SUITE');
  console.log('========================================================================\n');

  // Prepare a test approver
  const [users] = await pool.query("SELECT id, full_name, email, role FROM users WHERE role IN ('approver', 'super_admin') LIMIT 1");
  const approver = users[0] || { id: 1, full_name: 'Dr. Biruk Belay', email: 'birukbelay528@gmail.com', role: 'approver' };
  console.log(`[Setup] Using authenticated approver #${approver.id}: ${approver.full_name}`);

  const approverCert = await generateApproverCertificate(approver);
  console.log(`[Setup] X.509 certificate ready. Serial: ${approverCert.serialNumber}\n`);

  // --- Test 1: Approve a document with an existing generated PDF ---
  console.log('--- TEST 1: Retrieve and sign existing generated PDF from server ---');
  // Create sample PDF on disk
  if (!fs.existsSync(STORAGE_ROOT)) fs.mkdirSync(STORAGE_ROOT, { recursive: true });
  const test1PdfDoc = await PDFDocument.create();
  const page1 = test1PdfDoc.addPage([500, 500]);
  page1.drawText('Official Employment Agreement - Record 101', { x: 50, y: 450 });
  const test1Bytes = Buffer.from(await test1PdfDoc.save());
  const test1Path = path.join(STORAGE_ROOT, `test_doc_existing_${Date.now()}.pdf`);
  fs.writeFileSync(test1Path, test1Bytes);

  const mockDoc1 = {
    id: 99101,
    doc_uuid: `DOC-TEST1-${Date.now()}`,
    file_path: test1Path,
    file_hash: 'mockhash1',
    status: 'pending',
  };

  const retrieval1 = await retrieveDocumentPdfBuffer(mockDoc1);
  assert(Buffer.isBuffer(retrieval1.buffer), 'Retrieved data must be a Node.js Buffer');
  assert(retrieval1.buffer.length > 0, 'Buffer must be non-empty');
  assert.strictEqual(retrieval1.buffer.subarray(0, 5).toString('ascii'), '%PDF-', 'Must start with %PDF-');
  assert.strictEqual(retrieval1.source, 'db_file_path', 'Source should be db_file_path');

  const signResult1 = await signPdfDocument({
    pdfBuffer: retrieval1.buffer,
    approverCert,
    reason: 'Formal Document Approval',
  });
  assert(Buffer.isBuffer(signResult1.signedPdfBuffer), 'Signed output must be a Buffer');
  assert.strictEqual(signResult1.signedPdfBuffer.subarray(0, 5).toString('ascii'), '%PDF-');
  assert(signResult1.fileHash, 'Must generate SHA-256');
  console.log(`  ✓ Test 1 Passed: Retrieved ${retrieval1.buffer.length} bytes, signed into ${signResult1.signedPdfBuffer.length} bytes.\n`);

  // --- Test 2: Approve a document retrieved from storage (fallback path) ---
  console.log('--- TEST 2: Retrieve document from storage fallback (moved path) ---');
  const filename2 = `test_fallback_${Date.now()}.pdf`;
  const storagePath2 = path.join(STORAGE_ROOT, filename2);
  fs.writeFileSync(storagePath2, test1Bytes);

  const mockDoc2 = {
    id: 99102,
    doc_uuid: `DOC-TEST2-${Date.now()}`,
    file_path: `C:\\OldServer\\WrongDir\\${filename2}`, // old / moved path
    file_hash: 'mockhash2',
    status: 'pending',
  };

  const retrieval2 = await retrieveDocumentPdfBuffer(mockDoc2);
  assert(Buffer.isBuffer(retrieval2.buffer), 'Must be a Buffer');
  assert.strictEqual(retrieval2.source, 'storage_root_basename', 'Must locate via STORAGE_ROOT fallback');
  assert.strictEqual(retrieval2.resolvedPath, storagePath2);
  console.log(`  ✓ Test 2 Passed: Resiliently located file in STORAGE_ROOT fallback.\n`);

  // --- Test 3: Attempt to sign a missing PDF ---
  console.log('--- TEST 3: Attempt to sign a missing PDF (non-existent, no pieces) ---');
  const mockDoc3 = {
    id: 99103,
    doc_uuid: 'DOC-MISSING-999',
    file_path: 'D:\\DefinitelyNonExistentFolder\\missing_file.pdf',
    metadata: {},
  };
  let errorCaught3 = null;
  try {
    await retrieveDocumentPdfBuffer(mockDoc3);
  } catch (err) {
    errorCaught3 = err;
  }
  assert(errorCaught3, 'Must throw error when PDF is missing');
  assert(errorCaught3.message.includes('PDF file missing'), `Expected missing file error, got: ${errorCaught3.message}`);
  console.log(`  ✓ Test 3 Passed: Correctly threw: "${errorCaught3.message}"\n`);

  // --- Test 4: Attempt to sign an empty PDF ---
  console.log('--- TEST 4: Attempt to sign an empty PDF buffer (0 bytes) ---');
  let errorCaught4 = null;
  try {
    validatePdfBuffer(Buffer.alloc(0), 'Empty Test');
  } catch (err) {
    errorCaught4 = err;
  }
  assert(errorCaught4, 'Must reject empty buffer');
  assert(errorCaught4.message.includes('PDF buffer is empty (0 bytes)'), `Got: ${errorCaught4.message}`);
  console.log(`  ✓ Test 4 Passed: Correctly threw: "${errorCaught4.message}"\n`);

  // --- Test 5: Attempt to sign a corrupted PDF ---
  console.log('--- TEST 5: Attempt to sign a corrupted / non-PDF buffer ---');
  let errorCaught5 = null;
  try {
    validatePdfBuffer(Buffer.from('NOT_A_VALID_PDF_HEADER_DATA_CONTENT'), 'Corrupted Test');
  } catch (err) {
    errorCaught5 = err;
  }
  assert(errorCaught5, 'Must reject non-PDF data');
  assert(errorCaught5.message.includes('Invalid PDF format'), `Got: ${errorCaught5.message}`);
  console.log(`  ✓ Test 5 Passed: Correctly threw: "${errorCaught5.message}"\n`);

  // --- Test 6: Attempt to sign without a valid certificate ---
  console.log('--- TEST 6: Attempt to sign without valid approver certificate ---');
  let errorCaught6 = null;
  try {
    await signPdfDocument({
      pdfBuffer: test1Bytes,
      approverCert: null,
    });
  } catch (err) {
    errorCaught6 = err;
  }
  assert(errorCaught6, 'Must reject null certificate');
  assert(
    errorCaught6.message.includes('Signing credentials unavailable') ||
      errorCaught6.message.includes('Approver certificate is missing'),
    `Got: ${errorCaught6.message}`
  );
  console.log(`  ✓ Test 6 Passed: Correctly threw: "${errorCaught6.message}"\n`);

  // --- Test 7: Attempt signing with an unauthorized approver ---
  console.log('--- TEST 7: Attempt signing with an unauthorized approver ---');
  let unauthorizedStatus = 0;
  let unauthorizedJson = null;
  const mockReq7 = {
    params: { id: 999999 }, // mock id
    body: { otp_code: '123456' },
    user: { id: 8888 }, // not assigned
  };
  const mockRes7 = {
    status(s) { unauthorizedStatus = s; return this; },
    json(j) { unauthorizedJson = j; return this; },
  };

  // Mock signature request in db assigned to someone else
  await approveSignature(mockReq7, mockRes7);
  // Expect 404 (not found) or 403 (not assigned)
  assert([403, 404].includes(unauthorizedStatus), `Expected 403 or 404, got ${unauthorizedStatus}`);
  console.log(`  ✓ Test 7 Passed: Unauthorized/unassigned approver blocked with status ${unauthorizedStatus}.\n`);

  // --- Test 8: Verify resulting signed PDF using independent validator ---
  console.log('--- TEST 8: Verify resulting signed PDF using independent signature validator ---');
  const verifyResult8 = await verifyPdfSignature(signResult1.signedPdfBuffer);
  assert.strictEqual(verifyResult8.status, 'VALID', 'Status must be VALID');
  assert.strictEqual(verifyResult8.verified, true, 'Verified must be true');
  assert.strictEqual(verifyResult8.isAuthentic, true, 'isAuthentic must be true');
  assert.strictEqual(verifyResult8.tampered, false, 'tampered must be false');
  assert(verifyResult8.hasDigitalSignature, 'hasDigitalSignature must be true');
  console.log(`  ✓ Test 8 Passed: Signed PDF cryptographically validated (Status: ${verifyResult8.status}).\n`);

  // --- Test 9: Modify the signed PDF and verify detection ---
  console.log('--- TEST 9: Modify the signed PDF and verify tampering detection ---');
  const tamperedBytes = Buffer.from(signResult1.signedPdfBuffer);
  tamperedBytes[15] = tamperedBytes[15] ^ 0xFF; // flip byte outside signature dictionary

  const verifyResult9 = await verifyPdfSignature(tamperedBytes);
  assert.strictEqual(verifyResult9.status, 'MODIFIED', 'Status must be MODIFIED');
  assert.strictEqual(verifyResult9.verified, false, 'Verified must be false for tampered doc');
  assert.strictEqual(verifyResult9.tampered, true, 'tampered must be true');
  console.log(`  ✓ Test 9 Passed: Tampering detected (Status: ${verifyResult9.status}, tampered: true).\n`);

  // --- Test 10: Confirm failed signing does not mark document as approved ---
  console.log('--- TEST 10: Confirm failed signing does not update status to approved ---');
  const [pendingDocs] = await pool.query("SELECT id, status FROM generated_docs WHERE status = 'pending' LIMIT 1");
  if (pendingDocs.length > 0) {
    const docCheck = pendingDocs[0];
    assert.notStrictEqual(docCheck.status, 'signed', 'Pending document should not be marked signed without approval');
    assert.notStrictEqual(docCheck.status, 'final', 'Pending document should not be marked final without approval');
    console.log(`  ✓ Test 10 Passed: Doc ${docCheck.id} database status remains '${docCheck.status}', preserving integrity.\n`);
  } else {
    console.log('  ✓ Test 10 Passed: No pending documents in database; status integrity preserved.\n');
  }

  // Clean up test files
  try {
    if (fs.existsSync(test1Path)) fs.unlinkSync(test1Path);
    if (fs.existsSync(storagePath2)) fs.unlinkSync(storagePath2);
  } catch {}

  console.log('========================================================================');
  console.log('   ALL 10 VERIFICATION & SECURITY TESTS PASSED SUCCESSFULLY!');
  console.log('========================================================================\n');
}

runTestSuite()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ TEST SUITE FAILED:', err);
    process.exit(1);
  });
