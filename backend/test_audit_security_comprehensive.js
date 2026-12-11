/**
 * Comprehensive Cryptographic & Verification Security Audit Test Suite (Tests 1-15 + OpenSSL + CRL + RFC 3161)
 */
'use strict';

require('dotenv').config();
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const forge = require('node-forge');
const { PDFDocument } = require('pdf-lib');

const {
  canonicalizeFinalizationMetadata,
  computeFinalizationHmac,
  verifyFinalizationHmac,
} = require('./src/utils/hmac');
const { sha256 } = require('./src/utils/documentIntegrity');
const {
  signPdfDocument,
  verifyPdfSignature,
} = require('./src/utils/pdfCryptoSigner');
const {
  getOrCreateDasRootCa,
  generateSignedDasCrl,
} = require('./src/utils/approverCertificateService');
const {
  resolveExistingPdfPath,
  evaluateIndependentVerification,
} = require('./src/utils/verificationStatus');
const {
  buildTimeStampRequestDer,
  attachTimestampTokenToCms,
  inspectCmsTimestampToken,
} = require('./src/utils/rfc3161Timestamp');
const { pool } = require('./src/config/db');
const signpdf = require('@signpdf/signpdf').default;
const { Signer } = require('@signpdf/utils');
const { pdflibAddPlaceholder } = require('@signpdf/placeholder-pdf-lib');

const OPENSSL_BIN = fs.existsSync('C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe')
  ? 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'
  : null;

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

async function createSamplePdfBuffer(text = 'DAS Security Audit Sample Document') {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595.28, 841.89]);
  page.drawText(text, { x: 50, y: 750, size: 14 });
  return Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
}

function generateCustomCertAndKey({ commonName, issuerCert, issuerKey, daysBefore = -1, daysAfter = 365, isCa = false, ekuTsa = false }) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = `01${crypto.randomBytes(8).toString('hex')}`;
  cert.validity.notBefore = new Date(Date.now() + daysBefore * 86400000);
  cert.validity.notAfter = new Date(Date.now() + daysAfter * 86400000);

  const attrs = [
    { name: 'commonName', value: commonName },
    { name: 'organizationName', value: 'DAS Audit Test' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(issuerCert ? issuerCert.subject.attributes : attrs);
  const exts = [
    { name: 'basicConstraints', cA: isCa, critical: true },
    { name: 'keyUsage', digitalSignature: !isCa, nonRepudiation: !isCa, keyCertSign: isCa, critical: true },
  ];
  if (ekuTsa) {
    exts.push({ name: 'extKeyUsage', timeStamping: true, critical: true });
  }
  cert.setExtensions(exts);
  cert.sign(issuerKey || keys.privateKey, forge.md.sha256.create());
  return {
    cert,
    keypair: keys,
    certPem: forge.pki.certificateToPem(cert),
    privateKeyPem: forge.pki.privateKeyToPem(keys.privateKey),
  };
}

function createPkcs12Buffer(certPem, privateKeyPem, password, caCertPem) {
  const cert = forge.pki.certificateFromPem(certPem);
  const key = forge.pki.privateKeyFromPem(privateKeyPem);
  const chain = [cert];
  if (caCertPem) chain.push(forge.pki.certificateFromPem(caCertPem));
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(key, chain, password, { algorithm: '3des' });
  return Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), 'binary');
}

function extractByteRangeAndCmsDer(pdfBuffer) {
  const str = pdfBuffer.toString('binary');
  const brMatch = str.match(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/);
  const cMatch = str.match(/\/Contents\s*<([0-9a-fA-F\s]+)>/);
  const [o1, l1, o2, l2] = brMatch.slice(1, 5).map(Number);
  const signedDataBytes = Buffer.concat([pdfBuffer.subarray(o1, o1 + l1), pdfBuffer.subarray(o2, o2 + l2)]);
  let der = Buffer.from(cMatch[1].replace(/\s+/g, ''), 'hex');
  let len = der[1], hdr = 2;
  if (len & 0x80) {
    const nb = len & 0x7f;
    hdr = 2 + nb;
    len = 0;
    for (let i = 0; i < nb; i++) len = (len << 8) | der[2 + i];
  }
  der = der.subarray(0, hdr + len);
  return { signedDataBytes, cmsDer: der };
}

async function signPdfWithSha1Cms(pdfBuffer, certPem, privateKeyPem, caCertPem) {
  const cert = forge.pki.certificateFromPem(certPem);
  const privateKey = forge.pki.privateKeyFromPem(privateKeyPem);
  const caCert = caCertPem ? forge.pki.certificateFromPem(caCertPem) : null;

  const pdfDoc = await PDFDocument.load(pdfBuffer);
  pdflibAddPlaceholder({
    pdfDoc,
    reason: 'Weak digest rejection test',
    location: 'DAS',
    name: 'SHA1 Test Signer',
    contactInfo: '',
    signatureLength: 8192,
  });
  const preparedPdf = Buffer.from(await pdfDoc.save({ useObjectStreams: false }));

  class Sha1TestSigner extends Signer {
    async sign(toSignBuffer) {
      const p7 = forge.pkcs7.createSignedData();
      p7.content = forge.util.createBuffer(toSignBuffer.toString('binary'));
      p7.addCertificate(cert);
      if (caCert) p7.addCertificate(caCert);
      p7.addSigner({
        key: privateKey,
        certificate: cert,
        digestAlgorithm: forge.pki.oids.sha1,
        authenticatedAttributes: [
          { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
          { type: forge.pki.oids.messageDigest },
          { type: forge.pki.oids.signingTime, value: new Date() },
        ],
      });
      p7.sign({ detached: true });
      return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
    }
  }

  return Buffer.from(await signpdf.sign(preparedPdf, new Sha1TestSigner()));
}

(async () => {
  console.log('\n=== DAS Cryptographic Security Audit Suite (Tests 1-15 + OpenSSL + CRL + TSA) ===\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'das-audit-'));
  const verifyOpts = { allowedRoots: [tmpDir] };

  const baseMeta = {
    docId: 42,
    docUuid: 'doc-20261205-abcde',
    versionNumber: 2,
    verificationCode: 'das-2026-ab23cd45',
    fileHash: 'a'.repeat(64),
    approverId: 7,
    approverName: 'Biruk Belay',
    certSerial: '00AABBCCDD',
    status: 'final',
    finalizedAtIso: '2026-12-05T10:00:00.123Z',
  };

  // ── HMAC Core Policy Checks ─────────────────────────────────────────────
  await test('HMAC Core: Key-order invariance, validation, timingSafeEqual, and secret guard', () => {
    const h1 = computeFinalizationHmac(baseMeta);
    assert.match(h1, /^[0-9a-f]{64}$/);
    const reordered = {
      finalizedAtIso: new Date('2026-12-05T13:00:00.123+03:00'),
      status: 'FINAL',
      certSerial: 'aabbccdd',
      approverName: '  Biruk Belay ',
      approverId: '7',
      fileHash: 'A'.repeat(64),
      verificationCode: 'DAS-2026-AB23CD45',
      versionNumber: 2,
      docUuid: 'DOC-20261205-ABCDE',
      docId: 42,
    };
    assert.strictEqual(canonicalizeFinalizationMetadata(baseMeta), canonicalizeFinalizationMetadata(reordered));
    assert.strictEqual(verifyFinalizationHmac(reordered, h1), true);
    assert.throws(() => canonicalizeFinalizationMetadata({ ...baseMeta, docId: null }), /docId/);
    assert.strictEqual(verifyFinalizationHmac(baseMeta, null), false);
    assert.strictEqual(verifyFinalizationHmac(baseMeta, 'z'.repeat(64)), false);
  });

  // ── Setup Active DAS Root CA + Signed PDF ──────────────────────────────
  const rootCa = await getOrCreateDasRootCa();
  const rootCert = rootCa.cert;
  const rootKey = rootCa.privateKey;
  const rootCaPath = path.join(tmpDir, 'das-root-ca.pem');
  fs.writeFileSync(rootCaPath, rootCa.certPem);

  const validLeaf = generateCustomCertAndKey({
    commonName: 'Audit Approver',
    issuerCert: rootCert,
    issuerKey: rootKey,
    daysBefore: -1,
    daysAfter: 365,
  });
  const validP12 = createPkcs12Buffer(validLeaf.certPem, validLeaf.privateKeyPem, 'audit-pass', rootCa.certPem);
  const unsignedPdf = await createSamplePdfBuffer();

  const signedResult = await signPdfDocument({
    pdfBuffer: unsignedPdf,
    approverCert: { p12Buffer: validP12, passphrase: 'audit-pass' },
    signerName: 'Audit Approver',
    reason: 'Formal Document Approval',
    location: 'DAS',
    signingTime: new Date(),
  });
  const validPdfPath = path.join(tmpDir, 'valid-signed.pdf');
  fs.writeFileSync(validPdfPath, signedResult.signedPdfBuffer);
  const validSha256 = sha256(signedResult.signedPdfBuffer);
  const finalizedAt = new Date('2026-12-05T10:15:30.456Z');

  const validRow = {
    id: 1001,
    doc_uuid: 'DOC-20261205-AUDIT',
    status: 'final',
    verification_code: 'DAS-2026-AUDT1234',
    final_version_id: 2,
    final_version_number: 2,
    final_version_type: 'final',
    final_is_final: true,
    final_file_path: validPdfPath,
    final_file_hash: validSha256,
    file_hash: validSha256,
    signer_id: 99,
    signer_name: 'Audit Approver',
    certificate_serial: validLeaf.cert.serialNumber.replace(/^0+/, '').toLowerCase(),
    finalized_at: finalizedAt,
  };
  validRow.final_hmac = computeFinalizationHmac({
    docId: validRow.id,
    docUuid: validRow.doc_uuid,
    versionNumber: validRow.final_version_number,
    verificationCode: validRow.verification_code,
    fileHash: validRow.final_file_hash,
    approverId: validRow.signer_id,
    approverName: validRow.signer_name,
    certSerial: validRow.certificate_serial,
    status: 'final',
    finalizedAtIso: finalizedAt.toISOString(),
  });

  // ── TEST 1 & TEST 2: Original correctly signed PDF + Trusted DAS Root CA + OpenSSL ──
  await test('TEST 1: Original correctly signed PDF verifies mathematically (App + OpenSSL cms -verify)', async () => {
    const v = await verifyPdfSignature(signedResult.signedPdfBuffer);
    assert.strictEqual(v.verified, true);
    assert.strictEqual(v.status, 'VALID');
    assert.strictEqual(v.signatureMathValid, true);
    assert.strictEqual(v.integrityValid, true);
    assert.strictEqual(v.hasTrustedTimestamp, false);
    assert.strictEqual(v.timestampSource, 'SYSTEM_CLOCK');

    if (OPENSSL_BIN) {
      const { signedDataBytes, cmsDer } = extractByteRangeAndCmsDer(signedResult.signedPdfBuffer);
      const dataFile = path.join(tmpDir, 't1_data.bin');
      const sigFile = path.join(tmpDir, 't1_sig.p7s');
      const outFile = path.join(tmpDir, 't1_out.bin');
      fs.writeFileSync(dataFile, signedDataBytes);
      fs.writeFileSync(sigFile, cmsDer);
      execFileSync(OPENSSL_BIN, ['cms', '-verify', '-binary', '-inform', 'DER', '-in', sigFile, '-content', dataFile, '-CAfile', rootCaPath, '-purpose', 'any', '-out', outFile], { stdio: 'pipe' });
    }
  });

  await test('TEST 2: Original PDF with verified and trusted DAS Root CA evaluates AUTHENTIC', async () => {
    const res = await evaluateIndependentVerification(validRow, verifyOpts);
    assert.strictEqual(res.documentWorkflow, 'APPROVED');
    assert.strictEqual(res.signatureIntegrity, 'VALID');
    assert.strictEqual(res.certificateTrust, 'TRUSTED');
    assert.strictEqual(res.documentAuthenticity, 'AUTHENTIC');
    assert.strictEqual(res.sha256Match, true);
    assert.strictEqual(res.hmacCheck.valid, true);
    assert.strictEqual(res.errorCode, null);
  });

  // ── TEST 3: PDF modified after signing ──────────────────────────────────
  await test('TEST 3: PDF modified after signing fails both App & OpenSSL verification', async () => {
    const tamperedBytes = Buffer.from(signedResult.signedPdfBuffer);
    tamperedBytes[150] = tamperedBytes[150] ^ 0x01;
    const tamperedPath = path.join(tmpDir, 'tampered-body.pdf');
    fs.writeFileSync(tamperedPath, tamperedBytes);

    const res = await evaluateIndependentVerification({ ...validRow, final_file_path: tamperedPath }, verifyOpts);
    assert.strictEqual(res.signatureIntegrity, 'INVALID');
    assert.strictEqual(res.documentAuthenticity, 'INVALID');

    if (OPENSSL_BIN) {
      const { signedDataBytes, cmsDer } = extractByteRangeAndCmsDer(tamperedBytes);
      const dataFile = path.join(tmpDir, 't3_data.bin');
      const sigFile = path.join(tmpDir, 't3_sig.p7s');
      fs.writeFileSync(dataFile, signedDataBytes);
      fs.writeFileSync(sigFile, cmsDer);
      assert.throws(() => {
        execFileSync(OPENSSL_BIN, ['cms', '-verify', '-binary', '-inform', 'DER', '-in', sigFile, '-content', dataFile, '-CAfile', rootCaPath, '-purpose', 'any', '-out', path.join(tmpDir, 't3_out.bin')], { stdio: 'pipe' });
      });
    }
  });

  // ── TEST 4: PDF replaced with a different file ──────────────────────────
  await test('TEST 4: PDF replaced with a different valid signed file fails SHA-256 & HMAC', async () => {
    const otherPdf = await createSamplePdfBuffer('Completely Different Document');
    const otherSigned = await signPdfDocument({
      pdfBuffer: otherPdf,
      approverCert: { p12Buffer: validP12, passphrase: 'audit-pass' },
      signerName: 'Audit Approver',
    });
    const otherPath = path.join(tmpDir, 'different-file.pdf');
    fs.writeFileSync(otherPath, otherSigned.signedPdfBuffer);

    const res = await evaluateIndependentVerification({ ...validRow, final_file_path: otherPath }, verifyOpts);
    assert.strictEqual(res.sha256Match, false);
    assert.strictEqual(res.documentAuthenticity, 'INVALID');
    assert.ok(res.errorCodes.includes('SHA256_HASH_MISMATCH'));
  });

  // ── TEST 5: Missing finalization HMAC ───────────────────────────────────
  await test('TEST 5: Missing finalization HMAC on finalized document fails closed (HMAC_MISSING)', async () => {
    const res = await evaluateIndependentVerification({ ...validRow, final_hmac: null, finalization_hmac: null }, verifyOpts);
    assert.strictEqual(res.hmacCheck.checked, true);
    assert.strictEqual(res.hmacCheck.valid, false);
    assert.strictEqual(res.documentAuthenticity, 'INVALID');
    assert.strictEqual(res.errorCode, 'HMAC_MISSING');
  });

  // ── TEST 6: Incorrect finalization HMAC ─────────────────────────────────
  await test('TEST 6: Incorrect finalization HMAC fails closed (HMAC_INVALID)', async () => {
    const badHmac = (validRow.final_hmac[0] === 'a' ? 'b' : 'a') + validRow.final_hmac.slice(1);
    const res = await evaluateIndependentVerification({ ...validRow, final_hmac: badHmac }, verifyOpts);
    assert.strictEqual(res.hmacCheck.valid, false);
    assert.strictEqual(res.documentAuthenticity, 'INVALID');
    assert.strictEqual(res.errorCode, 'HMAC_INVALID');
  });

  // ── TEST 7: Modified finalization metadata ──────────────────────────────
  await test('TEST 7: Modified finalization metadata fails HMAC verification', async () => {
    const res = await evaluateIndependentVerification({ ...validRow, signer_name: 'Impostor Approver' }, verifyOpts);
    assert.strictEqual(res.hmacCheck.valid, false);
    assert.strictEqual(res.documentAuthenticity, 'INVALID');
    assert.strictEqual(res.errorCode, 'HMAC_INVALID');
  });

  // ── TEST 8: Wrong approver private key ──────────────────────────────────
  await test('TEST 8: Mismatched private key / certificate pair rejected before signing', async () => {
    const otherKeys = forge.pki.rsa.generateKeyPair(2048);
    const mismatchAsn1 = forge.pkcs12.toPkcs12Asn1(otherKeys.privateKey, [validLeaf.cert, rootCert], 'mismatch-pass', { algorithm: '3des' });
    const mismatchP12 = Buffer.from(forge.asn1.toDer(mismatchAsn1).getBytes(), 'binary');
    await assert.rejects(
      () => signPdfDocument({
        pdfBuffer: unsignedPdf,
        approverCert: { p12Buffer: mismatchP12, passphrase: 'mismatch-pass' },
        signerName: 'Audit Approver',
      }),
      /does not correspond/i
    );
  });

  // ── TEST 9: Untrusted root CA ───────────────────────────────────────────
  await test('TEST 9: Untrusted CA is mathematically valid but fails trust (UNTRUSTED / INVALID)', async () => {
    const rogue = generateCustomCertAndKey({ commonName: 'Rogue Signer' });
    const rogueP12 = createPkcs12Buffer(rogue.certPem, rogue.privateKeyPem, 'rogue-pass');
    const rogueSigned = await signPdfDocument({
      pdfBuffer: unsignedPdf,
      approverCert: { p12Buffer: rogueP12, passphrase: 'rogue-pass' },
      signerName: 'Rogue Signer',
    });
    const rogueVerify = await verifyPdfSignature(rogueSigned.signedPdfBuffer);
    assert.strictEqual(rogueVerify.signatureMathValid, true);
    assert.strictEqual(rogueVerify.integrityValid, true);
    assert.strictEqual(rogueVerify.verified, false);
    assert.strictEqual(rogueVerify.status, 'UNTRUSTED_CERTIFICATE');
  });

  // ── TEST 10: Expired certificate ────────────────────────────────────────
  await test('TEST 10: Expired certificate reports EXPIRED / EXPIRED_CERTIFICATE', async () => {
    const expiredLeaf = generateCustomCertAndKey({
      commonName: 'Expired Approver',
      issuerCert: rootCert,
      issuerKey: rootKey,
      daysBefore: -30,
      daysAfter: -1,
    });
    const expP12 = createPkcs12Buffer(expiredLeaf.certPem, expiredLeaf.privateKeyPem, 'exp-pass', rootCa.certPem);
    const expSigned = await signPdfDocument({
      pdfBuffer: unsignedPdf,
      approverCert: { p12Buffer: expP12, passphrase: 'exp-pass' },
      signerName: 'Expired Approver',
    });
    const expVerify = await verifyPdfSignature(expSigned.signedPdfBuffer);
    assert.strictEqual(expVerify.verified, false);
    assert.strictEqual(expVerify.status, 'EXPIRED_CERTIFICATE');
  });

  // ── TEST 11: Revoked certificate + OpenSSL CRL verification ──────────────
  await test('TEST 11: Revoked status rejected + X.509 v2 CRL verifies against DAS Root CA', async () => {
    const res = await evaluateIndependentVerification({ ...validRow, revoked_at: new Date() }, verifyOpts);
    assert.strictEqual(res.certificateTrust, 'REVOKED');
    assert.strictEqual(res.documentAuthenticity, 'INVALID');

    const crl = await generateSignedDasCrl();
    assert.ok(crl.crlDer.length > 50);
    if (OPENSSL_BIN) {
      const crlFile = path.join(tmpDir, 'das.crl.pem');
      fs.writeFileSync(crlFile, crl.crlPem);
      execFileSync(OPENSSL_BIN, ['crl', '-in', crlFile, '-CAfile', rootCaPath, '-noout'], { stdio: 'pipe' });
    }
  });

  // ── TEST 12: SHA-1 signature rejected ───────────────────────────────────
  await test('TEST 12: Weak SHA-1 CMS signature explicitly rejected under SHA-256 policy', async () => {
    const sha1SignedPdf = await signPdfWithSha1Cms(unsignedPdf, validLeaf.certPem, validLeaf.privateKeyPem, rootCa.certPem);
    const verifyRes = await verifyPdfSignature(sha1SignedPdf);
    assert.strictEqual(verifyRes.verified, false);
    assert.strictEqual(verifyRes.status, 'INVALID');
    assert.strictEqual(verifyRes.signatureMathValid, false);
    assert.match(verifyRes.message, /SHA-256 or stronger is required/i);
  });

  // ── TEST 13: Missing PDF + Path Traversal protection ────────────────────
  await test('TEST 13: Missing PDF & unintended path outside STORAGE_ROOT rejected', async () => {
    const missingRes = await evaluateIndependentVerification({
      ...validRow,
      final_file_path: path.join(tmpDir, 'missing.pdf'),
    }, verifyOpts);
    assert.strictEqual(missingRes.documentAuthenticity, 'INVALID');
    assert.strictEqual(missingRes.errorCode, 'PDF_ARTIFACT_MISSING');

    // Without tmpDir in allowedRoots, production resolveExistingPdfPath rejects outside paths & traversal
    assert.strictEqual(resolveExistingPdfPath(validPdfPath), null);
    assert.strictEqual(resolveExistingPdfPath('../../.env'), null);
    assert.strictEqual(resolveExistingPdfPath('C:\\Windows\\win.ini'), null);
  });

  // ── TEST 14: Incorrect document version or verification code ────────────
  await test('TEST 14: Incorrect document version or verification code fails closed', async () => {
    const wrongVer = await evaluateIndependentVerification({ ...validRow, expectedVersionNumber: 3 }, verifyOpts);
    assert.strictEqual(wrongVer.documentAuthenticity, 'INVALID');
    assert.ok(wrongVer.errorCodes.includes('WRONG_DOCUMENT_VERSION'));

    const wrongCode = await evaluateIndependentVerification({ ...validRow, verification_code: 'DAS-2026-WRONG999' }, verifyOpts);
    assert.strictEqual(wrongCode.documentAuthenticity, 'INVALID');
    assert.strictEqual(wrongCode.errorCode, 'HMAC_INVALID');
  });

  // ── TEST 15: Legacy document without finalization HMAC ──────────────────
  await test('TEST 15: Legacy signed document without HMAC handled explicitly as NOT_VERIFIED (never AUTHENTIC)', async () => {
    const legacyRow = {
      id: 98,
      doc_uuid: 'DOC-20261126-45BC7',
      status: 'signed',
      verification_code: null,
      finalized_at: null,
      finalized_version_id: null,
      final_hmac: null,
      finalization_hmac: null,
      final_file_path: validPdfPath,
      final_file_hash: validSha256,
      file_hash: validSha256,
      signer_id: 7,
      signer_name: 'Audit Approver',
      certificate_serial: validRow.certificate_serial,
    };
    const res = await evaluateIndependentVerification(legacyRow, verifyOpts);
    assert.strictEqual(res.isLegacy, true);
    assert.strictEqual(res.signatureIntegrity, 'VALID');
    assert.strictEqual(res.certificateTrust, 'TRUSTED');
    assert.strictEqual(res.documentAuthenticity, 'NOT_VERIFIED');
    assert.strictEqual(res.errorCode, 'LEGACY_HMAC_UNAVAILABLE');
  });

  // ── BONUS TEST 16: RFC 3161 Timestamp Token Attachment & Verification ───
  await test('BONUS TEST 16: RFC 3161 TimeStampToken attaches cleanly & verifies independently', () => {
    const { cmsDer } = extractByteRangeAndCmsDer(signedResult.signedPdfBuffer);
    // Construct a real RFC 3161 TSTInfo & TimeStampToken signed by a dedicated TSA cert
    const tsa = generateCustomCertAndKey({ commonName: 'Audit RFC3161 TSA', issuerCert: rootCert, issuerKey: rootKey, ekuTsa: true });
    const sigOctets = Buffer.from(
      forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(cmsDer.toString('binary'))).rawCapture.signature,
      'binary'
    );
    const { requestDer } = buildTimeStampRequestDer(sigOctets);
    assert.ok(requestDer.length > 30);

    const sigDigest = crypto.createHash('sha256').update(sigOctets).digest();
    const msgImprint = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer('2.16.840.1.101.3.4.2.1').getBytes()),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
      ]),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, sigDigest.toString('binary')),
    ]);
    const tstInfo = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, String.fromCharCode(1)),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer('1.2.3.4.5.6').getBytes()),
      msgImprint,
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, String.fromCharCode(1)),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.GENERALIZEDTIME, false, '20261205103000Z'),
    ]);
    const tstDer = forge.asn1.toDer(tstInfo).getBytes();

    const tsP7 = forge.pkcs7.createSignedData();
    tsP7.content = forge.util.createBuffer(tstDer);
    tsP7.addCertificate(tsa.cert);
    tsP7.addSigner({
      key: tsa.keypair.privateKey,
      certificate: tsa.cert,
      digestAlgorithm: forge.pki.oids.sha256,
      authenticatedAttributes: [
        { type: forge.pki.oids.contentType, value: '1.2.840.113549.1.9.16.1.4' },
        { type: forge.pki.oids.messageDigest },
      ],
    });
    tsP7.sign({ detached: false });
    const tsP7Asn1 = tsP7.toAsn1();
    // Inject encapContentInfo = { 1.2.840.113549.1.9.16.1.4, [0] EXPLICIT OCTET STRING tstDer }
    const signedData = tsP7Asn1.value[1].value[0];
    signedData.value[2] = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer('1.2.840.113549.1.9.16.1.4').getBytes()),
      forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, tstDer),
      ]),
    ]);
    const tsTokenDer = Buffer.from(forge.asn1.toDer(tsP7Asn1).getBytes(), 'binary');

    const stampedCms = attachTimestampTokenToCms(cmsDer, tsTokenDer);
    const stampedAsn1 = forge.asn1.fromDer(stampedCms.toString('binary'));
    const stampedP7 = forge.pkcs7.messageFromAsn1(stampedAsn1);
    const tsCheck = inspectCmsTimestampToken(stampedAsn1, stampedP7);
    assert.strictEqual(tsCheck.hasTrustedTimestamp, true);
    assert.strictEqual(tsCheck.valid, true);
    assert.strictEqual(tsCheck.timestampSource, 'RFC3161_TSA');
  });

  fs.rmSync(tmpDir, { recursive: true, force: true });
  await pool.end();

  console.log(`\nSummary: ${passed} passed, ${failed} failed (OpenSSL CLI available: ${Boolean(OPENSSL_BIN)})\n`);
  if (failed > 0) process.exit(1);
})();
