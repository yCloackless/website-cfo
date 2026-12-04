import React, { useCallback, useState } from 'react';
import { Check, Eraser, Plus, Trash2, ChevronLeft, ChevronRight } from 'lucide-react';
import {
  DiaryEntry,
  DiaryFontStyle,
  DiaryInkColor,
} from '../../types';
import {
  MAX_DIARY_CHECKLIST_ITEMS,
  MAX_DIARY_CHECKLIST_TEXT_LENGTH,
  MAX_DIARY_CONTENT_LENGTH,
  MAX_DIARY_TITLE_LENGTH,
  formatDiaryLongDate,
  formatDiaryWeekday,
  getChecklistStats,
  hasDiaryEntryContent,
} from '../../services/diaryService';

interface NotebookPageProps {
  side: 'left' | 'right' | 'single';
  dateStr: string;
  entry: DiaryEntry;
  fontStyle: DiaryFontStyle;
  inkColor: DiaryInkColor;
  isToday: boolean;
  isDirty?: boolean;
  isLoading?: boolean;
  onChangeTitle: (dateStr: string, title: string) => void;
  onChangeContent: (dateStr: string, content: string) => void;
  onToggleChecklistItem: (dateStr: string, itemId: string) => void;
  onAddChecklistItem: (dateStr: string, text: string) => void;
  onUpdateChecklistItemText: (dateStr: string, itemId: string, text: string) => void;
  onDeleteChecklistItem: (dateStr: string, itemId: string) => void;
  onClearPage?: (dateStr: string) => void;
  onLeftEdgeFlip?: () => void;
  onRightEdgeFlip?: () => void;
  leftEdgeLabel?: string;
  rightEdgeLabel?: string;
}

const FONT_CLASS_MAP: Record<DiaryFontStyle, string> = {
  caveat: 'diary-font-caveat',
  kalam: 'diary-font-kalam',
  cormorant: 'diary-font-cormorant',
};

const TITLE_FONT_CLASS_MAP: Record<DiaryFontStyle, string> = {
  caveat: 'diary-title-caveat',
  kalam: 'diary-title-kalam',
  cormorant: 'diary-title-cormorant',
};

const INK_CLASS_MAP: Record<DiaryInkColor, string> = {
  'ink-blue': 'diary-ink-blue',
  'ink-black': 'diary-ink-black',
  'ink-sepia': 'diary-ink-sepia',
};

export const NotebookPage: React.FC<NotebookPageProps> = ({
  side,
  dateStr,
  entry,
  fontStyle,
  inkColor,
  isToday,
  isDirty = false,
  isLoading = false,
  onChangeTitle,
  onChangeContent,
  onToggleChecklistItem,
  onAddChecklistItem,
  onUpdateChecklistItemText,
  onDeleteChecklistItem,
  onClearPage,
  onLeftEdgeFlip,
  onRightEdgeFlip,
  leftEdgeLabel = 'Página anterior',
  rightEdgeLabel = 'Próxima página',
}) => {
  const [newItemText, setNewItemText] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [leftCurlPx, setLeftCurlPx] = useState(14);
  const [rightCurlPx, setRightCurlPx] = useState(14);
  const [isLeftHover, setIsLeftHover] = useState(false);
  const [isRightHover, setIsRightHover] = useState(false);

  const fontClass = FONT_CLASS_MAP[fontStyle];
  const titleFontClass = TITLE_FONT_CLASS_MAP[fontStyle];
  const inkClass = INK_CLASS_MAP[inkColor];
  const checklistStats = getChecklistStats(entry.checklist);
  const pageHasContent = hasDiaryEntryContent(entry);
  const canAddChecklist = entry.checklist.length < MAX_DIARY_CHECKLIST_ITEMS;

  const handleAddChecklistSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newItemText.trim();
    if (!trimmed || !canAddChecklist) return;
    onAddChecklistItem(dateStr, trimmed);
    setNewItemText('');
  };

  const handleEdgeMove = useCallback(
    (corner: 'left' | 'right', e: React.MouseEvent<HTMLButtonElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const targetX = corner === 'left' ? rect.left : rect.right;
      const targetY = rect.bottom;
      const dx = Math.abs(e.clientX - targetX);
      const dy = Math.abs(targetY - e.clientY);
      const dist = Math.hypot(dx, dy);
      const proximity = Math.max(0.35, Math.min(1, 1 - dist / 180));
      const nextPx = Math.round(32 + proximity * 28);
      if (corner === 'left') {
        setIsLeftHover(true);
        setLeftCurlPx(nextPx);
      } else {
        setIsRightHover(true);
        setRightCurlPx(nextPx);
      }
    },
    []
  );

  const resetEdgeHover = (corner: 'left' | 'right') => {
    if (corner === 'left') {
      setIsLeftHover(false);
      setLeftCurlPx(14);
    } else {
      setIsRightHover(false);
      setRightCurlPx(14);
    }
  };

  const shadowClass =
    side === 'left'
      ? 'diary-paper-left-shadow rounded-l-[10px]'
      : side === 'right'
        ? 'diary-paper-right-shadow rounded-r-[10px]'
        : 'diary-paper-single-shadow rounded-[12px]';

  return (
    <article
      aria-label={`Folha do diário para ${formatDiaryLongDate(dateStr)}`}
      className={`diary-paper diary-ruled-sheet relative flex flex-col min-h-[600px] sm:min-h-[650px] overflow-hidden select-text ${shadowClass}`}
    >
      {/* Classic Page Header Above First Ruled Line */}
      <header className="relative z-10 pt-4 pb-2.5 pl-[52px] sm:pl-[68px] pr-5 sm:pr-8 border-b-2 border-[#a8443e]/25 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <time
              dateTime={dateStr}
              className="font-serif text-[13px] sm:text-sm font-bold tracking-wide uppercase text-[#5c3d28]"
            >
              {formatDiaryLongDate(dateStr)}
            </time>
            {isToday && (
              <span className="px-1.5 py-0.5 rounded bg-[#8f2424] text-[#fdf6e7] text-[9px] font-bold uppercase tracking-widest shadow-2xs">
                Hoje
              </span>
            )}
            {isDirty && (
              <span
                className="w-1.5 h-1.5 rounded-full bg-amber-600 animate-pulse"
                title="Alterações pendentes de sincronização"
              />
            )}
          </div>
          <div className="flex items-center gap-2 mt-0.5">
            <span className="text-[11px] font-medium tracking-wider uppercase text-[#7c624d]">
              {formatDiaryWeekday(dateStr)}
            </span>
            {side !== 'single' && (
              <span className="text-[10px] text-[#9b826c] font-mono">
                • {side === 'left' ? 'Dia anterior' : 'Folha atual'}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {onClearPage && pageHasContent && (
            confirmClear ? (
              <div className="inline-flex items-center gap-1 bg-[#f0e3c6] border border-[#b45309]/30 rounded-lg px-1.5 py-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmClear(false);
                    onClearPage(dateStr);
                  }}
                  className="text-[10px] font-bold text-[#8f2424] hover:underline px-1 cursor-pointer"
                >
                  Limpar
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  className="text-[10px] font-semibold text-[#6b5340] hover:underline px-1 cursor-pointer"
                >
                  Cancelar
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                title="Limpar anotações desta folha"
                aria-label="Limpar anotações desta folha"
                className="p-1.5 rounded-lg text-[#8c7058] hover:text-[#8f2424] hover:bg-[#e9dac0]/70 transition-colors cursor-pointer"
              >
                <Eraser size={14} />
              </button>
            )
          )}
        </div>
      </header>

      {/* Title Line (aligned to first 2rem rule) */}
      <div className="relative z-10 diary-ruled-line-row pl-[52px] sm:pl-[68px] pr-7 sm:pr-10 flex items-center">
        <input
          type="text"
          value={entry.title}
          maxLength={MAX_DIARY_TITLE_LENGTH}
          onChange={(e) => onChangeTitle(dateStr, e.target.value)}
          placeholder="Título ou foco do dia (ex: Revisão de Termodinâmica)..."
          aria-label={`Título do dia ${dateStr}`}
          className={`w-full h-8 bg-transparent border-0 outline-none diary-ink-input ${titleFontClass} ${inkClass}`}
        />
      </div>

      {/* Main Ruled Textarea */}
      <div className="relative z-10 flex-1 flex flex-col">
        {isLoading ? (
          <div className="pl-[52px] sm:pl-[68px] pr-8 py-6 space-y-4 diary-ruled-lines min-h-[288px]">
            <div className="h-4 w-3/4 rounded bg-[#d9c7a7]/45 animate-pulse" />
            <div className="h-4 w-5/6 rounded bg-[#d9c7a7]/45 animate-pulse" />
            <div className="h-4 w-2/3 rounded bg-[#d9c7a7]/45 animate-pulse" />
          </div>
        ) : (
          <textarea
            value={entry.content}
            maxLength={MAX_DIARY_CONTENT_LENGTH}
            onChange={(e) => onChangeContent(dateStr, e.target.value)}
            placeholder="Escreva aqui o que você estudou hoje, dúvidas, bizus e aprendizados..."
            aria-label={`Anotações do dia ${dateStr}`}
            rows={9}
            className={`w-full min-h-[288px] sm:min-h-[320px] resize-y bg-transparent border-0 outline-none pl-[52px] sm:pl-[68px] pr-7 sm:pr-10 py-0 diary-ruled-lines diary-ink-input ${fontClass} ${inkClass}`}
          />
        )}
      </div>

      {/* Integrated Ruled Checklist Section ("Quadradinhos de Conclusão") */}
      <section
        aria-label={`Checklist de tarefas do dia ${dateStr}`}
        className="relative z-10 mt-1 pb-12"
      >
        {/* Checklist Header Row */}
        <div className="diary-ruled-line-row pl-[52px] sm:pl-[68px] pr-7 sm:pr-10 flex items-center justify-between gap-2">
          <span className="font-serif text-[11px] font-bold uppercase tracking-widest text-[#7c583c]">
            Checklist de Estudos
          </span>
          {checklistStats.total > 0 && (
            <span
              className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${
                checklistStats.completed >= checklistStats.total
                  ? 'bg-emerald-800/15 text-emerald-900 border border-emerald-700/30'
                  : 'bg-[#d9c5a0]/55 text-[#5a422d]'
              }`}
            >
              {checklistStats.completed}/{checklistStats.total} concluídas
            </span>
          )}
        </div>

        {/* Checklist Items */}
        <div>
          {entry.checklist.map((item) => (
            <div
              key={item.id}
              className="group diary-ruled-line-row pl-[52px] sm:pl-[68px] pr-7 sm:pr-10 flex items-center gap-2.5"
            >
              <button
                type="button"
                role="checkbox"
                aria-checked={item.completed}
                aria-label={item.completed ? `Desmarcar "${item.text}"` : `Concluir "${item.text}"`}
                onClick={() => onToggleChecklistItem(dateStr, item.id)}
                className={`w-[18px] h-[18px] rounded-[4px] border-[1.75px] flex items-center justify-center shrink-0 transition-all cursor-pointer ${inkClass} ${
                  item.completed
                    ? 'border-current bg-current/15 scale-[1.03]'
                    : 'border-current/70 hover:border-current bg-white/35'
                }`}
              >
                {item.completed && (
                  <Check size={13} strokeWidth={3} className="stroke-current" />
                )}
              </button>

              <input
                type="text"
                value={item.text}
                maxLength={MAX_DIARY_CHECKLIST_TEXT_LENGTH}
                onChange={(e) => onUpdateChecklistItemText(dateStr, item.id, e.target.value)}
                aria-label={`Texto do item: ${item.text}`}
                className={`flex-1 min-w-0 h-8 bg-transparent border-0 outline-none diary-ink-input ${fontClass} ${inkClass} ${
                  item.completed ? 'line-through opacity-55' : ''
                }`}
              />

              <button
                type="button"
                onClick={() => onDeleteChecklistItem(dateStr, item.id)}
                aria-label={`Remover item "${item.text}"`}
                title="Remover item"
                className="p-1 rounded text-[#8f6c53] opacity-55 sm:opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-[#8f2424] hover:bg-[#e5d4b4]/70 transition-all cursor-pointer shrink-0"
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}

          {/* Add New Checklist Item Row */}
          <form
            onSubmit={handleAddChecklistSubmit}
            className="diary-ruled-line-row pl-[52px] sm:pl-[68px] pr-7 sm:pr-10 flex items-center gap-2.5"
          >
            <span
              aria-hidden="true"
              className={`w-[18px] h-[18px] rounded-[4px] border border-dashed border-current/45 flex items-center justify-center shrink-0 ${inkClass}`}
            >
              <Plus size={11} className="opacity-65" />
            </span>
            <input
              type="text"
              value={newItemText}
              maxLength={MAX_DIARY_CHECKLIST_TEXT_LENGTH}
              disabled={!canAddChecklist}
              onChange={(e) => setNewItemText(e.target.value)}
              placeholder={
                canAddChecklist
                  ? '+ Adicionar tarefa ou meta na folha (Enter)...'
                  : 'Limite de 60 itens atingido'
              }
              aria-label={`Adicionar item ao checklist de ${dateStr}`}
              className={`flex-1 min-w-0 h-8 bg-transparent border-0 outline-none diary-ink-input ${fontClass} ${inkClass}`}
            />
            {newItemText.trim().length > 0 && canAddChecklist && (
              <button
                type="submit"
                className="px-2 py-0.5 rounded-md bg-[#1b3b6f] text-[#faf4e4] text-[11px] font-sans font-semibold hover:bg-[#142c54] transition-colors cursor-pointer shrink-0"
              >
                Adicionar
              </button>
            )}
          </form>
        </div>
      </section>

      {/* Left Outer Edge & Bottom-Left Corner-Lift Flip Trigger */}
      {onLeftEdgeFlip && (
        <button
          type="button"
          onClick={onLeftEdgeFlip}
          onMouseEnter={() => {
            setIsLeftHover(true);
            setLeftCurlPx(48);
          }}
          onMouseMove={(e) => handleEdgeMove('left', e)}
          onMouseLeave={() => resetEdgeHover('left')}
          onFocus={() => {
            setIsLeftHover(true);
            setLeftCurlPx(48);
          }}
          onBlur={() => resetEdgeHover('left')}
          aria-label={leftEdgeLabel}
          title={leftEdgeLabel}
          className="group/leftedge absolute left-0 bottom-0 top-14 w-8 z-20 cursor-pointer focus:outline-none"
        >
          {/* Extra generous bottom-left corner hit area */}
          <span className="absolute left-0 bottom-0 w-20 h-20" aria-hidden="true" />
          {/* Lifted Corner Triangle */}
          <span
            aria-hidden="true"
            className="diary-corner-peel-left pointer-events-none absolute left-0 bottom-0 block"
            style={{ ['--curl-size' as string]: `${leftCurlPx}px` }}
          />
          {/* Subtle edge hover cue */}
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute left-2 bottom-14 inline-flex items-center gap-1 px-2 py-1 rounded-full bg-[#2a1a10]/88 text-[#faf0dc] text-[10px] font-sans font-semibold shadow-md whitespace-nowrap transition-all duration-200 ${
              isLeftHover ? 'opacity-100 translate-x-0' : 'opacity-0 -translate-x-2'
            }`}
          >
            <ChevronLeft size={12} />
            <span>Folha anterior</span>
          </span>
        </button>
      )}

      {/* Right Outer Edge & Bottom-Right Corner-Lift Flip Trigger */}
      {onRightEdgeFlip && (
        <button
          type="button"
          onClick={onRightEdgeFlip}
          onMouseEnter={() => {
            setIsRightHover(true);
            setRightCurlPx(48);
          }}
          onMouseMove={(e) => handleEdgeMove('right', e)}
          onMouseLeave={() => resetEdgeHover('right')}
          onFocus={() => {
            setIsRightHover(true);
            setRightCurlPx(48);
          }}
          onBlur={() => resetEdgeHover('right')}
          aria-label={rightEdgeLabel}
          title={rightEdgeLabel}
          className="group/rightedge absolute right-0 bottom-0 top-14 w-8 z-20 cursor-pointer focus:outline-none"
        >
          {/* Extra generous bottom-right corner hit area */}
          <span className="absolute right-0 bottom-0 w-20 h-20" aria-hidden="true" />
          {/* Lifted Corner Triangle */}
          <span
            aria-hidden="true"
            className="diary-corner-peel-right pointer-events-none absolute right-0 bottom-0 block"
            style={{ ['--curl-size' as string]: `${rightCurlPx}px` }}
          />
          {/* Subtle edge hover cue */}
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute right-2 bottom-14 inline-flex items-center gap-1 px-2 py-1 rounded-full bg-[#2a1a10]/88 text-[#faf0dc] text-[10px] font-sans font-semibold shadow-md whitespace-nowrap transition-all duration-200 ${
              isRightHover ? 'opacity-100 translate-x-0' : 'opacity-0 translate-x-2'
            }`}
          >
            <span>Próxima folha</span>
            <ChevronRight size={12} />
          </span>
        </button>
      )}
    </article>
  );
};
