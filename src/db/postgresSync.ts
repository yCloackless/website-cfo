import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
import { postgresConnectionOptions } from './postgresTls';

type PgResult = { rows?: Record<string, unknown>[]; rowCount?: number; command?: string };

export const POSTGRES_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: workerData.connectionString,
  max: 10,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  statement_timeout: 30000,
  query_timeout: 30000,
  application_name: 'cfo-cbmerj-pool',
  ssl: workerData.ssl,
});

const pending = [];
let ready = false;
let fatalError = null;
let ioPort;

const normalize = (sql) => {
  const hasInsertOrIgnore = /\\bINSERT\\s+OR\\s+IGNORE\\s+INTO\\b/i.test(sql);
  let normalized = sql
    .replace(/\\bBEGIN IMMEDIATE TRANSACTION\\b/gi, 'BEGIN')
    .replace(/\\bPRAGMA\\s+[^;]+;?/gi, '')
    .replace(/\\s+COLLATE\\s+NOCASE/gi, '')
    .replace(/\\bINSERT\\s+OR\\s+IGNORE\\s+INTO\\b/gi, 'INSERT INTO');
  if (hasInsertOrIgnore && !/\\bON\\s+CONFLICT\\b/i.test(normalized)) {
    const trimmed = normalized.trimEnd();
    normalized = trimmed.endsWith(';')
      ? trimmed.slice(0, -1).trimEnd() + ' ON CONFLICT DO NOTHING;'
      : trimmed + ' ON CONFLICT DO NOTHING';
  }
  return normalized;
};

const redactPgError = (err) => String((err && err.message) || err).replace(/postgres(?:ql)?:\\/\\/[^\\s'"]+/gi, '[redacted]');

// Inicialização com teste de conectividade e circuit breaker
(async () => {
  let attempts = 0;
  while (attempts < 3) {
    try {
      const client = await pool.connect();
      client.release();
      ready = true;
      while (pending.length && ioPort) await handle(pending.shift());
      return;
    } catch (err) {
      attempts++;
      if (attempts >= 3) {
        fatalError = redactPgError(err);
        if (ioPort) {
          while (pending.length) {
            const msg = pending.shift();
            done(msg, { error: fatalError });
          }
          ioPort.postMessage({ fatal: true, error: fatalError });
        }
        return;
      }
      await new Promise((res) => setTimeout(res, attempts * 500));
    }
  }
})().catch((err) => {
  fatalError = redactPgError(err);
  if (ioPort) {
    while (pending.length) {
      const msg = pending.shift();
      done(msg, { error: fatalError });
    }
    ioPort.postMessage({ fatal: true, error: fatalError });
  }
});

let txClient = null;
let txQueue = Promise.resolve();

async function executeWithRetry(sql, values, retries = 2) {
  if (txClient) {
    return await txClient.query({ text: sql, values });
  }
  for (let i = 0; i <= retries; i++) {
    try {
      return await pool.query({ text: sql, values });
    } catch (err) {
      const isTransient = /ECONNRESET|ETIMEDOUT|57P01|closed unexpectedly|connection timeout/i.test(String(err.message || ''));
      if (isTransient && i < retries) {
        await new Promise((res) => setTimeout(res, (i + 1) * 200));
        continue;
      }
      throw err;
    }
  }
}

async function handleInternal(message) {
  try {
    const sql = normalize(message.sql);
    const trimmed = sql.trim();
    if (!trimmed) return done(message, { rows: [], rowCount: 0 });

    const upper = trimmed.replace(/;+$/, '').trim().toUpperCase();
    const isBegin = upper === 'BEGIN' || upper === 'BEGIN TRANSACTION';
    const isCommit = upper === 'COMMIT' || upper === 'COMMIT TRANSACTION';
    const isRollback = upper === 'ROLLBACK' || upper === 'ROLLBACK TRANSACTION';

    if (isBegin) {
      if (!txClient) {
        txClient = await pool.connect();
      }
      try {
        const result = await txClient.query({ text: sql, values: message.params || [] });
        const last = Array.isArray(result) ? result[result.length - 1] : result;
        return done(message, { rows: last.rows || [], rowCount: last.rowCount || 0, command: last.command });
      } catch (err) {
        if (txClient) {
          try { txClient.release(); } catch {}
          txClient = null;
        }
        throw err;
      }
    }

    if (isCommit || isRollback) {
      try {
        const result = txClient
          ? await txClient.query({ text: sql, values: message.params || [] })
          : await pool.query({ text: sql, values: message.params || [] });
        const last = Array.isArray(result) ? result[result.length - 1] : result;
        return done(message, { rows: last.rows || [], rowCount: last.rowCount || 0, command: last.command });
      } finally {
        if (txClient) {
          txClient.release();
          txClient = null;
        }
      }
    }

    const result = await executeWithRetry(sql, message.params || []);
    const last = Array.isArray(result) ? result[result.length - 1] : result;
    done(message, { rows: last.rows || [], rowCount: last.rowCount || 0, command: last.command });
  } catch (err) {
    done(message, { error: redactPgError(err) });
  }
}

function handle(message) {
  txQueue = txQueue.then(() => handleInternal(message), () => handleInternal(message));
  return txQueue;
}

function done(message, result) {
  if (result.error) ioPort.postMessage({ id: message.id, error: result.error });
  else ioPort.postMessage({ id: message.id, result });
  Atomics.store(new Int32Array(message.signal), 0, 1);
  Atomics.notify(new Int32Array(message.signal), 0);
}

parentPort.on('message', (message) => {
  if (message.port) {
    ioPort = message.port;
    ioPort.on('message', (request) => {
      if (fatalError) {
        done(request, { error: fatalError });
      } else if (ready) {
        void handle(request);
      } else {
        pending.push(request);
      }
    });
  }
});
`;

export function postgresParams(sql: string, params: unknown[]): { text: string; values: unknown[] } {
  let index = 0;
  const text = sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\r\n]*|\/\*[\s\S]*?\*\/|\?/g, (token) => {
    return token === '?' ? `$${++index}` : token;
  });
  const values = [...params];
  return { text, values };
}

export class PostgresSyncDatabase {
  public get isPostgres(): boolean {
    return true;
  }
  private readonly worker: Worker;
  private readonly port: MessageChannel['port1'];
  private sequence = 0;

  constructor() {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL_REQUIRED');
    const channel = new MessageChannel();
    this.port = channel.port1;
    this.worker = new Worker(POSTGRES_WORKER_SOURCE, { eval: true, workerData: postgresConnectionOptions(process.env.DATABASE_URL) });
    this.worker.postMessage({ port: channel.port2 }, [channel.port2]);
  }

  private request(sql: string, params: unknown[] = []): PgResult {
    const signal = new SharedArrayBuffer(4);
    const id = ++this.sequence;
    const converted = postgresParams(sql, params);
    this.port.postMessage({ id, sql: converted.text, params: converted.values, signal });
    const state = new Int32Array(signal);
    const deadline = Date.now() + 60_000;
    while (Atomics.load(state, 0) === 0) {
      if (Date.now() > deadline) throw new Error('POSTGRES_SYNC_WORKER_TIMEOUT');
      Atomics.wait(state, 0, 0, 1000);
    }
    const response = receiveMessageOnPort(this.port)?.message as { id?: number; error?: string; result?: PgResult } | undefined;
    if (!response || response.id !== id) throw new Error('POSTGRES_SYNC_PROTOCOL_ERROR');
    if (response.error) throw new Error(response.error);
    return response.result || { rows: [], rowCount: 0 };
  }

  exec(sql: string): void { this.request(sql); }

  prepare(sql: string) {
    return {
      get: (...params: unknown[]) => this.request(sql, params).rows?.[0],
      all: (...params: unknown[]) => this.request(sql, params).rows || [],
      run: (...params: unknown[]) => ({ changes: this.request(sql, params).rowCount || 0 }),
    };
  }

  close(): void { void this.worker.terminate(); this.port.close(); }
}
