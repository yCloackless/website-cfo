import { Request, Response, NextFunction } from 'express';

export interface TerminalSession {
  valid: boolean;
  username?: string;
  role?: string;
  userId?: string;
  sessionId?: string;
  impersonatedByUserId?: string | null;
  parentSessionId?: string | null;
  authScope?: 'default' | 'extension';
}

type VerifySession = (token?: string | null) => TerminalSession;

export function createAuthMiddlewares(verifySession: VerifySession) {
  function cookieToken(req: Request): string | null {
    const expectedCookieName = process.env.NODE_ENV === 'production' ? '__Host-cfo_session' : 'cfo_session';
    const raw = req.headers.cookie || '';
    for (const part of raw.split(';')) {
      const separator = part.indexOf('=');
      if (separator < 0) continue;
      const name = part.slice(0, separator).trim();
      if (name !== expectedCookieName) continue;
      try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return null; }
    }
    return null;
  }
  function authenticatedSession(req: Request): TerminalSession {
    const acceptsScope = (session: TerminalSession) => {
      if (session.authScope !== 'extension') return true;
      const requestPath = String(req.originalUrl || req.url).split('?')[0];
      return requestPath === '/api/timer'
        || requestPath.startsWith('/api/timer/')
        || requestPath === '/api/leveling/session';
    };
    const value = req.headers.authorization;
    const bearer = value?.startsWith('Bearer ') ? value.slice(7).trim() : null;
    if (bearer && bearer !== 'cookie') {
      const result = verifySession(bearer);
      if (result.valid && acceptsScope(result)) return result;
    }
    const cookieSession = verifySession(cookieToken(req));
    if (cookieSession.valid && acceptsScope(cookieSession)) return cookieSession;
    const requestPath = String(req.originalUrl || req.url).split('?')[0];
    if (
      req.method === 'GET'
      && typeof req.query?.token === 'string'
      && (requestPath === '/api/admin/realtime/stream' || requestPath.endsWith('/stream') || requestPath.endsWith('/events'))
    ) {
      const queryToken = req.query.token.trim();
      if (queryToken && queryToken !== 'cookie') {
        const querySession = verifySession(queryToken);
        if (querySession.valid && acceptsScope(querySession)) return querySession;
      }
    }
    return { valid: false };
  }
  function requireAdminAuth(req: Request, res: Response, next: NextFunction) {
    const session = authenticatedSession(req);
    if (session.valid && (session.role === 'admin' || session.role === 'support')) { (req as any).user = session; return next(); }
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Acesso administrativo restrito.' });
  }
  function requireAdminOnlyAuth(req: Request, res: Response, next: NextFunction) {
    const session = authenticatedSession(req);
    if (session.valid && session.role === 'admin') { (req as any).user = session; return next(); }
    if (session.valid && session.role === 'support') {
      return res.status(403).json({ error: 'PERMISSION_DENIED', message: 'A trilha de auditoria é visível somente para administradores.' });
    }
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Acesso administrativo restrito.' });
  }
  function requireAdminWriteAuth(req: Request, res: Response, next: NextFunction) {
    const session = authenticatedSession(req);
    if (session.valid && session.role === 'admin') { (req as any).user = session; return next(); }
    if (session.valid && session.role === 'support') return res.status(403).json({ error: 'PERMISSION_DENIED', message: 'Operador de suporte possui permissão apenas de leitura. Ação restrita a administradores.' });
    return res.status(403).json({ error: 'FORBIDDEN', message: 'Acesso administrativo restrito.' });
  }
  function requireUserAuth(req: Request, res: Response, next: NextFunction) {
    const session = authenticatedSession(req);
    if (session.valid) { (req as any).user = session; return next(); }
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Autenticação necessária.' });
  }
  return { requireAdminAuth, requireAdminOnlyAuth, requireAdminWriteAuth, requireUserAuth, authenticatedSession };
}
