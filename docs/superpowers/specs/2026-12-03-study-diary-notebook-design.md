# Design Spec — Diário de Estudos ("Caderno Clássico")

**Data:** 2026-12-03  
**Projeto:** Cronograma de Estudos CFO CBMERJ ("Rumo ao CFO")  
**Status:** Aprovado pelo usuário via `/brainstorming`

## 1. Objetivo
Criar uma nova aba dedicada chamada **Diário de Estudos** (`/diario`) onde o usuário possa registrar diariamente o que estudou em formato de **caderno físico aberto**, com letra manuscrita antiga porém legível, papel pautado, checklist diário com quadradinhos de conclusão, dobra interativa nos cantos esquerdo/direito para passar páginas e navegação rápida por dia e mês.

## 2. Abordagens Consideradas
1. **Abordagem A — Biblioteca `react-pageflip` + `localStorage` (`user_states`)**:
   - *Prós:* Física de flip pronta.
   - *Contras:* `react-pageflip` (última atualização em 2022) exige array estático pré-renderizado de nós DOM, conflita com seleção de texto em `<textarea>` e cliques em checkboxes dentro das folhas, e `user_states` armazena um único blob JSON de até 2MB (pouco escalável para anos de diário e consulta rápida de dias preenchidos no mês).
2. **Abordagem B (Escolhida) — Tabela SQL dedicada (`study_diary_entries`) + Caderno 3D em React + `motion` + `@fontsource/*`**:
   - *Prós:* Persistência real no servidor (SQLite local / PostgreSQL em produção) com autoridade do backend, índice mensal instantâneo para o mini calendário, fontes manuscritas empacotadas localmente (`OFL-1.1`, 100% compatíveis com CSP `font-src 'self' data:`), interação de canto levantando no hover + animação 3D de virar folha sem interferir na digitação ou nos checkboxes, e salto imediato para qualquer dia/mês/ano.
   - *Contras:* Exige componente próprio de animação de página (~250–350 linhas bem isoladas), mas com controle total de acessibilidade, responsividade e performance.

## 3. Decisões Aprovadas pelo Usuário
- **Local e Independência:** Nova aba `"Diário de Estudos"` (`/diario`) na barra lateral, 100% independente das matérias do cronograma, salva na nuvem por usuário no banco de dados.
- **Estrutura das Folhas:** Caderno aberto cronológico dia a dia — no desktop, **página esquerda = dia anterior**, **página direita = dia selecionado** (ambas editáveis); no mobile/telas estreitas, 1 folha por vez com navegação lateral.
- **Navegação Rápida:** Seletor compacto de Mês/Ano no topo + mini calendário popover com destaque nos dias que possuem anotações ou tarefas, além de marcadores rápidos (`Ontem`, `Hoje`, `Próximo dia`) e virar folha pelas extremidades esquerda/direita (canto levanta ao aproximar o mouse e passa a folha ao clicar).
- **Caligrafia & Tinta:** 3 estilos manuscritos clássicos e legíveis (`Caveat`, `Kalam`, `Cormorant Garamond`) e 3 cores de tinta (`Azul Caneta`, `Preto Grafite`, `Sépia`), servidos localmente via `@fontsource/*`.
- **Checklist:** Em cada dia/folha, lista de itens com quadradinho interativo de conclusão (marcar/desmarcar, adicionar, editar texto e remover).

## 4. Arquitetura & Segurança
- **Banco (`src/db/database.ts` — Migration `043_study_diary_entries`):**
  - Tabela `study_diary_entries`: `id`, `user_id`, `entry_date` (`YYYY-MM-DD`), `title`, `content`, `checklist_json`, `font_style`, `ink_color`, `created_at`, `updated_at`.
  - `UNIQUE(user_id, entry_date)` e `FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE`.
  - Sem colunas booleanas nativas para manter paridade absoluta entre SQLite e PostgreSQL.
- **Repositório & Rotas (`src/db/diaryRepository.ts`, `src/routes/diaryRouter.ts`):**
  - Todas as rotas protegidas por `requireUserAuth` e rate limit dedicado (`diaryLimiter`).
  - `userId` extraído exclusivamente da sessão autenticada no backend (`req.user.userId`).
  - Validação estrita de `YYYY-MM-DD` / `YYYY-MM`, limites de tamanho de texto e itens de checklist, whitelisting de `fontStyle` e `inkColor`, sem mass assignment.
  - Endpoints: `GET /api/diary/spread?date=YYYY-MM-DD`, `GET /api/diary/month?yearMonth=YYYY-MM`, `PUT /api/diary/entry/:date`, `DELETE /api/diary/entry/:date`.
- **Frontend (`src/components/diary/*`, `src/services/diaryService.ts`, `src/App.tsx`, `src/components/TacticalSidebar.tsx`, `src/utils/sidebarLayout.ts`):**
  - Cache local otimista por usuário (`cfo_diary_cache_<userId>_<date>`) para resiliência momentânea de rede, com backend como fonte real.
  - Debounce de auto-save (~700ms) + flush automático ao trocar de página/data ou desmontar.
