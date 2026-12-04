import React, { useEffect, useRef, useState } from 'react';
import {
  BookOpenText,
  Calendar as CalendarIcon,
  Check,
  ChevronLeft,
  ChevronRight,
  CloudCheck,
  CloudOff,
  Feather,
  Loader2,
} from 'lucide-react';
import {
  AppTheme,
  DiaryFontStyle,
  DiaryInkColor,
  DiaryMonthDaySummary,
} from '../../types';
import {
  DIARY_FONT_OPTIONS,
  DIARY_INK_OPTIONS,
  formatDiaryCompactDate,
  formatDiaryWeekday,
  getDiaryMonthLabel,
  getMonthCalendarCells,
  getMonthNamesPT,
  shiftDiaryDate,
  shiftDiaryMonth,
} from '../../services/diaryService';

export type DiarySyncStatus = 'idle' | 'saving' | 'saved' | 'offline-draft' | 'error';

interface DiaryDateNavigatorProps {
  theme: AppTheme;
  selectedDate: string;
  todayDate: string;
  fontStyle: DiaryFontStyle;
  inkColor: DiaryInkColor;
  syncStatus: DiarySyncStatus;
  monthDaysMap: Record<string, DiaryMonthDaySummary>;
  onSelectDate: (dateStr: string) => void;
  onBrowseMonth: (yearMonth: string) => void;
  onChangeFontStyle: (fontStyle: DiaryFontStyle) => void;
  onChangeInkColor: (inkColor: DiaryInkColor) => void;
}

const WEEKDAY_INITIALS = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'];

export const DiaryDateNavigator: React.FC<DiaryDateNavigatorProps> = ({
  theme,
  selectedDate,
  todayDate,
  fontStyle,
  inkColor,
  syncStatus,
  monthDaysMap,
  onSelectDate,
  onBrowseMonth,
  onChangeFontStyle,
  onChangeInkColor,
}) => {
  const isDark = theme === 'dark';
  const [isCalendarOpen, setIsCalendarOpen] = useState(false);
  const [isStyleOpen, setIsStyleOpen] = useState(false);
  const [calendarMonth, setCalendarMonth] = useState(() => selectedDate.slice(0, 7));

  const calendarWrapRef = useRef<HTMLDivElement>(null);
  const styleWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCalendarMonth(selectedDate.slice(0, 7));
  }, [selectedDate]);

  useEffect(() => {
    if (!isCalendarOpen && !isStyleOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (isCalendarOpen && calendarWrapRef.current && !calendarWrapRef.current.contains(target)) {
        setIsCalendarOpen(false);
      }
      if (isStyleOpen && styleWrapRef.current && !styleWrapRef.current.contains(target)) {
        setIsStyleOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsCalendarOpen(false);
        setIsStyleOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isCalendarOpen, isStyleOpen]);

  const activeYearMonth = selectedDate.slice(0, 7);
  const [selectedYearNum, selectedMonthNum] = activeYearMonth.split('-').map(Number);
  const currentYear = Number(todayDate.slice(0, 4)) || new Date().getFullYear();
  const yearOptions: number[] = [];
  for (let y = Math.min(2022, selectedYearNum); y <= Math.max(currentYear + 2, selectedYearNum); y += 1) {
    yearOptions.push(y);
  }
  const monthNames = getMonthNamesPT();

  const yesterdayDate = shiftDiaryDate(todayDate, -1);
  const leftSpreadDate = shiftDiaryDate(selectedDate, -1);
  const nextSelectedDate = shiftDiaryDate(selectedDate, 1);

  const calendarCells = getMonthCalendarCells(calendarMonth);

  const handleJumpMonth = (nextMonth: string) => {
    setCalendarMonth(nextMonth);
    onBrowseMonth(nextMonth);
    const currentDay = Number(selectedDate.slice(8, 10)) || 1;
    const [ny, nm] = nextMonth.split('-').map(Number);
    const maxDays = new Date(Date.UTC(ny, nm, 0, 12, 0, 0)).getUTCDate();
    const clampedDay = String(Math.min(currentDay, maxDays)).padStart(2, '0');
    onSelectDate(`${nextMonth}-${clampedDay}`);
  };

  const handlePopoverMonthShift = (delta: number) => {
    const shifted = shiftDiaryMonth(calendarMonth, delta);
    setCalendarMonth(shifted);
    onBrowseMonth(shifted);
  };

  const surfaceBtnClass = isDark
    ? 'bg-slate-900/80 border-slate-700/80 text-slate-200 hover:bg-slate-800 hover:border-slate-600'
    : 'bg-white/90 border-stone-300 text-stone-800 hover:bg-stone-100';

  const activeFontMeta = DIARY_FONT_OPTIONS.find((f) => f.id === fontStyle) || DIARY_FONT_OPTIONS[0];
  const activeInkMeta = DIARY_INK_OPTIONS.find((i) => i.id === inkColor) || DIARY_INK_OPTIONS[0];

  return (
    <div
      className={`relative z-40 rounded-2xl border px-3.5 py-2.5 backdrop-blur-md transition-colors ${
        isDark
          ? 'bg-slate-950/75 border-amber-900/30 shadow-lg shadow-black/30'
          : 'bg-white/85 border-stone-300/90 shadow-md shadow-stone-900/5'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Title & Cloud Sync Badge */}
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-amber-700 to-amber-950 border border-amber-500/30 text-amber-100 flex items-center justify-center shrink-0 shadow-sm">
            <BookOpenText size={18} strokeWidth={1.9} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2
                className={`text-sm sm:text-base font-bold tracking-tight truncate ${
                  isDark ? 'text-amber-50' : 'text-stone-900'
                }`}
              >
                Diário de Estudos
              </h2>
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                  syncStatus === 'saving'
                    ? isDark
                      ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                      : 'bg-amber-100 text-amber-800 border-amber-300'
                    : syncStatus === 'offline-draft'
                      ? isDark
                        ? 'bg-orange-500/15 text-orange-300 border-orange-500/30'
                        : 'bg-orange-100 text-orange-800 border-orange-300'
                      : syncStatus === 'error'
                        ? isDark
                          ? 'bg-red-500/15 text-red-300 border-red-500/30'
                          : 'bg-red-100 text-red-800 border-red-300'
                        : isDark
                          ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
                          : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                }`}
              >
                {syncStatus === 'saving' ? (
                  <>
                    <Loader2 size={11} className="animate-spin" />
                    <span>Salvando...</span>
                  </>
                ) : syncStatus === 'offline-draft' ? (
                  <>
                    <CloudOff size={11} />
                    <span>Rascunho local</span>
                  </>
                ) : syncStatus === 'error' ? (
                  <>
                    <CloudOff size={11} />
                    <span>Falha na nuvem</span>
                  </>
                ) : (
                  <>
                    <CloudCheck size={11} />
                    <span>Salvo na nuvem</span>
                  </>
                )}
              </span>
            </div>
            <p className={`text-[11px] truncate ${isDark ? 'text-slate-400' : 'text-stone-500'}`}>
              {formatDiaryWeekday(selectedDate)}, {formatDiaryCompactDate(selectedDate)}
            </p>
          </div>
        </div>

        {/* Month/Year Selector, Mini Calendar & Quick Jumps */}
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          {/* Month / Year Switcher */}
          <div
            className={`inline-flex items-center rounded-xl border p-0.5 ${
              isDark ? 'bg-slate-900/80 border-slate-700/80' : 'bg-stone-100/90 border-stone-300'
            }`}
          >
            <button
              type="button"
              onClick={() => handleJumpMonth(shiftDiaryMonth(activeYearMonth, -1))}
              className={`h-8 w-7 inline-flex items-center justify-center rounded-lg transition-colors cursor-pointer ${
                isDark ? 'text-slate-300 hover:bg-slate-800' : 'text-stone-700 hover:bg-white'
              }`}
              aria-label="Mês anterior"
              title="Mês anterior"
            >
              <ChevronLeft size={15} />
            </button>

            <select
              aria-label="Selecionar mês"
              value={selectedMonthNum}
              onChange={(e) => {
                const mm = String(Number(e.target.value)).padStart(2, '0');
                handleJumpMonth(`${selectedYearNum}-${mm}`);
              }}
              className={`h-8 bg-transparent px-1.5 text-xs font-semibold outline-none cursor-pointer ${
                isDark ? 'text-slate-100' : 'text-stone-800'
              }`}
            >
              {monthNames.map((name, idx) => (
                <option
                  key={name}
                  value={idx + 1}
                  className={isDark ? 'bg-slate-900 text-slate-100' : 'bg-white text-stone-900'}
                >
                  {name}
                </option>
              ))}
            </select>

            <select
              aria-label="Selecionar ano"
              value={selectedYearNum}
              onChange={(e) => {
                const mm = String(selectedMonthNum).padStart(2, '0');
                handleJumpMonth(`${e.target.value}-${mm}`);
              }}
              className={`h-8 bg-transparent px-1.5 text-xs font-semibold outline-none cursor-pointer ${
                isDark ? 'text-slate-100' : 'text-stone-800'
              }`}
            >
              {yearOptions.map((y) => (
                <option
                  key={y}
                  value={y}
                  className={isDark ? 'bg-slate-900 text-slate-100' : 'bg-white text-stone-900'}
                >
                  {y}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => handleJumpMonth(shiftDiaryMonth(activeYearMonth, 1))}
              className={`h-8 w-7 inline-flex items-center justify-center rounded-lg transition-colors cursor-pointer ${
                isDark ? 'text-slate-300 hover:bg-slate-800' : 'text-stone-700 hover:bg-white'
              }`}
              aria-label="Próximo mês"
              title="Próximo mês"
            >
              <ChevronRight size={15} />
            </button>
          </div>

          {/* Mini Calendar Popover Trigger */}
          <div className="relative" ref={calendarWrapRef}>
            <button
              type="button"
              onClick={() => {
                const next = !isCalendarOpen;
                setIsCalendarOpen(next);
                setIsStyleOpen(false);
                if (next) {
                  const targetMonth = selectedDate.slice(0, 7);
                  setCalendarMonth(targetMonth);
                  onBrowseMonth(targetMonth);
                }
              }}
              aria-expanded={isCalendarOpen}
              aria-label="Abrir calendário do diário"
              className={`h-9 px-3 inline-flex items-center gap-1.5 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${surfaceBtnClass}`}
            >
              <CalendarIcon size={14} className="text-amber-500 shrink-0" />
              <span>{formatDiaryCompactDate(selectedDate)}</span>
            </button>

            {isCalendarOpen && (
              <div
                role="dialog"
                aria-label="Calendário do Diário"
                className={`absolute right-0 mt-2 z-50 w-72 rounded-2xl border p-3.5 shadow-2xl ${
                  isDark
                    ? 'bg-[#121826] border-slate-700 text-slate-100 shadow-black/60'
                    : 'bg-white border-stone-300 text-stone-900 shadow-stone-900/15'
                }`}
              >
                <div className="flex items-center justify-between mb-2.5">
                  <button
                    type="button"
                    onClick={() => handlePopoverMonthShift(-1)}
                    className={`h-7 w-7 inline-flex items-center justify-center rounded-lg cursor-pointer ${
                      isDark ? 'hover:bg-slate-800 text-slate-300' : 'hover:bg-stone-100 text-stone-700'
                    }`}
                    aria-label="Mês anterior no calendário"
                  >
                    <ChevronLeft size={15} />
                  </button>
                  <span className="text-xs font-bold tracking-tight">
                    {getDiaryMonthLabel(calendarMonth)}
                  </span>
                  <button
                    type="button"
                    onClick={() => handlePopoverMonthShift(1)}
                    className={`h-7 w-7 inline-flex items-center justify-center rounded-lg cursor-pointer ${
                      isDark ? 'hover:bg-slate-800 text-slate-300' : 'hover:bg-stone-100 text-stone-700'
                    }`}
                    aria-label="Próximo mês no calendário"
                  >
                    <ChevronRight size={15} />
                  </button>
                </div>

                <div className="grid grid-cols-7 gap-1 mb-1">
                  {WEEKDAY_INITIALS.map((label, idx) => (
                    <div
                      key={`${label}-${idx}`}
                      className={`text-center text-[10px] font-bold uppercase py-1 ${
                        isDark ? 'text-slate-400' : 'text-stone-400'
                      }`}
                    >
                      {label}
                    </div>
                  ))}
                </div>

                <div className="grid grid-cols-7 gap-1">
                  {calendarCells.map((cell) => {
                    const summary = monthDaysMap[cell.date];
                    const hasEntry = Boolean(
                      summary && (summary.hasContent || summary.checklistTotal > 0)
                    );
                    const allDone = Boolean(
                      summary &&
                        summary.checklistTotal > 0 &&
                        summary.checklistCompleted >= summary.checklistTotal
                    );
                    const isSelected = cell.date === selectedDate;
                    const isLeftSpread = cell.date === leftSpreadDate;
                    const isToday = cell.date === todayDate;

                    return (
                      <button
                        key={cell.date}
                        type="button"
                        onClick={() => {
                          onSelectDate(cell.date);
                          setIsCalendarOpen(false);
                        }}
                        title={
                          hasEntry
                            ? `${formatDiaryCompactDate(cell.date)}${
                                summary?.checklistTotal
                                  ? ` • ${summary.checklistCompleted}/${summary.checklistTotal} tarefas`
                                  : ' • Possui anotações'
                              }`
                            : formatDiaryCompactDate(cell.date)
                        }
                        className={`relative h-8 rounded-lg flex flex-col items-center justify-center text-xs transition-all cursor-pointer ${
                          isSelected
                            ? 'bg-amber-600 text-white font-bold shadow-sm'
                            : isLeftSpread
                              ? isDark
                                ? 'bg-amber-500/15 text-amber-200 border border-amber-500/30 font-semibold'
                                : 'bg-amber-100 text-amber-900 border border-amber-300 font-semibold'
                              : cell.inCurrentMonth
                                ? isDark
                                  ? 'text-slate-200 hover:bg-slate-800'
                                  : 'text-stone-800 hover:bg-stone-100'
                                : isDark
                                  ? 'text-slate-600 hover:bg-slate-800/50'
                                  : 'text-stone-400 hover:bg-stone-100/70'
                        } ${isToday && !isSelected ? 'ring-1 ring-sky-400/70' : ''}`}
                      >
                        <span className="leading-none">{cell.day}</span>
                        {hasEntry && (
                          <span
                            className={`mt-0.5 w-1.5 h-1.5 rounded-full ${
                              isSelected
                                ? 'bg-white'
                                : allDone
                                  ? 'bg-emerald-400'
                                  : 'bg-amber-400'
                            }`}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>

                <div
                  className={`mt-3 pt-2 border-t flex items-center justify-between text-[10px] ${
                    isDark ? 'border-slate-800 text-slate-400' : 'border-stone-200 text-stone-500'
                  }`}
                >
                  <span className="inline-flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                    Anotações
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                    Tarefas feitas
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Quick Jumps: Ontem / Hoje / +1 Dia */}
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => onSelectDate(yesterdayDate)}
              className={`h-9 px-2.5 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
                selectedDate === yesterdayDate
                  ? 'bg-amber-700 border-amber-600 text-white'
                  : surfaceBtnClass
              }`}
            >
              Ontem
            </button>
            <button
              type="button"
              onClick={() => onSelectDate(todayDate)}
              className={`h-9 px-2.5 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
                selectedDate === todayDate
                  ? 'bg-amber-700 border-amber-600 text-white'
                  : surfaceBtnClass
              }`}
            >
              Hoje
            </button>
            <button
              type="button"
              onClick={() => onSelectDate(nextSelectedDate)}
              className={`h-9 px-2.5 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${surfaceBtnClass}`}
              title="Avançar 1 dia"
            >
              +1 Dia
            </button>
          </div>

          {/* Handwriting & Ink Selector */}
          <div className="relative" ref={styleWrapRef}>
            <button
              type="button"
              onClick={() => {
                setIsStyleOpen((prev) => !prev);
                setIsCalendarOpen(false);
              }}
              aria-expanded={isStyleOpen}
              aria-label="Escolher caligrafia e cor de tinta"
              className={`h-9 px-2.5 inline-flex items-center gap-2 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${surfaceBtnClass}`}
            >
              <Feather size={14} className="text-amber-500 shrink-0" />
              <span className="hidden sm:inline max-w-[118px] truncate">{activeFontMeta.label}</span>
              <span
                className="w-3 h-3 rounded-full border border-white/40 shrink-0"
                style={{ backgroundColor: activeInkMeta.hex }}
                aria-hidden="true"
              />
            </button>

            {isStyleOpen && (
              <div
                role="dialog"
                aria-label="Caligrafia e Tinta"
                className={`absolute right-0 mt-2 z-50 w-64 rounded-2xl border p-3.5 shadow-2xl space-y-3 ${
                  isDark
                    ? 'bg-[#121826] border-slate-700 text-slate-100 shadow-black/60'
                    : 'bg-white border-stone-300 text-stone-900 shadow-stone-900/15'
                }`}
              >
                <div>
                  <div className={`text-[10px] font-bold uppercase tracking-wider mb-1.5 ${isDark ? 'text-slate-400' : 'text-stone-500'}`}>
                    Caligrafia
                  </div>
                  <div className="space-y-1">
                    {DIARY_FONT_OPTIONS.map((opt) => {
                      const active = fontStyle === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => onChangeFontStyle(opt.id)}
                          className={`w-full px-2.5 py-1.5 rounded-xl border text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                            active
                              ? isDark
                                ? 'bg-amber-500/15 border-amber-500/50 text-amber-200'
                                : 'bg-amber-50 border-amber-400 text-amber-950'
                              : isDark
                                ? 'border-transparent hover:bg-slate-800/80 text-slate-200'
                                : 'border-transparent hover:bg-stone-100 text-stone-800'
                          }`}
                        >
                          <span className={`${opt.previewClass} !leading-6`}>{opt.label}</span>
                          {active && <Check size={14} className="text-amber-500 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className={`pt-2.5 border-t ${isDark ? 'border-slate-800' : 'border-stone-200'}`}>
                  <div className={`text-[10px] font-bold uppercase tracking-wider mb-2 ${isDark ? 'text-slate-400' : 'text-stone-500'}`}>
                    Tinta da Caneta
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {DIARY_INK_OPTIONS.map((ink) => {
                      const active = inkColor === ink.id;
                      return (
                        <button
                          key={ink.id}
                          type="button"
                          onClick={() => onChangeInkColor(ink.id)}
                          className={`px-2 py-2 rounded-xl border flex flex-col items-center gap-1.5 text-[10px] font-semibold transition-all cursor-pointer ${
                            active
                              ? isDark
                                ? 'border-amber-400 bg-amber-500/10 text-amber-100'
                                : 'border-amber-600 bg-amber-50 text-stone-900'
                              : isDark
                                ? 'border-slate-700/80 hover:border-slate-600 text-slate-300'
                                : 'border-stone-200 hover:border-stone-300 text-stone-700'
                          }`}
                        >
                          <span
                            className="w-4 h-4 rounded-full border border-white/30 shadow-xs flex items-center justify-center"
                            style={{ backgroundColor: ink.hex }}
                          >
                            {active && <Check size={10} className="text-white" strokeWidth={3} />}
                          </span>
                          <span className="truncate w-full text-center">{ink.label.split(' ')[0]}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
