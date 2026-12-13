process.env.NODE_ENV = 'test';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { solveWithLocalEngine } from '../src/services/math/localMathEngine';
import { solveWithWolfram } from '../src/services/math/wolframClient';
import { extractMathFromImage } from '../src/services/math/imageExtractor';
import { sendPasswordResetEmail } from '../src/services/emailService';
import { telemetryService } from '../src/services/telemetryService';
import { isValidNotionPageId } from '../notionBackend';
import { startMillionMatch } from '../src/services/millionGameService';

test('math engine blocks RangeNode DoS, symbolic exponent bypasses, and limit argument injection', () => {
  const rangeRes = solveWithLocalEngine('/matriz sum(1:100000000)');
  assert.equal(rangeRes.ok, false);

  const nestedExp = solveWithLocalEngine('/expandir (x+1)^(2*100)');
  assert.equal(nestedExp.ok, false);

  const doubleParenExp = solveWithLocalEngine('/fatorar (x+1)^((200))');
  assert.equal(doubleParenExp.ok, false);

  const limitInject = solveWithLocalEngine('/limite x, x, 0) + (x+1');
  assert.equal(limitInject.ok, false);

  const badDerivVar = solveWithLocalEngine('/derivar x^2, x} \\text{evil');
  assert.equal(badDerivVar.ok, false);
});

test('emailService rejects header/recipient injection and invalid email addresses', async () => {
  const crlfRes = await sendPasswordResetEmail("victim@example.com\r\nBcc: evil@attacker.com", 'user', '123456');
  assert.equal(crlfRes.sent, false);
  assert.equal(crlfRes.error, 'EMAIL_INVALID_RECIPIENT');

  const multiRes = await sendPasswordResetEmail('a@b.com,c@d.com', 'user', '123456');
  assert.equal(multiRes.sent, false);
  assert.equal(multiRes.error, 'EMAIL_INVALID_RECIPIENT');
});

test('telemetryService rejects NaN/Infinity/negative values, non-string url, and masks PII in paths', () => {
  assert.equal(
    telemetryService.recordVital({ name: 'LCP', value: NaN, rating: 'good', url: '/test' }),
    false
  );
  assert.equal(
    telemetryService.recordVital({ name: 'LCP', value: Infinity, rating: 'good', url: '/test' }),
    false
  );
  assert.equal(
    telemetryService.recordVital({ name: 'LCP', value: -10, rating: 'good', url: '/test' }),
    false
  );
  assert.equal(
    telemetryService.recordVital({ name: 'LCP', value: 1200, rating: 'invalid' as any, url: '/test' }),
    false
  );
  assert.equal(
    telemetryService.recordVital({
      name: 'FCP',
      value: 500,
      rating: 'good',
      url: 'https://user:pass@example.com/profile/alice@example.com/123e4567-e89b-12d3-a456-426614174000?token=secret',
    }),
    true
  );

  const summary = telemetryService.getSummary();
  const keys = Object.keys(summary);
  assert.ok(keys.some((k) => k === 'FCP:/profile/:email/:id'));
  assert.equal(keys.some((k) => k.includes('alice@example.com') || k.includes('secret') || k.includes('user:pass')), false);
});

test('notionBackend isValidNotionPageId rejects encoded traversal, query/header chars, and control bytes', () => {
  assert.equal(isValidNotionPageId('page-1'), true);
  assert.equal(isValidNotionPageId('123e4567-e89b-12d3-a456-426614174000'), true);
  assert.equal(isValidNotionPageId('abc%2f..%2fetc'), false);
  assert.equal(isValidNotionPageId('page&extra=1'), false);
  assert.equal(isValidNotionPageId('page\nX-Test:1'), false);
});

test('auditLogger masks IPv4/IPv6, prunes rotated logs >180d, and redacts extended secrets/PII', async () => {
  const prevCwd = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-audit-logger-'));
  process.chdir(tmpDir);
  try {
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const oldLog = path.join(dataDir, 'audit-2025-01-01.log');
    fs.writeFileSync(oldLog, '{"old":true}\n');
    const oldTime = new Date(Date.now() - 181 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldLog, oldTime, oldTime);

    const { logAuditEvent, readRecentAuditLogs } = await import(`../src/services/auditLogger.ts?t=${Date.now()}`);
    logAuditEvent({
      action: 'TEST_REDACTION',
      actor: 'tester',
      ip: '192.168.10.25',
      details: {
        resetToken: 'secret-reset-token',
        clientSecret: 'super-secret',
        note: 'contact user@example.com',
        jwtField: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature',
        safeCount: 3,
      },
    });
    assert.equal(fs.existsSync(oldLog), false);
    const logs = readRecentAuditLogs(10);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].ip, '192.168.x.x');
    const details = logs[0].details!;
    assert.equal(details.resetToken, undefined);
    assert.equal(details.clientSecret, undefined);
    assert.equal(details.note, 'contact [REDACTED_EMAIL]');
    assert.equal(details.jwtField, '[REDACTED]');
    assert.equal(details.safeCount, 3);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('wolframClient and imageExtractor block external calls when allowExternalAi is false', async () => {
  const prevAppId = process.env.WOLFRAM_APP_ID;
  process.env.WOLFRAM_APP_ID = 'DEMO_KEY_123';
  let fetched = false;
  try {
    const wolframRes = await solveWithWolfram(
      '2+2',
      undefined,
      (async () => {
        fetched = true;
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
      false
    );
    assert.equal(wolframRes, null);
    assert.equal(fetched, false);

    const imgRes = await extractMathFromImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png', 'hint', false);
    assert.equal(imgRes.ok, false);
    assert.match(imgRes.error || '', /ai_processing/);
  } finally {
    if (prevAppId === undefined) delete process.env.WOLFRAM_APP_ID;
    else process.env.WOLFRAM_APP_ID = prevAppId;
  }
});

test('millionGameService bounds oversized topic/focusHint prompt inputs', async () => {
  const store = new Map<string, string>();
  const repo = {
    getValue: (u: string, k: string) => store.get(`${u}:${k}`) ?? null,
    upsertValue: (u: string, k: string, v: string) => {
      store.set(`${u}:${k}`, v);
      return v;
    },
  };
  let capturedPrompt = '';
  const fakeAi = {
    models: {
      generateContent: async (params: any) => {
        capturedPrompt = String(params.contents || '');
        const questions = Array.from({ length: 16 }, (_, i) => ({
          id: `q${i + 1}`,
          level: i + 1,
          block: i < 5 ? 1 : i < 10 ? 2 : i < 15 ? 3 : 4,
          discipline: 'Física',
          statement: `Pergunta ${i + 1}`,
          options: ['A', 'B', 'C', 'D'],
          correctIndex: i % 4,
          explanation: 'Explicação',
          referenceTip: 'Dica',
        }));
        const reserves = [1, 2, 3].map((b) => ({
          id: `r${b}`,
          level: 0,
          block: b,
          discipline: 'Física',
          statement: `Reserva ${b}`,
          options: ['A', 'B', 'C', 'D'],
          correctIndex: 0,
          explanation: 'Explicação',
          referenceTip: 'Dica',
        }));
        return { text: JSON.stringify({ questions, reserves }) };
      },
    },
  };

  const hugeTopic = 'T'.repeat(5000);
  const res = await startMillionMatch({
    repo,
    userId: 'u1',
    topic: hugeTopic,
    focusHint: 'F'.repeat(5000),
    aiClient: fakeAi,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.data.topic.length, 150);
    assert.equal(res.data.focusHint.length, 300);
  }
  assert.equal(capturedPrompt.includes('T'.repeat(200)), false);
});
