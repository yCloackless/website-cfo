/**
 * Utilitário para resolução de URLs de mídia de flashcards (Anki).
 * Garante que tags nativas <img> carreguem imagens autenticadas
 * anexando o token da sessão quando aplicável.
 */

export function getAnkiSessionToken(): string | null {
  if (typeof window === 'undefined') return null;
  const token =
    localStorage.getItem('cfo_terminal_session') ||
    localStorage.getItem('cfo_terminal_token') ||
    null;
  if (!token || token === 'cookie') return null;
  return token;
}

/**
 * Normaliza uma URL de mídia do Anki bloqueando esquemas perigosos (XSS).
 * Imagens em `/api/anki/media/...` usam o cookie HttpOnly da sessão same-origin,
 * sem vazar bearer tokens na query string.
 */
export function resolveAnkiMediaUrl(src: string): string {
  if (!src) return '';
  const trimmed = src.trim();
  const lower = trimmed.toLowerCase().replace(/[\u0000-\u001f\s]+/g, '');

  // Bloqueia esquemas ativos ou perigosos
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('data:text/') ||
    lower.startsWith('data:image/svg')
  ) {
    return '';
  }

  // Se o caminho não tiver protocolo ou barra inicial, assume que é o filename do Anki
  if (
    !trimmed.startsWith('http://') &&
    !trimmed.startsWith('https://') &&
    !trimmed.startsWith('data:') &&
    !trimmed.startsWith('blob:') &&
    !trimmed.startsWith('/')
  ) {
    return `/api/anki/media/${encodeURIComponent(trimmed)}`;
  }

  return trimmed;
}

/**
 * Varre uma string HTML e reescreve todos os <img src="..."> para usar URLs autenticadas.
 */
export function resolveHtmlMediaUrls(html: string): string {
  if (!html) return '';
  return html.replace(
    /(<img\b[^>]*\bsrc=["'])([^"']+)(["'][^>]*>)/gi,
    (_tag, before, src, after) => `${before}${resolveAnkiMediaUrl(src)}${after}`
  );
}
