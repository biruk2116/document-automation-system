#!/usr/bin/env node
/**
 * Standalone PDF Cryptographic Signature Verification Script
 * Usage: node scripts/verifyPdf.js <path-to-pdf> [optional-root-ca.crt]
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const { pool } = require('../src/config/db');
const { verifyPdfFileOrBuffer } = require('../src/utils/pdfCryptoSigner');
const { DAS_ROOT_CA_FILE_PATH } = require('../src/utils/approverCertificateService');

async function main() {
  const targetPdf = process.argv[2];
  const rootCaOverride = process.argv[3] ? path.resolve(process.argv[3]) : DAS_ROOT_CA_FILE_PATH;

  if (!targetPdf) {
    console.error('Usage: node scripts/verifyPdf.js <path-to-pdf> [optional-root-ca.crt]');
    process.exit(1);
  }

  const resolvedPdf = path.resolve(targetPdf);
  if (!fs.existsSync(resolvedPdf)) {
    console.error(`Error: PDF file not found: ${resolvedPdf}`);
    process.exit(1);
  }

  try {
    const pdfBuffer = fs.readFileSync(resolvedPdf);
    const result = await verifyPdfFileOrBuffer(pdfBuffer, { rootCaPath: rootCaOverride });

    console.log('=== DAS PDF Digital Signature Verification ===');
    console.log('PDF File:                ', resolvedPdf);
    console.log('Root CA File:            ', result.rootCaFilePath);
    console.log('Has Digital Signature:   ', result.hasDigitalSignature);
    console.log('Signatures Count:        ', result.signaturesCount);
    console.log('Status:                  ', result.status);
    console.log('Verified (Overall):      ', result.verified);
    console.log('Integrity OK:            ', result.integrityOk);
    console.log('Chain OK (Root CA File): ', result.chainOkAgainstRootCaFile);
    console.log('Chain OK (Overall):      ', result.chainOk);
    console.log('Certificate Not Expired: ', result.certificateNotExpired);
    console.log('Signer Subject:          ', result.subject || 'N/A');
    console.log('Certificate Issuer:      ', result.issuer || 'N/A');
    console.log('Certificate Serial:      ', result.serialNumber || 'N/A');
    console.log('Hash Algorithm:          ', result.hashAlgorithm || 'N/A');
    console.log('Signature Algorithm:     ', result.signatureAlgorithm || 'N/A');
    console.log('Summary:                 ', result.message);

    process.exit(result.verified ? 0 : 1);
  } finally {
    await pool.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('Verification failed:', err.message);
  process.exit(1);
});
