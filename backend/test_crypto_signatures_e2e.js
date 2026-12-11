/**
 * Comprehensive End-to-End Cryptographic Digital Signature & Tamper Detection Test
 */
const assert = require('assert');
const { PDFDocument } = require('pdf-lib');
const { pool } = require('./src/config/db');
const { signPdfDocument, verifyPdfSignature } = require('./src/utils/pdfCryptoSigner');
const { generateApproverCertificate } = require('./src/utils/approverCertificateService');
const { verifyDocument } = require('./src/controllers/verifyController');

async function runEndToEndTests() {
  console.log('================================================================');
  console.log('   STARTING CRYPTOGRAPHIC DIGITAL SIGNATURE TEST SUITE');
  console.log('================================================================\n');

  // Find a valid user from the users table
  const [users] = await pool.query("SELECT id, full_name, email, role FROM users WHERE role IN ('approver', 'super_admin') LIMIT 1");
  const approverUser = users[0] || { id: 1, full_name: 'Dr. Biruk Belay', email: 'birukbelay212121@gmail.com', role: 'approver' };

  // 1. Generate real X.509 Certificate and RSA-2048 keypair
  console.log('[Test 1] Generating Approver X.509 Certificate & RSA-2048 Keypair...');
  const mockApprover = {
    id: approverUser.id,
    full_name: approverUser.full_name || 'Dr. Biruk Belay',
    email: approverUser.email || 'birukbelay212121@gmail.com',
    role: approverUser.role || 'approver',
  };

  const approverCert = await generateApproverCertificate(mockApprover);
  assert(approverCert.certPem, 'Certificate PEM must be generated');
  assert(approverCert.serialNumber, 'Serial number must exist');
  assert(approverCert.p12Buffer, 'PKCS#12 bundle must be generated');
  assert(approverCert.passphrase, 'Passphrase must exist');
  console.log('  ✓ Certificate Serial:', approverCert.serialNumber);
  console.log('  ✓ Subject DN:', approverCert.subjectDn);
  console.log('  ✓ Issuer DN:', approverCert.issuerDn);
  console.log('  ✓ Validity:', approverCert.validFrom.toISOString(), 'to', approverCert.validTo.toISOString());

  // 2. Create Unsigned Draft PDF Document
  console.log('\n[Test 2] Creating Unsigned Draft PDF...');
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([600, 400]);
  page.drawText('OFFICIAL TRANSCRIPT & CERTIFIED RECORD', { x: 50, y: 350, size: 16 });
  page.drawText('Recipient: John Doe (ID: EMP-001)', { x: 50, y: 300, size: 12 });
  page.drawText('Status: Final Degree Conferred with Honors', { x: 50, y: 270, size: 12 });
  const unsignedPdfBytes = Buffer.from(await pdfDoc.save());
  console.log('  ✓ Unsigned PDF generated. Size:', unsignedPdfBytes.length, 'bytes');

  // 3. Cryptographically Sign Document
  console.log('\n[Test 3] Embedding Real PKCS#7 / CMS Digital Signature (/adbe.pkcs7.detached)...');
  const signResult = await signPdfDocument({
    pdfBuffer: unsignedPdfBytes,
    approverCert,
    reason: 'Official Certification and Approval',
    location: 'Office of the Registrar',
    contactInfo: mockApprover.email,
  });

  assert(signResult.signedPdfBuffer, 'Signed PDF buffer must exist');
  assert(signResult.fileHash, 'File hash must exist');
  assert(Array.isArray(signResult.byteRange), 'ByteRange must be an array of 4 integers');
  assert.strictEqual(signResult.byteRange.length, 4, 'ByteRange must have 4 values');

  const signedStr = signResult.signedPdfBuffer.toString('binary');
  assert(signedStr.includes('/ByteRange'), 'PDF must include /ByteRange');
  assert(signedStr.includes('/Contents'), 'PDF must include /Contents');
  assert(signedStr.includes('/adbe.pkcs7.detached'), 'PDF must specify Adobe detached PKCS#7 subfilter');

  console.log('  ✓ Signed PDF Size:', signResult.signedPdfBuffer.length, 'bytes');
  console.log('  ✓ SHA-256 Digest:', signResult.fileHash);
  console.log('  ✓ PDF /ByteRange:', signResult.byteRange.join(', '));
  console.log('  ✓ Adobe Acrobat SubFilter: /adbe.pkcs7.detached verified');

  const fs = require('fs');
  const path = require('path');
  const storageDir = path.join(__dirname, 'storage');
  if (!fs.existsSync(storageDir)) fs.mkdirSync(storageDir, { recursive: true });
  const samplePdfPath = path.join(storageDir, 'sample-cryptographically-signed-document.pdf');
  fs.writeFileSync(samplePdfPath, signResult.signedPdfBuffer);
  console.log('  ✓ Sample PDF saved for inspection:', samplePdfPath);

  // 4. Verify Intact Signed PDF
  console.log('\n[Test 4] Verifying Intact Cryptographic Signature & Certificate Chain...');
  const intactVerifyResult = await verifyPdfSignature(signResult.signedPdfBuffer);
  assert.strictEqual(intactVerifyResult.verified, true, 'Intact document must verify as true');
  assert.strictEqual(intactVerifyResult.status, 'VALID', 'Status must be VALID');
  assert.strictEqual(intactVerifyResult.isAuthentic, true, 'Document must be authentic');
  assert.strictEqual(intactVerifyResult.tampered, false, 'Tampered must be false');
  assert.strictEqual(intactVerifyResult.hasDigitalSignature, true, 'Digital signature must be detected');
  assert.strictEqual(intactVerifyResult.signer.name, mockApprover.full_name, 'Signer name must match');
  assert.strictEqual(
    intactVerifyResult.signer.serialNumber.replace(/^0+/, '').toLowerCase(),
    approverCert.serialNumber.replace(/^0+/, '').toLowerCase(),
    'Cert serial must match'
  );

  console.log('  ✓ Verification Status:', intactVerifyResult.status);
  console.log('  ✓ Cryptographically Verified:', intactVerifyResult.verified);
  console.log('  ✓ Signer Name:', intactVerifyResult.signer.name);
  console.log('  ✓ Algorithm:', intactVerifyResult.signer.algorithm);
  console.log('  ✓ Integrity Digest Match:', intactVerifyResult.integrity.computedDigest === intactVerifyResult.integrity.embeddedDigest);

  // 5. Tamper Detection Test
  console.log('\n[Test 5] Simulating Post-Signing Document Tampering (Byte Manipulation)...');
  const tamperedPdfBuffer = Buffer.from(signResult.signedPdfBuffer);
  // Modify 1 byte in the PDF header outside the signature block
  tamperedPdfBuffer[20] = tamperedPdfBuffer[20] ^ 0xFF;

  const tamperedVerifyResult = await verifyPdfSignature(tamperedPdfBuffer);
  assert.strictEqual(tamperedVerifyResult.verified, false, 'Tampered document must NOT verify');
  assert.strictEqual(tamperedVerifyResult.status, 'MODIFIED', 'Status must be MODIFIED');
  assert.strictEqual(tamperedVerifyResult.tampered, true, 'Tampered must be true');
  console.log('  ✓ Tampered Verification Status:', tamperedVerifyResult.status);
  console.log('  ✓ Tampering Correctly Detected:', tamperedVerifyResult.tampered);
  console.log('  ✓ Tamper Alert Message:', tamperedVerifyResult.message);

  // 6. Test Public Verification Controller Endpoint
  console.log('\n[Test 6] Testing Public Verify API Controller Handler (/api/verify)...');

  // 6A: Controller test with Valid Signed PDF
  let resStatus = 0;
  let resJson = null;
  const mockRes = {
    status(s) { resStatus = s; return this; },
    json(j) { resJson = j; return this; },
  };

  await verifyDocument({ body: {}, file: { buffer: signResult.signedPdfBuffer } }, mockRes);
  assert.strictEqual(resStatus, 200, 'Controller should return 200');
  assert.strictEqual(resJson.data.verified, true, 'API should return verified: true');
  assert.strictEqual(resJson.data.hasDigitalSignature, true, 'API should report hasDigitalSignature: true');
  assert.strictEqual(resJson.data.signatureStatus, 'VALID', 'API should report signatureStatus: VALID');
  assert(resJson.data.signerDetails.certificateSerial, 'Certificate serial must be present');
  console.log('  ✓ Public API Valid PDF Check passed (Status 200, verified: true)');

  // 6B: Controller test with Tampered PDF
  resStatus = 0;
  resJson = null;
  await verifyDocument({ body: {}, file: { buffer: tamperedPdfBuffer } }, mockRes);
  assert.strictEqual(resStatus, 200, 'Controller should return 200');
  assert.strictEqual(resJson.data.verified, false, 'API should return verified: false for tampered doc');
  assert.strictEqual(resJson.data.tampered, true, 'API should report tampered: true');
  assert.strictEqual(resJson.data.signatureStatus, 'MODIFIED', 'API should report signatureStatus: MODIFIED');
  console.log('  ✓ Public API Tampered PDF Check passed (Status 200, tampered: true, status: MODIFIED)');

  // 6C: Controller test with Unsigned PDF
  resStatus = 0;
  resJson = null;
  await verifyDocument({ body: {}, file: { buffer: unsignedPdfBytes } }, mockRes);
  assert.strictEqual(resStatus, 404, 'Uncataloged unsigned PDF without signature returns 404 not found');
  assert.strictEqual(resJson.data.verified, false, 'Unsigned PDF should return verified: false');
  console.log('  ✓ Public API Unsigned PDF Check passed');

  console.log('\n================================================================');
  console.log('   ALL CRYPTOGRAPHIC DIGITAL SIGNATURE TESTS PASSED (6/6)');
  console.log('================================================================\n');
}

runEndToEndTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ TEST SUITE FAILED:', err);
    process.exit(1);
  });
