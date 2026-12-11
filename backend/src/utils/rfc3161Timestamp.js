/**
 * RFC 3161 Trusted Timestamping & Independent Token Verification
 *
 * When TSA_URL is configured, builds an RFC 3161 TimeStampReq over the CMS
 * SignerInfo signature octets, queries the configured TSA, verifies the returned
 * TimeStampToken, and attaches id-aa-timeStampToken (1.2.840.113549.1.9.16.2.14)
 * as an unsignedAttribute in CMS SignedData.
 *
 * When TSA_URL is not configured, system/NTP signingTime is used and verification
 * honestly reports timestampSource = 'SYSTEM_CLOCK' (never misrepresenting a
 * local/NTP clock as an independently trusted RFC 3161 timestamp).
 */
'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const forge = require('node-forge');

const OID_SHA256 = '2.16.840.1.101.3.4.2.1';
const OID_TST_INFO = '1.2.840.113549.1.9.16.1.4';
const OID_TIME_STAMP_TOKEN = '1.2.840.113549.1.9.16.2.14';

function buildTimeStampRequestDer(signatureBytes) {
  const digest = crypto.createHash('sha256').update(signatureBytes).digest();
  const nonceBytes = crypto.randomBytes(8);
  nonceBytes[0] &= 0x7f; // positive ASN.1 INTEGER

  const algId = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer(OID_SHA256).getBytes()),
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
  ]);

  const messageImprint = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    algId,
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, digest.toString('binary')),
  ]);

  const reqAsn1 = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, String.fromCharCode(1)), // version 1
    messageImprint,
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, nonceBytes.toString('binary')),
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.BOOLEAN, false, String.fromCharCode(0xff)), // certReq = true
  ]);

  return {
    requestDer: Buffer.from(forge.asn1.toDer(reqAsn1).getBytes(), 'binary'),
    expectedDigestHex: digest.toString('hex'),
    expectedNonceHex: nonceBytes.toString('hex'),
  };
}

function postTimestampQuery(tsaUrl, requestDer, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(tsaUrl);
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      parsed,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/timestamp-query',
          'Content-Length': requestDer.length,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`TSA HTTP ${res.statusCode}`));
          }
          resolve(body);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('TSA request timed out'));
    });
    req.on('error', reject);
    req.write(requestDer);
    req.end();
  });
}

function parseTimeStampResponse(respDer, expectedDigestHex, expectedNonceHex = null) {
  const root = forge.asn1.fromDer(respDer.toString('binary'));
  if (!root || !Array.isArray(root.value) || root.value.length < 1) {
    throw new Error('Malformed RFC 3161 TimeStampResp.');
  }
  const statusInfo = root.value[0];
  const statusIntBytes = statusInfo.value?.[0]?.value;
  const pkiStatus = statusIntBytes ? statusIntBytes.charCodeAt(statusIntBytes.length - 1) : -1;
  if (pkiStatus !== 0 && pkiStatus !== 1) {
    throw new Error(`TSA rejected timestamp request with PKIStatus=${pkiStatus}.`);
  }
  const tokenAsn1 = root.value[1];
  if (!tokenAsn1) {
    throw new Error('TSA response granted status but omitted timeStampToken.');
  }
  const tokenDer = Buffer.from(forge.asn1.toDer(tokenAsn1).getBytes(), 'binary');
  const verified = verifyTimeStampTokenAsn1(tokenAsn1, expectedDigestHex, expectedNonceHex);
  if (!verified.valid) {
    throw new Error(verified.reason || 'TSA timeStampToken failed verification.');
  }
  return {
    tokenDer,
    tokenAsn1,
    genTime: verified.genTime,
    tsaSubjectDn: verified.tsaSubjectDn,
  };
}

function verifyTimeStampTokenAsn1(tokenAsn1, expectedDigestHex, expectedNonceHex = null) {
  try {
    const signedData = tokenAsn1?.value?.[1]?.value?.[0];
    if (!signedData || !Array.isArray(signedData.value)) {
      return { valid: false, reason: 'Malformed SignedData in timeStampToken.' };
    }

    // Locate encapContentInfo (SEQUENCE { eContentType OID, [0] EXPLICIT OCTET STRING })
    const encapInfo = signedData.value.find(
      (n) =>
        n.type === forge.asn1.Type.SEQUENCE &&
        n.value?.[0]?.type === forge.asn1.Type.OID &&
        forge.asn1.derToOid(n.value[0].value) === OID_TST_INFO
    );
    if (!encapInfo) {
      return { valid: false, reason: 'timeStampToken does not encapsulate TSTInfo.' };
    }

    const tstOctetNode = encapInfo.value?.[1]?.value?.[0];
    if (!tstOctetNode || typeof tstOctetNode.value !== 'string') {
      return { valid: false, reason: 'Missing TSTInfo content octets in timeStampToken.' };
    }

    const tstRawBytes = Buffer.from(tstOctetNode.value, 'binary');
    const tstAsn1 = forge.asn1.fromDer(tstOctetNode.value);
    if (!tstAsn1 || !Array.isArray(tstAsn1.value) || tstAsn1.value.length < 5) {
      return { valid: false, reason: 'Malformed TSTInfo ASN.1 structure.' };
    }

    // TSTInfo ::= SEQUENCE { version, policy, messageImprint, serialNumber, genTime, ... }
    const msgImprintNode = tstAsn1.value[2];
    const hashOid = forge.asn1.derToOid(msgImprintNode.value[0].value[0].value);
    const imprintedDigestHex = Buffer.from(msgImprintNode.value[1].value, 'binary').toString('hex');
    if (hashOid !== OID_SHA256) {
      return { valid: false, reason: `Unsupported TSA digest OID: ${hashOid}` };
    }
    if (expectedDigestHex && imprintedDigestHex.toLowerCase() !== expectedDigestHex.toLowerCase()) {
      return { valid: false, reason: 'TSA TSTInfo messageImprint does not match CMS signature bytes.' };
    }

    const genTimeNode = tstAsn1.value[4];
    const genTime =
      genTimeNode.type === forge.asn1.Type.GENERALIZEDTIME
        ? forge.asn1.generalizedTimeToDate(genTimeNode.value)
        : forge.asn1.utcTimeToDate(genTimeNode.value);

    // Optional nonce match when verifying an immediate TSA response
    if (expectedNonceHex) {
      const nonceNode = tstAsn1.value.find(
        (n, idx) => idx > 4 && n.tagClass === forge.asn1.Class.UNIVERSAL && n.type === forge.asn1.Type.INTEGER
      );
      if (nonceNode) {
        const respNonceHex = Buffer.from(nonceNode.value, 'binary').toString('hex').replace(/^0+/, '');
        if (respNonceHex !== expectedNonceHex.replace(/^0+/, '')) {
          return { valid: false, reason: 'TSA nonce mismatch.' };
        }
      }
    }

    // Parse embedded TSA certificates from SignedData ([0] IMPLICIT SET)
    const certsNode = signedData.value.find(
      (n) => n.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && n.type === 0
    );
    const certs = [];
    if (certsNode && Array.isArray(certsNode.value)) {
      for (const cNode of certsNode.value) {
        try {
          certs.push(forge.pki.certificateFromAsn1(cNode));
        } catch { /* ignore non-cert */ }
      }
    }
    const signerCert = certs[0];
    if (!signerCert) {
      return { valid: false, reason: 'TSA certificate missing from timeStampToken.' };
    }

    const signerInfosSet = signedData.value[signedData.value.length - 1];
    const signerInfo = signerInfosSet?.value?.[0];
    if (!signerInfo || !Array.isArray(signerInfo.value)) {
      return { valid: false, reason: 'TSA SignerInfo missing from timeStampToken.' };
    }

    const signedAttrsNode = signerInfo.value.find(
      (n) => n.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && n.type === 0
    );
    const authAttrs = signedAttrsNode?.value || null;
    const sigOctetNode = signerInfo.value.find(
      (n) => n.tagClass === forge.asn1.Class.UNIVERSAL && n.type === forge.asn1.Type.OCTETSTRING
    );
    if (!sigOctetNode) {
      return { valid: false, reason: 'TSA signature value missing from SignerInfo.' };
    }

    const certPem = forge.pki.certificateToPem(signerCert);
    const sigBuf = Buffer.from(sigOctetNode.value, 'binary');

    let rsaOk = false;
    if (Array.isArray(authAttrs) && authAttrs.length > 0) {
      const mdAttr = authAttrs.find((a) => forge.asn1.derToOid(a.value[0].value) === '1.2.840.113549.1.9.4');
      const mdVal = mdAttr?.value?.[1]?.value?.[0]?.value;
      const computedTstDigest = crypto.createHash('sha256').update(tstRawBytes).digest('hex');
      if (!mdVal || Buffer.from(mdVal, 'binary').toString('hex').toLowerCase() !== computedTstDigest) {
        return { valid: false, reason: 'TSA messageDigest attribute does not match TSTInfo.' };
      }
      const authSet = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, authAttrs);
      const authDer = Buffer.from(forge.asn1.toDer(authSet).getBytes(), 'binary');
      const v = crypto.createVerify('RSA-SHA256');
      v.update(authDer);
      rsaOk = v.verify(certPem, sigBuf);
    } else {
      const v = crypto.createVerify('RSA-SHA256');
      v.update(tstRawBytes);
      rsaOk = v.verify(certPem, sigBuf);
    }

    if (!rsaOk) {
      return { valid: false, reason: 'TSA signature mathematical verification failed.' };
    }

    const tsaSubjectDn = (signerCert.subject?.attributes || [])
      .map((a) => `${a.shortName || a.name || a.type}=${a.value}`)
      .join(', ');

    return {
      valid: true,
      genTime: genTime ? genTime.toISOString() : null,
      tsaSubjectDn,
    };
  } catch (err) {
    return { valid: false, reason: `TSA token verification error: ${err.message}` };
  }
}

/**
 * Extracts SignerInfo signature octets from a CMS ContentInfo DER buffer.
 */
function extractCmsSignatureOctets(cmsDerBuffer) {
  const contentInfo = forge.asn1.fromDer(cmsDerBuffer.toString('binary'));
  const p7 = forge.pkcs7.messageFromAsn1(contentInfo);
  if (!p7.rawCapture?.signature) {
    throw new Error('CMS SignerInfo signature bytes missing.');
  }
  return Buffer.from(p7.rawCapture.signature, 'binary');
}

/**
 * Attaches id-aa-timeStampToken as SignerInfo.unsignedAttrs ([1] IMPLICIT SET) in a CMS DER buffer.
 */
function attachTimestampTokenToCms(cmsDerBuffer, tsTokenDer) {
  const contentInfo = forge.asn1.fromDer(cmsDerBuffer.toString('binary'));
  const signedData = contentInfo.value[1].value[0];
  const signerInfosSet = signedData.value[signedData.value.length - 1];
  const signerInfo = signerInfosSet.value[0];

  const tsTokenAsn1 = forge.asn1.fromDer(tsTokenDer.toString('binary'));
  const tsAttr = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer(OID_TIME_STAMP_TOKEN).getBytes()),
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [tsTokenAsn1]),
  ]);

  let unsignedAttrsNode = signerInfo.value.find(
    (n) => n.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && n.type === 1
  );
  if (!unsignedAttrsNode) {
    unsignedAttrsNode = forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 1, true, [tsAttr]);
    signerInfo.value.push(unsignedAttrsNode);
  } else {
    unsignedAttrsNode.value.push(tsAttr);
  }

  return Buffer.from(forge.asn1.toDer(contentInfo).getBytes(), 'binary');
}

/**
 * Requests an RFC 3161 timestamp from TSA_URL and attaches it to an existing CMS DER buffer.
 */
async function attachRfc3161TimestampIfConfigured(cmsDerBuffer) {
  const tsaUrl = process.env.TSA_URL ? String(process.env.TSA_URL).trim() : '';
  if (!tsaUrl) return { cmsDer: cmsDerBuffer, timestampAttached: false, genTime: null };

  const sigOctets = extractCmsSignatureOctets(cmsDerBuffer);
  const { requestDer, expectedDigestHex, expectedNonceHex } = buildTimeStampRequestDer(sigOctets);
  const respDer = await postTimestampQuery(tsaUrl, requestDer);
  const parsed = parseTimeStampResponse(respDer, expectedDigestHex, expectedNonceHex);
  const updatedCms = attachTimestampTokenToCms(cmsDerBuffer, parsed.tokenDer);
  return {
    cmsDer: updatedCms,
    timestampAttached: true,
    genTime: parsed.genTime,
    tsaSubjectDn: parsed.tsaSubjectDn,
  };
}

/**
 * Extracts and independently verifies any embedded id-aa-timeStampToken inside CMS SignedData.
 */
function inspectCmsTimestampToken(cmsAsn1, p7) {
  try {
    const signedData = cmsAsn1?.value?.[1]?.value?.[0];
    const signerInfosSet = signedData?.value?.[signedData.value.length - 1];
    const signerInfo = signerInfosSet?.value?.[0];
    if (!signerInfo || !Array.isArray(signerInfo.value)) {
      return { hasTrustedTimestamp: false, valid: false, timestampSource: 'SYSTEM_CLOCK' };
    }

    const unsignedAttrsNode = signerInfo.value.find(
      (n) => n.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && n.type === 1
    );
    if (!unsignedAttrsNode || !Array.isArray(unsignedAttrsNode.value)) {
      return { hasTrustedTimestamp: false, valid: false, timestampSource: 'SYSTEM_CLOCK' };
    }

    const tsAttr = unsignedAttrsNode.value.find(
      (attr) => attr.value?.[0]?.value && forge.asn1.derToOid(attr.value[0].value) === OID_TIME_STAMP_TOKEN
    );
    const tokenAsn1 = tsAttr?.value?.[1]?.value?.[0];
    if (!tokenAsn1) {
      return { hasTrustedTimestamp: false, valid: false, timestampSource: 'SYSTEM_CLOCK' };
    }

    const sigBytes = Buffer.from(p7.rawCapture?.signature || '', 'binary');
    const expectedDigestHex = crypto.createHash('sha256').update(sigBytes).digest('hex');
    const verified = verifyTimeStampTokenAsn1(tokenAsn1, expectedDigestHex, null);
    if (!verified.valid) {
      return {
        hasTrustedTimestamp: true,
        valid: false,
        timestampSource: 'RFC3161_TSA_INVALID',
        reason: verified.reason,
      };
    }

    return {
      hasTrustedTimestamp: true,
      valid: true,
      genTime: verified.genTime,
      tsaSubjectDn: verified.tsaSubjectDn,
      timestampSource: 'RFC3161_TSA',
    };
  } catch (err) {
    return {
      hasTrustedTimestamp: false,
      valid: false,
      timestampSource: 'SYSTEM_CLOCK',
      reason: err.message,
    };
  }
}

module.exports = {
  buildTimeStampRequestDer,
  parseTimeStampResponse,
  verifyTimeStampTokenAsn1,
  attachTimestampTokenToCms,
  attachRfc3161TimestampIfConfigured,
  inspectCmsTimestampToken,
};
