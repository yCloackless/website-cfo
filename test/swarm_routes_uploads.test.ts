process.env.NODE_ENV = 'test';

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { DatabaseSync } from 'node:sqlite';
import { DatabaseService } from '../src/db/database';
import { UserRepository, UploadedFileRepository } from '../src/db/repositories';
import { AnkiRepository } from '../src/db/ankiRepository';
import { createAnkiRouter } from '../src/routes/ankiRouter';
import { createMathRouter } from '../src/routes/mathRouter';
import { AnkiApkgService } from '../src/services/anki/ankiApkgService';
import { AnkiRenderer } from '../src/services/anki/ankiRenderer';
import { SecureUploadService } from '../src/services/secureUploadService';
import { saveUserAvatar, toPublicAvatarUrl, decodeAvatarDataUrl } from '../src/services/avatarService';
import { compressPdfBuffer, decompressPdfBuffer } from '../src/services/exam/examPdfStorage';
import { ExamService } from '../src/services/examService';

test('ankiRouter: handles NaN query params, validates flags, bounds batch/notes, and blocks unsafe media params', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-swarm-anki-'));
  const dbService = new DatabaseService(path.join(tempDir, 'anki.sqlite'));
  const rawDb = dbService.getRawDb();
  const userRepo = new UserRepository(rawDb);
  const ankiRepo = new AnkiRepository(rawDb);
  const user = userRepo.create({ username: 'swarm_u1', email: 'swarm1@cfo.test', passwordHash: 'hash' });
  const nts = ankiRepo.ensureDefaultNoteTypes(user.id);
  const deck = ankiRepo.createDeck(user.id, { name: 'Física' });
  const created = ankiRepo.createNote(user.id, {
    deckId: deck.id,
    notetypeId: nts[0].id,
    fields: ['Pergunta', 'Resposta'],
  });

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/anki', createAnkiRouter((req: any, _res: any, next: any) => {
    req.user = { userId: user.id, username: user.username };
    next();
  }, () => ankiRepo));

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}/api/anki`;

  try {
    const sqRes = await fetch(`${baseUrl}/study-queue?limit=notanumber`);
    assert.equal(sqRes.status, 200);

    const brRes = await fetch(`${baseUrl}/browser?limit=abc&offset=xyz`);
    assert.equal(brRes.status, 200);

    const badFlagRes = await fetch(`${baseUrl}/cards/${created.cards[0].id}/flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flag: 99 }),
    });
    assert.equal(badFlagRes.status, 400);

    const badBatchRes = await fetch(`${baseUrl}/notes/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deckId: deck.id, notes: [null] }),
    });
    assert.equal(badBatchRes.status, 400);

    const badTagsRes = await fetch(`${baseUrl}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deckId: deck.id,
        notetypeId: nts[0].id,
        fields: ['F', 'B'],
        tags: [123],
      }),
    });
    assert.equal(badTagsRes.status, 400);

    const dotMediaRes = await fetch(`${baseUrl}/media/a..b.png`);
    assert.equal(dotMediaRes.status, 400);

    const giantMediaRes = await fetch(`${baseUrl}/media/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: 'A'.repeat(7 * 1024 * 1024), filename: 'big.png' }),
    });
    assert.equal(giantMediaRes.status, 400);

    const badApkgRes = await fetch(`${baseUrl}/import-apkg`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base64Data: 'bm90LWEtemlw' }),
    });
    assert.equal(badApkgRes.status, 400);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    dbService.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('AnkiApkgService: rejects SQLite views masquerading as tables and caps cumulative media zip bombs', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-swarm-apkg-'));
  try {
    // 1. SQLite with a VIEW instead of a real notes table
    const dbPath = path.join(tempDir, 'view.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE col (id integer primary key, models text, decks text);
      CREATE TABLE cards (id integer primary key, nid integer, did integer);
      CREATE VIEW notes AS SELECT 1 AS id, 1 AS mid, 'Q\x1fA' AS flds, '' AS tags;
      INSERT INTO col (id, models, decks) VALUES (1, '{}', '{"1":{"name":"Default"}}');
    `);
    db.close();
    const viewZip = new JSZip();
    viewZip.file('collection.anki2', fs.readFileSync(dbPath));
    const viewBuf = await viewZip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(() => AnkiApkgService.parseApkg(viewBuf), /INVALID_APKG/);

    // 2. Cumulative media zip bomb cap (50MB total across 15 entries of 4MB each = 60MB > 50MB)
    const realDbPath = path.join(tempDir, 'real.sqlite');
    const realDb = new DatabaseSync(realDbPath);
    realDb.exec(`
      CREATE TABLE col (id integer primary key, models text, decks text);
      CREATE TABLE notes (id integer primary key, mid integer, flds text, tags text);
      CREATE TABLE cards (id integer primary key, nid integer, did integer);
      INSERT INTO col (id, models, decks) VALUES (1, '{}', '{"1":{"name":"Default"}}');
      INSERT INTO notes (id, mid, flds, tags) VALUES (1, 1, 'Q\x1fA', '');
      INSERT INTO cards (id, nid, did) VALUES (1, 1, 1);
    `);
    realDb.close();

    const bombZip = new JSZip();
    bombZip.file('collection.anki2', fs.readFileSync(realDbPath));
    const mediaMap: Record<string, string> = { __proto__: 'evil.png' };
    const fourMbPng = Buffer.alloc(4 * 1024 * 1024);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fourMbPng, 0);
    for (let i = 0; i < 15; i++) {
      mediaMap[String(i)] = `img_${i}.png`;
      bombZip.file(String(i), fourMbPng);
    }
    bombZip.file('media', JSON.stringify(mediaMap));
    const bombBuf = await bombZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const parsed = await AnkiApkgService.parseApkg(bombBuf);
    const totalBytes = parsed.mediaFiles.reduce((sum, f) => sum + f.buffer.length, 0);
    assert.ok(totalBytes <= 50 * 1024 * 1024, `Total media bytes (${totalBytes}) must be <= 50MB`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('AnkiRenderer: empty templates and unsafe image schemes are handled safely', () => {
  const emptyRendered = AnkiRenderer.renderCard(
    {
      id: 'n1', userId: 'u1', notetypeId: 'nt1', guid: 'g1',
      fields: ['F', 'B'], tags: ['<script>x</script>'], importance: 'normal',
      createdAt: '', updatedAt: '',
    },
    {
      id: 'nt1', userId: 'u1', name: 'Empty', kind: 'standard',
      css: '', isSystem: false, fields: [], templates: [],
      createdAt: '', updatedAt: '',
    }
  );
  assert.equal(emptyRendered.questionHtml, '');

  const rewritten = AnkiRenderer.rewriteMediaUrls('<img src="javascript:alert(1)">');
  assert.ok(!rewritten.includes('/api/anki/media/'));
  const sanitized = AnkiRenderer.sanitizeCardHtml(rewritten);
  assert.ok(!sanitized.includes('javascript:'));
});

test('SecureUploadService: ClamAV FOUND containing "OK" is flagged infected and SVG polyglots are blocked', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-swarm-upload-'));
  const dbService = new DatabaseService(path.join(tempDir, 'up.sqlite'));
  const fileRepo = new UploadedFileRepository(dbService.getRawDb());
  const svc = new SecureUploadService(fileRepo, undefined, {
    quarantineDir: path.join(tempDir, 'q'),
    vaultDir: path.join(tempDir, 'v'),
  });

  // Mock ClamAV socket returning a threat name containing "OK"
  const clamServer = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      if (chunk.includes(Buffer.from([0, 0, 0, 0]))) {
        socket.end('stream: Trojan.OK.Agent FOUND\0');
      }
    });
  });
  await new Promise<void>((resolve) => clamServer.listen(0, '127.0.0.1', resolve));
  const clamPort = (clamServer.address() as any).port;

  const prevHost = process.env.CLAMAV_HOST;
  const prevPort = process.env.CLAMAV_PORT;
  try {
    process.env.CLAMAV_HOST = '127.0.0.1';
    process.env.CLAMAV_PORT = String(clamPort);
    const scanRes = await svc.scanForMalware(Buffer.from('benign payload'));
    assert.equal(scanRes.isClean, false);
    assert.equal(scanRes.scanner, 'ClamAV');
    assert.match(scanRes.threatName || '', /Trojan\.OK\.Agent/);

    delete process.env.CLAMAV_HOST;
    const svgPolyglot = Buffer.from('%PDF-1.4\n<svg onload="alert(1)">\n%%EOF');
    const polyScan = await svc.scanForMalware(svgPolyglot);
    assert.equal(polyScan.isClean, false);
    assert.equal(polyScan.threatName, 'EMBEDDED_HTML_SCRIPT_TAG');

    const longNameCheck = svc.validateFileBuffer(Buffer.from('%PDF-1.4\n%%EOF'.padEnd(40, ' ')), `${'a'.repeat(256)}.pdf`, 'application/pdf');
    assert.equal(longNameCheck.valid, false);
  } finally {
    if (prevHost === undefined) delete process.env.CLAMAV_HOST; else process.env.CLAMAV_HOST = prevHost;
    if (prevPort === undefined) delete process.env.CLAMAV_PORT; else process.env.CLAMAV_PORT = prevPort;
    await new Promise<void>((resolve) => clamServer.close(() => resolve()));
    dbService.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('avatarService: blocks unsafe extensions and javascript: URIs', () => {
  assert.throws(() => saveUserAvatar('u1', Buffer.from('abc'), 'svg'), /INVALID_AVATAR_EXTENSION/);
  assert.equal(toPublicAvatarUrl('u1', 'javascript:alert(1)'), null);
  assert.equal(toPublicAvatarUrl('u1', '//evil.example/a.png'), null);
  assert.equal(toPublicAvatarUrl('u1', 'https://cdn.example.com/a.png'), 'https://cdn.example.com/a.png');
  assert.equal(decodeAvatarDataUrl(`data:image/png;base64,${'A'.repeat(5 * 1024 * 1024)}`), null);
});

test('examPdfStorage & ExamService: bounds gzip decompression and coordinates', async () => {
  // Normal roundtrip still works
  const sample = Buffer.from('%PDF-1.4\n' + 'hello '.repeat(200) + '\n%%EOF');
  const { buffer: gz, isCompressed } = compressPdfBuffer(sample);
  assert.equal(isCompressed, true);
  assert.deepEqual(decompressPdfBuffer(gz), sample);

  // ExamService geometry validation rejects NaN/Infinity
  const svc = Object.create(ExamService.prototype) as ExamService;
  (svc as any).examQuestionRepo = { findById: () => ({ id: 'q1', examId: 'e1', questionNumber: 1 }) };
  (svc as any).examPaperRepo = { findById: () => ({ id: 'e1', fileId: 'f1' }) };
  (svc as any).fileRepo = { findById: () => ({ id: 'f1', storagePath: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json') }) };

  await assert.rejects(
    () => svc.cropQuestionSegment({
      questionId: 'q1',
      page: 1,
      x: Number.NaN,
      y: 0,
      width: 100,
      height: 100,
      userId: 'u1',
    }),
    /INVALID_BOUNDING_BOX_DIMENSIONS/
  );

  const badPage = await svc.renderFullPageForReview('e1', Number.NaN);
  assert.equal(badPage.success, false);
  assert.equal(badPage.error, 'INVALID_PAGE_NUMBER');
});

test('mathRouter: enforces LGPD ai_processing consent revocation on /solve and /solve-image', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/math', createMathRouter(
    (req: any, _res: any, next: any) => {
      req.user = { userId: 'revoked-user', role: 'cadet' };
      next();
    },
    (userId) => userId === 'revoked-user'
  ));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  try {
    const solveRes = await fetch(`http://127.0.0.1:${port}/api/math/solve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expression: '2+2', preferLocal: false }),
    });
    assert.equal(solveRes.status, 200);
    const solveJson: any = await solveRes.json();
    assert.equal(solveJson.source, 'local');

    const imgRes = await fetch(`http://127.0.0.1:${port}/api/math/solve-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: Buffer.from('abc').toString('base64') }),
    });
    assert.equal(imgRes.status, 403);
    const imgJson: any = await imgRes.json();
    assert.equal(imgJson.error, 'CONSENT_REQUIRED');
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
