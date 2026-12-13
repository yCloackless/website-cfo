/**
 * Utilitário para resolução de URLs de mídia de flashcards (Anki) e links externos seguros.
 * Bloqueia esquemas perigosos (XSS) e sanitiza HTML renderizado no cliente.
 */

const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/=]+$/i;
const SAFE_SVG_DATA_URL_RE = /^data:image\/svg\+xml(?:;[a-z0-9=_-]+)*(?:;base64,[a-z0-9+/=]+|,[\s\S]*)$/i;
const CONTROL_AND_WHITESPACE_RE = /[\u0000-\u0020\u007f]+/g;

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&#(\d+);?/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'");
}

function normalizeUrlCandidate(raw?: string | null): { trimmed: string; normalized: string } {
  if (!raw) return { trimmed: '', normalized: '' };
  const trimmed = raw.trim();
  const decoded = decodeHtmlEntities(trimmed);
  const normalized = decoded.replace(CONTROL_AND_WHITESPACE_RE, '');
  return { trimmed, normalized };
}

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
 * Valida URL externa permitindo exclusivamente http:// e https:// (bloqueia javascript:, data:, //, etc.).
 */
export function safeExternalHttpUrl(rawUrl?: string | null): string {
  const { normalized } = normalizeUrlCandidate(rawUrl);
  if (!normalized || normalized.startsWith('//')) return '';
  if (!/^https?:\/\//i.test(normalized)) return '';
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/**
 * Valida URL de imagem permitindo caminhos relativos de mesma origem, http(s), blob: e data:image/* seguro.
 */
export function safeImageUrl(src?: string | null, options: { allowSvgDataUrl?: boolean } = {}): string {
  const { trimmed, normalized } = normalizeUrlCandidate(src);
  if (!trimmed || !normalized) return '';
  if (normalized.startsWith('//') || normalized.includes('\\')) return '';

  const lower = normalized.toLowerCase();
  if (lower.startsWith('/')) {
    return trimmed.startsWith('//') ? '' : trimmed;
  }

  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    return safeExternalHttpUrl(trimmed);
  }

  if (lower.startsWith('blob:')) {
    return /^blob:(?:https?:\/\/|null\/)/i.test(normalized) ? trimmed : '';
  }

  if (lower.startsWith('data:')) {
    if (SAFE_RASTER_DATA_URL_RE.test(normalized)) return trimmed;
    if (options.allowSvgDataUrl && SAFE_SVG_DATA_URL_RE.test(normalized)) return trimmed;
    return '';
  }

  return '';
}

/**
 * Normaliza uma URL de mídia do Anki bloqueando esquemas perigosos (XSS) e path traversal.
 * Imagens em `/api/anki/media/...` usam o cookie HttpOnly da sessão same-origin,
 * sem vazar bearer tokens na query string.
 */
export function resolveAnkiMediaUrl(src: string): string {
  const { trimmed, normalized } = normalizeUrlCandidate(src);
  if (!trimmed || !normalized) return '';

  const safeAbsoluteOrData = safeImageUrl(trimmed, { allowSvgDataUrl: false });
  if (safeAbsoluteOrData) return safeAbsoluteOrData;

  // Qualquer URL com esquema explícito (javascript:, vbscript:, data:text/*, data:image/svg, file:, etc.)
  // ou protocolo relativo (//) ou tentativa de traversal é rejeitada.
  if (normalized.includes(':') || normalized.startsWith('/') || normalized.includes('\\')) {
    return '';
  }
  const segments = trimmed.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    return '';
  }

  return `/api/anki/media/${encodeURIComponent(trimmed)}`;
}

/**
 * Varre uma string HTML e reescreve todos os <img src=...> (com ou sem aspas) para usar URLs seguras.
 */
export function resolveHtmlMediaUrls(html: string): string {
  if (!html) return '';
  return html.replace(
    /(<img\b[^>]*?\bsrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi,
    (_tag, prefix, dq, sq, bare) => {
      const safe = resolveAnkiMediaUrl(dq ?? sq ?? bare ?? '');
      return `${prefix}"${safe}"`;
    }
  );
}

const DISALLOWED_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math',
  'form', 'input', 'textarea', 'select', 'button', 'meta', 'link', 'base', 'noscript', 'template',
]);

function sanitizeInlineStyle(styleValue: string): string {
  if (!styleValue) return '';
  const decoded = decodeHtmlEntities(styleValue).replace(/\/\*[\s\S]*?\*\//g, '');
  if (/(?:url\s*\(|expression\s*\(|javascript:|vbscript:|-moz-binding|behavior\s*:)/i.test(decoded)) {
    return '';
  }
  return styleValue;
}

/**
 * Sanitização defensiva no cliente antes de renderizar HTML de flashcards com dangerouslySetInnerHTML.
 */
export function sanitizeAnkiDisplayHtml(html: string): string {
  if (!html) return '';
  const rewritten = resolveHtmlMediaUrls(html);

  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(rewritten, 'text/html');
      const elements = Array.from(doc.body.querySelectorAll('*'));
      for (const el of elements) {
        const tag = el.tagName.toLowerCase();
        if (DISALLOWED_TAGS.has(tag)) {
          el.remove();
          continue;
        }
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase();
          const val = attr.value;
          if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction' || name === 'xlink:href') {
            el.removeAttribute(attr.name);
            continue;
          }
          if (name === 'style') {
            const cleanStyle = sanitizeInlineStyle(val);
            if (cleanStyle) el.setAttribute('style', cleanStyle);
            else el.removeAttribute('style');
            continue;
          }
          if (tag === 'img' && name === 'src') {
            const safeSrc = resolveAnkiMediaUrl(val);
            if (safeSrc) el.setAttribute('src', safeSrc);
            else el.removeAttribute('src');
            continue;
          }
          if (tag === 'a' && name === 'href') {
            const trimmedHref = val.trim();
            if (trimmedHref.startsWith('#')) continue;
            const { normalized } = normalizeUrlCandidate(trimmedHref);
            const safeHref = /^mailto:/i.test(normalized)
              ? (/^mailto:[^\s<>"]+$/i.test(normalized) ? trimmedHref : '')
              : safeExternalHttpUrl(trimmedHref);
            if (safeHref) {
              el.setAttribute('href', safeHref);
              el.setAttribute('rel', 'noopener noreferrer');
            } else {
              el.removeAttribute('href');
            }
          }
        }
      }
      return doc.body.innerHTML;
    } catch {
      // Fallback para regex caso DOMParser falhe
    }
  }

  return rewritten
    .replace(/<(script|style|iframe|object|embed|svg|math|form|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?(?:script|style|iframe|object|embed|svg|math|form|input|textarea|select|button|meta|link|base|noscript|template)\b[^>]*>/gi, '')
    .replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\b(href\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (_m, prefix, dq, sq, bare) => {
      const raw = dq ?? sq ?? bare ?? '';
      if (raw.trim().startsWith('#')) return `${prefix}"${raw.trim()}"`;
      const safe = safeExternalHttpUrl(raw);
      return safe ? `${prefix}"${safe}"` : `${prefix}"#"`;
    });
}
