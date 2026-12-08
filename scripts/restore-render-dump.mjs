import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const { Pool } = pg;

const dumpDir = process.env.RENDER_DUMP_DIR || 'C:/Users/renas/Downloads/2026-10-10T04_23Z/cfo_app_dev';
const tablesMetaPath = 'scripts/dump-tables.json';
const tocPath = path.join(dumpDir, 'toc.dat');
const quoteIdent = (name) => {
  const clean = String(name).replace(/^"+|"+$/g, '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) throw new Error(`INVALID_IDENTIFIER: ${name}`);
  return `"${clean}"`;
};

const targetUrl = process.env.TARGET_DATABASE_URL || process.env.SUPABASE_DATABASE_URL || process.argv[2];

if (!targetUrl) {
  console.error('ERRO: URL do Supabase não fornecida.');
  process.exit(1);
}

const target = new URL(targetUrl);
const targetDatabase = decodeURIComponent(target.pathname.slice(1));
if (process.env.ALLOW_DISPOSABLE_RESTORE !== 'true' || !/(?:^|_)(?:restore|migration)_test$/i.test(targetDatabase)) {
  throw new Error('RESTORE_REFUSED: use an explicitly disposable database ending in _restore_test or _migration_test');
}

const tables = JSON.parse(fs.readFileSync(tablesMetaPath, 'utf-8'));

// Extrai as definições originais exatas de CREATE TABLE diretamente do toc.dat em UTF-8
const tocStr = fs.readFileSync(tocPath, 'utf-8');
const ddlRegex = /CREATE TABLE "public"\."([^"]+)"\s*\([^;]+;/gi;
const ddlMap = new Map();
let ddlMatch;
while ((ddlMatch = ddlRegex.exec(tocStr)) !== null) {
  ddlMap.set(ddlMatch[1], ddlMatch[0]);
}

const booleanColumns = new Set([
  'is_active', 'is_used', 'is_read', 'is_correct', 'is_manual_review', 'can_access_notion'
]);

function parseDatLine(line, colNames) {
  const parts = line.split('\t');
  return parts.map((val, idx) => {
    if (val === '\\N') return null;
    
    let unescaped = val
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\\/g, '\\');
    
    const colName = colNames[idx] ? colNames[idx].replace(/"/g, '').trim() : '';
    if (booleanColumns.has(colName)) {
      if (unescaped === 't' || unescaped === '1') return true;
      if (unescaped === 'f' || unescaped === '0') return false;
    }
    
    return unescaped;
  });
}

async function restore() {
  const pool = new Pool({
    connectionString: targetUrl,
    ssl: { rejectUnauthorized: true },
    max: 2,
    connectionTimeoutMillis: 15000,
  });

  const client = await pool.connect();

  try {
    const existing = await client.query("SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema = 'public'");
    if (existing.rows[0].count !== 0) throw new Error('RESTORE_REFUSED: target public schema is not empty');

    // 1. Recria as 73 tabelas exatamente com a estrutura idêntica à do dump original (em UTF-8)
    console.log(`Recriando as ${ddlMap.size} tabelas com a estrutura exata do banco original...`);
    for (const [tableName, createSql] of ddlMap.entries()) {
      await client.query(createSql);
    }
    console.log('✓ Estrutura de todas as tabelas recriada com sucesso!');

    // 2. Inicia transação com replicação ativa para ignorar foreign keys e triggers durante a carga
    await client.query('BEGIN');
    await client.query("SET session_replication_role = 'replica'");

    let totalRowsImported = 0;

    for (const item of tables) {
      if (typeof item.file !== 'string' || path.basename(item.file) !== item.file || !/^[\w.-]+$/.test(item.file)) {
        throw new Error(`INVALID_DUMP_FILE: ${item.file}`);
      }
      const filePath = path.resolve(dumpDir, item.file);
      if (!filePath.startsWith(path.resolve(dumpDir) + path.sep) || !fs.existsSync(filePath)) continue;

      const content = fs.readFileSync(filePath, 'utf-8');
      const lines = content
        .split('\n')
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0 && l !== '\\.' && l !== '.');

      if (lines.length === 0) continue;

      const safeTable = quoteIdent(item.table);
      const colNames = item.columns.split(',').map((c) => c.trim());
      const safeCols = colNames.map(quoteIdent).join(', ');
      const BATCH_SIZE = Math.max(1, Math.min(200, Math.floor(60000 / Math.max(1, colNames.length))));

      for (let i = 0; i < lines.length; i += BATCH_SIZE) {
        const batchLines = lines.slice(i, i + BATCH_SIZE);
        const values = [];
        const valuePlaceholders = [];

        for (let rowIdx = 0; rowIdx < batchLines.length; rowIdx++) {
          const parsed = parseDatLine(batchLines[rowIdx], colNames);
          const rowPlaceholders = [];
          for (let colIdx = 0; colIdx < colNames.length; colIdx++) {
            values.push(parsed[colIdx] ?? null);
            rowPlaceholders.push(`$${values.length}`);
          }
          valuePlaceholders.push(`(${rowPlaceholders.join(', ')})`);
        }

        const insertSql = `
          INSERT INTO "public".${safeTable} (${safeCols})
          VALUES ${valuePlaceholders.join(', ')}
        `;

        await client.query(insertSql, values);
      }

      totalRowsImported += lines.length;
      console.log(`✓ ${item.table}: ${lines.length} registros restaurados.`);
    }

    await client.query("SET session_replication_role = 'origin'");
    await client.query('COMMIT');

    // 3. Ativa RLS em todas as tabelas
    console.log('Ativando Row Level Security (RLS) nas tabelas...');
    await client.query(`
      DO $$
      DECLARE
          t RECORD;
      BEGIN
          FOR t IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
              EXECUTE 'ALTER TABLE public.' || quote_ident(t.tablename) || ' ENABLE ROW LEVEL SECURITY;';
          END LOOP;
      END $$;
    `);

    console.log(`\n🎉 SUCESSO ABSOLUTO! Restauração concluída com sucesso. Total de ${totalRowsImported} registros importados.`);
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (e) {}
    console.error('RESTORE_FAILED:', err instanceof Error ? err.message : 'unknown error');
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

restore().catch((e) => {
  console.error(e);
  process.exit(1);
});
