const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { PDFDocument } = require('pdf-lib');
const { pool } = require('./src/config/db');
const { getOrCreateApproverCertificate, getOrCreateDasRootCa } = require('./src/utils/approverCertificateService');
const { signPdfDocument, verifyPdfSignature } = require('./src/utils/pdfCryptoSigner');
const { generateVerificationCode } = require('./src/utils/documentIntegrity');

async function testModernCard() {
  console.log('Testing Modern Visible Signature Card + 2-Tier DAS Root CA Chain...');

  const rootCa = await getOrCreateDasRootCa();
  console.log('DAS Root CA Ready. Subject:', rootCa.subjectDn, 'Serial:', rootCa.serialNumber);

  const [users] = await pool.query("SELECT id, full_name, email, role FROM users WHERE role IN ('approver', 'super_admin') LIMIT 1");
  const approverUser = users[0];
  console.log('Using approver:', approverUser);

  const approverCert = await getOrCreateApproverCertificate(approverUser);
  console.log('Approver cert loaded:', { serial: approverCert.serialNumber, issuer: approverCert.issuerDn, subject: approverCert.subjectDn });

  // Save Root CA PEM & CRT for inspection
  const storageDir = path.join(__dirname, 'storage');
  if (!fs.existsSync(storageDir)) fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(storageDir, 'das-root-ca.crt'), rootCa.certPem);

  // Create test document
  const pdfDoc = await PDFDocument.create();
  const page1 = pdfDoc.addPage([595.28, 841.89]);
  page1.drawText('OFFICIAL ACADEMIC CREDENTIAL & TRANSCRIPT', { x: 50, y: 780, size: 16 });
  page1.drawText('Student Name: Alex Morgan', { x: 50, y: 730, size: 12 });
  page1.drawText('Degree: Master of Science in Computer Science & Artificial Intelligence', { x: 50, y: 700, size: 11 });
  page1.drawText('Graduation Status: Conferred with Highest Distinction', { x: 50, y: 675, size: 11 });
  const unsignedBuffer = Buffer.from(await pdfDoc.save({ useObjectStreams: false }));

  const verificationCode = generateVerificationCode();

  // Sign 1st signature
  const signResult = await signPdfDocument({
    pdfBuffer: unsignedBuffer,
    approverCert,
    signerName: approverUser.full_name,
    approverRole: 'Chief Academic Registrar & Approver',
    signingTime: new Date(),
    verificationCode,
    reason: 'Formal Academic Approval & Digital Certification',
    location: 'Office of the University Registrar',
    contactInfo: approverUser.email,
  });

  const outPath = path.join(storageDir, 'test_modern_visible_signed.pdf');
  fs.writeFileSync(outPath, signResult.signedPdfBuffer);
  console.log('Signed PDF saved to:', outPath, 'size:', signResult.signedPdfBuffer.length);

  // Verify 1st signature
  const verifyRes = await verifyPdfSignature(signResult.signedPdfBuffer);
  console.log('Verification 1 result:', {
    verified: verifyRes.verified,
    status: verifyRes.status,
    signatureMathValid: verifyRes.signatureMathValid,
    integrityValid: verifyRes.integrityValid,
    certificateValid: verifyRes.certificateValid,
    issuedByDasRootCa: verifyRes.signer?.issuedByDasRootCa,
    trustStatus: verifyRes.signer?.trustStatus,
    signerName: verifyRes.signer?.name,
    tampered: verifyRes.tampered,
  });
  assert.strictEqual(verifyRes.verified, true, 'Sig 1 must verify true');
  assert.strictEqual(verifyRes.status, 'VALID', 'Sig 1 must be VALID');
  assert.strictEqual(verifyRes.signatureMathValid, true);
  assert.strictEqual(verifyRes.certificateValid, true);
  assert.strictEqual(verifyRes.signer.issuedByDasRootCa, true);

  // Sign 2nd signature incrementally (preserve 1st signature!)
  console.log('\n--- Testing Incremental Multi-Approver Signing (2nd Signature) ---');
  const signResult2 = await signPdfDocument({
    pdfBuffer: signResult.signedPdfBuffer,
    approverCert,
    signerName: approverUser.full_name,
    approverRole: 'Dean of Graduate Studies',
    signingTime: new Date(),
    verificationCode,
    reason: 'Secondary Executive Concurrence',
    location: 'Faculty of Graduate Studies',
    contactInfo: approverUser.email,
  });

  const outPath2 = path.join(storageDir, 'test_modern_visible_multisigned.pdf');
  fs.writeFileSync(outPath2, signResult2.signedPdfBuffer);
  const brCount2 = (signResult2.signedPdfBuffer.toString('binary').match(/\/ByteRange\s*\[/g) || []).length;
  console.log('Multi-signed PDF ByteRange count:', brCount2);
  assert.strictEqual(brCount2, 2, 'Both ByteRanges must remain present incrementally');

  const verifyRes2 = await verifyPdfSignature(signResult2.signedPdfBuffer);
  console.log('2nd Signature Verification result:', {
    verified: verifyRes2.verified,
    status: verifyRes2.status,
    signaturesCount: verifyRes2.signaturesCount,
  });
  assert.strictEqual(verifyRes2.verified, true);
  assert.strictEqual(verifyRes2.signaturesCount, 2);

  // Sign 3rd signature incrementally (trigger Endorsement Page!)
  console.log('\n--- Testing Endorsement Page Overflow (3rd Incremental Signature) ---');
  const signResult3 = await signPdfDocument({
    pdfBuffer: signResult2.signedPdfBuffer,
    approverCert,
    signerName: approverUser.full_name,
    approverRole: 'University Chancellor',
    signingTime: new Date(),
    verificationCode,
    reason: 'Final Institutional Ratification',
    location: 'Office of the Chancellor',
    contactInfo: approverUser.email,
  });

  const outPath3 = path.join(storageDir, 'test_modern_visible_endorsement_page.pdf');
  fs.writeFileSync(outPath3, signResult3.signedPdfBuffer);

  const verifyRes3 = await verifyPdfSignature(signResult3.signedPdfBuffer);
  console.log('3rd Signature Verification result:', {
    verified: verifyRes3.verified,
    status: verifyRes3.status,
    signaturesCount: verifyRes3.signaturesCount,
  });
  assert.strictEqual(verifyRes3.verified, true);
  assert.strictEqual(verifyRes3.signaturesCount, 3);

  console.log('\n✓ ALL INCREMENTAL + 2-TIER ROOT CA TESTS PASSED!');
  process.exit(0);
}

testModernCard().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
