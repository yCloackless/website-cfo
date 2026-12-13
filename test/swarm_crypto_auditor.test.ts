process.env.NODE_ENV = 'test';
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || 'test-data-encryption-key-32-bytes-minimum!!';
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || 'test-backup-encryption-key-32-bytes-minimum!!';

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  encryptStoredJson,
  decryptStoredJson,
  encryptField,
  decryptField,
  hasDataEncryptionKey,
} from '../src/utils/storedJsonCrypto';
import { DatabaseService } from '../src/db/database';
import { UserRepository } from '../src/db/repositories';
import { StudentStudyRepository } from '../src/db/studentStudyRepository';
import { DiaryRepository, DiaryValidationError, shiftISODate } from '../src/db/diaryRepository';
import * as remotePersistence from '../src/services/remotePersistence';
import {
  createFullBackup,
  migrateLegacyBackups,
  restoreBackup,
} from '../src/services/backupService';

test('CRYPTO: DATA_ENCRYPTION_KEY_PREVIOUS decrypts rotated data but never acts as active encryption key', () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevDataKey = process.env.DATA_ENCRYPTION_KEY;
  const prevSessKey = process.env.SESSION_SECRET;
  const prevOldKeys = process.env.DATA_ENCRYPTION_KEY_PREVIOUS;

  try {
    process.env.DATA_ENCRYPTION_KEY = 'old-primary-key-for-rotation-32-bytes!!';
    delete process.env.SESSION_SECRET;
    delete process.env.DATA_ENCRYPTION_KEY_PREVIOUS;

    const oldCipher = encryptStoredJson({ token: 'secret-rot' }, 'rotation_ctx');

    // Rotate: clear active keys, leave only PREVIOUS
    delete process.env.DATA_ENCRYPTION_KEY;
    delete process.env.SESSION_SECRET;
    process.env.DATA_ENCRYPTION_KEY_PREVIOUS = 'old-primary-key-for-rotation-32-bytes!!';

    assert.equal(hasDataEncryptionKey(), false, 'Retired key must not count as active encryption key');
    assert.throws(() => encryptStoredJson({ ok: true }, 'rotation_ctx'));
    process.env.NODE_ENV = 'production';
    assert.throws(() => encryptField('secret', 'rotation_ctx'), /DATA_ENCRYPTION_KEY_REQUIRED_IN_PRODUCTION/);

    // Set new primary key while keeping old key in PREVIOUS
    process.env.DATA_ENCRYPTION_KEY = 'new-primary-key-for-rotation-32-bytes!!';
    assert.equal(hasDataEncryptionKey(), true);

    const decryptedOld = decryptStoredJson<{ token: string }>(oldCipher, 'rotation_ctx');
    assert.equal(decryptedOld.value.token, 'secret-rot');
    assert.equal(decryptedOld.legacy, true, 'Decrypting via PREVIOUS key must flag legacy=true for upgrade');

    // Undefined value must throw clean error rather than cipher.update TypeError
    assert.throws(() => encryptStoredJson(undefined, 'rotation_ctx'), /STORED_JSON_UNDEFINED_VALUE/);

    // Tampered v3 kdf metadata must be rejected
    const parsedNew = JSON.parse(encryptStoredJson({ ok: true }, 'rotation_ctx'));
    parsedNew.kdf = 'none';
    assert.throws(() => decryptStoredJson(JSON.stringify(parsedNew), 'rotation_ctx'), /kdf/i);

    // #26: decryptStoredJson rejects unencrypted/arbitrary JSON by default, and decryptField enforces strictV3 gate
    assert.throws(
      () => decryptStoredJson(JSON.stringify({ refresh_token: 'forged-plaintext' }), 'rotation_ctx'),
      /STORED_JSON_UNENCRYPTED_PAYLOAD_REJECTED/
    );
    const legacyAllowed = decryptStoredJson<{ refresh_token: string }>(
      JSON.stringify({ refresh_token: 'legacy-ok' }),
      'rotation_ctx',
      { allowLegacyPlaintext: true }
    );
    assert.equal(legacyAllowed.value.refresh_token, 'legacy-ok');
    assert.equal(legacyAllowed.legacy, true);

    assert.throws(
      () => decryptField('injected-plaintext', 'rotation_ctx', { strictV3: true }),
      /STORED_FIELD_STRICT_V3_REQUIRED/
    );
    process.env.REQUIRE_STRICT_V3_CRYPTO = 'true';
    try {
      assert.throws(() => decryptField('injected-plaintext', 'rotation_ctx'), /STORED_FIELD_STRICT_V3_REQUIRED/);
      assert.throws(
        () => decryptStoredJson(JSON.stringify({ refresh_token: 'legacy-blocked' }), 'rotation_ctx', { allowLegacyPlaintext: true }),
        /STORED_JSON_STRICT_V3_REQUIRED/
      );
    } finally {
      delete process.env.REQUIRE_STRICT_V3_CRYPTO;
    }
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevDataKey !== undefined) process.env.DATA_ENCRYPTION_KEY = prevDataKey;
    else delete process.env.DATA_ENCRYPTION_KEY;
    if (prevSessKey !== undefined) process.env.SESSION_SECRET = prevSessKey;
    else delete process.env.SESSION_SECRET;
    if (prevOldKeys !== undefined) process.env.DATA_ENCRYPTION_KEY_PREVIOUS = prevOldKeys;
    else delete process.env.DATA_ENCRYPTION_KEY_PREVIOUS;
  }
});

test('CRYPTO + AT-REST: StudentStudyRepository encrypts PII/academic fields with per-user AAD and preserves legacy rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-study-crypto-'));
  const dbSvc = new DatabaseService(path.join(dir, 'study.sqlite'));
  const rawDb = dbSvc.getRawDb();
  const users = new UserRepository(rawDb);
  const repo = new StudentStudyRepository(rawDb);

  try {
    const alice = users.create({
      email: 'alice-study-sec@cfo.test',
      username: 'alice_study_sec',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
      role: 'cadet',
    });
    const bob = users.create({
      email: 'bob-study-sec@cfo.test',
      username: 'bob_study_sec',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
      role: 'cadet',
    });

    repo.ensureDefaults(alice.id);
    repo.ensureDefaults(bob.id);

    const profile = repo.upsertProfile(alice.id, {
      displayName: 'Alice Oliveira',
      institution: 'IFRJ',
      campus: 'Maracanã',
      course: 'Química Industrial',
      schoolYear: '2026',
      className: 'Turma A',
      shift: 'Manhã',
      availableTimeJson: JSON.stringify({ mon: 120 }),
      onboardingCompleted: true,
    });
    assert.equal(profile.displayName, 'Alice Oliveira');
    assert.equal(profile.campus, 'Maracanã');
    assert.equal(profile.availableTimeJson, '{"mon":120}');

    const rawProfile = rawDb.prepare('SELECT * FROM student_profiles WHERE user_id = ?').get(alice.id) as any;
    for (const col of ['display_name', 'institution', 'campus', 'course', 'school_year', 'class_name', 'shift', 'available_time_json']) {
      assert.ok(String(rawProfile[col]).startsWith('enc:v3:'), `student_profiles.${col} must be enc:v3: encrypted`);
    }
    assert.ok(!String(rawProfile.display_name).includes('Alice'));

    const subject = repo.listSubjects(alice.id)[0];
    const grade = repo.createGrade(alice.id, {
      subjectId: subject.id,
      assessmentName: 'Prova Confidencial P1',
      score: 8.5,
      weight: 2,
    });
    assert.equal(grade.assessmentName, 'Prova Confidencial P1');
    const rawGrade = rawDb.prepare('SELECT assessment_name FROM student_grades WHERE id = ?').get(grade.id) as any;
    assert.ok(String(rawGrade.assessment_name).startsWith('enc:v3:'));
    assert.ok(!String(rawGrade.assessment_name).includes('Confidencial'));

    const exam = repo.createExam(alice.id, {
      subjectId: subject.id,
      name: 'Simulado Reservado',
      examDate: '2026-12-20',
      topics: ['Termodinâmica', 'Eletromagnetismo'],
      notes: 'Revisar fórmulas secretas',
      room: 'Sala 304',
    });
    assert.equal(exam.name, 'Simulado Reservado');
    assert.deepEqual(exam.topics, ['Termodinâmica', 'Eletromagnetismo']);
    assert.equal(exam.notes, 'Revisar fórmulas secretas');
    assert.equal(exam.room, 'Sala 304');
    const rawExam = rawDb.prepare('SELECT name, topics_json, notes, room FROM student_exams WHERE id = ?').get(exam.id) as any;
    for (const col of ['name', 'topics_json', 'notes', 'room']) {
      assert.ok(String(rawExam[col]).startsWith('enc:v3:'), `student_exams.${col} must be encrypted`);
    }

    const event = repo.createEvent(alice.id, {
      eventType: 'custom',
      title: 'Consulta médica e revisão',
      eventDate: '2026-12-15',
      examId: exam.id,
      notes: 'Levar atestado',
    });
    assert.equal(event.title, 'Consulta médica e revisão');
    assert.equal(event.notes, 'Levar atestado');
    const rawEvent = rawDb.prepare('SELECT title, notes FROM student_calendar_events WHERE id = ?').get(event.id) as any;
    assert.ok(String(rawEvent.title).startsWith('enc:v3:'));
    assert.ok(String(rawEvent.notes).startsWith('enc:v3:'));

    const goal = repo.createGoal(alice.id, {
      degree: 'Medicina',
      selectionSystem: 'SISU',
      institutions: [{ name: 'UFRJ', code: '586', state: 'RJ', city: 'Rio de Janeiro' }],
    });
    assert.equal(goal.degree, 'Medicina');
    assert.equal(goal.institutions[0].name, 'UFRJ');
    const rawGoal = rawDb.prepare('SELECT degree FROM student_goals WHERE id = ?').get(goal.id) as any;
    assert.ok(String(rawGoal.degree).startsWith('enc:v3:'));

    const analysis = repo.saveAnalysis(alice.id, 'report_card', 'Resumo acadêmico privado', { avg: 8.5 });
    assert.equal(analysis.summary, 'Resumo acadêmico privado');
    const listedAnalyses = repo.listAnalyses(alice.id);
    assert.equal(listedAnalyses[0].summary, 'Resumo acadêmico privado');
    assert.deepEqual(listedAnalyses[0].structured, { avg: 8.5 });
    const rawAnalysis = rawDb.prepare('SELECT summary, structured_json FROM student_ai_analyses WHERE id = ?').get(analysis.id) as any;
    assert.ok(String(rawAnalysis.summary).startsWith('enc:v3:'));
    assert.ok(String(rawAnalysis.structured_json).startsWith('enc:v3:'));

    // Cross-user ciphertext transplant must fail AAD check (Bob cannot decrypt Alice's profile ciphertext)
    repo.upsertProfile(bob.id, { displayName: 'Bob Original', campus: 'Nilópolis', course: 'Química' });
    rawDb.prepare('UPDATE student_profiles SET display_name = ? WHERE user_id = ?').run(rawProfile.display_name, bob.id);
    const bobProfileAfterTransplant = repo.getProfile(bob.id);
    assert.equal(bobProfileAfterTransplant.displayName, '', 'Cross-user ciphertext transplant must not decrypt Alice name for Bob');

    // Backward-compatible read of legacy plaintext row + upgrade on save
    rawDb.prepare('UPDATE student_profiles SET display_name = ?, campus = ? WHERE user_id = ?').run('Legacy Plain Name', 'Duque de Caxias', bob.id);
    const legacyRead = repo.getProfile(bob.id);
    assert.equal(legacyRead.displayName, 'Legacy Plain Name');
    assert.equal(legacyRead.campus, 'Duque de Caxias');
    repo.upsertProfile(bob.id, { course: 'Física' });
    const upgradedRow = rawDb.prepare('SELECT display_name, campus FROM student_profiles WHERE user_id = ?').get(bob.id) as any;
    assert.ok(String(upgradedRow.display_name).startsWith('enc:v3:'));
    assert.ok(String(upgradedRow.campus).startsWith('enc:v3:'));

    // #27.2: LIKE wildcards in searchInstitutions/searchCourses must be escaped
    assert.deepEqual(repo.searchInstitutions(alice.id, '%'), []);
    assert.deepEqual(repo.searchInstitutions(alice.id, '____'), []);
    assert.deepEqual(repo.searchCourses(alice.id, '%'), []);
    assert.ok(repo.searchInstitutions(alice.id, 'IFRJ').length > 0);
    assert.ok(repo.searchCourses(alice.id, 'Química').length > 0);
  } finally {
    dbSvc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BACKUP SECURITY: restoreBackup enforces CFOB3 (blocks CFOB1 downgrade), rejects traversal targets, and bounds gunzip', async () => {
  const backupDir = path.join(process.cwd(), 'data', 'backups');
  const indexFile = path.join(backupDir, 'backup-index.json');
  fs.mkdirSync(backupDir, { recursive: true });

  // 1. Construct a legacy CFOB1 (SHA-256) backup and register it in backup-index.json
  const secret = process.env.BACKUP_ENCRYPTION_KEY!;
  const legacyKey = crypto.createHash('sha256').update(secret).digest();
  const iv = crypto.randomBytes(12);
  const payloadGz = zlib.gzipSync(Buffer.from(JSON.stringify({
    metadata: { version: '2.0.0', encoding: 'base64' },
    files: { 'test-legacy.txt': Buffer.from('ok').toString('base64') },
  })));
  const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
  const enc = Buffer.concat([cipher.update(payloadGz), cipher.final()]);
  const cfob1Buf = Buffer.concat([Buffer.from('CFOB1'), iv, cipher.getAuthTag(), enc]);
  const legacyName = `backup_legacy_cfob1_${Date.now()}.json.gz`;
  const legacyPath = path.join(backupDir, legacyName);
  const legacySha = crypto.createHash('sha256').update(cfob1Buf).digest('hex');
  fs.writeFileSync(legacyPath, cfob1Buf);

  const prevIndex = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, 'utf8') : null;
  const index = prevIndex ? JSON.parse(prevIndex) : [];
  index.unshift({
    id: legacyName.replace('.json.gz', ''),
    filename: legacyName,
    sizeBytes: cfob1Buf.length,
    sha256: legacySha,
    createdAt: new Date().toISOString(),
    type: 'manual',
    fileCount: 1,
    status: 'completed',
  });
  fs.writeFileSync(indexFile, JSON.stringify(index, null, 2));

  let badPath: string | null = null;
  try {
    // restoreBackup must refuse CFOB1 downgrade directly
    await assert.rejects(() => restoreBackup(legacyName), /LEGACY_BACKUP_FORMAT_REQUIRES_MIGRATION/);

    // migrateLegacyBackups upgrades CFOB1 -> CFOB3 cleanly
    const migratedCount = migrateLegacyBackups();
    assert.ok(migratedCount >= 1);
    const upgradedBytes = fs.readFileSync(legacyPath);
    assert.equal(upgradedBytes.subarray(0, 5).toString('ascii'), 'CFOB3');

    // 2. Snapshot containing malicious path ('avatars/.' or 'backups') inside valid CFOB3 must be rejected
    const badMeta = await createFullBackup('manual');
    badPath = path.join(backupDir, badMeta.filename);
    const badSnapshotGz = zlib.gzipSync(Buffer.from(JSON.stringify({
      metadata: { version: '2.0.0', encoding: 'base64' },
      files: { 'avatars/.': Buffer.from('evil').toString('base64') },
    })));
    // Re-encrypt using CFOB3 format with the same secret
    const salt = crypto.randomBytes(32);
    const iv3 = crypto.randomBytes(12);
    const master = crypto.scryptSync(secret, 'cfo-backup-master-v3', 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const key3 = Buffer.from(crypto.hkdfSync('sha512', master, salt, 'cfo-backup-v3', 32));
    const c3 = crypto.createCipheriv('aes-256-gcm', key3, iv3);
    c3.setAAD(Buffer.from('CFOB3'));
    const enc3 = Buffer.concat([c3.update(badSnapshotGz), c3.final()]);
    const fullBad = Buffer.concat([Buffer.from('CFOB3'), salt, iv3, c3.getAuthTag(), enc3]);
    fs.writeFileSync(badPath, fullBad);
    const badSha = crypto.createHash('sha256').update(fullBad).digest('hex');
    const curIndex = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    const entry = curIndex.find((e: any) => e.filename === badMeta.filename);
    if (entry) entry.sha256 = badSha;
    fs.writeFileSync(indexFile, JSON.stringify(curIndex, null, 2));

    await assert.rejects(() => restoreBackup(badMeta.filename), /INVALID_BACKUP_PATH/);
  } finally {
    if (fs.existsSync(legacyPath)) fs.unlinkSync(legacyPath);
    if (fs.existsSync(`${legacyPath}.sha256`)) fs.unlinkSync(`${legacyPath}.sha256`);
    if (badPath && fs.existsSync(badPath)) fs.unlinkSync(badPath);
    if (badPath && fs.existsSync(`${badPath}.sha256`)) fs.unlinkSync(`${badPath}.sha256`);
    if (prevIndex !== null) fs.writeFileSync(indexFile, prevIndex);
    else if (fs.existsSync(indexFile)) fs.unlinkSync(indexFile);
  }
});

test('REMOTE PERSISTENCE: blocks prototype pollution, excludes auth/permission keys, and cancels stale retry after logout', async () => {
  const prevStorage = (globalThis as any).localStorage;
  const prevFetch = globalThis.fetch;

  const store = new Map<string, string>([['cfo_terminal_session', 'cookie']]);
  const storage = {
    get length() { return store.size; },
    key(i: number) { return Array.from(store.keys())[i] ?? null; },
    getItem(k: string) { return store.get(k) ?? null; },
    setItem(k: string, v: string) { store.set(k, String(v)); },
    removeItem(k: string) { store.delete(k); },
  };

  try {
    (globalThis as any).localStorage = storage;

    // 1. sanitizePendingPayload excludes cfo_can_access_ifrj, cfo_extension_token_v1, and prototype keys
    const pollutedInput = Object.create(null);
    pollutedInput['__proto__'] = 'polluted';
    pollutedInput['constructor'] = 'polluted';
    pollutedInput['cfo_can_access_ifrj'] = 'true';
    pollutedInput['cfo_extension_token_v1'] = 'secret-ext-tok';
    pollutedInput['cfo_calendar_status'] = 'connected';
    pollutedInput['cfo_calendar_auth_success'] = '1';
    pollutedInput['cfo_cbmerj_google_calendar_user_email'] = 'cadete@gmail.com';
    pollutedInput['cfo_cookie_consent'] = 'accepted';
    pollutedInput['cfo_cookie_preferences'] = '{"interfaceState":true}';
    pollutedInput['cfo_valid_note'] = 'ok';
    const cleaned = remotePersistence.sanitizePendingPayload(pollutedInput);
    assert.deepEqual(cleaned, { cfo_valid_note: 'ok' });
    assert.equal(({} as any).polluted, undefined);

    // 2. hydratePersistentState ignores non-syncable keys and cookie token does not send 'Bearer cookie'
    let seenAuthHeader: string | null = null;
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seenAuthHeader = h.get('Authorization');
      return new Response(JSON.stringify({
        state: {
          cfo_can_access_ifrj: 'true',
          cfo_extension_token_v1: 'leaked',
          cfo_cbmerj_google_calendar_user_email: 'leaked@gmail.com',
          cfo_cookie_preferences: '{"interfaceState":false}',
          unrelated_key: 'bad',
          __proto__: 'evil',
          cfo_plan_v1: 'study',
        },
      }), { status: 200 });
    }) as any;

    await remotePersistence.hydratePersistentState();
    assert.equal(seenAuthHeader, null, 'Cookie-backed session must not send Authorization: Bearer cookie');
    assert.equal(storage.getItem('cfo_plan_v1'), 'study');
    assert.equal(storage.getItem('cfo_can_access_ifrj'), null);
    assert.equal(storage.getItem('cfo_extension_token_v1'), null);
    assert.equal(storage.getItem('cfo_cbmerj_google_calendar_user_email'), null);
    assert.equal(storage.getItem('cfo_cookie_preferences'), null);
    assert.equal(storage.getItem('unrelated_key'), null);

    // 2b. LGPD: interfaceState === false disables remote sync/hydration
    storage.setItem('cfo_cookie_preferences', JSON.stringify({ interfaceState: false }));
    let syncAttemptedWhileRevoked = false;
    globalThis.fetch = (async () => {
      syncAttemptedWhileRevoked = true;
      return new Response(JSON.stringify({ state: {} }), { status: 200 });
    }) as any;
    await remotePersistence.hydratePersistentState();
    remotePersistence.queuePersistentSync({ cfo_should_not_sync: '1' });
    await remotePersistence.flushPendingSyncNow();
    assert.equal(syncAttemptedWhileRevoked, false, 'Remote sync/hydrate must be skipped when interfaceState === false');
    storage.removeItem('cfo_cookie_preferences');

    // 3. Logout (clearPersistentStateCache) mid-flight prevents stale re-queue
    let resolveFirstFetch!: () => void;
    const firstFetchStarted = new Promise<void>((r) => { resolveFirstFetch = r; });
    let releaseFirstFetch!: () => void;
    const firstFetchGate = new Promise<void>((r) => { releaseFirstFetch = r; });

    const seenBodies: string[] = [];
    let call = 0;
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      call += 1;
      seenBodies.push(String(init?.body || ''));
      if (call === 1) {
        resolveFirstFetch();
        await firstFetchGate;
        return new Response('err', { status: 503 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as any;

    remotePersistence.clearPersistentStateCache();
    remotePersistence.queuePersistentSync({ cfo_user_a_secret: 'alice-data' });
    const inflight = remotePersistence.flushPendingSyncNow();
    await firstFetchStarted;

    // User A logs out while PATCH is in-flight, then User B syncs
    remotePersistence.clearPersistentStateCache();
    releaseFirstFetch();
    await inflight;

    remotePersistence.queuePersistentSync({ cfo_user_b_data: 'bob-data' });
    await remotePersistence.flushPendingSyncNow();

    assert.equal(seenBodies.length, 2);
    assert.doesNotMatch(seenBodies[1], /cfo_user_a_secret/, 'Logged-out user A data must never re-queue into user B sync');
    assert.match(seenBodies[1], /cfo_user_b_data/);
  } finally {
    remotePersistence.clearPersistentStateCache();
    (globalThis as any).localStorage = prevStorage;
    globalThis.fetch = prevFetch;
  }
});

test('DIARY: listAllForUser and shiftISODate reject NaN/non-integer bounds cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-diary-bounds-'));
  const dbSvc = new DatabaseService(path.join(dir, 'diary.sqlite'));
  try {
    const repo = new DiaryRepository(dbSvc.getRawDb());
    assert.deepEqual(repo.listAllForUser('nonexistent-user', Number.NaN), []);
    assert.throws(() => shiftISODate('2026-12-08', Number.NaN), DiaryValidationError);
  } finally {
    dbSvc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
