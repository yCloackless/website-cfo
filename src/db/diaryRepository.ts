import crypto from 'node:crypto';
import { decryptField, encryptField } from '../utils/storedJsonCrypto';

export type DiaryFontStyle = 'caveat' | 'kalam' | 'cormorant';
export type DiaryInkColor = 'ink-blue' | 'ink-black' | 'ink-sepia';

export interface DiaryChecklistItem {
  id: string;
  text: string;
  completed: boolean;
}

export interface DiaryEntry {
  id: string | null;
  entryDate: string;
  title: string;
  content: string;
  checklist: DiaryChecklistItem[];
  fontStyle: DiaryFontStyle;
  inkColor: DiaryInkColor;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface DiaryPreferences {
  fontStyle: DiaryFontStyle;
  inkColor: DiaryInkColor;
}

export interface DiarySpreadResult {
  leftDate: string;
  rightDate: string;
  leftEntry: DiaryEntry;
  rightEntry: DiaryEntry;
  preferences: DiaryPreferences;
}

export interface DiaryMonthDaySummary {
  date: string;
  hasContent: boolean;
  checklistTotal: number;
  checklistCompleted: number;
  updatedAt: string;
}

export const DIARY_MAX_TITLE_LENGTH = 160;
export const DIARY_MAX_CONTENT_LENGTH = 20000;
export const DIARY_MAX_CHECKLIST_ITEMS = 60;
export const DIARY_MAX_CHECKLIST_ITEM_TEXT_LENGTH = 240;

export const DEFAULT_DIARY_FONT_STYLE: DiaryFontStyle = 'caveat';
export const DEFAULT_DIARY_INK_COLOR: DiaryInkColor = 'ink-blue';

export const VALID_DIARY_FONT_STYLES: readonly DiaryFontStyle[] = ['caveat', 'kalam', 'cormorant'];
export const VALID_DIARY_INK_COLORS: readonly DiaryInkColor[] = ['ink-blue', 'ink-black', 'ink-sepia'];

const FONT_STYLE_SET = new Set<string>(VALID_DIARY_FONT_STYLES);
const INK_COLOR_SET = new Set<string>(VALID_DIARY_INK_COLORS);

export class DiaryValidationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'DiaryValidationError';
  }
}

let lastMonotonicTimestampMs = 0;

function nextIsoTimestamp(): string {
  const nowMs = Math.max(Date.now(), lastMonotonicTimestampMs + 1);
  lastMonotonicTimestampMs = nowMs;
  return new Date(nowMs).toISOString();
}

/**
 * Validates a strict calendar date string in YYYY-MM-DD format.
 */
export function isValidISODate(dateStr: unknown): dateStr is string {
  if (typeof dateStr !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

/**
 * Validates a strict calendar year-month string in YYYY-MM format.
 */
export function isValidYearMonth(yearMonth: unknown): yearMonth is string {
  if (typeof yearMonth !== 'string') return false;
  const match = /^(\d{4})-(\d{2})$/.exec(yearMonth);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  return year >= 1000 && year <= 9999 && month >= 1 && month <= 12;
}

/**
 * Shifts a valid YYYY-MM-DD calendar date by deltaDays in UTC without DST drift.
 */
export function shiftISODate(dateStr: string, deltaDays: number): string {
  if (!isValidISODate(dateStr)) {
    throw new DiaryValidationError('INVALID_DATE', 'Data inválida. Use o formato YYYY-MM-DD.');
  }
  if (!Number.isInteger(deltaDays)) {
    throw new DiaryValidationError('INVALID_DATE', 'Deslocamento de data inválido.');
  }
  const [year, month, day] = dateStr.split('-').map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = String(shifted.getUTCFullYear()).padStart(4, '0');
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeFontStyle(value: unknown, fallback: DiaryFontStyle): DiaryFontStyle {
  return typeof value === 'string' && FONT_STYLE_SET.has(value)
    ? (value as DiaryFontStyle)
    : fallback;
}

function normalizeInkColor(value: unknown, fallback: DiaryInkColor): DiaryInkColor {
  return typeof value === 'string' && INK_COLOR_SET.has(value)
    ? (value as DiaryInkColor)
    : fallback;
}

function parseStoredChecklist(rawJson: unknown): DiaryChecklistItem[] {
  if (typeof rawJson !== 'string' || !rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const items: DiaryChecklistItem[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (typeof item.text !== 'string') continue;
      const id =
        typeof item.id === 'string' && item.id.trim().length > 0
          ? item.id.slice(0, 100)
          : crypto.randomUUID();
      items.push({
        id,
        text: item.text.slice(0, DIARY_MAX_CHECKLIST_ITEM_TEXT_LENGTH),
        completed: Boolean(item.completed),
      });
      if (items.length >= DIARY_MAX_CHECKLIST_ITEMS) break;
    }
    return items;
  } catch {
    return [];
  }
}

export interface UpsertDiaryInput {
  title: string;
  content: string;
  checklist: DiaryChecklistItem[];
  fontStyle: DiaryFontStyle;
  inkColor: DiaryInkColor;
}

/**
 * Validates and extracts strictly allowlisted fields for diary entry upsert.
 */
export function validateUpsertDiaryPayload(
  rawBody: unknown,
  fallbackPrefs: DiaryPreferences
): UpsertDiaryInput {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new DiaryValidationError('INVALID_BODY', 'Corpo da requisição inválido.');
  }
  const body = rawBody as Record<string, unknown>;

  let title = '';
  if (body.title !== undefined) {
    if (typeof body.title !== 'string') {
      throw new DiaryValidationError('INVALID_TITLE', 'O título deve ser um texto.');
    }
    if (body.title.length > DIARY_MAX_TITLE_LENGTH) {
      throw new DiaryValidationError(
        'TITLE_TOO_LONG',
        `O título pode ter no máximo ${DIARY_MAX_TITLE_LENGTH} caracteres.`
      );
    }
    title = body.title;
  }

  let content = '';
  if (body.content !== undefined) {
    if (typeof body.content !== 'string') {
      throw new DiaryValidationError('INVALID_CONTENT', 'O conteúdo deve ser um texto.');
    }
    if (body.content.length > DIARY_MAX_CONTENT_LENGTH) {
      throw new DiaryValidationError(
        'CONTENT_TOO_LONG',
        `O conteúdo pode ter no máximo ${DIARY_MAX_CONTENT_LENGTH} caracteres.`
      );
    }
    content = body.content;
  }

  const checklist: DiaryChecklistItem[] = [];
  if (body.checklist !== undefined) {
    if (!Array.isArray(body.checklist)) {
      throw new DiaryValidationError('INVALID_CHECKLIST', 'Checklist deve ser uma lista de itens.');
    }
    if (body.checklist.length > DIARY_MAX_CHECKLIST_ITEMS) {
      throw new DiaryValidationError(
        'CHECKLIST_TOO_LARGE',
        `A checklist pode ter no máximo ${DIARY_MAX_CHECKLIST_ITEMS} itens.`
      );
    }
    for (const rawItem of body.checklist) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        throw new DiaryValidationError('INVALID_CHECKLIST_ITEM', 'Item de checklist inválido.');
      }
      const item = rawItem as Record<string, unknown>;

      let itemId: string;
      if (item.id === undefined) {
        itemId = crypto.randomUUID();
      } else if (typeof item.id === 'string' && item.id.trim().length > 0 && item.id.length <= 100) {
        itemId = item.id;
      } else {
        throw new DiaryValidationError('INVALID_CHECKLIST_ITEM', 'ID do item de checklist inválido.');
      }

      if (typeof item.text !== 'string') {
        throw new DiaryValidationError('INVALID_CHECKLIST_ITEM', 'Texto do item de checklist inválido.');
      }
      if (item.text.length > DIARY_MAX_CHECKLIST_ITEM_TEXT_LENGTH) {
        throw new DiaryValidationError(
          'CHECKLIST_ITEM_TOO_LONG',
          `Cada item da checklist pode ter no máximo ${DIARY_MAX_CHECKLIST_ITEM_TEXT_LENGTH} caracteres.`
        );
      }

      let completed = false;
      if (item.completed !== undefined) {
        if (typeof item.completed !== 'boolean') {
          throw new DiaryValidationError('INVALID_CHECKLIST_ITEM', 'Campo completed do item deve ser booleano.');
        }
        completed = item.completed;
      }

      checklist.push({ id: itemId, text: item.text, completed });
    }
  }

  let fontStyle = fallbackPrefs.fontStyle;
  if (body.fontStyle !== undefined) {
    if (typeof body.fontStyle !== 'string' || !FONT_STYLE_SET.has(body.fontStyle)) {
      throw new DiaryValidationError('INVALID_FONT_STYLE', 'Estilo de caligrafia inválido.');
    }
    fontStyle = body.fontStyle as DiaryFontStyle;
  }

  let inkColor = fallbackPrefs.inkColor;
  if (body.inkColor !== undefined) {
    if (typeof body.inkColor !== 'string' || !INK_COLOR_SET.has(body.inkColor)) {
      throw new DiaryValidationError('INVALID_INK_COLOR', 'Cor de tinta inválida.');
    }
    inkColor = body.inkColor as DiaryInkColor;
  }

  return { title, content, checklist, fontStyle, inkColor };
}

function diaryContext(userId: string, field: 'title' | 'content' | 'checklist'): string {
  return `study_diary:${userId}:${field}`;
}

function decryptDiaryText(raw: unknown, userId: string, field: 'title' | 'content' | 'checklist'): string {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    return decryptField(raw, diaryContext(userId, field));
  } catch {
    return '';
  }
}

function mapRowToEntry(row: any, fallbackPrefs: DiaryPreferences): DiaryEntry {
  const userId = String(row.user_id || '');
  const title = decryptDiaryText(row.title, userId, 'title');
  const content = decryptDiaryText(row.content, userId, 'content');
  const checklistJson = decryptDiaryText(row.checklist_json, userId, 'checklist');
  return {
    id: String(row.id),
    entryDate: String(row.entry_date),
    title,
    content,
    checklist: parseStoredChecklist(checklistJson),
    fontStyle: normalizeFontStyle(row.font_style, fallbackPrefs.fontStyle),
    inkColor: normalizeInkColor(row.ink_color, fallbackPrefs.inkColor),
    createdAt: row.created_at ? String(row.created_at) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
  };
}

function makeEmptyEntry(date: string, prefs: DiaryPreferences): DiaryEntry {
  return {
    id: null,
    entryDate: date,
    title: '',
    content: '',
    checklist: [],
    fontStyle: prefs.fontStyle,
    inkColor: prefs.inkColor,
    createdAt: null,
    updatedAt: null,
  };
}

/**
 * Data repository for Study Diary notebook entries with strict per-user ownership.
 */
export class DiaryRepository {
  constructor(private readonly db: any) {}

  public getLatestPreferences(userId: string): DiaryPreferences {
    const row = this.db
      .prepare(
        `SELECT font_style, ink_color
         FROM study_diary_entries
         WHERE user_id = ?
         ORDER BY updated_at DESC, entry_date DESC
         LIMIT 1`
      )
      .get(userId) as { font_style?: string; ink_color?: string } | undefined;

    return {
      fontStyle: normalizeFontStyle(row?.font_style, DEFAULT_DIARY_FONT_STYLE),
      inkColor: normalizeInkColor(row?.ink_color, DEFAULT_DIARY_INK_COLOR),
    };
  }

  public getSpread(userId: string, date: string): DiarySpreadResult {
    if (!isValidISODate(date)) {
      throw new DiaryValidationError('INVALID_DATE', 'Data inválida. Use o formato YYYY-MM-DD.');
    }
    const leftDate = shiftISODate(date, -1);
    const rightDate = date;
    const preferences = this.getLatestPreferences(userId);

    const rows = this.db
      .prepare(
        `SELECT id, user_id, entry_date, title, content, checklist_json, font_style, ink_color, created_at, updated_at
         FROM study_diary_entries
         WHERE user_id = ? AND entry_date IN (?, ?)`
      )
      .all(userId, leftDate, rightDate) as any[];

    const byDate = new Map<string, DiaryEntry>();
    for (const row of rows) {
      const entry = mapRowToEntry(row, preferences);
      byDate.set(entry.entryDate, entry);
    }

    return {
      leftDate,
      rightDate,
      leftEntry: byDate.get(leftDate) ?? makeEmptyEntry(leftDate, preferences),
      rightEntry: byDate.get(rightDate) ?? makeEmptyEntry(rightDate, preferences),
      preferences,
    };
  }

  public getMonthSummary(userId: string, yearMonth: string): DiaryMonthDaySummary[] {
    if (!isValidYearMonth(yearMonth)) {
      throw new DiaryValidationError('INVALID_MONTH', 'Mês inválido. Use o formato YYYY-MM.');
    }
    const startDate = `${yearMonth}-01`;
    const endDate = `${yearMonth}-31`;

    const rows = this.db
      .prepare(
        `SELECT entry_date, title, content, checklist_json, updated_at
         FROM study_diary_entries
         WHERE user_id = ? AND entry_date >= ? AND entry_date <= ?
         ORDER BY entry_date ASC`
      )
      .all(userId, startDate, endDate) as any[];

    const days: DiaryMonthDaySummary[] = [];
    for (const row of rows) {
      const title = decryptDiaryText(row.title, userId, 'title');
      const content = decryptDiaryText(row.content, userId, 'content');
      const checklist = parseStoredChecklist(decryptDiaryText(row.checklist_json, userId, 'checklist'));
      const hasText = title.trim().length > 0 || content.trim().length > 0;
      const checklistTotal = checklist.length;
      const checklistCompleted = checklist.filter((item) => item.completed).length;

      if (!hasText && checklistTotal === 0) continue;

      days.push({
        date: String(row.entry_date),
        hasContent: hasText,
        checklistTotal,
        checklistCompleted,
        updatedAt: String(row.updated_at),
      });
    }
    return days;
  }

  public upsertEntry(userId: string, date: string, rawBody: unknown): DiaryEntry {
    if (!isValidISODate(date)) {
      throw new DiaryValidationError('INVALID_DATE', 'Data inválida. Use o formato YYYY-MM-DD.');
    }

    const latestPrefs = this.getLatestPreferences(userId);
    const input = validateUpsertDiaryPayload(rawBody, latestPrefs);
    const now = nextIsoTimestamp();
    const id = crypto.randomUUID();
    const checklistJson = JSON.stringify(input.checklist);
    const storedTitle = encryptField(input.title, diaryContext(userId, 'title'));
    const storedContent = encryptField(input.content, diaryContext(userId, 'content'));
    const storedChecklist = encryptField(checklistJson, diaryContext(userId, 'checklist'));

    this.db
      .prepare(
        `INSERT INTO study_diary_entries (
           id, user_id, entry_date, title, content, checklist_json, font_style, ink_color, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, entry_date) DO UPDATE SET
           title = excluded.title,
           content = excluded.content,
           checklist_json = excluded.checklist_json,
           font_style = excluded.font_style,
           ink_color = excluded.ink_color,
           updated_at = excluded.updated_at`
      )
      .run(
        id,
        userId,
        date,
        storedTitle,
        storedContent,
        storedChecklist,
        input.fontStyle,
        input.inkColor,
        now,
        now
      );

    const savedRow = this.db
      .prepare(
        `SELECT id, user_id, entry_date, title, content, checklist_json, font_style, ink_color, created_at, updated_at
         FROM study_diary_entries
         WHERE user_id = ? AND entry_date = ?`
      )
      .get(userId, date);

    if (!savedRow) {
      throw new Error('DIARY_UPSERT_READBACK_FAILED');
    }

    return mapRowToEntry(savedRow, {
      fontStyle: input.fontStyle,
      inkColor: input.inkColor,
    });
  }

  public listAllForUser(userId: string, limit: number = 1000): DiaryEntry[] {
    const preferences = this.getLatestPreferences(userId);
    const safeLimit = Number.isFinite(limit) ? Math.min(2000, Math.max(1, Math.trunc(limit))) : 1000;
    const rows = this.db
      .prepare(
        `SELECT id, user_id, entry_date, title, content, checklist_json, font_style, ink_color, created_at, updated_at
         FROM study_diary_entries
         WHERE user_id = ?
         ORDER BY entry_date DESC
         LIMIT ?`
      )
      .all(userId, safeLimit) as any[];
    return rows.map((row) => mapRowToEntry(row, preferences));
  }

  public deleteEntry(userId: string, date: string): boolean {
    if (!isValidISODate(date)) {
      throw new DiaryValidationError('INVALID_DATE', 'Data inválida. Use o formato YYYY-MM-DD.');
    }
    const result = this.db
      .prepare('DELETE FROM study_diary_entries WHERE user_id = ? AND entry_date = ?')
      .run(userId, date);
    return Number(result?.changes || 0) > 0;
  }
}
