import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getDb } from '../db/database';
import {
  DiaryRepository,
  DiaryValidationError,
  isValidISODate,
  isValidYearMonth,
} from '../db/diaryRepository';
import { createRateLimitRedisStore } from '../services/redisService';
import { getCurrentYearMonthAndToday } from '../utils/studyBalance';

function extractAuthenticatedUserId(req: Request): string | null {
  const userId = (req as any).user?.userId;
  return typeof userId === 'string' && userId.trim().length > 0 ? userId : null;
}

function handleDiaryError(res: Response, err: unknown): Response {
  if (err instanceof DiaryValidationError) {
    return res.status(400).json({
      success: false,
      error: err.code,
      message: err.message,
    });
  }
  console.error('[diaryRouter] Unexpected error:', err instanceof Error ? err.message : String(err));
  return res.status(500).json({
    success: false,
    error: 'INTERNAL_ERROR',
    message: 'Erro interno no Diário de Estudos.',
  });
}

/**
 * Creates the Express router for the Study Diary feature (/api/diary).
 */
export function createDiaryRouter(
  requireAuthMiddleware: any,
  repoFactory?: () => DiaryRepository
): Router {
  const router = Router();
  const getRepo = repoFactory || (() => new DiaryRepository(getDb().getRawDb()));

  const diaryLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    store: createRateLimitRedisStore('diary'),
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        success: false,
        error: 'TOO_MANY_REQUESTS',
        message: 'Muitas requisições no Diário de Estudos. Aguarde alguns instantes.',
      });
    },
  });

  router.use(requireAuthMiddleware, diaryLimiter);

  router.get('/spread', (req: Request, res: Response) => {
    const userId = extractAuthenticatedUserId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Autenticação necessária.',
      });
    }

    const rawDate = req.query.date;
    const date = rawDate === undefined ? getCurrentYearMonthAndToday().todayStr : rawDate;
    if (typeof date !== 'string' || !isValidISODate(date)) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_DATE',
        message: 'Data inválida. Use o formato YYYY-MM-DD.',
      });
    }

    try {
      const spread = getRepo().getSpread(userId, date);
      return res.json({
        success: true,
        ...spread,
      });
    } catch (err) {
      return handleDiaryError(res, err);
    }
  });

  router.get('/month', (req: Request, res: Response) => {
    const userId = extractAuthenticatedUserId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Autenticação necessária.',
      });
    }

    const rawYearMonth = req.query.yearMonth;
    const yearMonth =
      rawYearMonth === undefined ? getCurrentYearMonthAndToday().yearMonth : rawYearMonth;
    if (typeof yearMonth !== 'string' || !isValidYearMonth(yearMonth)) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_MONTH',
        message: 'Mês inválido. Use o formato YYYY-MM.',
      });
    }

    try {
      const days = getRepo().getMonthSummary(userId, yearMonth);
      return res.json({
        success: true,
        yearMonth,
        days,
      });
    } catch (err) {
      return handleDiaryError(res, err);
    }
  });

  router.put('/entry/:date', (req: Request, res: Response) => {
    const userId = extractAuthenticatedUserId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Autenticação necessária.',
      });
    }

    const date = req.params.date;
    if (!isValidISODate(date)) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_DATE',
        message: 'Data inválida. Use o formato YYYY-MM-DD.',
      });
    }

    try {
      const entry = getRepo().upsertEntry(userId, date, req.body);
      return res.json({
        success: true,
        entry,
      });
    } catch (err) {
      return handleDiaryError(res, err);
    }
  });

  router.delete('/entry/:date', (req: Request, res: Response) => {
    const userId = extractAuthenticatedUserId(req);
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Autenticação necessária.',
      });
    }

    const date = req.params.date;
    if (!isValidISODate(date)) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_DATE',
        message: 'Data inválida. Use o formato YYYY-MM-DD.',
      });
    }

    try {
      getRepo().deleteEntry(userId, date);
      return res.json({
        success: true,
        date,
      });
    } catch (err) {
      return handleDiaryError(res, err);
    }
  });

  return router;
}
