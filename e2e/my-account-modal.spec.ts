process.env.NODE_ENV = 'test';

import { test, expect } from '@playwright/test';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

let server: http.Server;
let baseUrl: string;

test.beforeAll(async () => {
  const { app } = await import('../server');

  const distIndex = path.join(process.cwd(), 'dist', 'public', 'index.html');
  const indexHtml = fs.readFileSync(distIndex, 'utf-8');
  app.use(express.static(path.dirname(distIndex), { index: false }));

  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.send(indexHtml);
  });

  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  baseUrl = `http://127.0.0.1:${port}`;
});

test.afterAll(() => {
  if (server) {
    (server as any).closeAllConnections?.();
    server.close();
  }
});

const DESKTOP_VIEWPORTS = [
  { name: '1920x1080', width: 1920, height: 1080 },
  { name: '1366x768', width: 1366, height: 768 },
  { name: '1280x720', width: 1280, height: 720 },
];

test.describe('MyAccountModal - Configurações layout e responsividade', () => {
  for (const vp of DESKTOP_VIEWPORTS) {
    test(`Todas as 6 abas cabem sem corte e o corpo não encolhe em ${vp.name}`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });

      await page.route('**/api/auth/verify-session', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            valid: true,
            user: {
              id: 'test-user-id',
              username: 'cadete_teste',
              fullName: 'Cadete Teste',
              role: 'cadet',
              appearance: 'notion',
            },
            expiresAt: Date.now() + 30 * 86400000,
            canAccessNotion: true,
          }),
        });
      });

      await page.route('**/api/user/profile', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: 'test-user-id',
            username: 'cadete_teste',
            fullName: 'Cadete Teste',
            email: 'cadete@teste.com',
            appearance: 'notion',
          }),
        });
      });

      await page.route('**/api/calendar/**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ connected: false }),
        });
      });

      await page.addInitScript(() => {
        window.localStorage.setItem('cfo_terminal_session', 'mock-token-cfo-cadet-2026');
        window.localStorage.setItem('cfo_terminal_expires_at', String(Date.now() + 86400000));
        window.localStorage.setItem('cfo_terminal_user', 'Cadete Teste');
        window.localStorage.setItem('cfo_terminal_role', 'cadet');
        window.localStorage.setItem('cfo_theme', 'dark');
        window.localStorage.setItem('cfo_appearance', 'notion');
      });

      await page.goto(`${baseUrl}/configuracoes`, { waitUntil: 'domcontentloaded' });

      const heading = page.getByRole('heading', { name: 'Minha Conta' });
      await expect(heading).toBeVisible();

      const extTab = page.getByRole('button', { name: 'Extensão (PC)' });
      await expect(extTab).toBeVisible();

      // Verifica que todas as 6 abas cabem no container sem overflow horizontal
      const tabMetrics = await extTab.evaluate((btn) => {
        const tabBar = btn.parentElement!;
        const header = tabBar.previousElementSibling as HTMLElement;
        const body = tabBar.nextElementSibling as HTMLElement;
        const modal = tabBar.parentElement as HTMLElement;
        return {
          modalWidth: modal.getBoundingClientRect().width,
          modalHeight: modal.getBoundingClientRect().height,
          headerHeight: header.getBoundingClientRect().height,
          tabBarHeight: tabBar.getBoundingClientRect().height,
          tabBarClientWidth: tabBar.clientWidth,
          tabBarScrollWidth: tabBar.scrollWidth,
          bodyHeight: body.getBoundingClientRect().height,
          extRight: btn.getBoundingClientRect().right,
          tabBarRight: tabBar.getBoundingClientRect().right,
        };
      });

      expect(tabMetrics.modalWidth).toBeGreaterThanOrEqual(760);
      expect(tabMetrics.headerHeight).toBeGreaterThanOrEqual(50);
      expect(tabMetrics.tabBarHeight).toBeGreaterThanOrEqual(32);
      expect(tabMetrics.tabBarScrollWidth).toBeLessThanOrEqual(tabMetrics.tabBarClientWidth + 2);
      expect(tabMetrics.extRight).toBeLessThanOrEqual(tabMetrics.tabBarRight + 1);
      expect(tabMetrics.bodyHeight).toBeGreaterThanOrEqual(300);

      // Verifica que o card "Aparência do Sistema" está visível na aba Configurações
      await expect(page.getByText('Aparência do Sistema')).toBeVisible();
    });
  }

  test('Modal de Configurações mantém header e abas íntegros no mobile (390x844)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    await page.route('**/api/auth/verify-session', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          valid: true,
          user: { id: 'test-user-id', username: 'cadete_teste', fullName: 'Cadete Teste', role: 'cadet', appearance: 'notion' },
          expiresAt: Date.now() + 30 * 86400000,
          canAccessNotion: true,
        }),
      });
    });

    await page.route('**/api/user/profile', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'test-user-id', username: 'cadete_teste', fullName: 'Cadete Teste', email: 'cadete@teste.com', appearance: 'notion' }),
      });
    });

    await page.route('**/api/calendar/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ connected: false }) });
    });

    await page.addInitScript(() => {
      window.localStorage.setItem('cfo_terminal_session', 'mock-token-cfo-cadet-2026');
      window.localStorage.setItem('cfo_terminal_expires_at', String(Date.now() + 86400000));
      window.localStorage.setItem('cfo_terminal_user', 'Cadete Teste');
      window.localStorage.setItem('cfo_terminal_role', 'cadet');
      window.localStorage.setItem('cfo_theme', 'dark');
      window.localStorage.setItem('cfo_appearance', 'notion');
    });

    await page.goto(`${baseUrl}/configuracoes`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Minha Conta' })).toBeVisible();
    await expect(page.getByText('Aparência do Sistema')).toBeVisible();

    const extTab = page.getByRole('button', { name: 'Extensão (PC)' });
    const mobileMetrics = await extTab.evaluate((btn) => {
      const tabBar = btn.parentElement!;
      const header = tabBar.previousElementSibling as HTMLElement;
      const body = tabBar.nextElementSibling as HTMLElement;
      const modal = tabBar.parentElement as HTMLElement;
      const rect = modal.getBoundingClientRect();
      return {
        y: rect.y,
        bottom: rect.bottom,
        headerHeight: header.getBoundingClientRect().height,
        tabBarHeight: tabBar.getBoundingClientRect().height,
        bodyHeight: body.getBoundingClientRect().height,
      };
    });

    expect(mobileMetrics.y).toBeGreaterThanOrEqual(0);
    expect(mobileMetrics.bottom).toBeLessThanOrEqual(846);
    expect(mobileMetrics.headerHeight).toBeGreaterThanOrEqual(50);
    expect(mobileMetrics.tabBarHeight).toBeGreaterThanOrEqual(32);
    expect(mobileMetrics.bodyHeight).toBeGreaterThanOrEqual(250);
  });
});
