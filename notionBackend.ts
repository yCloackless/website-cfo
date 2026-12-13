import fs from "fs";
import path from "path";
import { EventEmitter } from "events";
import { NOTION_CYCLE_LABELS, NOTION_CYCLE_ORDER, RevisionCycleKey } from "./src/types";

export interface BackendNotionRevisionItem {
  id: string;
  assunto: string;
  materia: string;
  data: string; // YYYY-MM-DD
  tipoRevisao: string[];
  proximaRevisao?: string;
  semana: boolean;
  mes1: boolean;
  mes2: boolean;
  mes3: boolean;
  mes4: boolean;
  mes5: boolean;
  mes6: boolean;
  mes7: boolean;
  mes8: boolean;
  mes9: boolean;
  mes10: boolean;
  url?: string;
  updatedAt?: string;
}

export interface NotionChangeEvent {
  type: "notion_updated";
  action: "upsert" | "delete" | "refresh";
  pageId?: string;
  updatedAt: string;
}

const MAX_NOTION_QUERY_PAGES = 20;
const notionEvents = new EventEmitter();
notionEvents.setMaxListeners(100);

let memoryCache: BackendNotionRevisionItem[] | null = null;
let memoryCacheDir: string | null = null;
let lastFetchTime = 0;
const CACHE_TTL_MS = 2 * 60 * 1000;

function getNotionCacheFile(): string {
  return path.join(process.cwd(), "data", "notion-revisoes-cache.json");
}

export function isValidNotionPageId(pageId: string): boolean {
  const clean = String(pageId || "").trim();
  return (
    Boolean(clean) &&
    clean.length <= 128 &&
    !/[\/\\?#\s%&=@:;\x00-\x1f\x7f]/.test(clean) &&
    !clean.includes("..")
  );
}

export function subscribeNotionChanges(listener: (event: NotionChangeEvent) => void): () => void {
  notionEvents.on("change", listener);
  return () => {
    notionEvents.off("change", listener);
  };
}

export function emitNotionChange(action: NotionChangeEvent["action"], pageId?: string): void {
  notionEvents.emit("change", {
    type: "notion_updated",
    action,
    ...(pageId ? { pageId } : {}),
    updatedAt: new Date().toISOString(),
  } satisfies NotionChangeEvent);
}

/**
 * Reads only previously synced real Notion data from local cache; never fabricates seed data.
 */
export function readLocalRevisoes(): BackendNotionRevisionItem[] {
  const cwd = process.cwd();
  if (memoryCacheDir !== cwd) {
    memoryCache = null;
    memoryCacheDir = cwd;
    lastFetchTime = 0;
  }
  if (memoryCache && Date.now() - lastFetchTime < CACHE_TTL_MS) {
    return memoryCache;
  }

  try {
    const cacheFile = getNotionCacheFile();
    if (fs.existsSync(cacheFile)) {
      const raw = fs.readFileSync(cacheFile, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        memoryCache = parsed;
        return memoryCache;
      }
    }
  } catch (e) {
    console.warn("[Notion] Falha ao ler cache local:", e);
  }

  return [];
}

/**
 * Saves real Notion results in memory and disk cache.
 */
export function saveLocalRevisoes(items: BackendNotionRevisionItem[]): void {
  try {
    memoryCache = items;
    memoryCacheDir = process.cwd();
    lastFetchTime = Date.now();
    const cacheFile = getNotionCacheFile();
    const dir = path.dirname(cacheFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(cacheFile, JSON.stringify(items, null, 2), { encoding: "utf-8", mode: 0o600 });
  } catch (e) {
    console.error("[Notion] Falha ao salvar no cache local:", e);
  }
}

export function upsertCachedRevisionItem(item: BackendNotionRevisionItem): BackendNotionRevisionItem[] {
  const items = [...readLocalRevisoes()];
  const index = items.findIndex((it) => it.id === item.id);
  if (index >= 0) {
    items[index] = item;
  } else {
    items.unshift(item);
  }
  saveLocalRevisoes(items);
  emitNotionChange("upsert", item.id);
  return items;
}

export function removeCachedRevisionItem(pageId: string): BackendNotionRevisionItem[] {
  const items = readLocalRevisoes().filter((it) => it.id !== pageId);
  saveLocalRevisoes(items);
  emitNotionChange("delete", pageId);
  return items;
}

export function getNotionConfig() {
  const apiKey = process.env.NOTION_API_KEY?.trim() || "";
  const databaseId = (
    process.env.NOTION_DATABASE_ID ||
    process.env.NOTION_REVISOES_DB_ID ||
    ""
  ).trim();

  return {
    isConfigured: Boolean(apiKey && databaseId),
    apiKey,
    databaseId,
  };
}

function readCheckbox(props: Record<string, any>, ...names: string[]): boolean {
  for (const name of names) {
    if (props[name] && typeof props[name].checkbox === "boolean") {
      return props[name].checkbox;
    }
  }
  return false;
}

function parseNotionPage(page: any): BackendNotionRevisionItem {
  const props = page.properties || {};

  let assunto = "Sem Título";
  const titleProp = props["Assunto"] || props["Name"] || props["Título"] || props["Nome"];
  if (titleProp?.title && Array.isArray(titleProp.title) && titleProp.title.length > 0) {
    assunto = titleProp.title.map((t: any) => t.plain_text || "").join("").trim();
  }

  let materia = "Geral";
  const materiaProp = props["Matéria"] || props["Materia"] || props["Disciplina"];
  if (materiaProp?.select?.name) {
    materia = materiaProp.select.name;
  } else if (materiaProp?.multi_select && materiaProp.multi_select[0]?.name) {
    materia = materiaProp.multi_select[0].name;
  }

  let dataStr = "";
  const dataProp = props["Data"] || props["Date"] || props["Data do Estudo"];
  if (dataProp?.date?.start) {
    dataStr = dataProp.date.start.split("T")[0];
  }

  const tipoRevisao: string[] = [];
  const tipoProp = props["Tipo de Revisão"] || props["Tipo de Revisao"] || props["Tipo"];
  if (tipoProp?.multi_select && Array.isArray(tipoProp.multi_select)) {
    tipoProp.multi_select.forEach((item: any) => {
      if (item.name) tipoRevisao.push(item.name);
    });
  } else if (tipoProp?.select?.name) {
    tipoRevisao.push(tipoProp.select.name);
  }

  let proximaRevisao: string | undefined;
  const proxProp = props["Próxima Revisão"] || props["Proxima Revisao"] || props["Próxima revisão"];
  if (proxProp?.date?.start) {
    proximaRevisao = proxProp.date.start.split("T")[0];
  } else if (proxProp?.formula?.date?.start) {
    proximaRevisao = proxProp.formula.date.start.split("T")[0];
  }

  return {
    id: page.id,
    assunto: assunto || "Assunto Não Definido",
    materia,
    data: dataStr,
    tipoRevisao: tipoRevisao.length > 0 ? tipoRevisao : [],
    proximaRevisao,
    semana: readCheckbox(props, "Semana"),
    mes1: readCheckbox(props, "Mês 1", "Mes 1"),
    mes2: readCheckbox(props, "Mês 2", "Mes 2"),
    mes3: readCheckbox(props, "Mês 3", "Mes 3"),
    mes4: readCheckbox(props, "Mês 4", "Mes 4"),
    mes5: readCheckbox(props, "Mês 5", "Mes 5"),
    mes6: readCheckbox(props, "Mês 6", "Mes 6"),
    mes7: readCheckbox(props, "Mês 7", "Mes 7"),
    mes8: readCheckbox(props, "Mês 8", "Mes 8"),
    mes9: readCheckbox(props, "Mês 9", "Mes 9"),
    mes10: readCheckbox(props, "Mês 10", "Mes 10"),
    url: typeof page.url === "string" && /^https:\/\/(?:www\.)?notion\.so\//.test(page.url.trim()) ? page.url.trim().slice(0, 500) : undefined,
    updatedAt: page.last_edited_time || new Date().toISOString(),
  };
}

/**
 * Fetches all pages from the configured Notion database via cursor pagination.
 * Never returns fabricated/seed items when unconfigured or offline.
 */
export async function fetchRevisoesFromNotion(): Promise<{
  items: BackendNotionRevisionItem[];
  source: "notion_api" | "local_cache" | "unavailable";
  error?: string;
}> {
  const { isConfigured, apiKey, databaseId } = getNotionConfig();

  if (!isConfigured) {
    return { items: [], source: "unavailable", error: "NOTION_NOT_CONFIGURED" };
  }

  try {
    const allResults: BackendNotionRevisionItem[] = [];
    let nextCursor: string | undefined;

    for (let page = 0; page < MAX_NOTION_QUERY_PAGES; page++) {
      const response = await fetch(`https://api.notion.com/v1/databases/${encodeURIComponent(databaseId)}/query`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Notion-Version": "2022-06-28",
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          page_size: 100,
          ...(nextCursor ? { start_cursor: nextCursor } : {}),
          sorts: [{ property: "Data", direction: "descending" }],
        }),
      });

      if (!response.ok) {
        console.warn(`[Notion API] Status ${response.status} ao consultar banco.`);
        const cached = readLocalRevisoes();
        return {
          items: cached,
          source: cached.length > 0 ? "local_cache" : "unavailable",
          error: "NOTION_UNAVAILABLE",
        };
      }

      const data = await response.json();
      const batch = (data.results || []).map(parseNotionPage);
      allResults.push(...batch);

      if (!data.has_more || !data.next_cursor) break;
      nextCursor = data.next_cursor;
    }

    saveLocalRevisoes(allResults);
    return { items: allResults, source: "notion_api" };
  } catch (err: any) {
    console.error("[Notion API] Falha na requisição:", err?.message || "UNKNOWN_ERROR");
    const cached = readLocalRevisoes();
    return {
      items: cached,
      source: cached.length > 0 ? "local_cache" : "unavailable",
      error: "NOTION_UNAVAILABLE",
    };
  }
}

function notionHeaders(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Notion-Version": "2022-06-28",
    "Content-Type": "application/json",
  };
}

function getAuthorizedNotionTarget(pageId: string):
  | { ok: true; items: BackendNotionRevisionItem[]; index: number; targetItem: BackendNotionRevisionItem; apiKey: string }
  | { ok: false; error: string } {
  if (!isValidNotionPageId(pageId)) {
    return { ok: false, error: "NOTION_PAGE_NOT_FOUND" };
  }

  const items = readLocalRevisoes();
  const index = items.findIndex((it) => it.id === pageId);
  const targetItem = index >= 0 ? { ...items[index] } : null;

  // Authorization boundary: only operate on a page already loaded from the configured database.
  if (!targetItem) {
    return { ok: false, error: "NOTION_PAGE_NOT_FOUND" };
  }

  const { isConfigured, apiKey } = getNotionConfig();
  if (!isConfigured) {
    return { ok: false, error: "NOTION_NOT_CONFIGURED" };
  }

  return { ok: true, items, index, targetItem, apiKey };
}

/**
 * Checks a revision cycle checkbox (Semana or Mês 1..Mês 10) in Notion and returns
 * the updated page parsed directly from Notion's response (including recalculated Próxima Revisão).
 */
export async function updateCheckinInNotion(
  pageId: string,
  cycleKey: RevisionCycleKey,
  checkedValue: boolean = true
): Promise<{ success: boolean; item?: BackendNotionRevisionItem; error?: string }> {
  if (!NOTION_CYCLE_ORDER.includes(cycleKey)) {
    return { success: false, error: "INVALID_CYCLE_KEY" };
  }

  const authTarget = getAuthorizedNotionTarget(pageId);
  if (authTarget.ok === false) {
    return { success: false, error: authTarget.error };
  }
  const { items, index, targetItem, apiKey } = authTarget;

  const notionProp = NOTION_CYCLE_LABELS[cycleKey];

  try {
    const patchRes = await fetch(`https://api.notion.com/v1/pages/${encodeURIComponent(pageId)}`, {
      method: "PATCH",
      headers: notionHeaders(apiKey),
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        properties: {
          [notionProp]: {
            checkbox: checkedValue,
          },
        },
      }),
    });

    if (!patchRes.ok) {
      console.warn(`[Notion API] Falha ao atualizar checkbox (${patchRes.status}).`);
      return { success: false, error: "NOTION_UPDATE_FAILED" };
    }

    const updatedRaw = await patchRes.json();
    const updatedItem = updatedRaw?.properties
      ? parseNotionPage(updatedRaw)
      : { ...targetItem, [cycleKey]: checkedValue, updatedAt: new Date().toISOString() };

    items[index] = updatedItem;
    saveLocalRevisoes(items);
    emitNotionChange("upsert", updatedItem.id);

    return {
      success: true,
      item: updatedItem,
    };
  } catch (e: any) {
    console.error("[Notion API] Erro de rede ao atualizar página:", e?.message || "UNKNOWN_ERROR");
    return { success: false, error: "NOTION_UPDATE_FAILED" };
  }
}

/**
 * Creates a new row in Notion database.
 */
export async function createStudyInNotion(newStudy: {
  assunto: string;
  materia: string;
  data: string;
  tipoRevisao?: string[];
}): Promise<{ success: boolean; item?: BackendNotionRevisionItem; syncedToNotion: boolean; error?: string }> {
  const { isConfigured, apiKey, databaseId } = getNotionConfig();
  if (!isConfigured) {
    return { success: false, syncedToNotion: false, error: "NOTION_NOT_CONFIGURED" };
  }

  const types = newStudy.tipoRevisao && newStudy.tipoRevisao.length > 0
    ? newStudy.tipoRevisao
    : ["Questões"];

  const properties: Record<string, any> = {
    Assunto: {
      title: [{ text: { content: newStudy.assunto } }],
    },
    "Matéria": {
      select: { name: newStudy.materia || "Geral" },
    },
    "Tipo de Revisão": {
      multi_select: types.map((t) => ({ name: t })),
    },
    Semana: { checkbox: false },
    "Mês 1": { checkbox: false },
    "Mês 2": { checkbox: false },
    "Mês 3": { checkbox: false },
  };
  if (newStudy.data && /^\d{4}-\d{2}-\d{2}$/.test(newStudy.data)) {
    properties.Data = { date: { start: newStudy.data } };
  }

  try {
    const createRes = await fetch("https://api.notion.com/v1/pages", {
      method: "POST",
      headers: notionHeaders(apiKey),
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        parent: { database_id: databaseId },
        properties,
      }),
    });

    if (!createRes.ok) {
      console.warn(`[Notion API] Falha ao criar página (${createRes.status}).`);
      return { success: false, syncedToNotion: false, error: "NOTION_CREATE_FAILED" };
    }

    const pageData = await createRes.json();
    const createdItem = parseNotionPage(pageData);
    const items = readLocalRevisoes();
    items.unshift(createdItem);
    saveLocalRevisoes(items);
    emitNotionChange("upsert", createdItem.id);

    return {
      success: true,
      item: createdItem,
      syncedToNotion: true,
    };
  } catch (e: any) {
    console.error("[Notion API] Falha ao enviar nova página:", e?.message || "UNKNOWN_ERROR");
    return { success: false, syncedToNotion: false, error: "NOTION_CREATE_FAILED" };
  }
}

/**
 * Renames the title ("Assunto" or detected title property) of a Notion revision page.
 */
export async function renameStudyInNotion(
  pageId: string,
  assunto: string
): Promise<{ success: boolean; item?: BackendNotionRevisionItem; error?: string }> {
  const cleanAssunto = String(assunto || "").trim().slice(0, 200);
  if (!cleanAssunto) {
    return { success: false, error: "INVALID_ASSUNTO" };
  }

  const authTarget = getAuthorizedNotionTarget(pageId);
  if (authTarget.ok === false) {
    return { success: false, error: authTarget.error };
  }
  const { items, index, targetItem, apiKey } = authTarget;

  try {
    let titlePropName = "Assunto";
    try {
      const pageRes = await fetch(`https://api.notion.com/v1/pages/${encodeURIComponent(pageId)}`, {
        method: "GET",
        headers: notionHeaders(apiKey),
        signal: AbortSignal.timeout(10_000),
      });
      if (pageRes.ok) {
        const pageJson = await pageRes.json();
        const foundTitle = Object.entries(pageJson?.properties || {}).find(
          ([, val]: [string, any]) => val?.type === "title"
        );
        if (foundTitle?.[0]) {
          titlePropName = foundTitle[0];
        }
      }
    } catch {
      // Fallback to default "Assunto" title property
    }

    const patchRes = await fetch(`https://api.notion.com/v1/pages/${encodeURIComponent(pageId)}`, {
      method: "PATCH",
      headers: notionHeaders(apiKey),
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        properties: {
          [titlePropName]: {
            title: [{ text: { content: cleanAssunto } }],
          },
        },
      }),
    });

    if (!patchRes.ok) {
      console.warn(`[Notion API] Falha ao renomear página (${patchRes.status}).`);
      return { success: false, error: "NOTION_UPDATE_FAILED" };
    }

    const updatedRaw = await patchRes.json();
    const updatedItem = updatedRaw?.properties
      ? parseNotionPage(updatedRaw)
      : { ...targetItem, assunto: cleanAssunto, updatedAt: new Date().toISOString() };

    items[index] = updatedItem;
    saveLocalRevisoes(items);
    emitNotionChange("upsert", updatedItem.id);

    return { success: true, item: updatedItem };
  } catch (e: any) {
    console.error("[Notion API] Erro de rede ao renomear página:", e?.message || "UNKNOWN_ERROR");
    return { success: false, error: "NOTION_UPDATE_FAILED" };
  }
}

/**
 * Duplicates a Notion revision row as a new unchecked item in the same database.
 */
export async function duplicateStudyInNotion(
  pageId: string
): Promise<{ success: boolean; item?: BackendNotionRevisionItem; error?: string }> {
  const authTarget = getAuthorizedNotionTarget(pageId);
  if (authTarget.ok === false) {
    return { success: false, error: authTarget.error };
  }
  const { targetItem } = authTarget;
  const baseTitle = (targetItem.assunto || "Sem Título").trim();
  const suffix = " (cópia)";
  const copyTitle =
    baseTitle.length + suffix.length <= 200
      ? `${baseTitle}${suffix}`
      : `${baseTitle.slice(0, 200 - suffix.length)}${suffix}`;

  const created = await createStudyInNotion({
    assunto: copyTitle,
    materia: targetItem.materia || "Geral",
    data: targetItem.data || "",
    tipoRevisao: targetItem.tipoRevisao,
  });

  if (!created.success || !created.item) {
    return { success: false, error: created.error || "NOTION_CREATE_FAILED" };
  }

  return { success: true, item: created.item };
}

/**
 * Archives (trashes) a Notion revision page and removes it from local cache.
 */
export async function deleteStudyInNotion(
  pageId: string
): Promise<{ success: boolean; deletedId?: string; error?: string }> {
  const authTarget = getAuthorizedNotionTarget(pageId);
  if (authTarget.ok === false) {
    return { success: false, error: authTarget.error };
  }
  const { items, apiKey } = authTarget;

  try {
    const patchRes = await fetch(`https://api.notion.com/v1/pages/${encodeURIComponent(pageId)}`, {
      method: "PATCH",
      headers: notionHeaders(apiKey),
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ archived: true }),
    });

    if (!patchRes.ok) {
      console.warn(`[Notion API] Falha ao excluir/arquivar página (${patchRes.status}).`);
      return { success: false, error: "NOTION_DELETE_FAILED" };
    }

    saveLocalRevisoes(items.filter((it) => it.id !== pageId));
    emitNotionChange("delete", pageId);
    return { success: true, deletedId: pageId };
  } catch (e: any) {
    console.error("[Notion API] Erro de rede ao excluir página:", e?.message || "UNKNOWN_ERROR");
    return { success: false, error: "NOTION_DELETE_FAILED" };
  }
}
