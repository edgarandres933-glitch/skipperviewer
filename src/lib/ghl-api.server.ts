// Capa de acceso crudo a la API de la subcuenta.
// SOLO servidor: lee el token de process.env y nunca se importa desde el cliente.
// ghl.server.ts importa este módulo para construir el dataset cacheado.

const GHL_BASE = "https://services.leadconnectorhq.com";
const API_VERSION = "2021-07-28";

// Location ID de la subcuenta conectada (por defecto o desde variable).
export let LOCATION_ID = process.env["GHL_LOCATION_ID"] || "OfPmk79SLGEKgbhdmS9U";

export function setLocationId(loc: string) {
  LOCATION_ID = loc.trim();
  process.env["GHL_LOCATION_ID"] = LOCATION_ID;
}

export function getLocationId(): string {
  return LOCATION_ID;
}

const DEFAULT_TOKEN = "pit-us-d85f9e9f-22b9-44f2-bb55-80db917f6a9c";
const OBSOLETE_TOKENS = new Set([
  "pit-a8674944-47b0-410d-9c27-f5c5f27f9ac5",
]);

let dynamicToken: string | null = null;

export function setSecretToken(token: string) {
  dynamicToken = token.trim();
  process.env["GHL_PRIVATE_TOKEN"] = dynamicToken;
}

export function getSecretToken(): string {
  if (dynamicToken) return dynamicToken;
  const envToken = process.env["GHL_PRIVATE_TOKEN"]?.trim();
  if (envToken && !OBSOLETE_TOKENS.has(envToken)) {
    return envToken;
  }
  return DEFAULT_TOKEN;
}

function getToken(): string {
  const token = getSecretToken();
  if (!token) throw new Error("Falta el secreto GHL_PRIVATE_TOKEN");
  return token;
}

function headers(): Record<string, string> {
  return {
    Authorization: `Bearer ${getToken()}`,
    Version: API_VERSION,
    Accept: "application/json",
  };
}

/** Fetch con manejo de errores, reintentos suaves y backoff para 429. */
export async function ghlFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const url = path.startsWith("http") ? path : `${GHL_BASE}${path}`;
  // 4 reintentos con backoff corto. En 429 se respeta el header Retry-After
  // si está presente; si no, backoff modesto (500ms, 1s, 2s, 4s) — mucho más
  // rápido que el backoff exponencial largo anterior (que sumaba 63s por fallo).
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      ...init,
      headers: { ...headers(), ...(init?.headers ?? {}) },
    });
    if (res.status === 429) {
      const retryAfter = res.headers.get("Retry-After");
      const delay = retryAfter
        ? Math.min(Number(retryAfter) * 1000, 10_000)
        : 500 * Math.pow(2, attempt);
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`GHL ${res.status} en ${path}: ${body.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }
  throw new Error(`GHL 429 persistente en ${path} tras reintentos`);
}

/**
 * Ejecuta fn sobre cada elemento con concurrencia limitada (procesa en
 * lotes de `concurrency` en paralelo). Respeta los rate limits de la API
 * sin secuencializar todo.
 */
async function mapParallel<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let index = 0;
  const worker = async () => {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}

// ---------------------------------------------------------------------------
// Tipos crudos de la API
// ---------------------------------------------------------------------------

export interface RawContact {
  id: string;
  firstName?: string;
  lastName?: string;
  name?: string;
  email?: string;
  phone?: string;
  tags?: string[];
  dateAdded?: string;
  source?: string;
  assignedTo?: string | null;
  contactName?: string;
  customFields?: { id: string; name: string; value: string }[];
  attributionSource?: any;
  lastAttributionSource?: any;
}

export interface RawOpportunity {
  id: string;
  name?: string;
  contactId?: string;
  contactName?: string;
  monetaryValue?: number | null;
  status?: string;
  pipelineId?: string;
  pipelineStageId?: string;
  source?: string;
  createdAt?: string;
  updatedAt?: string;
  lastStatusChangeAt?: string;
  lastStageChangeAt?: string;
  assignedTo?: string | null;
  customFields?: { id: string; name?: string; value: any }[];
  contact?: {
    id?: string;
    name?: string;
    email?: string;
    phone?: string;
    tags?: string[];
  };
  relations?: any[];
  attributions?: any[];
}

export interface RawPipeline {
  id: string;
  name?: string;
}

export interface RawUser {
  id: string;
  name?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
}

interface RawCustomField {
  id: string;
  name: string;
  fieldKey?: string;
}

// ---------------------------------------------------------------------------
// Paginación paralela: trae todos los registros
// ---------------------------------------------------------------------------

/**
 * Trae páginas de un endpoint de búsqueda.
 * Para /contacts/search: usa `pageLimit` + `page`.
 * Para /opportunities/search: la API rechaza `pageLimit` y requiere `limit` + `page` o GET /opportunities/search?location_id=...
 */
async function fetchAllContactsPages(pageLimit = 100): Promise<RawContact[]> {
  const fetchPage = async (page: number): Promise<RawContact[]> => {
    const data = await ghlFetch<{ contacts?: RawContact[] }>("/contacts/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        locationId: LOCATION_ID,
        pageLimit,
        page,
      }),
    });
    return data.contacts ?? [];
  };

  const first = await fetchPage(1);
  if (first.length === 0) return [];
  if (first.length < pageLimit) return first;
  const collected: RawContact[][] = [first];
  let page = 2;
  const MAX = 100;
  while (page <= MAX) {
    const batch = Array.from({ length: Math.min(2, MAX - page + 1) }, (_, i) => page + i);
    const pages = await mapParallel(batch, 2, fetchPage);
    let empty = false;
    for (const p of pages) {
      collected.push(p);
      if (p.length < pageLimit) {
        empty = true;
        break;
      }
    }
    if (empty) break;
    page += batch.length;
    await new Promise((r) => setTimeout(r, 200));
  }
  return collected.flat();
}

async function paginateOpportunities(
  fetchPage: (page: number) => Promise<RawOpportunity[]>,
  maxPages = 100,
): Promise<RawOpportunity[]> {
  const first = await fetchPage(1);
  if (first.length === 0) return [];
  if (first.length < 100) return first;
  const collected: RawOpportunity[][] = [first];
  let page = 2;
  while (page <= maxPages) {
    const batch = Array.from({ length: Math.min(2, maxPages - page + 1) }, (_, i) => page + i);
    const pages = await mapParallel(batch, 2, fetchPage);
    let empty = false;
    for (const p of pages) {
      collected.push(p);
      if (p.length < 100) {
        empty = true;
        break;
      }
    }
    if (empty) break;
    page += batch.length;
    await new Promise((r) => setTimeout(r, 200));
  }
  return collected.flat();
}

/**
 * Trae todas las oportunidades probando primero GET /opportunities/search con query params
 * y si no, POST con { location_id / locationId, limit, page }.
 */
async function fetchAllOpportunitiesPages(statusFilter?: string, maxPages = 100): Promise<RawOpportunity[]> {
  // Probar GET /opportunities/search con limit y location_id
  const tryGet = async (page: number, limit = 100): Promise<RawOpportunity[]> => {
    const qs = new URLSearchParams({
      location_id: LOCATION_ID,
      limit: String(limit),
      page: String(page),
    });
    if (statusFilter) qs.set("status", statusFilter);
    const res = await ghlFetch<{ opportunities?: RawOpportunity[] }>(
      `/opportunities/search?${qs.toString()}`,
    );
    return res.opportunities ?? [];
  };

  // Probar POST /opportunities/search con `limit` (sin pageLimit)
  const tryPost = async (page: number, limit = 100): Promise<RawOpportunity[]> => {
    const body: Record<string, any> = {
      locationId: LOCATION_ID,
      limit,
      page,
    };
    if (statusFilter) body.status = statusFilter;
    const res = await ghlFetch<{ opportunities?: RawOpportunity[] }>("/opportunities/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.opportunities ?? [];
  };

  try {
    return await paginateOpportunities(tryGet, maxPages);
  } catch {
    return await paginateOpportunities(tryPost, maxPages);
  }
}

export function fetchAllContacts(): Promise<RawContact[]> {
  return fetchAllContactsPages();
}

export async function fetchAllOpportunities(): Promise<RawOpportunity[]> {
  const [recentOpps, wonOpps] = await Promise.all([
    fetchAllOpportunitiesPages(undefined, 100),
    safe(fetchAllOpportunitiesPages("won", 30), [] as RawOpportunity[]),
  ]);

  if (wonOpps.length === 0) return recentOpps;

  const byId = new Map<string, RawOpportunity>();
  for (const o of recentOpps) {
    byId.set(o.id, o);
  }
  for (const o of wonOpps) {
    if (!byId.has(o.id)) {
      byId.set(o.id, o);
    }
  }
  return Array.from(byId.values());
}

export async function fetchUsers(): Promise<RawUser[]> {
  const qs = new URLSearchParams({ locationId: LOCATION_ID });
  const data = await ghlFetch<{ users: RawUser[] }>(`/users/?${qs.toString()}`);
  return data.users ?? [];
}

export async function fetchCustomFields(): Promise<RawCustomField[]> {
  const out: RawCustomField[] = [];
  let startAfter: string | undefined;
  let guard = 0;
  do {
    const qs = new URLSearchParams({ locationId: LOCATION_ID, limit: "100" });
    if (startAfter) qs.set("startAfter", startAfter);
    const data = await ghlFetch<{
      customFields: RawCustomField[];
      meta?: { startAfter?: string };
    }>(`/custom-fields/?${qs.toString()}`);
    out.push(...(data.customFields ?? []));
    startAfter = data.meta?.startAfter;
    guard++;
  } while (startAfter && guard < 50);
  return out;
}

export async function fetchPipelines(): Promise<RawPipeline[]> {
  const qs = new URLSearchParams({ locationId: LOCATION_ID });
  const data = await ghlFetch<{ pipelines: RawPipeline[] }>(
    `/opportunities/pipelines?${qs.toString()}`,
  );
  return data.pipelines ?? [];
}

export async function updateOpportunityDetails(
  opportunityId: string,
  updates: { monetaryValue?: number; name?: string; assignedTo?: string | null },
): Promise<{ ok: boolean; opportunity?: any; error?: string }> {
  try {
    const res = await ghlFetch<{ opportunity?: any }>(`/opportunities/${opportunityId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(updates),
    });
    return { ok: true, opportunity: res.opportunity };
  } catch (err: any) {
    console.error(`[GHL] Error al actualizar oportunidad ${opportunityId} en la API:`, err?.message || err);
    return { ok: false, error: err?.message || "Error al actualizar oportunidad" };
  }
}

export async function updateOpportunityAmount(
  opportunityId: string,
  monetaryValue: number,
): Promise<{ ok: boolean; opportunity?: any; error?: string }> {
  return updateOpportunityDetails(opportunityId, { monetaryValue });
}

export async function sendContactSms(
  contactId: string,
  message: string,
): Promise<{ ok: boolean; messageId?: string; conversationId?: string; error?: string }> {
  try {
    const res = await ghlFetch<{ messageId?: string; conversationId?: string }>(
      "/conversations/messages",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          type: "SMS",
          contactId,
          message,
        }),
      },
    );
    return {
      ok: true,
      messageId: res.messageId,
      conversationId: res.conversationId,
    };
  } catch (err: any) {
    console.error(`[GHL] Error al enviar SMS al contacto ${contactId}:`, err?.message || err);
    return { ok: false, error: err?.message || "No se pudo enviar el SMS" };
  }
}

export interface RawGhlTask {
  id: string;
  title: string;
  body?: string;
  dueDate?: string;
  completed?: boolean;
  assignedTo?: string;
}

export interface RawGhlCalendar {
  id: string;
  name: string;
}

export interface RawGhlAppointment {
  id: string;
  calendarId?: string;
  contactId?: string;
  title?: string;
  startTime?: string;
  endTime?: string;
  appointmentStatus?: string;
  notes?: string;
  deleted?: boolean;
}

export async function fetchContactTasks(contactId: string): Promise<RawGhlTask[]> {
  try {
    const res = await ghlFetch<{ tasks?: RawGhlTask[] }>(`/contacts/${contactId}/tasks`);
    return res.tasks ?? [];
  } catch (err: any) {
    console.warn(`[GHL] No se pudieron obtener tareas de ${contactId}:`, err?.message || err);
    return [];
  }
}

export async function createContactTask(
  contactId: string,
  task: { title: string; dueDate?: string; completed?: boolean; assignedTo?: string },
): Promise<{ ok: boolean; task?: RawGhlTask; error?: string }> {
  try {
    const dueIso = task.dueDate
      ? `${task.dueDate.slice(0, 10)}T17:00:00.000Z`
      : new Date(Date.now() + 86400_000).toISOString();
    const body: Record<string, any> = {
      title: task.title,
      dueDate: dueIso,
      completed: Boolean(task.completed),
    };
    if (task.assignedTo) body.assignedTo = task.assignedTo;
    const res = await ghlFetch<{ task?: RawGhlTask }>(`/contacts/${contactId}/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { ok: true, task: res.task };
  } catch (err: any) {
    console.error(`[GHL] Error al crear tarea en contacto ${contactId}:`, err?.message || err);
    return { ok: false, error: err?.message || "Error al crear tarea en GoHighLevel" };
  }
}

export async function updateContactTask(
  contactId: string,
  taskId: string,
  updates: { title?: string; dueDate?: string; completed?: boolean },
): Promise<{ ok: boolean; task?: RawGhlTask; error?: string }> {
  try {
    const body: Record<string, any> = {};
    if (updates.title !== undefined) body.title = updates.title;
    if (updates.completed !== undefined) body.completed = updates.completed;
    if (updates.dueDate) body.dueDate = `${updates.dueDate.slice(0, 10)}T17:00:00.000Z`;
    const res = await ghlFetch<{ task?: RawGhlTask }>(
      `/contacts/${contactId}/tasks/${taskId}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    return { ok: true, task: res.task };
  } catch (err: any) {
    console.error(`[GHL] Error al actualizar tarea ${taskId}:`, err?.message || err);
    return { ok: false, error: err?.message || "Error al actualizar tarea en GoHighLevel" };
  }
}

export async function deleteContactTask(
  contactId: string,
  taskId: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    await ghlFetch(`/contacts/${contactId}/tasks/${taskId}`, { method: "DELETE" });
    return { ok: true };
  } catch (err: any) {
    console.error(`[GHL] Error al eliminar tarea ${taskId}:`, err?.message || err);
    return { ok: false, error: err?.message || "Error al eliminar tarea en GoHighLevel" };
  }
}

export async function fetchCalendars(): Promise<RawGhlCalendar[]> {
  try {
    const res = await ghlFetch<{ calendars?: RawGhlCalendar[] }>(
      `/calendars/?locationId=${encodeURIComponent(LOCATION_ID)}`,
    );
    return res.calendars ?? [];
  } catch (err: any) {
    console.warn("[GHL] No se pudieron obtener calendarios:", err?.message || err);
    return [];
  }
}

export async function fetchContactAppointments(contactId: string): Promise<RawGhlAppointment[]> {
  try {
    const res = await ghlFetch<{ events?: RawGhlAppointment[] }>(
      `/contacts/${contactId}/appointments`,
    );
    return (res.events ?? []).filter((e) => !e.deleted);
  } catch (err: any) {
    console.warn(`[GHL] No se pudieron obtener citas de ${contactId}:`, err?.message || err);
    return [];
  }
}

export async function createContactAppointment(params: {
  contactId: string;
  calendarId?: string;
  title: string;
  date: string;
  time?: string;
  notes?: string;
  assignedUserId?: string;
}): Promise<{ ok: boolean; appointment?: any; error?: string }> {
  try {
    let calendarId = params.calendarId;
    if (!calendarId) {
      const cals = await fetchCalendars();
      calendarId = cals[0]?.id;
    }
    if (!calendarId) {
      return { ok: false, error: "No hay calendarios configurados en GoHighLevel." };
    }

    const timePart = params.time && /^\d{2}:\d{2}$/.test(params.time) ? params.time : "09:00";
    const [hhStr, mmStr] = timePart.split(":");
    const startDate = new Date(`${params.date.slice(0, 10)}T${hhStr}:${mmStr}:00-05:00`);
    const endDate = new Date(startDate.getTime() + 30 * 60_000);

    const fmtOffset = (d: Date) => {
      // Formatear con offset -05:00 (Ecuador/Colombia/Lima)
      const local = new Date(d.getTime() - 5 * 3600_000);
      return local.toISOString().slice(0, 19) + "-05:00";
    };

    const body: Record<string, any> = {
      calendarId,
      locationId: LOCATION_ID,
      contactId: params.contactId,
      startTime: fmtOffset(startDate),
      endTime: fmtOffset(endDate),
      title: params.title,
      appointmentStatus: "confirmed",
      ignoreDateRange: true,
      ignoreFreeSlotValidation: true,
      toNotify: false,
    };
    if (params.notes) body.notes = params.notes;
    if (params.assignedUserId) body.assignedUserId = params.assignedUserId;

    const res = await ghlFetch<any>("/calendars/events/appointments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { ok: true, appointment: res };
  } catch (err: any) {
    console.error(`[GHL] Error al crear cita para contacto ${params.contactId}:`, err?.message || err);
    return { ok: false, error: err?.message || "Error al crear cita en GoHighLevel" };
  }
}

export async function deleteContactAppointment(
  eventId: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    await ghlFetch(`/calendars/events/${eventId}`, { method: "DELETE" });
    return { ok: true };
  } catch (err: any) {
    console.error(`[GHL] Error al eliminar cita ${eventId}:`, err?.message || err);
    return { ok: false, error: err?.message || "Error al eliminar cita en GoHighLevel" };
  }
}

/** Utilidad: captura errores de una promesa devolviendo un fallback. */
export async function safe<T>(p: Promise<T>, fallback: T): Promise<T> {
  try {
    return await p;
  } catch (err) {
    console.error("[GHL] fuente fallida:", err instanceof Error ? err.message : err);
    return fallback;
  }
}
