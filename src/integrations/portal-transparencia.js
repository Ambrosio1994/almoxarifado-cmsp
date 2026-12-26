import { dateKeyInTimeZone, DEFAULT_BUSINESS_TIME_ZONE } from "../domain/processos.js";

const DEFAULT_BASE_URL = "https://api.portaldatransparencia.gov.br/api-de-dados";
const DEFAULT_GESTAO = "00001";
const DEFAULT_OBSERVACAO_FILTER = "CMSP";
const DEFAULT_SYNC_HOUR = 8;
const DEFAULT_SYNC_MINUTE = 0;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RANGE_DAYS = 31;
const DEFAULT_MAX_PAGES_PER_DAY = 50;

function operationalError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function parseBoundedInteger(value, fallback, min, max) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return fallback;
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function parsePositiveInteger(value, fallback) {
  return parseBoundedInteger(value, fallback, 1, Number.MAX_SAFE_INTEGER);
}

function normalizeText(value = "") {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function isValidIsoDate(value = "") {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const timestamp = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(timestamp).toISOString().slice(0, 10) === value;
}

function isoDateToUtcMs(isoDate) {
  const [year, month, day] = isoDate.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

function shiftIsoDate(isoDate, deltaDays) {
  const date = new Date(isoDateToUtcMs(isoDate));
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

function zonedDateTimeParts(date, timeZone = DEFAULT_BUSINESS_TIME_ZONE) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second)
  };
}

function zonedDateTimeToUtcMs({ year, month, day, hour, minute, second = 0 }, timeZone = DEFAULT_BUSINESS_TIME_ZONE) {
  let guess = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  for (let iteration = 0; iteration < 2; iteration += 1) {
    const actual = zonedDateTimeParts(new Date(guess), timeZone);
    const actualAsUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second, 0);
    const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, 0);
    const delta = targetAsUtc - actualAsUtc;
    if (delta === 0) break;
    guess += delta;
  }
  return guess;
}

export function resolvePortalTransparenciaConfig(env = process.env) {
  const apiKey = String(env.PORTAL_TRANSPARENCIA_API_KEY || "").trim();
  const unidadeGestora = String(env.PORTAL_TRANSPARENCIA_UG || "").replace(/\D/g, "");
  const gestao = String(env.PORTAL_TRANSPARENCIA_GESTAO || DEFAULT_GESTAO).replace(/\D/g, "") || DEFAULT_GESTAO;
  const baseUrl = String(env.PORTAL_TRANSPARENCIA_API_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, "") || DEFAULT_BASE_URL;
  const hasCustomObservacaoFilter = Object.prototype.hasOwnProperty.call(env, "PORTAL_TRANSPARENCIA_OBSERVACAO_FILTER")
    && env.PORTAL_TRANSPARENCIA_OBSERVACAO_FILTER !== undefined;
  const observacaoFilter = hasCustomObservacaoFilter
    ? String(env.PORTAL_TRANSPARENCIA_OBSERVACAO_FILTER).trim()
    : DEFAULT_OBSERVACAO_FILTER;
  const syncHour = parseBoundedInteger(env.PORTAL_TRANSPARENCIA_SYNC_HOUR, DEFAULT_SYNC_HOUR, 0, 23);
  const syncMinute = parseBoundedInteger(env.PORTAL_TRANSPARENCIA_SYNC_MINUTE, DEFAULT_SYNC_MINUTE, 0, 59);
  const timeoutMs = parsePositiveInteger(env.PORTAL_TRANSPARENCIA_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const maxRangeDays = parsePositiveInteger(env.PORTAL_TRANSPARENCIA_MAX_RANGE_DAYS, DEFAULT_MAX_RANGE_DAYS);
  const maxPagesPerDay = parsePositiveInteger(env.PORTAL_TRANSPARENCIA_MAX_PAGES_PER_DAY, DEFAULT_MAX_PAGES_PER_DAY);
  const configured = Boolean(apiKey && /^\d{6}$/.test(unidadeGestora));

  return {
    apiKey,
    unidadeGestora,
    gestao,
    baseUrl,
    observacaoFilter,
    syncHour,
    syncMinute,
    timeoutMs,
    maxRangeDays,
    maxPagesPerDay,
    configured
  };
}

export function defaultAutomatedDateRange(now = new Date(), timeZone = DEFAULT_BUSINESS_TIME_ZONE) {
  const today = dateKeyInTimeZone(now, timeZone);
  if (!today) throw operationalError("Nao foi possivel determinar a data atual para consulta.", 500);
  return {
    dataInicio: shiftIsoDate(today, -1),
    dataFim: today
  };
}

export function enumerateDateRange(
  dataInicio,
  dataFim,
  { maxRangeDays = DEFAULT_MAX_RANGE_DAYS, today = dateKeyInTimeZone(new Date(), DEFAULT_BUSINESS_TIME_ZONE) } = {}
) {
  const start = String(dataInicio || "").trim();
  const end = String(dataFim || "").trim();
  if (!isValidIsoDate(start) || !isValidIsoDate(end)) {
    throw operationalError("Informe datas inicial e final validas no formato AAAA-MM-DD.", 400);
  }
  if (start > end) {
    throw operationalError("A data inicial nao pode ser posterior a data final.", 400);
  }
  if (today && (start > today || end > today)) {
    throw operationalError("O periodo de consulta nao pode conter datas futuras.", 400);
  }
  const spanDays = Math.floor((isoDateToUtcMs(end) - isoDateToUtcMs(start)) / 86_400_000) + 1;
  if (spanDays > maxRangeDays) {
    throw operationalError(`O periodo maximo permitido para consulta e de ${maxRangeDays} dias.`, 400);
  }

  const dates = [];
  for (let index = 0; index < spanDays; index += 1) {
    dates.push(shiftIsoDate(start, index));
  }
  return dates;
}

export function formatDateBr(isoDate = "") {
  const text = String(isoDate || "").trim();
  if (!isValidIsoDate(text)) return "";
  const [year, month, day] = text.split("-");
  return `${day}/${month}/${year}`;
}

export function parseDateBrToIso(value = "") {
  const text = String(value || "").trim();
  if (!text) return "";
  const brMatch = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (brMatch) {
    const candidate = `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
    return isValidIsoDate(candidate) ? candidate : "";
  }
  const isoMatch = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) {
    return isValidIsoDate(isoMatch[1]) ? isoMatch[1] : "";
  }
  return "";
}

export function nextDailyRunTarget(
  now = new Date(),
  hour = DEFAULT_SYNC_HOUR,
  minute = DEFAULT_SYNC_MINUTE,
  timeZone = DEFAULT_BUSINESS_TIME_ZONE,
  { minLeadMs = 0 } = {}
) {
  const current = now instanceof Date ? now : new Date(now);
  const lead = Math.max(0, Number(minLeadMs) || 0);
  const reference = new Date(current.getTime() + lead);
  const local = zonedDateTimeParts(reference, timeZone);
  const referenceIso = `${String(local.year).padStart(4, "0")}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`;
  const alreadyPassed = local.hour > hour || (local.hour === hour && local.minute >= minute);
  const targetIso = alreadyPassed ? shiftIsoDate(referenceIso, 1) : referenceIso;
  const [year, month, day] = targetIso.split("-").map(Number);
  const targetUtcMs = zonedDateTimeToUtcMs({ year, month, day, hour, minute, second: 0 }, timeZone);
  return {
    targetUtcMs,
    nextRunAt: new Date(targetUtcMs).toISOString(),
    delayMs: Math.max(1000, targetUtcMs - current.getTime())
  };
}

export function msUntilNextDailyRun(
  now = new Date(),
  hour = DEFAULT_SYNC_HOUR,
  minute = DEFAULT_SYNC_MINUTE,
  timeZone = DEFAULT_BUSINESS_TIME_ZONE
) {
  return nextDailyRunTarget(now, hour, minute, timeZone).delayMs;
}

export function parseBrazilianNumber(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : 0;
  }
  const raw = String(value ?? "").trim().replace(/^R\$\s*/i, "").replace(/\s+/g, "");
  if (!raw || raw === "-" || raw.startsWith("-")) return 0;
  let normalized = raw;
  if (normalized.includes(",")) {
    normalized = normalized.replace(/\./g, "").replace(",", ".");
  } else if (/^\d{1,3}(\.\d{3})+$/.test(normalized)) {
    normalized = normalized.replace(/\./g, "");
  }
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 100) / 100;
}

export function extractCommitmentNumber(doc = {}) {
  if (!doc || typeof doc !== "object") return "";
  const candidates = [doc.documentoResumido, doc.numero, doc.documento, doc.codigo];
  for (const candidate of candidates) {
    const text = String(candidate || "").trim().toUpperCase();
    if (!text) continue;
    const match = text.match(/(\d{4}NE\d{1,12})/);
    if (match) return match[1].slice(0, 20);
  }
  return "";
}

const ACCEPTED_ORIGINAL_ESPECIES = new Set(["", "original", "nao se aplica"]);

export function isOriginalEmpenhoDocument(doc = {}) {
  if (!doc || typeof doc !== "object") return false;
  if (!extractCommitmentNumber(doc)) return false;
  const especie = normalizeText(doc.especie || "");
  return ACCEPTED_ORIGINAL_ESPECIES.has(especie);
}

export function matchesObservacaoFilter(doc = {}, filter = DEFAULT_OBSERVACAO_FILTER) {
  const normalizedFilter = normalizeText(filter);
  if (!normalizedFilter) return true;
  const observacao = normalizeText(doc?.observacao || "");
  return observacao.includes(normalizedFilter);
}

const PLACEHOLDER_PROCESS_NUMBERS = new Set([
  "sem informacao",
  "nao informado",
  "n/a",
  "na",
  "nenhum",
  "nenhuma"
]);

function sanitizePortalProcessNumber(value = "") {
  const text = String(value || "").trim().replace(/\s+/g, " ");
  if (!text || !/[a-z0-9]/i.test(text)) return "";
  if (PLACEHOLDER_PROCESS_NUMBERS.has(normalizeText(text))) return "";
  const digits = text.replace(/\D/g, "");
  if (digits.length === 17) {
    return `${digits.slice(0, 5)}.${digits.slice(5, 11)}/${digits.slice(11, 15)}-${digits.slice(15)}`;
  }
  return text.slice(0, 20);
}

export function mapPortalDocumentToProcessInput(
  doc = {},
  { today = dateKeyInTimeZone(new Date(), DEFAULT_BUSINESS_TIME_ZONE) } = {}
) {
  const numeroEmpenho = extractCommitmentNumber(doc);
  const numeroProcesso = sanitizePortalProcessNumber(doc.processo || doc.numeroProcesso || "");
  const fornecedor = String(doc.nomeFavorecido || doc.favorecido || "").trim().slice(0, 100);
  const cnpj = String(doc.codigoFavorecido || doc.cnpjCpfFavorecido || "").trim().slice(0, 18);
  const rawDate = parseDateBrToIso(doc.data || doc.dataEmissao || "");
  const dataProcesso = rawDate && (!today || rawDate <= today) ? rawDate : "";
  const rawDescription = String(doc.observacao || doc.elementoDespesa || doc.subitem || "").trim().replace(/\s+/g, " ");
  const descricao = (rawDescription || `Empenho ${numeroEmpenho}`).slice(0, 100);
  const valorUnitario = parseBrazilianNumber(doc.valor);

  return {
    numeroEmpenho,
    numeroProcesso,
    fornecedor,
    cnpj,
    tipoObjeto: "material",
    acompanhamentoServico: "entrega",
    dataProcesso,
    materiais: [
      {
        descricao,
        valorUnitario,
        quantidade: 1
      }
    ]
  };
}

export async function fetchEmpenhosPorPeriodo({
  dataInicio,
  dataFim,
  config,
  fetchImpl = globalThis.fetch,
  today = dateKeyInTimeZone(new Date(), DEFAULT_BUSINESS_TIME_ZONE),
  retryDelayMs = 400
}) {
  if (!config?.configured) {
    throw operationalError("Integracao com o Portal da Transparencia nao esta configurada.", 503);
  }
  if (typeof fetchImpl !== "function") {
    throw operationalError("Cliente HTTP indisponivel para consultar o Portal da Transparencia.", 500);
  }

  const diasConsultados = enumerateDateRange(dataInicio, dataFim, {
    maxRangeDays: config.maxRangeDays,
    today
  });
  const documentos = [];

  for (const day of diasConsultados) {
    const dataEmissaoBr = formatDateBr(day);
    const seenKeysForDay = new Set();

    for (let page = 1; page <= config.maxPagesPerDay; page += 1) {
      const endpoint = `${config.baseUrl}/despesas/documentos?unidadeGestora=${encodeURIComponent(config.unidadeGestora)}&gestao=${encodeURIComponent(config.gestao)}&dataEmissao=${encodeURIComponent(dataEmissaoBr)}&fase=1&pagina=${page}`;
      let response;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
        try {
          response = await fetchImpl(endpoint, {
            method: "GET",
            headers: {
              Accept: "application/json",
              "chave-api-dados": config.apiKey
            },
            signal: controller.signal
          });
          break;
        } catch (error) {
          if (error?.name === "AbortError") {
            throw operationalError("Tempo limite excedido ao consultar a API do Portal da Transparencia.", 502);
          }
          if (attempt === 0) {
            if (retryDelayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            }
            continue;
          }
          throw operationalError("Nao foi possivel conectar a API do Portal da Transparencia.", 502);
        } finally {
          clearTimeout(timeout);
        }
      }

      if (response.status === 401 || response.status === 403) {
        throw operationalError("Chave de API do Portal da Transparencia invalida ou sem permissao.", 502);
      }
      if (response.status === 429) {
        throw operationalError("Limite de requisicoes da API do Portal da Transparencia atingido. Tente novamente em instantes.", 429);
      }
      if (!response.ok) {
        throw operationalError(`Falha ao consultar a API do Portal da Transparencia (HTTP ${response.status}).`, 502);
      }

      let payload;
      try {
        payload = await response.json();
      } catch {
        throw operationalError("Resposta invalida recebida da API do Portal da Transparencia.", 502);
      }
      if (!Array.isArray(payload)) {
        throw operationalError("Formato inesperado recebido da API do Portal da Transparencia.", 502);
      }
      if (payload.length === 0) break;

      let addedOnPage = 0;
      for (const doc of payload) {
        const key = String(doc?.documento || doc?.documentoResumido || doc?.codigo || JSON.stringify(doc));
        if (seenKeysForDay.has(key)) continue;
        seenKeysForDay.add(key);
        documentos.push(doc);
        addedOnPage += 1;
      }
      if (addedOnPage === 0) break;
    }
  }

  return {
    diasConsultados,
    documentos
  };
}
