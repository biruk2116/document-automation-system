const crypto = require('crypto');
const {
  PDFDocument,
  rgb,
  StandardFonts,
  PDFName,
  PDFDict,
  PDFArray,
  PDFString,
  PDFNumber,
  PDFRef,
} = require('pdf-lib');
const { SignPdf } = require('@signpdf/signpdf');
const { Signer } = require('@signpdf/utils');
const { P12Signer } = require('@signpdf/signer-p12');
const { pdflibAddPlaceholder } = require('@signpdf/placeholder-pdf-lib');
const forge = require('node-forge');
const {
  DAS_ROOT_CA_FILE_PATH,
  verifyCertAgainstRootCaFile,
  isCertificateRevoked,
  validateCertificateChain,
} = require('./approverCertificateService');
const {
  attachRfc3161TimestampIfConfigured,
  inspectCmsTimestampToken,
} = require('./rfc3161Timestamp');

const SIG_PLACEHOLDER_HEX_LEN = 20480; // 20,480 hex chars = 10,240 bytes (supports [leaf, RootCA] + RFC 3161 TSA token)

const DIGEST_OID_MAP = {
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
};

const WEAK_OR_DEPRECATED_DIGEST_OIDS = {
  '1.3.14.3.2.26': 'sha1',
  '1.2.840.113549.2.5': 'md5',
};

const NODE_CRYPTO_ALG_MAP = {
  sha256: 'RSA-SHA256',
  sha384: 'RSA-SHA384',
  sha512: 'RSA-SHA512',
};

/**
 * Determine exact ASN.1 DER sequence length to strip trailing zero padding
 * placed in fixed-size PDF signature /Contents buffers.
 */
function getAsn1Length(buffer) {
  if (buffer.length < 2 || buffer[0] !== 0x30) return buffer.length;
  let len = buffer[1];
  let headerLen = 2;
  if (len & 0x80) {
    const numBytes = len & 0x7f;
    headerLen = 2 + numBytes;
    len = 0;
    for (let i = 0; i < numBytes; i++) len = (len << 8) | buffer[2 + i];
  }
  return Math.min(buffer.length, headerLen + len);
}

/** Truncate text cleanly for card columns while keeping full ASCII safety. */
function fitString(str, max) {
  if (!str) return '';
  const s = String(str).replace(/[^\x20-\x7E]/g, '?').trim();
  return s.length > max ? s.substring(0, max - 3) + '...' : s;
}

/** Format signing timestamp into unambiguous UTC display. */
function formatSigningDate(time) {
  const d = time instanceof Date ? time : new Date(time);
  if (isNaN(d.getTime())) return String(time);
  return d.toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
}

/** Format issuer DN to readable CN. */
function formatIssuer(issuer) {
  if (!issuer) return 'DAS Document Certification Authority';
  if (issuer.includes('CN=')) {
    const match = issuer.match(/CN=([^,]+)/);
    if (match) return match[1].trim();
  }
  return issuer;
}

/**
 * Normalize ASN.1 serial hex strings for consistent IssuerAndSerialNumber matching.
 */
function normalizeSerialHex(val) {
  if (!val) return '';
  if (typeof val === 'string') {
    const isLikelyRawBinary = /[^\da-fA-F]/.test(val);
    const hex = isLikelyRawBinary ? Buffer.from(val, 'binary').toString('hex') : val;
    return hex.replace(/^0+/, '').toLowerCase();
  }
  return '';
}

function normalizeDnString(attrs) {
  return (attrs || []).map(a => `${a.shortName || a.name || a.type}=${a.value}`).join(', ');
}

function canonicalDnByOid(attrs) {
  return (attrs || [])
    .map((a) => {
      const oid = a.type || (a.name && forge.pki.oids[a.name]) || a.shortName || a.name || '';
      const val = String(a.value ?? '').trim();
      return `${oid}=${val}`;
    })
    .join('|');
}

/**
 * Extract canonical OID=value DN string from raw ASN.1 issuer sequence in CMS SignerInfo.
 */
function asn1DnToCanonicalOidString(dnAsn1) {
  try {
    const attrs = [];
    for (const rdnSet of dnAsn1.value || []) {
      const seq = rdnSet.value?.[0];
      if (!seq) continue;
      const oid = forge.asn1.derToOid(seq.value[0].value);
      const val = String(seq.value[1]?.value ?? '').trim();
      attrs.push(`${oid}=${val}`);
    }
    return attrs.join('|');
  } catch {
    return '';
  }
}

/**
 * Draw clean fallback approval footer directly onto the PDF page (used when PDF has no HTML renderPieces)
 * BEFORE cryptographic placeholder & hashing so /ByteRange protects the entire panel.
 * Displays ONLY selectable text:
 *   Digitally approved by [Approver Name] | Verification Code: [Verification Code]
 * plus the DAS QR code encoding the public verification URL.
 */
async function drawModernVisibleSignatureCard({
  pdfDoc,
  targetPage,
  cardX,
  cardY,
  cardW = 500,
  cardH = 66,
  signerName = 'Authorized Approver',
  verificationCode = '',
  publicVerifyUrl = '',
}) {
  const QRCode = require('qrcode');
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const slateText = rgb(0.118, 0.161, 0.231); // #1E293B
  const dividerSlate = rgb(0.796, 0.835, 0.882); // #CBD5E1

  // Subtle top divider line matching existing DAS tamper-proof footer
  targetPage.drawLine({
    start: { x: cardX, y: cardY + cardH - 4 },
    end: { x: cardX + cardW, y: cardY + cardH - 4 },
    color: dividerSlate,
    thickness: 0.75,
  });

  const codePart = verificationCode ? ` | Verification Code: ${verificationCode}` : '';
  const lineText = `Digitally Signed by ${fitString(signerName, 40)}${codePart}`;

  targetPage.drawText(lineText, {
    x: cardX,
    y: cardY + Math.round(cardH / 2) - 4,
    size: 8.8,
    font: fontRegular,
    color: slateText,
  });

  if (verificationCode || publicVerifyUrl) {
    try {
      const qrTarget = publicVerifyUrl || `/verify/${encodeURIComponent(verificationCode)}`;
      const qrPng = await QRCode.toBuffer(qrTarget, { margin: 2, width: 180 });
      const qrImg = await pdfDoc.embedPng(qrPng);
      const qrSize = 48;
      targetPage.drawImage(qrImg, {
        x: cardX + cardW - qrSize,
        y: cardY + 4,
        width: qrSize,
        height: qrSize,
      });
    } catch (qrErr) {
      console.warn('[pdfCryptoSigner] QR fallback draw warning:', qrErr.message);
    }
  }
}

/**
 * Fallback helper for PDFs without HTML renderPieces: stamps a translucent diagonal FINAL
 * watermark onto every page BEFORE cryptographic signing.
 */
async function stampFinalWatermarkFallback(pdfBuffer) {
  const { degrees } = require('pdf-lib');
  const pdfDoc = await PDFDocument.load(pdfBuffer, { updateMetadata: false });
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  for (const page of pdfDoc.getPages()) {
    const { width, height } = page.getSize();
    page.drawText('FINAL', {
      x: width * 0.24,
      y: height * 0.42,
      size: Math.min(86, Math.round(width * 0.15)),
      font: fontBold,
      color: rgb(0.086, 0.639, 0.290),
      opacity: 0.14,
      rotate: degrees(35),
    });
  }
  return Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
}

/**
 * Append a pure PDF incremental revision onto an already-signed classic-xref PDF buffer
 * so existing signatures remain cryptographically intact byte-for-byte.
 */
function buildIncrementalPdfBuffer(originalBuffer, pdfDoc, dirtyObjectRefs, prevMaxObjNum) {
  const prevStr = originalBuffer.toString('binary');
  const prevStartXrefMatch = [...prevStr.matchAll(/startxref\s+(\d+)/g)].pop();
  if (!prevStartXrefMatch) {
    throw new Error('Cannot append incremental update: previous startxref not found.');
  }
  const prevStartXref = parseInt(prevStartXrefMatch[1], 10);

  let prevSize = prevMaxObjNum + 1;
  const trailerMatches = [...prevStr.matchAll(/trailer\s*<<([\s\S]*?)>>/g)];
  let infoRefStr = null;
  if (trailerMatches.length > 0) {
    const lastTrailer = trailerMatches[trailerMatches.length - 1][1];
    const szMatch = lastTrailer.match(/\/Size\s+(\d+)/);
    if (szMatch) prevSize = Math.max(prevSize, parseInt(szMatch[1], 10));
    const infMatch = lastTrailer.match(/\/Info\s+(\d+\s+\d+\s+R)/);
    if (infMatch) infoRefStr = infMatch[1];
  }

  const rootRef = pdfDoc.catalogRef || pdfDoc.context.trailerInfo.Root;
  const rootRefStr = rootRef instanceof PDFRef ? `${rootRef.objectNumber} ${rootRef.generationNumber} R` : `${rootRef}`;

  const uniqueRefs = new Map();
  for (const ref of dirtyObjectRefs) {
    if (ref instanceof PDFRef) {
      uniqueRefs.set(ref.objectNumber, ref);
    }
  }

  // Capture ALL newly allocated indirect objects created after PDFDocument.load (objectNumber > prevMaxObjNum)
  let maxObjNum = prevSize - 1;
  for (const [ref] of pdfDoc.context.enumerateIndirectObjects()) {
    if (ref.objectNumber > prevMaxObjNum) {
      uniqueRefs.set(ref.objectNumber, ref);
    }
    if (ref.objectNumber > maxObjNum) maxObjNum = ref.objectNumber;
  }

  const sortedObjNums = Array.from(uniqueRefs.keys()).sort((a, b) => a - b);
  const chunks = [];
  let cursor = originalBuffer.length;
  const nlBuf = Buffer.from('\n', 'binary');
  chunks.push(nlBuf);
  cursor += nlBuf.length;

  const offsets = new Map();

  for (const objNum of sortedObjNums) {
    const ref = uniqueRefs.get(objNum);
    const pdfObj = pdfDoc.context.lookup(ref);
    if (!pdfObj) continue;

    offsets.set(objNum, cursor);
    const header = Buffer.from(`${objNum} ${ref.generationNumber || 0} obj\n`, 'binary');
    const bodyBuf = Buffer.alloc(pdfObj.sizeInBytes());
    pdfObj.copyBytesInto(bodyBuf, 0);
    const footer = Buffer.from('\nendobj\n', 'binary');

    chunks.push(header, bodyBuf, footer);
    cursor += header.length + bodyBuf.length + footer.length;
  }

  // Build incremental xref subsections grouped by contiguous object numbers
  const xrefOffset = cursor;
  let xrefStr = 'xref\n';
  let idx = 0;
  while (idx < sortedObjNums.length) {
    const startId = sortedObjNums[idx];
    let runLen = 1;
    while (idx + runLen < sortedObjNums.length && sortedObjNums[idx + runLen] === startId + runLen) {
      runLen++;
    }
    xrefStr += `${startId} ${runLen}\n`;
    for (let k = 0; k < runLen; k++) {
      const off = String(offsets.get(startId + k)).padStart(10, '0');
      xrefStr += `${off} 00000 n \n`;
    }
    idx += runLen;
  }

  const newSize = Math.max(prevSize, maxObjNum + 1);
  xrefStr += `trailer\n<<\n/Size ${newSize}\n/Root ${rootRefStr}\n${infoRefStr ? `/Info ${infoRefStr}\n` : ''}/Prev ${prevStartXref}\n>>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  chunks.push(Buffer.from(xrefStr, 'binary'));
  return Buffer.concat([originalBuffer, ...chunks]);
}

/**
 * Append decorative Endorsement Page header onto newly created PDF page.
 */
async function drawEndorsementPageHeader({ pdfDoc, targetPage, cardX, cardW, pageWidth, pageHeight }) {
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);

  targetPage.drawRectangle({
    x: 0,
    y: pageHeight - 10,
    width: pageWidth,
    height: 10,
    color: rgb(0.059, 0.153, 0.278),
  });

  targetPage.drawText('DOCUMENT CERTIFICATION & DIGITAL SIGNATURE ENDORSEMENT', {
    x: cardX,
    y: pageHeight - 45,
    size: 13,
    font: fontBold,
    color: rgb(0.059, 0.153, 0.278),
  });

  targetPage.drawText(
    'Official Cryptographic Endorsement Page affixed in accordance with ISO 32000-1 digital signature standards.',
    {
      x: cardX,
      y: pageHeight - 62,
      size: 8,
      font: fontRegular,
      color: rgb(0.278, 0.333, 0.412),
    }
  );

  targetPage.drawText(
    'This endorsement certifies that the preceding document contents have been verified, approved, and sealed.',
    {
      x: cardX,
      y: pageHeight - 74,
      size: 7.5,
      font: fontRegular,
      color: rgb(0.392, 0.455, 0.545),
    }
  );

  targetPage.drawLine({
    start: { x: cardX, y: pageHeight - 85 },
    end: { x: cardX + cardW, y: pageHeight - 85 },
    color: rgb(0.898, 0.918, 0.941),
    thickness: 1,
  });
}

/**
 * Embed an authentic PKCS#7 / CMS / X.509 digital signature with modern visible signature card
 * and optional unique verification code directly into a PDF document.
 * Follows ISO 32000-1 / Adobe Acrobat specification (/adbe.pkcs7.detached).
 */
async function signPdfDocument({
  pdfBuffer,
  approverCert,
  signerName: customSignerName,
  approverRole = 'Authorized Approver',
  signingTime = new Date(),
  verificationCode = '',
  publicVerifyUrl = '',
  reason = 'Formal Approval and Cryptographic Authentication',
  location = 'Document Automation System (DAS)',
  contactInfo = '',
  forceEndorsementPage = false,
  enableVisibleSignature = true,
}) {
  if (!pdfBuffer) {
    throw new Error('PDF buffer is missing or undefined.');
  }

  let buffer = pdfBuffer;
  if (!Buffer.isBuffer(buffer)) {
    if (buffer instanceof Uint8Array || ArrayBuffer.isView(buffer)) {
      buffer = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    } else if (buffer instanceof ArrayBuffer) {
      buffer = Buffer.from(buffer);
    } else {
      throw new Error(`Invalid PDF buffer type: expected Buffer or Uint8Array, received ${typeof buffer}.`);
    }
  }

  if (buffer.length === 0) {
    throw new Error('PDF buffer is empty (0 bytes).');
  }

  const magic = buffer.subarray(0, 5).toString('ascii');
  if (magic !== '%PDF-') {
    throw new Error(`Invalid PDF format: file header begins with "${magic.replace(/[\x00-\x1F\x7F-\xFF]/g, '?')}" instead of "%PDF-".`);
  }

  if (!approverCert || !approverCert.p12Buffer || !approverCert.passphrase) {
    throw new Error('Signing credentials unavailable: missing approver certificate, PKCS#12 bundle, or passphrase.');
  }

  // Verify RSA private key cryptographically matches certificate public key AND full CA chain is bundled before signing
  try {
    const p12Asn1 = forge.asn1.fromDer(Buffer.from(approverCert.p12Buffer).toString('binary'));
    const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, approverCert.passphrase);
    const keyBag = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]?.[0];
    const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
    const certBag = certBags[0];
    if (!keyBag?.key || !certBag?.cert) {
      throw new Error('PKCS#12 bundle is missing private key or certificate.');
    }
    if (certBags.length < 2) {
      throw new Error(`PKCS#12 bundle must contain full chain (signer + Root CA), found ${certBags.length} certificate(s).`);
    }
    const probe = Buffer.from('das-keypair-match-check', 'utf8');
    const privPem = forge.pki.privateKeyToPem(keyBag.key);
    const certPem = forge.pki.certificateToPem(certBag.cert);
    const signerProbe = crypto.createSign('RSA-SHA256');
    signerProbe.update(probe);
    const sigProbe = signerProbe.sign(privPem);
    const verifierProbe = crypto.createVerify('RSA-SHA256');
    verifierProbe.update(probe);
    if (!verifierProbe.verify(certPem, sigProbe)) {
      throw new Error('Approver private key does not correspond to certificate public key.');
    }
  } catch (keyMatchErr) {
    throw new Error(`Signing credential validation failed: ${keyMatchErr.message}`);
  }

  console.log('[pdfCryptoSigner] Signing started:', {
    signerName: customSignerName || approverCert.subjectDn,
    subject: approverCert.subjectDn,
    serialNumber: approverCert.serialNumber,
    issuer: approverCert.issuerDn,
    hashAlgorithm: 'SHA-256',
    signatureAlgorithm: 'RSA-SHA256',
    inputBytes: buffer.length,
  });

  const pdfDoc = await PDFDocument.load(buffer, { updateMetadata: false });
  const prevMaxObjNum = pdfDoc.context.largestObjectNumber;
  const resolvedSignerName = customSignerName || (
    approverCert.subjectDn
      ? (approverCert.subjectDn.split('CN=')[1] || '').split(',')[0].trim() || 'Authorized Approver'
      : 'Authorized Approver'
  );
  const signatureTimestamp = signingTime instanceof Date ? signingTime : new Date(signingTime);

  // Detect existing cryptographic signatures
  const rawPdfStr = buffer.toString('binary');
  const rawByteRangeMatches = rawPdfStr.match(/\/ByteRange\s*\[/g);
  const existingSigCount = rawByteRangeMatches ? rawByteRangeMatches.length : 0;
  const isIncrementalUpdate = existingSigCount > 0;
  const canUseClassicIncremental = isIncrementalUpdate && !rawPdfStr.includes('/Type /XRef');

  const dirtyRefs = [];
  const pages = pdfDoc.getPages();
  let targetPage = pages[pages.length - 1];
  const { width: pageWidth, height: pageHeight } = targetPage.getSize();

  const cardW = Math.min(510, pageWidth - 64);
  const cardH = 74;
  const cardX = Math.round((pageWidth - cardW) / 2);
  const baseBottomMargin = 28;
  const cardSpacing = 10;

  let cardY = baseBottomMargin + existingSigCount * (cardH + cardSpacing);
  const maxAllowedY = pageHeight - 94;
  let addedEndorsementPage = false;

  if (cardY + cardH > maxAllowedY || existingSigCount >= 2 || forceEndorsementPage) {
    console.log('[pdfCryptoSigner] Insufficient space or multiple approvers on final page; appending Endorsement Page...');
    targetPage = pdfDoc.addPage([pageWidth, pageHeight]);
    addedEndorsementPage = true;
    await drawEndorsementPageHeader({ pdfDoc, targetPage, cardX, cardW, pageWidth, pageHeight });

    const endorsementIndex = Math.max(0, existingSigCount - 2);
    cardY = pageHeight - 210 - endorsementIndex * (cardH + cardSpacing);
    dirtyRefs.push(targetPage.ref);
    const pagesTreeRef = pdfDoc.catalog.get(PDFName.of('Pages'));
    if (pagesTreeRef instanceof PDFRef) dirtyRefs.push(pagesTreeRef);
  } else {
    dirtyRefs.push(targetPage.ref);
  }

  // Track original Contents array length if updating existing page incrementally
  const contentsBefore = targetPage.node.get(PDFName.of('Contents'));

  if (enableVisibleSignature) {
    console.log(`[pdfCryptoSigner] Rendering modern visible signature card at [x=${cardX}, y=${cardY}, w=${cardW}, h=${cardH}]...`);
    await drawModernVisibleSignatureCard({
      pdfDoc,
      targetPage,
      cardX,
      cardY,
      cardW,
      cardH,
      signerName: resolvedSignerName,
      signerRole: approverRole,
      signingTime: signatureTimestamp,
      verificationCode,
      publicVerifyUrl,
    });
  }

  // If page Contents got wrapped or appended, capture content stream refs as dirty
  const contentsAfter = targetPage.node.get(PDFName.of('Contents'));
  if (contentsAfter instanceof PDFArray) {
    for (let i = 0; i < contentsAfter.size(); i++) {
      const item = contentsAfter.get(i);
      if (item instanceof PDFRef) dirtyRefs.push(item);
    }
  } else if (contentsAfter instanceof PDFRef && contentsAfter !== contentsBefore) {
    dirtyRefs.push(contentsAfter);
  }

  // Add ISO 32000-1 signature placeholder dict + interactive Widget annotation
  pdflibAddPlaceholder({
    pdfDoc,
    pdfPage: targetPage,
    widgetRect: enableVisibleSignature ? [cardX, cardY, cardX + cardW, cardY + cardH] : [0, 0, 0, 0],
    reason: reason || 'Formal Document Approval and Cryptographic Authentication',
    contactInfo: contactInfo || approverCert.issuerDn || 'das@system.local',
    name: resolvedSignerName,
    location: location || 'Document Automation System (DAS)',
    signingTime: signatureTimestamp,
    signatureLength: SIG_PLACEHOLDER_HEX_LEN,
    subFilter: 'adbe.pkcs7.detached',
  });

  // Ensure unique AcroForm field name (/T) when multiple signatures exist
  try {
    const acroFormRef = pdfDoc.catalog.get(PDFName.of('AcroForm'));
    if (acroFormRef instanceof PDFRef) dirtyRefs.push(acroFormRef);
    const acroForm = pdfDoc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
    if (acroForm && acroForm.has(PDFName.of('Fields'))) {
      const fields = acroForm.get(PDFName.of('Fields'));
      if (fields instanceof PDFArray && fields.size() > 1) {
        const lastWidgetRef = fields.get(fields.size() - 1);
        const lastWidget = pdfDoc.context.lookup(lastWidgetRef);
        if (lastWidget && lastWidget instanceof PDFDict) {
          lastWidget.set(PDFName.of('T'), PDFString.of(`Signature${fields.size()}`));
        }
      }
    }
  } catch (fieldRenameErr) {
    console.warn('[pdfCryptoSigner] Field rename notice:', fieldRenameErr.message);
  }

  if (addedEndorsementPage) {
    if (pdfDoc.catalogRef) dirtyRefs.push(pdfDoc.catalogRef);
  } else {
    const acroFormRef = pdfDoc.catalog.get(PDFName.of('AcroForm'));
    if (acroFormRef instanceof PDFRef && pdfDoc.catalogRef) {
      dirtyRefs.push(pdfDoc.catalogRef);
    }
  }

  let pdfWithPlaceholder;
  if (canUseClassicIncremental) {
    console.log('[pdfCryptoSigner] Appending pure PDF incremental revision (preserving previous signature bytes)...');
    pdfWithPlaceholder = buildIncrementalPdfBuffer(buffer, pdfDoc, dirtyRefs, prevMaxObjNum);
  } else {
    // Clean uncompressed classic cross-reference table for maximum Adobe Acrobat Reader compatibility
    pdfWithPlaceholder = Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
  }

  // Create P12Signer with decrypted approver certificate + CA chain bundle (plus optional RFC 3161 TSA)
  const baseSigner = new P12Signer(approverCert.p12Buffer, {
    passphrase: approverCert.passphrase,
  });

  let timestampAttached = false;
  let trustedTimestampTime = null;
  let tsaSubjectDn = null;

  class Rfc3161CapableSigner extends Signer {
    async sign(toSignBuffer, signDate) {
      const cmsDer = await baseSigner.sign(toSignBuffer, signDate);
      if (!process.env.TSA_URL || !String(process.env.TSA_URL).trim()) {
        return cmsDer;
      }
      try {
        const tsResult = await attachRfc3161TimestampIfConfigured(cmsDer);
        if (tsResult.timestampAttached) {
          timestampAttached = true;
          trustedTimestampTime = tsResult.genTime;
          tsaSubjectDn = tsResult.tsaSubjectDn;
          console.log(`[pdfCryptoSigner] ✓ RFC 3161 Trusted Timestamp embedded (${tsResult.genTime})`);
        }
        return tsResult.cmsDer;
      } catch (tsaErr) {
        if (String(process.env.TSA_STRICT || '').toLowerCase() === 'true') {
          throw new Error(`RFC 3161 TSA timestamping required but failed: ${tsaErr.message}`);
        }
        console.warn(`[pdfCryptoSigner] Optional RFC 3161 TSA unavailable (using system/NTP clock): ${tsaErr.message}`);
        return cmsDer;
      }
    }
  }

  const signer = new Rfc3161CapableSigner();

  // Sign across the exact /ByteRange using matching signatureTimestamp
  console.log(`[pdfCryptoSigner] Signing PDF bytes across ByteRange using RSA-2048 / SHA-256 (Serial: ${approverCert.serialNumber})...`);
  const signPdf = new SignPdf();
  const rawSigned = await signPdf.sign(pdfWithPlaceholder, signer, signatureTimestamp);
  const signedPdfBuffer = Buffer.isBuffer(rawSigned) ? rawSigned : Buffer.from(rawSigned);

  if (signedPdfBuffer.length === 0 || signedPdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('Cryptographic signing produced an invalid or empty PDF output.');
  }

  const fileHash = crypto.createHash('sha256').update(signedPdfBuffer).digest('hex');

  const byteRangeMatches = [...signedPdfBuffer.toString('binary').matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)];
  const lastBr = byteRangeMatches[byteRangeMatches.length - 1];
  const byteRange = lastBr
    ? [parseInt(lastBr[1], 10), parseInt(lastBr[2], 10), parseInt(lastBr[3], 10), parseInt(lastBr[4], 10)]
    : null;

  console.log(`[pdfCryptoSigner] ✓ PDF signed successfully! Result: ${signedPdfBuffer.length} bytes, SHA-256: ${fileHash}`);

  // Automatic post-signing cryptographic + Root CA file verification check
  const selfVerify = await verifyPdfFileOrBuffer(signedPdfBuffer);
  console.log('[pdfCryptoSigner] Post-signing verification result:', {
    integrityOk: selfVerify.integrityOk,
    chainOk: selfVerify.chainOk,
    certificateNotExpired: selfVerify.certificateNotExpired,
    subject: selfVerify.subject,
    issuer: selfVerify.issuer,
    serialNumber: selfVerify.serialNumber,
    hashAlgorithm: selfVerify.hashAlgorithm,
    rootCaFilePath: selfVerify.rootCaFilePath,
    verified: selfVerify.verified,
  });
  if (!selfVerify.verified || !selfVerify.integrityOk || !selfVerify.chainOk || !selfVerify.certificateNotExpired) {
    throw new Error(`Post-signing self-verification failed: ${selfVerify.message || selfVerify.status}`);
  }

  return {
    signedPdfBuffer,
    fileHash,
    byteRange,
    serialNumber: approverCert.serialNumber,
    issuerDn: approverCert.issuerDn,
    subjectDn: approverCert.subjectDn,
    validFrom: approverCert.validFrom,
    validTo: approverCert.validTo,
    signatureTimestamp,
    hasTrustedTimestamp: timestampAttached,
    timestampSource: timestampAttached ? 'RFC3161_TSA' : 'SYSTEM_CLOCK',
    trustedTimestampTime,
    tsaSubjectDn,
    signatureAlgorithm: 'RSA-SHA256',
    digestAlgorithm: 'SHA-256',
  };
}

/**
 * Find the matching signer certificate from CMS SignedData.certificates using SignerIdentifier (Issuer + SerialNumber).
 * Strictly validates BOTH serial number AND canonical OID-based issuer DN — never falls back to arbitrary certs
 * when SignerIdentifier does not match.
 */
function findMatchingSignerCertificate(p7) {
  const certs = p7.certificates || [];
  if (certs.length === 0) return null;

  const rawSerial = p7.rawCapture?.serial;
  const targetSerial = normalizeSerialHex(rawSerial);
  const targetIssuerCanonical = p7.rawCapture?.issuer ? asn1DnToCanonicalOidString(p7.rawCapture.issuer) : '';

  if (targetSerial) {
    const exact = certs.find((c) => {
      const cSerial = normalizeSerialHex(c.serialNumber);
      if (cSerial !== targetSerial) return false;
      if (!targetIssuerCanonical) return false;
      return canonicalDnByOid(c.issuer?.attributes) === targetIssuerCanonical;
    });
    return exact || null;
  }

  return null;
}

/**
 * Independently verify ALL embedded cryptographic digital signatures (/ByteRange + CMS /Contents + RSA math + X.509 chain).
 * Accurately distinguishes:
 * - Document byte integrity (SHA-256 ByteRange + no trailing unauthenticated modifications)
 * - Cryptographic signature math (RSA PKCS#1 v1.5 signature over DER SET OF authenticatedAttributes)
 * - X.509 certificate validity & issuer chain (DAS Root CA vs unknown/self-signed)
 * - Certificate expiration and DB revocation status
 */
async function verifyPdfSignature(pdfBuffer) {
  if (!pdfBuffer) {
    return {
      verified: false,
      status: 'NO_SIGNATURE',
      isAuthentic: false,
      hasDigitalSignature: false,
      tampered: false,
      message: 'Invalid or missing PDF document data.',
    };
  }

  let buffer = pdfBuffer;
  if (!Buffer.isBuffer(buffer)) {
    if (buffer instanceof Uint8Array || ArrayBuffer.isView(buffer)) {
      buffer = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    } else if (buffer instanceof ArrayBuffer) {
      buffer = Buffer.from(buffer);
    } else {
      return {
        verified: false,
        status: 'INVALID',
        isAuthentic: false,
        hasDigitalSignature: false,
        tampered: false,
        message: 'Invalid PDF buffer data type.',
      };
    }
  }

  if (buffer.length === 0 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return {
      verified: false,
      status: 'INVALID',
      isAuthentic: false,
      hasDigitalSignature: false,
      tampered: false,
      message: 'Document is empty or not a valid PDF file.',
    };
  }

  const pdfString = buffer.toString('binary');
  const byteRangeMatches = [...pdfString.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)];
  const contentsMatches = [...pdfString.matchAll(/\/Contents\s*<([0-9a-fA-F\s]+)>/g)];

  if (byteRangeMatches.length === 0 || contentsMatches.length === 0) {
    return {
      verified: false,
      status: 'NO_SIGNATURE',
      isAuthentic: false,
      hasDigitalSignature: false,
      tampered: false,
      message: 'No cryptographic digital signature found in this PDF.',
    };
  }

  // Pair each /ByteRange with its corresponding /Contents immediately following it
  const sigPairs = [];
  for (const brMatch of byteRangeMatches) {
    const o1 = parseInt(brMatch[1], 10);
    const l1 = parseInt(brMatch[2], 10);
    const o2 = parseInt(brMatch[3], 10);
    const l2 = parseInt(brMatch[4], 10);

    // Find the Contents dictionary following this ByteRange
    const cMatch = contentsMatches.find(cm => cm.index > brMatch.index && cm.index < o2);
    if (!cMatch) {
      return {
        verified: false,
        status: 'INVALID',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: true,
        message: 'Malformed PDF signature dictionary: missing /Contents payload.',
      };
    }
    sigPairs.push({ o1, l1, o2, l2, hexContents: cMatch[1].replace(/\s+/g, ''), cIndex: cMatch.index });
  }

  // The outermost (final) signature MUST cover up to exact EOF (within zero unauthenticated trailing bytes)
  const latestPair = sigPairs[sigPairs.length - 1];
  if (latestPair.o1 !== 0 || latestPair.o2 + latestPair.l2 !== buffer.length) {
    return {
      verified: false,
      status: 'MODIFIED',
      isAuthentic: false,
      hasDigitalSignature: true,
      tampered: true,
      integrityValid: false,
      signatureMathValid: false,
      message: `Unauthorized bytes detected outside signed ByteRange (signed end: ${latestPair.o2 + latestPair.l2}, file length: ${buffer.length}).`,
    };
  }

  const signatureReports = [];
  let overallErrorResult = null;

  for (let i = 0; i < sigPairs.length; i++) {
    const { o1, l1, o2, l2, hexContents, cIndex } = sigPairs[i];

    if (o1 < 0 || o2 < 0 || o1 + l1 > o2 || o2 + l2 > buffer.length) {
      return {
        verified: false,
        status: 'MODIFIED',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: true,
        integrityValid: false,
        message: 'PDF ByteRange offsets are out of bounds or corrupted.',
      };
    }

    const slice1 = buffer.subarray(o1, o1 + l1);
    const slice2 = buffer.subarray(o2, o2 + l2);
    const rawSigBuffer = Buffer.from(hexContents, 'hex');
    const cleanLen = getAsn1Length(rawSigBuffer);
    const sigDerBuffer = rawSigBuffer.subarray(0, cleanLen);

    let asn1;
    let p7;
    try {
      asn1 = forge.asn1.fromDer(sigDerBuffer.toString('binary'));
      p7 = forge.pkcs7.messageFromAsn1(asn1);
    } catch (parseErr) {
      return {
        verified: false,
        status: 'INVALID',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: true,
        signatureMathValid: false,
        message: `Failed to parse PKCS#7 / CMS signature structure: ${parseErr.message}`,
      };
    }

    const cert = findMatchingSignerCertificate(p7);
    if (!cert) {
      return {
        verified: false,
        status: 'INVALID',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: true,
        signatureMathValid: false,
        message: 'PKCS#7 signature contains no matching signing certificate.',
      };
    }

    const subjectAttributes = cert.subject.attributes.reduce((acc, curr) => {
      acc[curr.shortName || curr.name] = curr.value;
      return acc;
    }, {});

    const signerName = subjectAttributes.CN || 'Authorized Approver';
    const signerEmail = subjectAttributes.emailAddress || subjectAttributes.E || '';
    const organization = subjectAttributes.O || '';
    const serialNumber = cert.serialNumber;
    const validFrom = cert.validity.notBefore;
    const validTo = cert.validity.notAfter;
    const subjectDn = normalizeDnString(cert.subject.attributes);
    const issuerDn = normalizeDnString(cert.issuer.attributes);

    // Determine digest algorithm OID from CMS SignerInfo (reject weak/unsupported digests like SHA-1/MD5)
    let digestAlgOid = null;
    try {
      const rawDigestAlg = p7.rawCapture?.digestAlgorithm;
      if (typeof rawDigestAlg === 'string' && rawDigestAlg.length > 0) {
        digestAlgOid = forge.asn1.derToOid(rawDigestAlg);
      } else if (rawDigestAlg?.value?.[0]?.value) {
        digestAlgOid = forge.asn1.derToOid(rawDigestAlg.value[0].value);
      } else if (rawDigestAlg?.type === forge.asn1.Type.OID && rawDigestAlg?.value) {
        digestAlgOid = forge.asn1.derToOid(rawDigestAlg.value);
      }
    } catch {
      digestAlgOid = null;
    }

    const digestAlgName = digestAlgOid ? DIGEST_OID_MAP[digestAlgOid] : null;
    const nodeSigAlgName = digestAlgName ? NODE_CRYPTO_ALG_MAP[digestAlgName] : null;

    if (!digestAlgName || !nodeSigAlgName) {
      const rejectedName = WEAK_OR_DEPRECATED_DIGEST_OIDS[digestAlgOid] || digestAlgOid || 'unknown';
      return {
        verified: false,
        status: 'INVALID',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: false,
        integrityValid: false,
        signatureMathValid: false,
        certificateValid: false,
        message: `Unsupported or weak signature digest algorithm (${String(rejectedName).toUpperCase()}). SHA-256 or stronger is required.`,
      };
    }

    const computedHash = crypto.createHash(digestAlgName).update(slice1).update(slice2).digest('hex');

    // Parse authenticatedAttributes: messageDigest MUST exist!
    let embeddedDigest = null;
    let signingTime = null;
    const authAttrs = p7.rawCapture?.authenticatedAttributes;

    if (Array.isArray(authAttrs) && authAttrs.length > 0) {
      for (const attr of authAttrs) {
        const typeOid = forge.asn1.derToOid(attr.value[0].value);
        if (typeOid === '1.2.840.113549.1.9.4') {
          const valBytes = attr.value[1]?.value?.[0]?.value;
          if (valBytes) embeddedDigest = Buffer.from(valBytes, 'binary').toString('hex');
        }
        if (typeOid === '1.2.840.113549.1.9.5') {
          try {
            const timeNode = attr.value[1]?.value?.[0];
            if (timeNode?.type === forge.asn1.Type.GENERALIZEDTIME) {
              signingTime = forge.asn1.generalizedTimeToDate(timeNode.value);
            } else if (timeNode?.value) {
              signingTime = forge.asn1.utcTimeToDate(timeNode.value);
            }
          } catch { /* ignore */ }
        }
      }
    }

    // 1. Check Document Digest Match (tamper detection)
    const isDigestMatch = Boolean(embeddedDigest) && embeddedDigest.toLowerCase() === computedHash.toLowerCase();

    // 2. Cryptographically Verify RSA Signature over DER(SET OF authenticatedAttributes) or content
    let rsaMathValid = false;
    try {
      const certPem = forge.pki.certificateToPem(cert);
      const rawSigBytes = p7.rawCapture?.signature;
      if (rawSigBytes) {
        const sigBuf = Buffer.from(rawSigBytes, 'binary');
        if (Array.isArray(authAttrs) && authAttrs.length > 0) {
          const authAttrsSet = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, authAttrs);
          const authAttrsDer = Buffer.from(forge.asn1.toDer(authAttrsSet).getBytes(), 'binary');
          const verifier = crypto.createVerify(nodeSigAlgName);
          verifier.update(authAttrsDer);
          rsaMathValid = verifier.verify(certPem, sigBuf);
        } else {
          // Direct signature without authenticated attributes
          const verifier = crypto.createVerify(nodeSigAlgName);
          verifier.update(slice1);
          verifier.update(slice2);
          rsaMathValid = verifier.verify(certPem, sigBuf);
        }
      }
    } catch (rsaErr) {
      console.warn('[pdfVerify] RSA signature check error:', rsaErr.message);
      rsaMathValid = false;
    }

    // 3. Cryptographically Verify X.509 Certificate & CA Chain
    const chainCheck = await validateCertificateChain(cert, p7.certificates || []);

    // 4. Expiration, Signing-Time Validity, Key Details & DB Revocation Check
    const now = new Date();
    const isExpired = now < validFrom || now > validTo;
    const validAtSigningTime = signingTime ? (signingTime >= validFrom && signingTime <= validTo) : !isExpired;
    const certDerBytes = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary');
    const certFingerprintSha256 = crypto.createHash('sha256').update(certDerBytes).digest('hex');
    const publicKeySize = typeof cert.publicKey?.n?.bitLength === 'function' ? cert.publicKey.n.bitLength() : 2048;
    const publicKeyAlgorithm = 'RSA';

    const kuExt = cert.getExtension ? cert.getExtension('keyUsage') : null;
    const bcExt = cert.getExtension ? cert.getExtension('basicConstraints') : null;
    const keyUsageList = [];
    if (kuExt) {
      if (kuExt.digitalSignature) keyUsageList.push('digitalSignature');
      if (kuExt.nonRepudiation) keyUsageList.push('nonRepudiation');
      if (kuExt.keyEncipherment) keyUsageList.push('keyEncipherment');
      if (kuExt.keyCertSign) keyUsageList.push('keyCertSign');
    }

    const isLeafBasicConstraintsValid = !bcExt || bcExt.cA !== true;
    const isLeafKeyUsageValid = !kuExt || Boolean(kuExt.digitalSignature || kuExt.nonRepudiation);
    const isKeySizeValid = publicKeySize >= 2048;

    // Extract PDF signature dictionary metadata (/Reason, /Location, /T) supporting nested parentheses like (DAS)
    const sigDictWindow = pdfString.slice(Math.max(0, cIndex - 800), Math.min(pdfString.length, cIndex + hexContents.length + 800));
    const extractPdfLiteral = (src, key) => {
      const m = new RegExp(`\\/${key}\\s*\\(`).exec(src);
      if (!m) return null;
      let depth = 1;
      let out = '';
      for (let idx = m.index + m[0].length; idx < src.length; idx++) {
        const ch = src[idx];
        if (ch === '\\' && idx + 1 < src.length) {
          out += src[idx + 1];
          idx++;
          continue;
        }
        if (ch === '(') {
          depth++;
          out += ch;
        } else if (ch === ')') {
          depth--;
          if (depth === 0) break;
          out += ch;
        } else {
          out += ch;
        }
      }
      return out;
    };
    const parsedReason = extractPdfLiteral(sigDictWindow, 'Reason');
    const parsedLocation = extractPdfLiteral(sigDictWindow, 'Location');
    const parsedFieldName = extractPdfLiteral(sigDictWindow, 'T');

    let revocationInfo = { revoked: false };
    let revocationCheckFailed = false;
    try {
      revocationInfo = await isCertificateRevoked(serialNumber);
    } catch (dbErr) {
      revocationCheckFailed = true;
      console.warn('[pdfVerify] Could not check revocation status (failing closed):', dbErr.message);
    }

    // 5. Inspect optional RFC 3161 TimeStampToken (never fake system clock as trusted TSA)
    const tsInfo = inspectCmsTimestampToken(asn1, p7);

    const signerPayload = {
      name: signerName,
      email: signerEmail,
      organization,
      subjectDn,
      issuerDn,
      serialNumber,
      fingerprintSha256: certFingerprintSha256,
      publicKeyAlgorithm,
      publicKeySize,
      keyUsage: keyUsageList.length > 0 ? keyUsageList : ['digitalSignature', 'nonRepudiation'],
      reason: parsedReason,
      location: parsedLocation,
      signatureFieldName: parsedFieldName || `Signature${i + 1}`,
      cmsInfo: `SignedData (Detached PKCS#7), Embedded Certs: ${(p7.certificates || []).length}, Digest: ${digestAlgName.toUpperCase()}${tsInfo.hasTrustedTimestamp ? ', RFC3161 TSA' : ''}`,
      signingTime: signingTime ? signingTime.toISOString() : null,
      hasTrustedTimestamp: tsInfo.hasTrustedTimestamp && tsInfo.valid,
      timestampSource: tsInfo.timestampSource,
      trustedTimestampTime: tsInfo.genTime || null,
      tsaSubjectDn: tsInfo.tsaSubjectDn || null,
      algorithm: nodeSigAlgName,
      digestAlgorithm: digestAlgName.toUpperCase(),
      validFrom: validFrom.toISOString(),
      validTo: validTo.toISOString(),
      isCertExpired: isExpired,
      validAtSigningTime,
      currentlyValid: !isExpired,
      isRevoked: revocationInfo.revoked,
      revokedAt: revocationInfo.revokedAt || null,
      revocationReason: revocationInfo.reason || null,
      trustStatus: chainCheck.trustStatus,
      trustSummary: chainCheck.trustSummary,
      issuedByDasRootCa: chainCheck.issuedByDasRootCa,
      isPubliclyTrusted: chainCheck.isPubliclyTrusted,
      caSubjectDn: chainCheck.caSubjectDn,
      caFingerprintSha256: chainCheck.caFingerprintSha256,
    };

    const integrityPayload = {
      computedDigest: computedHash,
      embeddedDigest,
      byteRange: [o1, l1, o2, l2],
    };

    signatureReports.push({
      index: i + 1,
      signer: signerPayload,
      integrity: integrityPayload,
      isDigestMatch,
      rsaMathValid,
      certificateSignatureValid: chainCheck.certificateSignatureValid,
      isExpired,
      revoked: revocationInfo.revoked,
      tsInfo,
    });

    if (tsInfo.hasTrustedTimestamp && !tsInfo.valid) {
      overallErrorResult = {
        verified: false,
        status: 'INVALID',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: true,
        integrityValid: false,
        signatureMathValid: false,
        certificateValid: chainCheck.certificateSignatureValid,
        signer: signerPayload,
        integrity: integrityPayload,
        hasTrustedTimestamp: false,
        timestampSource: tsInfo.timestampSource,
        message: tsInfo.reason || 'Embedded RFC 3161 TimeStampToken failed cryptographic verification.',
      };
      break;
    }

    if (!isDigestMatch) {
      overallErrorResult = {
        verified: false,
        status: 'MODIFIED',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: true,
        integrityValid: false,
        signatureMathValid: rsaMathValid,
        certificateValid: chainCheck.certificateSignatureValid && !isExpired && !revocationInfo.revoked,
        signer: signerPayload,
        integrity: integrityPayload,
        message: 'Unauthorized modifications detected after signing. The document content has been altered.',
      };
      break;
    }

    if (!rsaMathValid) {
      overallErrorResult = {
        verified: false,
        status: 'INVALID',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: false,
        integrityValid: true,
        signatureMathValid: false,
        certificateValid: chainCheck.certificateSignatureValid,
        signer: signerPayload,
        integrity: integrityPayload,
        message: 'Digital signature cryptographic verification failed (invalid RSA signature over CMS attributes).',
      };
      break;
    }

    if (!chainCheck.certificateSignatureValid) {
      overallErrorResult = {
        verified: false,
        status: 'INVALID',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: false,
        integrityValid: true,
        signatureMathValid: true,
        certificateValid: false,
        signer: signerPayload,
        integrity: integrityPayload,
        message: 'Signer X.509 certificate failed issuer/signature validation.',
      };
      break;
    }

    if (!isKeySizeValid || !isLeafBasicConstraintsValid || !isLeafKeyUsageValid) {
      overallErrorResult = {
        verified: false,
        status: 'UNTRUSTED_CERTIFICATE',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: false,
        integrityValid: true,
        signatureMathValid: true,
        certificateValid: false,
        signer: signerPayload,
        integrity: integrityPayload,
        message: !isKeySizeValid
          ? `Signer certificate RSA key size (${publicKeySize} bits) does not meet the 2048-bit minimum policy.`
          : !isLeafBasicConstraintsValid
          ? 'CA certificates cannot be used directly as document leaf signing certificates.'
          : 'Signer certificate Key Usage does not permit digitalSignature or nonRepudiation.',
      };
      break;
    }

    if (revocationCheckFailed) {
      overallErrorResult = {
        verified: false,
        status: 'INVALID',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: false,
        integrityValid: true,
        signatureMathValid: true,
        certificateValid: false,
        signer: signerPayload,
        integrity: integrityPayload,
        message: 'Unable to verify certificate revocation status (revocation authority unavailable).',
      };
      break;
    }

    if (revocationInfo.revoked) {
      overallErrorResult = {
        verified: false,
        status: 'REVOKED',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: false,
        integrityValid: true,
        signatureMathValid: true,
        certificateValid: false,
        signer: signerPayload,
        integrity: integrityPayload,
        message: `Signer certificate was REVOKED on ${revocationInfo.revokedAt}: ${revocationInfo.reason || 'Revoked by authority'}`,
      };
      break;
    }

    if (isExpired) {
      overallErrorResult = {
        verified: false,
        status: 'EXPIRED_CERTIFICATE',
        isAuthentic: false,
        hasDigitalSignature: true,
        tampered: false,
        integrityValid: true,
        signatureMathValid: true,
        certificateValid: false,
        signer: signerPayload,
        integrity: integrityPayload,
        message: 'Signer digital certificate has expired.',
      };
      break;
    }
  }

  if (overallErrorResult) {
    overallErrorResult.signaturesCount = signatureReports.length;
    overallErrorResult.signatures = signatureReports;
    return overallErrorResult;
  }

  // Inspect latest signature's CA trust level
  const latestReport = signatureReports[signatureReports.length - 1];
  const isDasTrusted = Boolean(latestReport.signer.issuedByDasRootCa);

  return {
    verified: isDasTrusted,
    status: isDasTrusted ? 'VALID' : 'UNTRUSTED_CERTIFICATE',
    isAuthentic: isDasTrusted,
    hasDigitalSignature: true,
    tampered: false,
    integrityValid: true,
    signatureMathValid: true,
    certificateValid: true,
    trustVerified: isDasTrusted,
    signer: latestReport.signer,
    integrity: latestReport.integrity,
    hasTrustedTimestamp: Boolean(latestReport.signer?.hasTrustedTimestamp),
    timestampSource: latestReport.signer?.timestampSource || 'SYSTEM_CLOCK',
    signaturesCount: signatureReports.length,
    signatures: signatureReports,
    message: isDasTrusted
      ? 'Cryptographically Valid & Authentic. Embedded PKCS#7 signature, RSA-SHA256 seal, ByteRange integrity, and DAS Organizational Root CA chain verified.'
      : 'Signature math and document integrity are valid, but the signer certificate is NOT issued by the trusted DAS Root CA.',
  };
}

/**
 * Verifies any PDF buffer cryptographically and validates its leaf certificate chain
 * directly against the persisted DAS Root CA file on disk (`backend/storage/das-root-ca.crt`).
 */
async function verifyPdfFileOrBuffer(pdfBuffer, options = {}) {
  const rootCaFilePath = options.rootCaPath || DAS_ROOT_CA_FILE_PATH;
  const baseResult = await verifyPdfSignature(pdfBuffer);

  let chainOkAgainstFile = false;
  let rootCaFileCheck = null;

  if (baseResult?.hasDigitalSignature) {
    try {
      const pdfString = Buffer.from(pdfBuffer).toString('binary');
      const contentsMatches = [...pdfString.matchAll(/\/Contents\s*<([0-9a-fA-F\s]+)>/g)];
      const latestContents = contentsMatches[contentsMatches.length - 1];
      if (latestContents) {
        const rawSig = Buffer.from(latestContents[1].replace(/\s+/g, ''), 'hex');
        const sigDer = rawSig.subarray(0, getAsn1Length(rawSig));
        const p7 = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(sigDer.toString('binary')));
        const leafCert = findMatchingSignerCertificate(p7);
        if (leafCert) {
          rootCaFileCheck = verifyCertAgainstRootCaFile(leafCert, rootCaFilePath);
          chainOkAgainstFile = Boolean(rootCaFileCheck.chainOk);
        }
      }
    } catch (fileCheckErr) {
      rootCaFileCheck = { chainOk: false, rootCaPath: rootCaFilePath, reason: fileCheckErr.message };
    }
  }

  const integrityOk = Boolean(baseResult?.hasDigitalSignature && !baseResult?.tampered && baseResult?.integrityValid && baseResult?.signatureMathValid);
  const certificateNotExpired = Boolean(baseResult?.hasDigitalSignature && baseResult?.status !== 'EXPIRED_CERTIFICATE' && baseResult?.certificateValid);
  const chainOk = Boolean(chainOkAgainstFile || baseResult?.signer?.issuedByDasRootCa);
  const overallVerified = Boolean(baseResult?.verified && integrityOk && chainOk && certificateNotExpired);

  return {
    verified: overallVerified,
    status: overallVerified ? 'VALID' : (baseResult?.status || 'INVALID'),
    hasDigitalSignature: Boolean(baseResult?.hasDigitalSignature),
    integrityOk,
    chainOk,
    chainOkAgainstRootCaFile: chainOkAgainstFile,
    certificateNotExpired,
    subject: baseResult?.signer?.subjectDn || null,
    issuer: baseResult?.signer?.issuerDn || null,
    serialNumber: baseResult?.signer?.serialNumber || null,
    hashAlgorithm: baseResult?.signer?.digestAlgorithm || null,
    signatureAlgorithm: baseResult?.signer?.algorithm || null,
    signaturesCount: baseResult?.signaturesCount || 0,
    rootCaFilePath,
    rootCaFileCheck,
    message: overallVerified
      ? 'Signature integrity OK, chain OK against DAS Root CA, certificate not expired.'
      : (rootCaFileCheck && !rootCaFileCheck.chainOk ? `${baseResult?.message || ''} (${rootCaFileCheck.reason})`.trim() : baseResult?.message),
    raw: baseResult,
  };
}

module.exports = {
  signPdfDocument,
  verifyPdfSignature,
  verifyPdfFileOrBuffer,
  drawModernVisibleSignatureCard,
  stampFinalWatermarkFallback,
  findMatchingSignerCertificate,
};
