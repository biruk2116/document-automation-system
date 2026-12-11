/**
 * Automated 14-Point Cryptographic & Certificate Security Test Suite
 * Covers:
 *  1. Valid approver certificate and matching private key
 *  2. Incorrect private key (mismatch rejected before signing)
 *  3. Invalid signer certificate
 *  4. Expired certificate
 *  5. Wrong issuer (regression test for findMatchingSignerCertificate || true bug)
 *  6. Wrong serial number
 *  7. Missing Root CA
 *  8. Modified PDF after signing
 *  9. Altered PDF ByteRange
 * 10. Invalid CMS signature
 * 11. Invalid HMAC
 * 12. Changed finalization metadata
 * 13. Correct certificate-chain validation against active DAS Root CA
 * 14. Valid PDF signature after downloading/writing and reopening the file
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const forge = require('node-forge');
const { PDFDocument, StandardFonts } = require('pdf-lib');

require('dotenv').config({ path: path.join(__dirname, '.env') });

const { pool } = require('./src/config/db');
const {
  getOrCreateDasRootCa,
  getOrCreateApproverCertificate,
  validateCertificateChain,
} = require('./src/utils/approverCertificateService');
const {
  signPdfDocument,
  verifyPdfSignature,
  findMatchingSignerCertificate,
} = require('./src/utils/pdfCryptoSigner');
const {
  computeFinalizationHmac,
  verifyFinalizationHmac,
} = require('./src/utils/hmac');

function buildCustomP12({ cn, issuerCn = cn, serial = '01991122334455667788', notBefore, notAfter, signWithKey = null }) {
  const kp = forge.pki.rsa.generateKeyPair({ bits: 2048 });
  const otherKp = signWithKey ? null : kp;
  const signingKey = signWithKey || otherKp.privateKey;

  const cert = forge.pki.createCertificate();
  cert.publicKey = kp.publicKey;
  cert.serialNumber = serial;
  cert.validity.notBefore = notBefore || new Date(Date.now() - 86400000);
  cert.validity.notAfter = notAfter || new Date(Date.now() + 86400000 * 30);

  cert.setSubject([
    { shortName: 'CN', value: cn },
    { shortName: 'O', value: 'Test Org' },
  ]);
  cert.setIssuer([
    { shortName: 'CN', value: issuerCn },
    { shortName: 'O', value: 'Test Org' },
  ]);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, nonRepudiation: true, critical: true },
  ]);
  cert.sign(signingKey, forge.md.sha256.create());

  const passphrase = 'test-p12-passphrase';
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(kp.privateKey, [cert], passphrase, { algorithm: '3des' });
  const p12Buffer = Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), 'binary');
  return {
    cert,
    privateKey: kp.privateKey,
    p12Buffer,
    passphrase,
    serialNumber: serial,
    issuerDn: `CN=${issuerCn}, O=Test Org`,
    subjectDn: `CN=${cn}, O=Test Org`,
  };
}

async function createSampleUnsignedPdf() {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595, 842]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  page.drawText('DAS Security Verification Suite Sample', { x: 50, y: 760, size: 14, font });
  return Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
}

async function run() {
  console.log('=== RUNNING 14-POINT CRYPTOGRAPHIC SECURITY TEST SUITE ===\n');

  const [users] = await pool.query("SELECT id, full_name, email, role FROM users WHERE role IN ('approver', 'super_admin') LIMIT 1");
  const approver = users[0] || { id: 7, full_name: 'Biruk Belay', email: 'birukbelay528@gmail.com', role: 'approver' };
  const rootCa = await getOrCreateDasRootCa();
  const approverCert = await getOrCreateApproverCertificate(approver);
  const unsignedPdf = await createSampleUnsignedPdf();

  // 1. Valid approver certificate and matching private key
  const signedRes = await signPdfDocument({
    pdfBuffer: unsignedPdf,
    approverCert,
    signerName: approver.full_name,
    verificationCode: 'DAS-2026-SEC14TST',
    publicVerifyUrl: 'http://localhost:5173/verify/DAS-2026-SEC14TST',
  });
  const ver1 = await verifyPdfSignature(signedRes.signedPdfBuffer);
  assert.strictEqual(ver1.verified, true);
  assert.strictEqual(ver1.status, 'VALID');
  console.log('  ✓ 1. Valid approver certificate and matching private key passed');

  // 2. Incorrect private key (private key does not match cert public key)
  const kpA = forge.pki.rsa.generateKeyPair({ bits: 2048 });
  const kpB = forge.pki.rsa.generateKeyPair({ bits: 2048 });
  const certA = forge.pki.createCertificate();
  certA.publicKey = kpA.publicKey;
  certA.serialNumber = '01223344556677889900';
  certA.validity.notBefore = new Date(Date.now() - 86400000);
  certA.validity.notAfter = new Date(Date.now() + 86400000 * 10);
  certA.setSubject([{ shortName: 'CN', value: 'Mismatch Key User' }]);
  certA.setIssuer([{ shortName: 'CN', value: 'Mismatch Key User' }]);
  certA.sign(kpA.privateKey, forge.md.sha256.create());
  const mismatchedP12 = Buffer.from(
    forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(kpB.privateKey, [certA], 'pass123', { algorithm: '3des' })).getBytes(),
    'binary'
  );
  let mismatchErr = null;
  try {
    await signPdfDocument({
      pdfBuffer: unsignedPdf,
      approverCert: { p12Buffer: mismatchedP12, passphrase: 'pass123', serialNumber: certA.serialNumber },
      signerName: 'Mismatch Key User',
    });
  } catch (e) {
    mismatchErr = e;
  }
  assert(mismatchErr && /validation failed|does not correspond/i.test(mismatchErr.message), 'Mismatched private key must be rejected');
  console.log('  ✓ 2. Incorrect private key rejected before signing');

  // 3. Invalid signer certificate (signed by unrelated key, fails cert.verify)
  const wrongSignerKp = forge.pki.rsa.generateKeyPair({ bits: 2048 });
  const invalidCertBundle = buildCustomP12({
    cn: 'Invalid Signature Cert',
    issuerCn: 'Invalid Signature Cert',
    signWithKey: wrongSignerKp.privateKey,
  });
  const invalidCertSign = await signPdfDocument({
    pdfBuffer: unsignedPdf,
    approverCert: invalidCertBundle,
    signerName: 'Invalid Signature Cert',
  });
  const ver3 = await verifyPdfSignature(invalidCertSign.signedPdfBuffer);
  assert.strictEqual(ver3.verified, false);
  assert.strictEqual(ver3.status, 'INVALID');
  console.log('  ✓ 3. Invalid signer certificate rejected (INVALID)');

  // 4. Expired certificate
  const expiredBundle = buildCustomP12({
    cn: 'Expired Cert User',
    notBefore: new Date(Date.now() - 86400000 * 60),
    notAfter: new Date(Date.now() - 86400000 * 2),
  });
  const expiredSign = await signPdfDocument({
    pdfBuffer: unsignedPdf,
    approverCert: expiredBundle,
    signerName: 'Expired Cert User',
    signingTime: new Date(Date.now() - 86400000 * 10),
  });
  const ver4 = await verifyPdfSignature(expiredSign.signedPdfBuffer);
  assert.strictEqual(ver4.verified, false);
  assert.strictEqual(ver4.status, 'EXPIRED_CERTIFICATE');
  console.log('  ✓ 4. Expired certificate detected (EXPIRED_CERTIFICATE)');

  // 5. Wrong issuer (directly tests findMatchingSignerCertificate without || true bug)
  const rogueIssuerCert = forge.pki.createCertificate();
  rogueIssuerCert.setIssuer([{ shortName: 'CN', value: 'Different Rogue CA' }]);
  const fakeP7WrongIssuer = {
    certificates: [invalidCertBundle.cert],
    rawCapture: {
      serial: invalidCertBundle.serialNumber,
      issuer: forge.pki.distinguishedNameToAsn1(rogueIssuerCert.issuer),
    },
  };
  const wrongIssuerMatch = findMatchingSignerCertificate(fakeP7WrongIssuer);
  assert.strictEqual(wrongIssuerMatch, null, 'findMatchingSignerCertificate must return null on wrong issuer');
  console.log('  ✓ 5. Wrong issuer rejected by findMatchingSignerCertificate');

  // 6. Wrong serial number
  const fakeP7WrongSerial = {
    certificates: [invalidCertBundle.cert],
    rawCapture: {
      serial: '9999999999999999',
      issuer: forge.pki.distinguishedNameToAsn1(invalidCertBundle.cert.issuer),
    },
  };
  const wrongSerialMatch = findMatchingSignerCertificate(fakeP7WrongSerial);
  assert.strictEqual(wrongSerialMatch, null, 'findMatchingSignerCertificate must return null on wrong serial');
  console.log('  ✓ 6. Wrong serial number rejected by findMatchingSignerCertificate');

  // 7. Missing Root CA (self-signed / external cert not chained to DAS Root CA)
  const externalBundle = buildCustomP12({ cn: 'External Self-Signed' });
  const externalSign = await signPdfDocument({
    pdfBuffer: unsignedPdf,
    approverCert: externalBundle,
    signerName: 'External Self-Signed',
  });
  const ver7 = await verifyPdfSignature(externalSign.signedPdfBuffer);
  assert.strictEqual(ver7.verified, false);
  assert.strictEqual(ver7.status, 'UNTRUSTED_CERTIFICATE');
  assert.strictEqual(ver7.signer.issuedByDasRootCa, false);
  console.log('  ✓ 7. Missing DAS Root CA reported UNTRUSTED_CERTIFICATE');

  // 8. Modified PDF after signing
  const modifiedPdf = Buffer.from(signedRes.signedPdfBuffer);
  modifiedPdf[30] = modifiedPdf[30] ^ 0xff;
  const ver8 = await verifyPdfSignature(modifiedPdf);
  assert.strictEqual(ver8.verified, false);
  assert.strictEqual(ver8.status, 'MODIFIED');
  console.log('  ✓ 8. Modified PDF after signing detected (MODIFIED)');

  // 9. Altered PDF ByteRange
  const alteredBrPdf = Buffer.from(
    signedRes.signedPdfBuffer.toString('binary').replace(/\/ByteRange\s*\[\s*0\s+\d+\s+\d+\s+\d+\s*\]/, '/ByteRange [0 100 200 300]'),
    'binary'
  );
  const ver9 = await verifyPdfSignature(alteredBrPdf);
  assert.strictEqual(ver9.verified, false);
  assert(['MODIFIED', 'INVALID'].includes(ver9.status), `Expected MODIFIED or INVALID, got ${ver9.status}`);
  console.log(`  ✓ 9. Altered PDF ByteRange detected (${ver9.status})`);

  // 10. Invalid CMS signature
  const corruptCmsPdf = Buffer.from(signedRes.signedPdfBuffer);
  const cMatch = corruptCmsPdf.toString('binary').match(/\/Contents\s*<([0-9a-fA-F]+)>/);
  const sigOffset = cMatch.index + cMatch[0].indexOf('<') + 1 + 40;
  corruptCmsPdf[sigOffset] = corruptCmsPdf[sigOffset] === 0x30 ? 0x31 : 0x30;
  const ver10 = await verifyPdfSignature(corruptCmsPdf);
  assert.strictEqual(ver10.verified, false);
  assert.strictEqual(ver10.status, 'INVALID');
  console.log('  ✓ 10. Invalid CMS signature detected (INVALID)');

  // 11. Invalid HMAC
  const meta = {
    docId: 501,
    docUuid: 'DOC-20261130-ABCDE',
    versionNumber: 2,
    verificationCode: 'DAS-2026-SEC14TST',
    fileHash: signedRes.fileHash,
    approverId: approver.id,
    approverName: approver.full_name,
    certSerial: approverCert.serialNumber,
    status: 'final',
    finalizedAtIso: new Date().toISOString(),
  };
  const validHmac = computeFinalizationHmac(meta);
  assert.strictEqual(verifyFinalizationHmac(meta, validHmac), true);
  assert.strictEqual(verifyFinalizationHmac(meta, validHmac.replace(/^./, validHmac[0] === 'a' ? 'b' : 'a')), false);
  console.log('  ✓ 11. Invalid HMAC rejected');

  // 12. Changed finalization metadata
  assert.strictEqual(verifyFinalizationHmac({ ...meta, approverName: 'Tampered Approver' }, validHmac), false);
  assert.strictEqual(verifyFinalizationHmac({ ...meta, verificationCode: 'DAS-2026-TAMPERED' }, validHmac), false);
  console.log('  ✓ 12. Changed finalization metadata rejected by HMAC');

  // 13. Correct certificate-chain validation against active DAS Root CA
  const leafCert = forge.pki.certificateFromPem(approverCert.certPem);
  const chainRes = await validateCertificateChain(leafCert, [leafCert, rootCa.cert]);
  assert.strictEqual(chainRes.issuedByDasRootCa, true);
  assert.strictEqual(chainRes.certificateSignatureValid, true);
  assert.strictEqual(chainRes.caFingerprintSha256, rootCa.fingerprintSha256);
  console.log('  ✓ 13. Active DAS Root CA certificate-chain validation passed');

  // 14. Valid PDF signature after downloading/writing and reopening file from disk
  const tmpDownloadPath = path.join(__dirname, 'storage', `tmp_download_reopen_${Date.now()}.pdf`);
  fs.writeFileSync(tmpDownloadPath, signedRes.signedPdfBuffer);
  const reopenedBytes = fs.readFileSync(tmpDownloadPath);
  fs.unlinkSync(tmpDownloadPath);
  const ver14 = await verifyPdfSignature(reopenedBytes);
  assert.strictEqual(ver14.verified, true);
  assert.strictEqual(ver14.status, 'VALID');
  console.log('  ✓ 14. Downloaded & reopened PDF signature validated cleanly');

  console.log('\nALL 14 CRYPTOGRAPHIC SECURITY TESTS PASSED!');
  await pool.end();
}

run().then(() => process.exit(0)).catch((err) => {
  console.error('\nSECURITY SUITE FAILED:', err);
  process.exit(1);
});
