/**
 * CFO CBMERJ — Background Service Worker (Manifest V3)
 * Mantém o cronômetro ativo em segundo plano e orquestra a sincronização com a plataforma.
 */

const ALLOWED_SERVER_ORIGINS = new Set([
  'https://cfo-oficial-agorasim.onrender.com',
]);

function normalizeAllowedServerUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (ALLOWED_SERVER_ORIGINS.has(parsed.origin)) return parsed.origin;
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

const ALLOWED_TAB_URL_PATTERNS = [
  'https://cfo-oficial-agorasim.onrender.com/*',
  'http://localhost/*',
  'https://localhost/*',
  'http://127.0.0.1/*',
  'https://127.0.0.1/*',
];

// Chaves no chrome.storage.local
const STORAGE_KEYS = {
  TIMER: 'cfo_ext_timer',
  SETTINGS: 'cfo_ext_settings',
  LEVELING: 'cfo_ext_leveling',
  SERVER_OFFSET: 'cfo_ext_server_offset',
};

let serverOffset = 0;
let timerRevision = 0;
let lastResetTime = 0;
let webTimerUpdateRevision = 0;
let commandRevision = 0;
let pendingTimerWrites = 0;
let timerWrites = Promise.resolve();

// Start/pause/reset chegam ao servidor na mesma ordem dos cliques.
function writeTimer(url, options, retryTransientFailure = false) {
  pendingTimerWrites += 1;
  const request = timerWrites.then(async () => {
    for (let attempt = 0; ; attempt += 1) {
      let response;
      try {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timeoutId = controller ? setTimeout(() => controller.abort(), 6000) : null;
        try {
          response = await fetch(url, {
            ...options,
            redirect: 'error',
            cache: 'no-store',
            credentials: 'omit',
            signal: controller?.signal,
          });
        } finally {
          if (timeoutId) clearTimeout(timeoutId);
        }
      } catch (error) {
        if (!retryTransientFailure || attempt > 0) throw error;
        continue;
      }
      if (response.ok) return response.json();
      if (!retryTransientFailure || attempt > 0 || response.status < 500) {
        throw new Error('Falha ao sincronizar cronômetro');
      }
    }
  });
  timerWrites = request.catch(() => {});
  return request.finally(() => { pendingTimerWrites -= 1; });
}
chrome.storage.local.get([STORAGE_KEYS.SERVER_OFFSET], (result) => {
  if (typeof result[STORAGE_KEYS.SERVER_OFFSET] === 'number') {
    serverOffset = result[STORAGE_KEYS.SERVER_OFFSET];
  }
});

function getServerNow() {
  return Date.now() + (Number(serverOffset) || 0);
}

// Inicialização
chrome.runtime.onInstalled.addListener(() => {
  console.log('[CFO CBMERJ Extension] Instalada e pronta.');
  chrome.storage.local.get([STORAGE_KEYS.TIMER, STORAGE_KEYS.SETTINGS], (result) => {
    if (!result[STORAGE_KEYS.TIMER]) {
      chrome.storage.local.set({
        [STORAGE_KEYS.TIMER]: {
          status: 'STOPPED',
          accumulatedMs: 0,
          startTime: null,
          restAccumulatedMs: 0,
          restStartTime: null,
          subjectId: 'geral',
          subjectName: 'Estudo Geral',
        },
      });
    }
    if (!result[STORAGE_KEYS.SETTINGS]) {
      chrome.storage.local.set({
        [STORAGE_KEYS.SETTINGS]: {
          serverUrl: 'https://cfo-oficial-agorasim.onrender.com',
          token: '',
        },
      });
    }
  });
});

// Formata tempo compacto para o badge do ícone do navegador (máx 4 caracteres)
function formatBadgeTime(ms) {
  const safeMs = typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : 0;
  const totalSecs = Math.floor(safeMs / 1000);
  const mins = Math.floor(totalSecs / 60);
  const hrs = Math.floor(mins / 60);

  if (hrs > 0) {
    return `${hrs}h`;
  }
  if (mins > 0) {
    return `${mins}m`;
  }
  return `${totalSecs}s`;
}

// Atualiza o badge do ícone do navegador com contagem em tempo real fora da extensão
function updateBadge(timerOrStatus) {
  chrome.storage.local.get([STORAGE_KEYS.TIMER, STORAGE_KEYS.SERVER_OFFSET], (res) => {
    if (typeof res[STORAGE_KEYS.SERVER_OFFSET] === 'number') {
      serverOffset = res[STORAGE_KEYS.SERVER_OFFSET];
    }
    let timer = res[STORAGE_KEYS.TIMER];
    if (typeof timerOrStatus === 'object' && timerOrStatus !== null) {
      timer = timerOrStatus;
    }

    if (!timer || timer.status === 'STOPPED') {
      chrome.action.setBadgeText({ text: '' });
      chrome.action.setTitle({ title: 'CFO CBMERJ — Painel Tático' });
      return;
    }

    const now = getServerNow();

    if (timer.status === 'RUNNING') {
      const acc = Number(timer.accumulatedMs ?? timer.accumulatedTime) || 0;
      const elapsed = acc + (timer.startTime ? Math.max(0, now - timer.startTime) : 0);
      const text = formatBadgeTime(elapsed);
      chrome.action.setBadgeText({ text });
      chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
      chrome.action.setTitle({
        title: `CFO CBMERJ: Em foco (${text}) — ${timer.subjectName || 'Estudos'}`,
      });
    } else if (timer.status === 'PAUSED') {
      const prevRest = Number(timer.restAccumulatedMs) || 0;
      const restStart = timer.restStartTime || now;
      const restElapsed = prevRest + Math.max(0, now - restStart);
      const text = formatBadgeTime(restElapsed);
      chrome.action.setBadgeText({ text });

      const tenMinMs = 10 * 60 * 1000;
      const twentyMinMs = 20 * 60 * 1000;
      if (restElapsed >= twentyMinMs) {
        chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
        chrome.action.setTitle({ title: `CFO CBMERJ: Descanso excessivo (${text}) — Retome o foco!` });
      } else if (restElapsed >= tenMinMs) {
        chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
        chrome.action.setTitle({ title: `CFO CBMERJ: Limite operacional (${text})` });
      } else {
        chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
        chrome.action.setTitle({ title: `CFO CBMERJ: Em descanso (${text})` });
      }
    }
  });
}

let activeTicker = null;
function ensureTicker(status) {
  if (status === 'RUNNING' || status === 'PAUSED') {
    if (!activeTicker) {
      activeTicker = setInterval(() => updateBadge(), 1000);
    }
  } else {
    if (activeTicker) {
      clearInterval(activeTicker);
      activeTicker = null;
    }
  }
}

// Alarme para manter o badge atualizado caso o service worker seja suspenso e reativado
function setupAlarms() {
  chrome.alarms.get('cfo_timer_tick', (existing) => {
    if (!existing) {
      chrome.alarms.create('cfo_timer_tick', { periodInMinutes: 1 });
    }
  });
}
setupAlarms();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'cfo_timer_tick') {
    updateBadge();
  }
});

chrome.runtime.onStartup.addListener(() => {
  setupAlarms();
  updateBadge();
});

// Web bridge - Conexões persistentes em tempo real via content.js
const webBridgePorts = new Set();

function broadcastToWeb(timerState) {
  if (!timerState) return;
  timerState = { ...timerState, serverOffset };

  // Envia por um único canal; enviar também por tabs.sendMessage duplicava cada atualização.
  if (webBridgePorts.size > 0) {
    let delivered = false;
    for (const port of webBridgePorts) {
      try {
        port.postMessage({
          type: 'EXTENSION_TIMER_SYNC',
          payload: timerState,
        });
        delivered = true;
      } catch {
        webBridgePorts.delete(port);
      }
    }
    if (delivered) return;
  }

  if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.query) {
    try {
      chrome.tabs.query({ url: ALLOWED_TAB_URL_PATTERNS }, (tabs) => {
        if (chrome.runtime.lastError || !tabs) return;
        for (const tab of tabs) {
          if (!tab.id || (tab.url && !normalizeAllowedServerUrl(tab.url))) continue;
          try {
            chrome.tabs.sendMessage(
              tab.id,
              {
                type: 'EXTENSION_TIMER_SYNC',
                payload: timerState,
              },
              () => {
                if (chrome.runtime.lastError) {
                  // Contingência: se a aba perdeu a conexão com o content script (ex.: recarregamento da extensão),
                  // injeta e dispara diretamente via chrome.scripting no DOM da aba!
                  if (chrome.scripting && chrome.scripting.executeScript) {
                    chrome.scripting.executeScript({
                      target: { tabId: tab.id },
                      func: (payload) => {
                        try {
                          document.dispatchEvent(new CustomEvent('cfo-timer-ext-event', {
                            detail: { source: 'cfo-extension', type: 'TIMER_SYNC_FROM_EXTENSION', payload }
                          }));
                        } catch {}
                      },
                      args: [timerState],
                    }).catch(() => {});
                  }
                }
              }
            );
          } catch {
            /* ignore */
          }
        }
      });
    } catch {
      /* ignore */
    }
  }
}

function applyWebTimerUpdate(web) {
  if (!web) return;
  const updateRevision = ++webTimerUpdateRevision;

  chrome.storage.local.get([STORAGE_KEYS.TIMER], (res) => {
    if (updateRevision !== webTimerUpdateRevision) return;
    const prev = res[STORAGE_KEYS.TIMER] || {};

    // Uma resposta RUNNING iniciada antes da pausa não pode reativar o timer.
    const webStartTime = Number(web.startTime);
    const pauseTime = Number(prev.restStartTime);
    if (
      prev.status === 'PAUSED' &&
      web.status === 'RUNNING' &&
      Number.isFinite(webStartTime) &&
      Number.isFinite(pauseTime) &&
      webStartTime <= pauseTime
    ) {
      return;
    }

    // Uma resposta PAUSED iniciada antes ou durante o foco não pode reverter o timer.
    const webRestTime = Number(web.restStartTime);
    const studyStartTime = Number(prev.startTime);
    if (
      prev.status === 'RUNNING' &&
      web.status === 'PAUSED' &&
      Number.isFinite(webRestTime) &&
      Number.isFinite(studyStartTime) &&
      webRestTime <= studyStartTime
    ) {
      return;
    }

    // Se o timer local estiver STOPPED (resetado), nenhuma atualização da web com RUNNING ou PAUSED
    // cujo startTime ou restStartTime seja anterior ou igual ao reset pode reativar o timer!
    if (
      prev.status === 'STOPPED' &&
      web.status !== 'STOPPED'
    ) {
      const webActionTime = Number(web.status === 'RUNNING' ? web.startTime : web.restStartTime);
      const resetTime = Number(prev.resetAt || lastResetTime || 0);
      if (Number.isFinite(webActionTime) && Number.isFinite(resetTime) && webActionTime <= resetTime) {
        return;
      }
      if (Date.now() - (lastResetTime || 0) < 5000) {
        return;
      }
    }

    if (web.status === 'STOPPED') {
      lastResetTime = typeof web.resetAt === 'number' ? web.resetAt : Date.now();
      const resetTimer = {
        serverOffset,
        status: 'STOPPED',
        accumulatedMs: 0,
        accumulatedTime: 0,
        startTime: null,
        restAccumulatedMs: 0,
        restStartTime: null,
        subjectId: web.subjectId || prev.subjectId || 'geral',
        subjectName: web.subjectName || prev.subjectName || 'Estudo Geral',
        resetAt: lastResetTime,
        lastAction: 'reset',
      };
      chrome.storage.local.set({ [STORAGE_KEYS.TIMER]: resetTimer }, () => {
        updateBadge(resetTimer);
        ensureTicker('STOPPED');
      });
      return;
    }

    if (Number.isFinite(web.serverOffset) || typeof web.serverTime === 'number') {
      serverOffset = Number.isFinite(web.serverOffset) ? web.serverOffset : web.serverTime - Date.now();
      chrome.storage.local.set({ [STORAGE_KEYS.SERVER_OFFSET]: serverOffset });
    }

    const pauseDelta = web.status === 'PAUSED' && prev.status === 'RUNNING' && prev.startTime
      ? Math.max(0, (web.restStartTime || getServerNow()) - prev.startTime) : 0;
    const nextAcc = typeof web.accumulatedTime === 'number'
      ? web.accumulatedTime
      : (typeof web.accumulatedMs === 'number' ? web.accumulatedMs : (Number(prev.accumulatedMs ?? prev.accumulatedTime) || 0) + pauseDelta);
    const nextRestAcc = typeof web.restAccumulatedMs === 'number'
      ? web.restAccumulatedMs
      : (typeof web.totalRestMs === 'number' ? web.totalRestMs : prev.restAccumulatedMs || 0);

    const updatedTimer = {
      serverOffset,
      sourceClientId: web.sourceClientId,
      status: web.status || prev.status || 'STOPPED',
      accumulatedMs: nextAcc,
      accumulatedTime: nextAcc,
      startTime: web.startTime !== undefined ? web.startTime : (web.status === 'RUNNING' ? getServerNow() : null),
      restAccumulatedMs: nextRestAcc,
      restStartTime: web.restStartTime !== undefined ? web.restStartTime : (web.status === 'PAUSED' ? getServerNow() : null),
      subjectId: web.activeSubjectId || web.subjectId || prev.subjectId || 'geral',
      subjectName: web.activeSubjectName || web.subjectName || prev.subjectName || 'Estudo Geral',
    };

    chrome.storage.local.set({ [STORAGE_KEYS.TIMER]: updatedTimer }, () => {
      updateBadge(updatedTimer);
      ensureTicker(updatedTimer.status);
    });
  });
}

function applyAuthSessionUpdate(payload) {
  const rawToken = payload?.token;
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  const serverUrl = payload?.serverUrl;
  if (token && token !== 'cookie' && !/[\s\r\n\0]/.test(token)) {
    const validatedUrl = normalizeAllowedServerUrl(serverUrl);
    chrome.storage.local.get([STORAGE_KEYS.SETTINGS], (res) => {
      const prevSettings = res[STORAGE_KEYS.SETTINGS] || {};
      const fallbackUrl = normalizeAllowedServerUrl(prevSettings.serverUrl) || 'https://cfo-oficial-agorasim.onrender.com';
      const targetServerUrl = validatedUrl || fallbackUrl;
      if (prevSettings.token === token && prevSettings.serverUrl === targetServerUrl) {
        return; // Token e servidor já atualizados e sincronizados
      }
      const newSettings = {
        ...prevSettings,
        token: token,
        serverUrl: targetServerUrl,
      };
      chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: newSettings }, () => {
        pollServerStatus();
      });
    });
  }
}

function clearAuthSession(payload) {
  const origin = normalizeAllowedServerUrl(payload?.serverUrl);
  chrome.storage.local.get([STORAGE_KEYS.SETTINGS], (res) => {
    const prevSettings = res[STORAGE_KEYS.SETTINGS] || {};
    const prevOrigin = normalizeAllowedServerUrl(prevSettings.serverUrl);
    if (origin && prevOrigin && origin !== prevOrigin) return;
    if (!prevSettings.token) return;
    chrome.storage.local.set({
      [STORAGE_KEYS.SETTINGS]: {
        ...prevSettings,
        token: '',
      },
    });
  });
}

let isPolling = false;
function isTrustedExtensionSender(sender) {
  if (!sender) return false;
  const hasRuntimeId = typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.id === 'string';
  if (hasRuntimeId && sender.id && sender.id !== chrome.runtime.id) return false;
  if (typeof sender.id === 'string' && hasRuntimeId && sender.id === chrome.runtime.id && !sender.tab) {
    return true;
  }
  const url = sender.url || sender.tab?.url || '';
  return Boolean(normalizeAllowedServerUrl(url));
}

function isTrustedRuntimeCaller(sender) {
  const hasRuntimeId = typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.id === 'string';
  if (!hasRuntimeId) return true;
  return isTrustedExtensionSender(sender);
}

function pollServerStatus() {
  if (isPolling || pendingTimerWrites) return;
  chrome.storage.local.get([STORAGE_KEYS.SETTINGS, STORAGE_KEYS.TIMER, STORAGE_KEYS.SERVER_OFFSET], (res) => {
    const settings = res[STORAGE_KEYS.SETTINGS] || {};
    const safeServerUrl = normalizeAllowedServerUrl(settings.serverUrl);
    if (!safeServerUrl || !settings.token) return;

    if (typeof res[STORAGE_KEYS.SERVER_OFFSET] === 'number') {
      serverOffset = res[STORAGE_KEYS.SERVER_OFFSET];
    }

    isPolling = true;
    const revision = timerRevision;
    fetch(`${safeServerUrl}/api/timer/status`, {
      headers: { Authorization: `Bearer ${settings.token}` },
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((cloud) => {
        if (!cloud || !cloud.status || pendingTimerWrites || revision !== timerRevision) return;

        if (typeof cloud.serverTime === 'number') {
          serverOffset = cloud.serverTime - Date.now();
          chrome.storage.local.set({ [STORAGE_KEYS.SERVER_OFFSET]: serverOffset });
        }

        const current = res[STORAGE_KEYS.TIMER] || {};

        // Se o timer local estiver STOPPED, qualquer resposta da nuvem com RUNNING ou PAUSED
        // iniciada antes ou durante o reset é obsoleta e deve ser ignorada!
        if (
          current.status === 'STOPPED' &&
          cloud.status !== 'STOPPED'
        ) {
          const cloudActionTime = Number(cloud.status === 'RUNNING' ? cloud.startTime : cloud.restStartTime);
          const resetTime = Number(current.resetAt || lastResetTime || 0);
          if (Number.isFinite(cloudActionTime) && Number.isFinite(resetTime) && cloudActionTime <= resetTime) {
            return;
          }
          if (Date.now() - (lastResetTime || 0) < 5000) {
            return;
          }
        }

        const cloudStartTime = Number(cloud.startTime);
        const pauseTime = Number(current.restStartTime);
        if (
          current.status === 'PAUSED' &&
          cloud.status === 'RUNNING' &&
          Number.isFinite(cloudStartTime) &&
          Number.isFinite(pauseTime) &&
          cloudStartTime <= pauseTime
        ) {
          return;
        }
        const cloudAcc = Number(cloud.accumulatedTime ?? cloud.accumulatedMs ?? 0);
        const cloudRestAcc = Number(cloud.restAccumulatedMs ?? cloud.totalRestMs) || 0;

        const nextTimer = {
          serverOffset,
          status: cloud.status,
          accumulatedMs: cloudAcc,
          accumulatedTime: cloudAcc,
          startTime: cloud.startTime || null,
          restAccumulatedMs: cloudRestAcc,
          restStartTime: cloud.restStartTime || null,
          subjectId: cloud.activeSubjectId || current.subjectId || 'geral',
          subjectName: cloud.activeSubjectName || current.subjectName || 'Estudo Geral',
        };

        const statusChanged = current.status !== nextTimer.status;
        const startTimeChanged =
          nextTimer.status === 'RUNNING' &&
          nextTimer.startTime &&
          current.startTime !== nextTimer.startTime;
        const accChanged =
          (current.accumulatedMs || 0) !== nextTimer.accumulatedMs;
        const subjectChanged = nextTimer.subjectId && current.subjectId !== nextTimer.subjectId;

        const changed = statusChanged || startTimeChanged || accChanged || subjectChanged || current.serverOffset !== serverOffset;

        if (changed) {
          chrome.storage.local.set({ [STORAGE_KEYS.TIMER]: nextTimer }, () => {
            updateBadge(nextTimer);
            ensureTicker(nextTimer.status);
            broadcastToWeb(nextTimer);
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        isPolling = false;
      });
  });
}

// Inicia polling periódico de servidor com cadência balanceada (evita HTTP 429)
setInterval(pollServerStatus, 12000);

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'cfo-web-bridge') {
    if (!isTrustedRuntimeCaller(port.sender)) {
      try { port.disconnect(); } catch {}
      return;
    }
    webBridgePorts.add(port);

    port.onDisconnect.addListener(() => {
      webBridgePorts.delete(port);
    });

    port.onMessage.addListener((msg) => {
      if (!msg || !msg.type) return;

      if (msg.type === 'REQUEST_INITIAL_TIMER_STATE') {
        chrome.storage.local.get([STORAGE_KEYS.TIMER], (res) => {
          if (res[STORAGE_KEYS.TIMER]) {
            try {
              port.postMessage({
                type: 'EXTENSION_TIMER_SYNC',
                payload: res[STORAGE_KEYS.TIMER],
              });
            } catch {
              webBridgePorts.delete(port);
            }
          }
        });
      } else if (msg.type === 'WEB_TIMER_UPDATE') {
        if (isTrustedRuntimeCaller(port.sender)) {
          applyWebTimerUpdate(msg.payload);
        }
      } else if (msg.type === 'AUTH_SESSION_UPDATE') {
        if (isTrustedExtensionSender(port.sender)) {
          applyAuthSessionUpdate(msg.payload);
        }
      } else if (msg.type === 'AUTH_SESSION_CLEAR') {
        if (isTrustedExtensionSender(port.sender)) {
          clearAuthSession(msg.payload);
        }
      }
    });
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') {
    if (changes[STORAGE_KEYS.TIMER]) {
      timerRevision += 1;
      const next = changes[STORAGE_KEYS.TIMER].newValue;
      updateBadge(next);
      ensureTicker(next?.status);
      broadcastToWeb(next);
    }
    if (changes[STORAGE_KEYS.SERVER_OFFSET]) {
      if (typeof changes[STORAGE_KEYS.SERVER_OFFSET].newValue === 'number') {
        serverOffset = changes[STORAGE_KEYS.SERVER_OFFSET].newValue;
        updateBadge();
      }
    }
    if (changes[STORAGE_KEYS.SETTINGS]) {
      pollServerStatus();
    }
  }
});

// Comunicação com o popup e content script via runtime message
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return;
  const { type, payload } = message;

  if (type === 'WEB_TIMER_UPDATE') {
    if (!isTrustedRuntimeCaller(sender)) {
      sendResponse({ success: false, error: 'UNTRUSTED_ORIGIN' });
      return true;
    }
    applyWebTimerUpdate(payload);
    sendResponse({ success: true });
    return true;
  }

  if (type === 'AUTH_SESSION_UPDATE') {
    if (isTrustedExtensionSender(sender)) {
      applyAuthSessionUpdate(payload);
      sendResponse({ success: true });
    } else {
      sendResponse({ success: false, error: 'UNTRUSTED_ORIGIN' });
    }
    return true;
  }

  if (type === 'AUTH_SESSION_CLEAR') {
    if (isTrustedExtensionSender(sender)) {
      clearAuthSession(payload);
      sendResponse({ success: true });
    } else {
      sendResponse({ success: false, error: 'UNTRUSTED_ORIGIN' });
    }
    return true;
  }

  if (type === 'GET_TIMER_STATE') {
    chrome.storage.local.get([STORAGE_KEYS.TIMER, STORAGE_KEYS.SERVER_OFFSET], (res) => {
      if (typeof res[STORAGE_KEYS.SERVER_OFFSET] === 'number') {
        serverOffset = res[STORAGE_KEYS.SERVER_OFFSET];
      }
      const currentTimer = res[STORAGE_KEYS.TIMER];
      const safeTimer = currentTimer ? { ...currentTimer, serverOffset } : null;
      sendResponse({ timer: safeTimer, serverOffset });
    });
    return true; // async
  }

  if (type === 'TIMER_START') {
    const command = ++commandRevision;
    chrome.storage.local.get([STORAGE_KEYS.TIMER, STORAGE_KEYS.SETTINGS, STORAGE_KEYS.SERVER_OFFSET], (res) => {
      if (typeof res[STORAGE_KEYS.SERVER_OFFSET] === 'number') {
        serverOffset = res[STORAGE_KEYS.SERVER_OFFSET];
      }
      const prev = res[STORAGE_KEYS.TIMER] || { accumulatedMs: 0 };
      const settings = res[STORAGE_KEYS.SETTINGS] || {};
      const now = getServerNow();
      const prevAcc = typeof payload?.accumulatedTime === 'number'
        ? payload.accumulatedTime
        : (Number(prev.accumulatedMs ?? prev.accumulatedTime) || 0);
      const prevRestAcc = Number(prev.restAccumulatedMs) || 0;
      const restDelta = prev.status === 'PAUSED' && prev.restStartTime ? Math.max(0, now - prev.restStartTime) : 0;
      const newRestAcc = typeof payload?.restAccumulatedMs === 'number'
        ? payload.restAccumulatedMs
        : prevRestAcc + restDelta;
      const startTimestamp = typeof payload?.startTime === 'number' ? payload.startTime : now;

      const newTimer = {
        serverOffset,
        status: 'RUNNING',
        accumulatedMs: prevAcc,
        accumulatedTime: prevAcc,
        startTime: startTimestamp,
        restAccumulatedMs: newRestAcc,
        restStartTime: null,
        subjectId: payload?.subjectId || prev.subjectId || 'geral',
        subjectName: payload?.subjectName || prev.subjectName || 'Estudo Geral',
      };

      chrome.storage.local.set({
        [STORAGE_KEYS.TIMER]: newTimer,
        [STORAGE_KEYS.SERVER_OFFSET]: serverOffset,
      }, () => {
        updateBadge(newTimer);
        ensureTicker('RUNNING');
        broadcastToWeb(newTimer);
        sendResponse({ success: true, timer: newTimer, serverOffset });

        // Sincroniza com o backend se houver token e origem permitida
        const safeStartUrl = normalizeAllowedServerUrl(settings.serverUrl);
        if (safeStartUrl && settings.token) {
          writeTimer(`${safeStartUrl}/api/timer/start`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${settings.token}`,
            },
            body: JSON.stringify({
              subjectId: newTimer.subjectId,
              subjectName: newTimer.subjectName,
              accumulatedTime: newTimer.accumulatedMs,
              restAccumulatedMs: newTimer.restAccumulatedMs,
              resetAccumulated: newTimer.accumulatedMs === 0,
            }),
          })
            .then((cloud) => {
              if (command !== commandRevision) return;
              if (!cloud) return;
              if (typeof cloud.serverTime === 'number') {
                serverOffset = cloud.serverTime - Date.now();
                chrome.storage.local.set({ [STORAGE_KEYS.SERVER_OFFSET]: serverOffset });
              }
              if (cloud.startTime) {
                newTimer.serverOffset = serverOffset;
                newTimer.startTime = cloud.startTime;
                newTimer.accumulatedMs = Number(cloud.accumulatedTime ?? newTimer.accumulatedMs);
                newTimer.accumulatedTime = newTimer.accumulatedMs;
                chrome.storage.local.set({ [STORAGE_KEYS.TIMER]: newTimer }, () => {
                  broadcastToWeb(newTimer);
                });
              }
            })
            .catch((err) => console.warn('[CFO Ext] Falha sync start:', err));
        }
      });
    });
    return true;
  }

  if (type === 'TIMER_PAUSE') {
    const command = ++commandRevision;
    chrome.storage.local.get([STORAGE_KEYS.TIMER, STORAGE_KEYS.SETTINGS, STORAGE_KEYS.SERVER_OFFSET], (res) => {
      if (typeof res[STORAGE_KEYS.SERVER_OFFSET] === 'number') {
        serverOffset = res[STORAGE_KEYS.SERVER_OFFSET];
      }
      const prev = res[STORAGE_KEYS.TIMER] || { accumulatedMs: 0 };
      const settings = res[STORAGE_KEYS.SETTINGS] || {};

      const now = getServerNow();
      const elapsed = prev.status === 'RUNNING' && prev.startTime ? Math.max(0, now - prev.startTime) : 0;
      const prevAcc = Number(prev.accumulatedMs ?? prev.accumulatedTime) || 0;
      const newAcc = typeof payload?.accumulatedTime === 'number'
        ? payload.accumulatedTime
        : prevAcc + elapsed;
      const prevRestAcc = Number(prev.restAccumulatedMs) || 0;
      const restStart = typeof payload?.restStartTime === 'number' ? payload.restStartTime : now;

      const newTimer = {
        ...prev,
        serverOffset,
        status: 'PAUSED',
        accumulatedMs: newAcc,
        accumulatedTime: newAcc,
        startTime: null,
        restStartTime: restStart,
        restAccumulatedMs: prevRestAcc,
        subjectId: payload?.subjectId || prev.subjectId || 'geral',
        subjectName: payload?.subjectName || prev.subjectName || 'Estudo Geral',
      };

      chrome.storage.local.set({
        [STORAGE_KEYS.TIMER]: newTimer,
        [STORAGE_KEYS.SERVER_OFFSET]: serverOffset,
      }, () => {
        updateBadge(newTimer);
        ensureTicker('PAUSED');
        broadcastToWeb(newTimer);
        sendResponse({ success: true, timer: newTimer, serverOffset });

        const safePauseUrl = normalizeAllowedServerUrl(settings.serverUrl);
        if (safePauseUrl && settings.token) {
          writeTimer(`${safePauseUrl}/api/timer/pause`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${settings.token}`,
            },
            body: JSON.stringify({ accumulatedTime: newAcc }),
          }, true)
            .then((cloud) => {
              if (command !== commandRevision) return;
              if (cloud && typeof cloud.serverTime === 'number') {
                serverOffset = cloud.serverTime - Date.now();
                chrome.storage.local.set({ [STORAGE_KEYS.SERVER_OFFSET]: serverOffset });
              }
              if (cloud && cloud.status === 'PAUSED') {
                const cloudAcc = Number(cloud.accumulatedTime ?? cloud.accumulatedMs ?? newTimer.accumulatedMs);
                const cloudRestAcc = Number(cloud.restAccumulatedMs ?? cloud.totalRestMs ?? newTimer.restAccumulatedMs);
                const cloudTimer = {
                  ...newTimer,
                  serverOffset,
                  accumulatedMs: cloudAcc,
                  accumulatedTime: cloudAcc,
                  startTime: null,
                  restStartTime: cloud.restStartTime || newTimer.restStartTime,
                  restAccumulatedMs: cloudRestAcc,
                };
                chrome.storage.local.set({ [STORAGE_KEYS.TIMER]: cloudTimer }, () => {
                  broadcastToWeb(cloudTimer);
                });
              }
            })
            .catch((err) => console.warn('[CFO Ext] Falha sync pause:', err));
        }
      });
    });
    return true;
  }

  if (type === 'TIMER_RESET') {
    const command = ++commandRevision;
    timerRevision += 1;
    const now = getServerNow();
    lastResetTime = typeof payload?.resetAt === 'number' ? payload.resetAt : now;
    chrome.storage.local.get([STORAGE_KEYS.SETTINGS], (res) => {
      const settings = res[STORAGE_KEYS.SETTINGS] || {};
      const newTimer = {
        serverOffset,
        status: 'STOPPED',
        accumulatedMs: 0,
        accumulatedTime: 0,
        startTime: null,
        restAccumulatedMs: 0,
        restStartTime: null,
        subjectId: payload?.subjectId || 'geral',
        subjectName: payload?.subjectName || 'Estudo Geral',
        resetAt: lastResetTime,
        lastAction: 'reset',
      };

      chrome.storage.local.set({
        [STORAGE_KEYS.TIMER]: newTimer,
        [STORAGE_KEYS.SERVER_OFFSET]: serverOffset,
      }, () => {
        updateBadge(newTimer);
        ensureTicker('STOPPED');
        broadcastToWeb(newTimer);
        sendResponse({ success: true, timer: newTimer, serverOffset });

        const safeResetUrl = normalizeAllowedServerUrl(settings.serverUrl);
        if (safeResetUrl && settings.token) {
          writeTimer(`${safeResetUrl}/api/timer/reset`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${settings.token}`,
            },
          })
            .then((cloud) => {
              if (command !== commandRevision) return;
              if (cloud && typeof cloud.serverTime === 'number') {
                serverOffset = cloud.serverTime - Date.now();
                chrome.storage.local.set({ [STORAGE_KEYS.SERVER_OFFSET]: serverOffset });
              }
              broadcastToWeb(newTimer);
            })
            .catch((err) => console.warn('[CFO Ext] Falha sync reset:', err));
        }
      });
    });
    return true;
  }
});
