import fs from 'fs';
import path from 'path';

export interface AuditEntry {
  timestamp: string;
  eventType?: string;
  action?: string;
  username?: string;
  actor?: string;
  resource?: string;
  status?: string;
  ip: string;
  userAgent?: string | null;
  userId?: string | null;
  details?: Record<string, any>;
}

const AUDIT_LOG_FILE = path.join(process.cwd(), 'data', 'audit.log');
const MAX_AUDIT_LOG_BYTES = 10 * 1024 * 1024;
const AUDIT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;

function maskIpForAudit(value: unknown): string {
  const ip = String(value || '').trim().replace(/^::ffff:/, '');
  if (!ip) return '[PROTECTED]';
  if (ip.includes('.')) {
    const parts = ip.split('.');
    return parts.length === 4 ? `${parts[0]}.${parts[1]}.x.x` : '[PROTECTED]';
  }
  if (ip.includes(':')) {
    const parts = ip.split(':').filter(Boolean);
    return `${parts.slice(0, 2).join(':') || 'ipv6'}:…`;
  }
  return '[PROTECTED]';
}

function pruneExpiredAuditLogs(dir: string, nowMs = Date.now()): void {
  try {
    const entries = fs.readdirSync(dir);
    for (const name of entries) {
      if (!/^audit-.*\.log$/.test(name)) continue;
      const fullPath = path.join(dir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (nowMs - stat.mtimeMs > AUDIT_RETENTION_MS) {
          fs.unlinkSync(fullPath);
        }
      } catch {}
    }
  } catch {}
}

export function logAuditEvent(entry: Omit<AuditEntry, 'timestamp'>): void {
  try {
    const dir = path.dirname(AUDIT_LOG_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    const sanitizeMetaStr = (val: unknown, maxLen: number): string | undefined => {
      if (typeof val !== 'string') return undefined;
      return val.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, maxLen);
    };

    const eventType = sanitizeMetaStr(entry.eventType || entry.action || 'SECURITY_ALERT', 80) || 'SECURITY_ALERT';
    const username = sanitizeMetaStr(entry.username || entry.actor, 120);

    const fullEntry: AuditEntry = {
      timestamp: new Date().toISOString(),
      eventType,
      action: sanitizeMetaStr(entry.action || eventType, 80) || eventType,
      username,
      actor: sanitizeMetaStr(entry.actor, 120) || username,
      resource: sanitizeMetaStr(entry.resource, 200),
      status: sanitizeMetaStr(entry.status, 40),
      ip: maskIpForAudit(sanitizeMetaStr(entry.ip, 64)),
      userAgent: sanitizeMetaStr(entry.userAgent, 250) || null,
      userId: sanitizeMetaStr(entry.userId, 120) || null,
      details: entry.details ? { ...entry.details } : undefined,
    };

    // Sanitiza recursivamente qualquer menção acidental a senhas, tokens, segredos ou PII inline
    if (fullEntry.details) {
      const sensitiveKeys = new Set([
        'password',
        'currentpassword',
        'newpassword',
        'passwordhash',
        'token',
        'accesstoken',
        'refreshtoken',
        'resettoken',
        'sessiontoken',
        'csrftoken',
        'idtoken',
        'secret',
        'clientsecret',
        'totp',
        'code',
        'resetcode',
        'otp',
        'cookie',
        'cookies',
        'setcookie',
        'authorization',
        'totpsecret',
        'recoverycode',
        'backupcode',
        'apikey',
        'xapikey',
        'privatekey',
        'encryptionkey',
        'masterkey',
        'sessionid',
        'passphrase',
        'jwt',
        'bearer',
        'credential',
        'email',
        'phone',
        'telefone',
        'cpf',
        'rg',
      ]);
      const sensitiveKeyPattern = /(password|secret|token|cookie|authorization|apikey|privatekey|totp|recoverycode|backupcode|passphrase|sessionid|credential)/i;
      const redactString = (str: string): string => {
        const clean = str.replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 1000);
        if (/^Bearer\s+\S+/i.test(clean) || /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(clean)) {
          return '[REDACTED]';
        }
        return clean.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');
      };
      const redactRecursive = (value: unknown, depth = 0): unknown => {
        if (depth > 5) return '[TRUNCATED]';
        if (typeof value === 'string') return redactString(value);
        if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactRecursive(item, depth + 1));
        if (value && typeof value === 'object') {
          const out: Record<string, unknown> = {};
          let count = 0;
          for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            const normKey = k.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (sensitiveKeys.has(normKey) || sensitiveKeyPattern.test(normKey)) continue;
            if (++count > 50) break;
            out[k] = redactRecursive(v, depth + 1);
          }
          return out;
        }
        return value;
      };
      fullEntry.details = redactRecursive(fullEntry.details) as Record<string, any>;
    }

    const line = JSON.stringify(fullEntry) + '\n';
    if (fs.existsSync(AUDIT_LOG_FILE) && fs.statSync(AUDIT_LOG_FILE).size >= MAX_AUDIT_LOG_BYTES) {
      const rotated = path.join(dir, `audit-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
      fs.renameSync(AUDIT_LOG_FILE, rotated);
    }
    pruneExpiredAuditLogs(dir);
    fs.appendFileSync(AUDIT_LOG_FILE, line, { encoding: 'utf-8', mode: 0o600 });
  } catch (err) {
    console.error('[Audit Log] Falha ao registrar evento de auditoria:', err);
  }
}

export function readRecentAuditLogs(limit: number = 50): AuditEntry[] {
  const safeLimit = Math.min(500, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit) : 50));
  try {
    if (!fs.existsSync(AUDIT_LOG_FILE)) return [];
    const content = fs.readFileSync(AUDIT_LOG_FILE, 'utf-8');
    const lines = content.trim().split('\n').filter(Boolean);
    const entries: AuditEntry[] = [];
    for (let i = lines.length - 1; i >= 0 && entries.length < safeLimit; i--) {
      try {
        entries.push(JSON.parse(lines[i]));
      } catch {}
    }
    return entries;
  } catch {
    return [];
  }
}
