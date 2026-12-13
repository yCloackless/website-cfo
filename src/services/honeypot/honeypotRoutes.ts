/**
 * Rotas Decoy e Middleware de Decepção Defensiva
 * Rumo ao CFO - Engenharia de Segurança de Aplicação
 * 
 * Este módulo registra as rotas administrativas falsas e os recursos canário,
 * além do middleware global de detecção de honeytokens.
 * Nenhuma dessas rotas expõe dados de produção, banco real ou segredos.
 */

import express, { Router, Request, Response, NextFunction } from 'express';
import { isIP } from 'node:net';
import { getHoneypotService } from './honeypotService';
import { detectHoneytoken } from './honeytokens';

export const honeypotRouter = Router();

type HoneypotSessionResolver = (req: Request) => { userId?: string; sessionId?: string } | null;
let sessionResolver: HoneypotSessionResolver | null = null;

export function registerHoneypotSessionResolver(resolver: HoneypotSessionResolver): void {
  sessionResolver = resolver;
}

function resolveActorIds(req: Request): { userId: string | null; sessionId: string | null } {
  const existingUser = (req as any).user;
  if (existingUser && (existingUser.userId || existingUser.id)) {
    return {
      userId: existingUser.userId || existingUser.id || null,
      sessionId: existingUser.sessionId || (req as any).session?.id || null,
    };
  }
  const resolved = sessionResolver?.(req);
  return {
    userId: resolved?.userId || null,
    sessionId: resolved?.sessionId || null,
  };
}

function safeDecodeURIComponent(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

// Body parsers com escopo exclusivo e limite estrito para rotas de formulário e payload de decoy
const honeypotUrlencodedParser = express.urlencoded({ extended: false, limit: '16kb' });
const honeypotJsonParser = express.json({ limit: '16kb' });

function isTrustedEdge(req: Request): boolean {
  const trust = req.app?.get('trust proxy fn');
  return process.env.TRUST_CLOUDFLARE_HEADERS === 'true' && typeof trust === 'function' &&
    !!req.socket?.remoteAddress && trust(req.socket.remoteAddress, 0);
}

function extractClientIp(req: Request): string {
  const cfIp = req.headers['cf-connecting-ip'];
  if (isTrustedEdge(req) && typeof cfIp === 'string' && isIP(cfIp.trim())) {
    return cfIp.trim().replace(/^::ffff:/, '');
  }
  if (req.ip && typeof req.ip === 'string' && req.ip.trim()) {
    return req.ip.replace(/^::ffff:/, '').trim();
  }
  const remote = req.socket?.remoteAddress || '';
  return remote.replace(/^::ffff:/, '').trim() || '127.0.0.1';
}

// Middleware dedicado de Rate Limiting para as rotas Honeypot (Proteção contra Exaustão / DoS)
const honeypotIpHitTracker = new Map<string, { count: number; resetAt: number }>();
const HONEYPOT_RATE_LIMIT_WINDOW_MS = 60_000;
const HONEYPOT_RATE_LIMIT_CLEANUP_INTERVAL_MS = 60_000;
const MAX_HONEYPOT_TRACKED_IPS = 10_000;

export function cleanupExpiredHoneypotRateLimitEntries(now = Date.now()): number {
  let removed = 0;
  for (const [ip, entry] of honeypotIpHitTracker) {
    if (now > entry.resetAt) {
      honeypotIpHitTracker.delete(ip);
      removed++;
    }
  }
  return removed;
}

const honeypotCleanupTimer = setInterval(
  cleanupExpiredHoneypotRateLimitEntries,
  HONEYPOT_RATE_LIMIT_CLEANUP_INTERVAL_MS,
);
if ('unref' in honeypotCleanupTimer && typeof honeypotCleanupTimer.unref === 'function') {
  honeypotCleanupTimer.unref();
}

export function honeypotRateLimiter(req: Request, res: Response, next: NextFunction) {
  const ip = extractClientIp(req);
  const now = Date.now();
  const entry = honeypotIpHitTracker.get(ip);

  if (!entry || now > entry.resetAt) {
    if (honeypotIpHitTracker.size >= MAX_HONEYPOT_TRACKED_IPS) {
      cleanupExpiredHoneypotRateLimitEntries(now);
      if (honeypotIpHitTracker.size >= MAX_HONEYPOT_TRACKED_IPS) {
        const oldestKey = honeypotIpHitTracker.keys().next().value;
        if (oldestKey) honeypotIpHitTracker.delete(oldestKey);
      }
    }
    honeypotIpHitTracker.set(ip, { count: 1, resetAt: now + HONEYPOT_RATE_LIMIT_WINDOW_MS });
    return next();
  }

  entry.count++;
  if (entry.count > 15) {
    const maskedIp = ip.includes('.')
      ? `${ip.split('.').slice(0, 2).join('.')}.x.x`
      : (ip.includes(':') ? `${ip.split(':').filter(Boolean).slice(0, 2).join(':')}:…` : '[PROTECTED]');
    // Log temporário estruturado sem expor credenciais, tokens, segredos ou IP completo
    console.warn(`[RATE_LIMIT_TRIGGERED] Limiter: honeypot_perimeter | Method: ${req.method} | Path: ${req.path} | Status: 429 | IP: ${maskedIp}`);
    // Limita a 15 requisições por minuto nos endpoints honeypot
    return res.status(429).json({
      error: 'TOO_MANY_REQUESTS',
      message: 'Rate limit exceeded on security monitored perimeter.',
    });
  }

  next();
}

/**
 * Middleware Global de Inspeção de Honeytokens
 * Deve ser montado no app Express para interceptar tentativas de uso de credenciais canário
 * em quaisquer requisições (legítimas ou decoys).
 */
export function honeytokenDetectionMiddleware(req: Request, res: Response, next: NextFunction) {
  // Ignora rota de health check
  if (req.path === '/api/health') return next();

  // Inspeciona Authorization, X-API-Key, query strings e path (inclusive URL-encoded)
  const authHeader = String(req.headers['authorization'] || '');
  const apiKeyHeader = String(req.headers['x-api-key'] || req.headers['x-token'] || '');
  const queryString = JSON.stringify(req.query || {});
  const decodedUrl = safeDecodeURIComponent(String(req.originalUrl || req.path || ''));

  const textToScan = `${authHeader} ${apiKeyHeader} ${queryString} ${req.path} ${decodedUrl}`;
  const inspection = detectHoneytoken(textToScan);

  if (inspection.found) {
    const service = getHoneypotService();
    const clientIp = extractClientIp(req);
    const { userId, sessionId } = resolveActorIds(req);

    service.recordEvent({
      req,
      clientIp,
      eventType: 'HONEYTOKEN_TRIGGERED',
      honeypotId: inspection.token?.id || 'honeytoken_unknown',
      userId,
      sessionId,
    });

    return res.status(403).json({
      error: 'SECURITY_VIOLATION',
      message: 'Security monitoring triggered. Provided credential is an invalid defensive token.',
    });
  }

  next();
}

// ============================================================================
// 1. RECURSOS CANÁRIO (DECOY RESOURCES)
// ============================================================================
const CANARY_RESOURCES = [
  '/.env.backup',
  '/config.old',
  '/database.sql',
  '/admin-export.json',
  '/backup.zip',
];

for (const resource of CANARY_RESOURCES) {
  honeypotRouter.all(resource, honeypotRateLimiter, (req: Request, res: Response) => {
    const service = getHoneypotService();
    const clientIp = extractClientIp(req);
    const { userId, sessionId } = resolveActorIds(req);

    service.recordEvent({
      req,
      clientIp,
      eventType: 'DECOY_RESOURCE_ACCESSED',
      honeypotId: `decoy_resource_${resource.replace(/[^a-zA-Z0-9]/g, '_')}`,
      userId,
      sessionId,
    });

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const canary = service.getCanaryContent(resource);
    res.type(canary.contentType);
    return res.send(canary.body);
  });
}

// ============================================================================
// 2. ROTAS ADMINISTRATIVAS FALSAS (DECOY ADMIN ROUTES)
// ============================================================================
const DECOY_UI_ROUTES = [
  '/internal-admin',
  '/system-console',
  '/admin-backup',
  '/legacy-admin',
];

for (const route of DECOY_UI_ROUTES) {
  // GET: Entrega a página de login falsa convincente ou JSON caso seja uma API call
  honeypotRouter.get(route, honeypotRateLimiter, (req: Request, res: Response) => {
    const service = getHoneypotService();
    const clientIp = extractClientIp(req);
    const { userId, sessionId } = resolveActorIds(req);

    service.recordEvent({
      req,
      clientIp,
      eventType: 'HONEYPOT_ROUTE_ACCESSED',
      honeypotId: `decoy_route_${route.replace(/[^a-zA-Z0-9]/g, '_')}`,
      userId,
      sessionId,
    });

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');

    const acceptsHtml = req.accepts('html');
    if (acceptsHtml) {
      const html = service.renderDecoyLoginPage({
        title: route === '/system-console' ? 'System Operator Console' : 'Internal Administration',
        path: route,
      });
      return res.status(200).send(html);
    }

    return res.status(401).json({
      error: 'UNAUTHORIZED_INTERNAL_ENDPOINT',
      message: 'Monitored administrative portal. Credentials required.',
    });
  });

  // POST: Processamento de login falso (NUNCA autentica, NUNCA grava senhas, NUNCA toca na tabela users)
  honeypotRouter.post(route, honeypotRateLimiter, honeypotUrlencodedParser, honeypotJsonParser, (req: Request, res: Response) => {
    const service = getHoneypotService();
    const clientIp = extractClientIp(req);
    const { userId, sessionId } = resolveActorIds(req);

    // REGRA DE SEGURANÇA GSD: A senha NUNCA é lida, NUNCA é armazenada em plaintext ou hash.
    // Registra apenas que ocorreu a tentativa de login no honeypot com os metadados mínimos.
    service.recordEvent({
      req,
      clientIp,
      eventType: 'HONEYPOT_LOGIN_ATTEMPT',
      honeypotId: `decoy_login_${route.replace(/[^a-zA-Z0-9]/g, '_')}`,
      userId,
      sessionId,
    });

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');

    const controlledMessage = 'Security monitoring triggered. This endpoint is a monitored decoy.';

    const acceptsHtml = req.accepts('html');
    if (acceptsHtml) {
      const scareHtml = service.renderDecoyLoginPage({
        title: 'Security Notice',
        path: route,
        triggeredScare: true,
        controlledMessage,
      });
      return res.status(403).send(scareHtml);
    }

    return res.status(403).json({
      error: 'MONITORED_DECOY_TRIGGERED',
      message: controlledMessage,
    });
  });
}

// ============================================================================
// 3. APIS ADMINISTRATIVAS / DEBUG DECOY
// ============================================================================
const DECOY_API_ROUTES = [
  '/api/internal',
  '/api/debug',
  '/api/v1/admin-export',
];

for (const apiRoute of DECOY_API_ROUTES) {
  honeypotRouter.all([apiRoute, `${apiRoute}/*`], honeypotRateLimiter, honeypotJsonParser, (req: Request, res: Response) => {
    const service = getHoneypotService();
    const clientIp = extractClientIp(req);
    const { userId, sessionId } = resolveActorIds(req);

    service.recordEvent({
      req,
      clientIp,
      eventType: 'HONEYPOT_ROUTE_ACCESSED',
      honeypotId: `decoy_api_${apiRoute.replace(/[^a-zA-Z0-9]/g, '_')}`,
      userId,
      sessionId,
    });

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');

    return res.status(403).json({
      error: 'FORBIDDEN_INTERNAL_SERVICE',
      message: 'Access denied. Internal debugging interface is isolated and monitored.',
      status: 'unreachable',
    });
  });
}
