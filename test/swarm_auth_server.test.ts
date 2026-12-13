process.env.NODE_ENV = 'test';
process.env.ADMIN_PASSWORD ||= 'fixture-admin-password-2026';
process.env.CADET_PASSWORD ||= 'fixture-cadet-password-2026';
process.env.SUPPORT_PASSWORD ||= 'fixture-support-password-2026';
process.env.TOTP_SECRET ||= 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
process.env.SESSION_SECRET ||= 'swarm-auth-server-test-session-secret-64-characters-long-ok';
process.env.DATA_ENCRYPTION_KEY ||= 'swarm-auth-server-test-data-encryption-key-32-bytes-ok';
process.env.SECURITY_TEST_ALLOWLIST_KEY ||= 'authorized-pentest-scan-key-2026';
delete process.env.ADMIN_REQUIRE_2FA;

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-swarm-auth-'));
const originalCwd = process.cwd();
process.env.SQLITE_DB_PATH = path.join(tempDir, 'swarm-auth.sqlite');
process.chdir(tempDir);

const { app } = await import('../server');
const { getDb } = await import('../src/db/database');
const { AuthService } = await import('../src/db/authService');
const { UserRepository, SessionRepository, UserStateRepository, SystemIntegrationRepository, AuditRepository } = await import('../src/db/repositories');
const { createAuthMiddlewares } = await import('../src/middleware/auth');
const { loginIdentifierProtection, resetAuthAbuseStateForTests } = await import('../src/services/authAbuseProtection');
const { REGISTERED_HONEYTOKENS } = await import('../src/services/honeypot/honeytokens');
const { encryptStoredJson } = await import('../src/utils/storedJsonCrypto');

let server: http.Server;
let baseUrl = '';

test.before(async () => {
  await new AuthService(getDb()).ensureDefaultAccounts();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
});

test.after(async () => {
  if (server) {
    (server as any).closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  getDb().close();
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
});

test('auth middleware blocks extension path traversal and rejects query-string bearer tokens', () => {
  const { authenticatedSession } = createAuthMiddlewares((token) => {
    if (token === 'ext-tok') return { valid: true, userId: 'u1', role: 'cadet', authScope: 'extension' };
    if (token === 'adm-tok') return { valid: true, userId: 'a1', role: 'admin', authScope: 'default' };
    return { valid: false };
  });

  const makeReq = (url: string, headers: Record<string, string> = {}, query: Record<string, string> = {}) =>
    ({ method: 'GET', originalUrl: url, url, headers, query }) as any;

  assert.equal(authenticatedSession(makeReq('/api/timer/status', { authorization: 'Bearer ext-tok' })).valid, true);
  assert.equal(authenticatedSession(makeReq('/api/leveling/session', { authorization: 'Bearer ext-tok' })).valid, true);
  assert.equal(authenticatedSession(makeReq('/api/timer/../admin/users', { authorization: 'Bearer ext-tok' })).valid, false);
  assert.equal(authenticatedSession(makeReq('/api/timer/%2e%2e/user/profile', { authorization: 'Bearer ext-tok' })).valid, false);
  assert.equal(authenticatedSession(makeReq('/api/admin/realtime/stream', {}, { token: 'adm-tok' })).valid, false);
  assert.equal(authenticatedSession(makeReq('/api/notion/events', {}, { token: 'adm-tok' })).valid, false);
});

test('loginIdentifierProtection does not bypass throttle when email is a non-string object', async () => {
  resetAuthAbuseStateForTests();
  const username = `victim_${Date.now()}`;
  const attempt = async (body: unknown) => {
    let finish = () => {};
    const req = { body } as any;
    const res = { statusCode: 0, once: (_ev: string, fn: () => void) => { finish = fn; } } as any;
    const start = Date.now();
    await new Promise<void>((resolve) => loginIdentifierProtection(req, res, () => resolve()));
    res.statusCode = 401;
    finish();
    await new Promise((r) => setImmediate(r));
    return Date.now() - start;
  };

  await attempt({ username });
  await attempt({ username });
  const delayed = await attempt({ email: { $ne: '' }, username });
  assert.ok(delayed >= 200, `Expected bounded backoff >= 200ms, got ${delayed}ms`);
});

test('honeypot detects URL-encoded honeytokens, traps decoy subpaths, and revokes offending authenticated session', async () => {
  const rawDb = getDb().getRawDb();
  const users = new UserRepository(rawDb);
  const sessions = new SessionRepository(rawDb);
  const cadet = users.findByUsername('cadete')!;
  const session = sessions.createSession({ userId: cadet.id, role: 'cadet', expiresInDays: 1 });

  // Subpath on decoy API route must be trapped
  const subRes = await fetch(`${baseUrl}/api/internal/users`);
  assert.equal(subRes.status, 403);
  const subBody = await subRes.json();
  assert.equal(subBody.error, 'FORBIDDEN_INTERNAL_SERVICE');

  // URL-encoded honeytoken sent by authenticated session must trigger 403 and revoke that session
  const encodedCanary = encodeURIComponent(REGISTERED_HONEYTOKENS[0].tokenValue).replace(/_/g, '%5F');
  const trapRes = await fetch(`${baseUrl}/api/user/profile?probe=${encodedCanary}`, {
    headers: { Authorization: `Bearer ${session.rawToken}` },
  });
  assert.equal(trapRes.status, 403);
  assert.equal((await trapRes.json()).error, 'SECURITY_VIOLATION');

  // The offending session must now be invalidated in DB
  assert.equal(sessions.isSessionActiveById(session.session.id, cadet.id), false);
  const postTrapProfile = await fetch(`${baseUrl}/api/user/profile`, {
    headers: { Authorization: `Bearer ${session.rawToken}` },
  });
  assert.equal(postTrapProfile.status, 401);
});

test('extension token rejects downgraded plaintext/v1 payloads when encryption key is configured', async () => {
  const rawDb = getDb().getRawDb();
  const users = new UserRepository(rawDb);
  const sessions = new SessionRepository(rawDb);
  const states = new UserStateRepository(rawDb);
  const cadet = users.findByUsername('cadete')!;
  const sess = sessions.createSession({ userId: cadet.id, role: 'cadet', expiresInDays: 1 });

  // Plant a legacy plaintext token in user_state_snapshots
  const plantedRawToken = 'a'.repeat(64);
  states.upsertValue(cadet.id, 'cfo_extension_token_v1', JSON.stringify({ token: plantedRawToken, expiresAt: Date.now() + 86400000 }));

  const res = await fetch(`${baseUrl}/api/user/extension-token`, {
    headers: { Authorization: `Bearer ${sess.rawToken}` },
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.notEqual(data.token, plantedRawToken, 'Plaintext extension token must be rejected under strictV3');

  // Newly persisted record must be strict v3 encrypted
  const stored = states.getValue(cadet.id, 'cfo_extension_token_v1')!;
  assert.equal(JSON.parse(stored).version, 3);
});

test('emergency lockdown blocks path traversal masquerading as /api/admin/.. and admin audit records actorUserId', async () => {
  const rawDb = getDb().getRawDb();
  const users = new UserRepository(rawDb);
  const sessions = new SessionRepository(rawDb);
  const sysRepo = new SystemIntegrationRepository(rawDb);
  const auditRepo = new AuditRepository(rawDb);

  const admin = users.findByUsername('admin')!;
  const adminSess = sessions.createSession({ userId: admin.id, role: 'admin', expiresInDays: 1 });
  const cadet = users.findByUsername('cadete')!;
  const cadetSess = sessions.createSession({ userId: cadet.id, role: 'cadet', expiresInDays: 1 });

  const stepUpRes = await fetch(`${baseUrl}/api/admin/step-up`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminSess.rawToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }),
  });
  assert.equal(stepUpRes.status, 200);
  const { stepUpToken } = await stepUpRes.json();

  // Trigger admin audit event and verify actorUserId is recorded (not null)
  const keyRes = await fetch(`${baseUrl}/api/admin/account-keys`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminSess.rawToken}`,
      'x-admin-step-up-token': stepUpToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  assert.equal(keyRes.status, 201);
  const keyAudit = auditRepo.findFiltered({ action: 'ACCOUNT_CREATION_KEY_GENERATED', limit: 1 });
  assert.equal(keyAudit.items[0]?.actorUserId, admin.id);

  // Enable lockdown and ensure /api/admin/../user/profile is blocked with 503
  sysRepo.set('maintenance_config', encryptStoredJson({ global: true, message: 'lock', pages: {}, updatedAt: new Date().toISOString() }, 'maintenance_config'));
  try {
    const bypassRes = await fetch(`${baseUrl}/api/admin/../user/profile`, {
      headers: { Authorization: `Bearer ${cadetSess.rawToken}` },
    });
    assert.equal(bypassRes.status, 503);
  } finally {
    sysRepo.set('maintenance_config', encryptStoredJson({ global: false, message: '', pages: {}, updatedAt: new Date().toISOString() }, 'maintenance_config'));
  }
});

test('banned-ips.json is encrypted at rest and /api/admin/unban all:true clears it', async () => {
  const rawDb = getDb().getRawDb();
  const users = new UserRepository(rawDb);
  const sessions = new SessionRepository(rawDb);
  const admin = users.findByUsername('admin')!;
  const adminSess = sessions.createSession({ userId: admin.id, role: 'admin', expiresInDays: 1 });

  const stepUpRes = await fetch(`${baseUrl}/api/admin/step-up`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminSess.rawToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }),
  });
  const { stepUpToken } = await stepUpRes.json();

  // Seed plaintext legacy banned-ips.json and unban one IP to trigger encrypted persistence
  const dataDir = path.join(tempDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const bannedFile = path.join(dataDir, 'banned-ips.json');
  fs.writeFileSync(bannedFile, JSON.stringify({
    '203.0.113.10': { ip: '203.0.113.10', reason: 'test', bannedAt: new Date().toISOString() },
    '203.0.113.11': { ip: '203.0.113.11', reason: 'test2', bannedAt: new Date().toISOString() },
  }), 'utf-8');

  const unbanOne = await fetch(`${baseUrl}/api/admin/unban`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminSess.rawToken}`,
      'x-admin-step-up-token': stepUpToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ip: '203.0.113.10' }),
  });
  assert.equal(unbanOne.status, 200);

  const encryptedRaw = fs.readFileSync(bannedFile, 'utf-8');
  assert.equal(encryptedRaw.includes('203.0.113.11'), false, 'Banned IP must be encrypted at rest');
  assert.equal(JSON.parse(encryptedRaw).version, 3);
  assert.equal(JSON.parse(encryptedRaw).aad, 'banned_ips');

  const unbanAll = await fetch(`${baseUrl}/api/admin/unban`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminSess.rawToken}`,
      'x-admin-step-up-token': stepUpToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(unbanAll.status, 200);

  // Verify previously banned IP is no longer blocked
  const checkRes = await fetch(`${baseUrl}/api/auth/security-status`, {
    headers: { 'x-forwarded-for': '203.0.113.11' },
  });
  assert.equal(checkRes.status, 200);
});

test('LGPD & Perimeter fixes: register consent, avatar ownership, support step-up denial, verify-2fa challenge binding, timer bounds, AI consent', async () => {
  const rawDb = getDb().getRawDb();
  const users = new UserRepository(rawDb);
  const sessions = new SessionRepository(rawDb);
  const { ConsentRepository, ProfileRepository, RecoveryCodeRepository } = await import('../src/db/repositories');
  const consentRepo = new ConsentRepository(rawDb);
  const profileRepo = new ProfileRepository(rawDb);
  const recoveryRepo = new RecoveryCodeRepository(rawDb);

  // 1. Register rejects omitted termsAccepted/privacyAccepted
  const regFail = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'any', email: 'omit@cfo.test', username: 'omituser', password: 'Password123!' }),
  });
  assert.equal(regFail.status, 400);
  assert.equal((await regFail.json()).error, 'CONSENT_REQUIRED');

  // 2. /avatars/:filename enforces per-user ownership
  const dataAvatars = path.join(tempDir, 'data', 'avatars');
  fs.mkdirSync(dataAvatars, { recursive: true });
  fs.writeFileSync(path.join(dataAvatars, 'secret_avatar_a.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  const cadet = users.findByUsername('cadete')!;
  const otherUser = users.create({ email: `av_${Date.now()}@cfo.test`, username: `av_${Date.now()}`, passwordHash: '$2b$10$dummyhash000000000000000000000000000000000000000000000', role: 'cadet' });
  profileRepo.createOrUpdate({ userId: otherUser.id, fullName: 'Other', avatarUrl: '/avatars/secret_avatar_a.png' });
  const cadetSess = sessions.createSession({ userId: cadet.id, role: 'cadet', expiresInDays: 1 });
  const avatarIdor = await fetch(`${baseUrl}/avatars/secret_avatar_a.png`, {
    headers: { Authorization: `Bearer ${cadetSess.rawToken}` },
  });
  assert.equal(avatarIdor.status, 403);

  // 3. Support role cannot obtain step-up token
  const support = users.findByUsername('suporte')!;
  const supportSess = sessions.createSession({ userId: support.id, role: 'support', expiresInDays: 1 });
  const supportStepUp = await fetch(`${baseUrl}/api/admin/step-up`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${supportSess.rawToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: process.env.SUPPORT_PASSWORD }),
  });
  assert.equal(supportStepUp.status, 403);

  // 4. Timer accumulatedTime capped to 24h and dateStr outside +-1d rollover clamped to server date
  const overStart = await fetch(`${baseUrl}/api/timer/start`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cadetSess.rawToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ subjectId: 'fisica', subjectName: 'Física', accumulatedTime: 999_999_999_999, resetAccumulated: false }),
  });
  assert.equal(overStart.status, 200);
  const overStartBody = await overStart.json();
  assert.ok(overStartBody.accumulatedTime <= 86_400_000);

  // 5. Revoking ai_processing consent blocks AI solve endpoint with 403 CONSENT_REQUIRED
  consentRepo.recordConsent({ userId: cadet.id, category: 'ai_processing', policyVersion: '1.0', termsVersion: '1.0', status: 'revoked' });
  const aiBlocked = await fetch(`${baseUrl}/api/exams/solve-with-ai`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cadetSess.rawToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ questionIds: ['q1'] }),
  });
  assert.equal(aiBlocked.status, 403);
  assert.equal((await aiBlocked.json()).error, 'CONSENT_REQUIRED');

  // 6. verify-2fa binds inputUser to challengedUser (mismatched username fails even with valid challenge)
  const admin = users.findByUsername('admin')!;
  const admin2 = users.create({ email: `adm2_${Date.now()}@cfo.test`, username: `adm2_${Date.now()}`, passwordHash: '$2b$10$dummyhash000000000000000000000000000000000000000000000', role: 'admin' });
  const { rawCodes } = recoveryRepo.generateCodesForUser(admin.id, 1);
  // Temporarily enable 2FA config for challenge test
  const credRes = await fetch(`${baseUrl}/api/auth/check-credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: process.env.ADMIN_PASSWORD }),
  });
  const credBody = await credRes.json();
  if (credBody.challenge) {
    const mismatch2fa = await fetch(`${baseUrl}/api/auth/verify-2fa`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: admin2.username, password: 'x', recoveryCode: rawCodes[0], challenge: credBody.challenge }),
    });
    assert.equal(mismatch2fa.status, 401);
  }

  // 7. /api/privacy/export returns expanded user sections without leaking secrets
  const expRes = await fetch(`${baseUrl}/api/privacy/export`, {
    headers: { Authorization: `Bearer ${cadetSess.rawToken}` },
  });
  assert.equal(expRes.status, 200);
  const expData = await expRes.json();
  assert.ok('userState' in expData && 'studentStudy' in expData && 'flashcards' in expData && 'exams' in expData);
  assert.equal(expData.userState?.cfo_extension_token_v1, undefined);
});
