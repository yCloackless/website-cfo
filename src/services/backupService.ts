import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import os from 'node:os';
import { createRequire } from 'node:module';
import { isDatabaseOpen } from '../db/database';

const dynamicRequire = createRequire(process.cwd() + '/');

export interface BackupMetadata {
  id: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  type: 'manual' | 'scheduled';
  fileCount: number;
  status: 'completed' | 'failed';
}

export interface BackupStatus {
  lastBackup: BackupMetadata | null;
  nextScheduledBackup: string;
  totalBackups: number;
  storageDestination: string;
  retentionDays: number;
}

const BACKUP_DIR = path.join(process.cwd(), 'data', 'backups');
const BACKUP_INDEX_FILE = path.join(BACKUP_DIR, 'backup-index.json');
const DATA_DIR = path.join(process.cwd(), 'data');
const BACKUP_MAGIC = Buffer.from('CFOB1'); // legado — mantido para leitura de backups antigos
const BACKUP_MAGIC_V2 = Buffer.from('CFOB2'); // legado — AES-256-GCM com scrypt salt fixo
const BACKUP_MAGIC_V3 = Buffer.from('CFOB3'); // atual — AES-256-GCM + scrypt(N=32768) + HKDF-SHA512 per-backup salt + AAD
const MAX_BACKUP_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const backupMasterKeyCacheV3 = new Map<string, Buffer>();

function getBackupSecrets(): string[] {
  const secrets: string[] = [];
  const pushUnique = (val?: string) => {
    const trimmed = val?.trim();
    if (trimmed && !secrets.includes(trimmed)) secrets.push(trimmed);
  };
  pushUnique(process.env.BACKUP_ENCRYPTION_KEY);
  pushUnique(process.env.DATA_ENCRYPTION_KEY);
  pushUnique(process.env.SESSION_SECRET);
  if (secrets.length === 0) throw new Error('BACKUP_ENCRYPTION_KEY_REQUIRED');
  for (const envName of ['BACKUP_ENCRYPTION_KEY_PREVIOUS', 'DATA_ENCRYPTION_KEY_PREVIOUS'] as const) {
    const prev = process.env[envName];
    if (prev) {
      for (const item of prev.split(',')) pushUnique(item);
    }
  }
  return secrets;
}

function getBackupSecret(): string {
  return getBackupSecrets()[0];
}

// KDF legada: sha256 direto — usada APENAS para descriptografar backups CFOB1 antigos
function legacyBackupEncryptionKey(secret: string = getBackupSecret()): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

// KDF v2: scrypt com salt de contexto fixo — usada para descriptografar CFOB2
function backupEncryptionKeyV2(secret: string = getBackupSecret()): Buffer {
  return crypto.scryptSync(secret, 'cfo-backup-enc-v1', 32, { N: 16384, r: 8, p: 1 });
}

// KDF v3: scrypt (N=32768) para chave mestra + HKDF-SHA512 com salt aleatório de 32 bytes por backup
function backupEncryptionKeyV3(salt: Buffer, secret: string = getBackupSecret()): Buffer {
  let master = backupMasterKeyCacheV3.get(secret);
  if (!master) {
    master = crypto.scryptSync(secret, 'cfo-backup-master-v3', 32, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    if (backupMasterKeyCacheV3.size >= 4) backupMasterKeyCacheV3.clear();
    backupMasterKeyCacheV3.set(secret, master);
  }
  return Buffer.from(crypto.hkdfSync('sha512', master, salt, 'cfo-backup-v3', 32));
}

function encryptBackup(data: Buffer): Buffer {
  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupEncryptionKeyV3(salt), iv);
  cipher.setAAD(BACKUP_MAGIC_V3);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  // Grava CFOB3: magic(5) + salt(32) + iv(12) + authTag(16) + ciphertext
  return Buffer.concat([BACKUP_MAGIC_V3, salt, iv, cipher.getAuthTag(), encrypted]);
}

function decryptWithCandidateSecrets(decryptFn: (secret: string) => Buffer): Buffer {
  const secrets = getBackupSecrets();
  let lastError: unknown;
  for (const secret of secrets) {
    try {
      return decryptFn(secret);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('BACKUP_DECRYPT_FAILED');
}

function decryptBackup(data: Buffer, options?: { strictV3?: boolean }): Buffer {
  // Formato atual (CFOB3) — AES-256-GCM + per-backup salt + HKDF-SHA512 + AAD
  if (data.length >= BACKUP_MAGIC_V3.length + 32 + 12 + 16 && data.subarray(0, BACKUP_MAGIC_V3.length).equals(BACKUP_MAGIC_V3)) {
    const saltStart = BACKUP_MAGIC_V3.length;
    const ivStart = saltStart + 32;
    const tagStart = ivStart + 12;
    const contentStart = tagStart + 16;
    const salt = data.subarray(saltStart, ivStart);
    const iv = data.subarray(ivStart, tagStart);
    const tag = data.subarray(tagStart, contentStart);
    const ciphertext = data.subarray(contentStart);
    return decryptWithCandidateSecrets((secret) => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', backupEncryptionKeyV3(salt, secret), iv);
      decipher.setAAD(BACKUP_MAGIC_V3);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    });
  }
  // Formato legado (CFOB2) — scrypt salt fixo
  if (data.length >= BACKUP_MAGIC_V2.length + 12 + 16 && data.subarray(0, BACKUP_MAGIC_V2.length).equals(BACKUP_MAGIC_V2)) {
    if (options?.strictV3) throw new Error('LEGACY_BACKUP_FORMAT_REQUIRES_MIGRATION');
    const ivStart = BACKUP_MAGIC_V2.length;
    const tagStart = ivStart + 12;
    const contentStart = tagStart + 16;
    const iv = data.subarray(ivStart, tagStart);
    const tag = data.subarray(tagStart, contentStart);
    const ciphertext = data.subarray(contentStart);
    return decryptWithCandidateSecrets((secret) => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', backupEncryptionKeyV2(secret), iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    });
  }
  // Formato legado (CFOB1) — sha256 para compatibilidade retroativa
  if (data.length >= BACKUP_MAGIC.length + 12 + 16 && data.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    if (options?.strictV3) throw new Error('LEGACY_BACKUP_FORMAT_REQUIRES_MIGRATION');
    const ivStart = BACKUP_MAGIC.length;
    const tagStart = ivStart + 12;
    const contentStart = tagStart + 16;
    const iv = data.subarray(ivStart, tagStart);
    const tag = data.subarray(tagStart, contentStart);
    const ciphertext = data.subarray(contentStart);
    return decryptWithCandidateSecrets((secret) => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', legacyBackupEncryptionKey(secret), iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    });
  }
  throw new Error('INVALID_BACKUP_FORMAT: magic header não reconhecido ou arquivo truncado (esperado CFOB1, CFOB2 ou CFOB3)');
}

function backupPath(filename: string): string {
  if (path.basename(filename) !== filename || !/^backup_[\w.-]+\.json\.gz$/.test(filename)) throw new Error('INVALID_BACKUP_NAME');
  const target = path.resolve(BACKUP_DIR, filename);
  if (!target.startsWith(path.resolve(BACKUP_DIR) + path.sep)) throw new Error('INVALID_BACKUP_NAME');
  return target;
}

function dataPath(name: string): string {
  if (!/^(?:(?:user-backups|avatars)\/)?[\w.-]+$/.test(name) || name.includes('..') || /-(?:wal|shm)$/.test(name)) throw new Error('INVALID_BACKUP_PATH');
  const base = path.posix.basename(name);
  if (base === '.' || base === '..' || base === '__proto__' || base === 'constructor' || base === 'prototype' || name === 'backups' || name.startsWith('backups/')) {
    throw new Error('INVALID_BACKUP_PATH');
  }
  const target = path.resolve(DATA_DIR, name);
  if (!target.startsWith(path.resolve(DATA_DIR) + path.sep)) throw new Error('INVALID_BACKUP_PATH');
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error('INVALID_BACKUP_PATH');
  const parent = path.dirname(target);
  if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) throw new Error('INVALID_BACKUP_PATH');
  return target;
}

async function snapshotFile(file: string): Promise<string> {
  if (!/\.(sqlite|db)$/.test(file)) return fs.readFileSync(file).toString('base64');
  const { DatabaseSync, backup } = dynamicRequire('node:sqlite');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-sqlite-backup-'));
  const snapshot = path.join(temporary, 'snapshot.sqlite');
  const source = new DatabaseSync(file, { readOnly: true });
  try {
    await backup(source, snapshot);
    return fs.readFileSync(snapshot).toString('base64');
  } finally {
    source.close();
    if (fs.existsSync(snapshot)) fs.unlinkSync(snapshot);
    fs.rmdirSync(temporary);
  }
}

// Garantir que a pasta de backups exista
function ensureBackupDir(): void {
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  }
}

// Carrega o índice de backups
export function loadBackupIndex(): BackupMetadata[] {
  try {
    ensureBackupDir();
    if (fs.existsSync(BACKUP_INDEX_FILE)) {
      const raw = fs.readFileSync(BACKUP_INDEX_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    console.warn('[Backup] Falha ao carregar índice de backups:', err);
  }
  return [];
}

// Salva o índice de backups
function saveBackupIndex(list: BackupMetadata[]): void {
  try {
    ensureBackupDir();
    const staged = `${BACKUP_INDEX_FILE}.tmp`;
    fs.writeFileSync(staged, JSON.stringify(list, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(staged, BACKUP_INDEX_FILE);
  } catch (err) {
    console.error('[Backup] Falha ao gravar índice de backups:', err);
  }
}

export function migrateLegacyBackups(): number {
  ensureBackupDir();
  const index = loadBackupIndex();
  let migrated = 0;
  for (const filename of fs.readdirSync(BACKUP_DIR).filter((name) => /^backup_[\w.-]+\.json\.gz$/.test(name))) {
    const filePath = backupPath(filename);
    const current = fs.readFileSync(filePath);
    // Pular backups já no formato atual (CFOB3)
    if (current.subarray(0, BACKUP_MAGIC_V3.length).equals(BACKUP_MAGIC_V3)) continue;
    // CFOB1/CFOB2 (legados): descriptografar e re-criptografar com CFOB3 (scrypt + HKDF-SHA512 + AAD)
    // Backups sem magic (totalmente não criptografados): apenas criptografar
    const isLegacyEncrypted =
      current.subarray(0, BACKUP_MAGIC_V2.length).equals(BACKUP_MAGIC_V2) ||
      current.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC);
    const rawCompressed = isLegacyEncrypted
      ? decryptBackup(current)
      : (zlib.gunzipSync(current, { maxOutputLength: MAX_BACKUP_DECOMPRESSED_BYTES }), current); // valida e usa diretamente se plaintext
    const encrypted = encryptBackup(rawCompressed);
    const staged = `${filePath}.tmp`;
    fs.writeFileSync(staged, encrypted, { mode: 0o600 });
    fs.renameSync(staged, filePath);
    const sha256 = crypto.createHash('sha256').update(encrypted).digest('hex');
    fs.writeFileSync(`${filePath}.sha256`, `${sha256}  ${filename}\n`, { encoding: 'utf8', mode: 0o600 });
    const metadata = index.find((entry) => entry.filename === filename);
    if (metadata) {
      metadata.sha256 = sha256;
      metadata.sizeBytes = encrypted.length;
    }
    migrated += 1;
  }
  if (migrated) saveBackupIndex(index);
  return migrated;
}

/**
 * Cria um backup arquivado e compactado (tar/gzip simples via streams ou zip de dados em JSON estruturado)
 * Para máxima portabilidade Node puro sem dependência de executáveis do SO:
 * Empacota todos os arquivos de /data (excluindo a própria pasta /data/backups) em um único snapshot compactado gzip.
 */
export async function createFullBackup(type: 'manual' | 'scheduled' = 'manual'): Promise<BackupMetadata> {
  ensureBackupDir();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(6).toString('hex');
  const backupId = `backup_${timestamp}`;
  const filename = `${backupId}.json.gz`;
  const filePath = backupPath(filename);

  const filesToBackup = fs.readdirSync(DATA_DIR).filter((f) => {
    return f !== 'backups' && !f.endsWith('.tmp') && !/-(wal|shm)$/.test(f);
  });

  const snapshot: Record<string, any> = {
    metadata: {
      id: backupId,
      createdAt: new Date().toISOString(),
      type,
      version: '2.0.0',
      encoding: 'base64',
    },
    files: {},
  };

  for (const file of filesToBackup) {
    const fullPath = path.join(DATA_DIR, file);
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new Error('SYMLINK_NOT_ALLOWED');
      if (stat.isFile()) {
        snapshot.files[file] = await snapshotFile(fullPath);
      } else if (stat.isDirectory() && (file === 'user-backups' || file === 'avatars')) {
        const userFiles = fs.readdirSync(fullPath);
        for (const uf of userFiles) {
          const relative = `${file}/${uf}`;
          const safeTarget = dataPath(relative);
          if (fs.lstatSync(safeTarget).isFile()) {
            snapshot.files[relative] = await snapshotFile(safeTarget);
          }
        }
      }
    } catch (e) {
      throw new Error(`BACKUP_READ_FAILED: ${file}`);
    }
  }

  const rawJson = JSON.stringify(snapshot, null, 2);
  const compressed = zlib.gzipSync(Buffer.from(rawJson, 'utf-8'));
  const encrypted = encryptBackup(compressed);

  // Calcula Hash SHA-256
  const sha256 = crypto.createHash('sha256').update(encrypted).digest('hex');

  // Grava arquivo de backup compactado
  fs.writeFileSync(filePath, encrypted, { mode: 0o600 });

  // Grava arquivo com o checksum SHA-256 independente para auditoria
  fs.writeFileSync(`${filePath}.sha256`, `${sha256}  ${filename}\n`, { encoding: 'utf-8', mode: 0o600 });

  const meta: BackupMetadata = {
    id: backupId,
    filename,
    sizeBytes: encrypted.length,
    sha256,
    createdAt: new Date().toISOString(),
    type,
    fileCount: Object.keys(snapshot.files).length,
    status: 'completed',
  };

  const index = loadBackupIndex();
  index.unshift(meta);

  // Aplica política de retenção (30 dias / 30 backups)
  applyRetentionPolicy(index);
  saveBackupIndex(index);

  console.info(`[Backup] ✅ Backup ${filename} criado com sucesso (${(compressed.length / 1024).toFixed(1)} KB, SHA256: ${sha256.slice(0, 12)}...)`);
  return meta;
}

/**
 * Valida a integridade de um arquivo de backup calculando seu SHA-256
 */
export function verifyBackupIntegrity(filename: string): { valid: boolean; calculatedSha256: string; expectedSha256?: string } {
  ensureBackupDir();
  const filePath = backupPath(filename);
  if (!fs.existsSync(filePath)) {
    return { valid: false, calculatedSha256: '' };
  }

  const fileData = fs.readFileSync(filePath);
  const calculatedSha256 = crypto.createHash('sha256').update(fileData).digest('hex');

  const index = loadBackupIndex();
  const entry = index.find((b) => b.filename === filename);
  const expectedSha256 = entry?.sha256;

  const expectedBuf = expectedSha256 ? Buffer.from(expectedSha256, 'utf8') : null;
  const calculatedBuf = Buffer.from(calculatedSha256, 'utf8');
  const hashMatches = Boolean(
    expectedBuf &&
    expectedBuf.length === calculatedBuf.length &&
    crypto.timingSafeEqual(expectedBuf, calculatedBuf)
  );

  return {
    valid: hashMatches,
    calculatedSha256,
    expectedSha256,
  };
}

/**
 * Restaura com segurança um backup prévio
 */
export async function restoreBackup(filename: string): Promise<{ success: boolean; message: string }> {
  // Replacing files under live SQLite connections is unsafe. Restore is an offline operation.
  if (isDatabaseOpen()) throw Object.assign(new Error('RESTORE_REQUIRES_OFFLINE_MAINTENANCE'), { status: 409 });
  ensureBackupDir();
  const filePath = backupPath(filename);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Arquivo de backup ${filename} não foi encontrado.`);
  }

  // 1. Validação de integridade
  const check = verifyBackupIntegrity(filename);
  if (!check.valid) {
    throw new Error(`Integridade comprometida: SHA-256 do arquivo difere do índice registrado.`);
  }

  // 2. Descompressão e validação do JSON
  const compressed = decryptBackup(fs.readFileSync(filePath), { strictV3: true });
  const decompressed = zlib.gunzipSync(compressed, { maxOutputLength: MAX_BACKUP_DECOMPRESSED_BYTES }).toString('utf-8');
  const snapshot = JSON.parse(decompressed);

  if (!snapshot.files || typeof snapshot.files !== 'object' || Array.isArray(snapshot.files) || snapshot.metadata?.version !== '2.0.0' || snapshot.metadata?.encoding !== 'base64') {
    throw new Error(`Estrutura de dados corrompida dentro do backup.`);
  }

  // Validate every path and payload before touching destination files. Legacy text snapshots
  // cannot safely recover SQLite and must be handled separately by an operator.
  const files = Object.entries(snapshot.files).map(([name, value]) => {
    const target = dataPath(name);
    if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error('INVALID_BACKUP_PAYLOAD');
    const content = Buffer.from(value, 'base64');
    return { target, content };
  });

  // 3. Backup de segurança antes do restore (Salvaguarda de contingência)
  await createFullBackup('manual');

  // 4. Restauração dos arquivos
  for (const { target, content } of files) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    // No connection may be open; remove stale SQLite sidecars before replacing its main file.
    if (/\.(sqlite|db)$/.test(target)) {
      for (const suffix of ['-wal', '-shm']) if (fs.existsSync(target + suffix)) fs.unlinkSync(target + suffix);
    }
    const staged = target + '.tmp';
    fs.writeFileSync(staged, content, { mode: 0o600 });
    fs.renameSync(staged, target);
  }

  console.info(`[Backup] 🔄 Restauração do backup ${filename} concluída com sucesso!`);
  return { success: true, message: `Backup ${filename} restaurado com sucesso.` };
}

/**
 * Aplica política de retenção de 30 dias para backups diários
 */
function applyRetentionPolicy(list: BackupMetadata[]): void {
  const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;

  const toKeep: BackupMetadata[] = [];
  const toDelete: BackupMetadata[] = [];

  for (const item of list) {
    const time = new Date(item.createdAt).getTime();
    // Mantém backups criados nos últimos 30 dias ou os 5 mais recentes como segurança
    if (time > thirtyDaysAgo || toKeep.length < 5) {
      toKeep.push(item);
    } else {
      toDelete.push(item);
    }
  }

  for (const del of toDelete) {
    try {
      const p = backupPath(del.filename);
      if (fs.existsSync(p)) fs.unlinkSync(p);
      if (fs.existsSync(`${p}.sha256`)) fs.unlinkSync(`${p}.sha256`);
      console.info(`[Backup] 🗑️ Backup antigo removido pela política de retenção: ${del.filename}`);
    } catch {}
  }

  list.length = 0;
  list.push(...toKeep);
}

/**
 * Status consolidado do subsistema de backup
 */
export function getBackupStatus(): BackupStatus {
  const index = loadBackupIndex();
  const last = index.length > 0 ? index[0] : null;

  // Próximo agendado (Próximas 03:00 da manhã)
  const next = new Date();
  next.setDate(next.getDate() + 1);
  next.setHours(3, 0, 0, 0);

  const destination = 'Local (/app/data/backups); cópia externa deve ser configurada pelo operador';

  return {
    lastBackup: last,
    nextScheduledBackup: next.toISOString(),
    totalBackups: index.length,
    storageDestination: destination,
    retentionDays: 30,
  };
}

/**
 * Inicializa o agendamento de backup diário (03:00)
 */
let backupSchedulerTimer: NodeJS.Timeout | null = null;

export function initBackupScheduler(): void {
  if (backupSchedulerTimer) return;
  try {
    const migrated = migrateLegacyBackups();
    if (migrated) console.info(`[Backup] ${migrated} backup(s) legado(s) migrado(s) para AES-256-GCM.`);
  } catch (error) {
    console.error('[Backup] Falha ao migrar backups legados; agendamento nao iniciado:', error);
    return;
  }
  // Executa verificação a cada 1 hora se já passou das 03:00 e não houve backup no dia
  backupSchedulerTimer = setInterval(async () => {
    const now = new Date();
    if (now.getHours() === 3 && now.getMinutes() < 15) {
      const status = getBackupStatus();
      const lastDate = status.lastBackup ? new Date(status.lastBackup.createdAt).toDateString() : '';
      if (lastDate !== now.toDateString()) {
        console.info('[Backup Scheduler] ⏰ Disparando backup automático diário agendado...');
        try {
          await createFullBackup('scheduled');
        } catch (e) {
          console.error('[Backup Scheduler] Erro ao criar backup diário agendado:', e);
        }
      }
    }
  }, 15 * 60 * 1000);
  backupSchedulerTimer.unref?.();
}

export function stopBackupScheduler(): void {
  if (backupSchedulerTimer) clearInterval(backupSchedulerTimer);
  backupSchedulerTimer = null;
}
