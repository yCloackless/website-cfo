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
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import JSZip from 'jszip';

import {
  encryptStoredJson,
  decryptStoredJson,
  encryptField,
  decryptField,
} from '../src/utils/storedJsonCrypto';
import { solveWithLocalEngine } from '../src/services/math/localMathEngine';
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
} from '../src/db/repositories';
import { createFullBackup, verifyBackupIntegrity } from '../src/services/backupService';

const { app } = await import('../server');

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

test('SECURITY: localMathEngine blocks mathjs sandbox escapes and memory/CPU DoS payloads', () => {
  const maliciousPayloads = [
    'zeros(100000000)',
    'ones(10000, 10000)',
    'range(0, 10000000)',
    'createUnit("evil")',
    '10000!',
    'a = 5',
    '{a: 1}',
    'det["con" + "structor"]',
    'evaluate("2+2")',
  ];

  for (const payload of maliciousPayloads) {
    const res = solveWithLocalEngine(payload);
    assert.equal(res.ok, false, `Expected malicious payload to be rejected: ${payload}`);
  }

  // Legitimate math still works
  assert.equal(solveWithLocalEngine('/matriz det([[1, 2], [3, 4]])').exactResult, '-2');
  assert.equal(solveWithLocalEngine('sqrt(144) + 2^5').exactResult, '44');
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
  const authSvc = new AuthService(getDb());
  const sessionRepo = new SessionRepository(rawDb);
  const userRepo = new UserRepository(rawDb);

  const admin = userRepo.findByUsername('admin')!;
  const cadet = userRepo.findByUsername('cadete')!;

  const adminLogin = await authSvc.login('admin', process.env.ADMIN_PASSWORD!);
  assert.ok(adminLogin.token);
  const adminValidated = sessionRepo.validateSession(adminLogin.token!);
  assert.ok(adminValidated.session);

  // Create impersonated session linked to parent admin session
  const imp = sessionRepo.createSession({
    userId: cadet.id,
    role: 'cadet',
    expiresInDays: 1,
    impersonatedByUserId: admin.id,
    parentSessionId: adminValidated.session!.id,
  });

  // Revoke parent admin session
  sessionRepo.revokeSessionById(adminValidated.session!.id);

  // Attempting to stop impersonation must fail with 403 because parent admin session is revoked
  const stopRes = await fetch(`${baseUrl}/api/auth/impersonation/stop`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${imp.rawToken}` },
  });
  assert.equal(stopRes.status, 403);

  // Non-string token on activate-2fa returns 400 (not 500)
  const freshAdminLogin = await authSvc.login('admin', process.env.ADMIN_PASSWORD!);
  const bad2fa = await fetch(`${baseUrl}/api/auth/activate-2fa`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${freshAdminLogin.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ token: 123456 }),
  });
  assert.equal(bad2fa.status, 400);
});
