import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveAnkiMediaUrl,
  resolveHtmlMediaUrls,
  safeExternalHttpUrl,
  safeImageUrl,
  sanitizeAnkiDisplayHtml,
} from '../src/utils/mediaUrl';

test('URL sanitizers block XSS schemes, HTML entity obfuscation, and protocol-relative URLs', () => {
  const dangerous = [
    'javascript:alert(1)',
    '  JaVaScRiPt:alert(1)',
    '&#106;avascript:alert(1)',
    '&#x6a;avascript:alert(1)',
    'java&#x09;script:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'data:application/xhtml+xml;base64,PHN2Zz4=',
    '//evil.example/payload.png',
    '\\evil\\share\\a.png',
    '../secret.png',
  ];

  for (const url of dangerous) {
    assert.equal(resolveAnkiMediaUrl(url), '', `resolveAnkiMediaUrl must reject ${url}`);
    assert.equal(safeExternalHttpUrl(url), '', `safeExternalHttpUrl must reject ${url}`);
  }

  assert.equal(resolveAnkiMediaUrl('card-1.png'), '/api/anki/media/card-1.png');
  assert.equal(resolveAnkiMediaUrl('/api/anki/media/card-1.png'), '/api/anki/media/card-1.png');
  assert.equal(
    resolveAnkiMediaUrl('data:image/png;base64,iVBORw0KGgo='),
    'data:image/png;base64,iVBORw0KGgo='
  );
  assert.equal(
    safeImageUrl('data:image/svg+xml;base64,PHN2Zz4=', { allowSvgDataUrl: true }),
    'data:image/svg+xml;base64,PHN2Zz4='
  );
  assert.equal(
    safeExternalHttpUrl('https://www.notion.so/page-123'),
    'https://www.notion.so/page-123'
  );
});

test('resolveHtmlMediaUrls and sanitizeAnkiDisplayHtml handle unquoted img src and strip active XSS', () => {
  const dirty = [
    '<p>Questão</p>',
    '<img src=javascript:alert(1)>',
    '<img src="&#106;avascript:alert(2)" onerror="alert(3)">',
    '<img src=card.jpg>',
    '<script>evil()</script>',
    '<a href="javascript:evil()">link</a>',
    '<a href="https://example.com/ok">ok</a>',
  ].join('');

  const rewritten = resolveHtmlMediaUrls(dirty);
  assert.match(rewritten, /<img src="\/api\/anki\/media\/card\.jpg">/);
  assert.match(rewritten, /<img src=""><img src="" onerror="alert\(3\)">/);

  const clean = sanitizeAnkiDisplayHtml(dirty);
  assert.doesNotMatch(clean, /<script|onerror=|javascript:/i);
  assert.match(clean, /href="https:\/\/example\.com\/ok"/);
});

test('TimerTab & CloudTimer enforce strict window.location.origin checks on postMessage', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const timerTab = fs.readFileSync(path.join(root, 'src/components/TimerTab.tsx'), 'utf8');
  const cloudTimer = fs.readFileSync(path.join(root, 'src/components/CloudTimer.tsx'), 'utf8');

  assert.match(
    timerTab,
    /handleExtensionMessage\s*=\s*\(event:\s*MessageEvent\)\s*=>\s*\{\s*if\s*\(event\.origin\s*!==\s*window\.location\.origin\)\s*return;/,
    'TimerTab handleExtensionMessage must validate event.origin'
  );
  assert.doesNotMatch(timerTab, /window\.postMessage\([^;]*,\s*['"]\*['"]\s*\)/);
  assert.doesNotMatch(cloudTimer, /window\.postMessage\([^;]*,\s*['"]\*['"]\s*\)/);
});

test('LGPD & client-trust invariants are enforced in App, main, PrivacyPolicyModal, CookiePolicyModal, MyAccountModal, and firebaseAuth', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const appTsx = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const mainTsx = fs.readFileSync(path.join(root, 'src/main.tsx'), 'utf8');
  const privacyModal = fs.readFileSync(path.join(root, 'src/components/PrivacyPolicyModal.tsx'), 'utf8');
  const cookieModal = fs.readFileSync(path.join(root, 'src/components/CookiePolicyModal.tsx'), 'utf8');
  const accountModal = fs.readFileSync(path.join(root, 'src/components/MyAccountModal.tsx'), 'utf8');
  const firebaseAuth = fs.readFileSync(path.join(root, 'src/services/firebaseAuth.ts'), 'utf8');

  // App.tsx: server role precedence, logout cleanup, open redirect guard, safeExternalHttpUrl
  assert.match(appTsx, /const effectiveRole = userProfile\?\.role \|\| localStorage\.getItem\('cfo_terminal_role'\)/);
  assert.match(appTsx, /localStorage\.removeItem\('cfo_calendar_auth_success'\)/);
  assert.match(appTsx, /localStorage\.removeItem\('cfo_cbmerj_google_calendar_user_email'\)/);
  assert.match(appTsx, /rawFrom\.startsWith\('\/'\)\s*&&\s*!rawFrom\.startsWith\('\/\/'\)/);
  assert.match(appTsx, /safeExternalHttpUrl\(backendCalendar\.enableUrl\)/);

  // main.tsx: RUM collector gated on explicit analytics consent
  assert.match(mainTsx, /prefs\?\.analytics === true/);

  // CookiePolicyModal: sends both preferences and analytics via apiFetch
  assert.match(cookieModal, /apiFetch\('\/api\/privacy\/consent'/);
  assert.match(cookieModal, /category:\s*'analytics'/);

  // PrivacyPolicyModal: discloses OpenAI, WolframAlpha, Google Calendar, Notion, Cloudflare R2
  assert.match(privacyModal, /OpenAI API/);
  assert.match(privacyModal, /WolframAlpha/);
  assert.match(privacyModal, /Google Calendar API/);
  assert.match(privacyModal, /Notion Labs/);
  assert.match(privacyModal, /R2/);

  // MyAccountModal: includes ai_processing toggle
  assert.match(accountModal, /category:\s*'ai_processing'/);

  // firebaseAuth: never persists email PII in localStorage
  assert.doesNotMatch(firebaseAuth, /localStorage\.setItem\(STORAGE_EMAIL_KEY/);
});
