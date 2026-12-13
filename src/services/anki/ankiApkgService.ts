/**
 * CFO CBMERJ - Real Anki .APKG Package Exporter & Importer
 * 
 * Complies with official Anki .apkg specifications (ankitects/anki):
 * - ZIP archive containing `collection.anki2` (SQLite 3 database)
 * - `media` file (JSON dictionary mapping file index to filename)
 * - Media assets (images, audio) mapped by index "0", "1", ...
 * - Schema tables: col, notes, cards, revlog, graves
 * - Preserves NoteTypes, Fields, CardTemplates, Decks, Scheduling, and Tags
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import JSZip from 'jszip';

const dynamicRequire = createRequire(process.cwd() + '/');

function getSqliteDatabaseSync(): typeof DatabaseSync {
  return dynamicRequire('node:sqlite').DatabaseSync;
}
import {
  AnkiCard,
  AnkiDeck,
  AnkiNote,
  AnkiNoteType,
  CardQueue,
  CardType,
} from './ankiTypes';

export interface ApkgExportData {
  decks: AnkiDeck[];
  notetypes: AnkiNoteType[];
  notes: AnkiNote[];
  cards: AnkiCard[];
  mediaFiles?: Array<{ filename: string; buffer: Buffer }>;
}

export interface ApkgImportResult {
  decksCount: number;
  notesCount: number;
  cardsCount: number;
  mediaCount: number;
  importedDecks: Array<{ name: string; cardCount: number }>;
}

export class AnkiApkgService {
  /**
   * Generates a valid .apkg file Buffer compatible with official Anki Desktop.
   */
  public static async exportApkg(data: ApkgExportData): Promise<Buffer> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anki-export-'));
    const dbPath = path.join(tempDir, 'collection.anki2');

    try {
      const DatabaseSyncClass = getSqliteDatabaseSync();
      const db = new DatabaseSyncClass(dbPath);

      // Create official Anki collection schema
      db.exec(`
        CREATE TABLE col (
          id integer primary key,
          crt integer,
          mod integer,
          scm integer,
          ver integer,
          dty integer,
          usn integer,
          ls integer,
          conf text,
          models text,
          decks text,
          dconf text,
          tags text
        );

        CREATE TABLE notes (
          id integer primary key,
          guid text not null,
          mid integer not null,
          mod integer not null,
          usn integer not null,
          tags text not null,
          flds text not null,
          sfld text not null,
          csum integer,
          flags integer not null,
          data text not null
        );

        CREATE TABLE cards (
          id integer primary key,
          nid integer not null,
          did integer not null,
          ord integer not null,
          mod integer not null,
          usn integer not null,
          type integer not null,
          queue integer not null,
          due integer not null,
          ivl integer not null,
          factor integer not null,
          reps integer not null,
          lapses integer not null,
          left integer not null,
          odue integer not null,
          odid integer not null,
          flags integer not null,
          data text not null
        );

        CREATE TABLE revlog (
          id integer primary key,
          cid integer not null,
          usn integer not null,
          ease integer not null,
          ivl integer not null,
          lastIvl integer not null,
          factor integer not null,
          time integer not null,
          type integer not null
        );

        CREATE TABLE graves (
          usn integer not null,
          oid integer not null,
          type integer not null
        );
      `);

      const nowSeconds = Math.floor(Date.now() / 1000);
      const nowMs = Date.now();

      // Build Anki models JSON
      const modelsObj: Record<string, any> = {};
      const modelIdMap = new Map<string, number>();

      let modelCounter = 1600000000000;
      for (const nt of data.notetypes) {
        modelCounter += 1;
        modelIdMap.set(nt.id, modelCounter);

        modelsObj[String(modelCounter)] = {
          id: modelCounter,
          name: nt.name,
          type: nt.kind === 'cloze' ? 1 : 0,
          mod: nowSeconds,
          usn: -1,
          sortf: 0,
          did: 1,
          tmpls: nt.templates.map((t, idx) => ({
            name: t.name || `Card ${idx + 1}`,
            ord: idx,
            qfmt: t.qfmt,
            afmt: t.afmt,
            bqfmt: t.bqfmt || '',
            bafmt: t.bafmt || '',
            did: null,
          })),
          flds: nt.fields.map((f, idx) => ({
            name: f.name,
            ord: idx,
            sticky: false,
            rtl: false,
            font: f.fontName || 'Arial',
            size: f.fontSize || 20,
            media: [],
          })),
          css: nt.css || '',
          latexPre: '\\documentclass[12pt]{article}\n\\special{papersize=3in,5in}\n\\usepackage[utf8]{inputenc}\n\\usepackage{amssymb,amsmath}\n\\pagestyle{empty}\n\\setlength{\\parindent}{0in}\n\\begin{document}\n',
          latexPost: '\\end{document}',
        };
      }

      // Build Anki decks JSON
      const decksObj: Record<string, any> = {
        '1': {
          id: 1,
          mod: nowSeconds,
          name: 'Default',
          usn: -1,
          lrnToday: [0, 0],
          revToday: [0, 0],
          newToday: [0, 0],
          timeToday: [0, 0],
          maxTaken: 60,
          collapsed: false,
          browserCollapsed: false,
          desc: '',
          dyn: 0,
          conf: 1,
        }
      };
      const deckIdMap = new Map<string, number>();
      let deckCounter = 1700000000000;

      for (const d of data.decks) {
        deckCounter += 1;
        deckIdMap.set(d.id, deckCounter);
        decksObj[String(deckCounter)] = {
          id: deckCounter,
          mod: nowSeconds,
          name: d.name,
          usn: -1,
          // Anki schema 11 requires each daily counter as [day, amount].
          lrnToday: [0, 0],
          revToday: [0, 0],
          newToday: [0, 0],
          timeToday: [0, 0],
          maxTaken: 60,
          collapsed: d.isCollapsed ? true : false,
          browserCollapsed: false,
          desc: d.description || '',
          dyn: 0,
          conf: 1,
        };
      }

      // Insert col record
      const colConf = JSON.stringify({
        nextPos: 1,
        estTimes: true,
        activeDecks: [1],
        sortType: 'noteFld',
        timeLim: 0,
        sortBackwards: false,
        addToCur: true,
        curDeck: 1,
        curModel: modelCounter,
        collapseTime: 1200,
      });

      const dconf = JSON.stringify({
        '1': {
          id: 1,
          mod: nowSeconds,
          name: 'Default',
          usn: 0,
          maxTaken: 60,
          autoplay: true,
          timer: 0,
          replayq: true,
          new: {
            bury: true,
            delays: [1, 10],
            initialFactor: 2500,
            ints: [1, 4, 0],
            order: 1,
            perDay: 20,
          },
          rev: {
            bury: true,
            ease4: 1.3,
            ivlFct: 1,
            maxIvl: 36500,
            perDay: 200,
            minSpace: 1,
          },
          lapse: {
            delays: [10],
            leechAction: 0,
            leechFails: 8,
            minInt: 1,
            mult: 0,
          },
        }
      });

      db.prepare(`
        INSERT INTO col (id, crt, mod, scm, ver, dty, usn, ls, conf, models, decks, dconf, tags)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        1,
        nowSeconds,
        nowMs,
        nowMs,
        11,
        0,
        0,
        0,
        colConf,
        JSON.stringify(modelsObj),
        JSON.stringify(decksObj),
        dconf,
        '{}'
      );

      // Insert notes
      const noteIdMap = new Map<string, number>();
      let noteCounter = 1800000000000;

      const insertNote = db.prepare(`
        INSERT INTO notes (id, guid, mid, mod, usn, tags, flds, sfld, csum, flags, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const n of data.notes) {
        noteCounter += 1;
        noteIdMap.set(n.id, noteCounter);

        const mid = modelIdMap.get(n.notetypeId) || modelCounter;
        const fldsStr = n.fields.join('\x1f');
        const sfld = n.fields[0] || '';
        const tagsStr = n.tags && n.tags.length > 0 ? ` ${n.tags.join(' ')} ` : '';

        // Simple checksum of first field
        let csum = 0;
        if (sfld) {
          const hash = crypto.createHash('sha1').update(sfld).digest('hex');
          csum = parseInt(hash.substring(0, 8), 16);
        }

        insertNote.run(
          noteCounter,
          n.guid || crypto.randomUUID(),
          mid,
          nowSeconds,
          -1,
          tagsStr,
          fldsStr,
          sfld,
          csum,
          0,
          ''
        );
      }

      // Insert cards
      let cardCounter = 1900000000000;
      const insertCard = db.prepare(`
        INSERT INTO cards (id, nid, did, ord, mod, usn, type, queue, due, ivl, factor, reps, lapses, left, odue, odid, flags, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const c of data.cards) {
        cardCounter += 1;
        const nid = noteIdMap.get(c.noteId);
        if (!nid) continue;

        const did = deckIdMap.get(c.deckId) || 1;
        const factor = Math.round((c.easeFactor || 2.5) * 1000);

        insertCard.run(
          cardCounter,
          nid,
          did,
          c.templateOrd || 0,
          nowSeconds,
          -1,
          c.cardType || CardType.New,
          c.queue || CardQueue.New,
          c.due || 0,
          c.intervalDays || 0,
          factor,
          c.reps || 0,
          c.lapses || 0,
          0,
          0,
          0,
          c.flags || 0,
          ''
        );
      }

      db.close();

      // Package everything into ZIP
      const zip = new JSZip();
      const dbBuffer = fs.readFileSync(dbPath);
      zip.file('collection.anki2', dbBuffer);

      // Media index mapping
      const mediaMap: Record<string, string> = {};
      if (data.mediaFiles && data.mediaFiles.length > 0) {
        data.mediaFiles.forEach((mf, idx) => {
          const idxStr = String(idx);
          mediaMap[idxStr] = mf.filename;
          zip.file(idxStr, mf.buffer);
        });
      }
      zip.file('media', JSON.stringify(mediaMap));

      return await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  }

  private static readZipEntryBounded(entry: JSZip.JSZipObject, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const stream = entry.nodeStream('nodebuffer');
      stream.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          settled = true;
          try { (stream as any).destroy?.(); } catch {}
          reject(new Error('INVALID_APKG: entry exceeds maximum allowed uncompressed size'));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks, total));
      });
      stream.on('error', (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
  }

  /**
   * Imports an official .apkg package, parsing notes, decks, cards, templates and media.
   */
  public static async parseApkg(apkgBuffer: Buffer): Promise<{
    decks: Array<{ name: string; description?: string }>;
    notetypes: Array<{ name: string; kind: 'standard' | 'cloze'; fields: string[]; qfmt: string; afmt: string; css: string }>;
    notes: Array<{ deckName: string; notetypeName: string; fields: string[]; tags: string[] }>;
    mediaFiles: Array<{ filename: string; buffer: Buffer }>;
  }> {
    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(apkgBuffer);
    } catch {
      throw new Error('INVALID_APKG: invalid zip archive');
    }
    if (Object.keys(zip.files).length > 5000) {
      throw new Error('INVALID_APKG: package contains too many zip entries');
    }
    const colFile = zip.file('collection.anki2') || zip.file('collection.anki21');

    if (!colFile) {
      throw new Error('INVALID_APKG: collection.anki2 not found inside package');
    }

    const MAX_COL_DB_BYTES = 50 * 1024 * 1024;
    const declaredColSize = Number((colFile as any)._data?.uncompressedSize || 0);
    if (declaredColSize > MAX_COL_DB_BYTES) {
      throw new Error('INVALID_APKG: collection.anki2 exceeds maximum allowed uncompressed size');
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anki-import-'));
    const tempDbPath = path.join(tempDir, 'import.sqlite');

    try {
      const colBuffer = await this.readZipEntryBounded(colFile, MAX_COL_DB_BYTES);
      const sqliteMagic = Buffer.from('SQLite format 3\0', 'ascii');
      if (colBuffer.length < sqliteMagic.length || !colBuffer.subarray(0, sqliteMagic.length).equals(sqliteMagic)) {
        throw new Error('INVALID_APKG: collection.anki2 is not a valid SQLite database');
      }
      fs.writeFileSync(tempDbPath, colBuffer, { mode: 0o600 });

      const DatabaseSyncClass = getSqliteDatabaseSync();
      const db = new DatabaseSyncClass(tempDbPath, { readOnly: true });

      const parsedDecks: Array<{ name: string; description?: string }> = [];
      const parsedNotetypes: Array<{ name: string; kind: 'standard' | 'cloze'; fields: string[]; qfmt: string; afmt: string; css: string }> = [];
      const parsedNotes: Array<{ deckName: string; notetypeName: string; fields: string[]; tags: string[] }> = [];

      try {
        try { db.exec('PRAGMA trusted_schema = OFF;'); } catch {}
        const requiredTables = db.prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('col', 'notes', 'cards')`
        ).all() as Array<{ name: string }>;
        if (requiredTables.length < 3) {
          throw new Error('INVALID_APKG: required Anki tables missing');
        }

        // Extract col metadata
        const colRow = db.prepare('SELECT models, decks FROM col LIMIT 1').get() as any;
        if (!colRow) {
          throw new Error('INVALID_APKG: col record is empty');
        }

        let modelsObj: Record<string, any> = {};
        let decksObj: Record<string, any> = {};

        try {
          const parsedModels = JSON.parse(colRow.models);
          if (parsedModels && typeof parsedModels === 'object' && !Array.isArray(parsedModels)) {
            modelsObj = parsedModels;
          }
        } catch {}
        try {
          const parsedDecksObj = JSON.parse(colRow.decks);
          if (parsedDecksObj && typeof parsedDecksObj === 'object' && !Array.isArray(parsedDecksObj)) {
            decksObj = parsedDecksObj;
          }
        } catch {}

        // Map deckId -> deckName
        const deckIdToName = new Map<number, string>();

        let deckCount = 0;
        for (const [idStr, d] of Object.entries(decksObj)) {
          if (++deckCount > 500) break;
          if (!d || typeof d !== 'object') continue;
          const id = parseInt(idStr, 10);
          const rawName = typeof d.name === 'string' ? d.name : 'Default';
          const cleanName = rawName.replace(/[<>]/g, '').trim().slice(0, 80) || 'Default';
          deckIdToName.set(id, cleanName);
          if (cleanName !== 'Default') {
            const desc = typeof d.desc === 'string' ? d.desc.slice(0, 500) : '';
            parsedDecks.push({ name: cleanName, description: desc });
          }
        }

        // Map modelId -> notetype details
        const modelIdToNotetype = new Map<number, any>();

        let modelCount = 0;
        for (const [idStr, m] of Object.entries(modelsObj)) {
          if (++modelCount > 200) break;
          if (!m || typeof m !== 'object') continue;
          const id = parseInt(idStr, 10);
          const rawFields = Array.isArray(m.flds) ? m.flds.slice(0, 50) : [];
          const fields = rawFields.map((f: any) => (typeof f?.name === 'string' ? f.name.slice(0, 80) : 'Field'));
          const tmpl = (Array.isArray(m.tmpls) && m.tmpls[0]) || { qfmt: '{{Front}}', afmt: '{{FrontSide}}<hr>{{Back}}' };
          const kind: 'standard' | 'cloze' = m.type === 1 ? 'cloze' : 'standard';

          const ntInfo = {
            name: typeof m.name === 'string' ? m.name.slice(0, 80) : 'Basic',
            kind,
            fields,
            qfmt: typeof tmpl?.qfmt === 'string' ? tmpl.qfmt : '',
            afmt: typeof tmpl?.afmt === 'string' ? tmpl.afmt : '',
            css: typeof m.css === 'string' ? m.css : '',
          };

          modelIdToNotetype.set(id, ntInfo);
          parsedNotetypes.push(ntInfo);
        }

        // Extract notes and map to their target decks via cards (capped to 2000 to prevent DoS)
        const MAX_IMPORT_NOTES = 2000;
        const notesRows = db.prepare(`
          SELECT n.id, n.mid, n.flds, n.tags, c.did
          FROM notes n
          LEFT JOIN cards c ON c.nid = n.id
          GROUP BY n.id
          LIMIT ?
        `).all(MAX_IMPORT_NOTES) as any[];

        for (const row of notesRows) {
          const nt = modelIdToNotetype.get(row.mid);
          const deckName = deckIdToName.get(row.did) || 'Default';
          const fields = typeof row.flds === 'string' ? row.flds.split('\x1f') : [];
          const rawTags = typeof row.tags === 'string' ? row.tags.trim().split(/\s+/).filter(Boolean) : [];

          parsedNotes.push({
            deckName,
            notetypeName: nt ? nt.name : 'Basic',
            fields,
            tags: rawTags,
          });
        }
      } finally {
        try { db.close(); } catch {}
      }

      // Extract media (safe whitelisted extensions only, max 150 files, max 5MB each, max 50MB total)
      const MAX_MEDIA_FILES = 150;
      const MAX_MEDIA_FILE_BYTES = 5 * 1024 * 1024; // 5MB
      const MAX_TOTAL_MEDIA_BYTES = 50 * 1024 * 1024; // 50MB cumulative cap against zip bombs
      const ALLOWED_MEDIA_EXTS = new Set([
        '.jpg', '.jpeg', '.png', '.gif', '.webp',
        '.mp3', '.ogg', '.wav', '.m4a'
      ]);

      const mediaFiles: Array<{ filename: string; buffer: Buffer }> = [];
      let totalMediaBytes = 0;
      const mediaEntry = zip.file('media');

      if (mediaEntry) {
        try {
          const MAX_MEDIA_MANIFEST_BYTES = 2 * 1024 * 1024;
          const declaredManifestSize = Number((mediaEntry as any)._data?.uncompressedSize || 0);
          if (declaredManifestSize > MAX_MEDIA_MANIFEST_BYTES) {
            throw new Error('INVALID_APKG: media manifest exceeds maximum allowed size');
          }
          const mediaMapBuf = await this.readZipEntryBounded(mediaEntry, MAX_MEDIA_MANIFEST_BYTES);
          const rawMediaMap = JSON.parse(mediaMapBuf.toString('utf8'));
          if (!rawMediaMap || typeof rawMediaMap !== 'object' || Array.isArray(rawMediaMap)) {
            throw new Error('INVALID_APKG: invalid media manifest');
          }
          const mediaMap = rawMediaMap as Record<string, unknown>;

          for (const [idxStr, originalFilename] of Object.entries(mediaMap)) {
            if (mediaFiles.length >= MAX_MEDIA_FILES || totalMediaBytes >= MAX_TOTAL_MEDIA_BYTES) break;
            if (!/^\d+$/.test(idxStr)) continue;
            if (typeof originalFilename !== 'string') continue;
            const safeFilename = path.basename(originalFilename).replace(/[^a-zA-Z0-9._-]/g, '_');
            if (!safeFilename || safeFilename === '.' || safeFilename === '..' || safeFilename.startsWith('.') || safeFilename.includes('..')) continue;
            const ext = path.extname(safeFilename).toLowerCase();
            if (!ALLOWED_MEDIA_EXTS.has(ext)) continue;

            const assetFile = zip.file(idxStr);
            if (assetFile) {
              const declaredSize = Number((assetFile as any)._data?.uncompressedSize || 0);
              const remainingBudget = MAX_TOTAL_MEDIA_BYTES - totalMediaBytes;
              const entryMax = Math.min(MAX_MEDIA_FILE_BYTES, remainingBudget);
              if (declaredSize > entryMax) continue;
              try {
                const buffer = await this.readZipEntryBounded(assetFile, entryMax);
                totalMediaBytes += buffer.length;
                mediaFiles.push({ filename: safeFilename, buffer });
              } catch {
                // Skip oversized or malformed media entry
              }
            }
          }
        } catch {}
      }

      return {
        decks: parsedDecks,
        notetypes: parsedNotetypes,
        notes: parsedNotes,
        mediaFiles,
      };
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  }
}
