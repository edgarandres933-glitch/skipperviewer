// Capa de datos normalizada y cacheada de la subcuenta.
// SOLO servidor: importa ghl-api.server.ts (que lee el token de process.env).
// Los componentes importan ghl.functions.ts (wrappers delgados con createServerFn).

import fs from "node:fs";
import path from "node:path";
import {
  LOCATION_ID,
  ghlFetch,
  fetchAllContacts,
  fetchAllOpportunities,
  fetchUsers,
  fetchCustomFields,
  fetchPipelines,
  updateOpportunityAmount,
  updateOpportunityDetails,
  sendContactSms,
  fetchContactTasks,
  createContactTask,
  updateContactTask,
  deleteContactTask,
  fetchCalendars,
  fetchContactAppointments,
  createContactAppointment,
  deleteContactAppointment,
  safe,
  type RawContact,
  type RawOpportunity,
  type RawPipeline,
  type RawUser,
} from "./ghl-api.server";

// Re-exporta tipos/utilidades que consumen otros módulos del servidor.
export {
  LOCATION_ID,
  ghlFetch,
  fetchPipelines,
  type RawContact,
  type RawOpportunity,
  type RawPipeline,
  type RawUser,
};

import { getLeads, type Lead } from "./leads-data";
import { getAdvisors } from "./advisors-data";
import {
  orders as mockOrders,
  customers as mockCustomers,
  type Customer,
  type Order,
  type OrderStatus,
  type CourseSchedule,
  type OrderTask,
  type OrderAppointment,
} from "./dashboard-data";
import { getFieldMappings } from "./field-mapping.server";
import { type FieldMapping } from "./field-mapping";

// ---------------------------------------------------------------------------
// Resolución del pipeline de ventas
// ---------------------------------------------------------------------------

/**
 * Resuelve el ID del pipeline "COORDINACIÓN ACADEMICA" (donde viven todas
 * las ventas). Compara sin tildes ni mayúsculas para ser tolerante.
 */
async function resolveSalesPipelineId(): Promise<string | null> {
  const pipelines = await safe(fetchPipelines(), [] as RawPipeline[]);
  const normalize = (s: string) =>
    s
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const target = normalize("COORDINACIÓN ACADEMICA");
  const hit = pipelines.find((p) => normalize(p.name ?? "") === target);
  if (!hit) {
    const fuzzy = pipelines.find((p) => {
      const n = normalize(p.name ?? "");
      return n.includes("coordinacion") || n.includes("academica");
    });
    return fuzzy?.id ?? null;
  }
  return hit.id;
}

// ---------------------------------------------------------------------------
// Utilidades de normalización
// ---------------------------------------------------------------------------

/** Convierte un timestamp ISO/ms a fecha yyyy-mm-dd (o devuelve tal cual). */
export function toISODate(ts?: string): string {
  if (!ts) return "";
  if (/^\d{4}-\d{2}-\d{2}/.test(ts)) return ts.slice(0, 10);
  const d = new Date(Number(ts) || ts);
  if (isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
}

export function fullName(c: RawContact): string {
  if (c.name?.trim()) return c.name.trim();
  const f = (c.firstName ?? "").trim();
  const l = (c.lastName ?? "").trim();
  if (f || l) return `${f} ${l}`.trim();
  return c.contactName?.trim() || c.email?.trim() || "Sin nombre";
}

/**
 * Busca el valor de un campo personalizado.
 * 1) Si el mapeo configura un campo para `key`, usa ese campo (por nombre o id).
 * 2) Si no, cae a búsqueda por palabra clave en el nombre (automático).
 */
export function findField(
  customFields: { id: string; name: string; fieldKey?: string; value: any }[] | undefined,
  mapping: FieldMapping,
  key: keyof FieldMapping,
  keywords: string[],
): string {
  if (!customFields) return "";
  const formatVal = (v: any): string => {
    if (v === undefined || v === null) return "";
    if (Array.isArray(v)) return v.join(", ");
    return String(v).trim();
  };
  const safeName = (f: { name?: string }) => (f.name ?? "").toLowerCase();
  const safeKey = (f: { fieldKey?: string }) => (f.fieldKey ?? "").toLowerCase();
  const mapped = (mapping[key] ?? "").toLowerCase().trim();
  if (mapped) {
    const hit = customFields.find(
      (f) =>
        safeName(f) === mapped ||
        f.id.toLowerCase() === mapped ||
        safeKey(f) === mapped ||
        safeKey(f) === `contact.${mapped}` ||
        safeKey(f).includes(mapped),
    );
    if (hit?.value !== undefined && hit.value !== null && hit.value !== "") {
      return formatVal(hit.value);
    }
  }
  for (const kw of keywords) {
    const kwLower = kw.toLowerCase();
    const hit = customFields.find(
      (f) =>
        safeName(f).includes(kwLower) ||
        safeKey(f).includes(kwLower) ||
        f.id.toLowerCase() === kwLower,
    );
    if (hit?.value !== undefined && hit.value !== null && hit.value !== "") {
      return formatVal(hit.value);
    }
  }
  return "";
}


function normalizeSchedule(raw: string): "Mañana" | "Tarde" | "Noche" {
  const v = raw.toLowerCase();
  if (v.includes("mañ") || v.includes("mana") || v.includes("morn")) return "Mañana";
  if (v.includes("tarde") || v.includes("after")) return "Tarde";
  if (v.includes("noch") || v.includes("even")) return "Noche";
  if (v === "1") return "Mañana";
  if (v === "2") return "Tarde";
  if (v === "3") return "Noche";
  return "Mañana";
}

// ---------------------------------------------------------------------------
// Cache en memoria del servidor con deduplicación de llamadas en vuelo
// ---------------------------------------------------------------------------

interface GhlDataset {
  contacts: RawContact[];
  opportunities: RawOpportunity[];
  users: RawUser[];
  /** ID del pipeline "COORDINACIÓN ACADEMICA" (donde viven las ventas). */
  salesPipelineId: string | null;
  /** Fuentes que no pudieron cargarse (para mostrar un indicador en la UI). */
  failedSources: string[];
  fetchedAt: number;
}

const CACHE_TTL = 600_000; // 10 min — el conjunto completo es costoso de cargar
let cache: GhlDataset | null = null;
// Deduplicación de llamadas en vuelo: si varias server functions piden el
// dataset a la vez (getDashboardData lanza 4 en paralelo), todas comparten
// la misma promesa en lugar de disparar 4 fetches idénticos.
let inflight: Promise<GhlDataset> | null = null;

export async function getDataset(): Promise<GhlDataset> {
  // Cache fresco y sin fallos → reutilízalo al instante.
  if (cache && Date.now() - cache.fetchedAt < CACHE_TTL && cache.failedSources.length === 0) {
    return cache;
  }
  // Si ya hay un fetch en vuelo, reutilízalo.
  if (inflight) return inflight;

  inflight = (async () => {
    const failedSources: string[] = [];
    const safeTrack = <T>(label: string, p: Promise<T>, fallback: T): Promise<T> =>
      p.catch((err) => {
        console.error(`[GHL] fuente fallida (${label}):`, err instanceof Error ? err.message : err);
        if (!failedSources.includes(label)) failedSources.push(label);
        return fallback;
      });

    const [contacts, opportunities, users, salesPipelineId] = await Promise.all([
      safeTrack("contacts", fetchAllContacts(), [] as RawContact[]),
      safeTrack("opportunities", fetchAllOpportunities(), [] as RawOpportunity[]),
      safeTrack("users", fetchUsers(), [] as RawUser[]),
      safeTrack("pipelines", resolveSalesPipelineId(), null),
    ]);
    const result: GhlDataset = {
      contacts,
      opportunities,
      users,
      salesPipelineId,
      failedSources,
      fetchedAt: Date.now(),
    };
    // Solo guardamos en cache si todo cargó bien. Si hubo fallos, dejamos el
    // cache anterior (o null) para que la próxima llamada reintente.
    if (failedSources.length === 0) {
      cache = result;
    }
    return result;
  })();

  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

// ---------------------------------------------------------------------------
// Tipos normalizados que consume la app
// ---------------------------------------------------------------------------

export interface NormalizedLead extends Lead {
  assignedTo?: string | null;
  ownerName?: string;
  oppAssignedTo?: string | null;
  oppDate?: string;
  oppStatus?: string;
  course: string;
  modality: "Presencial" | "Virtual";
  paymentStatus: "Pago completo" | "Abono" | "Pendiente" | "Sin pago";
  deposit: number;
  total: number;
  saldo: number;
  campaign?: string | undefined;
  adName?: string | undefined;
  internalSource?: string | undefined;
}

export interface NormalizedCustomer extends Customer {
  rawId: string;
  modality: string;
}

export interface NormalizedAdvisor {
  id: string;
  name: string;
  email: string;
  region: string;
  avatarColor: string;
  assignedLeadIds: string[];
  salesAmount: number;
}

const AVATAR_COLORS = [
  "var(--color-chart-1)",
  "var(--color-chart-2)",
  "var(--color-chart-3)",
  "var(--color-chart-5)",
  "var(--color-primary)",
  "var(--color-accent)",
];

export interface LeadCoursePaymentInfo {
  course: string;
  modality: "Presencial" | "Virtual";
  paymentStatus: "Pago completo" | "Abono" | "Pendiente" | "Sin pago";
  deposit: number;
  total: number;
  saldo: number;
}

export function parseMoney(raw: unknown): number {
  if (typeof raw === "number") return isFinite(raw) ? raw : 0;
  if (raw === null || raw === undefined) return 0;
  const str = String(raw).trim();
  if (!str) return 0;
  const cleaned = str.replace(/[^0-9.,-]/g, "");
  if (!cleaned) return 0;
  const normalized =
    cleaned.includes(",") && cleaned.includes(".")
      ? cleaned.replace(/,/g, "")
      : cleaned.replace(",", ".");
  const num = parseFloat(normalized);
  return isFinite(num) ? num : 0;
}

export function resolveCourseAndPayment(
  c: RawContact,
  opp: RawOpportunity | undefined,
  mapping: FieldMapping,
): LeadCoursePaymentInfo {
  const cf = c.customFields ?? [];
  const tags = c.tags ?? [];

  // Helper de búsqueda de campos
  const findVal = (keywords: string[], exactId?: string) => {
    if (exactId) {
      const hit = cf.find((f) => f.id === exactId);
      if (hit?.value !== undefined && hit.value !== null && hit.value !== "") {
        return Array.isArray(hit.value) ? hit.value.join(", ") : String(hit.value).trim();
      }
    }
    return findField(cf, mapping, keywords[0] as any, keywords);
  };

  // 1. CURSO
  let rawCourse =
    findVal(["course", "curso_que_aplica", "curso", "programa", "producto"], "idR8NE8XqMKkCArqPMFJ") ||
    findVal([], "YuMLXHJIE84l7qdpJLzm");

  let course = "";
  if (rawCourse) {
    const cLower = rawCourse.toLowerCase();
    if (cLower.includes("asistent") || cLower.includes("contable")) course = "Asistente Contable";
    else if (cLower.includes("marketing") || cLower.includes("tiktok") || cLower.includes("mrk"))
      course = "Marketing Digital";
    else if (cLower.includes("excel")) course = "Excel Profesional";
    else if (cLower.includes("ofimat") || cLower.includes("office") || cLower.includes("word"))
      course = "Ofimática";
    else if (cLower.includes("capcut") || cLower.includes("video") || cLower.includes("edicion") || cLower.includes("edición"))
      course = "CapCut";
    else if (
      cLower.includes("inteligencia") ||
      cLower.includes("artificial") ||
      cLower.includes("chatgpt") ||
      cLower.includes(" ia") ||
      cLower.startsWith("ia") ||
      cLower.includes("ai")
    )
      course = "Inteligencia Artificial";
    else if (cLower.includes("canva")) course = "Canva & Diseño";
    else if (cLower.includes("finanz")) course = "Finanzas";
    else course = rawCourse;
  }

  if (!course) {
    if (tags.some((t) => /ac[-_ ]|asistente contable|info-ac/i.test(t))) course = "Asistente Contable";
    else if (tags.some((t) => /mrk[-_ ]|marketing|info-mrk/i.test(t))) course = "Marketing Digital";
    else if (tags.some((t) => /excel|info-excel/i.test(t))) course = "Excel Profesional";
    else if (tags.some((t) => /ofimat|office|word/i.test(t))) course = "Ofimática";
    else if (tags.some((t) => /capcut|edici[oó]n|video/i.test(t))) course = "CapCut";
    else if (tags.some((t) => /\bia\b|inteligencia artificial|chatgpt|prompts|\bai\b/i.test(t)))
      course = "Inteligencia Artificial";
    else if (tags.some((t) => /canva/i.test(t))) course = "Canva & Diseño";
    else if (tags.some((t) => /finanzas/i.test(t))) course = "Finanzas";
    else if (
      opp?.name &&
      /curso|programa|taller|diplomado|marketing|mrk|excel|contab|cconta|ofimat|capcut|ia\b|artificial|canva|finanz|rmq/i.test(opp.name)
    ) {
      course = opp.name;
    } else {
      course = "General";
    }
  }

  // 2. MODALIDAD
  let rawModality = findVal(["modality", "modalidad", "modal"], "WrZk5A0RCcl3IErtgFL2");
  let modality: "Presencial" | "Virtual" = "Virtual";
  if (rawModality) {
    modality = rawModality.toLowerCase().includes("pres") ? "Presencial" : "Virtual";
  } else {
    if (tags.some((t) => /presencial/i.test(t))) modality = "Presencial";
    else if (tags.some((t) => /online|virtual|zoom/i.test(t))) modality = "Virtual";
    else {
      const scheduleCf =
        findVal(["schedule", "horario", "turno", "jornada"], "u6Q8bmesYaIo4u2Mx3mJ") ||
        findVal([], "n9X1k5YB9Pxrrr1PkPBJ") ||
        findVal([], "OeeecLF0bLr3vih00duU") ||
        findVal([], "CujQ22xorNOmgULgDkwU");
      if (/presencial/i.test(scheduleCf)) modality = "Presencial";
      else modality = "Virtual";
    }
  }

  // 3. PAGO COMPLETO O ABONO
  const abonoRaw = findVal(["deposit", "abono", "abonado", "pago parcial", "anticipo"], "CFei5Znl3wFGoRkEaUc5");
  const totalRaw = findVal(["total", "valor_total", "precio"], "W6jP9XM2KXtW8D3g7w9s");
  const saldoRaw = findVal(["saldo"], "IfHz6xCpdgxuasspjzXG");

  const depositField = parseMoney(abonoRaw);
  const totalField = parseMoney(totalRaw);
  const oppVal = parseMoney(opp?.monetaryValue);
  const saldoField = parseMoney(saldoRaw);

  let total = totalField || oppVal || 0;
  let deposit = depositField;

  // Si hay total y saldo pero el campo de abono está en 0, deducir el abono como total - saldo
  if (deposit === 0 && total > 0 && saldoField > 0 && saldoField <= total) {
    deposit = total - saldoField;
  }
  // Si no hay total pero hay abono o saldo, reconstruir el total
  if (total === 0 && (deposit > 0 || saldoField > 0)) {
    total = deposit + saldoField;
  }

  const oppStatus = (opp?.status ?? "").toLowerCase();
  const isWon =
    oppStatus.includes("won") ||
    oppStatus.includes("gan") ||
    oppStatus.includes("closed") ||
    oppStatus.includes("pag");
  const isLost = oppStatus.includes("lost") || oppStatus.includes("perd");

  // Si está ganado (o marcado pagado) y no tiene abono ni saldo especificado, asumir pago completo
  if (
    deposit === 0 &&
    total > 0 &&
    saldoField === 0 &&
    (isWon || tags.some((t) => /id_pago/i.test(t))) &&
    !(tags.some((t) => /id_separar_cupo|separar_cupo/i.test(t)) || total < 100)
  ) {
    deposit = total;
  }

  const saldo = total > 0 ? Math.max(0, total - deposit) : saldoField;

  let paymentStatus: "Pago completo" | "Abono" | "Pendiente" | "Sin pago" = "Pendiente";

  if (deposit > 0) {
    if (saldo === 0) {
      paymentStatus = "Pago completo";
    } else {
      paymentStatus = "Abono";
    }
  } else if (tags.some((t) => /id_separar_cupo|separar_cupo/i.test(t))) {
    paymentStatus = "Abono";
  } else if (isWon || tags.some((t) => /id_pago/i.test(t))) {
    if (saldo > 0 || (total > 0 && total < 100)) {
      paymentStatus = "Abono";
    } else {
      paymentStatus = "Pago completo";
    }
  } else if (isLost) {
    paymentStatus = "Sin pago";
  } else {
    paymentStatus = "Pendiente";
  }

  return {
    course,
    modality,
    paymentStatus,
    deposit,
    total,
    saldo,
  };
}

// ---------------------------------------------------------------------------
// Normalizadores principales
// ---------------------------------------------------------------------------

function isWonOppStatus(raw?: string): boolean {
  const s = (raw ?? "").toLowerCase();
  return s === "won" || s.includes("gan") || s.includes("closed") || s.includes("pag");
}

function isLostOppStatus(raw?: string): boolean {
  const s = (raw ?? "").toLowerCase();
  return s === "lost" || s.includes("perd");
}

function oppPriorityScore(o: RawOpportunity, salesPipelineId: string | null): number {
  let score = 0;
  if (isWonOppStatus(o.status)) score += 100_000;
  else if (!isLostOppStatus(o.status)) score += 2_000;
  if (o.assignedTo) score += 1_000;
  if (salesPipelineId && o.pipelineId === salesPipelineId) score += 500;
  if (Number(o.monetaryValue || 0) > 0) score += 100;
  const ts = new Date(o.lastStatusChangeAt || o.updatedAt || o.createdAt || 0).getTime();
  if (!isNaN(ts)) score += ts / 1e14;
  return score;
}

export async function getLeadsData(): Promise<NormalizedLead[]> {
  loadAmountOverrides();
  const ds = await getDataset();
  if (ds.contacts.length === 0 && ds.opportunities.length === 0) {
    const mockLeads = getLeads();
    const mockAdvisors = getAdvisors();
    const sampleCourses = [
      "Marketing Digital",
      "Excel Profesional",
      "Asistente Contable",
      "Ofimática",
      "CapCut",
      "Inteligencia Artificial",
      "Canva & Diseño",
      "Finanzas Prácticas",
    ];
    const sampleModalities: ("Presencial" | "Virtual")[] = ["Presencial", "Virtual"];

    return mockLeads.map((l, i): NormalizedLead => {
      const adv = mockAdvisors[i % mockAdvisors.length];
      const isWon = l.status === "Calificado";
      const isLost = l.status === "Perdido";
      const course = sampleCourses[i % sampleCourses.length] ?? "General";
      const modality: "Presencial" | "Virtual" =
        sampleModalities[i % sampleModalities.length] ?? "Virtual";
      const paymentStatus: NormalizedLead["paymentStatus"] = isWon
        ? i % 3 === 0
          ? "Abono"
          : "Pago completo"
        : isLost
          ? "Sin pago"
          : i % 4 === 0
            ? "Abono"
            : "Pendiente";
      const total = 297;
      const deposit =
        paymentStatus === "Pago completo" ? 297 : paymentStatus === "Abono" ? 75 : 0;

      return {
        ...l,
        assignedTo: adv?.id ?? null,
        ownerName: adv?.name ?? "Sin asignar",
        oppAssignedTo: adv?.id ?? null,
        oppDate: l.date,
        oppStatus: isWon ? "won" : isLost ? "lost" : "open",
        course,
        modality,
        paymentStatus,
        deposit,
        total,
        saldo: Math.max(0, total - deposit),
      };
    });
  }
  const userNames = new Map(ds.users.map((u) => [u.id, u.name || u.email || "Sin asignar"]));
  const userIdByName = new Map<string, string>();
  for (const u of ds.users) {
    const n = (u.name || `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim()).toLowerCase();
    if (n) userIdByName.set(n, u.id);
  }
  const mapping = getFieldMappings();

  // Seleccionar la mejor oportunidad por contacto (priorizando Ganadas y asignadas)
  // y conservar el mayor monto entre oportunidades ganadas del mismo contacto.
  const oppByContact = new Map<string, RawOpportunity>();
  const oppScoreByContact = new Map<string, number>();
  const maxWonValueByContact = new Map<string, number>();

  for (const o of ds.opportunities) {
    if (!o.contactId) continue;
    const score = oppPriorityScore(o, ds.salesPipelineId);
    const prevScore = oppScoreByContact.get(o.contactId) ?? -Infinity;
    if (score > prevScore) {
      oppScoreByContact.set(o.contactId, score);
      oppByContact.set(o.contactId, o);
    }
    if (isWonOppStatus(o.status)) {
      const val = Number(o.monetaryValue || 0);
      if (val > (maxWonValueByContact.get(o.contactId) ?? 0)) {
        maxWonValueByContact.set(o.contactId, val);
      }
    }
  }

  // Asegurar que todo contacto con oportunidad (especialmente ganadas fuera del límite de 10k contactos)
  // esté presente usando los datos embebidos de la oportunidad.
  const contactById = new Map<string, RawContact>();
  for (const c of ds.contacts) {
    contactById.set(c.id, c);
  }
  for (const [cid, o] of oppByContact.entries()) {
    if (contactById.has(cid)) continue;
    const embedded = o.contact;
    const rel = Array.isArray(o.relations) ? o.relations[0] : undefined;
    const lastAttr =
      Array.isArray(o.attributions) && o.attributions.length > 0
        ? o.attributions[o.attributions.length - 1]
        : undefined;
    contactById.set(cid, {
      id: cid,
      name: embedded?.name || rel?.fullName || rel?.contactName || o.contactName || o.name || "—",
      email: embedded?.email || rel?.email || "",
      phone: embedded?.phone || rel?.phone || "",
      tags: embedded?.tags || rel?.tags || [],
      dateAdded: o.createdAt || o.updatedAt,
      source: o.source,
      assignedTo: o.assignedTo ?? null,
      customFields: (o.customFields as any) ?? [],
      attributionSource: lastAttr,
    });
  }
  const allContacts = Array.from(contactById.values());

  const deriveStatus = (c: RawContact): Lead["status"] => {
    const opp = c.id ? oppByContact.get(c.id) : undefined;
    const s = (opp?.status ?? "").toLowerCase();
    if (isWonOppStatus(s)) return "Calificado";
    if (isLostOppStatus(s)) return "Perdido";
    if (opp) return "Contactado";
    return "Nuevo";
  };

  return allContacts
    .map((c): NormalizedLead => {
      const tags = (c.tags ?? []).filter(Boolean);
      const rawOpp = c.id ? oppByContact.get(c.id) : undefined;
      const maxWonVal = c.id ? maxWonValueByContact.get(c.id) : undefined;
      const opp =
        rawOpp && maxWonVal && !Number(rawOpp.monetaryValue || 0)
          ? { ...rawOpp, monetaryValue: maxWonVal }
          : rawOpp;

      const oppDisplayId = opp ? `#${opp.id.slice(-6).toUpperCase()}` : undefined;
      const override = opp
        ? (orderOverridesMap.get(opp.id) ??
          (oppDisplayId ? orderOverridesMap.get(oppDisplayId) : undefined))
        : undefined;

      const ownerRaw = findField(c.customFields, mapping, "owner", [
        "propietario",
        "asesor",
        "responsable",
      ]);
      const customOwnerId = ownerRaw ? (userIdByName.get(ownerRaw.toLowerCase().trim()) ?? null) : null;
      const oppAssignedTo = override?.advisorId ?? opp?.assignedTo ?? null;
      const contactAssignedTo = c.assignedTo ?? customOwnerId ?? null;
      const ownerAssignedId = oppAssignedTo ?? contactAssignedTo ?? null;
      const ownerName =
        override?.advisor ||
        ownerRaw ||
        (ownerAssignedId ? (userNames.get(ownerAssignedId) ?? "Sin asignar") : undefined) ||
        "Sin asignar";

      const resolved = resolveCourseAndPayment(c, opp, mapping);

      const finalTotal = override?.amount !== undefined ? override.amount : resolved.total;
      const finalDeposit = override?.deposit !== undefined ? override.deposit : resolved.deposit;
      const finalSaldo =
        override?.amount !== undefined || override?.deposit !== undefined
          ? Math.max(0, finalTotal - finalDeposit)
          : resolved.saldo;
      const finalCourse = override?.course || resolved.course;

      const attr = (c as any).attributionSource || (c as any).lastAttributionSource || {};

      const internalSource =
        findField(c.customFields, mapping, "internalSource" as any, [
          "internal-source-lead",
          "internal_source_lead",
          "internal source lead",
          "internal-source",
          "internal_source",
          "origen lead",
        ]) ||
        c.source ||
        attr.utmSource ||
        attr.sessionSource ||
        "Interno Directo";

      const campaign =
        attr.campaign ||
        attr.utmCampaign ||
        findField(c.customFields, mapping, "campaign", [
          "campaña",
          "campaign",
          "nombre campaña",
          "utm_campaign",
          "origen lead",
        ]) ||
        tags.find((t) => /^campa[ñn]a:|^camp:/i.test(t))?.replace(/^[^:]+:\s*/, "") ||
        opp?.source ||
        (c.source ? `Campaña ${c.source}` : "Campaña Principal");

      const adName =
        attr.utmContent ||
        attr.adName ||
        findField(c.customFields, mapping, "adName" as any, [
          "anuncio",
          "nombre del anuncio",
          "nombre anuncio",
          "ad_name",
          "ad name",
          "creativo",
          "utm_content",
        ]) ||
        tags.find((t) => /^anuncio:|^ad:/i.test(t))?.replace(/^[^:]+:\s*/, "") ||
        (attr.adId ? `Anuncio ID: ${attr.adId}` : "—");

      const oppClosed = opp ? (isWonOppStatus(opp.status) || isLostOppStatus(opp.status)) : false;
      const oppDate = toISODate(
        oppClosed
          ? (opp?.lastStatusChangeAt || opp?.updatedAt || opp?.createdAt || c.dateAdded)
          : (opp?.createdAt || opp?.updatedAt || c.dateAdded),
      );

      return {
        id: c.id,
        name: fullName(c),
        email: c.email ?? "",
        phone: c.phone ?? "",
        source: c.source ?? internalSource,
        date: toISODate(c.dateAdded),
        status: deriveStatus(c),
        tags,
        assignedTo: contactAssignedTo,
        ownerName,
        oppAssignedTo,
        oppDate,
        oppStatus: opp?.status ?? "",
        course: finalCourse,
        modality: resolved.modality,
        paymentStatus: resolved.paymentStatus,
        deposit: finalDeposit,
        total: finalTotal,
        saldo: finalSaldo,
        campaign,
        adName,
        internalSource,
      };
    })
    .filter((l) => l.date)
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

export async function getCustomersData(): Promise<NormalizedCustomer[]> {
  const ds = await getDataset();
  if (ds.contacts.length === 0) {
    return mockCustomers.map((c): NormalizedCustomer => ({
      ...c,
      rawId: c.id,
      modality: c.modality || "Virtual",
    }));
  }
  const userNames = new Map(ds.users.map((u) => [u.id, u.name || u.email || "Sin asignar"]));

  const salesOpps = ds.salesPipelineId
    ? ds.opportunities.filter((o) => o.pipelineId === ds.salesPipelineId)
    : ds.opportunities;

  const oppByContact = new Map<string, RawOpportunity>();
  for (const o of salesOpps) {
    if (o.contactId && !oppByContact.has(o.contactId)) oppByContact.set(o.contactId, o);
  }

  const mapping = getFieldMappings();
  return ds.contacts
    .filter((c) => oppByContact.has(c.id))
    .map((c): NormalizedCustomer => {
      const opp = oppByContact.get(c.id);
      const cf = c.customFields;
      const course =
        findField(cf, mapping, "course", ["curso", "programa", "producto"]) || opp?.name || "—";
      const modality = findField(cf, mapping, "modality", ["modalidad", "modal"]);
      const scheduleRaw = findField(cf, mapping, "schedule", ["horario", "turno", "jornada"]);
      const schedule: CourseSchedule = normalizeSchedule(scheduleRaw);
      const deposit = Number(
        findField(cf, mapping, "deposit", ["abono", "abonado", "pago parcial", "anticipo"]) || "0",
      );
      const total = Number(
        opp?.monetaryValue || findField(cf, mapping, "total", ["total", "valor", "precio"]) || "0",
      );
      const paymentStatus: "Pago completo" | "Abono" =
        deposit && total && deposit < total ? "Abono" : "Pago completo";
      const campaign =
        findField(cf, mapping, "campaign", ["campaña", "campaign", "origen lead", "fuente"]) ||
        opp?.source ||
        c.source ||
        "—";
      const ownerRaw = findField(cf, mapping, "owner", ["propietario", "asesor", "responsable"]);
      const ownerAssignedId = opp?.assignedTo ?? c.assignedTo ?? null;
      const owner =
        ownerRaw ||
        (ownerAssignedId ? (userNames.get(ownerAssignedId) ?? "Sin asignar") : "Sin asignar");
      const saleDateRaw = findField(cf, mapping, "saleDate", [
        "fecha venta",
        "fecha de venta",
        "fecha",
      ]);
      const saleDate = toISODate(saleDateRaw || opp?.createdAt || opp?.updatedAt || c.dateAdded);

      return {
        id: c.id,
        rawId: c.id,
        name: fullName(c),
        email: c.email ?? "",
        phone: c.phone ?? "",
        location: "",
        orders: 1,
        spent: total,
        since: toISODate(c.dateAdded),
        tier: "Oro",
        owner,
        deposit: deposit || total,
        paymentStatus,
        course,
        modality,
        schedule,
        saleDate,
        campaign,
      };
    })
    .filter((c) => c.saleDate)
    .sort((a, b) => (a.saleDate < b.saleDate ? 1 : -1));
}

export function extractContactCourse(
  contact: RawContact | undefined,
  opp: RawOpportunity | undefined,
  mapping: FieldMapping,
): string {
  const cf: any[] = contact?.customFields ?? [];
  const oppCf: any[] = (opp as any)?.customFields ?? [];
  const allCf = [...cf, ...oppCf];

  // 1. Buscar específicamente por el campo curso_que_aplica (por ID exacto o fieldKey)
  const knownCourseIds = ["idR8NE8XqMKkCArqPMFJ", "YuMLXHJIE84l7qdpJLzm"];
  for (const id of knownCourseIds) {
    const hit = allCf.find((f) => f && f.id === id);
    if (hit?.value !== undefined && hit.value !== null && String(hit.value).trim() !== "") {
      const val = Array.isArray(hit.value) ? hit.value.join(", ") : String(hit.value).trim();
      if (val) return val;
    }
  }

  // Buscar por coincidencia en fieldKey o nombre del campo
  for (const f of allCf) {
    if (!f) continue;
    const key = String(f.fieldKey || f.key || "").toLowerCase();
    const name = String(f.name || "").toLowerCase();
    if (
      key === "contact.curso_que_aplica" ||
      key === "curso_que_aplica" ||
      key.includes("curso_que_aplica") ||
      name.includes("curso_que_aplica") ||
      name.includes("curso que aplica")
    ) {
      if (f.value !== undefined && f.value !== null && String(f.value).trim() !== "") {
        const val = Array.isArray(f.value) ? f.value.join(", ") : String(f.value).trim();
        if (val) return val;
      }
    }
  }

  // 2. Mapeo configurado en ajustes y palabras clave
  if (cf.length > 0) {
    const fromMapping = findField(cf, mapping, "course", [
      "curso_que_aplica",
      "curso que aplica",
      "curso",
      "programa",
      "producto",
    ]);
    if (fromMapping && fromMapping.trim()) {
      return fromMapping.trim();
    }
  }

  // 3. Heurística completa (resolveCourseAndPayment que evalúa tags y aliases)
  if (contact) {
    const resolved = resolveCourseAndPayment(contact, opp, mapping);
    if (resolved.course && resolved.course !== "General") {
      return resolved.course;
    }
  }

  // 4. Tags de la oportunidad o contacto
  const tags: string[] = [
    ...(contact?.tags ?? []),
    ...((opp as any)?.contact?.tags ?? []),
    ...((opp as any)?.tags ?? []),
  ];
  for (const t of tags) {
    const low = t.toLowerCase();
    if (low.includes("cconta") || low.includes("contable")) return "Asistente Contable";
    if (low.includes("mrk") || low.includes("marketing")) return "Marketing Digital";
    if (low.includes("excel")) return "Excel Profesional";
    if (low.includes("ofimat") || low.includes("office")) return "Ofimática";
    if (low.includes("capcut")) return "CapCut";
    if (low.includes("ia") || low.includes("artificial") || low.includes("chatgpt")) return "Inteligencia Artificial";
    if (low.includes("canva")) return "Canva & Diseño";
    if (low.includes("finanz")) return "Finanzas";
  }

  // 5. Oportunidad sólo si explícitamente contiene palabras de cursos (NUNCA nombre de estudiante)
  const oppName = (opp?.name || "").trim();
  if (
    oppName &&
    /curso|programa|taller|diplomado|marketing|mrk|excel|contab|cconta|ofimat|capcut|ia\b|artificial|canva|finanz|rmq/i.test(oppName)
  ) {
    return oppName;
  }

  return "";
}

// ---------------------------------------------------------------------------
// Almacenamiento local de pedidos editados (importes, abono, curso, citas, tareas)
// ---------------------------------------------------------------------------
export interface OrderOverrideData {
  amount?: number;
  deposit?: number;
  course?: string;
  advisor?: string;
  advisorId?: string;
  tasks?: OrderTask[];
  appointments?: OrderAppointment[];
  lastReminderAt?: string;
  remindersCount?: number;
}

const orderOverridesMap = new Map<string, OrderOverrideData>();

function getAmountOverridesFilePath(): string {
  return path.resolve(process.cwd(), ".order-amount-overrides.json");
}

function loadAmountOverrides(): Map<string, OrderOverrideData> {
  try {
    const p = getAmountOverridesFilePath();
    if (fs.existsSync(p)) {
      const data = JSON.parse(fs.readFileSync(p, "utf-8"));
      for (const [k, v] of Object.entries(data)) {
        if (typeof v === "number") {
          orderOverridesMap.set(k, { amount: v });
        } else if (v && typeof v === "object") {
          orderOverridesMap.set(k, v as OrderOverrideData);
        }
      }
    }
  } catch (err) {
    console.warn("No se pudo cargar .order-amount-overrides.json:", err);
  }
  return orderOverridesMap;
}

function saveAmountOverrides() {
  try {
    const p = getAmountOverridesFilePath();
    const obj: Record<string, OrderOverrideData> = {};
    for (const [k, v] of orderOverridesMap.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(p, JSON.stringify(obj, null, 2), "utf-8");
  } catch (err) {
    console.warn("No se pudo guardar .order-amount-overrides.json:", err);
  }
}

// Cargar al inicio
loadAmountOverrides();

function parseGhlDateTime(raw?: string): { date: string; time?: string } {
  if (!raw) return { date: "" };
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  if (match) {
    return { date: match[1]!, time: match[2] };
  }
  const dateOnly = raw.slice(0, 10);
  return { date: /^\d{4}-\d{2}-\d{2}$/.test(dateOnly) ? dateOnly : "" };
}

function findOppByOrderId(opps: RawOpportunity[], orderIdOrRawId: string): RawOpportunity | undefined {
  const cleanId = orderIdOrRawId.replace(/^#/, "").toUpperCase();
  return opps.find(
    (o) =>
      o.id === orderIdOrRawId ||
      o.id.toUpperCase().endsWith(cleanId) ||
      `#${o.id.slice(-6).toUpperCase()}` === orderIdOrRawId,
  );
}

function saveOverrideForOpp(
  orderIdOrRawId: string,
  targetOpp: RawOpportunity | undefined,
  updated: OrderOverrideData,
) {
  const key = targetOpp ? targetOpp.id : orderIdOrRawId;
  orderOverridesMap.set(key, updated);
  orderOverridesMap.set(orderIdOrRawId, updated);
  if (targetOpp) {
    orderOverridesMap.set(`#${targetOpp.id.slice(-6).toUpperCase()}`, updated);
  }
  saveAmountOverrides();
}

export async function getOrderActivity(
  orderIdOrRawId: string,
  contactIdParam?: string,
): Promise<{
  tasks: OrderTask[];
  appointments: OrderAppointment[];
  calendars: { id: string; name: string }[];
}> {
  loadAmountOverrides();
  const ds = await getDataset();
  const targetOpp = findOppByOrderId(ds.opportunities, orderIdOrRawId);
  const contactId = contactIdParam || targetOpp?.contactId || "";

  const key = targetOpp ? targetOpp.id : orderIdOrRawId;
  const existing =
    orderOverridesMap.get(key) ||
    orderOverridesMap.get(orderIdOrRawId) ||
    (targetOpp ? orderOverridesMap.get(`#${targetOpp.id.slice(-6).toUpperCase()}`) : undefined) ||
    {};

  const [ghlTasks, ghlAppts, calendars] = await Promise.all([
    contactId ? fetchContactTasks(contactId) : Promise.resolve([]),
    contactId ? fetchContactAppointments(contactId) : Promise.resolve([]),
    fetchCalendars(),
  ]);

  const mappedGhlTasks: OrderTask[] = ghlTasks.map((t) => ({
    id: `ghl-task-${t.id}`,
    ghlId: t.id,
    title: t.title,
    dueDate: t.dueDate ? t.dueDate.slice(0, 10) : undefined,
    completed: Boolean(t.completed),
  }));
  const ghlTaskIds = new Set(mappedGhlTasks.map((t) => t.ghlId));
  const localOnlyTasks = (existing.tasks ?? []).filter(
    (t) => !t.ghlId || !ghlTaskIds.has(t.ghlId),
  );
  // Evitar mostrar tareas ya borradas en GHL si tenían ghlId
  const tasks = [
    ...mappedGhlTasks,
    ...localOnlyTasks.filter((t) => !t.ghlId),
  ];

  const mappedGhlAppts: OrderAppointment[] = ghlAppts.map((a) => {
    const dt = parseGhlDateTime(a.startTime);
    return {
      id: `ghl-app-${a.id}`,
      ghlId: a.id,
      calendarId: a.calendarId,
      title: (a.title || "").trim() || "Cita agendada",
      date: dt.date || toISODate(a.startTime),
      time: dt.time,
      notes: a.notes,
      status: a.appointmentStatus,
    };
  });
  const ghlApptIds = new Set(mappedGhlAppts.map((a) => a.ghlId));
  const localOnlyAppts = (existing.appointments ?? []).filter(
    (a) => !a.ghlId || !ghlApptIds.has(a.ghlId),
  );
  const appointments = [
    ...mappedGhlAppts,
    ...localOnlyAppts.filter((a) => !a.ghlId),
  ];

  return { tasks, appointments, calendars };
}

export async function addOrUpdateOrderTask(params: {
  orderId: string;
  contactId?: string;
  task: OrderTask;
  assignedTo?: string;
}): Promise<{ ok: boolean; task: OrderTask; ghlSynced: boolean; error?: string }> {
  loadAmountOverrides();
  const ds = await getDataset();
  const targetOpp = findOppByOrderId(ds.opportunities, params.orderId);
  const contactId = params.contactId || targetOpp?.contactId || "";

  let savedTask: OrderTask = { ...params.task };
  let ghlSynced = false;
  let errorMsg: string | undefined;

  if (contactId) {
    if (savedTask.ghlId) {
      const res = await updateContactTask(contactId, savedTask.ghlId, {
        title: savedTask.title,
        dueDate: savedTask.dueDate,
        completed: savedTask.completed,
      });
      ghlSynced = res.ok;
      if (!res.ok) errorMsg = res.error;
    } else {
      const res = await createContactTask(contactId, {
        title: savedTask.title,
        dueDate: savedTask.dueDate,
        completed: savedTask.completed,
        assignedTo: params.assignedTo || targetOpp?.assignedTo || undefined,
      });
      if (res.ok && res.task?.id) {
        savedTask = {
          ...savedTask,
          id: `ghl-task-${res.task.id}`,
          ghlId: res.task.id,
        };
        ghlSynced = true;
      } else {
        errorMsg = res.error;
      }
    }
  }

  const key = targetOpp ? targetOpp.id : params.orderId;
  const existing = orderOverridesMap.get(key) || orderOverridesMap.get(params.orderId) || {};
  const currentTasks = existing.tasks ?? [];
  const idx = currentTasks.findIndex(
    (t) =>
      t.id === params.task.id ||
      (savedTask.ghlId && t.ghlId === savedTask.ghlId),
  );
  const nextTasks =
    idx >= 0
      ? currentTasks.map((t, i) => (i === idx ? savedTask : t))
      : [...currentTasks, savedTask];

  saveOverrideForOpp(params.orderId, targetOpp, { ...existing, tasks: nextTasks });
  return { ok: true, task: savedTask, ghlSynced, error: errorMsg };
}

export async function removeOrderTaskItem(params: {
  orderId: string;
  contactId?: string;
  taskId: string;
  ghlId?: string;
}): Promise<{ ok: boolean; ghlSynced: boolean; error?: string }> {
  loadAmountOverrides();
  const ds = await getDataset();
  const targetOpp = findOppByOrderId(ds.opportunities, params.orderId);
  const contactId = params.contactId || targetOpp?.contactId || "";

  let ghlSynced = false;
  let errorMsg: string | undefined;
  const ghlTaskId =
    params.ghlId ||
    (params.taskId.startsWith("ghl-task-") ? params.taskId.slice("ghl-task-".length) : undefined);

  if (contactId && ghlTaskId) {
    const res = await deleteContactTask(contactId, ghlTaskId);
    ghlSynced = res.ok;
    if (!res.ok) errorMsg = res.error;
  }

  const key = targetOpp ? targetOpp.id : params.orderId;
  const existing = orderOverridesMap.get(key) || orderOverridesMap.get(params.orderId) || {};
  const nextTasks = (existing.tasks ?? []).filter(
    (t) => t.id !== params.taskId && (!ghlTaskId || t.ghlId !== ghlTaskId),
  );
  saveOverrideForOpp(params.orderId, targetOpp, { ...existing, tasks: nextTasks });
  return { ok: true, ghlSynced, error: errorMsg };
}

export async function createOrderAppointmentItem(params: {
  orderId: string;
  contactId?: string;
  calendarId?: string;
  appointment: OrderAppointment;
  assignedUserId?: string;
}): Promise<{ ok: boolean; appointment: OrderAppointment; ghlSynced: boolean; error?: string }> {
  loadAmountOverrides();
  const ds = await getDataset();
  const targetOpp = findOppByOrderId(ds.opportunities, params.orderId);
  const contactId = params.contactId || targetOpp?.contactId || "";

  let savedApp: OrderAppointment = { ...params.appointment };
  let ghlSynced = false;
  let errorMsg: string | undefined;

  if (contactId) {
    const res = await createContactAppointment({
      contactId,
      calendarId: params.calendarId || savedApp.calendarId,
      title: savedApp.title,
      date: savedApp.date,
      time: savedApp.time,
      notes: savedApp.notes,
      assignedUserId: params.assignedUserId || targetOpp?.assignedTo || undefined,
    });
    if (res.ok && res.appointment?.id) {
      savedApp = {
        ...savedApp,
        id: `ghl-app-${res.appointment.id}`,
        ghlId: res.appointment.id,
        calendarId: res.appointment.calendarId || params.calendarId,
        status: res.appointment.appointmentStatus || "confirmed",
      };
      ghlSynced = true;
    } else {
      errorMsg = res.error;
    }
  }

  const key = targetOpp ? targetOpp.id : params.orderId;
  const existing = orderOverridesMap.get(key) || orderOverridesMap.get(params.orderId) || {};
  const nextAppts = [...(existing.appointments ?? []), savedApp];
  saveOverrideForOpp(params.orderId, targetOpp, { ...existing, appointments: nextAppts });
  return { ok: true, appointment: savedApp, ghlSynced, error: errorMsg };
}

export async function removeOrderAppointmentItem(params: {
  orderId: string;
  appointmentId: string;
  ghlId?: string;
}): Promise<{ ok: boolean; ghlSynced: boolean; error?: string }> {
  loadAmountOverrides();
  const ds = await getDataset();
  const targetOpp = findOppByOrderId(ds.opportunities, params.orderId);

  let ghlSynced = false;
  let errorMsg: string | undefined;
  const ghlEventId =
    params.ghlId ||
    (params.appointmentId.startsWith("ghl-app-")
      ? params.appointmentId.slice("ghl-app-".length)
      : undefined);

  if (ghlEventId) {
    const res = await deleteContactAppointment(ghlEventId);
    ghlSynced = res.ok;
    if (!res.ok) errorMsg = res.error;
  }

  const key = targetOpp ? targetOpp.id : params.orderId;
  const existing = orderOverridesMap.get(key) || orderOverridesMap.get(params.orderId) || {};
  const nextAppts = (existing.appointments ?? []).filter(
    (a) => a.id !== params.appointmentId && (!ghlEventId || a.ghlId !== ghlEventId),
  );
  saveOverrideForOpp(params.orderId, targetOpp, { ...existing, appointments: nextAppts });
  return { ok: true, ghlSynced, error: errorMsg };
}

export async function updateOrderDetails(
  orderIdOrRawId: string,
  details: {
    amount?: number;
    deposit?: number;
    course?: string;
    advisor?: string;
    advisorId?: string;
    tasks?: OrderTask[];
    appointments?: OrderAppointment[];
  },
): Promise<{ ok: boolean; data: OrderOverrideData; message?: string }> {
  loadAmountOverrides();
  const ds = await getDataset();

  const targetOpp = findOppByOrderId(ds.opportunities, orderIdOrRawId);
  const contactId = targetOpp?.contactId || "";

  const key = targetOpp ? targetOpp.id : orderIdOrRawId;
  const existing = orderOverridesMap.get(key) || orderOverridesMap.get(orderIdOrRawId) || {};

  // Sincronizar tareas pendientes con GoHighLevel si el contacto existe
  let syncedTasks = details.tasks;
  if (details.tasks !== undefined && contactId) {
    const updatedTasks: OrderTask[] = [];
    for (const t of details.tasks) {
      if (t.ghlId) {
        const prev = (existing.tasks ?? []).find((x) => x.ghlId === t.ghlId || x.id === t.id);
        if (!prev || prev.completed !== t.completed || prev.title !== t.title) {
          await updateContactTask(contactId, t.ghlId, {
            title: t.title,
            dueDate: t.dueDate,
            completed: t.completed,
          });
        }
        updatedTasks.push(t);
      } else {
        const res = await createContactTask(contactId, {
          title: t.title,
          dueDate: t.dueDate,
          completed: t.completed,
          assignedTo: details.advisorId || targetOpp?.assignedTo || undefined,
        });
        updatedTasks.push(
          res.ok && res.task?.id
            ? { ...t, id: `ghl-task-${res.task.id}`, ghlId: res.task.id }
            : t,
        );
      }
    }
    // Eliminar de GHL tareas que existían con ghlId y fueron quitadas
    const keptGhlIds = new Set(updatedTasks.map((t) => t.ghlId).filter(Boolean));
    for (const prev of existing.tasks ?? []) {
      if (prev.ghlId && !keptGhlIds.has(prev.ghlId)) {
        await deleteContactTask(contactId, prev.ghlId);
      }
    }
    syncedTasks = updatedTasks;
  }

  // Sincronizar citas pendientes con GoHighLevel si el contacto existe
  let syncedAppointments = details.appointments;
  if (details.appointments !== undefined && contactId) {
    const updatedAppts: OrderAppointment[] = [];
    for (const a of details.appointments) {
      if (a.ghlId) {
        updatedAppts.push(a);
      } else {
        const res = await createContactAppointment({
          contactId,
          calendarId: a.calendarId,
          title: a.title,
          date: a.date,
          time: a.time,
          notes: a.notes,
          assignedUserId: details.advisorId || targetOpp?.assignedTo || undefined,
        });
        updatedAppts.push(
          res.ok && res.appointment?.id
            ? {
                ...a,
                id: `ghl-app-${res.appointment.id}`,
                ghlId: res.appointment.id,
                calendarId: res.appointment.calendarId || a.calendarId,
                status: res.appointment.appointmentStatus || "confirmed",
              }
            : a,
        );
      }
    }
    const keptApptGhlIds = new Set(updatedAppts.map((a) => a.ghlId).filter(Boolean));
    for (const prev of existing.appointments ?? []) {
      if (prev.ghlId && !keptApptGhlIds.has(prev.ghlId)) {
        await deleteContactAppointment(prev.ghlId);
      }
    }
    syncedAppointments = updatedAppts;
  }

  const updated: OrderOverrideData = {
    ...existing,
    ...(details.amount !== undefined ? { amount: details.amount } : {}),
    ...(details.deposit !== undefined ? { deposit: details.deposit } : {}),
    ...(details.course !== undefined ? { course: details.course } : {}),
    ...(details.advisor !== undefined ? { advisor: details.advisor } : {}),
    ...(details.advisorId !== undefined ? { advisorId: details.advisorId } : {}),
    ...(syncedTasks !== undefined ? { tasks: syncedTasks } : {}),
    ...(syncedAppointments !== undefined ? { appointments: syncedAppointments } : {}),
  };

  saveOverrideForOpp(orderIdOrRawId, targetOpp, updated);
  if (targetOpp) {
    if (details.amount !== undefined) targetOpp.monetaryValue = details.amount;
    if (details.course) targetOpp.name = `${details.course} - ${targetOpp.contactName || "Venta"}`;
    if (details.advisorId !== undefined) targetOpp.assignedTo = details.advisorId || null;
  }

  // Si encontramos la oportunidad en la subcuenta de GHL, intentar sincronizar con la API remota
  if (targetOpp) {
    try {
      const updatesPayload: any = {};
      if (details.amount !== undefined) updatesPayload.monetaryValue = details.amount;
      if (details.course) updatesPayload.name = `${details.course} - ${targetOpp.contactName || "Venta"}`;
      if (details.advisorId !== undefined) updatesPayload.assignedTo = details.advisorId || null;
      if (Object.keys(updatesPayload).length > 0) {
        await updateOpportunityDetails(targetOpp.id, updatesPayload);
      }
    } catch (e) {
      console.warn("Sincronización remota con GHL falló o es de solo lectura, override local aplicado.");
    }
  }

  return { ok: true, data: updated };
}

export async function updateOrderAmount(
  orderIdOrRawId: string,
  newAmount: number,
): Promise<{ ok: boolean; amount: number; message?: string }> {
  const res = await updateOrderDetails(orderIdOrRawId, { amount: newAmount });
  return { ok: res.ok, amount: res.data.amount ?? newAmount };
}

export async function sendOrderPaymentReminder(params: {
  orderId: string;
  contactId?: string;
  phone?: string;
  message: string;
}): Promise<{
  ok: boolean;
  sentVia: "ghl" | "mock";
  messageId?: string;
  lastReminderAt?: string;
  remindersCount?: number;
  error?: string;
}> {
  loadAmountOverrides();
  const ds = await getDataset();

  const cleanId = params.orderId.replace(/^#/, "").toUpperCase();
  const targetOpp = ds.opportunities.find(
    (o) =>
      o.id === params.orderId ||
      o.id.toUpperCase().endsWith(cleanId) ||
      `#${o.id.slice(-6).toUpperCase()}` === params.orderId,
  );

  const resolvedContactId = params.contactId || targetOpp?.contactId || "";
  const contact = resolvedContactId
    ? ds.contacts.find((c) => c.id === resolvedContactId) || (targetOpp as any)?.contact
    : undefined;
  const resolvedPhone = params.phone?.trim() || contact?.phone || "";

  if (!resolvedPhone && ds.opportunities.length > 0) {
    return {
      ok: false,
      sentVia: "ghl",
      error: "El cliente no tiene un número de teléfono registrado para recibir SMS.",
    };
  }

  let sentVia: "ghl" | "mock" = "mock";
  let messageId: string | undefined;

  if (ds.opportunities.length > 0 && resolvedContactId) {
    const smsRes = await sendContactSms(resolvedContactId, params.message);
    if (!smsRes.ok) {
      return {
        ok: false,
        sentVia: "ghl",
        error: smsRes.error || "La API de GoHighLevel rechazó el envío del SMS.",
      };
    }
    sentVia = "ghl";
    messageId = smsRes.messageId;
  }

  const key = targetOpp ? targetOpp.id : params.orderId;
  const existing = orderOverridesMap.get(key) || orderOverridesMap.get(params.orderId) || {};
  const lastReminderAt = new Date().toISOString();
  const remindersCount = (existing.remindersCount ?? 0) + 1;
  const updated: OrderOverrideData = {
    ...existing,
    lastReminderAt,
    remindersCount,
  };
  orderOverridesMap.set(key, updated);
  orderOverridesMap.set(params.orderId, updated);
  if (targetOpp) {
    orderOverridesMap.set(`#${targetOpp.id.slice(-6).toUpperCase()}`, updated);
  }
  saveAmountOverrides();

  return {
    ok: true,
    sentVia,
    messageId,
    lastReminderAt,
    remindersCount,
  };
}

export async function getOrdersData(): Promise<Order[]> {
  loadAmountOverrides();
  const ds = await getDataset();
  if (ds.opportunities.length === 0) {
    return mockOrders.map((o) => {
      const override = orderOverridesMap.get(o.id) ?? orderOverridesMap.get(o.id.replace(/^#/, ""));
      const amount = override?.amount !== undefined ? override.amount : o.amount;
      const deposit = override?.deposit !== undefined ? override.deposit : amount;
      const saldo = Math.max(0, amount - deposit);
      return {
        ...o,
        amount,
        deposit,
        saldo,
        course: override?.course || o.course,
        advisor: override?.advisor || o.advisor,
        advisorId: override?.advisorId || o.advisorId,
        tasks: override?.tasks || o.tasks || [],
        appointments: override?.appointments || o.appointments || [],
      };
    });
  }
  const contactById = new Map(ds.contacts.map((c) => [c.id, c]));
  const userNames = new Map(ds.users.map((u) => [u.id, u.name || u.email || "Sin asignar"]));
  const mapping = getFieldMappings();

  const salesOppsBase = ds.salesPipelineId
    ? ds.opportunities.filter((o) => o.pipelineId === ds.salesPipelineId)
    : ds.opportunities;

  // Incluir también oportunidades ganadas en otros pipelines si el contacto no está ya en salesOppsBase
  const salesContactIds = new Set(salesOppsBase.map((o) => o.contactId).filter(Boolean));
  const extraWonOpps = ds.salesPipelineId
    ? ds.opportunities.filter(
        (o) =>
          o.pipelineId !== ds.salesPipelineId &&
          isWonOppStatus(o.status) &&
          (!o.contactId || !salesContactIds.has(o.contactId)),
      )
    : [];
  const salesOpps = [...salesOppsBase, ...extraWonOpps];

  const maxWonValueByContact = new Map<string, number>();
  for (const o of ds.opportunities) {
    if (!o.contactId || !isWonOppStatus(o.status)) continue;
    const val = parseMoney(o.monetaryValue);
    if (val > (maxWonValueByContact.get(o.contactId) ?? 0)) {
      maxWonValueByContact.set(o.contactId, val);
    }
  }

  const statusMap = (raw?: string): OrderStatus => {
    const s = (raw ?? "").toLowerCase();
    if (s.includes("won") || s.includes("gan") || s.includes("closed") || s.includes("pag"))
      return "Pagado";
    if (s.includes("lost") || s.includes("perd") || s.includes("fail")) return "Fallido";
    if (s.includes("refund") || s.includes("reemb")) return "Reembolsado";
    return "Pendiente";
  };

  return salesOpps
    .flatMap((o): Order[] => {
      const contact = (o.contactId ? contactById.get(o.contactId) : undefined) || (o as any).contact;
      const maxWonVal = o.contactId ? maxWonValueByContact.get(o.contactId) : undefined;
      const oppForCalc =
        maxWonVal && !parseMoney(o.monetaryValue) ? { ...o, monetaryValue: maxWonVal } : o;

      const naturalCourseName = extractContactCourse(contact, oppForCalc, mapping);
      const displayId = `#${o.id.slice(-6).toUpperCase()}`;

      const override =
        orderOverridesMap.get(o.id) ??
        orderOverridesMap.get(displayId) ??
        orderOverridesMap.get(displayId.replace(/^#/, ""));

      // Resolver total, abono y saldo con la misma lógica exacta que Consolidados (resolveCourseAndPayment)
      const resolved = contact ? resolveCourseAndPayment(contact, oppForCalc, mapping) : null;
      const naturalTotal = resolved ? resolved.total : parseMoney(oppForCalc.monetaryValue);
      const naturalDeposit = resolved
        ? resolved.deposit
        : isWonOppStatus(o.status)
          ? naturalTotal
          : 0;

      const totalAmount =
        override?.amount !== undefined ? override.amount : naturalTotal;

      const deposit =
        override?.deposit !== undefined ? override.deposit : naturalDeposit;

      const saldo = Math.max(0, totalAmount - deposit);

      // Excluir oportunidades abiertas/no ganadas en $0 sin monto ni pagos reales
      if (!isWonOppStatus(o.status) && totalAmount === 0 && deposit === 0 && saldo === 0 && !override) {
        return [];
      }

      const finalCourse = override?.course || naturalCourseName;

      // Resolver asesor asignado (override o natural de oportunidad/contacto)
      const ownerRaw = findField(contact?.customFields, mapping, "owner", [
        "propietario",
        "asesor",
        "responsable",
      ]);
      const naturalAssignedId = o.assignedTo ?? contact?.assignedTo ?? null;
      const naturalAdvisorName =
        ownerRaw ||
        (naturalAssignedId ? (userNames.get(naturalAssignedId) ?? "Sin asignar") : "Sin asignar");

      const finalAdvisor = override?.advisor || naturalAdvisorName;
      const finalAdvisorId = override?.advisorId ?? naturalAssignedId;

      const baseStatus = statusMap(o.status);
      const effectiveStatus: OrderStatus =
        baseStatus === "Reembolsado"
          ? "Reembolsado"
          : baseStatus === "Fallido"
            ? "Fallido"
            : saldo > 0
              ? "Pendiente"
              : baseStatus === "Pendiente" && totalAmount === 0 && deposit === 0
                ? "Pendiente"
                : "Pagado";

      const oppClosed = isWonOppStatus(o.status) || isLostOppStatus(o.status);
      const effectiveDate = toISODate(
        oppClosed
          ? (o.lastStatusChangeAt || o.updatedAt || o.createdAt)
          : (o.createdAt || o.updatedAt),
      );

      const contactPhone =
        contact?.phone ||
        (Array.isArray((o as any).relations) ? (o as any).relations[0]?.phone : "") ||
        "";

      const order: Order = {
        id: displayId,
        rawId: o.id,
        contactId: o.contactId || contact?.id,
        customer: o.contactName || (contact ? fullName(contact) : "—"),
        email: contact?.email ?? "",
        phone: contactPhone,
        date: effectiveDate,
        amount: totalAmount,
        deposit,
        saldo,
        status: effectiveStatus,
        items: 1,
        advisor: finalAdvisor,
        advisorId: finalAdvisorId ?? undefined,
        tasks: override?.tasks ?? [],
        appointments: override?.appointments ?? [],
        lastReminderAt: override?.lastReminderAt,
        remindersCount: override?.remindersCount ?? 0,
      };
      if (finalCourse) order.course = finalCourse;
      return [order];
    })
    .filter((o) => o.date)
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

export async function getAdvisorsData(): Promise<NormalizedAdvisor[]> {
  const ds = await getDataset();
  if (ds.users.length === 0) {
    const mockAdvisors = getAdvisors();
    return mockAdvisors.map((a): NormalizedAdvisor => ({
      id: a.id,
      name: a.name,
      email: a.email,
      region: a.region,
      avatarColor: a.avatarColor,
      assignedLeadIds: a.assignedLeadIds,
      salesAmount: a.salesAmount,
    }));
  }
  const normalizedLeads = await getLeadsData();

  return ds.users.map((u, i): NormalizedAdvisor => {
    const assigned = normalizedLeads.filter(
      (l) => (l.oppAssignedTo || l.assignedTo) === u.id,
    );
    const salesAmount = assigned
      .filter((l) =>
        l.oppStatus ? isWonOppStatus(l.oppStatus) : l.status === "Calificado",
      )
      .reduce((s, l) => s + Number(l.deposit ?? l.total ?? 0), 0);
    return {
      id: u.id,
      name: u.name || `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim() || u.email || "Asesor",
      email: u.email ?? "",
      region: "",
      avatarColor: AVATAR_COLORS[i % AVATAR_COLORS.length] ?? "var(--color-primary)",
      assignedLeadIds: assigned.map((l) => l.id),
      salesAmount,
    };
  });
}

/** Lista de campos personalizados disponibles en la subcuenta (para mapeo). */
export async function getCustomFieldsList(): Promise<{ id: string; name: string }[]> {
  const fields = await safe(fetchCustomFields(), [] as any[]);
  return fields
    .map((f: any) => ({ id: f.id, name: f.name }))
    .sort((a: any, b: any) => a.name.localeCompare(b.name));
}

/** Datos combinados para el dashboard principal. */
export async function getDashboardData() {
  const [leads, customers, orders, advisors] = await Promise.all([
    getLeadsData(),
    getCustomersData(),
    getOrdersData(),
    getAdvisorsData(),
  ]);
  return { leads, customers, orders, advisors };
}

/**
 * Estado de las fuentes de datos: cuáles fallaron al cargar.
 * Lo consume el banner de advertencia de la UI.
 */
export async function getSourceStatus(): Promise<{
  failedSources: string[];
  fetchedAt: number;
}> {
  const ds = await getDataset();
  return { failedSources: ds.failedSources, fetchedAt: ds.fetchedAt };
}

// Limpia el cache (útil para forzar refresco manual).
export function clearGhlCache() {
  cache = null;
  inflight = null;
}
