import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DIARY_CHECKLIST_ITEMS,
  MAX_DIARY_CHECKLIST_TEXT_LENGTH,
  MAX_DIARY_TITLE_LENGTH,
  clearDiaryDraft,
  createEmptyDiaryEntry,
  formatDiaryCompactDate,
  formatDiaryLongDate,
  formatDiaryWeekday,
  getChecklistStats,
  getDiaryDraftStorageKey,
  getDiaryMonthLabel,
  getMonthCalendarCells,
  hasDiaryEntryContent,
  isValidDiaryDate,
  isValidDiaryMonth,
  mergeEntryWithDraft,
  normalizeDiaryEntry,
  normalizeDiaryFontStyle,
  normalizeDiaryInkColor,
  readDiaryDraft,
  readDiaryPreferences,
  resolveDiaryUserKey,
  shiftDiaryDate,
  shiftDiaryMonth,
  summarizeEntryForMonth,
  writeDiaryDraft,
  writeDiaryPreferences,
  type StorageLike,
} from '../src/services/diaryService.ts';
import { ROUTE_TAB_MAP, TAB_ROUTE_MAP } from '../src/components/TacticalSidebar.tsx';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
  };
}

test('strict calendar date and month validation rejects invalid calendar dates', () => {
  assert.equal(isValidDiaryDate('2026-12-03'), true);
  assert.equal(isValidDiaryDate('2024-02-29'), true);
  assert.equal(isValidDiaryDate('2025-02-29'), false);
  assert.equal(isValidDiaryDate('2026-02-30'), false);
  assert.equal(isValidDiaryDate('2026-13-01'), false);
  assert.equal(isValidDiaryDate('2026-00-10'), false);
  assert.equal(isValidDiaryDate('03-12-2026'), false);
  assert.equal(isValidDiaryDate(''), false);

  assert.equal(isValidDiaryMonth('2026-12'), true);
  assert.equal(isValidDiaryMonth('2026-01'), true);
  assert.equal(isValidDiaryMonth('2026-00'), false);
  assert.equal(isValidDiaryMonth('2026-13'), false);
  assert.equal(isValidDiaryMonth('2026-12-01'), false);
});

test('date and month shifting handles leap years and year boundaries cleanly', () => {
  assert.equal(shiftDiaryDate('2024-03-01', -1), '2024-02-29');
  assert.equal(shiftDiaryDate('2026-03-01', -1), '2026-02-28');
  assert.equal(shiftDiaryDate('2026-12-31', 1), '2027-01-01');
  assert.equal(shiftDiaryDate('2026-01-01', -1), '2025-12-31');

  assert.equal(shiftDiaryMonth('2026-01', -1), '2025-12');
  assert.equal(shiftDiaryMonth('2026-12', 1), '2027-01');
});

test('Portuguese formatting and calendar grid generation are accurate', () => {
  assert.equal(formatDiaryWeekday('2026-12-03'), 'Quinta-feira');
  assert.equal(formatDiaryLongDate('2026-12-03'), '03 de Dezembro de 2026');
  assert.equal(formatDiaryCompactDate('2026-12-03'), '03 Dez 2026');
  assert.equal(getDiaryMonthLabel('2026-12'), 'Dezembro 2026');

  const decCells = getMonthCalendarCells('2026-12');
  assert.ok(decCells.length === 35 || decCells.length === 42);
  const inMonth = decCells.filter((c) => c.inCurrentMonth);
  assert.equal(inMonth.length, 31);
  assert.equal(inMonth[0].date, '2026-12-01');
  assert.equal(inMonth[30].date, '2026-12-31');
});

test('entry normalization, validation caps, and checklist stats work deterministically', () => {
  assert.equal(normalizeDiaryFontStyle('kalam'), 'kalam');
  assert.equal(normalizeDiaryFontStyle('comic-sans'), 'caveat');
  assert.equal(normalizeDiaryInkColor('ink-sepia'), 'ink-sepia');
  assert.equal(normalizeDiaryInkColor('neon-pink'), 'ink-blue');

  const empty = createEmptyDiaryEntry('2026-12-03');
  assert.equal(hasDiaryEntryContent(empty), false);

  const oversized = normalizeDiaryEntry(
    {
      title: 'A'.repeat(MAX_DIARY_TITLE_LENGTH + 50),
      content: 'Estudei Física hoje',
      checklist: Array.from({ length: MAX_DIARY_CHECKLIST_ITEMS + 10 }, (_, idx) => ({
        id: `id_${idx}`,
        text: 'X'.repeat(MAX_DIARY_CHECKLIST_TEXT_LENGTH + 20),
        completed: idx % 2 === 0,
      })),
      fontStyle: 'cormorant',
      inkColor: 'ink-black',
    },
    '2026-12-03'
  );

  assert.equal(oversized.title.length, MAX_DIARY_TITLE_LENGTH);
  assert.equal(oversized.checklist.length, MAX_DIARY_CHECKLIST_ITEMS);
  assert.equal(oversized.checklist[0].text.length, MAX_DIARY_CHECKLIST_TEXT_LENGTH);
  assert.equal(oversized.fontStyle, 'cormorant');
  assert.equal(oversized.inkColor, 'ink-black');
  assert.equal(hasDiaryEntryContent(oversized), true);

  const stats = getChecklistStats([
    { id: '1', text: 'Fazer 20 questões', completed: true },
    { id: '2', text: 'Revisar fórmulas', completed: false },
    { id: '3', text: '   ', completed: true },
  ]);
  assert.deepEqual(stats, { total: 2, completed: 1 });

  const summary = summarizeEntryForMonth({
    ...empty,
    checklist: [
      { id: '1', text: 'Simulado', completed: true },
      { id: '2', text: 'Redação', completed: true },
    ],
  });
  assert.deepEqual(summary, {
    date: '2026-12-03',
    hasContent: true,
    checklistTotal: 2,
    checklistCompleted: 2,
    updatedAt: null,
  });
});

test('per-user optimistic draft cache isolates users and resolves server vs draft timestamps', () => {
  const storage = createMemoryStorage({ cfo_terminal_user: 'Cadete Silva!' });
  const userKey = resolveDiaryUserKey(null, storage);
  assert.equal(userKey, 'cadete_silva_');
  assert.equal(
    getDiaryDraftStorageKey('user-42', '2026-12-03'),
    'cfo_diary_cache_user-42_2026-12-03'
  );

  const entryA = {
    ...createEmptyDiaryEntry('2026-12-03'),
    title: 'Rascunho offline',
    content: 'Anotações pendentes',
  };
  writeDiaryDraft('user-42', '2026-12-03', entryA, true, storage);
  assert.equal(readDiaryDraft('other-user', '2026-12-03', storage), null);

  const loadedDraft = readDiaryDraft('user-42', '2026-12-03', storage);
  assert.ok(loadedDraft);
  assert.equal(loadedDraft.entry.title, 'Rascunho offline');
  assert.equal(loadedDraft.pendingSync, true);

  // Newer server timestamp wins over older local draft
  const olderDraft = {
    entry: entryA,
    savedAt: '2026-12-03T10:00:00.000Z',
    pendingSync: true,
  };
  const newerServer = {
    ...createEmptyDiaryEntry('2026-12-03'),
    id: 'srv-1',
    title: 'Versão da nuvem',
    updatedAt: '2026-12-03T12:00:00.000Z',
  };
  const serverWins = mergeEntryWithDraft(newerServer, olderDraft);
  assert.equal(serverWins.hasPendingDraft, false);
  assert.equal(serverWins.entry.title, 'Versão da nuvem');

  // Newer local pendingSync draft wins over older server version
  const newerDraft = {
    entry: entryA,
    savedAt: '2026-12-03T15:00:00.000Z',
    pendingSync: true,
  };
  const draftWins = mergeEntryWithDraft(newerServer, newerDraft);
  assert.equal(draftWins.hasPendingDraft, true);
  assert.equal(draftWins.entry.title, 'Rascunho offline');

  clearDiaryDraft('user-42', '2026-12-03', storage);
  assert.equal(readDiaryDraft('user-42', '2026-12-03', storage), null);

  writeDiaryPreferences('user-42', { fontStyle: 'cormorant', inkColor: 'ink-sepia' }, storage);
  assert.deepEqual(readDiaryPreferences('user-42', storage), {
    fontStyle: 'cormorant',
    inkColor: 'ink-sepia',
  });
});

test('sidebar routing maps diary cleanly to /diario', () => {
  assert.equal(TAB_ROUTE_MAP.diary, '/diario');
  assert.equal(ROUTE_TAB_MAP['/diario'], 'diary');
});
