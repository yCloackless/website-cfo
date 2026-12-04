import {
  DiaryChecklistItem,
  DiaryEntry,
  DiaryFontStyle,
  DiaryInkColor,
  DiaryMonthDaySummary,
  DiaryMonthResponse,
  DiarySpreadResponse,
} from '../types';
import { apiFetch } from './apiFetch';

export const MAX_DIARY_TITLE_LENGTH = 160;
export const MAX_DIARY_CONTENT_LENGTH = 20000;
export const MAX_DIARY_CHECKLIST_ITEMS = 60;
export const MAX_DIARY_CHECKLIST_TEXT_LENGTH = 240;

export const DIARY_FONT_OPTIONS: Array<{
  id: DiaryFontStyle;
  label: string;
  previewClass: string;
}> = [
  { id: 'caveat', label: 'Caligrafia Fluida', previewClass: 'diary-font-caveat' },
  { id: 'kalam', label: 'Caderno Escolar', previewClass: 'diary-font-kalam' },
  { id: 'cormorant', label: 'Tinteiro Clássico', previewClass: 'diary-font-cormorant' },
];

export const DIARY_INK_OPTIONS: Array<{
  id: DiaryInkColor;
  label: string;
  hex: string;
}> = [
  { id: 'ink-blue', label: 'Azul Caneta', hex: '#1b3b6f' },
  { id: 'ink-black', label: 'Preto Grafite', hex: '#1e2229' },
  { id: 'ink-sepia', label: 'Sépia Antigo', hex: '#4d331f' },
];

const WEEKDAY_NAMES_PT = [
  'Domingo',
  'Segunda-feira',
  'Terça-feira',
  'Quarta-feira',
  'Quinta-feira',
  'Sexta-feira',
  'Sábado',
];

const MONTH_NAMES_PT = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

const MONTH_SHORT_PT = [
  'Jan',
  'Fev',
  'Mar',
  'Abr',
  'Mai',
  'Jun',
  'Jul',
  'Ago',
  'Set',
  'Out',
  'Nov',
  'Dez',
];

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StoredDiaryDraft {
  entry: DiaryEntry;
  savedAt: string;
  pendingSync: boolean;
}

/** Validate a strict YYYY-MM-DD calendar date (rejects impossible dates like 2026-02-30). */
export function isValidDiaryDate(dateStr: string): boolean {
  if (typeof dateStr !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/** Validate a strict YYYY-MM year-month string. */
export function isValidDiaryMonth(yearMonth: string): boolean {
  if (typeof yearMonth !== 'string') return false;
  const match = /^(\d{4})-(\d{2})$/.exec(yearMonth.trim());
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

/** Return today's local date as YYYY-MM-DD. */
export function getTodayDiaryDate(now: Date = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Shift a valid YYYY-MM-DD date by deltaDays using UTC noon arithmetic (DST-safe). */
export function shiftDiaryDate(dateStr: string, deltaDays: number): string {
  const base = isValidDiaryDate(dateStr) ? dateStr : getTodayDiaryDate();
  const [y, m, d] = base.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Shift a valid YYYY-MM month by deltaMonths. */
export function shiftDiaryMonth(yearMonth: string, deltaMonths: number): string {
  const base = isValidDiaryMonth(yearMonth) ? yearMonth : getTodayDiaryDate().slice(0, 7);
  const [y, m] = base.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1 + deltaMonths, 1, 12, 0, 0));
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

/** Format weekday in Portuguese (e.g. "Quinta-feira"). */
export function formatDiaryWeekday(dateStr: string): string {
  if (!isValidDiaryDate(dateStr)) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return WEEKDAY_NAMES_PT[dt.getUTCDay()] || '';
}

/** Format long Portuguese date (e.g. "03 de Dezembro de 2026"). */
export function formatDiaryLongDate(dateStr: string): string {
  if (!isValidDiaryDate(dateStr)) return dateStr;
  const [y, m, d] = dateStr.split('-').map(Number);
  const monthName = MONTH_NAMES_PT[m - 1] || '';
  return `${String(d).padStart(2, '0')} de ${monthName} de ${y}`;
}

/** Format compact button date label (e.g. "03 Dez 2026"). */
export function formatDiaryCompactDate(dateStr: string): string {
  if (!isValidDiaryDate(dateStr)) return dateStr;
  const [y, m, d] = dateStr.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${MONTH_SHORT_PT[m - 1] || ''} ${y}`;
}

/** Format month label in Portuguese (e.g. "Dezembro de 2026"). */
export function getDiaryMonthLabel(yearMonth: string): string {
  if (!isValidDiaryMonth(yearMonth)) return yearMonth;
  const [y, m] = yearMonth.split('-').map(Number);
  return `${MONTH_NAMES_PT[m - 1] || ''} ${y}`;
}

export function getMonthNamesPT(): string[] {
  return [...MONTH_NAMES_PT];
}

export interface CalendarGridCell {
  date: string;
  day: number;
  inCurrentMonth: boolean;
}

/** Build a Sunday-first calendar grid (35 or 42 cells) for a given YYYY-MM. */
export function getMonthCalendarCells(yearMonth: string): CalendarGridCell[] {
  const safeMonth = isValidDiaryMonth(yearMonth) ? yearMonth : getTodayDiaryDate().slice(0, 7);
  const [year, month] = safeMonth.split('-').map(Number);
  const firstDay = new Date(Date.UTC(year, month - 1, 1, 12, 0, 0));
  const startOffset = firstDay.getUTCDay(); // 0 (Sunday) .. 6 (Saturday)
  const daysInMonth = new Date(Date.UTC(year, month, 0, 12, 0, 0)).getUTCDate();
  const totalCells = startOffset + daysInMonth > 35 ? 42 : 35;

  const cells: CalendarGridCell[] = [];
  for (let i = 0; i < totalCells; i += 1) {
    const cellDate = new Date(Date.UTC(year, month - 1, 1 - startOffset + i, 12, 0, 0));
    const cy = cellDate.getUTCFullYear();
    const cm = String(cellDate.getUTCMonth() + 1).padStart(2, '0');
    const cd = cellDate.getUTCDate();
    const dateStr = `${cy}-${cm}-${String(cd).padStart(2, '0')}`;
    cells.push({
      date: dateStr,
      day: cd,
      inCurrentMonth: cy === year && cellDate.getUTCMonth() === month - 1,
    });
  }
  return cells;
}

export function normalizeDiaryFontStyle(value: unknown): DiaryFontStyle {
  if (value === 'caveat' || value === 'kalam' || value === 'cormorant') {
    return value;
  }
  return 'caveat';
}

export function normalizeDiaryInkColor(value: unknown): DiaryInkColor {
  if (value === 'ink-blue' || value === 'ink-black' || value === 'ink-sepia') {
    return value;
  }
  return 'ink-blue';
}

export function normalizeDiaryChecklist(raw: unknown): DiaryChecklistItem[] {
  if (!Array.isArray(raw)) return [];
  const items: DiaryChecklistItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === 'string' && record.id.trim()
      ? record.id.trim().slice(0, 64)
      : `item_${items.length + 1}`;
    const text = typeof record.text === 'string'
      ? record.text.slice(0, MAX_DIARY_CHECKLIST_TEXT_LENGTH)
      : '';
    const completed = Boolean(record.completed);
    items.push({ id, text, completed });
    if (items.length >= MAX_DIARY_CHECKLIST_ITEMS) break;
  }
  return items;
}

export function createEmptyDiaryEntry(
  dateStr: string,
  prefs?: { fontStyle?: DiaryFontStyle; inkColor?: DiaryInkColor }
): DiaryEntry {
  return {
    id: null,
    entryDate: dateStr,
    title: '',
    content: '',
    checklist: [],
    fontStyle: normalizeDiaryFontStyle(prefs?.fontStyle),
    inkColor: normalizeDiaryInkColor(prefs?.inkColor),
    createdAt: null,
    updatedAt: null,
  };
}

export function normalizeDiaryEntry(
  raw: unknown,
  fallbackDate: string,
  prefs?: { fontStyle?: DiaryFontStyle; inkColor?: DiaryInkColor }
): DiaryEntry {
  if (!raw || typeof raw !== 'object') {
    return createEmptyDiaryEntry(fallbackDate, prefs);
  }
  const r = raw as Record<string, unknown>;
  const entryDate = typeof r.entryDate === 'string' && isValidDiaryDate(r.entryDate)
    ? r.entryDate
    : fallbackDate;
  return {
    id: typeof r.id === 'string' ? r.id : null,
    entryDate,
    title: typeof r.title === 'string' ? r.title.slice(0, MAX_DIARY_TITLE_LENGTH) : '',
    content: typeof r.content === 'string' ? r.content.slice(0, MAX_DIARY_CONTENT_LENGTH) : '',
    checklist: normalizeDiaryChecklist(r.checklist),
    fontStyle: normalizeDiaryFontStyle(r.fontStyle ?? prefs?.fontStyle),
    inkColor: normalizeDiaryInkColor(r.inkColor ?? prefs?.inkColor),
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : null,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : null,
  };
}

/** Check whether an entry has any non-empty title, content, or checklist items. */
export function hasDiaryEntryContent(
  entry: Pick<DiaryEntry, 'title' | 'content' | 'checklist'>
): boolean {
  if (entry.title.trim().length > 0) return true;
  if (entry.content.trim().length > 0) return true;
  return entry.checklist.some((item) => item.text.trim().length > 0);
}

/** Compute checklist completion counts for an entry. */
export function getChecklistStats(checklist: DiaryChecklistItem[]): {
  total: number;
  completed: number;
} {
  const nonEmpty = checklist.filter((item) => item.text.trim().length > 0);
  const completed = nonEmpty.filter((item) => item.completed).length;
  return { total: nonEmpty.length, completed };
}

/** Generate a lightweight unique checklist item ID. */
export function createChecklistItemId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `chk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // Ignore storage access failures
  }
  return null;
}

export function sanitizeDiaryUserKey(rawUser?: string | null): string {
  const candidate = (rawUser || '').trim().toLowerCase();
  if (!candidate) return 'default';
  return candidate.replace(/[^a-z0-9_-]/g, '_');
}

export function resolveDiaryUserKey(
  userProfile?: { id?: string; username?: string } | null,
  storage: StorageLike | null = getDefaultStorage()
): string {
  if (userProfile?.id) return sanitizeDiaryUserKey(userProfile.id);
  if (userProfile?.username) return sanitizeDiaryUserKey(userProfile.username);
  try {
    const stored = storage?.getItem('cfo_terminal_user');
    return sanitizeDiaryUserKey(stored);
  } catch {
    return 'default';
  }
}

export function getDiaryDraftStorageKey(userKey: string, dateStr: string): string {
  return `cfo_diary_cache_${sanitizeDiaryUserKey(userKey)}_${dateStr}`;
}

export function getDiaryPrefsStorageKey(userKey: string): string {
  return `cfo_diary_prefs_${sanitizeDiaryUserKey(userKey)}`;
}

export function readDiaryDraft(
  userKey: string,
  dateStr: string,
  storage: StorageLike | null = getDefaultStorage()
): StoredDiaryDraft | null {
  if (!storage || !isValidDiaryDate(dateStr)) return null;
  try {
    const raw = storage.getItem(getDiaryDraftStorageKey(userKey, dateStr));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDiaryDraft> | null;
    if (!parsed || typeof parsed !== 'object' || !parsed.entry) return null;
    return {
      entry: normalizeDiaryEntry(parsed.entry, dateStr),
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : new Date(0).toISOString(),
      pendingSync: Boolean(parsed.pendingSync),
    };
  } catch {
    return null;
  }
}

export function writeDiaryDraft(
  userKey: string,
  dateStr: string,
  entry: DiaryEntry,
  pendingSync: boolean = true,
  storage: StorageLike | null = getDefaultStorage()
): void {
  if (!storage || !isValidDiaryDate(dateStr)) return;
  try {
    const payload: StoredDiaryDraft = {
      entry: normalizeDiaryEntry(entry, dateStr),
      savedAt: new Date().toISOString(),
      pendingSync,
    };
    storage.setItem(getDiaryDraftStorageKey(userKey, dateStr), JSON.stringify(payload));
  } catch {
    // Ignore quota or restricted storage errors
  }
}

export function clearDiaryDraft(
  userKey: string,
  dateStr: string,
  storage: StorageLike | null = getDefaultStorage()
): void {
  if (!storage || !isValidDiaryDate(dateStr)) return;
  try {
    storage.removeItem(getDiaryDraftStorageKey(userKey, dateStr));
  } catch {
    // Ignore storage errors
  }
}

export function readDiaryPreferences(
  userKey: string,
  storage: StorageLike | null = getDefaultStorage()
): { fontStyle: DiaryFontStyle; inkColor: DiaryInkColor } | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(getDiaryPrefsStorageKey(userKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      fontStyle: normalizeDiaryFontStyle(parsed.fontStyle),
      inkColor: normalizeDiaryInkColor(parsed.inkColor),
    };
  } catch {
    return null;
  }
}

export function writeDiaryPreferences(
  userKey: string,
  prefs: { fontStyle: DiaryFontStyle; inkColor: DiaryInkColor },
  storage: StorageLike | null = getDefaultStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(
      getDiaryPrefsStorageKey(userKey),
      JSON.stringify({
        fontStyle: normalizeDiaryFontStyle(prefs.fontStyle),
        inkColor: normalizeDiaryInkColor(prefs.inkColor),
      })
    );
  } catch {
    // Ignore storage errors
  }
}

/**
 * Reconcile a server entry with an optional local draft.
 * Prefers the local draft when it is marked pendingSync and either the server has
 * no record yet or the draft was saved more recently than serverEntry.updatedAt.
 */
export function mergeEntryWithDraft(
  serverEntry: DiaryEntry,
  draft: StoredDiaryDraft | null
): { entry: DiaryEntry; hasPendingDraft: boolean } {
  if (!draft || !draft.pendingSync) {
    return { entry: serverEntry, hasPendingDraft: false };
  }
  const serverTime = serverEntry.updatedAt ? Date.parse(serverEntry.updatedAt) : 0;
  const draftTime = Date.parse(draft.savedAt);
  if (!serverEntry.updatedAt || (Number.isFinite(draftTime) && draftTime > serverTime)) {
    return { entry: draft.entry, hasPendingDraft: true };
  }
  return { entry: serverEntry, hasPendingDraft: false };
}

/** Build an optimistic month summary dot from a live DiaryEntry. */
export function summarizeEntryForMonth(entry: DiaryEntry): DiaryMonthDaySummary {
  const stats = getChecklistStats(entry.checklist);
  return {
    date: entry.entryDate,
    hasContent: hasDiaryEntryContent(entry),
    checklistTotal: stats.total,
    checklistCompleted: stats.completed,
    updatedAt: entry.updatedAt,
  };
}

async function parseJsonOrThrow<T>(response: Response, fallbackMessage: string): Promise<T> {
  const payload = await response.json().catch(() => null) as (T & { error?: string; message?: string }) | null;
  if (!response.ok || !payload) {
    throw new Error(payload?.error || payload?.message || `${fallbackMessage} (${response.status})`);
  }
  return payload;
}

export async function fetchDiarySpread(dateStr: string): Promise<DiarySpreadResponse> {
  const response = await apiFetch(`/api/diary/spread?date=${encodeURIComponent(dateStr)}`);
  const data = await parseJsonOrThrow<DiarySpreadResponse>(response, 'Falha ao carregar páginas do diário');
  const prefs = {
    fontStyle: normalizeDiaryFontStyle(data.preferences?.fontStyle),
    inkColor: normalizeDiaryInkColor(data.preferences?.inkColor),
  };
  const leftDate = isValidDiaryDate(data.leftDate) ? data.leftDate : shiftDiaryDate(dateStr, -1);
  const rightDate = isValidDiaryDate(data.rightDate) ? data.rightDate : dateStr;
  return {
    success: true,
    leftDate,
    rightDate,
    leftEntry: normalizeDiaryEntry(data.leftEntry, leftDate, prefs),
    rightEntry: normalizeDiaryEntry(data.rightEntry, rightDate, prefs),
    preferences: prefs,
  };
}

export async function fetchDiaryMonth(yearMonth: string): Promise<DiaryMonthResponse> {
  const response = await apiFetch(`/api/diary/month?yearMonth=${encodeURIComponent(yearMonth)}`);
  const data = await parseJsonOrThrow<DiaryMonthResponse>(response, 'Falha ao carregar resumo mensal do diário');
  const days: DiaryMonthDaySummary[] = Array.isArray(data.days)
    ? data.days
        .filter((d) => d && typeof d.date === 'string' && isValidDiaryDate(d.date))
        .map((d) => ({
          date: d.date,
          hasContent: Boolean(d.hasContent),
          checklistTotal: Number(d.checklistTotal) || 0,
          checklistCompleted: Number(d.checklistCompleted) || 0,
          updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : null,
        }))
    : [];
  return {
    success: true,
    yearMonth: isValidDiaryMonth(data.yearMonth) ? data.yearMonth : yearMonth,
    days,
  };
}

export async function saveDiaryEntry(
  dateStr: string,
  payload: {
    title: string;
    content: string;
    checklist: DiaryChecklistItem[];
    fontStyle: DiaryFontStyle;
    inkColor: DiaryInkColor;
  }
): Promise<DiaryEntry> {
  const body = {
    title: payload.title.slice(0, MAX_DIARY_TITLE_LENGTH),
    content: payload.content.slice(0, MAX_DIARY_CONTENT_LENGTH),
    checklist: normalizeDiaryChecklist(payload.checklist),
    fontStyle: normalizeDiaryFontStyle(payload.fontStyle),
    inkColor: normalizeDiaryInkColor(payload.inkColor),
  };
  const response = await apiFetch(`/api/diary/entry/${encodeURIComponent(dateStr)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await parseJsonOrThrow<{ success: boolean; entry: DiaryEntry }>(
    response,
    'Falha ao salvar página do diário'
  );
  return normalizeDiaryEntry(data.entry, dateStr, {
    fontStyle: body.fontStyle,
    inkColor: body.inkColor,
  });
}

export async function deleteDiaryEntry(dateStr: string): Promise<{ success: boolean; date: string }> {
  const response = await apiFetch(`/api/diary/entry/${encodeURIComponent(dateStr)}`, {
    method: 'DELETE',
  });
  return parseJsonOrThrow<{ success: boolean; date: string }>(
    response,
    'Falha ao limpar página do diário'
  );
}
