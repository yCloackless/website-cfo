import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  AppTheme,
  DiaryEntry,
  DiaryFontStyle,
  DiaryInkColor,
  DiaryMonthDaySummary,
} from '../types';
import {
  clearDiaryDraft,
  createChecklistItemId,
  createEmptyDiaryEntry,
  deleteDiaryEntry,
  fetchDiaryMonth,
  fetchDiarySpread,
  getTodayDiaryDate,
  hasDiaryEntryContent,
  isValidDiaryDate,
  mergeEntryWithDraft,
  readDiaryDraft,
  readDiaryPreferences,
  resolveDiaryUserKey,
  saveDiaryEntry,
  shiftDiaryDate,
  summarizeEntryForMonth,
  writeDiaryDraft,
  writeDiaryPreferences,
} from '../services/diaryService';
import { DiaryDateNavigator, DiarySyncStatus } from './diary/DiaryDateNavigator';
import { NotebookPage } from './diary/NotebookPage';

interface StudyDiaryTabProps {
  theme: AppTheme;
  userProfile?: { id?: string; username?: string } | null;
  showToast?: (text: string, type?: 'success' | 'info' | 'error') => void;
}

export const StudyDiaryTab: React.FC<StudyDiaryTabProps> = ({
  theme,
  userProfile,
  showToast,
}) => {
  const isDark = theme === 'dark';
  const userKey = useMemo(() => resolveDiaryUserKey(userProfile), [userProfile]);
  const todayDate = getTodayDiaryDate();

  const [selectedDate, setSelectedDate] = useState<string>(todayDate);
  const leftDate = useMemo(() => shiftDiaryDate(selectedDate, -1), [selectedDate]);

  const initialPrefs = useMemo(() => readDiaryPreferences(userKey), [userKey]);
  const [fontStyle, setFontStyle] = useState<DiaryFontStyle>(initialPrefs?.fontStyle ?? 'caveat');
  const [inkColor, setInkColor] = useState<DiaryInkColor>(initialPrefs?.inkColor ?? 'ink-blue');

  const [entriesByDate, setEntriesByDate] = useState<Record<string, DiaryEntry>>({});
  const entriesRef = useRef<Record<string, DiaryEntry>>({});

  const [monthDaysMap, setMonthDaysMap] = useState<Record<string, DiaryMonthDaySummary>>({});
  const loadedMonthsRef = useRef<Set<string>>(new Set());

  const [syncStatus, setSyncStatus] = useState<DiarySyncStatus>('saved');
  const [dirtyDates, setDirtyDates] = useState<Set<string>>(new Set());
  const dirtyDatesRef = useRef<Set<string>>(new Set());
  const debounceTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const editSeqRef = useRef<Record<string, number>>({});
  const userCustomizedStyleRef = useRef(false);

  const [isSpreadLoading, setIsSpreadLoading] = useState(false);
  const [flipAnim, setFlipAnim] = useState<{ key: number; direction: 'next' | 'prev' } | null>(null);
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const setEntryState = useCallback((dateStr: string, entry: DiaryEntry) => {
    entriesRef.current = { ...entriesRef.current, [dateStr]: entry };
    setEntriesByDate((prev) => ({ ...prev, [dateStr]: entry }));
  }, []);

  const syncDirtySet = useCallback((updater: (draftSet: Set<string>) => void) => {
    const next = new Set(dirtyDatesRef.current);
    updater(next);
    dirtyDatesRef.current = next;
    setDirtyDates(next);
  }, []);

  const persistDateEntry = useCallback(
    async (dateStr: string) => {
      const entry = entriesRef.current[dateStr];
      if (!entry) return;
      const seqAtStart = editSeqRef.current[dateStr] ?? 0;

      setSyncStatus('saving');
      try {
        const saved = await saveDiaryEntry(dateStr, {
          title: entry.title,
          content: entry.content,
          checklist: entry.checklist,
          fontStyle: entry.fontStyle,
          inkColor: entry.inkColor,
        });

        // If user edited again while this request was in flight, keep newer local state
        const currentSeq = editSeqRef.current[dateStr] ?? 0;
        if (currentSeq !== seqAtStart) {
          return;
        }

        clearDiaryDraft(userKey, dateStr);
        syncDirtySet((s) => s.delete(dateStr));

        setEntryState(dateStr, saved);
        setMonthDaysMap((prev) => ({
          ...prev,
          [dateStr]: summarizeEntryForMonth(saved),
        }));

        setSyncStatus(dirtyDatesRef.current.size > 0 ? 'saving' : 'saved');
      } catch {
        writeDiaryDraft(userKey, dateStr, entriesRef.current[dateStr] || entry, true);
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        setSyncStatus(offline ? 'offline-draft' : 'error');
      }
    },
    [setEntryState, syncDirtySet, userKey]
  );

  const scheduleSave = useCallback(
    (dateStr: string, updatedEntry: DiaryEntry) => {
      setEntryState(dateStr, updatedEntry);
      writeDiaryDraft(userKey, dateStr, updatedEntry, true);

      setMonthDaysMap((prev) => ({
        ...prev,
        [dateStr]: summarizeEntryForMonth(updatedEntry),
      }));

      editSeqRef.current[dateStr] = (editSeqRef.current[dateStr] ?? 0) + 1;
      syncDirtySet((s) => s.add(dateStr));
      setSyncStatus('saving');

      const existingTimer = debounceTimersRef.current.get(dateStr);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }
      const timer = setTimeout(() => {
        debounceTimersRef.current.delete(dateStr);
        void persistDateEntry(dateStr);
      }, 700);
      debounceTimersRef.current.set(dateStr, timer);
    },
    [persistDateEntry, setEntryState, syncDirtySet, userKey]
  );

  const flushPendingSaves = useCallback(() => {
    for (const [, timer] of debounceTimersRef.current.entries()) {
      clearTimeout(timer);
    }
    debounceTimersRef.current.clear();

    const pendingDates = Array.from(dirtyDatesRef.current);
    for (const dateStr of pendingDates) {
      void persistDateEntry(dateStr);
    }
  }, [persistDateEntry]);

  const loadMonthSummary = useCallback(async (yearMonth: string, force = false) => {
    if (!force && loadedMonthsRef.current.has(yearMonth)) return;
    loadedMonthsRef.current.add(yearMonth);
    try {
      const res = await fetchDiaryMonth(yearMonth);
      setMonthDaysMap((prev) => {
        const next = { ...prev };
        // Clear stale entries in this month if refreshing
        for (const key of Object.keys(next)) {
          if (key.startsWith(`${yearMonth}-`) && !dirtyDatesRef.current.has(key)) {
            delete next[key];
          }
        }
        for (const day of res.days) {
          if (!dirtyDatesRef.current.has(day.date)) {
            next[day.date] = day;
          }
        }
        return next;
      });
    } catch {
      loadedMonthsRef.current.delete(yearMonth);
    }
  }, []);

  // Fetch spread whenever selectedDate changes
  useEffect(() => {
    let cancelled = false;
    const hasBothLocal =
      Boolean(entriesRef.current[leftDate]) && Boolean(entriesRef.current[selectedDate]);

    if (!hasBothLocal) {
      setIsSpreadLoading(true);
    }

    const leftMonth = leftDate.slice(0, 7);
    const rightMonth = selectedDate.slice(0, 7);
    void loadMonthSummary(rightMonth);
    if (leftMonth !== rightMonth) {
      void loadMonthSummary(leftMonth);
    }

    fetchDiarySpread(selectedDate)
      .then((res) => {
        if (cancelled) return;

        if (!userCustomizedStyleRef.current && !readDiaryPreferences(userKey)) {
          setFontStyle(res.preferences.fontStyle);
          setInkColor(res.preferences.inkColor);
        }

        const applyEntry = (dateKey: string, serverEntry: DiaryEntry) => {
          // Do not clobber live unsaved edits in memory
          if (dirtyDatesRef.current.has(dateKey) && entriesRef.current[dateKey]) {
            return;
          }
          const draft = readDiaryDraft(userKey, dateKey);
          const merged = mergeEntryWithDraft(serverEntry, draft);
          setEntryState(dateKey, merged.entry);
          if (merged.hasPendingDraft) {
            syncDirtySet((s) => s.add(dateKey));
            void persistDateEntry(dateKey);
          } else {
            clearDiaryDraft(userKey, dateKey);
          }
        };

        applyEntry(res.leftDate, res.leftEntry);
        applyEntry(res.rightDate, res.rightEntry);
        setIsSpreadLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        // Fallback cleanly to local drafts if offline
        for (const dateKey of [leftDate, selectedDate]) {
          if (!entriesRef.current[dateKey]) {
            const draft = readDiaryDraft(userKey, dateKey);
            setEntryState(
              dateKey,
              draft?.entry ?? createEmptyDiaryEntry(dateKey, { fontStyle, inkColor })
            );
          }
        }
        setIsSpreadLoading(false);
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        setSyncStatus(offline ? 'offline-draft' : 'error');
      });

    return () => {
      cancelled = true;
    };
  }, [
    fontStyle,
    inkColor,
    leftDate,
    loadMonthSummary,
    persistDateEntry,
    selectedDate,
    setEntryState,
    syncDirtySet,
    userKey,
  ]);

  // Flush on unmount, page hide, and reconnect
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingSaves();
      }
    };
    const handleBeforeUnload = () => {
      flushPendingSaves();
    };
    const handleOnline = () => {
      flushPendingSaves();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('online', handleOnline);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('online', handleOnline);
      flushPendingSaves();
    };
  }, [flushPendingSaves]);

  const navigateToDate = useCallback(
    (targetDate: string, flipDirection?: 'next' | 'prev') => {
      if (!isValidDiaryDate(targetDate) || targetDate === selectedDate) return;
      flushPendingSaves();
      if (flipDirection && !reducedMotion) {
        setFlipAnim({ key: Date.now(), direction: flipDirection });
      }
      setSelectedDate(targetDate);
    },
    [flushPendingSaves, reducedMotion, selectedDate]
  );

  // Keyboard Alt+ArrowLeft / Alt+ArrowRight to turn pages safely without interfering with typing
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        navigateToDate(shiftDiaryDate(selectedDate, -1), 'prev');
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        navigateToDate(shiftDiaryDate(selectedDate, 1), 'next');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [navigateToDate, selectedDate]);

  const getMutableEntry = useCallback(
    (dateStr: string): DiaryEntry => {
      return (
        entriesRef.current[dateStr] ??
        createEmptyDiaryEntry(dateStr, { fontStyle, inkColor })
      );
    },
    [fontStyle, inkColor]
  );

  const handleChangeTitle = useCallback(
    (dateStr: string, title: string) => {
      const current = getMutableEntry(dateStr);
      scheduleSave(dateStr, {
        ...current,
        title,
        fontStyle,
        inkColor,
      });
    },
    [fontStyle, getMutableEntry, inkColor, scheduleSave]
  );

  const handleChangeContent = useCallback(
    (dateStr: string, content: string) => {
      const current = getMutableEntry(dateStr);
      scheduleSave(dateStr, {
        ...current,
        content,
        fontStyle,
        inkColor,
      });
    },
    [fontStyle, getMutableEntry, inkColor, scheduleSave]
  );

  const handleToggleChecklistItem = useCallback(
    (dateStr: string, itemId: string) => {
      const current = getMutableEntry(dateStr);
      const nextChecklist = current.checklist.map((item) =>
        item.id === itemId ? { ...item, completed: !item.completed } : item
      );
      scheduleSave(dateStr, {
        ...current,
        checklist: nextChecklist,
        fontStyle,
        inkColor,
      });
    },
    [fontStyle, getMutableEntry, inkColor, scheduleSave]
  );

  const handleAddChecklistItem = useCallback(
    (dateStr: string, text: string) => {
      const current = getMutableEntry(dateStr);
      const nextChecklist = [
        ...current.checklist,
        { id: createChecklistItemId(), text, completed: false },
      ];
      scheduleSave(dateStr, {
        ...current,
        checklist: nextChecklist,
        fontStyle,
        inkColor,
      });
    },
    [fontStyle, getMutableEntry, inkColor, scheduleSave]
  );

  const handleUpdateChecklistItemText = useCallback(
    (dateStr: string, itemId: string, text: string) => {
      const current = getMutableEntry(dateStr);
      const nextChecklist = current.checklist.map((item) =>
        item.id === itemId ? { ...item, text } : item
      );
      scheduleSave(dateStr, {
        ...current,
        checklist: nextChecklist,
        fontStyle,
        inkColor,
      });
    },
    [fontStyle, getMutableEntry, inkColor, scheduleSave]
  );

  const handleDeleteChecklistItem = useCallback(
    (dateStr: string, itemId: string) => {
      const current = getMutableEntry(dateStr);
      const nextChecklist = current.checklist.filter((item) => item.id !== itemId);
      scheduleSave(dateStr, {
        ...current,
        checklist: nextChecklist,
        fontStyle,
        inkColor,
      });
    },
    [fontStyle, getMutableEntry, inkColor, scheduleSave]
  );

  const handleClearPage = useCallback(
    async (dateStr: string) => {
      const timer = debounceTimersRef.current.get(dateStr);
      if (timer) {
        clearTimeout(timer);
        debounceTimersRef.current.delete(dateStr);
      }
      editSeqRef.current[dateStr] = (editSeqRef.current[dateStr] ?? 0) + 1;
      syncDirtySet((s) => s.delete(dateStr));
      clearDiaryDraft(userKey, dateStr);

      const empty = createEmptyDiaryEntry(dateStr, { fontStyle, inkColor });
      setEntryState(dateStr, empty);
      setMonthDaysMap((prev) => ({
        ...prev,
        [dateStr]: summarizeEntryForMonth(empty),
      }));

      try {
        await deleteDiaryEntry(dateStr);
        setSyncStatus('saved');
        showToast?.('Folha do diário limpa com sucesso.', 'info');
      } catch {
        setSyncStatus('error');
        showToast?.('Não foi possível limpar a folha no servidor.', 'error');
      }
    },
    [fontStyle, inkColor, setEntryState, showToast, syncDirtySet, userKey]
  );

  const applyStylePreferences = useCallback(
    (nextFont: DiaryFontStyle, nextInk: DiaryInkColor) => {
      userCustomizedStyleRef.current = true;
      setFontStyle(nextFont);
      setInkColor(nextInk);
      writeDiaryPreferences(userKey, { fontStyle: nextFont, inkColor: nextInk });

      for (const dateKey of [leftDate, selectedDate]) {
        const entry = entriesRef.current[dateKey];
        if (entry && (hasDiaryEntryContent(entry) || dirtyDatesRef.current.has(dateKey))) {
          scheduleSave(dateKey, { ...entry, fontStyle: nextFont, inkColor: nextInk });
        }
      }
    },
    [leftDate, scheduleSave, selectedDate, userKey]
  );

  const leftEntry = entriesByDate[leftDate] ?? createEmptyDiaryEntry(leftDate, { fontStyle, inkColor });
  const rightEntry = entriesByDate[selectedDate] ?? createEmptyDiaryEntry(selectedDate, { fontStyle, inkColor });

  return (
    <section
      aria-label="Diário de Estudos"
      className={`rounded-3xl p-3 sm:p-5 lg:p-6 transition-colors ${
        isDark ? 'diary-desk-dark' : 'diary-desk-light'
      }`}
    >
      <div className="max-w-[1260px] mx-auto space-y-4 sm:space-y-5">
        {/* Top Compact Date, Mini Calendar & Style Navigator */}
        <DiaryDateNavigator
          theme={theme}
          selectedDate={selectedDate}
          todayDate={todayDate}
          fontStyle={fontStyle}
          inkColor={inkColor}
          syncStatus={syncStatus}
          monthDaysMap={monthDaysMap}
          onSelectDate={(d) => {
            const dir = d > selectedDate ? 'next' : d < selectedDate ? 'prev' : undefined;
            navigateToDate(d, dir);
          }}
          onBrowseMonth={(ym) => void loadMonthSummary(ym)}
          onChangeFontStyle={(nextFont) => applyStylePreferences(nextFont, inkColor)}
          onChangeInkColor={(nextInk) => applyStylePreferences(fontStyle, nextInk)}
        />

        {/* Physical Leather-Bound Open Notebook */}
        <div className="diary-leather-cover p-2 sm:p-3.5 lg:p-4">
          <div className="diary-leather-stitch p-1 sm:p-2 relative">
            {/* Desktop Bookmark Ribbon hanging from top center spine */}
            <div
              aria-hidden="true"
              className="hidden lg:block diary-bookmark-ribbon w-5 h-16 absolute -top-1 left-1/2 -translate-x-1/2 z-30 pointer-events-none"
            />

            {/* DESKTOP TWO-PAGE SPREAD (lg+) */}
            <div className="hidden lg:flex items-stretch relative diary-flip-perspective">
              {/* Stacked paper edges on outer left */}
              <div
                aria-hidden="true"
                className="diary-page-stack-left w-2.5 rounded-l-[10px] my-1 shrink-0"
              />

              {/* Open Spread Grid */}
              <div className="flex-1 grid grid-cols-2 relative">
                <NotebookPage
                  side="left"
                  dateStr={leftDate}
                  entry={leftEntry}
                  fontStyle={fontStyle}
                  inkColor={inkColor}
                  isToday={leftDate === todayDate}
                  isDirty={dirtyDates.has(leftDate)}
                  isLoading={isSpreadLoading && !entriesByDate[leftDate]}
                  onChangeTitle={handleChangeTitle}
                  onChangeContent={handleChangeContent}
                  onToggleChecklistItem={handleToggleChecklistItem}
                  onAddChecklistItem={handleAddChecklistItem}
                  onUpdateChecklistItemText={handleUpdateChecklistItemText}
                  onDeleteChecklistItem={handleDeleteChecklistItem}
                  onClearPage={handleClearPage}
                  onLeftEdgeFlip={() => navigateToDate(shiftDiaryDate(selectedDate, -1), 'prev')}
                  leftEdgeLabel="Virar para o dia anterior"
                />

                {/* Center Binding Spine Crease */}
                <div
                  aria-hidden="true"
                  className="diary-spine-bridge pointer-events-none absolute top-0 bottom-0 left-1/2 -translate-x-1/2 w-5 z-20"
                />

                <NotebookPage
                  side="right"
                  dateStr={selectedDate}
                  entry={rightEntry}
                  fontStyle={fontStyle}
                  inkColor={inkColor}
                  isToday={selectedDate === todayDate}
                  isDirty={dirtyDates.has(selectedDate)}
                  isLoading={isSpreadLoading && !entriesByDate[selectedDate]}
                  onChangeTitle={handleChangeTitle}
                  onChangeContent={handleChangeContent}
                  onToggleChecklistItem={handleToggleChecklistItem}
                  onAddChecklistItem={handleAddChecklistItem}
                  onUpdateChecklistItemText={handleUpdateChecklistItemText}
                  onDeleteChecklistItem={handleDeleteChecklistItem}
                  onClearPage={handleClearPage}
                  onRightEdgeFlip={() => navigateToDate(shiftDiaryDate(selectedDate, 1), 'next')}
                  rightEdgeLabel="Virar para o próximo dia"
                />

                {/* 3D Page-Turn Sheet Overlay */}
                <AnimatePresence>
                  {flipAnim && (
                    <motion.div
                      key={flipAnim.key}
                      aria-hidden="true"
                      initial={{
                        rotateY: 0,
                        opacity: 0.96,
                      }}
                      animate={{
                        rotateY: flipAnim.direction === 'next' ? -178 : 178,
                        opacity: 0,
                      }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.44, ease: [0.32, 0.72, 0, 1] }}
                      onAnimationComplete={() => setFlipAnim(null)}
                      style={{
                        transformOrigin: flipAnim.direction === 'next' ? 'left center' : 'right center',
                      }}
                      className={`diary-flip-sheet pointer-events-none absolute top-0 bottom-0 w-1/2 z-30 diary-paper shadow-2xl ${
                        flipAnim.direction === 'next'
                          ? 'left-1/2 rounded-r-[10px] diary-paper-right-shadow'
                          : 'left-0 rounded-l-[10px] diary-paper-left-shadow'
                      }`}
                    />
                  )}
                </AnimatePresence>
              </div>

              {/* Stacked paper edges on outer right */}
              <div
                aria-hidden="true"
                className="diary-page-stack-right w-2.5 rounded-r-[10px] my-1 shrink-0"
              />
            </div>

            {/* MOBILE / TABLET SINGLE PAGE (< lg) */}
            <div className="lg:hidden relative diary-flip-perspective">
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={selectedDate}
                  initial={
                    reducedMotion
                      ? { opacity: 0.85 }
                      : {
                          opacity: 0.65,
                          rotateY: flipAnim?.direction === 'prev' ? -14 : 14,
                        }
                  }
                  animate={{ opacity: 1, rotateY: 0 }}
                  exit={{ opacity: 0.7 }}
                  transition={{ duration: reducedMotion ? 0.12 : 0.28, ease: 'easeOut' }}
                  onAnimationComplete={() => setFlipAnim(null)}
                  className="diary-flip-sheet"
                >
                  <NotebookPage
                    side="single"
                    dateStr={selectedDate}
                    entry={rightEntry}
                    fontStyle={fontStyle}
                    inkColor={inkColor}
                    isToday={selectedDate === todayDate}
                    isDirty={dirtyDates.has(selectedDate)}
                    isLoading={isSpreadLoading && !entriesByDate[selectedDate]}
                    onChangeTitle={handleChangeTitle}
                    onChangeContent={handleChangeContent}
                    onToggleChecklistItem={handleToggleChecklistItem}
                    onAddChecklistItem={handleAddChecklistItem}
                    onUpdateChecklistItemText={handleUpdateChecklistItemText}
                    onDeleteChecklistItem={handleDeleteChecklistItem}
                    onClearPage={handleClearPage}
                    onLeftEdgeFlip={() => navigateToDate(shiftDiaryDate(selectedDate, -1), 'prev')}
                    onRightEdgeFlip={() => navigateToDate(shiftDiaryDate(selectedDate, 1), 'next')}
                    leftEdgeLabel="Folha anterior"
                    rightEdgeLabel="Próxima folha"
                  />
                </motion.div>
              </AnimatePresence>

              {/* Mobile Explicit Page Flip Bar */}
              <div className="mt-2.5 flex items-center justify-between gap-2 px-1">
                <button
                  type="button"
                  onClick={() => navigateToDate(shiftDiaryDate(selectedDate, -1), 'prev')}
                  className="flex-1 h-10 rounded-xl bg-amber-950/60 border border-amber-700/40 text-amber-100 text-xs font-semibold inline-flex items-center justify-center gap-1.5 active:scale-98 cursor-pointer"
                >
                  <ChevronLeft size={15} />
                  <span>Dia anterior</span>
                </button>
                <button
                  type="button"
                  onClick={() => navigateToDate(shiftDiaryDate(selectedDate, 1), 'next')}
                  className="flex-1 h-10 rounded-xl bg-amber-950/60 border border-amber-700/40 text-amber-100 text-xs font-semibold inline-flex items-center justify-center gap-1.5 active:scale-98 cursor-pointer"
                >
                  <span>Próximo dia</span>
                  <ChevronRight size={15} />
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Subtle Footer Hint */}
        <p
          className={`text-center text-[11px] ${
            isDark ? 'text-slate-400' : 'text-stone-600'
          }`}
        >
          Dica: passe o mouse nos cantos inferiores esquerdo ou direito da folha para dobrar e virar a página (ou use <kbd className="px-1.5 py-0.5 rounded border border-current/25 text-[10px]">Alt</kbd> + <kbd className="px-1.5 py-0.5 rounded border border-current/25 text-[10px]">←</kbd>/<kbd className="px-1.5 py-0.5 rounded border border-current/25 text-[10px]">→</kbd>).
        </p>
      </div>
    </section>
  );
};
