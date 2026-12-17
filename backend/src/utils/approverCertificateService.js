const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const forge = require('node-forge');
const { pool } = require('../config/db');
const { recordAudit } = require('./auditLog');

const KEY_SALT = 'das_approver_p12_salt_v1';
const DAS_ROOT_CA_NAME = 'DAS_ORG_ROOT_CA';
const DAS_ROOT_CA_FILE_PATH = path.resolve(path.join(__dirname, '..', '..', 'storage', 'das-root-ca.crt'));

function ensureRootCaCrtFileOnDisk(certPem) {
  try {
    if (!certPem || typeof certPem !== 'string') return;
    if (!fs.existsSync(DAS_ROOT_CA_FILE_PATH)) {
      const dir = path.dirname(DAS_ROOT_CA_FILE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(DAS_ROOT_CA_FILE_PATH, certPem, 'utf8');
      console.log(`[approverCert] Persisted Root CA certificate to ${DAS_ROOT_CA_FILE_PATH}`);
    }
  } catch (err) {
    console.warn(`[approverCert] Could not write Root CA file ${DAS_ROOT_CA_FILE_PATH}:`, err.message);
  }
}

function verifyCertAgainstRootCaFile(signerCert, rootCaPath = DAS_ROOT_CA_FILE_PATH) {
  if (!signerCert) {
    return { chainOk: false, rootCaPath, reason: 'Missing signer certificate.' };
  }
  if (!fs.existsSync(rootCaPath)) {
    return { chainOk: false, rootCaPath, reason: `Root CA file not found at ${rootCaPath}` };
  }
  try {
    const pem = fs.readFileSync(rootCaPath, 'utf8');
    const rootCert = forge.pki.certificateFromPem(pem);
    const bc = rootCert.getExtension ? rootCert.getExtension('basicConstraints') : null;
    const ku = rootCert.getExtension ? rootCert.getExtension('keyUsage') : null;
    if (!bc?.cA || (ku && !ku.keyCertSign)) {
      return { chainOk: false, rootCaPath, reason: 'Root CA file does not have CA basicConstraints / keyCertSign.' };
    }
    if (!rootCert.verify(rootCert)) {
      return { chainOk: false, rootCaPath, reason: 'Root CA file failed self-signature verification.' };
    }
    const chainOk = Boolean(rootCert.verify(signerCert));
    const rootFp = getCertDerSha256(rootCert);
    return {
      chainOk,
      rootCaPath,
      rootSerialNumber: rootCert.serialNumber,
      rootSubjectDn: formatSubjectDn(rootCert),
      rootFingerprintSha256: rootFp,
      reason: chainOk ? 'Chain verified against DAS Root CA file.' : 'Signer certificate is not signed by the installed DAS Root CA file.',
    };
  } catch (err) {
    return { chainOk: false, rootCaPath, reason: `Root CA file check failed: ${err.message}` };
  }
}

function deriveAesKey(rawSecret) {
  return crypto.scryptSync(rawSecret, KEY_SALT, 32);
}

/**
 * Resolves the required persistent AES-256-GCM encryption secret for CA & Approver private keys.
 * Fails closed when missing or weak — never uses a hardcoded fallback key.
 */
function getActiveEncryptionKey() {
  const rawKey = process.env.APPROVER_KEY_ENC_KEY || process.env.EXTERNAL_DB_ENC_KEY;
  if (!rawKey || String(rawKey).trim().length < 16) {
    throw new Error(
      'Missing or weak certificate encryption key: configure APPROVER_KEY_ENC_KEY (or EXTERNAL_DB_ENC_KEY) with at least 16 characters.'
    );
  }
  return deriveAesKey(String(rawKey));
}

// Cache active Root CA briefly in-memory (invalidated if expired)
let cachedRootCa = null;

/**
 * Encrypt sensitive PKCS#12 / passphrase payload using AES-256-GCM
 */
function encryptData(plainText) {
  const key = getActiveEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(plainText, 'utf8')), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
  };
}

/**
 * Decrypt AES-256-GCM payload (supports controlled migration via LEGACY_APPROVER_KEY_ENC_KEY if explicitly set).
 */
function decryptData(ciphertextB64, ivB64, authTagB64) {
  const activeKey = getActiveEncryptionKey();
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', activeKey, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(authTagB64, 'base64'));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(ciphertextB64, 'base64')), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (primaryErr) {
    const legacyRaw = process.env.LEGACY_APPROVER_KEY_ENC_KEY;
    if (legacyRaw && String(legacyRaw).trim().length >= 16) {
      const legacyKey = deriveAesKey(String(legacyRaw));
      const legacyDecipher = crypto.createDecipheriv('aes-256-gcm', legacyKey, Buffer.from(ivB64, 'base64'));
      legacyDecipher.setAuthTag(Buffer.from(authTagB64, 'base64'));
      const decrypted = Buffer.concat([legacyDecipher.update(Buffer.from(ciphertextB64, 'base64')), legacyDecipher.final()]);
      return decrypted.toString('utf8');
    }
    throw primaryErr;
  }
}

/**
 * Generate a strictly positive, even-length ASN.1 serial number hex string.
 * Starting with '01' prevents high-bit negative sign issues in DER INTEGER encoding.
 */
function generatePositiveSerialHex() {
  return `01${crypto.randomBytes(9).toString('hex')}`;
}

function formatSubjectDn(cert) {
  return cert.subject.attributes.map(a => `${a.shortName || a.name || a.type}=${a.value}`).join(', ');
}

function formatIssuerDn(cert) {
  return cert.issuer.attributes.map(a => `${a.shortName || a.name || a.type}=${a.value}`).join(', ');
}

function getCertDerSha256(cert) {
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes();
  return crypto.createHash('sha256').update(Buffer.from(der, 'binary')).digest('hex');
}

/**
 * Creates or retrieves the persistent DAS Organizational Root CA.
 * This provides a real 2-tier X.509 PKI hierarchy:
 *   DAS Organizational Root CA (self-signed, cA: true, keyCertSign: true)
 *     └── Individual Approver Certificate (cA: false, digitalSignature + nonRepudiation)
 */
async function getOrCreateDasRootCa() {
  const now = new Date();
  if (cachedRootCa && new Date(cachedRootCa.validTo) > now) {
    return cachedRootCa;
  }

  try {
    const [rows] = await pool.query(
      'SELECT * FROM das_certificate_authorities WHERE ca_name = $1 AND is_active = 1 LIMIT 1',
      [DAS_ROOT_CA_NAME]
    );

    if (rows.length > 0) {
      const caRow = rows[0];
      if (new Date(caRow.valid_to) <= now) {
        throw new Error(
          `Existing active DAS Root CA (serial ${caRow.serial_number}) expired at ${caRow.valid_to}. Manual CA renewal is required; refusing to silently replace trusted Root CA.`
        );
      }
      try {
        const decryptedPayload = decryptData(caRow.encrypted_p12, caRow.p12_iv, caRow.p12_auth_tag);
        const { p12Base64, passphrase } = JSON.parse(decryptedPayload);
        const p12Buffer = Buffer.from(p12Base64, 'base64');
        const p12Asn1 = forge.asn1.fromDer(p12Buffer.toString('binary'));
        const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, passphrase);

        const certBag = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag]?.[0];
        const keyBag = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]?.[0];

        if (!certBag?.cert || !keyBag?.key || !certBag.cert.verify(certBag.cert)) {
          throw new Error('Stored Root CA PKCS#12 payload failed cryptographic self-verification.');
        }

        ensureRootCaCrtFileOnDisk(caRow.certificate_pem);

        cachedRootCa = {
          id: caRow.id,
          caName: caRow.ca_name,
          cert: certBag.cert,
          privateKey: keyBag.key,
          certPem: caRow.certificate_pem,
          serialNumber: caRow.serial_number,
          subjectDn: caRow.subject_dn,
          fingerprintSha256: caRow.fingerprint_sha256,
          validFrom: caRow.valid_from,
          validTo: caRow.valid_to,
          p12Buffer,
          passphrase,
        };
        return cachedRootCa;
      } catch (err) {
        throw new Error(
          `Existing DAS Root CA (serial ${caRow.serial_number}) is unreadable or failed verification (${err.message}). Refusing to regenerate a new Root CA so existing Windows/Adobe trust is preserved.`
        );
      }
    }
  } catch (dbCheckErr) {
    if (String(dbCheckErr.message || '').includes('Existing DAS Root CA') || String(dbCheckErr.message || '').includes('Existing active DAS Root CA')) {
      throw dbCheckErr;
    }
    console.warn('[approverCert] Root CA DB lookup warning:', dbCheckErr.message);
  }

  // Generate fresh DAS Organizational Root CA (RSA 2048-bit, 10 years validity)
  const caKeypair = forge.pki.rsa.generateKeyPair({ bits: 2048, workers: -1 });
  const caCert = forge.pki.createCertificate();
  caCert.publicKey = caKeypair.publicKey;
  caCert.serialNumber = generatePositiveSerialHex();

  const validFrom = new Date(Date.now() - 5 * 60 * 1000); // -5m clock skew tolerance
  const validTo = new Date();
  validTo.setFullYear(validTo.getFullYear() + 10);
  caCert.validity.notBefore = validFrom;
  caCert.validity.notAfter = validTo;

  const caDnAttributes = [
    { shortName: 'CN', value: 'DAS Document Certification Authority', valueTagClass: forge.asn1.Type.UTF8 },
    { shortName: 'O', value: 'Document Automation System (DAS)', valueTagClass: forge.asn1.Type.UTF8 },
    { shortName: 'OU', value: 'Organizational Certificate Authority', valueTagClass: forge.asn1.Type.UTF8 },
  ];

  // Self-signed Root CA: Subject === Issuer identically
  caCert.setSubject(caDnAttributes);
  caCert.setIssuer(caDnAttributes);

  caCert.setExtensions([
    {
      name: 'basicConstraints',
      cA: true,
      pathLenConstraint: 0,
      critical: true,
    },
    {
      name: 'keyUsage',
      keyCertSign: true,
      cRLSign: true,
      digitalSignature: true,
      critical: true,
    },
    {
      name: 'subjectKeyIdentifier',
    },
  ]);

  caCert.sign(caKeypair.privateKey, forge.md.sha256.create());

  if (!caCert.verify(caCert)) {
    throw new Error('Generated DAS Root CA failed cryptographic self-verification.');
  }

  const caCertPem = forge.pki.certificateToPem(caCert);
  const caFingerprint = getCertDerSha256(caCert);
  const caSubjectDn = formatSubjectDn(caCert);

  const p12Passphrase = crypto.randomBytes(24).toString('hex');
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(caKeypair.privateKey, [caCert], p12Passphrase, { algorithm: '3des' });
  const p12Der = forge.asn1.toDer(p12Asn1).getBytes();
  const p12Buffer = Buffer.from(p12Der, 'binary');
  const encrypted = encryptData(JSON.stringify({ p12Base64: p12Buffer.toString('base64'), passphrase: p12Passphrase }));

  const [res] = await pool.query(
    `INSERT INTO das_certificate_authorities (
       ca_name, certificate_pem, encrypted_p12, p12_salt, p12_iv, p12_auth_tag,
       serial_number, subject_dn, fingerprint_sha256, valid_from, valid_to, is_active, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT (ca_name) DO UPDATE SET
       certificate_pem = EXCLUDED.certificate_pem,
       encrypted_p12 = EXCLUDED.encrypted_p12,
       p12_salt = EXCLUDED.p12_salt,
       p12_iv = EXCLUDED.p12_iv,
       p12_auth_tag = EXCLUDED.p12_auth_tag,
       serial_number = EXCLUDED.serial_number,
       subject_dn = EXCLUDED.subject_dn,
       fingerprint_sha256 = EXCLUDED.fingerprint_sha256,
       valid_from = EXCLUDED.valid_from,
       valid_to = EXCLUDED.valid_to,
       is_active = 1,
       updated_at = CURRENT_TIMESTAMP
     RETURNING id`,
    [
      DAS_ROOT_CA_NAME,
      caCertPem,
      encrypted.ciphertext,
      KEY_SALT,
      encrypted.iv,
      encrypted.authTag,
      caCert.serialNumber,
      caSubjectDn,
      caFingerprint,
      validFrom,
      validTo,
    ]
  );

  ensureRootCaCrtFileOnDisk(caCertPem);

  cachedRootCa = {
    id: res[0]?.id || res.insertId,
    caName: DAS_ROOT_CA_NAME,
    cert: caCert,
    privateKey: caKeypair.privateKey,
    certPem: caCertPem,
    serialNumber: caCert.serialNumber,
    subjectDn: caSubjectDn,
    fingerprintSha256: caFingerprint,
    validFrom,
    validTo,
    p12Buffer,
    passphrase: p12Passphrase,
  };

  console.log(`[approverCert] ✓ Initialized DAS Organizational Root CA (Serial: ${caCert.serialNumber}, SHA-256: ${caFingerprint.slice(0, 16)}...)`);
  return cachedRootCa;
}

/**
 * Returns public certificate & trust store distribution info for the DAS Root CA.
 * Never exposes private keys or encrypted PKCS#12 data.
 */
async function getPublicRootCaInfo() {
  const ca = await getOrCreateDasRootCa();
  return {
    caName: ca.caName,
    subjectDn: ca.subjectDn,
    serialNumber: ca.serialNumber,
    fingerprintSha256: ca.fingerprintSha256,
    validFrom: ca.validFrom,
    validTo: ca.validTo,
    certificatePem: ca.certPem,
    isPubliclyTrusted: false,
    trustModel: 'PRIVATE_ORGANIZATIONAL_CA',
    trustGuidance:
      'DAS signs documents using an internal private organizational Certification Authority (DAS Document Certification Authority). ' +
      'To display full chain trust in Adobe Acrobat Reader or OS trust stores, download this Root CA certificate and add it to Trusted Certificates (Adobe Preferences -> Signatures -> Identities & Trusted Certificates).',
  };
}

/**
 * Checks whether a decoded P12/certificate matches our genuine CA-signed RFC 5280 standards.
 */
function isLegacyOrBrokenCert(leafCert, allCertsInP12, rootCa) {
  if (!leafCert || !allCertsInP12 || allCertsInP12.length < 2) return true;
  try {
    // 1. Must cryptographically verify against the DAS Root CA
    if (!rootCa.cert.verify(leafCert)) return true;

    // 2. emailAddress attribute (if present) MUST NOT be PrintableString containing '@'
    const emailAttr = leafCert.subject.attributes.find(a => a.type === '1.2.840.113549.1.9.1' || a.name === 'emailAddress');
    if (emailAttr && emailAttr.valueTagClass === forge.asn1.Type.PRINTABLESTRING && String(emailAttr.value).includes('@')) {
      return true;
    }

    // 3. Reject certs carrying bogus timeStamping EKU on an end-entity approver cert
    const eku = leafCert.extensions.find(e => e.name === 'extKeyUsage');
    if (eku && eku.timeStamping) return true;

    return false;
  } catch {
    return true;
  }
}

/**
 * Generate an authentic X.509 v3 digital certificate (signed by the DAS Organizational Root CA)
 * and distinct RSA 2048-bit keypair for an individual Approver.
 * Bundles [approverCert, rootCaCert] into PKCS#12, encrypts at rest with AES-256-GCM, and stores in DB.
 */
async function generateApproverCertificate(approver) {
  const { id: approverId, full_name, email } = approver;
  const commonName = full_name || `Approver ${approverId}`;
  const approverEmail = email || `approver${approverId}@das.local`;

  // 1. Ensure DAS Organizational Root CA exists
  const rootCa = await getOrCreateDasRootCa();

  // 2. Generate distinct RSA 2048-bit keypair for this individual approver
  const keypair = forge.pki.rsa.generateKeyPair({ bits: 2048, workers: -1 });
  const serialNumberHex = generatePositiveSerialHex();

  // 3. Create X.509 v3 End-Entity Certificate
  const cert = forge.pki.createCertificate();
  cert.publicKey = keypair.publicKey;
  cert.serialNumber = serialNumberHex;

  const validFrom = new Date(Date.now() - 5 * 60 * 1000);
  const validTo = new Date();
  validTo.setFullYear(validTo.getFullYear() + 2);
  cert.validity.notBefore = validFrom;
  cert.validity.notAfter = validTo;

  const subjectAttributes = [
    { shortName: 'CN', value: commonName, valueTagClass: forge.asn1.Type.UTF8 },
    { shortName: 'O', value: 'Document Automation System (DAS)', valueTagClass: forge.asn1.Type.UTF8 },
    { shortName: 'OU', value: 'Authorized Document Approvals', valueTagClass: forge.asn1.Type.UTF8 },
    { name: 'emailAddress', value: approverEmail, valueTagClass: forge.asn1.Type.IA5STRING },
  ];

  cert.setSubject(subjectAttributes);
  // Copy exact issuer attributes from Root CA Subject so DER DNs match byte-for-byte
  cert.setIssuer(rootCa.cert.subject.attributes.map(a => ({ ...a })));

  const crlBaseUrl = process.env.API_BASE_URL ? String(process.env.API_BASE_URL).replace(/\/+$/, '') : '';
  const extensions = [
    {
      name: 'basicConstraints',
      cA: false,
      critical: true,
    },
    {
      name: 'keyUsage',
      keyCertSign: false,
      digitalSignature: true,
      nonRepudiation: true,
      critical: true,
    },
    {
      name: 'extKeyUsage',
      emailProtection: true,
      '1.3.6.1.5.5.7.3.36': true,    // id-kp-documentSigning (RFC 9336)
      '1.2.840.113583.1.1.5': true,  // Adobe Authentic Documents Trust
    },
    {
      name: 'subjectAltName',
      altNames: approverEmail ? [{ type: 1, value: approverEmail }] : [],
    },
    {
      name: 'subjectKeyIdentifier',
    },
    {
      name: 'authorityKeyIdentifier',
      keyIdentifier: rootCa.cert.generateSubjectKeyIdentifier().getBytes(),
      authorityCertIssuer: rootCa.cert.subject,
      serialNumber: rootCa.cert.serialNumber,
    },
  ];
  if (crlBaseUrl) {
    extensions.push({
      name: 'cRLDistributionPoints',
      altNames: [{ type: 6, value: `${crlBaseUrl}/public/crl` }],
    });
  }
  cert.setExtensions(extensions);

  // 4. Sign with DAS Organizational Root CA's private key (NOT self-signed!)
  cert.sign(rootCa.privateKey, forge.md.sha256.create());

  if (!rootCa.cert.verify(cert)) {
    throw new Error(`Certificate verification against DAS Root CA failed for approver #${approverId}.`);
  }

  // 5. Convert certificate to PEM & compute SHA-256 fingerprint
  const certPem = forge.pki.certificateToPem(cert);
  const certFingerprint = getCertDerSha256(cert);

  // 6. Create PKCS#12 bundle containing private key + [leafCert, rootCaCert] full chain
  const p12Passphrase = crypto.randomBytes(24).toString('hex');
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(
    keypair.privateKey,
    [cert, rootCa.cert],
    p12Passphrase,
    { algorithm: '3des' }
  );
  const p12Der = forge.asn1.toDer(p12Asn1).getBytes();
  const p12Buffer = Buffer.from(p12Der, 'binary');
  const p12Base64 = p12Buffer.toString('base64');

  // 7. Encrypt PKCS#12 bundle & passphrase at rest with AES-256-GCM
  const encrypted = encryptData(JSON.stringify({ p12Base64, passphrase: p12Passphrase }));

  const subjectDn = formatSubjectDn(cert);
  const issuerDn = formatIssuerDn(cert);

  // 8. Store in approver_certificates table (upsert)
  await pool.query(
    `INSERT INTO approver_certificates (
       approver_id, ca_id, certificate_pem, encrypted_p12, p12_salt, p12_iv, p12_auth_tag,
       serial_number, subject_dn, issuer_dn, issuer_fingerprint_sha256, valid_from, valid_to, fingerprint_sha256,
       is_revoked, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT (approver_id) DO UPDATE SET
       ca_id = EXCLUDED.ca_id,
       certificate_pem = EXCLUDED.certificate_pem,
       encrypted_p12 = EXCLUDED.encrypted_p12,
       p12_salt = EXCLUDED.p12_salt,
       p12_iv = EXCLUDED.p12_iv,
       p12_auth_tag = EXCLUDED.p12_auth_tag,
       serial_number = EXCLUDED.serial_number,
       subject_dn = EXCLUDED.subject_dn,
       issuer_dn = EXCLUDED.issuer_dn,
       issuer_fingerprint_sha256 = EXCLUDED.issuer_fingerprint_sha256,
       valid_from = EXCLUDED.valid_from,
       valid_to = EXCLUDED.valid_to,
       fingerprint_sha256 = EXCLUDED.fingerprint_sha256,
       is_revoked = 0,
       revoked_at = NULL,
       revocation_reason = NULL,
       updated_at = CURRENT_TIMESTAMP`,
    [
      approverId,
      rootCa.id || null,
      certPem,
      encrypted.ciphertext,
      KEY_SALT,
      encrypted.iv,
      encrypted.authTag,
      serialNumberHex,
      subjectDn,
      issuerDn,
      rootCa.fingerprintSha256,
      validFrom,
      validTo,
      certFingerprint,
    ]
  );

  recordAudit({
    userId: approverId,
    action: 'CERTIFICATE_ISSUED',
    details: { serialNumber: serialNumberHex, issuerDn, subjectDn, caId: rootCa.id },
  }).catch(() => {});

  return {
    approverId,
    caId: rootCa.id,
    certPem,
    rootCaCertPem: rootCa.certPem,
    rootCaFingerprint: rootCa.fingerprintSha256,
    serialNumber: serialNumberHex,
    subjectDn,
    issuerDn,
    validFrom,
    validTo,
    fingerprintSha256: certFingerprint,
    p12Buffer,
    passphrase: p12Passphrase,
  };
}

/**
 * Get active certificate and decrypted PKCS#12 bundle for an approver.
 * Automatically upgrades any legacy/invalidly chained certificates cleanly.
 */
async function getOrCreateApproverCertificate(approver) {
  const rootCa = await getOrCreateDasRootCa();

  const [rows] = await pool.query(
    `SELECT * FROM approver_certificates WHERE approver_id = $1`,
    [approver.id]
  );

  if (rows.length > 0) {
    const certRow = rows[0];
    if (Number(certRow.is_revoked) === 1) {
      throw new Error(
        `Approver signing certificate (serial ${certRow.serial_number}) is revoked: ${certRow.revocation_reason || 'Revoked by administrator'}.`
      );
    }
    const now = new Date();
    const validTo = new Date(certRow.valid_to);

    if (Number(certRow.is_revoked) === 0 && validTo > now) {
      try {
        const decryptedPayload = decryptData(certRow.encrypted_p12, certRow.p12_iv, certRow.p12_auth_tag);
        const { p12Base64, passphrase } = JSON.parse(decryptedPayload);
        const p12Buffer = Buffer.from(p12Base64, 'base64');

        // Verify the stored PKCS#12 actually holds a valid Root CA-signed leaf cert
        const p12Asn1 = forge.asn1.fromDer(p12Buffer.toString('binary'));
        const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, passphrase);
        const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
        const allCerts = certBags.map(b => b.cert).filter(Boolean);
        const leafCert = forge.pki.certificateFromPem(certRow.certificate_pem);

        if (!isLegacyOrBrokenCert(leafCert, allCerts, rootCa)) {
          return {
            approverId: approver.id,
            caId: rootCa.id,
            certPem: certRow.certificate_pem,
            rootCaCertPem: rootCa.certPem,
            rootCaFingerprint: rootCa.fingerprintSha256,
            serialNumber: certRow.serial_number,
            subjectDn: certRow.subject_dn,
            issuerDn: certRow.issuer_dn,
            validFrom: certRow.valid_from,
            validTo: certRow.valid_to,
            fingerprintSha256: certRow.fingerprint_sha256,
            isRevoked: certRow.is_revoked,
            p12Buffer,
            passphrase,
          };
        }

        console.log(`[approverCert] Rotating legacy/broken certificate for approver #${approver.id} to valid DAS Root CA chain...`);
      } catch (decryptErr) {
        console.warn(`[approverCert] Inspection/decryption failed for approver ${approver.id}, regenerating:`, decryptErr.message);
      }
    }
  }

  return generateApproverCertificate(approver);
}

/**
 * Cryptographically verifies a signer certificate and its embedded CA chain against
 * both the embedded CA certificates and DAS's active Organizational Root CA.
 * Accurately distinguishes mathematical cert validity vs organizational trust vs public trust.
 */
async function validateCertificateChain(signerCert, embeddedCerts = []) {
  let rootCa = null;
  try {
    rootCa = await getOrCreateDasRootCa();
  } catch {
    // offline fallback: validate against embedded chain only
  }

  const normalizeDn = (attrs) =>
    (attrs || []).map(a => `${a.shortName || a.name || a.type}=${a.value}`).join(', ');
  const canonicalOidDn = (attrs) =>
    (attrs || []).map(a => `${a.type || a.shortName || a.name || ''}=${String(a.value ?? '').trim()}`).join('|');

  const signerSubject = normalizeDn(signerCert.subject?.attributes);
  const signerIssuer = normalizeDn(signerCert.issuer?.attributes);
  const signerIssuerOid = canonicalOidDn(signerCert.issuer?.attributes);
  const isSelfSigned = signerSubject === signerIssuer;

  let certificateSignatureValid = false;
  let chainVerifiedAgainstBundledCa = false;
  let issuedByDasRootCa = false;
  let caSubjectDn = null;
  let caFingerprintSha256 = null;

  // 1. Check against active DAS Root CA (if available) using strict OID DN + CA constraints
  if (rootCa && rootCa.cert) {
    caSubjectDn = rootCa.subjectDn;
    caFingerprintSha256 = rootCa.fingerprintSha256;
    const rootSubjOid = canonicalOidDn(rootCa.cert.subject?.attributes);
    const rootBc = rootCa.cert.getExtension ? rootCa.cert.getExtension('basicConstraints') : null;
    const rootKu = rootCa.cert.getExtension ? rootCa.cert.getExtension('keyUsage') : null;
    const rootIsValidCa = Boolean(rootBc?.cA) && (!rootKu || Boolean(rootKu.keyCertSign));

    if (rootIsValidCa && (signerIssuerOid === rootSubjOid || signerIssuer === rootCa.subjectDn)) {
      try {
        if (rootCa.cert.verify(signerCert) && rootCa.cert.verify(rootCa.cert)) {
          issuedByDasRootCa = true;
          certificateSignatureValid = true;
        }
      } catch {
        issuedByDasRootCa = false;
      }
    }
  }

  // 2. Check against embedded CA certificates in CMS SignedData
  if (!certificateSignatureValid && Array.isArray(embeddedCerts) && embeddedCerts.length > 0) {
    if (isSelfSigned) {
      try {
        certificateSignatureValid = signerCert.verify(signerCert);
      } catch {
        certificateSignatureValid = false;
      }
    } else {
      for (const candidateCa of embeddedCerts) {
        if (candidateCa === signerCert) continue;
        const candidateSubj = normalizeDn(candidateCa.subject?.attributes);
        if (candidateSubj === signerIssuer) {
          try {
            const bc = candidateCa.extensions?.find(e => e.name === 'basicConstraints');
            const isCa = Boolean(bc?.cA);
            if (isCa && candidateCa.verify(signerCert) && candidateCa.verify(candidateCa)) {
              chainVerifiedAgainstBundledCa = true;
              certificateSignatureValid = true;
              if (!caSubjectDn) caSubjectDn = candidateSubj;
              if (!caFingerprintSha256) caFingerprintSha256 = getCertDerSha256(candidateCa);
              break;
            }
          } catch {
            // continue checking
          }
        }
      }
    }
  }

  // Fallback self-signed verification if not matched above
  if (!certificateSignatureValid && isSelfSigned) {
    try {
      certificateSignatureValid = signerCert.verify(signerCert);
    } catch {
      certificateSignatureValid = false;
    }
  }

  // 3. Determine clear trust classification (never claim a private CA is publicly trusted!)
  let trustStatus = 'UNTRUSTED_OR_UNKNOWN_CA';
  let trustSummary = 'Signer certificate is not trusted by DAS Organizational CA or public trust store.';
  if (issuedByDasRootCa) {
    trustStatus = 'PRIVATE_ORG_CA_TRUSTED';
    trustSummary =
      'Trusted by DAS Organizational Root CA (Private CA — not publicly trusted by default browser/Adobe AATL unless DAS Root CA is installed).';
  } else if (chainVerifiedAgainstBundledCa || (isSelfSigned && certificateSignatureValid)) {
    trustStatus = 'SELF_OR_EXTERNAL_UNVERIFIED_CA';
    trustSummary = 'Certificate chain is cryptographically self-consistent, but issuer is not a recognized DAS or public Root CA.';
  }

  return {
    certificateSignatureValid,
    issuedByDasRootCa,
    chainVerifiedAgainstBundledCa,
    isSelfSigned,
    isPubliclyTrusted: false,
    trustStatus,
    trustSummary,
    caSubjectDn,
    caFingerprintSha256,
  };
}

/**
 * Revoke an approver's digital certificate
 */
async function revokeApproverCertificate(approverId, reason = 'Certificate revoked by administrator') {
  await pool.query(
    `UPDATE approver_certificates
     SET is_revoked = 1, revoked_at = CURRENT_TIMESTAMP, revocation_reason = $1, updated_at = CURRENT_TIMESTAMP
     WHERE approver_id = $2`,
    [reason, approverId]
  );
  return { success: true, approverId, revoked: true, reason };
}

/**
 * Check if a certificate is revoked by serial number (normalized without leading zeroes/case)
 */
async function isCertificateRevoked(serialNumber) {
  const normalized = String(serialNumber || '').replace(/^0+/, '').toLowerCase();
  const [rows] = await pool.query(
    `SELECT serial_number, is_revoked, revocation_reason, revoked_at
     FROM approver_certificates
     WHERE LOWER(LTRIM(serial_number, '0')) = $1 OR serial_number = $2
     LIMIT 1`,
    [normalized, serialNumber]
  );
  if (rows.length === 0) return { revoked: false, found: false };
  return {
    revoked: Number(rows[0].is_revoked) === 1,
    found: true,
    reason: rows[0].revocation_reason,
    revokedAt: rows[0].revoked_at,
  };
}

/**
 * Generates an RFC 5280 X.509 v2 Certificate Revocation List (CRL) signed by the active DAS Root CA.
 */
async function generateSignedDasCrl() {
  const rootCa = await getOrCreateDasRootCa();
  const [revokedRows] = await pool.query(
    `SELECT serial_number, revoked_at, revocation_reason
     FROM approver_certificates
     WHERE is_revoked = 1
     ORDER BY revoked_at DESC NULLS LAST, id DESC`
  );

  const thisUpdate = new Date();
  const nextUpdate = new Date(thisUpdate.getTime() + 24 * 60 * 60 * 1000);
  const formatAsn1UtcTime = (dt) => {
    const pad = (n) => String(n).padStart(2, '0');
    return (
      String(dt.getUTCFullYear()).slice(-2) +
      pad(dt.getUTCMonth() + 1) +
      pad(dt.getUTCDate()) +
      pad(dt.getUTCHours()) +
      pad(dt.getUTCMinutes()) +
      pad(dt.getUTCSeconds()) +
      'Z'
    );
  };

  const sigAlgSeq = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer(forge.pki.oids.sha256WithRSAEncryption).getBytes()),
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ''),
  ]);

  const issuerAsn1 = forge.pki.distinguishedNameToAsn1(rootCa.cert.subject);

  const tbsChildren = [
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, String.fromCharCode(1)), // v2 (1)
    sigAlgSeq,
    issuerAsn1,
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, formatAsn1UtcTime(thisUpdate)),
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, formatAsn1UtcTime(nextUpdate)),
  ];

  if (revokedRows.length > 0) {
    const revokedSeqs = revokedRows.map((r) => {
      let cleanHex = String(r.serial_number || '01').replace(/[^0-9a-fA-F]/g, '');
      if (cleanHex.length % 2 !== 0) cleanHex = '0' + cleanHex;
      if (parseInt(cleanHex.slice(0, 2), 16) >= 0x80) cleanHex = '00' + cleanHex;
      const serialBytes = Buffer.from(cleanHex, 'hex').toString('binary');
      const revDate = r.revoked_at ? new Date(r.revoked_at) : thisUpdate;
      return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, serialBytes),
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, formatAsn1UtcTime(revDate)),
      ]);
    });
    tbsChildren.push(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, revokedSeqs));
  }

  // CRL v2 Extensions [0] EXPLICIT: AuthorityKeyIdentifier
  const skiBytes = rootCa.cert.generateSubjectKeyIdentifier().getBytes();
  const akiExt = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer(forge.pki.oids.authorityKeyIdentifier).getBytes()),
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false,
      forge.asn1.toDer(
        forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
          forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, false, skiBytes),
        ])
      ).getBytes()
    ),
  ]);
  tbsChildren.push(
    forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 0, true, [
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [akiExt]),
    ])
  );

  const tbsCertList = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, tbsChildren);
  const tbsDer = Buffer.from(forge.asn1.toDer(tbsCertList).getBytes(), 'binary');
  const rootPrivPem = forge.pki.privateKeyToPem(rootCa.privateKey);
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(tbsDer);
  const sigBytes = signer.sign(rootPrivPem);

  const crlAsn1 = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
    tbsCertList,
    sigAlgSeq,
    forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.BITSTRING, false, String.fromCharCode(0) + sigBytes.toString('binary')),
  ]);
  const crlDer = Buffer.from(forge.asn1.toDer(crlAsn1).getBytes(), 'binary');
  const crlPem = `-----BEGIN X509 CRL-----\n${crlDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END X509 CRL-----\n`;

  return {
    crlDer,
    crlPem,
    revokedCount: revokedRows.length,
    thisUpdate: thisUpdate.toISOString(),
    nextUpdate: nextUpdate.toISOString(),
  };
}

module.exports = {
  DAS_ROOT_CA_FILE_PATH,
  verifyCertAgainstRootCaFile,
  getOrCreateDasRootCa,
  getPublicRootCaInfo,
  generateApproverCertificate,
  getOrCreateApproverCertificate,
  validateCertificateChain,
  revokeApproverCertificate,
  isCertificateRevoked,
  generateSignedDasCrl,
};
