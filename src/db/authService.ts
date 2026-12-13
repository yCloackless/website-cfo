/**
 * CFO CBMERJ - Authentication Service & Provider Layer
 * Implements server-side authority for logins, sessions, password recovery and email updates.
 * Robust database-backed auth with cryptographic guarantees and immutable audit trail.
 */

import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { DatabaseService, getDb } from './database';
import { sendPasswordResetEmail } from '../services/emailService';
import { adminRealtimeHub } from '../services/realtimeHub';
import {
  UserRepository,
  SessionRepository,
  PasswordResetRepository,
  AuditRepository,
  RecoveryCodeRepository,
  CadetSessionLockRepository,
  TemporarySourceBlockRepository,
  SecurityNotificationRepository,
} from './repositories';
import { DbUser, DbSession, UserRole, DbSecurityNotification } from './schema';
import { setCadetLockInRedis, clearCadetLockInRedis } from '../services/redisService';
import { claimPasswordResetRequest, normalizeAuthIdentifier } from '../services/authAbuseProtection';

const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 12);

export interface AuthConfig {
  sessionDurationDays?: number;
}

export interface LoginResult {
  success: boolean;
  code?: 'CADET_SESSION_LOCKED' | 'SOURCE_IP_BLOCKED';
  token?: string;
  expiresAt?: string;
  user?: {
    id: string;
    email: string;
    username: string;
    role: UserRole;
  };
  message?: string;
}

export class AuthService {
  private userRepo: UserRepository;
  private sessionRepo: SessionRepository;
  private resetRepo: PasswordResetRepository;
  private auditRepo: AuditRepository;
  private recoveryRepo: RecoveryCodeRepository;
  private cadetLockRepo: CadetSessionLockRepository;
  private sourceBlockRepo: TemporarySourceBlockRepository;
  private notificationRepo: SecurityNotificationRepository;

  constructor(private dbService: DatabaseService = getDb(), private config?: AuthConfig) {
    const db = this.dbService.getRawDb();
    this.userRepo = new UserRepository(db);
    this.sessionRepo = new SessionRepository(db);
    this.resetRepo = new PasswordResetRepository(db);
    this.auditRepo = new AuditRepository(db);
    this.recoveryRepo = new RecoveryCodeRepository(db);
    this.cadetLockRepo = new CadetSessionLockRepository(db);
    this.sourceBlockRepo = new TemporarySourceBlockRepository(db);
    this.notificationRepo = new SecurityNotificationRepository(db);
  }

  /**
   * Seed default system administrator and demo cadet if database is freshly created.
   * Uses environment variables or secure hashed defaults.
   */
  public async ensureDefaultAccounts(): Promise<void> {
    const adminEmail = (process.env.ADMIN_USER_EMAIL || 'admin@cbmerj.com').toLowerCase().trim();
    const adminUsername = (process.env.ADMIN_USER || 'admin').toLowerCase().trim();
    const adminPass = process.env.ADMIN_PASSWORD;
    const adminHash = process.env.ADMIN_PASSWORD_HASH;

    let admin = this.userRepo.findByEmail(adminEmail) || this.userRepo.findByUsername(adminUsername);
    if (!admin) {
      if (process.env.NODE_ENV === 'production' && !adminHash) {
        throw new Error('ADMIN_PASSWORD_HASH_REQUIRED_IN_PRODUCTION');
      }
      if (!adminHash && !adminPass) throw new Error('ADMIN_CREDENTIALS_NOT_CONFIGURED');
      const hash = adminHash || await bcrypt.hash(adminPass!, 12);
      admin = this.userRepo.create({
        email: adminEmail,
        username: adminUsername,
        passwordHash: hash,
        role: 'admin',
        status: 'active',
      });
      this.auditRepo.log({
        action: 'ADMIN_PROVISIONED',
        actor: 'SYSTEM',
        resource: `/users/${admin.id}`,
        status: 'SUCCESS',
        details: { email: adminEmail, role: 'admin' },
      });
    } else {
      if (process.env.ADMIN_USER_EMAIL && admin.email !== adminEmail) {
        this.userRepo.updateEmail(admin.id, adminEmail);
        admin.email = adminEmail;
      }
      if (admin.status !== 'active') {
        this.dbService.getRawDb().prepare("UPDATE users SET status = 'active' WHERE id = ?").run(admin.id);
        admin.status = 'active';
      }
      // Environment credentials are bootstrap-only. Once the account exists, the
      // database hash is authoritative so a password changed in the UI cannot be
      // silently reverted on restart by a stale ADMIN_PASSWORD value.
    }

    if (this.recoveryRepo.getRemainingCount(admin.id) === 0) {
      // Gera código de emergência criptograficamente aleatório (nunca hardcoded)
      const emergencyCode = crypto.randomBytes(16).toString('hex').toUpperCase().slice(0, 16);
      this.dbService.getRawDb().prepare(
        `INSERT INTO admin_recovery_codes (id, user_id, code_hash, is_used, created_at)
         VALUES (?, ?, ?, FALSE, ?)`
      ).run(crypto.randomUUID(), admin.id, RecoveryCodeRepository.hashCode(emergencyCode), new Date().toISOString());
      console.warn('[SEGURANÇA] Novo código de emergência admin gerado; entregue-o por canal seguro ao administrador autorizado.');
    }

    const cadetEmail = (process.env.CADET_USER_EMAIL || 'cadete@cbmerj.com').toLowerCase().trim();
    const cadetUsername = (process.env.CADET_USER || 'cadete').toLowerCase().trim();
    const cadetPass = process.env.CADET_PASSWORD;
    const cadetHash = process.env.CADET_PASSWORD_HASH;

    let cadet = this.userRepo.findByEmail(cadetEmail) || this.userRepo.findByUsername(cadetUsername);
    if (!cadet) {
      if (process.env.NODE_ENV === 'production' && !cadetHash) {
        throw new Error('CADET_PASSWORD_HASH_REQUIRED_IN_PRODUCTION');
      }
      if (!cadetHash && !cadetPass) throw new Error('CADET_CREDENTIALS_NOT_CONFIGURED');
      const hash = cadetHash || await bcrypt.hash(cadetPass!, 12);
      cadet = this.userRepo.create({
        email: cadetEmail,
        username: cadetUsername,
        passwordHash: hash,
        role: 'cadet',
      });
      this.auditRepo.log({
        action: 'USER_CREATED_SYSTEM',
        actor: 'system',
        resource: `/users/${cadet.id}`,
        status: 'SUCCESS',
        details: { email: cadetEmail, role: 'cadet' },
      });
    }

    const supportEmail = (process.env.SUPPORT_USER_EMAIL || 'suporte@cbmerj.com').toLowerCase().trim();
    const supportUsername = (process.env.SUPPORT_USER || 'suporte').toLowerCase().trim();
    const supportPass = process.env.SUPPORT_PASSWORD;
    const supportHash = process.env.SUPPORT_PASSWORD_HASH;

    let support = this.userRepo.findByEmail(supportEmail) || this.userRepo.findByUsername(supportUsername);
    if (!support) {
      if (process.env.NODE_ENV === 'production' && supportPass && !supportHash) {
        throw new Error('SUPPORT_PASSWORD_HASH_REQUIRED_IN_PRODUCTION');
      }
      if (!supportHash && !supportPass) {
        console.info('[AUTH] (Opcional) Conta de suporte desabilitada por padrão: defina SUPPORT_PASSWORD_HASH para habilitar acesso técnico.');
        return;
      }
      const hash = supportHash || await bcrypt.hash(supportPass!, 12);
      support = this.userRepo.create({
        email: supportEmail,
        username: supportUsername,
        passwordHash: hash,
        role: 'support',
      });
      this.auditRepo.log({
        action: 'USER_CREATED_SYSTEM',
        actor: 'system',
        resource: `/users/${support.id}`,
        status: 'SUCCESS',
        details: { email: supportEmail, role: 'support' },
      });
    }

    // Hygiene: prune expired auth/lock records older than 30 days on startup
    this.sessionRepo.cleanupExpiredAuthRecords(30);
  }

  /**
   * Helper privado para busca flexível de usuário por e-mail, nome de usuário ou prefixo
   */
  private findUserByIdentifier(identifier: string): DbUser | null {
    if (typeof identifier !== 'string') return null;
    const clean = identifier.trim().toLowerCase();
    if (!clean) return null;

    let user = this.userRepo.findByEmail(clean) || this.userRepo.findByUsername(clean);
    if (!user) {
      if (clean.includes('@') && !clean.endsWith('.com')) {
        user = this.userRepo.findByEmail(`${clean}.com`);
      }
      if (!user && !clean.includes('@')) {
        user = this.userRepo.findByEmailPrefix(clean);
      }
      if (!user && (clean === 'admin@cbmerj.com' || clean === 'admin')) {
        user = this.userRepo.findByUsername('admin');
      }

      // Fallback dinâmico com base em variáveis de ambiente configuradas
      const envAdminEmail = (process.env.ADMIN_USER_EMAIL || '').toLowerCase().trim();
      const envAdminUser = (process.env.ADMIN_USER || 'admin').toLowerCase().trim();
      if (!user && envAdminEmail && (clean === envAdminEmail || clean === envAdminEmail.split('@')[0])) {
        user = this.userRepo.findByEmail(envAdminEmail) || this.userRepo.findByUsername(envAdminUser);
      }
      if (!user && envAdminUser && clean === envAdminUser) {
        user = this.userRepo.findByUsername(envAdminUser);
      }

      const envCadetEmail = (process.env.CADET_USER_EMAIL || 'cadete@cbmerj.com').toLowerCase().trim();
      const envCadetUser = (process.env.CADET_USER || 'cadete').toLowerCase().trim();
      if (!user && envCadetEmail && (clean === envCadetEmail || clean === envCadetEmail.split('@')[0])) {
        user = this.userRepo.findByEmail(envCadetEmail) || this.userRepo.findByUsername(envCadetUser);
      }
      if (!user && envCadetUser && clean === envCadetUser) {
        user = this.userRepo.findByUsername(envCadetUser);
      }

      const envSupportEmail = (process.env.SUPPORT_USER_EMAIL || 'suporte@cbmerj.com').toLowerCase().trim();
      const envSupportUser = (process.env.SUPPORT_USER || 'suporte').toLowerCase().trim();
      if (!user && envSupportEmail && (clean === envSupportEmail || clean === envSupportEmail.split('@')[0])) {
        user = this.userRepo.findByEmail(envSupportEmail) || this.userRepo.findByUsername(envSupportUser);
      }
      if (!user && envSupportUser && clean === envSupportUser) {
        user = this.userRepo.findByUsername(envSupportUser);
      }
    }
    return user;
  }

  public resolveAccountId(identifier: string): string | undefined {
    return this.findUserByIdentifier(identifier)?.id;
  }

  /**
   * Universal Login: accepts e-mail, username or handle prefix with password.
   */
  public async verifyCredentials(identifier: string, password: string): Promise<DbUser | null> {
    if (typeof identifier !== 'string' || typeof password !== 'string' || password.length > 128) return null;
    const user = this.findUserByIdentifier(identifier);
    if (!user) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      return null;
    }
    const cleanPassword = password.trim();
    let matches = await bcrypt.compare(password, user.passwordHash);
    if (!matches && cleanPassword !== password) {
      matches = await bcrypt.compare(cleanPassword, user.passwordHash);
    }

    return matches && user.status === 'active' ? user : null;
  }

  public async login(
    identifier: string,
    password: string,
    meta?: { ip?: string; userAgent?: string; rememberMe?: boolean }
  ): Promise<LoginResult> {
    if (typeof identifier !== 'string' || typeof password !== 'string') {
      return { success: false, message: 'Usuário e senha são obrigatórios.' };
    }
    const cleanId = identifier.toLowerCase().trim();
    if (!cleanId || !password || password.length > 128) {
      return { success: false, message: 'Usuário e senha são obrigatórios.' };
    }

    // 0. Verifica se o IP possui um bloqueio temporário de origem de 5 horas
    const user = this.findUserByIdentifier(cleanId);
    if (!user) {
      // Timing attack protection: perform dummy bcrypt check(s) to prevent user enumeration
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      if (password.trim() !== password) {
        await bcrypt.compare(password.trim(), DUMMY_PASSWORD_HASH);
      }
      this.auditRepo.log({
        action: 'LOGIN_FAILED',
        actor: cleanId,
        resource: '/api/v2/auth/login',
        status: 'FAILED',
        ip: meta?.ip,
        details: { reason: 'User not found' },
      });
      return { success: false, message: 'Credenciais de acesso inválidas.' };
    }

    const cleanPassword = password.trim();
    let isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch && cleanPassword !== password) {
      isMatch = await bcrypt.compare(cleanPassword, user.passwordHash);
    }

    if (!isMatch) {
      this.auditRepo.log({
        action: 'LOGIN_FAILED',
        actor: user.username,
        actorUserId: user.id,
        resource: '/api/v2/auth/login',
        status: 'FAILED',
        ip: meta?.ip,
        userAgent: meta?.userAgent,
        userId: user.id,
        details: { reason: 'Password mismatch' },
      });
      return { success: false, message: 'Credenciais de acesso inválidas.' };
    }

    if (user.status !== 'active') {
      return { success: false, message: 'Conta desativada ou com acesso suspenso.' };
    }

    // =========================================================================
    // 🛡️ REGRA DE NEGÓCIO EXCLUSIVA PARA A CONTA CADETE
    // =========================================================================
    // Evaluate source blocks only for a verified cadet: admin/support remain unaffected.
    if (user.role === 'cadet' && meta?.ip) {
      const ipCheck = this.sourceBlockRepo.isIpBlocked(meta.ip);
      if (ipCheck.isBlocked) {
        this.auditRepo.log({
          action: 'CADET_TEMPORARY_SOURCE_BLOCKED', actor: user.username, actorUserId: user.id,
          resource: '/api/v2/auth/login', status: 'FAILED', ip: meta.ip, userAgent: meta.userAgent,
          userId: user.id, details: { reason: ipCheck.block?.reason, lockedUntil: ipCheck.block?.lockedUntil },
        });
        return { success: false, code: 'SOURCE_IP_BLOCKED', message: 'Acesso temporariamente suspenso para esta origem. Tente novamente mais tarde.' };
      }
    }

    if (user.role === 'cadet') {
      const db = this.dbService.getRawDb();
      const now = new Date();
      const nowIso = now.toISOString();

      db.exec('BEGIN IMMEDIATE TRANSACTION;');
      try {
        const lock = this.cadetLockRepo.getLock(user.id);

        // 1. Verifica se a conta possui um lock de 24h ativo
        if (lock?.lockedUntil && lock.lockedUntil > nowIso) {
          this.auditRepo.log({
            action: 'CADET_LOGIN_BLOCKED',
            actor: user.username,
            actorUserId: user.id,
            resource: '/api/v2/auth/login',
            status: 'FAILED',
            ip: meta?.ip,
            userAgent: meta?.userAgent,
            userId: user.id,
            details: { reason: 'Locked for 24h due to session replacement attempt' },
          });
          this.maybeBlockCadetSource(user, meta, now);
          db.exec('COMMIT;');
          return {
            success: false,
            code: 'CADET_SESSION_LOCKED',
            message: 'Esta conta já possui uma sessão exclusiva ativa. Uma nova sessão poderá ser iniciada após o período de segurança.',
          };
        }

        // 2. Se existia um lock e o tempo de 24h já expirou, registra CADET_LOCK_EXPIRED
        if (lock?.lockedUntil && lock.lockedUntil <= nowIso) {
          this.auditRepo.log({
            action: 'CADET_LOCK_EXPIRED',
            actor: user.username,
            actorUserId: user.id,
            resource: '/api/v2/auth/login',
            status: 'SUCCESS',
            ip: meta?.ip,
            userAgent: meta?.userAgent,
            userId: user.id,
            details: { reason: '24h security window elapsed' },
          });
        }

        // 3. Verifica se existe uma sessão ativa válida para a conta cadete
        const activeSession = this.cadetLockRepo.getActiveSessionForUser(user.id);
        if (activeSession) {
          // Tentativa de login em outro dispositivo/sessão enquanto existe sessão ativa!
          // Dispara evento CADET_SESSION_REPLACEMENT_ATTEMPT e inicia trava de 24h (CADET_LOCK_STARTED)
          this.auditRepo.log({
            action: 'CADET_SESSION_REPLACEMENT_ATTEMPT',
            actor: user.username,
            actorUserId: user.id,
            resource: '/api/v2/auth/login',
            status: 'WARNING',
            ip: meta?.ip,
            userAgent: meta?.userAgent,
            userId: user.id,
            details: { activeSessionId: activeSession.id },
          });

          const lockedUntil24h = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();
          this.cadetLockRepo.setLock(user.id, activeSession.id, lockedUntil24h);

          this.auditRepo.log({
            action: 'CADET_LOCK_STARTED',
            actor: user.username,
            actorUserId: user.id,
            resource: '/api/v2/auth/login',
            status: 'WARNING',
            ip: meta?.ip,
            userAgent: meta?.userAgent,
            userId: user.id,
            details: { lockedUntil: lockedUntil24h },
          });

          // Aplica bloqueio temporário de 5 horas para o IP suspeito
          if (meta?.ip && this.auditRepo.countActionsFromIpSince(
            ['CADET_SESSION_REPLACEMENT_ATTEMPT', 'CADET_LOGIN_BLOCKED'],
            meta.ip,
            new Date(now.getTime() - 15 * 60 * 1000).toISOString(),
          ) >= 3) {
            const block5h = this.sourceBlockRepo.blockIp(meta.ip, 'Tentativa de substituição de sessão do cadete', 5, user.id);
            this.auditRepo.log({
              action: 'CADET_TEMPORARY_SOURCE_BLOCKED',
              actor: user.username,
              actorUserId: user.id,
              resource: '/api/v2/auth/login',
              status: 'WARNING',
              ip: meta.ip,
              userAgent: meta.userAgent,
              userId: user.id,
              details: { reason: block5h.reason, lockedUntil: block5h.lockedUntil },
            });
          }

          // Cria notificação de alerta de segurança persistente no banco de dados
          const notif = this.notificationRepo.createNotification({
            userId: user.id,
            type: 'CADET_SECURITY_ALERT',
            title: 'Tentativa de acesso bloqueada',
            message: 'Uma tentativa suspeita de acesso à conta cadete foi impedida.',
            metadata: {
              ip: meta?.ip,
              userAgent: meta?.userAgent,
              timestamp: nowIso,
              reason: 'Tentativa de login concorrente com sessão ativa',
            },
          });

          db.exec('COMMIT;');

          // Dispara evento realtime via Server-Sent Events (SSE) após commit
          adminRealtimeHub.publish('SECURITY_ALERT', {
            action: 'CADET_SECURITY_ALERT',
            userId: user.id,
            notificationId: notif.id,
            title: notif.title,
            message: notif.message,
            ip: meta?.ip,
            userAgent: meta?.userAgent,
            timestamp: nowIso,
          });

          return {
            success: false,
            code: 'CADET_SESSION_LOCKED',
            message: 'Esta conta já possui uma sessão exclusiva ativa. Uma nova sessão poderá ser iniciada após o período de segurança.',
          };
        }

        // 4. Sem sessão ativa e sem trava válida: cria nova sessão exclusiva para o cadete
        const days = meta?.rememberMe ? 30 : 1;
        const { rawToken, session } = this.sessionRepo.createSession({
          userId: user.id,
          role: user.role,
          ip: meta?.ip,
          userAgent: meta?.userAgent,
          expiresInDays: days,
        });

        this.cadetLockRepo.setLock(user.id, session.id, null);

        this.auditRepo.log({
          action: 'CADET_LOGIN_SUCCESS',
          actor: user.username,
          actorUserId: user.id,
          resource: '/api/v2/auth/login',
          status: 'SUCCESS',
          ip: meta?.ip,
          userAgent: meta?.userAgent,
          userId: user.id,
          details: { sessionId: session.id, role: user.role, rememberMe: meta?.rememberMe },
        });

        this.auditRepo.log({
          action: 'LOGIN_SUCCESS',
          actor: user.username,
          actorUserId: user.id,
          resource: '/api/v2/auth/login',
          status: 'SUCCESS',
          ip: meta?.ip,
          userAgent: meta?.userAgent,
          userId: user.id,
          details: { role: user.role, rememberMe: meta?.rememberMe },
        });

        db.exec('COMMIT;');
        void setCadetLockInRedis(user.id, session.id);

        return {
          success: true,
          token: rawToken,
          expiresAt: session.expiresAt,
          user: {
            id: user.id,
            email: user.email,
            username: user.username,
            role: user.role,
          },
        };
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch {}
        throw err;
      }
    }

    const days = meta?.rememberMe ? 30 : 1;
    const { rawToken, session } = this.sessionRepo.createSession({
      userId: user.id,
      role: user.role,
      ip: meta?.ip,
      userAgent: meta?.userAgent,
      expiresInDays: days,
    });

    this.auditRepo.log({
      action: 'LOGIN_SUCCESS',
      actor: user.username,
      actorUserId: user.id,
      resource: '/api/v2/auth/login',
      status: 'SUCCESS',
      ip: meta?.ip,
      userAgent: meta?.userAgent,
      userId: user.id,
      details: { role: user.role, rememberMe: meta?.rememberMe },
    });

    return {
      success: true,
      token: rawToken,
      expiresAt: session.expiresAt,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        role: user.role,
      },
    };
  }

  /**
   * Reset/Desbloqueio manual da conta cadete por administrador autorizado.
   */
  private maybeBlockCadetSource(user: DbUser, meta: { ip?: string; userAgent?: string } | undefined, now: Date): void {
    if (!meta?.ip) return;
    const ip = meta.ip.trim().replace(/^::ffff:/, '');
    if (this.sourceBlockRepo.isIpBlocked(ip).isBlocked) return;
    const attempts = this.auditRepo.countActionsFromIpSince(
      ['CADET_SESSION_REPLACEMENT_ATTEMPT', 'CADET_LOGIN_BLOCKED'],
      ip,
      new Date(now.getTime() - 15 * 60 * 1000).toISOString(),
    );
    if (attempts < 3) return;
    const block = this.sourceBlockRepo.blockIp(ip, 'CADET_REPEATED_CONCURRENT_SESSION_ATTEMPTS', 5, user.id);
    this.auditRepo.log({
      action: 'CADET_TEMPORARY_SOURCE_BLOCKED', actor: user.username, actorUserId: user.id,
      resource: '/api/v2/auth/login', status: 'WARNING', ip, userAgent: meta.userAgent, userId: user.id,
      details: { reason: block.reason, lockedUntil: block.lockedUntil, attempts },
    });
  }

  public async resetCadetLock(
    adminUserId: string,
    targetUserId: string,
    ip?: string,
    userAgent?: string
  ): Promise<{ success: boolean; message: string }> {
    const admin = this.userRepo.findById(adminUserId);
    if (!admin || admin.role !== 'admin' || admin.status !== 'active') {
      return { success: false, message: 'Acesso negado: Requer privilégios de administrador.' };
    }

    const targetUser = this.userRepo.findById(targetUserId);
    if (!targetUser) {
      return { success: false, message: 'Usuário não encontrado.' };
    }

    // Revoga todas as sessões ativas do cadete e limpa a trava de 24h
    this.sessionRepo.revokeAllUserSessions(targetUserId);
    this.cadetLockRepo.clearLock(targetUserId);
    void clearCadetLockInRedis(targetUserId);

    this.auditRepo.log({
      action: 'CADET_LOCK_MANUALLY_RESET',
      actor: admin.username,
      actorUserId: admin.id,
      resource: `/users/${targetUserId}/cadet-lock`,
      status: 'SUCCESS',
      ip,
      userAgent,
      userId: targetUserId,
      targetType: 'user',
      targetId: targetUserId,
      details: { resetByAdminId: admin.id, resetByAdminUsername: admin.username },
    });

    return { success: true, message: 'Bloqueio de sessão exclusiva do cadete resetado com sucesso.' };
  }

  public getCadetLockStatus(userId: string) {
    return this.cadetLockRepo.getLock(userId);
  }

  /**
   * Validate Session Token: returns authenticated user or rejects.
   */
  public validateToken(rawToken: string): { valid: boolean; user?: DbUser; session?: DbSession } {
    return this.sessionRepo.validateSession(rawToken);
  }

  /**
   * Logout: revokes session in database.
   */
  public logout(rawToken: string, ip?: string): void {
    const check = this.sessionRepo.validateSession(rawToken);
    this.sessionRepo.revokeSession(rawToken);
    if (check.valid && check.user) {
      this.auditRepo.log({
        action: 'LOGOUT',
        actor: check.user.username,
        resource: '/api/v2/auth/logout',
        status: 'SUCCESS',
        ip,
      });
    }
  }

  /**
   * Password Recovery: Step 1 - Request code.
   * Generates a 6-digit code with 15-minute expiration.
   * Sends the code via email (Resend). Never returns the code in production.
   */
  public async requestPasswordReset(
    email: string,
    ip?: string
  ): Promise<{ success: boolean; message: string; debugCode?: string }> {
    const cleanEmail = normalizeAuthIdentifier(email);
    if (!cleanEmail) {
      return { success: false, message: 'Informe um e-mail válido.' };
    }

    const user = this.findUserByIdentifier(cleanEmail);
    if (!await claimPasswordResetRequest(cleanEmail, user?.id)) {
      return {
        success: true,
        message: 'Se este e-mail estiver cadastrado, você receberá um código de recuperação.',
      };
    }
    if (!user) {
      // Não revelar se o e-mail existe (anti-enumeração)
      return {
        success: true,
        message: 'Se este e-mail estiver cadastrado, você receberá um código de recuperação.',
      };
    }

    const { code } = this.resetRepo.createResetCode(user.id, 15);

    this.auditRepo.log({
      action: 'PASSWORD_RESET_REQUEST',
      actor: user.username,
      actorUserId: user.id,
      resource: '/api/v2/auth/forgot-password',
      status: 'SUCCESS',
      ip,
      details: { requested: true },
    });

    // Envia o código por e-mail via Resend para o e-mail real do usuário
    await sendPasswordResetEmail(user.email, user.username, code);

    // 🛡️ Segurança: debugCode NUNCA é retornado em produção ou desenvolvimento
    const isTest = process.env.NODE_ENV === 'test';
    return {
      success: true,
      message: 'Se este e-mail estiver cadastrado, você receberá um código de recuperação.',
      debugCode: isTest ? code : undefined,
    };
  }

  /**
   * Password Recovery: Step 2 - Confirm code and set new password.
   */
  public async confirmPasswordReset(
    email: string,
    code: string,
    newPassword: string,
    ip?: string
  ): Promise<{ success: boolean; message: string }> {
    if (typeof email !== 'string' || typeof code !== 'string' || typeof newPassword !== 'string') {
      return { success: false, message: 'E-mail, código e nova senha são obrigatórios.' };
    }
    const cleanEmail = email.toLowerCase().trim();
    if (!cleanEmail || !code.trim() || !newPassword) {
      return { success: false, message: 'E-mail, código e nova senha são obrigatórios.' };
    }

    if (newPassword.length < 8 || newPassword.length > 128) {
      return { success: false, message: 'A nova senha deve ter entre 8 e 128 caracteres.' };
    }

    const user = this.findUserByIdentifier(cleanEmail);
    if (!user || user.status !== 'active') {
      return { success: false, message: 'Código de recuperação inválido ou expirado.' };
    }

    const isValid = this.resetRepo.verifyAndConsume(user.id, code);
    if (!isValid) {
      this.auditRepo.log({
        action: 'PASSWORD_RESET_FAILED',
        actor: user.username,
        resource: '/api/v2/auth/reset-password',
        status: 'FAILED',
        ip,
        details: { reason: 'Invalid or expired code' },
      });
      return { success: false, message: 'Código de recuperação inválido ou expirado.' };
    }

    const newHash = await bcrypt.hash(newPassword, 12);
    this.dbService.transaction(() => {
      this.userRepo.updatePasswordHash(user.id, newHash);
      // Invalidate all active sessions for security
      this.sessionRepo.revokeAllUserSessions(user.id);
    });

    this.auditRepo.log({
      action: 'PASSWORD_RESET_SUCCESS',
      actor: user.username,
      resource: '/api/v2/auth/reset-password',
      status: 'SUCCESS',
      ip,
    });

    return { success: true, message: 'Senha redefinida com sucesso. Faça login com a nova senha.' };
  }

  /**
   * Authenticated password change.
   */
  public async changePassword(
    userId: string,
    currentPass: string,
    newPass: string,
    ip?: string
  ): Promise<{ success: boolean; message: string }> {
    const user = this.userRepo.findById(userId);
    if (!user) return { success: false, message: 'Usuário não encontrado.' };
    if (user.status !== 'active') {
      return { success: false, message: 'Conta desativada ou com acesso suspenso.' };
    }

    if (typeof currentPass !== 'string' || typeof newPass !== 'string' || currentPass.length > 128) {
      return { success: false, message: 'Informe a senha atual e a nova senha.' };
    }

    const isMatch = await bcrypt.compare(currentPass, user.passwordHash);
    if (!isMatch) {
      return { success: false, message: 'A senha atual está incorreta.' };
    }

    if (newPass.length < 8 || newPass.length > 128) {
      return { success: false, message: 'A nova senha deve ter entre 8 e 128 caracteres.' };
    }

    const newHash = await bcrypt.hash(newPass, 12);
    this.dbService.transaction(() => {
      this.userRepo.updatePasswordHash(userId, newHash);
      this.sessionRepo.revokeAllUserSessions(userId);
    });
    this.auditRepo.log({
      action: 'PASSWORD_CHANGED',
      actor: user.username,
      resource: `/users/${userId}`,
      status: 'SUCCESS',
      ip,
    });

    return { success: true, message: 'Senha alterada com sucesso.' };
  }

  /**
   * Authenticated email update with server-side unique validation and password verification.
   */
  public async updateEmail(
    userId: string,
    newEmail: string,
    currentPassword?: string,
    ip?: string
  ): Promise<{ success: boolean; message: string }> {
    if (typeof newEmail !== 'string') {
      return { success: false, message: 'Informe um endereço de e-mail válido.' };
    }
    const cleanEmail = newEmail.toLowerCase().trim();
    if (!cleanEmail || !cleanEmail.includes('@') || !cleanEmail.includes('.')) {
      return { success: false, message: 'Informe um endereço de e-mail válido.' };
    }

    const user = this.userRepo.findById(userId);
    if (!user) return { success: false, message: 'Usuário não encontrado.' };
    if (user.status !== 'active') {
      return { success: false, message: 'Conta desativada ou com acesso suspenso.' };
    }

    if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > 128) {
      return { success: false, message: 'A senha atual é obrigatória para confirmar a alteração do e-mail.' };
    }
    const isMatch = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!isMatch) {
      return { success: false, message: 'A senha atual informada está incorreta.' };
    }

    const isReservedAdmin = cleanEmail === 'admin@cbmerj.com' || cleanEmail === (process.env.ADMIN_USER_EMAIL || 'admin@cbmerj.com').toLowerCase().trim();
    const existing = this.userRepo.findByEmail(cleanEmail) || (isReservedAdmin ? this.userRepo.findByUsername('admin') : null);
    if (existing && existing.id !== userId) {
      return { success: false, message: 'Este endereço de e-mail já está em uso por outro operador.' };
    }

    this.userRepo.updateEmail(userId, cleanEmail);
    this.auditRepo.log({
      action: 'EMAIL_UPDATED',
      actor: user.username,
      actorUserId: user.id,
      resource: `/users/${userId}`,
      status: 'SUCCESS',
      ip,
      details: { updated: true },
    });

    return { success: true, message: 'E-mail atualizado com sucesso.' };
  }

  /**
   * Desbloqueio manual de IP suspenso por 5h por administrador autorizado.
   */
  public async unblockTemporarySourceIp(
    adminUserId: string,
    targetIp: string,
    actorIp?: string,
    userAgent?: string
  ): Promise<{ success: boolean; message: string }> {
    const admin = this.userRepo.findById(adminUserId);
    if (!admin || admin.role !== 'admin' || admin.status !== 'active') {
      return { success: false, message: 'Acesso negado: Requer privilégios de administrador.' };
    }

    const unblocked = this.sourceBlockRepo.unblockIp(targetIp);
    if (!unblocked) {
      return { success: false, message: 'IP informado não possui bloqueio temporário ativo.' };
    }

    this.auditRepo.log({
      action: 'CADET_TEMPORARY_SOURCE_BLOCK_EXPIRED',
      actor: admin.username,
      actorUserId: admin.id,
      resource: `/security/source-blocks/${targetIp}`,
      status: 'SUCCESS',
      ip: actorIp,
      userAgent,
      details: { targetIp, resetByAdminId: admin.id },
    });

    return { success: true, message: `Bloqueio temporário do IP ${targetIp} foi removido com sucesso.` };
  }

  /**
   * Consulta de Notificações com filtro e estado de leitura server-side.
   */
  public getNotifications(options: {
    userId?: string | null;
    filter?: 'ALL' | 'SECURITY' | 'UNREAD';
    limit?: number;
  } = {}): { items: DbSecurityNotification[]; unreadCount: number } {
    return this.notificationRepo.listNotifications(options);
  }

  /**
   * Marcar notificação como lida.
   */
  public markNotificationAsRead(id: string): { success: boolean } {
    const updated = this.notificationRepo.markAsRead(id);
    return { success: updated };
  }
}
