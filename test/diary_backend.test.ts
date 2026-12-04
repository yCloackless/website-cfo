process.env.NODE_ENV = 'test';

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseService } from '../src/db/database';
import { UserRepository } from '../src/db/repositories';
import { DiaryRepository } from '../src/db/diaryRepository';
import { createDiaryRouter } from '../src/routes/diaryRouter';
import { createAuthMiddlewares } from '../src/middleware/auth';
import { postgresParams } from '../src/db/postgresSync';

function createDiaryTestContext() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfo-diary-test-'));
  const dbService = new DatabaseService(path.join(dir, 'diary.sqlite'));
  const rawDb = dbService.getRawDb();
  const users = new UserRepository(rawDb);

  const alice = users.create({
    email: 'alice-diary@cfo.test',
    username: 'alice_diary',
    passwordHash: '$2b$12$fixture',
    role: 'cadet',
  });
  const bob = users.create({
    email: 'bob-diary@cfo.test',
    username: 'bob_diary',
    passwordHash: '$2b$12$fixture',
    role: 'cadet',
  });

  const tokenToUser = new Map<string, { userId: string; username: string; role: string }>([
    ['token-alice', { userId: alice.id, username: alice.username, role: alice.role }],
    ['token-bob', { userId: bob.id, username: bob.username, role: bob.role }],
  ]);

  const { requireUserAuth } = createAuthMiddlewares((token?: string | null) => {
    if (!token || !tokenToUser.has(token)) return { valid: false };
    const u = tokenToUser.get(token)!;
    return { valid: true, userId: u.userId, username: u.username, role: u.role };
  });

  const app = express();
  app.use(express.json());
  app.use('/api/diary', createDiaryRouter(requireUserAuth, () => new DiaryRepository(rawDb)));

  return {
    alice,
    bob,
    app,
    dbService,
    rawDb,
    cleanup: () => {
      dbService.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function requestJson(
  app: express.Express,
  method: string,
  reqPath: string,
  options: { token?: string; body?: unknown } = {}
): Promise<{ status: number; data: any }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    const res = await fetch(`http://127.0.0.1:${addr.port}${reqPath}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('diary migration 43 creates study_diary_entries table and indexes without boolean columns', () => {
  const ctx = createDiaryTestContext();
  try {
    const migration = ctx.rawDb
      .prepare('SELECT id, name FROM _migrations WHERE id = 43')
      .get() as { id: number; name: string } | undefined;
    assert.equal(migration?.id, 43);
    assert.equal(migration?.name, '043_study_diary_entries');

    const columns = ctx.rawDb
      .prepare("PRAGMA table_info('study_diary_entries')")
      .all() as Array<{ name: string; type: string }>;
    assert.deepEqual(
      columns.map((c) => c.name),
      [
        'id',
        'user_id',
        'entry_date',
        'title',
        'content',
        'checklist_json',
        'font_style',
        'ink_color',
        'created_at',
        'updated_at',
      ]
    );
    for (const col of columns) {
      assert.notEqual(col.type.toUpperCase(), 'BOOLEAN');
    }

    const indexes = ctx.rawDb
      .prepare("PRAGMA index_list('study_diary_entries')")
      .all() as Array<{ name: string; unique: number }>;
    const indexNames = new Set(indexes.map((idx) => idx.name));
    assert.ok(indexNames.has('idx_study_diary_user_date'));
    assert.ok(indexNames.has('idx_study_diary_user_month'));
  } finally {
    ctx.cleanup();
  }
});

test('diaryRouter rejects unauthenticated requests with 401 on all endpoints', async () => {
  const ctx = createDiaryTestContext();
  try {
    const spreadRes = await requestJson(ctx.app, 'GET', '/api/diary/spread?date=2026-12-03');
    assert.equal(spreadRes.status, 401);

    const monthRes = await requestJson(ctx.app, 'GET', '/api/diary/month?yearMonth=2026-12');
    assert.equal(monthRes.status, 401);

    const putRes = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-12-03', {
      body: { title: 'Teste', content: 'Conteúdo' },
    });
    assert.equal(putRes.status, 401);

    const delRes = await requestJson(ctx.app, 'DELETE', '/api/diary/entry/2026-12-03');
    assert.equal(delRes.status, 401);
  } finally {
    ctx.cleanup();
  }
});

test('diaryRouter validates calendar dates and months strictly', async () => {
  const ctx = createDiaryTestContext();
  try {
    const badDates = [
      '2026-02-30',
      '2026-02-29', // 2026 is not a leap year
      '2026-13-01',
      '2026-04-31',
      '2026-00-10',
      '2026-12-00',
      'not-a-date',
      '2026-12-3',
    ];

    for (const bad of badDates) {
      const s = await requestJson(ctx.app, 'GET', `/api/diary/spread?date=${encodeURIComponent(bad)}`, {
        token: 'token-alice',
      });
      assert.equal(s.status, 400, `spread should reject ${bad}`);
      assert.equal(s.data.error, 'INVALID_DATE');

      const p = await requestJson(ctx.app, 'PUT', `/api/diary/entry/${encodeURIComponent(bad)}`, {
        token: 'token-alice',
        body: { title: 'x' },
      });
      assert.equal(p.status, 400, `PUT should reject ${bad}`);
      assert.equal(p.data.error, 'INVALID_DATE');

      const d = await requestJson(ctx.app, 'DELETE', `/api/diary/entry/${encodeURIComponent(bad)}`, {
        token: 'token-alice',
      });
      assert.equal(d.status, 400, `DELETE should reject ${bad}`);
      assert.equal(d.data.error, 'INVALID_DATE');
    }

    // Leap year 2024-02-29 is valid
    const leapRes = await requestJson(ctx.app, 'GET', '/api/diary/spread?date=2024-02-29', {
      token: 'token-alice',
    });
    assert.equal(leapRes.status, 200);
    assert.equal(leapRes.data.leftDate, '2024-02-28');
    assert.equal(leapRes.data.rightDate, '2024-02-29');

    const badMonths = ['2026-13', '2026-00', '2026-1', '202601', 'invalid'];
    for (const badMonth of badMonths) {
      const m = await requestJson(ctx.app, 'GET', `/api/diary/month?yearMonth=${encodeURIComponent(badMonth)}`, {
        token: 'token-alice',
      });
      assert.equal(m.status, 400, `month should reject ${badMonth}`);
      assert.equal(m.data.error, 'INVALID_MONTH');
    }
  } finally {
    ctx.cleanup();
  }
});

test('diaryRouter enforces validation limits, enums, and blocks mass assignment', async () => {
  const ctx = createDiaryTestContext();
  try {
    const longTitle = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-12-03', {
      token: 'token-alice',
      body: { title: 'a'.repeat(161) },
    });
    assert.equal(longTitle.status, 400);
    assert.equal(longTitle.data.error, 'TITLE_TOO_LONG');

    const longContent = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-12-03', {
      token: 'token-alice',
      body: { content: 'b'.repeat(20001) },
    });
    assert.equal(longContent.status, 400);
    assert.equal(longContent.data.error, 'CONTENT_TOO_LONG');

    const tooManyItems = Array.from({ length: 61 }, (_, i) => ({
      id: `item-${i}`,
      text: `Tarefa ${i}`,
      completed: false,
    }));
    const largeChecklist = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-12-03', {
      token: 'token-alice',
      body: { checklist: tooManyItems },
    });
    assert.equal(largeChecklist.status, 400);
    assert.equal(largeChecklist.data.error, 'CHECKLIST_TOO_LARGE');

    const longChecklistItem = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-12-03', {
      token: 'token-alice',
      body: { checklist: [{ id: '1', text: 'c'.repeat(241), completed: false }] },
    });
    assert.equal(longChecklistItem.status, 400);
    assert.equal(longChecklistItem.data.error, 'CHECKLIST_ITEM_TOO_LONG');

    const badFont = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-12-03', {
      token: 'token-alice',
      body: { fontStyle: 'comic-sans' },
    });
    assert.equal(badFont.status, 400);
    assert.equal(badFont.data.error, 'INVALID_FONT_STYLE');

    const badInk = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-12-03', {
      token: 'token-alice',
      body: { inkColor: 'neon-pink' },
    });
    assert.equal(badInk.status, 400);
    assert.equal(badInk.data.error, 'INVALID_INK_COLOR');

    const badCompleted = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-12-03', {
      token: 'token-alice',
      body: { checklist: [{ id: '1', text: 'Ok', completed: 'yes' }] },
    });
    assert.equal(badCompleted.status, 400);
    assert.equal(badCompleted.data.error, 'INVALID_CHECKLIST_ITEM');

    // Attempt mass assignment: attacker supplies userId, id, createdAt, role, isAdmin
    const injectedId = crypto.randomUUID();
    const massAssignRes = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-12-03', {
      token: 'token-alice',
      body: {
        id: injectedId,
        userId: ctx.bob.id,
        user_id: ctx.bob.id,
        entryDate: '1999-01-01',
        createdAt: '2000-01-01T00:00:00.000Z',
        updatedAt: '2000-01-01T00:00:00.000Z',
        role: 'admin',
        isAdmin: true,
        title: 'Estudo de Física',
        content: 'Termodinâmica e leis dos gases',
        checklist: [{ id: 'chk-1', text: 'Resolver 20 questões', completed: true, extraField: 'ignored' }],
        fontStyle: 'kalam',
        inkColor: 'ink-sepia',
      },
    });
    assert.equal(massAssignRes.status, 200);
    assert.equal(massAssignRes.data.success, true);
    assert.notEqual(massAssignRes.data.entry.id, injectedId);
    assert.equal(massAssignRes.data.entry.entryDate, '2026-12-03');
    assert.notEqual(massAssignRes.data.entry.createdAt, '2000-01-01T00:00:00.000Z');
    assert.deepEqual(massAssignRes.data.entry.checklist, [
      { id: 'chk-1', text: 'Resolver 20 questões', completed: true },
    ]);

    const rawRow = ctx.rawDb
      .prepare('SELECT user_id FROM study_diary_entries WHERE entry_date = ?')
      .get('2026-12-03') as { user_id: string };
    assert.equal(rawRow.user_id, ctx.alice.id);
  } finally {
    ctx.cleanup();
  }
});

test('diaryRouter isolates entries strictly per authenticated user (no IDOR)', async () => {
  const ctx = createDiaryTestContext();
  try {
    const putAlice = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-12-03', {
      token: 'token-alice',
      body: {
        title: 'Anotações confidenciais da Alice',
        content: 'Revisão de Química Orgânica',
        checklist: [{ id: 'a1', text: 'Funções oxigenadas', completed: true }],
        fontStyle: 'cormorant',
        inkColor: 'ink-black',
      },
    });
    assert.equal(putAlice.status, 200);

    // Bob reads spread for same date -> gets empty default entries, never Alice's
    const bobSpread = await requestJson(ctx.app, 'GET', '/api/diary/spread?date=2026-12-03', {
      token: 'token-bob',
    });
    assert.equal(bobSpread.status, 200);
    assert.equal(bobSpread.data.rightEntry.title, '');
    assert.equal(bobSpread.data.rightEntry.content, '');
    assert.equal(bobSpread.data.rightEntry.updatedAt, null);
    assert.deepEqual(bobSpread.data.preferences, { fontStyle: 'caveat', inkColor: 'ink-blue' });

    // Bob reads month summary -> empty
    const bobMonth = await requestJson(ctx.app, 'GET', '/api/diary/month?yearMonth=2026-12', {
      token: 'token-bob',
    });
    assert.equal(bobMonth.status, 200);
    assert.deepEqual(bobMonth.data.days, []);

    // Bob tries to delete Alice's date -> succeeds for Bob (0 rows), Alice's row untouched
    const bobDelete = await requestJson(ctx.app, 'DELETE', '/api/diary/entry/2026-12-03', {
      token: 'token-bob',
    });
    assert.equal(bobDelete.status, 200);

    const aliceSpread = await requestJson(ctx.app, 'GET', '/api/diary/spread?date=2026-12-03', {
      token: 'token-alice',
    });
    assert.equal(aliceSpread.status, 200);
    assert.equal(aliceSpread.data.rightEntry.title, 'Anotações confidenciais da Alice');
  } finally {
    ctx.cleanup();
  }
});

test('spread prev/current day behavior, preferences persistence, month counts, PUT upsert, and DELETE', async () => {
  const ctx = createDiaryTestContext();
  try {
    // 1. Initial empty spread on 2026-03-01 checks month boundary (left = 2026-02-28)
    const emptySpread = await requestJson(ctx.app, 'GET', '/api/diary/spread?date=2026-03-01', {
      token: 'token-alice',
    });
    assert.equal(emptySpread.status, 200);
    assert.equal(emptySpread.data.leftDate, '2026-02-28');
    assert.equal(emptySpread.data.rightDate, '2026-03-01');
    assert.equal(emptySpread.data.leftEntry.updatedAt, null);
    assert.equal(emptySpread.data.rightEntry.updatedAt, null);
    assert.deepEqual(emptySpread.data.preferences, { fontStyle: 'caveat', inkColor: 'ink-blue' });

    // 2. Save entry on 2026-02-28 with custom font & ink
    const savePrev = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-02-28', {
      token: 'token-alice',
      body: {
        title: 'Dia anterior',
        content: 'Estudei Matemática',
        checklist: [
          { id: 'c1', text: 'Matrizes', completed: true },
          { id: 'c2', text: 'Determinantes', completed: false },
        ],
        fontStyle: 'kalam',
        inkColor: 'ink-sepia',
      },
    });
    assert.equal(savePrev.status, 200);
    const firstCreatedAt = savePrev.data.entry.createdAt;
    const firstUpdatedAt = savePrev.data.entry.updatedAt;
    assert.ok(firstCreatedAt);

    // 3. Upsert same date preserves createdAt and updates updatedAt + content
    const updatePrev = await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-02-28', {
      token: 'token-alice',
      body: {
        title: 'Dia anterior atualizado',
        content: 'Estudei Matemática e Física',
        checklist: [
          { id: 'c1', text: 'Matrizes', completed: true },
          { id: 'c2', text: 'Determinantes', completed: true },
        ],
        fontStyle: 'cormorant',
        inkColor: 'ink-sepia',
      },
    });
    assert.equal(updatePrev.status, 200);
    assert.equal(updatePrev.data.entry.createdAt, firstCreatedAt);
    assert.notEqual(updatePrev.data.entry.updatedAt, firstUpdatedAt);
    assert.equal(updatePrev.data.entry.title, 'Dia anterior atualizado');

    // 4. Spread on 2026-03-01 returns updated leftEntry and empty rightEntry inheriting latest preferences
    const spreadAfter = await requestJson(ctx.app, 'GET', '/api/diary/spread?date=2026-03-01', {
      token: 'token-alice',
    });
    assert.equal(spreadAfter.status, 200);
    assert.equal(spreadAfter.data.leftEntry.title, 'Dia anterior atualizado');
    assert.equal(spreadAfter.data.rightEntry.updatedAt, null);
    assert.equal(spreadAfter.data.rightEntry.fontStyle, 'cormorant');
    assert.equal(spreadAfter.data.rightEntry.inkColor, 'ink-sepia');
    assert.deepEqual(spreadAfter.data.preferences, { fontStyle: 'cormorant', inkColor: 'ink-sepia' });

    // 5. Save checklist-only day on 2026-03-05 and empty day on 2026-03-06
    await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-03-05', {
      token: 'token-alice',
      body: {
        title: '   ',
        content: '',
        checklist: [
          { id: 't1', text: 'Simulado UERJ', completed: true },
          { id: 't2', text: 'Redação', completed: false },
          { id: 't3', text: 'Anki', completed: true },
        ],
      },
    });
    await requestJson(ctx.app, 'PUT', '/api/diary/entry/2026-03-06', {
      token: 'token-alice',
      body: { title: '', content: '', checklist: [] },
    });

    // 6. Month summary for 2026-03 includes 2026-03-05 (checklist-only) and excludes empty 2026-03-06 and 2026-02-28
    const marchSummary = await requestJson(ctx.app, 'GET', '/api/diary/month?yearMonth=2026-03', {
      token: 'token-alice',
    });
    assert.equal(marchSummary.status, 200);
    assert.equal(marchSummary.data.yearMonth, '2026-03');
    assert.equal(marchSummary.data.days.length, 1);
    assert.equal(marchSummary.data.days[0].date, '2026-03-05');
    assert.equal(marchSummary.data.days[0].hasContent, false);
    assert.equal(marchSummary.data.days[0].checklistTotal, 3);
    assert.equal(marchSummary.data.days[0].checklistCompleted, 2);

    const febSummary = await requestJson(ctx.app, 'GET', '/api/diary/month?yearMonth=2026-02', {
      token: 'token-alice',
    });
    assert.equal(febSummary.status, 200);
    assert.equal(febSummary.data.days.length, 1);
    assert.equal(febSummary.data.days[0].date, '2026-02-28');
    assert.equal(febSummary.data.days[0].hasContent, true);
    assert.equal(febSummary.data.days[0].checklistTotal, 2);
    assert.equal(febSummary.data.days[0].checklistCompleted, 2);

    // 7. Delete 2026-02-28 removes it from spread and month summary
    const delRes = await requestJson(ctx.app, 'DELETE', '/api/diary/entry/2026-02-28', {
      token: 'token-alice',
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(delRes.data, { success: true, date: '2026-02-28' });

    const febAfterDel = await requestJson(ctx.app, 'GET', '/api/diary/month?yearMonth=2026-02', {
      token: 'token-alice',
    });
    assert.equal(febAfterDel.status, 200);
    assert.deepEqual(febAfterDel.data.days, []);
  } finally {
    ctx.cleanup();
  }
});

test('diaryRepository SQL queries translate cleanly for PostgreSQL parameterized execution', () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const mockPgDb = {
    isPostgres: true,
    prepare(sql: string) {
      return {
        get: (...params: unknown[]) => {
          queries.push({ sql, params });
          return undefined;
        },
        all: (...params: unknown[]) => {
          queries.push({ sql, params });
          return [];
        },
        run: (...params: unknown[]) => {
          queries.push({ sql, params });
          return { changes: 1 };
        },
      };
    },
  };

  const repo = new DiaryRepository(mockPgDb);
  repo.getSpread('user-pg', '2026-12-03');
  repo.getMonthSummary('user-pg', '2026-12');
  repo.deleteEntry('user-pg', '2026-12-03');

  assert.equal(queries.length, 4);
  for (const q of queries) {
    assert.doesNotMatch(q.sql, /sqlite_master|PRAGMA|rowid|datetime\(/i);
    const translated = postgresParams(q.sql, q.params);
    assert.ok(!translated.text.includes('?'));
    assert.equal(translated.values.length, q.params.length);
  }
});
