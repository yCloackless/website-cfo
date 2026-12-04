# Implementation Plan — Diário de Estudos ("Caderno Clássico")

## Tarefas & Divisão do Swarm

1. **Dependências de Fontes & CSS (`coordinator` / `frontend-fonts`):**
   - Instalar `@fontsource/caveat`, `@fontsource/kalam`, `@fontsource/cormorant-garamond` (OFL-1.1).
   - Importar fontes em `src/index.css` e criar classes utilitárias de papel pautado, margens de caderno, dobra de canto e tinta manuscrita.

2. **Backend — Migration, Repositório & Router (`backend-diary`):**
   - `src/db/database.ts`: adicionar Migration `043_study_diary_entries`.
   - `src/db/diaryRepository.ts`: criar repositório com validação de data (`YYYY-MM-DD`), sanitização/limites, `getSpread(userId, date)`, `getMonthSummary(userId, yearMonth)`, `upsertEntry(userId, date, payload)`, `deleteEntry(userId, date)` e persistência de preferências (`fontStyle`, `inkColor`).
   - `src/routes/diaryRouter.ts`: criar Express router autenticado com `express-rate-limit` + `createRateLimitRedisStore('diary')`.
   - `server.ts`: montar `app.use('/api/diary', createDiaryRouter(requireUserAuth))`.

3. **Frontend — Serviço, Caderno 3D & Integração (`frontend-diary`):**
   - `src/types.ts`: adicionar tipos do Diário (`DiaryChecklistItem`, `DiaryEntry`, `DiaryFontStyle`, `DiaryInkColor`, `DiaryMonthDaySummary`).
   - `src/services/diaryService.ts`: chamadas via `apiFetch` para `/api/diary/*` + utilitários puros de data (`shiftISODate`, `formatDiaryDatePtBr`, `buildMonthCalendarGrid`) + cache otimista local por usuário.
   - `src/components/diary/NotebookPage.tsx`: folha individual pautada com cabeçalho manuscrito, `<textarea>` pautado sincronizado com linhas, checklist com quadradinhos desenhados à mão, e zona interativa de extremidade (hover levanta o canto da folha; clique passa a página).
   - `src/components/diary/DiaryDateNavigator.tsx`: seletor compacto de mês/ano, mini calendário popover com bolinhas nos dias preenchidos, marcadores rápidos (`Ontem`, `Hoje`, `Próximo dia`), seletores de fonte manuscrita e cor da tinta.
   - `src/components/StudyDiaryTab.tsx`: caderno aberto com lombada central, bordas de páginas empilhadas, animação 3D de virar página (via `motion`), suporte responsivo (2 páginas no desktop: esquerda = dia anterior, direita = dia atual; 1 página no mobile), auto-save com flush seguro e atalhos de teclado.
   - `src/utils/sidebarLayout.ts`, `src/components/TacticalSidebar.tsx`, `src/App.tsx`: registrar aba `'diary'` (`/diario`), ícone de caderno (`BookText` / `NotebookPen`), rota e renderização lazy.

4. **Testes & Verificação (`verifier-tests` + `verifier-ui`):**
   - `test/diary_backend.test.ts`: testar migration, validação de datas/tamanhos, ownership isolation entre dois usuários, CRUD, resumo mensal, `DELETE /api/diary/entry/:date`, rate-limit/auth 401 sem token.
   - `test/diary_utils.test.ts`: testar utilitários puros de calendário/datas e sanitização/checklist.
   - Atualizar `test/sidebar_layout.test.ts` e `scripts/readiness-suite.mjs` para incluir os novos testes.
   - Executar `npx tsc --noEmit`, `npm run lint`, `npm run build`, `node scripts/readiness-suite.mjs` e verificação visual/interativa no browser (Playwright ou browser subagent).

5. **Documentação & Deploy (`coordinator`):**
   - Atualizar `docs/PROJECT_CAPABILITIES.md`.
   - Revisar `git diff`, confirmar zero secrets, commit na branch `main` e `git push origin main` para disparar auto-deploy no Render (`CFO-OFICIAL-AGORASIM`), verificando o status do deploy e `/api/ready` via Render MCP / HTTP!
