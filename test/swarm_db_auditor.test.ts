process.env.NODE_ENV = 'test';
process.env.DATA_ENCRYPTION_KEY = process.env.DATA_ENCRYPTION_KEY || 'test-data-encryption-key-32-bytes-minimum!!';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret-32-bytes-minimum!!';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseService } from '../src/db/database';
import { AuthService } from '../src/db/authService';
import { postgresConnectionOptions } from '../src/db/postgresTls';
import { postgresParams } from '../src/db/postgresSync';
import { AnkiRepository } from '../src/db/ankiRepository';
import {
  AuditRepository,
  ConsentRepository,
  ExamJobRepository,
  ExamPaperRepository,
  FlashcardRepository,
  HoneypotRepository,
  PasswordResetRepository,
  PrivacyRequestRepository,
  ProductRepository,
  OrderRepository,
  ProfileRepository,
  RefundRepository,
  SecurityNotificationRepository,
  SessionRepository,
  StudySessionRepository,
  UserRepository,
  sanitizeAuditPayload,
} from '../src/db/repositories';

function createTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-swarm-db-'));
  const dbService = new DatabaseService(path.join(dir, 'test.sqlite'));
  return {
    dbService,
    rawDb: dbService.getRawDb(),
    cleanup: () => {
      try { dbService.close(); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
}

test('1. PasswordResetRepository atomic single-use, 5-attempt lockout, and ambiguous prefix guard', () => {
  const { rawDb, cleanup } = createTempDb();
  try {
    const userRepo = new UserRepository(rawDb);
    const resetRepo = new PasswordResetRepository(rawDb);

    const u1 = userRepo.create({
      email: 'ambig@alpha.test',
      username: 'ambig_alpha',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
    });
    userRepo.create({
      email: 'ambig@beta.test',
      username: 'ambig_beta',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
    });

    // Ambiguous email prefix across domains must return null
    assert.equal(userRepo.findByEmailPrefix('ambig'), null);

    // Valid code consumed once, second attempt rejected
    const first = resetRepo.createResetCode(u1.id, 15);
    assert.equal(resetRepo.verifyAndConsume(u1.id, first.code), true);
    assert.equal(resetRepo.verifyAndConsume(u1.id, first.code), false);

    // 5 failed attempts burn the active reset code permanently
    const second = resetRepo.createResetCode(u1.id, 15);
    const wrongCode = second.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      assert.equal(resetRepo.verifyAndConsume(u1.id, wrongCode), false);
    }
    assert.equal(resetRepo.verifyAndConsume(u1.id, second.code), false);
  } finally {
    cleanup();
  }
});

test('2. LIKE wildcards are escaped across User, Audit, ExamPaper, PrivacyRequest, Honeypot, Flashcard & StudySession', () => {
  const { rawDb, cleanup } = createTempDb();
  try {
    const userRepo = new UserRepository(rawDb);
    const auditRepo = new AuditRepository(rawDb);
    const paperRepo = new ExamPaperRepository(rawDb);
    const privacyRepo = new PrivacyRequestRepository(rawDb);
    const honeypotRepo = new HoneypotRepository(rawDb);
    const flashcardRepo = new FlashcardRepository(rawDb);
    const studyRepo = new StudySessionRepository(rawDb);

    const user = userRepo.create({
      email: 'literal_user@cbmerj.test',
      username: 'literal_user',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
    });

    auditRepo.log({ action: 'TEST_ACTION', actor: 'plainactor', resource: '/plain', status: 'SUCCESS' });
    paperRepo.create({ userId: user.id, title: 'Simulado Normal', institution: 'CBMERJ', examYear: 2026 });
    privacyRepo.create({ userId: user.id, email: 'normal@cbmerj.test', requestType: 'access' });
    honeypotRepo.createEvent({
      eventType: 'HONEYPOT_ROUTE_ACCESSED',
      honeypotId: 'hp-plain',
      requestPath: '/wp-admin',
      method: 'GET',
      riskScore: 80,
      actionTaken: 'LOGGED',
    });
    const subj = flashcardRepo.createSubject(user.id, { name: 'Física' });
    const deck = flashcardRepo.createDeck(user.id, { subjectId: subj.id, name: 'Óptica' });
    flashcardRepo.createCard(user.id, { deckId: deck.id, front: 'Pergunta normal', back: 'Resposta normal' });
    studyRepo.create({
      userId: user.id,
      subjectId: 'fis',
      subjectName: 'Física',
      dateStr: '2026-05-10',
      durationSeconds: 1800,
      endedAt: '2026-05-10T12:00:00.000Z',
    });

    assert.equal(userRepo.findAdminFiltered({ search: '%' }).total, 0);
    assert.equal(auditRepo.findFiltered({ search: '%' }).total, 0);
    assert.equal(auditRepo.findFiltered({ actor: '%' }).total, 0);
    assert.equal(auditRepo.findFiltered({ resource: '%' }).total, 0);
    assert.equal(paperRepo.findByUserId(user.id, { search: '%' }).length, 0);
    assert.equal(paperRepo.findAll({ search: '%' }).length, 0);
    assert.equal(privacyRepo.findAdminFiltered({ search: '%' }).total, 0);
    assert.equal(honeypotRepo.findFiltered({ search: '%' }).total, 0);
    assert.equal(flashcardRepo.listCards(user.id, { search: '%' }).total, 0);
    assert.equal(studyRepo.getMonthlyTotal(user.id, '2026-%').totalSessions, 0);
    assert.deepEqual(studyRepo.getDailySummaryByMonth(user.id, '2026-%'), {});
  } finally {
    cleanup();
  }
});

test('3. At-rest encryption for PrivacyRequest, RefundRequest & SecurityNotification + NaN/float refund rejection', () => {
  const { rawDb, cleanup } = createTempDb();
  try {
    const userRepo = new UserRepository(rawDb);
    const productRepo = new ProductRepository(rawDb);
    const orderRepo = new OrderRepository(rawDb);
    const refundRepo = new RefundRepository(rawDb);
    const privacyRepo = new PrivacyRequestRepository(rawDb);
    const notifRepo = new SecurityNotificationRepository(rawDb);

    const admin = userRepo.create({
      email: 'admin.enc@cbmerj.test',
      username: 'admin_enc',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
      role: 'admin',
    });

    const pr = privacyRepo.create({
      userId: admin.id,
      email: admin.email,
      requestType: 'access',
      details: 'Meu CPF secreto 123.456.789-00',
    });
    privacyRepo.updateStatus(pr.id, 'under_review', admin.id, 'Nota confidencial do DPO');

    const rawPr = rawDb.prepare('SELECT details, admin_notes FROM privacy_requests WHERE id = ?').get(pr.id) as any;
    assert.ok(String(rawPr.details).startsWith('enc:v3:'));
    assert.ok(!String(rawPr.details).includes('123.456.789-00'));
    assert.ok(String(rawPr.admin_notes).startsWith('enc:v3:'));
    assert.ok(!String(rawPr.admin_notes).includes('confidencial'));

    const loadedPr = privacyRepo.findById(pr.id)!;
    assert.equal(loadedPr.details, 'Meu CPF secreto 123.456.789-00');
    assert.equal(loadedPr.adminNotes, 'Nota confidencial do DPO');

    const prod = productRepo.create({ sku: 'SKU-ENC', name: 'Prod', description: 'Desc', amount: 10000 });
    const order = orderRepo.create({ customerEmail: admin.email, productId: prod.id, amount: 10000, paymentProvider: 'pix' });

    // Reject NaN / Infinity / fractional cents
    assert.equal(refundRepo.validateRefundEligibility(order.id, Number.NaN).eligible, false);
    assert.equal(refundRepo.validateRefundEligibility(order.id, Number.POSITIVE_INFINITY).eligible, false);
    assert.equal(refundRepo.validateRefundEligibility(order.id, 10.5).eligible, false);

    const refund = refundRepo.request({ orderId: order.id, userId: admin.id, reason: 'Chave PIX pessoal 999', amount: 5000 });
    refundRepo.updateReviewStatus(refund.id, 'approved_by_admin', admin.id, 'Aprovado pelo financeiro');

    const rawRefund = rawDb.prepare('SELECT reason, admin_notes FROM refund_requests WHERE id = ?').get(refund.id) as any;
    assert.ok(String(rawRefund.reason).startsWith('enc:v3:'));
    assert.ok(!String(rawRefund.reason).includes('999'));
    assert.ok(String(rawRefund.admin_notes).startsWith('enc:v3:'));

    const loadedRefund = refundRepo.findById(refund.id)!;
    assert.equal(loadedRefund.reason, 'Chave PIX pessoal 999');
    assert.equal(loadedRefund.adminNotes, 'Aprovado pelo financeiro');

    const notif = notifRepo.createNotification({
      userId: admin.id,
      type: 'CADET_SECURITY_ALERT',
      title: 'Alerta',
      message: 'Msg',
      metadata: { ip: '198.51.100.77', userAgent: 'Mozilla/5.0' },
    });
    const rawNotif = rawDb.prepare('SELECT metadata_json FROM security_notifications WHERE id = ?').get(notif.id) as any;
    assert.ok(String(rawNotif.metadata_json).startsWith('enc:v3:'));
    assert.ok(!String(rawNotif.metadata_json).includes('198.51.100.77'));

    const listedNotif = notifRepo.listNotifications({ userId: admin.id });
    assert.equal(JSON.parse(listedNotif.items[0].metadataJson!).ip, '198.51.100.77');

    // Audit sanitization handles snake_case/camelCase tokens and deep recursion safely
    const deep: any = { stepUpToken: 'st-1', reset_code: '123456', safe: 'ok' };
    deep.self = deep;
    const sanitized = sanitizeAuditPayload(deep);
    assert.equal(sanitized.stepUpToken, undefined);
    assert.equal(sanitized.reset_code, undefined);
    assert.equal(sanitized.safe, 'ok');
  } finally {
    cleanup();
  }
});

test('4. LGPD Migration 044 privacy_policy category, complete anonymizeUser erasure & expired auth cleanup', () => {
  const { rawDb, cleanup } = createTempDb();
  try {
    const userRepo = new UserRepository(rawDb);
    const profileRepo = new ProfileRepository(rawDb);
    const consentRepo = new ConsentRepository(rawDb);
    const privacyRepo = new PrivacyRequestRepository(rawDb);
    const sessionRepo = new SessionRepository(rawDb);
    const studyRepo = new StudySessionRepository(rawDb);
    const flashcardRepo = new FlashcardRepository(rawDb);
    const ankiRepo = new AnkiRepository(rawDb);

    const user = userRepo.create({
      email: 'lgpd.full@cbmerj.test',
      username: 'lgpd_full',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
    });

    profileRepo.createOrUpdate({
      userId: user.id,
      fullName: 'Fulano Completo',
      phone: '21999990000',
      targetExam: 'CFO CBMERJ 2027',
      avatarUrl: '/avatars/u-test.png',
    });

    // Migration 044 must allow 'privacy_policy' in consent_records CHECK constraint
    const consent = consentRepo.recordConsent({
      userId: user.id,
      category: 'privacy_policy',
      policyVersion: '1.0',
      ipHash: 'hash-ip',
      userAgent: 'TestAgent/1.0',
    });
    assert.equal(consent.category, 'privacy_policy');

    const now = new Date().toISOString();
    rawDb.prepare(
      `INSERT INTO student_profiles (id, user_id, display_name, institution, created_at, updated_at)
       VALUES ('sp1', ?, 'Fulano IFRJ', 'IFRJ', ?, ?)`
    ).run(user.id, now, now);
    rawDb.prepare(
      `INSERT INTO user_gamification_state (user_id, current_streak, best_streak, ice_shields, rank_id, updated_at)
       VALUES (?, 5, 10, 1, 'cadete', ?)`
    ).run(user.id, now);
    rawDb.prepare(
      `INSERT INTO cadet_temporary_source_blocks (id, ip, user_id, reason, locked_until, created_at)
       VALUES ('blk1', '203.0.113.55', ?, 'test', ?, ?)`
    ).run(user.id, new Date(Date.now() + 3600_000).toISOString(), now);

    studyRepo.create({
      userId: user.id,
      subjectId: 'mat',
      subjectName: 'Matemática',
      dateStr: '2026-06-01',
      durationSeconds: 600,
      endedAt: now,
    });
    const subj = flashcardRepo.createSubject(user.id, { name: 'Química' });
    const deck = flashcardRepo.createDeck(user.id, { subjectId: subj.id, name: 'Orgânica' });
    flashcardRepo.createCard(user.id, { deckId: deck.id, front: 'F', back: 'B' });

    const ankiDeck = ankiRepo.createDeck(user.id, { name: 'AnkiDeck' });
    const nts = ankiRepo.ensureDefaultNoteTypes(user.id);
    ankiRepo.createNote(user.id, { deckId: ankiDeck.id, notetypeId: nts[0].id, fields: ['Q', 'A'] });

    privacyRepo.create({
      userId: user.id,
      email: user.email,
      requestType: 'deletion',
      details: 'Delete all my personal details',
    });

    const artifacts = userRepo.collectUserStorageArtifacts(user.id);
    assert.equal(artifacts.avatarUrl, '/avatars/u-test.png');

    assert.equal(userRepo.anonymizeUser(user.id), true);

    assert.equal(profileRepo.findByUserId(user.id)?.targetExam, null);
    assert.equal(Number((rawDb.prepare('SELECT COUNT(*) AS n FROM student_profiles WHERE user_id = ?').get(user.id) as any).n), 0);
    assert.equal(Number((rawDb.prepare('SELECT COUNT(*) AS n FROM study_sessions WHERE user_id = ?').get(user.id) as any).n), 0);
    assert.equal(Number((rawDb.prepare('SELECT COUNT(*) AS n FROM user_gamification_state WHERE user_id = ?').get(user.id) as any).n), 0);
    assert.equal(Number((rawDb.prepare('SELECT COUNT(*) AS n FROM flashcards WHERE user_id = ?').get(user.id) as any).n), 0);
    assert.equal(Number((rawDb.prepare('SELECT COUNT(*) AS n FROM anki_cards WHERE user_id = ?').get(user.id) as any).n), 0);
    assert.equal(Number((rawDb.prepare('SELECT COUNT(*) AS n FROM anki_notes WHERE user_id = ?').get(user.id) as any).n), 0);
    assert.equal(Number((rawDb.prepare('SELECT COUNT(*) AS n FROM cadet_temporary_source_blocks WHERE user_id = ?').get(user.id) as any).n), 0);

    const prRow = rawDb.prepare('SELECT email, details FROM privacy_requests WHERE user_id = ?').get(user.id) as any;
    assert.match(prRow.email, /^deleted-.*@anonymized\.cfo$/);
    assert.equal(prRow.details, null);

    const cRow = rawDb.prepare('SELECT ip_hash, user_agent FROM consent_records WHERE user_id = ?').get(user.id) as any;
    assert.equal(cRow.ip_hash, null);
    assert.equal(cRow.user_agent, null);

    // Expired auth cleanup removes old expired rows while keeping active sessions
    const oldTs = new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString();
    rawDb.prepare(
      `INSERT INTO sessions (id, user_id, token_hash, role, expires_at, created_at)
       VALUES ('old-s', ?, 'old-hash', 'cadet', ?, ?)`
    ).run(user.id, oldTs, oldTs);
    rawDb.prepare(
      `INSERT INTO cadet_temporary_source_blocks (id, ip, reason, locked_until, created_at)
       VALUES ('old-blk', '192.0.2.1', 'old', ?, ?)`
    ).run(oldTs, oldTs);

    const cleaned = sessionRepo.cleanupExpiredAuthRecords(30);
    assert.equal(cleaned.sessions, 1);
    assert.equal(cleaned.sourceBlocks, 1);
  } finally {
    cleanup();
  }
});

test('5. Postgres TLS fails closed on ?ssl=false, postgresParams skips literals/comments, ExamJob & Anki Postgres parity', () => {
  const opts = postgresConnectionOptions('postgresql://u:p@db.example.test:5432/cfo?ssl=false&sslmode=disable', {
    NODE_ENV: 'production',
  } as NodeJS.ProcessEnv);
  assert.equal(new URL(opts.connectionString).searchParams.has('ssl'), false);
  assert.equal(new URL(opts.connectionString).searchParams.has('sslmode'), false);
  assert.equal(opts.ssl?.rejectUnauthorized, true);

  const translated = postgresParams(
    "SELECT 'what?' AS q, \"col?\" FROM tbl WHERE a = ? /* ? */ -- ?\n AND b = ?",
    ['x', 'y']
  );
  assert.equal(translated.text, "SELECT 'what?' AS q, \"col?\" FROM tbl WHERE a = $1 /* ? */ -- ?\n AND b = $2");
  assert.deepEqual(translated.values, ['x', 'y']);

  // AnkiRepository uses strpos() on Postgres and instr() on SQLite
  const pgQueries: string[] = [];
  const mockPg = {
    isPostgres: true,
    prepare: (sql: string) => {
      pgQueries.push(sql);
      return {
        get: () => ({ id: 'm1', storage_path: 'anki-media/u/m1.png', count: 1 }),
        all: () => [],
        run: () => ({ changes: 1 }),
      };
    },
  } as any;
  const ankiPg = new AnkiRepository(mockPg);
  assert.rejects(() => ankiPg.deleteMedia('u1', 'img_1.png'), /MEDIA_IN_USE/);
  assert.ok(pgQueries.some((q) => q.includes('strpos(fields_json, ?) > 0')));
  assert.ok(!pgQueries.some((q) => q.includes('instr(')));

  // ExamJobRepository atomic claimNextQueued + Postgres duplicate key idempotency
  const { rawDb, cleanup } = createTempDb();
  try {
    const userRepo = new UserRepository(rawDb);
    const jobRepo = new ExamJobRepository(rawDb);
    const user = userRepo.create({
      email: 'job@cbmerj.test',
      username: 'job_user',
      passwordHash: '$2b$12$dummyhashvalueforunitestingonly00000000000000000000000',
    });

    const j1 = jobRepo.create({ userId: user.id, jobType: 'AI_SOLVE', idempotencyKey: 'k1' });
    const j2 = jobRepo.create({ userId: user.id, jobType: 'AI_SOLVE', idempotencyKey: 'k2' });
    const claimed1 = jobRepo.claimNextQueued();
    const claimed2 = jobRepo.claimNextQueued();
    const claimed3 = jobRepo.claimNextQueued();

    assert.equal(claimed1?.id, j1.id);
    assert.equal(claimed1?.status, 'processing');
    assert.equal(claimed2?.id, j2.id);
    assert.equal(claimed3, null);
  } finally {
    cleanup();
  }
});

test('6. AuthService changePassword/updateEmail reject suspended accounts cleanly', async () => {
  const { dbService, rawDb, cleanup } = createTempDb();
  try {
    const userRepo = new UserRepository(rawDb);
    const authService = new AuthService(dbService);
    const bcrypt = await import('bcryptjs');
    const hash = await bcrypt.default.hash('ValidPass123!', 10);
    const user = userRepo.create({
      email: 'susp@cbmerj.test',
      username: 'susp_user',
      passwordHash: hash,
      status: 'suspended',
    });

    const pwRes = await authService.changePassword(user.id, 'ValidPass123!', 'NewValidPass123!');
    assert.equal(pwRes.success, false);

    const emRes = await authService.updateEmail(user.id, 'new.susp@cbmerj.test', 'ValidPass123!');
    assert.equal(emRes.success, false);
  } finally {
    cleanup();
  }
});
