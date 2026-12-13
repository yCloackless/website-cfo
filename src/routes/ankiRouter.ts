/**
 * CFO CBMERJ - Real Anki API Router
 * 
 * Endpoints for:
 * - Hierarchical Decks (Decks, Subdecks ::)
 * - NoteTypes, Fields, and Card Templates
 * - Notes & Cards Generation (Basic, Cloze, Reversed)
 * - Real FSRS / Anki v3 Scheduler (Again, Hard, Good, Easy)
 * - Review Player with dynamic intervals and instant Undo (Ctrl+Z)
 * - Browser with Anki Search Syntax
 * - APKG Import & Export (Interoperable with Anki Desktop)
 * - Multi-tenant media storage & Statistics
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { Router, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { AnkiRepository } from '../db/ankiRepository';
import { AnkiRenderer } from '../services/anki/ankiRenderer';
import { AnkiScheduler, DEFAULT_FSRS_WEIGHTS } from '../services/anki/ankiScheduler';
import { AnkiApkgService } from '../services/anki/ankiApkgService';
import { CardFlag, FlashcardImportance, Rating } from '../services/anki/ankiTypes';
import { isValidImportance, normalizeImportance } from '../services/anki/ankiImportance';
import { getDb } from '../db/database';
import { validateImageBuffer } from '../services/avatarService';
import { MediaStorageNotConfiguredError } from '../services/anki/ankiMediaStorage';

export function createAnkiRouter(requireAuthMiddleware: any, repoFactory?: () => AnkiRepository): Router {
  const router = Router();

  const getRepo = repoFactory || (() => new AnkiRepository(getDb().getRawDb()));

  const deckMutationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120, // 120 deck mutations per 15 min
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        error: 'TOO_MANY_REQUESTS',
        message: 'Muitas operações de baralho em pouco tempo. Aguarde alguns instantes.',
      });
    },
  });

  const noteMutationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 150, // 150 note creations/batches per 15 min
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        error: 'TOO_MANY_REQUESTS',
        message: 'Muitas operações de criação de notas. Aguarde alguns instantes.',
      });
    },
  });

  const apkgImportLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10, // 10 APKG imports per 15 min
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        error: 'TOO_MANY_REQUESTS',
        message: 'Limite de importações .apkg atingido. Aguarde alguns minutos antes de tentar novamente.',
      });
    },
  });

  const mediaUploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60, // 60 uploads por 15 min
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        error: 'TOO_MANY_REQUESTS',
        message: 'Muitos uploads de imagem para flashcards em pouco tempo. Aguarde alguns instantes.',
      });
    },
  });

  const MAX_NOTE_FIELDS = 50;
  const MAX_NOTE_FIELD_CHARS = 100_000;
  const MAX_NOTE_TAGS = 100;
  const MAX_NOTE_TAG_CHARS = 100;
  const SAFE_ANKI_MEDIA_MIMES = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'audio/mpeg',
    'audio/ogg',
    'audio/wav',
    'audio/mp4',
  ]);

  const sanitizeFields = (rawFields: unknown): string[] | null => {
    if (!Array.isArray(rawFields) || rawFields.length === 0 || rawFields.length > MAX_NOTE_FIELDS) {
      return null;
    }
    const clean: string[] = [];
    for (const f of rawFields) {
      const s = String(f ?? '');
      if (s.length > MAX_NOTE_FIELD_CHARS) return null;
      clean.push(s);
    }
    return clean;
  };

  const sanitizeTags = (rawTags: unknown): string[] | null => {
    if (rawTags === undefined) return [];
    if (!Array.isArray(rawTags) || rawTags.length > MAX_NOTE_TAGS) return null;
    const clean: string[] = [];
    for (const t of rawTags) {
      if (typeof t !== 'string') return null;
      const trimmed = t.trim().slice(0, MAX_NOTE_TAG_CHARS);
      if (trimmed) clean.push(trimmed);
    }
    return clean;
  };

  const isSafeMediaParam = (raw: string): boolean => {
    if (!raw || raw === '.' || raw === '..' || raw.length > 255) return false;
    return !raw.includes('/') && !raw.includes('\\') && !raw.includes('\0') && !raw.includes('..');
  };

  // =========================================================================
  // 1. DECKS
  // =========================================================================

  // List all decks with counts and tree hierarchy
  router.get('/decks', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const repo = getRepo();
      repo.ensureDefaultDeckConfig(user.userId);
      repo.ensureDefaultNoteTypes(user.userId);

      const decks = repo.listDecks(user.userId);
      return res.json({ success: true, decks });
    } catch (err: any) {
      return res.status(500).json({ error: 'LIST_DECKS_FAILED', message: 'Falha interna.' });
    }
  });

  // Create deck (root or subdeck with parentDeckId)
  router.post('/decks', requireAuthMiddleware, deckMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { name, description, configId, parentDeckId } = req.body || {};

      const repo = getRepo();
      const deck = repo.createDeck(user.userId, {
        name,
        description,
        configId,
        parentDeckId,
      });

      return res.status(201).json({ success: true, deck });
    } catch (err: any) {
      if (
        err.code === 'MAX_DECKS_EXCEEDED' ||
        err.code === 'MAX_DEPTH_EXCEEDED' ||
        err.code === 'INVALID_NAME' ||
        err.code === 'NAME_TOO_LONG' ||
        err.code === 'INVALID_PAYLOAD'
      ) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      if (err.code === 'PARENT_DECK_NOT_FOUND') {
        return res.status(404).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: 'CREATE_DECK_FAILED', message: 'Falha interna.' });
    }
  });

  // Update deck (rename, move between parents, move to root, toggle collapsed)
  router.patch('/decks/:id', requireAuthMiddleware, deckMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { name, description, configId, isCollapsed, parentDeckId } = req.body || {};
      const repo = getRepo();

      const updated = repo.updateDeck(user.userId, req.params.id, {
        name,
        description,
        configId,
        isCollapsed,
        parentDeckId,
      });

      if (!updated) {
        return res.status(404).json({ error: 'DECK_NOT_FOUND', message: 'Baralho não encontrado.' });
      }

      return res.json({ success: true, deck: updated });
    } catch (err: any) {
      if (
        err.code === 'MAX_DEPTH_EXCEEDED' ||
        err.code === 'CYCLIC_RELATIONSHIP' ||
        err.code === 'INVALID_NAME' ||
        err.code === 'NAME_TOO_LONG' ||
        err.code === 'INVALID_PAYLOAD'
      ) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      if (err.code === 'PARENT_DECK_NOT_FOUND') {
        return res.status(404).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: 'UPDATE_DECK_FAILED', message: 'Falha interna.' });
    }
  });

  router.post('/decks/:id/transfer-cards', requireAuthMiddleware, noteMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { targetDeckId } = req.body || {};
      if (typeof targetDeckId !== 'string' || !targetDeckId.trim()) {
        return res.status(400).json({ error: 'TARGET_DECK_REQUIRED' });
      }

      const movedCount = getRepo().transferDeckCards(user.userId, req.params.id, targetDeckId);
      return res.json({ success: true, movedCount });
    } catch (err: any) {
      if (err.message === 'SAME_DECK_TRANSFER') return res.status(400).json({ error: 'SAME_DECK_TRANSFER' });
      if (err.message === 'DECK_NOT_FOUND') return res.status(404).json({ error: 'DECK_NOT_FOUND' });
      return res.status(500).json({ error: 'TRANSFER_CARDS_FAILED', message: 'Falha interna.' });
    }
  });

  // Delete deck
  router.delete('/decks/:id', requireAuthMiddleware, deckMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const repo = getRepo();
      const deleted = repo.deleteDeck(user.userId, req.params.id);
      if (!deleted) {
        return res.status(404).json({ error: 'DECK_NOT_FOUND', message: 'Baralho não encontrado.' });
      }

      return res.json({ success: true, message: 'Baralho excluído com sucesso.' });
    } catch (err: any) {
      return res.status(500).json({ error: 'DELETE_DECK_FAILED', message: 'Falha interna.' });
    }
  });

  // =========================================================================
  // 2. NOTE TYPES & DECK CONFIGS
  // =========================================================================

  router.get('/notetypes', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const repo = getRepo();
      const notetypes = repo.ensureDefaultNoteTypes(user.userId);
      return res.json({ success: true, notetypes });
    } catch (err: any) {
      return res.status(500).json({ error: 'LIST_NOTETYPES_FAILED', message: 'Falha interna.' });
    }
  });

  router.get('/deck-configs', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const repo = getRepo();
      const configId = req.query.configId ? String(req.query.configId) : undefined;
      const deckId = req.query.deckId ? String(req.query.deckId) : undefined;

      let targetConfigId = configId;
      if (!targetConfigId && deckId && !deckId.startsWith('virtual_')) {
        const deck = repo.getDeck(user.userId, deckId);
        if (deck?.configId) {
          targetConfigId = deck.configId;
        }
      }

      const config = repo.getDeckConfig(user.userId, targetConfigId);
      return res.json({ success: true, config, defaultFsrsWeights: DEFAULT_FSRS_WEIGHTS });
    } catch (err: any) {
      return res.status(500).json({ error: 'GET_CONFIG_FAILED', message: 'Falha interna.' });
    }
  });

  router.put('/deck-configs/:id', requireAuthMiddleware, deckMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const repo = getRepo();
      const configId = req.params.id;
      const { config, name, deckId } = req.body || {};

      if (!config || typeof config !== 'object') {
        return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Opções de configuração inválidas.' });
      }

      const updated = repo.updateDeckConfig(user.userId, configId, config, name);

      // If deckId is provided and deck does not have configId set, attach it
      if (deckId && typeof deckId === 'string' && !deckId.startsWith('virtual_')) {
        const deck = repo.getDeck(user.userId, deckId);
        if (deck && !deck.configId) {
          repo.updateDeck(user.userId, deckId, { configId: updated.id });
        }
      }

      return res.json({ success: true, config: updated });
    } catch (err: any) {
      if (err.code === 'INVALID_FSRS_WEIGHTS') {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: 'UPDATE_CONFIG_FAILED', message: 'Falha interna.' });
    }
  });

  router.patch('/deck-configs/:id', requireAuthMiddleware, deckMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const repo = getRepo();
      const configId = req.params.id;
      const { config, name, deckId } = req.body || {};

      if (config !== undefined && (typeof config !== 'object' || config === null || Array.isArray(config))) {
        return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Opções de configuração inválidas.' });
      }

      const updated = repo.updateDeckConfig(user.userId, configId, config || {}, name);

      if (deckId && typeof deckId === 'string' && !deckId.startsWith('virtual_')) {
        const deck = repo.getDeck(user.userId, deckId);
        if (deck && !deck.configId) {
          repo.updateDeck(user.userId, deckId, { configId: updated.id });
        }
      }

      return res.json({ success: true, config: updated });
    } catch (err: any) {
      if (err.code === 'INVALID_FSRS_WEIGHTS') {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: 'UPDATE_CONFIG_FAILED', message: 'Falha interna.' });
    }
  });

  router.post('/deck-configs/:id/reschedule', requireAuthMiddleware, deckMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const repo = getRepo();
      const configId = req.params.id;
      const deckId = typeof req.body?.deckId === 'string' ? req.body.deckId : undefined;
      const result = repo.rescheduleCardsForConfig(user.userId, configId, deckId);
      return res.json({ success: true, updatedCount: result.updatedCount });
    } catch (err: any) {
      if (err.message === 'DECK_NOT_FOUND') {
        return res.status(404).json({ error: 'DECK_NOT_FOUND', message: 'Baralho não encontrado.' });
      }
      return res.status(500).json({ error: 'RESCHEDULE_FAILED', message: 'Falha ao reagendar cartões.' });
    }
  });

  // =========================================================================
  // 3. NOTES & CARDS CREATION
  // =========================================================================

  router.post('/notes', requireAuthMiddleware, noteMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { deckId, notetypeId, fields, tags, importance } = req.body || {};

      if (importance !== undefined && !isValidImportance(importance)) {
        return res.status(400).json({
          error: 'INVALID_IMPORTANCE',
          message: 'Importância deve ser baixa, normal, alta ou essencial.',
        });
      }

      if (!deckId || !notetypeId || !Array.isArray(fields) || fields.length === 0) {
        return res.status(400).json({
          error: 'INVALID_PAYLOAD',
          message: 'deckId, notetypeId e array de campos (fields) são obrigatórios.',
        });
      }

      const cleanFields = sanitizeFields(fields);
      if (!cleanFields) {
        return res.status(400).json({
          error: 'INVALID_PAYLOAD',
          message: 'Campos da nota inválidos ou excedem os limites permitidos.',
        });
      }
      if (!cleanFields.some((f) => f.trim().length > 0)) {
        return res.status(400).json({
          error: 'EMPTY_NOTE',
          message: 'Pelo menos um campo da nota deve conter conteúdo.',
        });
      }

      const cleanTags = sanitizeTags(tags);
      if (cleanTags === null) {
        return res.status(400).json({
          error: 'INVALID_PAYLOAD',
          message: 'Tags inválidas ou excedem os limites permitidos.',
        });
      }

      const repo = getRepo();
      const result = repo.createNote(user.userId, {
        deckId,
        notetypeId,
        fields: cleanFields,
        tags: cleanTags,
        importance: importance ? normalizeImportance(importance) : undefined,
      });

      return res.status(201).json({
        success: true,
        note: result.note,
        cardsCount: result.cards.length,
        cards: result.cards,
      });
    } catch (err: any) {
      if (err.message === 'DECK_NOT_FOUND') return res.status(404).json({ error: 'DECK_NOT_FOUND' });
      if (err.message === 'NOTETYPE_NOT_FOUND') return res.status(404).json({ error: 'NOTETYPE_NOT_FOUND' });
      return res.status(500).json({ error: 'CREATE_NOTE_FAILED', message: 'Falha interna.' });
    }
  });

  router.post('/notes/batch', requireAuthMiddleware, noteMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { deckId, notetypeId, notes, importance: batchImportance } = req.body || {};

      if (batchImportance !== undefined && !isValidImportance(batchImportance)) {
        return res.status(400).json({
          error: 'INVALID_IMPORTANCE',
          message: 'Importância deve ser baixa, normal, alta ou essencial.',
        });
      }

      if (!deckId || !Array.isArray(notes) || notes.length === 0) {
        return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'deckId e lista de notas são obrigatórios.' });
      }

      if (notes.length > 200) {
        return res.status(400).json({
          error: 'BATCH_TOO_LARGE',
          message: 'O lote de notas não pode ultrapassar 200 itens por requisição.',
        });
      }

      const repo = getRepo();
      const existingNts = repo.ensureDefaultNoteTypes(user.userId);
      const targetNtId = notetypeId || existingNts[0].id;

      let createdNotes = 0;
      let createdCards = 0;

      for (const item of notes) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Item de nota inválido no lote.' });
        }
        const rawFields = Array.isArray(item.fields)
          ? item.fields
          : [String(item.front || item.question || ''), String(item.back || item.answer || '')];
        const fields = sanitizeFields(rawFields);
        if (!fields) {
          return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Campos de nota inválidos no lote.' });
        }
        if (!fields[0]?.trim() && !fields[1]?.trim()) continue;

        const cleanTags = sanitizeTags(item.tags);
        if (cleanTags === null) {
          return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Tags inválidas no lote.' });
        }

        const rawImp = item.importance !== undefined ? item.importance : batchImportance;
        if (rawImp !== undefined && !isValidImportance(rawImp)) {
          return res.status(400).json({
            error: 'INVALID_IMPORTANCE',
            message: 'Importância deve ser baixa, normal, alta ou essencial.',
          });
        }
        const itemImportance = rawImp ? normalizeImportance(rawImp) : undefined;

        const resItem = repo.createNote(user.userId, {
          deckId,
          notetypeId: targetNtId,
          fields,
          tags: cleanTags,
          importance: itemImportance,
        });
        createdNotes++;
        createdCards += resItem.cards.length;
      }

      return res.status(201).json({ success: true, createdNotes, createdCards });
    } catch (err: any) {
      return res.status(500).json({ error: 'BATCH_CREATE_FAILED', message: 'Falha interna.' });
    }
  });

  router.patch('/notes/:id', requireAuthMiddleware, noteMutationLimiter, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { fields, tags, importance } = req.body || {};

      if (importance !== undefined && !isValidImportance(importance)) {
        return res.status(400).json({
          error: 'INVALID_IMPORTANCE',
          message: 'Importância deve ser baixa, normal, alta ou essencial.',
        });
      }

      if ((!Array.isArray(fields) || fields.length === 0) && tags === undefined && importance === undefined) {
        return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Campos, tags ou importância devem ser informados.' });
      }

      const repo = getRepo();
      const existing = repo.getNote(user.userId, req.params.id);
      if (!existing) {
        return res.status(404).json({ error: 'NOTE_NOT_FOUND' });
      }

      let targetFields = existing.fields;
      if (fields !== undefined) {
        const cleanFields = sanitizeFields(fields);
        if (!cleanFields) {
          return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Campos inválidos ou excedem os limites permitidos.' });
        }
        targetFields = cleanFields;
      }
      let targetTags = existing.tags;
      if (tags !== undefined) {
        const cleanTags = sanitizeTags(tags);
        if (cleanTags === null) {
          return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Tags inválidas ou excedem os limites permitidos.' });
        }
        targetTags = cleanTags;
      }
      const targetImportance = importance !== undefined ? normalizeImportance(importance) : existing.importance;

      const updated = await repo.updateNote(user.userId, req.params.id, targetFields, targetTags, targetImportance);
      if (!updated) {
        return res.status(404).json({ error: 'NOTE_NOT_FOUND' });
      }
      return res.json({ success: true, note: updated });
    } catch (err: any) {
      return res.status(500).json({ error: 'UPDATE_NOTE_FAILED', message: 'Falha interna.' });
    }
  });

  // =========================================================================
  // 4. STUDY QUEUE, RENDERING & REVIEW (FSRS Engine)
  // =========================================================================

  router.get('/study-queue', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const deckId = req.query.deckId ? String(req.query.deckId) : undefined;
      const parsedLimit = req.query.limit ? parseInt(String(req.query.limit), 10) : 50;
      const limit = Number.isFinite(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 50;

      const repo = getRepo();
      const cards = repo.getStudyQueue(user.userId, deckId, limit);

      return res.json({ success: true, queue: cards, count: cards.length });
    } catch (err: any) {
      return res.status(500).json({ error: 'GET_QUEUE_FAILED', message: 'Falha interna.' });
    }
  });

  // Get rendered card with preview intervals for Again, Hard, Good, Easy
  router.get('/cards/:id/render', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const repo = getRepo();
      const card = repo.getCard(user.userId, req.params.id);

      if (!card || !card.note) {
        return res.status(404).json({ error: 'CARD_NOT_FOUND' });
      }

      const notetype = repo.getNoteType(user.userId, card.note.notetypeId);
      if (!notetype) {
        return res.status(404).json({ error: 'NOTETYPE_NOT_FOUND' });
      }

      const rendered = AnkiRenderer.renderCard(
        card.note,
        notetype,
        card.templateOrd,
        card.deck?.name || ''
      );

      // Compute dynamic preview intervals using the deck's actual configuration
      const deckConfig = repo.getDeckConfigForDeck(user.userId, card.deckId);
      const scheduler = new AnkiScheduler(deckConfig.config);
      const intervals = scheduler.getPreviewIntervals(card);
      const memoryState = deckConfig.config.enableFSRS !== false ? scheduler.getMemoryState(card) : null;

      return res.json({
        success: true,
        card,
        rendered: {
          ...rendered,
          questionHtml: AnkiRenderer.sanitizeCardHtml(rendered.questionHtml),
          answerHtml: AnkiRenderer.sanitizeCardHtml(rendered.answerHtml),
        },
        intervals,
        memoryState,
      });
    } catch (err: any) {
      return res.status(500).json({ error: 'RENDER_CARD_FAILED', message: 'Falha interna.' });
    }
  });

  // Rate card (Again=1, Hard=2, Good=3, Easy=4)
  router.post('/cards/:id/review', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { rating, elapsedTimeMs } = req.body || {};

      const numRating = Number(rating);
      if (![1, 2, 3, 4].includes(numRating)) {
        return res.status(400).json({
          error: 'INVALID_RATING',
          message: 'Rating deve ser 1 (Again), 2 (Hard), 3 (Good) ou 4 (Easy).',
        });
      }

      const safeElapsedMs = typeof elapsedTimeMs === 'number' && Number.isFinite(elapsedTimeMs)
        ? Math.max(0, Math.min(3_600_000, Math.round(elapsedTimeMs)))
        : 0;
      const repo = getRepo();
      const result = repo.rateCard(
        user.userId,
        req.params.id,
        numRating as Rating,
        safeElapsedMs
      );

      return res.json({
        success: true,
        card: result.updatedCard,
        revlog: result.revlog,
      });
    } catch (err: any) {
      if (err.message === 'CARD_NOT_FOUND') return res.status(404).json({ error: 'CARD_NOT_FOUND' });
      return res.status(500).json({ error: 'RATE_CARD_FAILED', message: 'Falha interna.' });
    }
  });

  // Atomic Undo (Ctrl+Z)
  router.post('/undo', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { cardId } = req.body || {};
      const repo = getRepo();

      const result = repo.undoLastReview(user.userId, cardId);
      if (!result) {
        return res.status(404).json({ error: 'NO_REVIEW_TO_UNDO', message: 'Nenhuma revisão anterior para desfazer.' });
      }

      return res.json({
        success: true,
        message: 'Revisão desfeita com sucesso.',
        card: result.revertedCard,
      });
    } catch (err: any) {
      return res.status(500).json({ error: 'UNDO_FAILED', message: 'Falha interna.' });
    }
  });

  // =========================================================================
  // 5. CARD ACTIONS: BURY, SUSPEND, FLAG, MARK
  // =========================================================================

  router.post('/cards/:id/bury', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const repo = getRepo();
      const card = repo.buryCard(user.userId, req.params.id);
      if (!card) return res.status(404).json({ error: 'CARD_NOT_FOUND' });

      return res.json({ success: true, message: 'Card enterrado (buried).', card });
    } catch (err: any) {
      return res.status(500).json({ error: 'BURY_FAILED', message: 'Falha interna.' });
    }
  });

  router.post('/unbury', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { deckId } = req.body || {};
      const repo = getRepo();
      const count = repo.unburyCards(user.userId, deckId);

      return res.json({ success: true, unburiedCount: count });
    } catch (err: any) {
      return res.status(500).json({ error: 'UNBURY_FAILED', message: 'Falha interna.' });
    }
  });

  router.post('/cards/:id/suspend', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { suspend } = req.body || {};
      const repo = getRepo();
      const card = repo.suspendCard(user.userId, req.params.id, suspend !== false);
      if (!card) return res.status(404).json({ error: 'CARD_NOT_FOUND' });

      return res.json({ success: true, card });
    } catch (err: any) {
      return res.status(500).json({ error: 'SUSPEND_FAILED', message: 'Falha interna.' });
    }
  });

  router.post('/cards/:id/flag', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { flag } = req.body || {};
      const parsedFlag = flag === undefined || flag === null ? 0 : Number(flag);
      if (!Number.isInteger(parsedFlag) || parsedFlag < 0 || parsedFlag > 7) {
        return res.status(400).json({ error: 'INVALID_FLAG', message: 'Flag deve ser um inteiro entre 0 e 7.' });
      }
      const repo = getRepo();
      const card = repo.setCardFlag(user.userId, req.params.id, parsedFlag as CardFlag);
      if (!card) return res.status(404).json({ error: 'CARD_NOT_FOUND' });

      return res.json({ success: true, card });
    } catch (err: any) {
      return res.status(500).json({ error: 'FLAG_FAILED', message: 'Falha interna.' });
    }
  });

  router.post('/cards/:id/mark', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { marked } = req.body || {};
      const repo = getRepo();
      const card = repo.setCardMarked(user.userId, req.params.id, Boolean(marked));
      if (!card) return res.status(404).json({ error: 'CARD_NOT_FOUND' });

      return res.json({ success: true, card });
    } catch (err: any) {
      return res.status(500).json({ error: 'MARK_FAILED', message: 'Falha interna.' });
    }
  });

  // =========================================================================
  // 6. CARD BROWSER & SEARCH
  // =========================================================================

  router.get('/browser', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const queryStr = req.query.query ? String(req.query.query).slice(0, 500) : '';
      const importanceParam = req.query.importance ? String(req.query.importance).toLowerCase() : undefined;
      let importanceFilter: FlashcardImportance | undefined = undefined;
      if (importanceParam) {
        if (!isValidImportance(importanceParam)) {
          return res.status(400).json({ error: 'INVALID_IMPORTANCE', message: 'Filtro de importância inválido.' });
        }
        importanceFilter = normalizeImportance(importanceParam);
      }
      const parsedLimit = req.query.limit ? parseInt(String(req.query.limit), 10) : 50;
      const parsedOffset = req.query.offset ? parseInt(String(req.query.offset), 10) : 0;
      const limit = Number.isFinite(parsedLimit) ? Math.min(200, Math.max(1, parsedLimit)) : 50;
      const offset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;

      const repo = getRepo();
      const result = repo.listBrowserCards(user.userId, queryStr, limit, offset, importanceFilter);

      return res.json({
        success: true,
        cards: result.cards,
        total: result.total,
        limit,
        offset,
      });
    } catch (err: any) {
      return res.status(500).json({ error: 'BROWSER_FAILED', message: 'Falha interna.' });
    }
  });

  router.post('/browser/bulk', requireAuthMiddleware, noteMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { action, cardIds, targetDeckId, suspend, importance } = req.body || {};

      const validActions = ['move', 'suspend', 'delete', 'set_importance', 'importance'];
      if (!action || !validActions.includes(action)) {
        return res.status(400).json({ error: 'INVALID_ACTION', message: 'Ação deve ser move, suspend, delete ou set_importance.' });
      }

      if (!Array.isArray(cardIds) || cardIds.length === 0) {
        return res.status(400).json({ error: 'INVALID_BULK_REQUEST', message: 'cardIds deve ser um array não vazio.' });
      }

      if (cardIds.length > 500) {
        return res.status(400).json({ error: 'TOO_MANY_CARDS', message: 'Máximo de 500 cards por operação em lote.' });
      }

      if (!cardIds.every(id => typeof id === 'string' && id.trim().length > 0)) {
        return res.status(400).json({ error: 'INVALID_CARD_IDS', message: 'Todos os cardIds devem ser identificadores válidos.' });
      }

      const repo = getRepo();
      let affectedCount = 0;

      if (action === 'move') {
        if (!targetDeckId || typeof targetDeckId !== 'string') {
          return res.status(400).json({ error: 'TARGET_DECK_REQUIRED', message: 'Baralho de destino é obrigatório para mover.' });
        }
        const targetDeck = repo.getDeck(user.userId, targetDeckId);
        if (!targetDeck) {
          return res.status(404).json({ error: 'TARGET_DECK_NOT_FOUND', message: 'Baralho de destino não encontrado ou não pertence a você.' });
        }
        affectedCount = repo.bulkMoveCards(user.userId, cardIds, targetDeckId);
      } else if (action === 'suspend') {
        affectedCount = repo.bulkSuspendCards(user.userId, cardIds, suspend !== false);
      } else if (action === 'delete') {
        affectedCount = repo.bulkDeleteCards(user.userId, cardIds);
      } else if (action === 'set_importance' || action === 'importance') {
        if (!importance || !isValidImportance(importance)) {
          return res.status(400).json({ error: 'INVALID_IMPORTANCE', message: 'Importância deve ser baixa, normal, alta ou essencial.' });
        }
        affectedCount = repo.bulkSetImportance(user.userId, cardIds, normalizeImportance(importance));
      }

      return res.json({ success: true, affectedCount });
    } catch (err: any) {
      if (err.message === 'TARGET_DECK_NOT_FOUND') {
        return res.status(404).json({ error: 'TARGET_DECK_NOT_FOUND', message: 'Baralho de destino não encontrado.' });
      }
      return res.status(500).json({ error: 'BULK_ACTION_FAILED', message: 'Falha interna.' });
    }
  });

  router.patch('/cards/:id/importance', requireAuthMiddleware, noteMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const cardId = req.params.id;
      const { importance } = req.body || {};

      if (!importance || !isValidImportance(importance)) {
        return res.status(400).json({ error: 'INVALID_IMPORTANCE', message: 'Importância deve ser baixa, normal, alta ou essencial.' });
      }

      const repo = getRepo();
      const card = repo.getCard(user.userId, cardId);
      if (!card) {
        return res.status(404).json({ error: 'CARD_NOT_FOUND', message: 'Cartão não encontrado.' });
      }

      repo.bulkSetImportance(user.userId, [cardId], normalizeImportance(importance));
      const updatedCard = repo.getCard(user.userId, cardId);

      return res.json({ success: true, card: updatedCard });
    } catch (err: any) {
      return res.status(500).json({ error: 'SET_IMPORTANCE_FAILED', message: 'Falha interna.' });
    }
  });

  router.delete('/cards/:id', requireAuthMiddleware, noteMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const cardId = req.params.id;
      const repo = getRepo();
      const card = repo.getCard(user.userId, cardId);
      if (!card) {
        return res.status(404).json({ error: 'CARD_NOT_FOUND', message: 'Cartão não encontrado ou não pertence a você.' });
      }
      const affected = repo.bulkDeleteCards(user.userId, [cardId]);
      if (affected === 0) {
        return res.status(404).json({ error: 'CARD_NOT_FOUND', message: 'Cartão não encontrado ou não pertence a você.' });
      }
      return res.json({ success: true, message: 'Flashcard apagado permanentemente.' });
    } catch (err: any) {
      return res.status(500).json({ error: 'DELETE_CARD_FAILED', message: 'Falha interna.' });
    }
  });

  router.delete('/notes/:id', requireAuthMiddleware, noteMutationLimiter, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const noteId = req.params.id;
      const repo = getRepo();
      const note = repo.getNote(user.userId, noteId);
      if (!note) {
        return res.status(404).json({ error: 'NOTE_NOT_FOUND', message: 'Nota não encontrada ou não pertence a você.' });
      }
      const deleted = repo.deleteNote(user.userId, noteId);
      if (!deleted) {
        return res.status(404).json({ error: 'NOTE_NOT_FOUND', message: 'Nota não encontrada ou não pertence a você.' });
      }
      return res.json({ success: true, message: 'Nota apagada permanentemente.' });
    } catch (err: any) {
      return res.status(500).json({ error: 'DELETE_NOTE_FAILED', message: 'Falha interna.' });
    }
  });

  // =========================================================================
  // 7. STATISTICS & HEATMAP
  // =========================================================================

  router.get('/stats', requireAuthMiddleware, (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const deckId = req.query.deckId ? String(req.query.deckId) : undefined;
      const repo = getRepo();
      const stats = repo.getStatsSummary(user.userId, deckId);

      return res.json({ success: true, stats });
    } catch (err: any) {
      return res.status(500).json({ error: 'STATS_FAILED', message: 'Falha interna.' });
    }
  });

  // =========================================================================
  // 8. APKG EXPORT & IMPORT (Official Anki Compatibility)
  // =========================================================================

  router.get('/export-apkg', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const deckId = req.query.deckId ? String(req.query.deckId) : undefined;
      const repo = getRepo();

      const allDecks = repo.listDecks(user.userId);
      const deckMap = new Map<string, any>(allDecks.map(d => [d.id, d]));

      const getFullPath = (d: any, visited = new Set<string>()): string => {
        if (d.name.includes('::') || !d.parentDeckId || visited.has(d.id)) return d.name;
        visited.add(d.id);
        const parent = deckMap.get(d.parentDeckId);
        if (!parent) return d.name;
        return `${getFullPath(parent, visited)}::${d.name}`;
      };

      let exportDeckIds: string[] = [];
      let exportDecks: any[] = [];

      if (deckId) {
        const rootTarget = allDecks.find(d => d.id === deckId);
        if (!rootTarget) {
          return res.status(404).json({ error: 'NO_DECKS_TO_EXPORT' });
        }
        const descendantIds = repo.getDescendantDeckIds(user.userId, deckId);
        exportDeckIds = descendantIds;
        exportDecks = allDecks
          .filter(d => descendantIds.includes(d.id))
          .map(d => ({ ...d, name: getFullPath(d) }));
      } else {
        exportDeckIds = allDecks.map(d => d.id);
        exportDecks = allDecks.map(d => ({ ...d, name: getFullPath(d) }));
      }

      if (exportDecks.length === 0) {
        return res.status(404).json({ error: 'NO_DECKS_TO_EXPORT' });
      }

      const notetypes = repo.listNoteTypes(user.userId);
      const cards = repo.getCardsByDeckIds(user.userId, exportDeckIds);

      const notesMap = new Map<string, any>();
      for (const card of cards) {
        if (card.note) {
          notesMap.set(card.note.id, card.note);
        }
      }

      const mediaFiles = new Map<string, Buffer>();
      for (const note of notesMap.values()) {
        const filenames = AnkiRepository.extractMediaFilenames(note.fields);
        for (const filename of filenames) {
          if (!mediaFiles.has(filename)) {
            const asset = await repo.getMedia(user.userId, filename);
            if (asset?.buffer) {
              mediaFiles.set(filename, asset.buffer);
            }
          }
        }
      }

      const apkgBuffer = await AnkiApkgService.exportApkg({
        decks: exportDecks,
        notetypes,
        notes: Array.from(notesMap.values()),
        cards,
        mediaFiles: Array.from(mediaFiles.entries()).map(([filename, buffer]) => ({ filename, buffer })),
      });

      const rootExportDeck = deckId ? allDecks.find(d => d.id === deckId) : null;
      const exportFilename = rootExportDeck
        ? `${rootExportDeck.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.apkg`
        : 'Colecao_Anki_CFO.apkg';

      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${exportFilename}"`);
      return res.send(apkgBuffer);
    } catch (err: any) {
      return res.status(500).json({ error: 'EXPORT_FAILED', message: 'Falha interna.' });
    }
  });

  router.post('/import-apkg', requireAuthMiddleware, apkgImportLimiter, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { base64Data } = req.body || {};

      if (!base64Data || typeof base64Data !== 'string') {
        return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'base64Data do arquivo .apkg é obrigatório.' });
      }

      // Limite de segurança de 25MB para o payload base64
      if (base64Data.length > 25 * 1024 * 1024) {
        return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: 'O arquivo .apkg excede o limite máximo permitido de 25MB.' });
      }

      const apkgBuffer = Buffer.from(base64Data.replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (apkgBuffer.length === 0) {
        return res.status(400).json({ error: 'INVALID_APKG', message: 'Conteúdo .apkg inválido.' });
      }
      const parsed = await AnkiApkgService.parseApkg(apkgBuffer);
      const repo = getRepo();
      const existingDecks = repo.listDecks(user.userId);
      const currentDeckCount = repo.countDecks(user.userId);
      const newDecksNeeded = parsed.decks.filter(d => !existingDecks.some(ed => ed.name.toLowerCase() === d.name.toLowerCase())).length;

      if (currentDeckCount + newDecksNeeded > AnkiRepository.MAX_DECKS_PER_USER) {
        return res.status(400).json({
          error: 'MAX_DECKS_EXCEEDED',
          message: `A importação excederia o limite máximo de ${AnkiRepository.MAX_DECKS_PER_USER} baralhos. Você possui ${currentDeckCount} baralhos.`,
        });
      }

      // Persist all referenced media before creating cards so an upload failure
      // cannot leave imported notes pointing at missing images.
      // Validate actual magic bytes for images and disallow active SVG/HTML payloads.
      let mediaSavedCount = 0;
      for (const mf of parsed.mediaFiles) {
        if (!isSafeMediaParam(mf.filename) || mf.buffer.length === 0) continue;
        const ext = path.extname(mf.filename).toLowerCase();
        if (ext === '.svg' || ext === '.html' || ext === '.htm') continue;
        let mime: string | null = null;
        if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
          const check = validateImageBuffer(mf.buffer, 5 * 1024 * 1024);
          if (!check.valid || !check.detectedMime) continue;
          mime = check.detectedMime;
        } else if (ext === '.gif') {
          const isGif = mf.buffer.length >= 6 &&
            mf.buffer.length <= 5 * 1024 * 1024 &&
            (mf.buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || mf.buffer.subarray(0, 6).toString('ascii') === 'GIF89a');
          if (!isGif) continue;
          mime = 'image/gif';
        } else if (ext === '.mp3' || ext === '.ogg' || ext === '.wav' || ext === '.m4a') {
          if (mf.buffer.length < 4 || mf.buffer.length > 5 * 1024 * 1024) continue;
          const b = mf.buffer;
          const validAudio =
            (ext === '.mp3' && (b.subarray(0, 3).toString('ascii') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0))) ||
            (ext === '.ogg' && b.subarray(0, 4).toString('ascii') === 'OggS') ||
            (ext === '.wav' && b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WAVE') ||
            (ext === '.m4a' && b.length >= 8 && b.subarray(4, 8).toString('ascii') === 'ftyp');
          if (!validAudio) continue;
          mime = ext === '.mp3' ? 'audio/mpeg' : ext === '.ogg' ? 'audio/ogg' : ext === '.wav' ? 'audio/wav' : 'audio/mp4';
        }
        if (!mime) continue;
        await repo.saveMedia(user.userId, mf.filename, mf.buffer, mime);
        mediaSavedCount++;
      }

      // Ensure default config
      const config = repo.ensureDefaultDeckConfig(user.userId);
      const existingNotetypes = repo.ensureDefaultNoteTypes(user.userId);
      const basicNt = existingNotetypes.find(n => n.name === 'Basic') || existingNotetypes[0];

      let createdDecksCount = 0;
      let createdNotesCount = 0;
      let createdCardsCount = 0;

      // Map lowercase deck name -> deckId (aligned with case-insensitive deck count check)
      const deckNameToId = new Map<string, string>();
      existingDecks.forEach(d => deckNameToId.set(d.name.toLowerCase(), d.id));

      for (const pd of parsed.decks) {
        const key = pd.name.toLowerCase();
        if (!deckNameToId.has(key)) {
          const newDeck = repo.createDeck(user.userId, {
            name: pd.name,
            description: pd.description,
            configId: config.id,
          });
          deckNameToId.set(key, newDeck.id);
          createdDecksCount++;
        }
      }

      // If no deck was in package, ensure Default deck
      if (deckNameToId.size === 0) {
        const def = repo.createDeck(user.userId, { name: 'Importados' });
        deckNameToId.set('importados', def.id);
      }

      const defaultDeckId = Array.from(deckNameToId.values())[0];

      // Import notes
      for (const pn of parsed.notes) {
        const targetDeckId = deckNameToId.get(pn.deckName.toLowerCase()) || defaultDeckId;
        const targetNt = existingNotetypes.find(n => n.name === pn.notetypeName) || basicNt;

        const res = repo.createNote(user.userId, {
          deckId: targetDeckId,
          notetypeId: targetNt.id,
          fields: pn.fields,
          tags: pn.tags,
        });

        createdNotesCount++;
        createdCardsCount += res.cards.length;
      }

      return res.json({
        success: true,
        message: 'Pacote .apkg importado com sucesso!',
        decksCreated: createdDecksCount,
        notesCreated: createdNotesCount,
        cardsCreated: createdCardsCount,
        mediaSaved: mediaSavedCount,
      });
    } catch (err: any) {
      if (err instanceof MediaStorageNotConfiguredError) {
        return res.status(503).json({ error: 'MEDIA_STORAGE_UNAVAILABLE', message: 'O armazenamento persistente de imagens está indisponível.' });
      }
      if (typeof err?.message === 'string' && err.message.startsWith('INVALID_APKG')) {
        return res.status(400).json({ error: 'INVALID_APKG', message: 'Pacote .apkg inválido ou corrompido.' });
      }
      return res.status(500).json({ error: 'IMPORT_FAILED', message: 'Falha interna.' });
    }
  });

  // =========================================================================
  // 9. USER MEDIA ASSETS (Images in Flashcards)
  // =========================================================================

  const handleMediaUpload = async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      const { imageBase64, filename } = req.body || {};

      if (!imageBase64 || typeof imageBase64 !== 'string') {
        return res.status(400).json({
          error: 'INVALID_PAYLOAD',
          message: 'Dados da imagem (imageBase64) são obrigatórios.',
        });
      }

      const MAX_MEDIA_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
      if (imageBase64.length > Math.ceil((MAX_MEDIA_SIZE_BYTES * 4) / 3) + 256) {
        return res.status(400).json({
          error: 'INVALID_IMAGE',
          message: 'O tamanho da imagem excede o limite máximo permitido de 5MB.',
        });
      }

      const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, '');
      const buffer = Buffer.from(base64Data, 'base64');

      const validation = validateImageBuffer(buffer, MAX_MEDIA_SIZE_BYTES);
      if (!validation.valid || !validation.extension) {
        return res.status(400).json({
          error: 'INVALID_IMAGE',
          message: validation.error || 'Formato de imagem inválido. Apenas JPG, PNG ou WEBP são permitidos.',
        });
      }

      // Gera nome único e seguro sem caracteres perigosos
      let safeBase = '';
      if (filename && typeof filename === 'string') {
        safeBase = path.basename(filename, path.extname(filename)).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
      }
      const randomSuffix = crypto.randomBytes(4).toString('hex');
      const finalFilename = safeBase
        ? `${safeBase}_${randomSuffix}.${validation.extension}`
        : `img_${Date.now()}_${randomSuffix}.${validation.extension}`;

      const repo = getRepo();
      const media = await repo.saveMedia(user.userId, finalFilename, buffer, validation.detectedMime!);

      return res.json({
        success: true,
        filename: media.filename,
        url: `/api/anki/media/${media.filename}`,
        mimeType: media.mimeType,
        sizeBytes: media.fileSize,
      });
    } catch (err: any) {
      if (err instanceof MediaStorageNotConfiguredError) {
        return res.status(503).json({ error: 'MEDIA_STORAGE_UNAVAILABLE', message: 'O armazenamento persistente de imagens está indisponível.' });
      }
      return res.status(500).json({ error: 'UPLOAD_FAILED', message: 'Falha interna.' });
    }
  };

  router.post('/media/upload', requireAuthMiddleware, mediaUploadLimiter, handleMediaUpload);
  router.post('/media', requireAuthMiddleware, mediaUploadLimiter, handleMediaUpload);

  router.get('/media/:filename', requireAuthMiddleware, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      if (!isSafeMediaParam(req.params.filename)) {
        return res.status(400).json({ error: 'INVALID_FILENAME' });
      }
      const repo = getRepo();
      const asset = await repo.getMedia(user.userId, req.params.filename);

      if (!asset) {
        return res.status(404).json({ error: 'MEDIA_NOT_FOUND' });
      }

      const normalizedMime = String(asset.media.mimeType || '').split(';', 1)[0].trim().toLowerCase();
      const safeMime = SAFE_ANKI_MEDIA_MIMES.has(normalizedMime) ? normalizedMime : 'application/octet-stream';
      res.setHeader('Content-Type', safeMime);
      if (safeMime === 'application/octet-stream') {
        res.setHeader('Content-Disposition', 'attachment');
      }
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox;");
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.vary('Cookie');
      res.vary('Authorization');
      return res.send(asset.buffer);
    } catch (err: any) {
      if (err instanceof MediaStorageNotConfiguredError) {
        return res.status(503).json({ error: 'MEDIA_STORAGE_UNAVAILABLE' });
      }
      return res.status(500).json({ error: 'GET_MEDIA_FAILED', message: 'Falha interna.' });
    }
  });

  router.delete('/media/:filename', requireAuthMiddleware, noteMutationLimiter, async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      if (!isSafeMediaParam(req.params.filename)) {
        return res.status(400).json({ error: 'INVALID_FILENAME' });
      }
      const repo = getRepo();
      const deleted = await repo.deleteMedia(user.userId, req.params.filename);
      if (!deleted) {
        return res.status(404).json({ error: 'MEDIA_NOT_FOUND', message: 'Mídia não encontrada ou não pertence ao usuário.' });
      }
      return res.json({ success: true, message: 'Mídia excluída com sucesso.' });
    } catch (err: any) {
      if (err?.message === 'MEDIA_IN_USE') {
        return res.status(409).json({ error: 'MEDIA_IN_USE', message: 'Remova a imagem dos cartões antes de excluí-la.' });
      }
      return res.status(500).json({ error: 'DELETE_MEDIA_FAILED', message: 'Falha interna.' });
    }
  });

  return router;
}
