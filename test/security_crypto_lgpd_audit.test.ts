process.env.NODE_ENV = 'test';
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || 'test-data-encryption-key-32-bytes-minimum!!';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret-32-bytes-minimum!!';
process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'fixture-admin-password-2026';
process.env.CADET_PASSWORD = process.env.CADET_PASSWORD || 'fixture-cadet-password-2026';
process.env.CADET_PASSWORD_HASH = '';
delete process.env.ADMIN_REQUIRE_2FA;

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

import {
  encryptStoredJson,
  decryptStoredJson,
  encryptField,
  decryptField,
} from '../src/utils/storedJsonCrypto';
import { solveWithLocalEngine } from '../src/services/math/localMathEngine';
import { isWolframConfigured } from '../src/services/math/wolframClient';
import { SecureUploadService } from '../src/services/secureUploadService';
import { AnkiApkgService } from '../src/services/anki/ankiApkgService';
import { resolveAnkiMediaUrl } from '../src/utils/mediaUrl';
import { getExamPdf } from '../src/services/exam/examPdfStorage';
import { createAuthMiddlewares } from '../src/middleware/auth';
import { DiaryRepository } from '../src/db/diaryRepository';
import { DatabaseService, getDb } from '../src/db/database';
import { AuthService } from '../src/db/authService';
import {
  UserRepository,
  ProfileRepository,
  SessionRepository,
  UserStateRepository,
  UploadedFileRepository,
  PrivacyRequestRepository,
  CadetSessionLockRepository,
  QuestionAssetRepository,
} from '../src/db/repositories';
import { createFullBackup, verifyBackupIntegrity } from '../src/services/backupService';
import {
  claimSingleUseKeyInRedis,
  isSingleUseKeyUsedInRedis,
  type SingleUseStoreClient,
} from '../src/services/redisService';
import Redis from 'ioredis';
import {
  KATEX_MACROS,
  KATEX_SAFE_OPTIONS,
  KATEX_SECURITY_LIMITS,
  renderKatexToString,
} from '../src/utils/katexChemistry';
import katex from 'katex';
import { generateSync } from 'otplib';

const { app } = await import('../server');

let server: http.Server;
let baseUrl = '';

test.before(async () => {
  await new AuthService(getDb()).ensureDefaultAccounts();
  app.get('/point-sphere.html', (_req, res) => res.sendFile(path.join(repoRoot, 'public', 'point-sphere.html')));
  app.get('/blackhole-disc.html', (_req, res) => res.sendFile(path.join(repoRoot, 'public', 'blackhole-disc.html')));
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
});

test.after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('CRYPTO: storedJsonCrypto v3 uses AES-256-GCM + HKDF-SHA512 + random salt + AAD binding', () => {
  const ct1 = encryptStoredJson({ secret: 'alpha' }, 'ctx-a');
  const ct2 = encryptStoredJson({ secret: 'alpha' }, 'ctx-a');
  assert.notEqual(ct1, ct2, 'Distinct random salt/IV must yield different ciphertexts');

  const parsed1 = JSON.parse(ct1);
  assert.equal(parsed1.version, 3);
  assert.equal(parsed1.algorithm, 'aes-256-gcm');
  assert.equal(parsed1.kdf, 'scrypt-hkdf-sha512');
  assert.equal(Buffer.from(parsed1.salt, 'base64').length, 32);
  assert.equal(Buffer.from(parsed1.iv, 'base64').length, 12);
  assert.equal(Buffer.from(parsed1.tag, 'base64').length, 16);

  const ok = decryptStoredJson<{ secret: string }>(ct1, 'ctx-a');
  assert.equal(ok.value.secret, 'alpha');
  assert.equal(ok.legacy, false);

  // Context mismatch must fail (prevents cross-field ciphertext transplant)
  assert.throws(() => decryptStoredJson(ct1, 'ctx-b'), /STORED_JSON_CONTEXT_MISMATCH/);

  // Tampered AAD must fail GCM auth
  const tamperedAad = JSON.stringify({ ...parsed1, aad: 'ctx-b' });
  assert.throws(() => decryptStoredJson(tamperedAad));

  // Field encryption round-trip and legacy plaintext compatibility
  const encField = encryptField('Texto confidencial do cadete', 'study_diary:u1:content');
  assert.ok(encField.startsWith('enc:v3:'));
  assert.ok(!encField.includes('confidencial'));
  assert.equal(decryptField(encField, 'study_diary:u1:content'), 'Texto confidencial do cadete');
  assert.equal(decryptField('Legacy plain text', 'study_diary:u1:content'), 'Legacy plain text');

  // Long context (>128 chars) must round-trip cleanly without truncation mismatch
  const longCtx = 'context_' + 'x'.repeat(160);
  const longCt = encryptStoredJson({ ok: true }, longCtx);
  assert.equal(decryptStoredJson<{ ok: boolean }>(longCt, longCtx).value.ok, true);

  // decryptField must reject forged non-v3 payloads under enc:v3: prefix (downgrade/spoof defense)
  assert.throws(() => decryptField('enc:v3:"spoofed"', 'study_diary:u1:content'), /STORED_JSON_STRICT_V3_REQUIRED/);
});

test('CRYPTO + LGPD: Diary and Profile PII are encrypted at rest and erased on anonymization', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-sec-db-'));
  const dbSvc = new DatabaseService(path.join(dir, 'sec.sqlite'));
  const rawDb = dbSvc.getRawDb();
  const userRepo = new UserRepository(rawDb);
  const profileRepo = new ProfileRepository(rawDb);
  const diaryRepo = new DiaryRepository(rawDb);
  const privacyRepo = new PrivacyRequestRepository(rawDb);

  try {
    const user = userRepo.create({
      email: 'cadete.privado@cfo.test',
      username: 'cadete_privado',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
      role: 'cadet',
    });

    profileRepo.createOrUpdate({
      userId: user.id,
      fullName: 'Cadete Silva',
      phone: '+5521999998888',
      bio: 'Anotacao pessoal confidencial de saude e rotina',
    });

    const rawProfileRow = rawDb.prepare('SELECT phone, bio FROM profiles WHERE user_id = ?').get(user.id) as any;
    assert.ok(String(rawProfileRow.phone).startsWith('enc:v3:'), 'Phone must be encrypted at rest');
    assert.ok(!String(rawProfileRow.phone).includes('999998888'));
    assert.ok(String(rawProfileRow.bio).startsWith('enc:v3:'), 'Bio must be encrypted at rest');
    assert.ok(!String(rawProfileRow.bio).includes('confidencial'));

    const hydratedProfile = profileRepo.findByUserId(user.id);
    assert.equal(hydratedProfile?.phone, '+5521999998888');
    assert.equal(hydratedProfile?.bio, 'Anotacao pessoal confidencial de saude e rotina');

    diaryRepo.upsertEntry(user.id, '2026-12-08', {
      title: 'Diario secreto',
      content: 'Reflexao intima que nunca deve ficar em texto claro no banco',
      checklist: [{ id: 'c1', text: 'Revisar termoquimica', completed: true }],
    });

    const rawDiaryRow = rawDb.prepare('SELECT title, content, checklist_json FROM study_diary_entries WHERE user_id = ?').get(user.id) as any;
    assert.ok(String(rawDiaryRow.title).startsWith('enc:v3:'));
    assert.ok(String(rawDiaryRow.content).startsWith('enc:v3:'));
    assert.ok(String(rawDiaryRow.checklist_json).startsWith('enc:v3:'));
    assert.ok(!String(rawDiaryRow.content).includes('Reflexao intima'));

    const spread = diaryRepo.getSpread(user.id, '2026-12-08');
    assert.equal(spread.rightEntry.title, 'Diario secreto');
    assert.equal(spread.rightEntry.content, 'Reflexao intima que nunca deve ficar em texto claro no banco');
    assert.equal(spread.rightEntry.checklist[0].text, 'Revisar termoquimica');

    privacyRepo.create({ userId: user.id, email: user.email, requestType: 'deletion' });
    assert.equal(userRepo.anonymizeUser(user.id), true);

    const remainingDiary = rawDb.prepare('SELECT COUNT(*) AS n FROM study_diary_entries WHERE user_id = ?').get(user.id) as any;
    assert.equal(Number(remainingDiary.n), 0, 'LGPD Art. 16 anonymization must purge diary entries');

    const reqRow = rawDb.prepare('SELECT email FROM privacy_requests WHERE user_id = ?').get(user.id) as any;
    assert.ok(String(reqRow.email).includes('@anonymized.cfo'), 'LGPD anonymization must anonymize privacy_requests email');
  } finally {
    dbSvc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SECURITY: localMathEngine blocks mathjs sandbox escapes, allowlist bypasses, and nerdamer DoS payloads', () => {
  const maliciousPayloads = [
    'zeros(100000000)',
    'ones(10000, 10000)',
    'range(0, 10000000)',
    'resize([1], [10000000])',
    'random([10000, 10000])',
    'randomInt([10000, 10000], 1, 10)',
    'createUnit("evil")',
    'config()',
    '10000!',
    'factorial(1000000)',
    '(100 + 100)!',
    'combinations(100000, 50000)',
    '/expandir (x+1)^500',
    '/fatorar x^500 - 1',
    'sum(i, i, 1, 10000000)',
    'taylor(sin(x), x, 500)',
    'a = 5',
    '{a: 1}',
    'det["con" + "structor"]',
    'evaluate("2+2")',
    '1+'.repeat(5000),
  ];

  const t0 = Date.now();
  for (const payload of maliciousPayloads) {
    const res = solveWithLocalEngine(payload);
    assert.equal(res.ok, false, `Expected malicious payload to be rejected: ${payload.slice(0, 40)}`);
  }
  assert.ok(Date.now() - t0 < 2000, 'Malicious math payloads must be rejected quickly without blocking event loop');

  // Legitimate math still works
  assert.equal(solveWithLocalEngine('/matriz det([[1, 2], [3, 4]])').exactResult, '-2');
  assert.equal(solveWithLocalEngine('sqrt(144) + 2^5').exactResult, '44');
  assert.equal(solveWithLocalEngine('factorial(5)').exactResult, '120');

  // LGPD Art. 7/33: Wolfram external API disabled in production without explicit ENABLE_EXTERNAL_AI=true
  const prevNodeEnv = process.env.NODE_ENV;
  const prevExtAi = process.env.ENABLE_EXTERNAL_AI;
  const prevWolfram = process.env.WOLFRAM_APP_ID;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.ENABLE_EXTERNAL_AI;
    process.env.WOLFRAM_APP_ID = 'TEST_WOLFRAM_KEY_12345';
    assert.equal(isWolframConfigured(), false, 'Wolfram must require ENABLE_EXTERNAL_AI=true in production');
    process.env.ENABLE_EXTERNAL_AI = 'true';
    assert.equal(isWolframConfigured(), true);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevExtAi !== undefined) process.env.ENABLE_EXTERNAL_AI = prevExtAi;
    else delete process.env.ENABLE_EXTERNAL_AI;
    if (prevWolfram !== undefined) process.env.WOLFRAM_APP_ID = prevWolfram;
    else delete process.env.WOLFRAM_APP_ID;
  }
});

test('SECURITY: SecureUploadService scans full buffer past 64KB and rejects malformed JPEG', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-upload-sec-'));
  const dbSvc = new DatabaseService(path.join(dir, 'up.sqlite'));
  const svc = new SecureUploadService(
    new UploadedFileRepository(dbSvc.getRawDb()),
    undefined,
    {
      quarantineDir: path.join(dir, 'q'),
      vaultDir: path.join(dir, 'v'),
    }
  );
  try {
    const padding = Buffer.alloc(90 * 1024, 0x41);
    const pdfPayload = Buffer.concat([
      Buffer.from('%PDF-1.4\n'),
      padding,
      Buffer.from('\n/JavaScript (app.alert(1))\n%%EOF'),
    ]);
    const scan = await svc.scanForMalware(pdfPayload);
    assert.equal(scan.isClean, false, 'Malware payload past 64KB must be detected');
    assert.equal(scan.threatName, 'PDF_EMBEDDED_JAVASCRIPT');

    // Malformed JPEG with length=0 must not hang
    const badJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, 0xff, 0xd9]);
    const val = svc.validateFileBuffer(badJpeg, 'bad.jpg', 'image/jpeg');
    assert.equal(val.valid, false);
  } finally {
    dbSvc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SECURITY: AnkiApkgService rejects non-SQLite collection and mediaUrl blocks dangerous schemes & query tokens', async () => {
  const zip = new JSZip();
  zip.file('collection.anki2', Buffer.from('NOT_A_SQLITE_DATABASE_HEADER_AT_ALL'));
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(() => AnkiApkgService.parseApkg(buf), /not a valid SQLite database/i);

  assert.equal(resolveAnkiMediaUrl('javascript:alert(1)'), '');
  assert.equal(resolveAnkiMediaUrl('data:image/svg+xml;base64,PHN2Zz4='), '');
  assert.equal(resolveAnkiMediaUrl('data:text/html,<script>alert(1)</script>'), '');
  const resolved = resolveAnkiMediaUrl('card_img.png');
  assert.equal(resolved, '/api/anki/media/card_img.png');
  assert.ok(!resolved.includes('token='), 'Must never append session token to query string');
});

test('SECURITY: examPdfStorage rejects path traversal fileId and auth middleware enforces __Host cookie in production', async () => {
  await assert.rejects(() => getExamPdf('u1', '../../etc/passwd'), /INVALID_EXAM_FILE_ID/);

  const prevEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    const { authenticatedSession } = createAuthMiddlewares((token) =>
      token === 'tok-123' ? { valid: true, userId: 'u1', role: 'cadet' } : { valid: false }
    );
    const fakeReqLegacy: any = { headers: { cookie: 'cfo_session=tok-123' }, method: 'POST', originalUrl: '/api/user/profile' };
    assert.equal(authenticatedSession(fakeReqLegacy).valid, false, 'Legacy cookie name must be rejected in production to prevent CSRF bypass');

    const fakeReqHost: any = { headers: { cookie: '__Host-cfo_session=tok-123' }, method: 'POST', originalUrl: '/api/user/profile' };
    assert.equal(authenticatedSession(fakeReqHost).valid, true, '__Host-cfo_session must be accepted in production');
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

test('SECURITY: Backup service writes CFOB3 encrypted format with integrity verification', async () => {
  const meta = await createFullBackup('manual');
  const backupFile = path.join(process.cwd(), 'data', 'backups', meta.filename);
  const raw = fs.readFileSync(backupFile);
  assert.equal(raw.subarray(0, 5).toString('ascii'), 'CFOB3');
  const integrity = verifyBackupIntegrity(meta.filename);
  assert.equal(integrity.valid, true);
});

test('HTTP SECURITY: Extension token is encrypted at rest, hidden from /api/user/state, and rejected by /api/auth/verify-session', async () => {
  const rawDb = getDb().getRawDb();
  const cadet = new UserRepository(rawDb).findByUsername('cadete')!;
  new SessionRepository(rawDb).revokeAllUserSessions(cadet.id);
  new CadetSessionLockRepository(rawDb).clearLock(cadet.id);

  const loginRes = await fetch(`${baseUrl}/api/auth/check-credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'cadete', password: process.env.CADET_PASSWORD }),
  });
  const loginData = await loginRes.json();
  assert.equal(loginRes.status, 200);
  const userToken = loginData.token;

  const extRes = await fetch(`${baseUrl}/api/user/extension-token`, {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  const extData = await extRes.json();
  assert.equal(extRes.status, 200);
  assert.ok(extData.token);

  // 1. Stored encrypted in user_state_snapshots
  const storedRaw = new UserStateRepository(rawDb).getValue(cadet.id, 'cfo_extension_token_v1');
  assert.ok(storedRaw, 'Extension token record must exist');
  assert.ok(!storedRaw!.includes(extData.token), 'Raw extension bearer token must NEVER be stored in plaintext in DB');
  assert.equal(JSON.parse(storedRaw!).version, 3);

  // 2. Filtered out of GET /api/user/state
  const stateRes = await fetch(`${baseUrl}/api/user/state`, {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  const stateData = await stateRes.json();
  assert.equal(stateRes.status, 200);
  assert.equal(stateData.state.cfo_extension_token_v1, undefined, 'Extension token must not leak in GET /api/user/state');

  // 3. Cannot be overwritten or deleted by PUT /api/user/state
  const putRes = await fetch(`${baseUrl}/api/user/state`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: { cfo_extension_token_v1: 'tampered', cfo_test_key: 'ok' } }),
  });
  assert.equal(putRes.status, 200);
  const extResAgain = await fetch(`${baseUrl}/api/user/extension-token`, {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  const extDataAgain = await extResAgain.json();
  assert.equal(extDataAgain.token, extData.token, 'PUT /api/user/state must not overwrite server extension token');

  // 4. Extension token rejected by /api/auth/verify-session
  const verifyExt = await fetch(`${baseUrl}/api/auth/verify-session`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${extData.token}` },
  });
  assert.equal(verifyExt.status, 401);
});

test('HTTP SECURITY: Impersonation stop rejects revoked parent admin session and activate-2fa rejects non-string token', async () => {
  const rawDb = getDb().getRawDb();
  const sessionRepo = new SessionRepository(rawDb);
  const userRepo = new UserRepository(rawDb);

  const admin = userRepo.findByUsername('admin')!;
  const cadet = userRepo.findByUsername('cadete')!;

  const adminCreated = sessionRepo.createSession({ userId: admin.id, role: 'admin', expiresInDays: 1 });
  assert.ok(adminCreated.rawToken);

  // Create impersonated session linked to parent admin session
  const imp = sessionRepo.createSession({
    userId: cadet.id,
    role: 'cadet',
    expiresInDays: 1,
    impersonatedByUserId: admin.id,
    parentSessionId: adminCreated.session.id,
  });

  // Revoke parent admin session
  sessionRepo.revokeSessionById(adminCreated.session.id);

  // Attempting to stop impersonation must fail with 403 because parent admin session is revoked
  const stopRes = await fetch(`${baseUrl}/api/auth/impersonation/stop`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${imp.rawToken}` },
  });
  assert.equal(stopRes.status, 403);

  // Non-string token on activate-2fa returns 400 (not 500)
  const freshAdminSess = sessionRepo.createSession({ userId: admin.id, role: 'admin', expiresInDays: 1 });
  const bad2fa = await fetch(`${baseUrl}/api/auth/activate-2fa`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${freshAdminSess.rawToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token: 123456 }),
  });
  assert.equal(bad2fa.status, 400);

  // Non-string username/email on check-credentials and verify-2fa return 400 (not 500)
  const badCreds = await fetch(`${baseUrl}/api/auth/check-credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 12345, password: 'x' }),
  });
  assert.equal(badCreds.status, 400);

  const badVerify2fa = await fetch(`${baseUrl}/api/auth/verify-2fa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: { nested: true }, password: 'x', token: '123456' }),
  });
  assert.equal(badVerify2fa.status, 400);
});

test('HTTP SECURITY: Calendar status is admin-only, step-up tokens bind to sessionId, support cannot mark notifications read, and extension bundle is hardened', async () => {
  const rawDb = getDb().getRawDb();
  const sessionRepo = new SessionRepository(rawDb);
  const userRepo = new UserRepository(rawDb);
  const bcryptMod = await import('bcryptjs');

  // 1. Cadet must get 403 on GET /api/calendar/status (prevents admin Google email/name leak & token refresh)
  const cadet = userRepo.findByUsername('cadete')!;
  const cadetSess = sessionRepo.createSession({ userId: cadet.id, role: 'cadet', expiresInDays: 1 });
  const calStatusRes = await fetch(`${baseUrl}/api/calendar/status`, {
    headers: { Authorization: `Bearer ${cadetSess.rawToken}` },
  });
  assert.equal(calStatusRes.status, 403, 'Non-admin cadet must not access /api/calendar/status');

  // 2. Step-up token from admin session A must NOT work on admin session B
  const testAdminPass = 'TestAdminStepUp!2026';
  const testAdminHash = await bcryptMod.default.hash(testAdminPass, 10);
  const testAdmin = userRepo.create({
    email: `admin.stepup.${Date.now()}@cfo.test`,
    username: `admin_stepup_${Date.now()}`,
    passwordHash: testAdminHash,
    role: 'admin',
  });
  const adminSessA = sessionRepo.createSession({ userId: testAdmin.id, role: 'admin', expiresInDays: 1 });
  const adminSessB = sessionRepo.createSession({ userId: testAdmin.id, role: 'admin', expiresInDays: 1 });

  const stepUpRes = await fetch(`${baseUrl}/api/admin/step-up`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminSessA.rawToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: testAdminPass }),
  });
  assert.equal(stepUpRes.status, 200);
  const { stepUpToken } = await stepUpRes.json();
  assert.ok(stepUpToken);

  const crossSessionRes = await fetch(`${baseUrl}/api/admin/account-keys`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminSessB.rawToken}`,
      'x-admin-step-up-token': stepUpToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  assert.equal(crossSessionRes.status, 403, 'Step-up token from session A must be rejected on session B');

  // Same session A with stepUpToken succeeds (201)
  const sameSessionRes = await fetch(`${baseUrl}/api/admin/account-keys`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminSessA.rawToken}`,
      'x-admin-step-up-token': stepUpToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  assert.equal(sameSessionRes.status, 201, 'Step-up token must succeed on its own admin session A');

  // 3. Support (read-only) must get 403 on POST /api/admin/notifications/read-all
  const supportEmail = `support.sec.${Date.now()}@cfo.test`;
  const supportUser = userRepo.create({
    email: supportEmail,
    username: `support_sec_${Date.now()}`,
    passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
    role: 'support',
  });
  const supportSess = sessionRepo.createSession({ userId: supportUser.id, role: 'support', expiresInDays: 1 });
  const notifReadAll = await fetch(`${baseUrl}/api/admin/notifications/read-all`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${supportSess.rawToken}` },
  });
  assert.equal(notifReadAll.status, 403, 'Read-only support role must not mutate notifications');

  // 4. Extension source and distribution ZIP must ship hardened background.js and popup.js
  const extBg = fs.readFileSync(path.join(repoRoot, 'extension', 'background.js'), 'utf8');
  const extPopup = fs.readFileSync(path.join(repoRoot, 'extension', 'popup.js'), 'utf8');
  assert.match(extBg, /normalizeAllowedServerUrl/);
  assert.match(extPopup, /normalizeAllowedServerUrl/);
  assert.match(extPopup, /ALLOWED_TAB_URL_PATTERNS/);

  const zipBuf = fs.readFileSync(path.join(repoRoot, 'public', 'cfo-extensao-cbmerj.zip'));
  const zip = await JSZip.loadAsync(zipBuf);
  const zipPopup = await zip.file('popup.js')!.async('string');
  const zipBg = await zip.file('background.js')!.async('string');
  assert.match(zipPopup, /normalizeAllowedServerUrl/);
  assert.match(zipBg, /isTrustedExtensionSender/);
});

test('HTTP SECURITY: Colliding exam crop filename enforces strict per-user isolation and sandboxed CSP headers', async () => {
  const rawDb = getDb().getRawDb();
  const userRepo = new UserRepository(rawDb);
  const sessionRepo = new SessionRepository(rawDb);

  const suffix = crypto.randomBytes(4).toString('hex');
  const userA = userRepo.create({
    email: `exam_a_${suffix}@cfo.test`,
    username: `exam_a_${suffix}`,
    passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
    role: 'cadet',
  });
  const userB = userRepo.create({
    email: `exam_b_${suffix}@cfo.test`,
    username: `exam_b_${suffix}`,
    passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
    role: 'cadet',
  });
  const userC = userRepo.create({
    email: `exam_c_${suffix}@cfo.test`,
    username: `exam_c_${suffix}`,
    passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
    role: 'cadet',
  });

  const cropsRoot = path.join(process.cwd(), 'data', 'exam_crops');
  const dirA = path.join(cropsRoot, `sec_test_a_${suffix}`);
  const dirB = path.join(cropsRoot, `sec_test_b_${suffix}`);
  const sharedName = `q1_crop_collision_${suffix}.png`;
  const fileA = path.join(dirA, sharedName);
  const fileB = path.join(dirB, sharedName);
  const bytesA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x41, 0x41, 0x41, 0x41]);
  const bytesB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42, 0x42, 0x42, 0x42]);

  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.writeFileSync(fileA, bytesA);
  fs.writeFileSync(fileB, bytesB);

  const now = new Date().toISOString();
  const examA = `exam_a_${suffix}`;
  const examB = `exam_b_${suffix}`;
  const qA = `q_a_${suffix}`;
  const qB = `q_b_${suffix}`;
  const assetA = `asset_a_${suffix}`;
  const assetB = `asset_b_${suffix}`;

  try {
    rawDb.prepare(
      `INSERT INTO exam_papers (id, user_id, title, institution, exam_year, total_questions, status, created_at, updated_at)
       VALUES (?, ?, 'Prova A', 'CBMERJ', 2026, 1, 'READY', ?, ?)`
    ).run(examA, userA.id, now, now);
    rawDb.prepare(
      `INSERT INTO exam_papers (id, user_id, title, institution, exam_year, total_questions, status, created_at, updated_at)
       VALUES (?, ?, 'Prova B', 'CBMERJ', 2026, 1, 'READY', ?, ?)`
    ).run(examB, userB.id, now, now);
    rawDb.prepare(
      `INSERT INTO exam_questions (id, exam_id, user_id, question_number, statement, options_json, discipline, topic, subtopic, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'Q A', '[]', 'Física', 'Mecânica', 'Cinemática', ?, ?)`
    ).run(qA, examA, userA.id, now, now);
    rawDb.prepare(
      `INSERT INTO exam_questions (id, exam_id, user_id, question_number, statement, options_json, discipline, topic, subtopic, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'Q B', '[]', 'Física', 'Mecânica', 'Cinemática', ?, ?)`
    ).run(qB, examB, userB.id, now, now);
    rawDb.prepare(
      `INSERT INTO question_assets (id, question_id, asset_type, file_path, public_url, width, height, format, created_at)
       VALUES (?, ?, 'original_crop', ?, ?, 100, 100, 'png', ?)`
    ).run(assetA, qA, fileA, `/api/exams/assets/file/${sharedName}`, now);
    rawDb.prepare(
      `INSERT INTO question_assets (id, question_id, asset_type, file_path, public_url, width, height, format, created_at)
       VALUES (?, ?, 'original_crop', ?, ?, 100, 100, 'png', ?)`
    ).run(assetB, qB, fileB, `/api/exams/assets/file/${sharedName}`, now);

    const sessB = sessionRepo.createSession({ userId: userB.id, role: 'cadet', expiresInDays: 1 });
    const sessC = sessionRepo.createSession({ userId: userC.id, role: 'cadet', expiresInDays: 1 });

    // User B gets User B's exact bytes (never User A's colliding file) + sandbox CSP
    const resB = await fetch(`${baseUrl}/api/exams/assets/file/${sharedName}`, {
      headers: { Authorization: `Bearer ${sessB.rawToken}` },
    });
    assert.equal(resB.status, 200);
    assert.match(resB.headers.get('content-security-policy') || '', /sandbox/);
    const bodyB = Buffer.from(await resB.arrayBuffer());
    assert.deepEqual(bodyB, bytesB, 'User B must receive only their own crop file, never User A file');

    // User C has no access -> 404
    const resC = await fetch(`${baseUrl}/api/exams/assets/file/${sharedName}`, {
      headers: { Authorization: `Bearer ${sessC.rawToken}` },
    });
    assert.equal(resC.status, 404);
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('SQL SECURITY: UserRepository.findByEmailPrefix blocks LIKE wildcards and UserStateRepository validates JSON keys', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-like-sec-'));
  const dbSvc = new DatabaseService(path.join(dir, 'like.sqlite'));
  const rawDb = dbSvc.getRawDb();
  const userRepo = new UserRepository(rawDb);
  const stateRepo = new UserStateRepository(rawDb);

  try {
    const admin = userRepo.create({
      email: 'admin@cbmerj.com',
      username: 'admin_exact',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
      role: 'admin',
    });
    const cadet = userRepo.create({
      email: 'cadete@cbmerj.com',
      username: 'cadete_exact',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
      role: 'cadet',
    });
    const underscoreUser = userRepo.create({
      email: 'cadete_privado@cfo.test',
      username: 'cadete_privado_u',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
      role: 'cadet',
    });

    // Wildcard / metacharacter attacks must never match any user
    assert.equal(userRepo.findByEmailPrefix('%'), null);
    assert.equal(userRepo.findByEmailPrefix('a%'), null);
    assert.equal(userRepo.findByEmailPrefix('cad%te'), null);
    assert.equal(userRepo.findByEmailPrefix('cad_te'), null, 'Single-char LIKE wildcard _ must not match cadete');
    assert.equal(userRepo.findByEmailPrefix('ad_in'), null, 'Single-char LIKE wildcard _ must not match admin');
    assert.equal(userRepo.findByEmailPrefix('cadete\\'), null);
    assert.equal(userRepo.findByEmailPrefix('cadete@cbmerj.com'), null);
    assert.equal(userRepo.findByEmailPrefix(''), null);

    // Exact local-part matches (including literal underscore) continue to work
    assert.equal(userRepo.findByEmailPrefix('admin')?.id, admin.id);
    assert.equal(userRepo.findByEmailPrefix('cadete')?.id, cadet.id);
    assert.equal(userRepo.findByEmailPrefix('cadete_privado')?.id, underscoreUser.id);

    // Mixed-case email in DB still matches via LOWER(email) (SQLite/PostgreSQL parity)
    rawDb.prepare('UPDATE users SET email = ? WHERE id = ?').run('MixedCase_User@CBMERJ.COM', underscoreUser.id);
    assert.equal(userRepo.findByEmailPrefix('mixedcase_user')?.id, underscoreUser.id);

    // QuestionAssetRepository.findByFilename must escape '_' wildcard on both POSIX and Windows paths
    const assetRepo = new QuestionAssetRepository(rawDb);
    const now = new Date().toISOString();
    rawDb.prepare(
      `INSERT INTO exam_papers (id, user_id, title, institution, exam_year, total_questions, status, created_at, updated_at)
       VALUES ('ex1', ?, 'P', 'CBMERJ', 2026, 1, 'READY', ?, ?)`
    ).run(cadet.id, now, now);
    rawDb.prepare(
      `INSERT INTO exam_questions (id, exam_id, user_id, question_number, statement, options_json, discipline, topic, subtopic, created_at, updated_at)
       VALUES ('eq1', 'ex1', ?, 1, 'Q', '[]', 'Física', 'Mec', 'Cin', ?, ?)`
    ).run(cadet.id, now, now);
    rawDb.prepare(
      `INSERT INTO question_assets (id, question_id, asset_type, file_path, public_url, width, height, format, created_at)
       VALUES ('qa1', 'eq1', 'original_crop', '/tmp/crops/q1Xcrop.png', '/x', 10, 10, 'png', ?),
              ('qa2', 'eq1', 'original_crop', 'C:\\\\crops\\\\q1_crop.png', '/y', 10, 10, 'png', ?)`
    ).run(now, now);
    const exactUnderscore = assetRepo.findByFilename('q1_crop.png');
    assert.equal(exactUnderscore.length, 1, 'Underscore in filename must not match arbitrary char X');
    assert.equal(exactUnderscore[0].id, 'qa2');

    // UserStateRepository validates JSON path keys strictly
    stateRepo.upsertValue(cadet.id, 'cfo_valid_key_1', 'ok');
    assert.equal(stateRepo.getValue(cadet.id, 'cfo_valid_key_1'), 'ok');

    for (const badKey of ['', 'a.b', 'a[0]', 'key" OR 1=1', 'bad-key', 'foo bar', '$.secret', 'x'.repeat(161)]) {
      assert.throws(() => stateRepo.getValue(cadet.id, badKey), /INVALID_USER_STATE_KEY/);
      assert.throws(() => stateRepo.upsertValue(cadet.id, badKey, 'v'), /INVALID_USER_STATE_KEY/);
    }
  } finally {
    dbSvc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // HTTP check: username="%" must not match admin in /api/auth/check-credentials
  const wildcardLogin = await fetch(`${baseUrl}/api/auth/check-credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: '%', password: process.env.ADMIN_PASSWORD }),
  });
  assert.equal(wildcardLogin.status, 401);
});

test('HTTP SECURITY: GET /api/user/extension-token rejects ?regenerate=true/1 with 405 without mutating active token', async () => {
  const rawDb = getDb().getRawDb();
  const cadet = new UserRepository(rawDb).findByUsername('cadete')!;
  const sess = new SessionRepository(rawDb).createSession({ userId: cadet.id, role: 'cadet', expiresInDays: 1 });

  const initialRes = await fetch(`${baseUrl}/api/user/extension-token`, {
    headers: { Authorization: `Bearer ${sess.rawToken}` },
  });
  assert.equal(initialRes.status, 200);
  const initialData = await initialRes.json();
  assert.ok(initialData.token);

  for (const qs of ['regenerate=true', 'regenerate=1', 'regenerate=TRUE', 'regenerate=false&regenerate=true']) {
    const mutatingGet = await fetch(`${baseUrl}/api/user/extension-token?${qs}`, {
      headers: { Authorization: `Bearer ${sess.rawToken}` },
    });
    assert.equal(mutatingGet.status, 405, `GET /api/user/extension-token?${qs} must return 405`);
    const errBody = await mutatingGet.json();
    assert.equal(errBody.error, 'METHOD_NOT_ALLOWED');
  }

  // Active token must remain intact after rejected GET regeneration attempts
  const stillSameRes = await fetch(`${baseUrl}/api/user/extension-token`, {
    headers: { Authorization: `Bearer ${sess.rawToken}` },
  });
  assert.equal(stillSameRes.status, 200);
  const stillSameData = await stillSameRes.json();
  assert.equal(stillSameData.token, initialData.token);

  // Explicit POST regeneration still rotates the token properly
  const postRegenRes = await fetch(`${baseUrl}/api/user/extension-token/regenerate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sess.rawToken}` },
  });
  assert.equal(postRegenRes.status, 200);
  const postRegenData = await postRegenRes.json();
  assert.ok(postRegenData.token);
  assert.notEqual(postRegenData.token, initialData.token);
});

test('CRYPTO: Domain-separated AAD contexts migrate default payloads transparently and reject cross-context transplants', () => {
  // Legacy default-context payload migrates cleanly when allowDefaultContextFallback is set
  const legacyDefault = encryptStoredJson({ refresh_token: 'rt-legacy' });
  const migrated = decryptStoredJson<{ refresh_token: string }>(
    legacyDefault,
    'google_calendar_session',
    { allowDefaultContextFallback: true }
  );
  assert.equal(migrated.value.refresh_token, 'rt-legacy');
  assert.equal(migrated.legacy, true, 'Default-context payload must flag legacy=true to trigger one-time upgrade');

  // Re-encrypted with dedicated context flags legacy=false
  const upgraded = encryptStoredJson({ refresh_token: 'rt-legacy' }, 'google_calendar_session');
  const readUpgraded = decryptStoredJson<{ refresh_token: string }>(
    upgraded,
    'google_calendar_session',
    { allowDefaultContextFallback: true }
  );
  assert.equal(readUpgraded.value.refresh_token, 'rt-legacy');
  assert.equal(readUpgraded.legacy, false);

  // Cross-context ciphertext transplant (security_config -> google_calendar_session) MUST fail even with fallback enabled
  const secCfgPayload = encryptStoredJson({ totpSecret: 'ABCDEF', is2faActive: true }, 'security_config');
  assert.throws(
    () => decryptStoredJson(secCfgPayload, 'google_calendar_session', { allowDefaultContextFallback: true }),
    /STORED_JSON_CONTEXT_MISMATCH/
  );
  assert.throws(
    () => decryptStoredJson(upgraded, 'security_config', { allowDefaultContextFallback: true }),
    /STORED_JSON_CONTEXT_MISMATCH/
  );

  // Verify server.ts binds dedicated contexts for both stores
  const serverSrc = fs.readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
  assert.match(serverSrc, /CALENDAR_SESSION_CRYPTO_CONTEXT\s*=\s*['"]google_calendar_session['"]/);
  assert.match(serverSrc, /SECURITY_CONFIG_CRYPTO_CONTEXT\s*=\s*['"]security_config['"]/);
  assert.match(serverSrc, /encryptStoredJson\(session,\s*CALENDAR_SESSION_CRYPTO_CONTEXT\)/);
  assert.match(serverSrc, /encryptStoredJson\(config,\s*SECURITY_CONFIG_CRYPTO_CONTEXT\)/);
});

test('SECURITY: MathResultCard enforces bounded KaTeX options (maxSize, maxExpand, trust:false) without breaking matrices or polluting globals', () => {
  const cardSrc = fs.readFileSync(
    path.join(repoRoot, 'src', 'components', 'calculator', 'MathResultCard.tsx'),
    'utf8'
  );
  assert.match(cardSrc, /KATEX_SECURITY_LIMITS/);
  assert.doesNotMatch(cardSrc, /KATEX_SAFE_OPTIONS/, 'MathResultCard must not inherit chemistry & macro');
  assert.equal(KATEX_SECURITY_LIMITS.maxSize, 10);
  assert.equal(KATEX_SECURITY_LIMITS.maxExpand, 200);
  assert.equal(KATEX_SECURITY_LIMITS.trust, false);
  assert.equal(KATEX_SAFE_OPTIONS.maxSize, 10);
  assert.equal(KATEX_SAFE_OPTIONS.maxExpand, 200);
  assert.equal(KATEX_SAFE_OPTIONS.trust, false);

  // Verify matrix alignment '&' renders all 4 cells properly under MathResultCard options
  const matrixOut = katex.renderToString('\\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}', {
    ...KATEX_SECURITY_LIMITS,
    macros: {},
    displayMode: true,
    throwOnError: false,
    strict: false,
  });
  assert.equal((matrixOut.match(/<mtd>/g) || []).length, 4, '2x2 matrix must preserve 4 aligned cells');

  // Verify macro bomb terminates quickly under KATEX_SECURITY_LIMITS without DoS
  const t0 = Date.now();
  const bombOut = katex.renderToString('\\def\\a{\\a\\a}\\a', {
    ...KATEX_SECURITY_LIMITS,
    macros: {},
    displayMode: true,
    throwOnError: false,
    strict: false,
  });
  assert.ok(Date.now() - t0 < 1000);
  assert.match(bombOut, /katex-error/);

  // Verify renderKatexToString isolates macros per call (\\gdef cannot pollute shared KATEX_MACROS)
  renderKatexToString('\\gdef\\pollutedmacro{evil} x');
  assert.equal('\\pollutedmacro' in KATEX_MACROS, false, 'renderKatexToString must not mutate global KATEX_MACROS');
});

test('CSP SECURITY: Visual Three.js pages eliminate unsafe-inline and external CDN, serving local Three.js from self', async () => {
  for (const page of ['point-sphere', 'blackhole-disc']) {
    const html = fs.readFileSync(path.join(repoRoot, 'public', `${page}.html`), 'utf8');
    const js = fs.readFileSync(path.join(repoRoot, 'public', `${page}.js`), 'utf8');

    assert.doesNotMatch(html, /cdn\.jsdelivr\.net/i, `${page}.html must not reference external CDN`);
    assert.doesNotMatch(html, /type="importmap"/i, `${page}.html must not use inline importmap`);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, `${page}.html must not contain inline scripts`);
    assert.match(html, new RegExp(`<script\\s+type="module"\\s+src="/${page}\\.js"`));
    assert.match(js, /from\s+['"]\/vendor\/three\/three\.module\.js['"]/);

    const res = await fetch(`${baseUrl}/${page}.html`);
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src\s+'self';/);
    assert.doesNotMatch(csp, /'unsafe-inline'/);
    assert.doesNotMatch(csp, /jsdelivr/i);
  }

  const modRes = await fetch(`${baseUrl}/vendor/three/three.module.js`);
  assert.equal(modRes.status, 200);
  assert.match(modRes.headers.get('content-type') || '', /javascript/);

  const coreRes = await fetch(`${baseUrl}/vendor/three/three.core.js`);
  assert.equal(coreRes.status, 200);
  assert.match(coreRes.headers.get('content-type') || '', /javascript/);

  // Strict allowlist blocks non-allowlisted files and path traversal
  const blockedCjs = await fetch(`${baseUrl}/vendor/three/three.cjs`);
  assert.equal(blockedCjs.status, 404);
  const blockedTraversal = await fetch(`${baseUrl}/vendor/three/..%2F..%2Fpackage.json`);
  assert.equal(blockedTraversal.status, 404);
});

test('REPLAY SECURITY: Redis-backed single-use claim blocks cross-instance replay and falls back cleanly when Redis is unavailable', async () => {
  // 1. Clean fallback when Redis client is null
  assert.equal(await isSingleUseKeyUsedInRedis('replay:test:none', null), null);
  assert.equal(await claimSingleUseKeyInRedis('replay:test:none', 60_000, null), null);

  // 2. Clean fallback when Redis throws transiently
  const failingRedis: SingleUseStoreClient = {
    async set() { throw new Error('ECONNRESET'); },
    async exists() { throw new Error('ECONNRESET'); },
  };
  assert.equal(await isSingleUseKeyUsedInRedis('replay:test:err', failingRedis), null);
  assert.equal(await claimSingleUseKeyInRedis('replay:test:err', 60_000, failingRedis), null);

  // 3. Atomic multi-instance SET NX PX behavior
  const store = new Map<string, number>();
  const mockRedis: SingleUseStoreClient = {
    async set(key, _value, pxMode, ttlMs, nxMode) {
      assert.equal(pxMode, 'PX');
      assert.equal(nxMode, 'NX');
      assert.ok(ttlMs >= 1000);
      if (store.has(key)) return null;
      store.set(key, ttlMs);
      return 'OK';
    },
    async exists(key) {
      return store.has(key) ? 1 : 0;
    },
  };

  assert.equal(await isSingleUseKeyUsedInRedis('replay:totp:abc', mockRedis), false);
  assert.equal(await claimSingleUseKeyInRedis('replay:totp:abc', 180_000, mockRedis), true);
  assert.equal(await isSingleUseKeyUsedInRedis('replay:totp:abc', mockRedis), true);
  assert.equal(await claimSingleUseKeyInRedis('replay:totp:abc', 180_000, mockRedis), false);

  // 3b. Real ioredis v6 wire-protocol multi-instance SET NX PX + EXISTS against ephemeral RESP server
  const respStore = new Map<string, number>();
  const respServer = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (buf.startsWith('*')) {
        const firstCr = buf.indexOf('\r\n');
        if (firstCr === -1) break;
        const argc = Number(buf.slice(1, firstCr));
        let cursor = firstCr + 2;
        const args: string[] = [];
        let incomplete = false;
        for (let i = 0; i < argc; i++) {
          if (buf[cursor] !== '$') { incomplete = true; break; }
          const lenEnd = buf.indexOf('\r\n', cursor);
          if (lenEnd === -1) { incomplete = true; break; }
          const len = Number(buf.slice(cursor + 1, lenEnd));
          const valStart = lenEnd + 2;
          if (buf.length < valStart + len + 2) { incomplete = true; break; }
          args.push(buf.slice(valStart, valStart + len));
          cursor = valStart + len + 2;
        }
        if (incomplete) break;
        buf = buf.slice(cursor);
        const cmd = (args[0] || '').toUpperCase();
        if (cmd === 'INFO') {
          const payload = 'redis_version:7.2.0\r\n';
          socket.write(`$${payload.length}\r\n${payload}\r\n`);
        } else if (cmd === 'PING') {
          socket.write('+PONG\r\n');
        } else if (cmd === 'SET') {
          const [, k, , opt1, ttlStr, opt2] = args;
          const now = Date.now();
          const exp = respStore.get(k);
          if (exp !== undefined && exp <= now) respStore.delete(k);
          const isNx = opt1?.toUpperCase() === 'NX' || opt2?.toUpperCase() === 'NX';
          if (isNx && respStore.has(k)) {
            socket.write('$-1\r\n');
          } else {
            respStore.set(k, now + Number(ttlStr || 60_000));
            socket.write('+OK\r\n');
          }
        } else if (cmd === 'EXISTS') {
          const k = args[1];
          const exp = respStore.get(k);
          const alive = exp !== undefined && exp > Date.now();
          socket.write(`:${alive ? 1 : 0}\r\n`);
        } else if (cmd === 'QUIT') {
          socket.write('+OK\r\n');
        } else {
          socket.write('+OK\r\n');
        }
      }
    });
  });

  await new Promise<void>((resolve) => respServer.listen(0, '127.0.0.1', resolve));
  const respPort = (respServer.address() as net.AddressInfo).port;
  const instanceA = new Redis({ host: '127.0.0.1', port: respPort, maxRetriesPerRequest: 1, enableReadyCheck: false });
  const instanceB = new Redis({ host: '127.0.0.1', port: respPort, maxRetriesPerRequest: 1, enableReadyCheck: false });
  try {
    const [claimA, claimB] = await Promise.all([
      claimSingleUseKeyInRedis('replay:totp:wire_test', 180_000, instanceA),
      claimSingleUseKeyInRedis('replay:totp:wire_test', 180_000, instanceB),
    ]);
    assert.equal([claimA, claimB].filter((r) => r === true).length, 1, 'Exactly one instance may claim a single-use key');
    assert.equal([claimA, claimB].filter((r) => r === false).length, 1, 'Second concurrent instance must see replay=false');
    assert.equal(await isSingleUseKeyUsedInRedis('replay:totp:wire_test', instanceB), true);
  } finally {
    instanceA.disconnect();
    instanceB.disconnect();
    await new Promise<void>((resolve) => respServer.close(() => resolve()));
  }

  // 4. End-to-end TOTP replay rejection on /api/admin/step-up and login challenge single-use enforcement
  const prevTotpSecret = process.env.TOTP_SECRET;
  const prevRequire2fa = process.env.ADMIN_REQUIRE_2FA;
  const ephemeralSecret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  process.env.TOTP_SECRET = ephemeralSecret;
  process.env.ADMIN_REQUIRE_2FA = 'true';
  try {
    const rawDb = getDb().getRawDb();
    const admin = new UserRepository(rawDb).findByUsername('admin')!;
    const adminSess = new SessionRepository(rawDb).createSession({ userId: admin.id, role: 'admin', expiresInDays: 1 });
    const validCode = generateSync({ secret: ephemeralSecret });

    const firstAttempt = await fetch(`${baseUrl}/api/admin/step-up`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminSess.rawToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ totpCode: validCode }),
    });
    assert.equal(firstAttempt.status, 200, 'First valid TOTP code must succeed');

    const replayAttempt = await fetch(`${baseUrl}/api/admin/step-up`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminSess.rawToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ totpCode: validCode }),
    });
    assert.equal(replayAttempt.status, 401, 'Replayed TOTP code must be rejected immediately');

    // End-to-end login challenge replay: check-credentials issues single-use challenge;
    // consuming it once via verify-2fa (using a recovery code) must invalidate reuse of the same challenge.
    const credRes = await fetch(`${baseUrl}/api/auth/check-credentials`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: process.env.ADMIN_PASSWORD }),
    });
    assert.equal(credRes.status, 200);
    const credBody = await credRes.json();
    assert.equal(credBody.requireTotp, true);
    assert.ok(credBody.challenge, 'Admin login with 2FA must return a signed challenge');

    const { RecoveryCodeRepository } = await import('../src/db/repositories');
    const recoveryRepo = new RecoveryCodeRepository(rawDb);
    const { rawCodes: [rc1, rc2] } = recoveryRepo.generateCodesForUser(admin.id, 2);

    const first2fa = await fetch(`${baseUrl}/api/auth/verify-2fa`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'wrong-password-challenge-only',
        recoveryCode: rc1,
        challenge: credBody.challenge,
      }),
    });
    assert.equal(first2fa.status, 200, 'Valid single-use login challenge must succeed once');

    const replayedChallenge = await fetch(`${baseUrl}/api/auth/verify-2fa`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'wrong-password-challenge-only',
        recoveryCode: rc2,
        challenge: credBody.challenge,
      }),
    });
    assert.equal(replayedChallenge.status, 401, 'Consumed login challenge must be rejected on replay');
  } finally {
    if (prevTotpSecret !== undefined) process.env.TOTP_SECRET = prevTotpSecret;
    else delete process.env.TOTP_SECRET;
    if (prevRequire2fa !== undefined) process.env.ADMIN_REQUIRE_2FA = prevRequire2fa;
    else delete process.env.ADMIN_REQUIRE_2FA;
  }
});
