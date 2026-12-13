import crypto from 'node:crypto';

const derivedDataKeyCacheV2 = new Map<string, Buffer>();
const derivedMasterKeyCacheV3 = new Map<string, Buffer>();
const ENCRYPTED_FIELD_PREFIX = 'enc:v3:';

function getPrimarySecretsOptional(): string[] {
  const candidates: string[] = [];
  const pushUnique = (val?: string) => {
    const trimmed = val?.trim();
    if (trimmed && !candidates.includes(trimmed)) {
      candidates.push(trimmed);
    }
  };

  pushUnique(process.env.DATA_ENCRYPTION_KEY);
  pushUnique(process.env.SESSION_SECRET);

  return candidates;
}

function getCandidateSecretsOptional(): string[] {
  const candidates = getPrimarySecretsOptional();
  const previous = process.env.DATA_ENCRYPTION_KEY_PREVIOUS;
  if (previous) {
    for (const item of previous.split(',')) {
      const trimmed = item.trim();
      if (trimmed && !candidates.includes(trimmed)) {
        candidates.push(trimmed);
      }
    }
  }

  return candidates;
}

export function hasDataEncryptionKey(): boolean {
  return getPrimarySecretsOptional().length > 0;
}

function getPrimarySecret(): string {
  const primary = getPrimarySecretsOptional();
  if (primary.length === 0) {
    throw new Error('DATA_ENCRYPTION_KEY ou SESSION_SECRET e obrigatoria para persistir segredos');
  }
  return primary[0];
}

function getCandidateSecrets(): string[] {
  const candidates = getCandidateSecretsOptional();
  if (candidates.length === 0) {
    throw new Error('DATA_ENCRYPTION_KEY ou SESSION_SECRET e obrigatoria para persistir segredos');
  }
  return candidates;
}

function deriveKeyLegacy(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

function deriveKeyV2(secret: string): Buffer {
  let key = derivedDataKeyCacheV2.get(secret);
  if (!key) {
    key = crypto.scryptSync(secret, 'cfo-data-enc-v1', 32, { N: 16384, r: 8, p: 1 });
    if (derivedDataKeyCacheV2.size >= 8) {
      derivedDataKeyCacheV2.clear();
    }
    derivedDataKeyCacheV2.set(secret, key);
  }
  return Buffer.from(key);
}

function deriveMasterKeyV3(secret: string): Buffer {
  let key = derivedMasterKeyCacheV3.get(secret);
  if (!key) {
    key = crypto.scryptSync(secret, 'cfo-data-master-v3', 32, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    if (derivedMasterKeyCacheV3.size >= 8) {
      derivedMasterKeyCacheV3.clear();
    }
    derivedMasterKeyCacheV3.set(secret, key);
  }
  return Buffer.from(key);
}

function deriveRecordKeyV3(secret: string, salt: Buffer, context: string): Buffer {
  const masterKey = deriveMasterKeyV3(secret);
  return Buffer.from(crypto.hkdfSync('sha512', masterKey, salt, `cfo-json-v3:${context}`, 32));
}

function buildAadV3(context: string): Buffer {
  return Buffer.from(`v3|aes-256-gcm|${context}`, 'utf8');
}

function normalizeContext(context?: string): string {
  return String(context || 'default').slice(0, 128);
}

export function encryptStoredJson(value: unknown, context: string = 'default'): string {
  if (value === undefined) {
    throw new Error('STORED_JSON_UNDEFINED_VALUE');
  }
  const primarySecret = getPrimarySecret();
  const safeContext = normalizeContext(context);
  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const key = deriveRecordKeyV3(primarySecret, salt, safeContext);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(buildAadV3(safeContext));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return JSON.stringify({
    version: 3,
    algorithm: 'aes-256-gcm',
    kdf: 'scrypt-hkdf-sha512',
    aad: safeContext,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64'),
  });
}

export function decryptStoredJson<T>(
  raw: string,
  expectedContext?: string,
  options?: { strictV3?: boolean; allowDefaultContextFallback?: boolean; allowLegacyPlaintext?: boolean }
): { value: T; legacy: boolean } {
  const parsed = JSON.parse(raw);
  const version = parsed?.version;
  const requireStrictV3 = Boolean(options?.strictV3 || process.env.REQUIRE_STRICT_V3_CRYPTO === 'true');
  if (requireStrictV3 && version !== 3) {
    throw new Error('STORED_JSON_STRICT_V3_REQUIRED');
  }
  if (version !== 1 && version !== 2 && version !== 3) {
    if (options?.allowLegacyPlaintext === true && !requireStrictV3) {
      return { value: parsed as T, legacy: true };
    }
    throw new Error('STORED_JSON_UNENCRYPTED_PAYLOAD_REJECTED');
  }

  if (typeof parsed.iv !== 'string' || typeof parsed.tag !== 'string' || typeof parsed.data !== 'string') {
    throw new Error('Payload criptografado inválido: campos iv, tag ou data ausentes.');
  }

  const iv = Buffer.from(parsed.iv, 'base64');
  const tag = Buffer.from(parsed.tag, 'base64');
  const data = Buffer.from(parsed.data, 'base64');

  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Payload criptografado inválido: tamanho de IV ou auth tag incompatível com AES-256-GCM.');
  }

  let salt: Buffer | null = null;
  let aadContext = 'default';
  let contextMigrated = false;
  if (version === 3) {
    if (
      parsed.algorithm !== 'aes-256-gcm' ||
      (parsed.kdf !== undefined && parsed.kdf !== 'scrypt-hkdf-sha512') ||
      typeof parsed.salt !== 'string'
    ) {
      throw new Error('Payload criptografado v3 inválido: algoritmo, kdf ou salt ausente.');
    }
    salt = Buffer.from(parsed.salt, 'base64');
    if (salt.length !== 32) {
      throw new Error('Payload criptografado v3 inválido: tamanho de salt incompatível.');
    }
    aadContext = typeof parsed.aad === 'string' && parsed.aad ? parsed.aad : 'default';
    if (expectedContext) {
      const normalizedExpected = normalizeContext(expectedContext);
      if (aadContext !== normalizedExpected) {
        if (options?.allowDefaultContextFallback && aadContext === 'default') {
          contextMigrated = true;
        } else {
          throw new Error('STORED_JSON_CONTEXT_MISMATCH');
        }
      }
    }
  }

  const secrets = getCandidateSecrets();
  let lastError: unknown = null;

  for (let i = 0; i < secrets.length; i++) {
    const key = version === 3
      ? deriveRecordKeyV3(secrets[i], salt!, aadContext)
      : (version === 1 ? deriveKeyLegacy(secrets[i]) : deriveKeyV2(secrets[i]));
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      if (version === 3) {
        decipher.setAAD(buildAadV3(aadContext));
      }
      decipher.setAuthTag(tag);
      const clear = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      return { value: JSON.parse(clear) as T, legacy: version !== 3 || i > 0 || contextMigrated };
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('STORED_JSON_AUTH_FAILED');
}

/**
 * Encrypts a sensitive database text field at rest using AES-256-GCM + HKDF-SHA512 + AAD.
 * Gracefully preserves plaintext only in non-production isolated tests without an encryption key.
 */
export function encryptField(plaintext: string, context: string): string {
  if (!plaintext) return plaintext;
  if (!hasDataEncryptionKey()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('DATA_ENCRYPTION_KEY_REQUIRED_IN_PRODUCTION');
    }
    return plaintext;
  }
  return `${ENCRYPTED_FIELD_PREFIX}${encryptStoredJson(plaintext, context)}`;
}

/**
 * Decrypts a database text field encrypted with encryptField, transparently returning
 * legacy plaintext values untouched unless strictV3 / REQUIRE_STRICT_V3_CRYPTO=true is set.
 */
export function decryptField(stored: string, context: string, options?: { strictV3?: boolean }): string {
  if (!stored) return stored;
  if (!stored.startsWith(ENCRYPTED_FIELD_PREFIX)) {
    if (options?.strictV3 || process.env.REQUIRE_STRICT_V3_CRYPTO === 'true') {
      throw new Error('STORED_FIELD_STRICT_V3_REQUIRED');
    }
    return stored;
  }
  const payload = stored.slice(ENCRYPTED_FIELD_PREFIX.length);
  const { value } = decryptStoredJson<string>(payload, context, { strictV3: true });
  return typeof value === 'string' ? value : '';
}
