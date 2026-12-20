import { createCounterDefaults } from './client/src/lib/counterDefaults';
import express, { Request, Response } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createNativeHandlers, recoverNativeStorage } from './server/native-windows/native-endpoints.mjs';
import { isNativeRoute, registerNativeRoutes } from './server/native-windows/native-route-policy.mjs';
import { createClippFiscalReader } from './server/native-windows/clipp-fiscal-readonly.mjs';
import { createClippPriceService } from './server/native-windows/clipp-price-service.mjs';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clippEnvPath = [
  path.resolve(process.cwd(), '.env.clipp'),
  path.resolve(__dirname, '.env.clipp'),
  path.resolve(__dirname, '..', '.env.clipp'),
].find((candidate) => fs.existsSync(candidate));
if (clippEnvPath) dotenv.config({ path: clippEnvPath, override: false });

const app = express();
const DEBUG_SYNC = process.env.DEBUG_SYNC === '1';
const NET_DIAG = process.env.NET_DIAG === '1';
const SYNC_TOKEN = process.env.SYNC_TOKEN || '';
const CLOUD_SYNC_URL = process.env.CLOUD_SYNC_URL || '';
const CLOUD_SYNC_TOKEN = process.env.CLOUD_SYNC_TOKEN || '';
const ENABLE_CLOUD_PUSH = process.env.ENABLE_CLOUD_PUSH === '1';
const CLOUD_KEEPALIVE_MS = Math.max(
  60_000,
  Number(process.env.CLOUD_KEEPALIVE_MS || 4 * 60_000),
);
const normalizeAuthValue = (v: unknown) =>
  String(v ?? '')
    .trim()
    .replace(/^["']+|["']+$/g, '');

const WEB_LOGIN_USER = normalizeAuthValue(process.env.WEB_LOGIN_USER || '');
const WEB_LOGIN_PASS = normalizeAuthValue(process.env.WEB_LOGIN_PASS || '');
const APP_BYPASS_TOKEN = process.env.APP_BYPASS_TOKEN || '';
const SESSION_COOKIE = 'danado_session';
const LOGS_DIR = path.resolve(process.cwd(), 'data', 'logs');
const SYNC_AUDIT_FILE = path.resolve(process.cwd(), 'data', 'sync-audit.log');
const CAIXA_MOVEMENTS_FILE = path.resolve(process.cwd(), 'data', 'caixa-movements.log');
const PURCHASE_MOVEMENTS_FILE = path.resolve(process.cwd(), 'data', 'purchase-movements.log');
const MORNING_PANEL_START_HOUR = 19;
const MORNING_PANEL_END_HOUR = 10;
const AUTO_SALES_LOGIN_IPS = new Set(['192.168.0.13', '192.168.0.14']);
const NATIVE_SESSION_SECRET = process.env.NATIVE_SESSION_SECRET
  ? createHash('sha256').update(process.env.NATIVE_SESSION_SECRET).digest()
  : randomBytes(32);

const normalizeKey = (value: any) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();

const purchaseEntrySignature = (entry: any) => {
  const amount = Number(entry?.amount || 0).toFixed(2);
  return [
    entry?.dueDate || '',
    normalizeKey(entry?.group),
    normalizeKey(entry?.supplier),
    normalizeKey(entry?.documentNumber),
    entry?.issueDate || '',
    normalizeKey(entry?.installments),
    amount,
    entry?.paidDate || '',
    normalizeKey(entry?.financialInstitution),
  ].join('|');
};

const mergePurchaseEntries = (current: Record<string, any[]> = {}, incoming: Record<string, any[]> = {}) => {
  const out: Record<string, any[]> = { ...current };
  // Para compras, os meses enviados pelo cliente devem substituir o mês no servidor.
  // Isso permite editar/excluir/limpar sem "voltar" após F5.
  Object.keys(incoming || {}).forEach((monthKey) => {
    const nextMonth = Array.isArray(incoming?.[monthKey]) ? incoming[monthKey] : [];
    const map = new Map<string, any>();
    nextMonth.forEach((entry) => {
      map.set(purchaseEntrySignature(entry), entry);
    });
    out[monthKey] = Array.from(map.values());
  });
  return out;
};

const mergeUniqueList = (a: string[] = [], b: string[] = []) => {
  const seen = new Set<string>();
  const out: string[] = [];
  [...a, ...b].forEach((item) => {
    const key = normalizeKey(item);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(String(item).trim());
  });
  return out;
};

const uniqueNormalizedList = (list: string[] = []) => {
  const seen = new Set<string>();
  const out: string[] = [];
  list.forEach((item) => {
    const key = normalizeKey(item);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(String(item).trim());
  });
  return out;
};

const sanitizePurchaseSupplierDifTypes = (input: unknown): Record<string, 'D' | 'I' | 'F'> => {
  const out: Record<string, 'D' | 'I' | 'F'> = {};
  if (!input || typeof input !== 'object') return out;

  Object.entries(input as Record<string, unknown>).forEach(([key, value]) => {
    const normalizedKey = normalizeKey(String(key || ''));
    const type = String(value ?? '').trim().toUpperCase();
    if (normalizedKey && (type === 'D' || type === 'I' || type === 'F')) {
      out[normalizedKey] = type;
    }
  });

  return out;
};

const sanitizePurchaseHistoryForServer = (incoming: any[] = [], current: any[] = []) => {
  const merged = new Map<string, any>();
  [...(current || []), ...(incoming || [])].forEach((item: any) => {
    if (!item || !item.timestamp || !item.description) return;
    const clean = {
      id: sanitizeLogText(item.id || `${item.timestamp}_${Math.random().toString(36).slice(2, 8)}`),
      timestamp: Number(item.timestamp) || Date.now(),
      action: ['add', 'edit', 'transfer', 'paid', 'delete', 'import'].includes(item.action) ? item.action : 'edit',
      description: sanitizeLogText(item.description),
      entryId: item.entryId ? sanitizeLogText(item.entryId) : undefined,
      dueDate: item.dueDate ? sanitizeLogText(item.dueDate) : undefined,
      oldDueDate: item.oldDueDate ? sanitizeLogText(item.oldDueDate) : undefined,
      newDueDate: item.newDueDate ? sanitizeLogText(item.newDueDate) : undefined,
      supplier: item.supplier ? sanitizeLogText(item.supplier) : undefined,
      amount: Number.isFinite(Number(item.amount)) ? Number(item.amount) : undefined,
    };
    const key = clean.id || `${clean.timestamp}|${clean.action}|${clean.description}`;
    merged.set(key, clean);
  });
  return Array.from(merged.values())
    .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0))
    .slice(0, 200);
};

const sanitizePurchaseOptionsForServer = (incoming: any = {}, current: any = {}) => {
  const hasIncomingMap = Object.prototype.hasOwnProperty.call(incoming || {}, 'supplierDifTypes');
  const hasIncomingHistory = Object.prototype.hasOwnProperty.call(incoming || {}, 'purchaseHistory');
  return {
    groups: uniqueNormalizedList(incoming?.groups || []),
    suppliers: uniqueNormalizedList(incoming?.suppliers || []),
    institutions: uniqueNormalizedList(incoming?.institutions || []),
    supplierDifTypes: hasIncomingMap
      ? sanitizePurchaseSupplierDifTypes(incoming?.supplierDifTypes)
      : sanitizePurchaseSupplierDifTypes(current?.supplierDifTypes),
    purchaseHistory: hasIncomingHistory
      ? sanitizePurchaseHistoryForServer(incoming?.purchaseHistory || [], current?.purchaseHistory || [])
      : sanitizePurchaseHistoryForServer(current?.purchaseHistory || [], []),
  };
};

const getLocalDateString = (date = new Date()) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const getLocalDateTimeString = (date = new Date()) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  const millis = String(date.getMilliseconds()).padStart(3, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}.${millis}`;
};

const normalizeClientIp = (value: any) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const first = raw.split(',')[0].trim();
  return first
    .replace(/^::ffff:/, '')
    .replace(/^::1$/, '127.0.0.1')
    .replace(/^0:0:0:0:0:ffff:/, '');
};

const getClientIp = (req: Request) => {
  return normalizeClientIp(
    req.headers['x-real-ip'] ||
    req.headers['x-forwarded-for'] ||
    req.socket.remoteAddress ||
    req.ip
  );
};

const isHourInsideSpecialWindow = (hour: number) => {
  if (MORNING_PANEL_START_HOUR < MORNING_PANEL_END_HOUR) {
    return hour >= MORNING_PANEL_START_HOUR && hour < MORNING_PANEL_END_HOUR;
  }
  return hour >= MORNING_PANEL_START_HOUR || hour < MORNING_PANEL_END_HOUR;
};

const isFechamentoPreviousDayWindow = (hour: number) => hour < MORNING_PANEL_END_HOUR;

const mergeStoreBranch = (
  currentValue: Record<string, any> = {},
  incomingValue: Record<string, any> = {},
): Record<string, any> => {
  const next = { ...(currentValue || {}) };
  Object.entries(incomingValue || {}).forEach(([storeId, storePayload]) => {
    if (storePayload && typeof storePayload === 'object' && !Array.isArray(storePayload)) {
      next[storeId] = {
        ...(next[storeId] || {}),
        ...storePayload,
      };
    }
  });
  return next;
};

const logDateFromPayload = (payload: Record<string, any>) => {
  const raw = String(payload?.ts || payload?.createdAt || payload?.timestamp || '');
  const dateMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (dateMatch) return { year: dateMatch[1], month: dateMatch[2], day: dateMatch[3] };
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) {
    const date = new Date(numeric);
    if (!Number.isNaN(date.getTime())) {
      return {
        year: String(date.getFullYear()),
        month: String(date.getMonth() + 1).padStart(2, '0'),
        day: String(date.getDate()).padStart(2, '0'),
      };
    }
  }
  const now = new Date();
  return {
    year: String(now.getFullYear()),
    month: String(now.getMonth() + 1).padStart(2, '0'),
    day: String(now.getDate()).padStart(2, '0'),
  };
};

type MonthlyLogType = 'sync-audit' | 'caixa-movements' | 'purchase-movements' | 'contador-movements';

const logPeriodFromPayload = (type: MonthlyLogType, payload: Record<string, any>) => {
  const date = logDateFromPayload(payload);
  return `${date.year}-${date.month}`;
};

const appendMonthlyLog = (type: MonthlyLogType, payload: Record<string, any>) => {
  const periodKey = logPeriodFromPayload(type, payload);
  const folder = path.join(LOGS_DIR, type);
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
  fs.appendFileSync(path.join(folder, `${type}-${periodKey}.log`), `${JSON.stringify(payload)}\n`, 'utf-8');
};

const appendReadablePeriodLog = (
  type: 'purchase-movements' | 'contador-movements',
  payload: Record<string, any>,
  lines: string[],
) => {
  const periodKey = logPeriodFromPayload(type, payload);
  const folder = path.join(LOGS_DIR, type);
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
  const cleanLines = lines.map((line) => sanitizeLogText(line)).filter(Boolean);
  if (cleanLines.length === 0) return;
  fs.appendFileSync(path.join(folder, `${type}-${periodKey}.txt`), `${cleanLines.join('\n')}\n`, 'utf-8');
};

const appendSyncAudit = (payload: Record<string, any>) => {
  try {
    appendMonthlyLog('sync-audit', payload);
  } catch (e) {
    console.error('[SyncAudit] Falha ao gravar log:', e);
  }
};

const normalizeSalesPassword = (value: unknown) =>
  typeof value === 'string' ? value.trim() : '';

const ensureSyncMeta = () => {
  if (!dataStore._syncMeta || typeof dataStore._syncMeta !== 'object') {
    dataStore._syncMeta = {};
  }
  if (!Number.isFinite(Number(dataStore._syncMeta.caixaFechamentoVersion))) {
    dataStore._syncMeta.caixaFechamentoVersion = 0;
  }
  return dataStore._syncMeta;
};

const cleanLogText = (value: any) =>
  String(value ?? '')
    .replace(/Ã¡/g, 'á')
    .replace(/Ã©/g, 'é')
    .replace(/Ã­/g, 'í')
    .replace(/Ã³/g, 'ó')
    .replace(/Ãº/g, 'ú')
    .replace(/Ã£/g, 'ã')
    .replace(/Ãµ/g, 'õ')
    .replace(/Ã§/g, 'ç')
    .replace(/Ã/g, 'à')
    .replace(/[^\p{L}\p{N}\p{P}\p{Zs}\n\r\t]/gu, '')
    .trim();

const decodeMojibake = (value: string) => {
  let text = value;
  for (let i = 0; i < 2; i += 1) {
    if (!/[ÃÂ]/.test(text)) break;
    const decoded = Buffer.from(text, 'latin1').toString('utf8');
    if (!decoded || decoded === text) break;
    text = decoded;
  }
  return text;
};

const sanitizeLogText = (value: any) =>
  decodeMojibake(cleanLogText(value))
    .replace(/[^\p{L}\p{N}\p{P}\p{Zs}\n\r\t]/gu, '')
    .trim();

const appendCaixaMovementLog = (payload: Record<string, any>) => {
  try {
    appendMonthlyLog('caixa-movements', payload);
  } catch (e) {
    console.error('[CaixaMovements] Falha ao gravar log:', e);
  }
};

const appendPurchaseMovementLog = (payload: Record<string, any>) => {
  try {
    const readableLines = buildPurchaseMovementReadableLines(payload);
    appendMonthlyLog('purchase-movements', {
      ...payload,
      readable: sanitizeLogText(payload?.readable || readableLines.join(' | ') || buildPurchaseMovementReadable(payload)),
    });
    if (payload?.event !== 'purchase_settings_applied') {
      appendReadablePeriodLog('purchase-movements', payload, readableLines);
    }
  } catch (e) {
    console.error('[PurchaseMovements] Falha ao gravar log:', e);
  }
};

const parseFechamentoSyncNumber = (value: unknown) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const text = String(value ?? '').trim();
  if (!text) return 0;
  const normalized = text.includes(',')
    ? text.replace(/\./g, '').replace(',', '.')
    : text;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
};

const LANCAMENTOS_SYNC_MIN_DATE = '2026-06-01';

const hasAuthoritativeFechamento = (day: any, mapping: any[]) => {
  if (!day || typeof day !== 'object') return false;
  if (String(day.nomeDigital || '').trim()) return true;
  if (Array.isArray(day.sangrias) && day.sangrias.length > 0) return true;
  if (Array.isArray(day.despesas) && day.despesas.length > 0) return true;
  // Campos tecnicos como sangria/despesa podem existir com zero mesmo em um
  // fechamento vazio. Eles sozinhos nao tornam o dia uma fonte confiavel.
  return mapping.some((item: any) => {
    const field = String(item?.fechamento_field || '');
    if (!field || field === 'sangria' || field === 'despesa') return false;
    const raw = day[field];
    if (raw === undefined || raw === null || String(raw).trim() === '') return false;
    return Math.abs(parseFechamentoSyncNumber(raw)) > 0.009;
  });
};

const syncLancamentosFromFechamento = (
  currentLancamentos: Record<string, any> = {},
  fechamentoPayload: Record<string, any> = {},
  settings: Record<string, any> = {},
) => {
  const next = { ...(currentLancamentos || {}) };
  const changes: any[] = [];

  Object.entries(fechamentoPayload || {}).forEach(([storeId, days]: [string, any]) => {
    if (!days || typeof days !== 'object' || Array.isArray(days)) return;
    const mapping = storeId === 'loja1'
      ? (settings.fieldMappingLan1 || [])
      : storeId === 'loja2'
        ? (settings.fieldMappingLan2 || [])
        : [];
    if (!Array.isArray(mapping) || mapping.length === 0) return;

    const storeLancamentos = { ...(next[storeId] || {}) };
    Object.entries(days).forEach(([date, fechamentoDay]: [string, any]) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
      if (date < LANCAMENTOS_SYNC_MIN_DATE) return;
      if (!hasAuthoritativeFechamento(fechamentoDay, mapping)) return;

      const previous = storeLancamentos[date] && typeof storeLancamentos[date] === 'object'
        ? storeLancamentos[date]
        : { date, values: {}, manualFields: [] };
      const manualFields = Array.isArray(previous.manualFields) ? previous.manualFields : [];
      const values = { ...(previous.values || {}) };
      const changedFields: any[] = [];

      mapping.forEach((item: any) => {
        const sourceField = String(item?.fechamento_field || '');
        const targetField = String(item?.lancamento_field || '');
        if (!sourceField || !targetField || manualFields.includes(targetField)) return;
        const nextValue = parseFechamentoSyncNumber(fechamentoDay?.[sourceField]);
        const previousValue = parseFechamentoSyncNumber(values[targetField]);
        values[targetField] = nextValue;
        if (Math.abs(previousValue - nextValue) > 0.009) {
          changedFields.push({ field: targetField, before: previousValue, after: nextValue });
        }
      });

      storeLancamentos[date] = { ...previous, date, values, manualFields, source: 'sync' };
      if (changedFields.length > 0) changes.push({ storeId, date, fields: changedFields });
    });
    next[storeId] = storeLancamentos;
  });

  return { lancamentos: next, changes };
};

const appendContadorMovementLog = (payload: Record<string, any>) => {
  try {
    const ts = sanitizeLogText(payload?.ts || getLocalDateTimeString());
    const before = payload?.before || {};
    const after = payload?.after || {};
    const formatDays = (daysByStore: any = {}) =>
      Object.entries(daysByStore || {})
        .map(([storeId, days]: [string, any]) => `${storeId}: ${Array.isArray(days) && days.length ? days.join(',') : 'nenhum'}`)
        .join(' | ') || 'nenhum';
    const beforeLabels = Array.isArray(payload?.previousSelectionLabels)
      ? payload.previousSelectionLabels
      : (before?.selection || []);
    const afterLabels = Array.isArray(payload?.selectionLabels)
      ? payload.selectionLabels
      : (after?.selection || []);
    const readable = [
      `[${ts}] CONTADOR ATUALIZADO`,
      `usuario: ${sanitizeLogText(payload?.actor || 'Nao identificado')}`,
      `configuracao: ${sanitizeLogText(payload?.storeId)} ${sanitizeLogText(payload?.monthKey)}`,
      `total: ${formatCurrencyLog(before?.total)} -> ${formatCurrencyLog(after?.total)}`,
      `categorias antes: ${beforeLabels.length ? beforeLabels.join(', ') : 'nenhuma'}`,
      `categorias depois: ${afterLabels.length ? afterLabels.join(', ') : 'nenhuma'}`,
      `dias antes: ${formatDays(before?.daysByStore)}`,
      `dias depois: ${formatDays(after?.daysByStore)}`,
      `origem: ${sanitizeLogText(payload?.source || 'site')}`,
      `ip: ${sanitizeLogText(payload?.clientIp || '-')}`,
    ].join(' | ');
    appendMonthlyLog('contador-movements', { ...payload, readable });
    appendReadablePeriodLog('contador-movements', payload, [readable]);
  } catch (e) {
    console.error('[ContadorMovements] Falha ao gravar log:', e);
  }
};

const compactPurchaseEntry = (entry: any) => ({
  id: sanitizeLogText(entry?.id),
  dueDate: sanitizeLogText(entry?.dueDate),
  group: sanitizeLogText(entry?.group),
  supplier: sanitizeLogText(entry?.supplier),
  documentNumber: sanitizeLogText(entry?.documentNumber),
  issueDate: sanitizeLogText(entry?.issueDate),
  installments: sanitizeLogText(entry?.installments),
  amount: Number(entry?.amount || 0),
  paidDate: sanitizeLogText(entry?.paidDate),
  financialInstitution: sanitizeLogText(entry?.financialInstitution),
  difType: sanitizeLogText(entry?.difType),
});

const purchaseEntryLogKey = (entry: any) => sanitizeLogText(entry?.id) || purchaseEntrySignature(entry);

const summarizePurchaseEntries = (entries: Record<string, any[]> = {}) =>
  Object.entries(entries || {}).map(([monthKey, list]) => {
    const items = Array.isArray(list) ? list : [];
    const paidTotal = items.reduce((sum, item) => sum + (item?.paidDate ? Number(item?.amount || 0) : 0), 0);
    const total = items.reduce((sum, item) => sum + Number(item?.amount || 0), 0);
    return {
      monthKey,
      count: items.length,
      total,
      paidTotal,
      pendingTotal: total - paidTotal,
    };
  });

const diffPurchaseEntries = (
  current: Record<string, any[]> = {},
  incoming: Record<string, any[]> = {},
) => {
  const months = Array.from(new Set([...Object.keys(current || {}), ...Object.keys(incoming || {})])).sort();
  return months.map((monthKey) => {
    const currentItems = Array.isArray(current?.[monthKey]) ? current[monthKey] : [];
    const incomingItems = Array.isArray(incoming?.[monthKey]) ? incoming[monthKey] : [];
    const currentMap = new Map<string, any>();
    const incomingMap = new Map<string, any>();
    currentItems.forEach((entry) => currentMap.set(purchaseEntryLogKey(entry), entry));
    incomingItems.forEach((entry) => incomingMap.set(purchaseEntryLogKey(entry), entry));

    const added: any[] = [];
    const removed: any[] = [];
    const changed: any[] = [];

    incomingMap.forEach((entry, key) => {
      if (!currentMap.has(key)) {
        added.push(compactPurchaseEntry(entry));
        return;
      }
      const currentEntry = currentMap.get(key);
      if (JSON.stringify(currentEntry) !== JSON.stringify(entry)) {
        changed.push({
          before: compactPurchaseEntry(currentEntry),
          after: compactPurchaseEntry(entry),
        });
      }
    });

    currentMap.forEach((entry, key) => {
      if (!incomingMap.has(key)) removed.push(compactPurchaseEntry(entry));
    });

    return {
      monthKey,
      beforeCount: currentItems.length,
      incomingCount: incomingItems.length,
      addedCount: added.length,
      removedCount: removed.length,
      changedCount: changed.length,
      added: added.slice(0, 40),
      removed: removed.slice(0, 40),
      changed: changed.slice(0, 40),
    };
  }).filter((item) => item.addedCount || item.removedCount || item.changedCount || item.beforeCount !== item.incomingCount);
};

const summarizePurchaseOptions = (options: any = {}) => ({
  groups: Array.isArray(options?.groups) ? options.groups.length : 0,
  suppliers: Array.isArray(options?.suppliers) ? options.suppliers.length : 0,
  institutions: Array.isArray(options?.institutions) ? options.institutions.length : 0,
  history: Array.isArray(options?.purchaseHistory) ? options.purchaseHistory.length : 0,
});

const formatCurrencyLog = (value: any) =>
  Number(value || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const formatPurchaseEntryReadable = (entry: any) => {
  const clean = compactPurchaseEntry(entry);
  return [
    clean.supplier || 'sem fornecedor',
    clean.dueDate ? `vence ${clean.dueDate}` : '',
    `valor ${formatCurrencyLog(clean.amount)}`,
    clean.installments ? `parcela ${clean.installments}` : '',
    clean.financialInstitution ? `inst. ${clean.financialInstitution}` : '',
    clean.paidDate ? `pago ${clean.paidDate}` : '',
  ].filter(Boolean).join(' | ');
};

const getPurchaseFieldChangesReadable = (before: any = {}, after: any = {}) => {
  const changes: string[] = [];
  const add = (label: string, oldValue: any, newValue: any) => {
    const oldText = sanitizeLogText(oldValue ?? '');
    const newText = sanitizeLogText(newValue ?? '');
    if (oldText !== newText) changes.push(`${label}: ${oldText || '-'} -> ${newText || '-'}`);
  };
  add('vencimento', before?.dueDate, after?.dueDate);
  add('fornecedor', before?.supplier, after?.supplier);
  add('documento', before?.documentNumber, after?.documentNumber);
  add('emissao', before?.issueDate, after?.issueDate);
  add('parcela', before?.installments, after?.installments);
  add('valor', formatCurrencyLog(before?.amount), formatCurrencyLog(after?.amount));
  add('pago em', before?.paidDate, after?.paidDate);
  add('instituicao', before?.financialInstitution, after?.financialInstitution);
  add('grupo/loja', before?.group, after?.group);
  add('tipo', before?.difType, after?.difType);
  return changes;
};

const getNewPurchaseHistoryItems = (currentOptions: any = {}, incomingOptions: any = {}) => {
  const current = Array.isArray(currentOptions?.purchaseHistory) ? currentOptions.purchaseHistory : [];
  const incoming = Array.isArray(incomingOptions?.purchaseHistory) ? incomingOptions.purchaseHistory : [];
  const currentKeys = new Set(current.map((item: any) => String(item?.id || `${item?.timestamp}|${item?.description}`)));
  return incoming
    .filter((item: any) => item?.description && !currentKeys.has(String(item?.id || `${item?.timestamp}|${item?.description}`)))
    .sort((a: any, b: any) => Number(a?.timestamp || 0) - Number(b?.timestamp || 0))
    .slice(-20);
};

const buildPurchaseMovementReadableLines = (payload: Record<string, any>) => {
  const ts = sanitizeLogText(payload?.ts || getLocalDateTimeString());
  const prefix = `[${ts}]`;
  const lines: string[] = [];

  if (Array.isArray(payload?.historyItems) && payload.historyItems.length > 0) {
    payload.historyItems.forEach((item: any) => {
      const action = sanitizeLogText(item?.action || 'alteracao').toUpperCase();
      const description = sanitizeLogText(item?.description || '');
      lines.push(`${prefix} ${action}: ${description}`);
    });
    return lines;
  }

  const diffs = Array.isArray(payload?.entriesDiff) ? payload.entriesDiff : [];
  diffs.forEach((month: any) => {
    (month.added || []).forEach((entry: any) => {
      lines.push(`${prefix} ADICIONOU compra (${month.monthKey}): ${formatPurchaseEntryReadable(entry)}`);
    });
    (month.changed || []).forEach((change: any) => {
      const after = change?.after || {};
      const changes = getPurchaseFieldChangesReadable(change?.before, after);
      lines.push(`${prefix} EDITOU compra (${month.monthKey}): ${formatPurchaseEntryReadable(after)}${changes.length ? ` | Mudou: ${changes.join('; ')}` : ''}`);
    });
    (month.removed || []).forEach((entry: any) => {
      lines.push(`${prefix} EXCLUIU compra (${month.monthKey}): ${formatPurchaseEntryReadable(entry)}`);
    });
  });

  if (lines.length === 0 && payload?.hasPurchaseOptions) {
    const summary = payload?.incomingOptionsSummary || payload?.savedOptionsSummary || {};
    lines.push(`${prefix} Atualizou listas/opcoes de compras: fornecedores ${summary.suppliers ?? 0}, instituicoes ${summary.institutions ?? 0}, historico ${summary.history ?? 0}.`);
  }
  return lines;
};

const buildPurchaseMovementReadable = (payload: Record<string, any>) => {
  const source = payload?.source ? `origem ${payload.source}` : 'origem desconhecida';
  if (payload?.event === 'program_purchase_payload_ignored') {
    return `Compras ignoradas do programa (${source}) para proteger as compras do site.`;
  }
  const diffs = Array.isArray(payload?.entriesDiff) ? payload.entriesDiff : [];
  const parts: string[] = [];
  diffs.forEach((month: any) => {
    const monthParts: string[] = [];
    if (month.addedCount) {
      monthParts.push(`${month.addedCount} adicionada(s)`);
      (month.added || []).slice(0, 5).forEach((entry: any) => {
        monthParts.push(`+ ${formatPurchaseEntryReadable(entry)}`);
      });
    }
    if (month.changedCount) {
      monthParts.push(`${month.changedCount} editada(s)`);
      (month.changed || []).slice(0, 5).forEach((change: any) => {
        monthParts.push(`~ antes: ${formatPurchaseEntryReadable(change.before)} -> depois: ${formatPurchaseEntryReadable(change.after)}`);
      });
    }
    if (month.removedCount) {
      monthParts.push(`${month.removedCount} excluida(s)`);
      (month.removed || []).slice(0, 5).forEach((entry: any) => {
        monthParts.push(`- ${formatPurchaseEntryReadable(entry)}`);
      });
    }
    if (monthParts.length) parts.push(`${month.monthKey}: ${monthParts.join('; ')}`);
  });
  if (parts.length) return `Movimento de compras aplicado (${source}). ${parts.join(' || ')}`;
  if (payload?.hasPurchaseOptions) {
    const summary = payload?.incomingOptionsSummary || payload?.savedOptionsSummary || {};
    return `Opções de compras atualizadas (${source}). Fornecedores: ${summary.suppliers ?? 0}, instituições: ${summary.institutions ?? 0}, histórico: ${summary.history ?? 0}.`;
  }
  return `Sincronização de compras sem mudança visível (${source}).`;
};

const findFirstStringByKeyPatterns = (obj: any, patterns: RegExp[], maxDepth = 4): string => {
  const seen = new Set<any>();
  const visit = (value: any, depth: number): string => {
    if (!value || typeof value !== 'object' || seen.has(value) || depth > maxDepth) return '';
    seen.add(value);

    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'string' && patterns.some((p) => p.test(String(k)))) {
        const clean = sanitizeLogText(v);
        if (clean) return clean;
      }
      if (typeof v === 'number' && patterns.some((p) => p.test(String(k)))) {
        const clean = sanitizeLogText(String(v));
        if (clean) return clean;
      }
    }
    for (const v of Object.values(value)) {
      const found = visit(v, depth + 1);
      if (found) return found;
    }
    return '';
  };
  return visit(obj, 0);
};

const resolveActionUserName = (
  actionUsers: Array<{ name?: string; password?: string }> = [],
  payload: any = {},
): string => {
  const fromPayload = sanitizeLogText(
    payload?.userName ||
      payload?.username ||
      payload?.user ||
      payload?.actionUserName ||
      payload?.action_user_name ||
      payload?.actorName ||
      payload?.actor ||
      payload?.usuario ||
      payload?.usuarioAcao ||
      payload?.nomeUsuario ||
      payload?.nomeUsuarioAcao ||
      payload?.usuario_acao ||
      payload?.responsavel ||
      payload?.responsável ||
      payload?.nomeDigital ||
      payload?.nome_digital ||
      payload?.operador
  );
  if (fromPayload && fromPayload.toUpperCase() !== 'PROGRAMA') return fromPayload;

  const deepUserName = findFirstStringByKeyPatterns(payload, [
    /user.?name/i,
    /action.?user/i,
    /actor/i,
    /usuario/i,
    /operador/i,
    /responsavel/i,
    /nome/i,
    /login/i,
  ]);
  if (deepUserName && deepUserName.toUpperCase() !== 'PROGRAMA') return deepUserName;

  const passwordCandidate = String(
    payload?.password ||
      payload?.pass ||
      payload?.actionPassword ||
      payload?.action_password ||
      payload?.userPassword ||
      payload?.user_password ||
      payload?.senha ||
      payload?.senhaAcao ||
      payload?.senha_acao ||
      payload?.senhaUsuario ||
      payload?.senhaUsuarioAcao ||
      payload?.senha_usuario_acao ||
      findFirstStringByKeyPatterns(payload, [/senha/i, /pass/i, /password/i]) ||
      ''
  ).trim();
  if (!passwordCandidate) return 'PROGRAMA';

  const matchedUser = actionUsers.find((u) => String(u?.password || '').trim() === passwordCandidate);
  return sanitizeLogText(matchedUser?.name || 'PROGRAMA') || 'PROGRAMA';
};

const toNum = (v: any) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (!v) return 0;
  return parseFloat(String(v).replace(',', '.')) || 0;
};

const sumItems = (arr: any[] = []) =>
  (Array.isArray(arr) ? arr : []).reduce((sum, item) => {
    const q = toNum(item?.quantidade || 1) || 1;
    const val = toNum(item?.valor);
    return sum + q * val;
  }, 0);

const CAIXA_ITEM_CATEGORIES = ['dinheiro', 'pix', 'cartao', 'boleto'] as const;

const summarizeCaixaPayload = (payload: Record<string, any> = {}) =>
  Object.entries(payload || {}).flatMap(([storeId, storePayload]) => {
    if (!storePayload || typeof storePayload !== 'object' || Array.isArray(storePayload)) return [];
    return Object.entries(storePayload).map(([date, dayPayload]) => {
      const counts: Record<string, number> = {};
      CAIXA_ITEM_CATEGORIES.forEach((category) => {
        counts[category] = Array.isArray((dayPayload as any)?.[category])
          ? (dayPayload as any)[category].length
          : 0;
      });
      return { storeId, date, counts };
    });
  });

const normalizeCaixaCategory = (value: any) => {
  const key = normalizeKey(value).replace(/[^A-Z0-9]/g, '');
  if (key === 'CARTAO' || key === 'CARTAOJB') return 'cartao';
  if (key === 'DINHEIRO') return 'dinheiro';
  if (key === 'PIX') return 'pix';
  if (key === 'BOLETO') return 'boleto';
  return String(value || '').trim().toLowerCase();
};

const getCaixaItemDescription = (item: any) =>
  sanitizeLogText(item?.descricao || item?.produto || item?.description || item?.name || '').trim();

const getCaixaItemQuantity = (item: any) => toNum(item?.quantidade ?? item?.qtd ?? item?.qty ?? 1) || 1;
const getCaixaItemValue = (item: any) => toNum(item?.valor ?? item?.value ?? item?.amount);
const getCaixaItemTotal = (item: any) => getCaixaItemQuantity(item) * getCaixaItemValue(item);

const getCaixaItemTimeKey = (item: any) =>
  sanitizeLogText(item?.hora || item?.time || item?.createdAt || item?.created_at || item?.timestamp || '');

const getCaixaItemKey = (item: any) => {
  const rawId = item?.id ?? item?._id ?? item?.uuid;
  if (rawId !== undefined && rawId !== null && String(rawId).trim() !== '') {
    return `id:${String(rawId).trim()}`;
  }

  return [
    'sig',
    normalizeKey(getCaixaItemDescription(item)),
    getCaixaItemQuantity(item).toFixed(4),
    getCaixaItemValue(item).toFixed(4),
    getCaixaItemTimeKey(item),
  ].join('|');
};

const incrementKeyCount = (map: Map<string, number>, key: string) => {
  map.set(key, (map.get(key) || 0) + 1);
};

const consumeKeyCount = (map: Map<string, number>, key: string) => {
  const count = map.get(key) || 0;
  if (count <= 0) return false;
  if (count === 1) map.delete(key);
  else map.set(key, count - 1);
  return true;
};

const normalizeNumericText = (value: any) => String(value ?? '').replace(/[^\d]/g, '');

const normalizeCaixaDateKey = (value: any) => {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const br = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (br) return `${br[3]}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}`;
  return raw;
};

const normalizeStoreKey = (value: any) => {
  const key = normalizeKey(value).replace(/[^A-Z0-9]/g, '');
  if (key === 'LOJA1' || key === '1') return 'loja1';
  if (key === 'LOJA2' || key === '2') return 'loja2';
  return String(value ?? '').trim().toLowerCase();
};

const programDeleteEventMatchesItem = (
  event: any,
  ctx: { storeId: string; date: string; category: string; item: any },
) => {
  if (!event || typeof event !== 'object') return false;
  const details = sanitizeLogText(event.details || event.description || event.descricao || '');
  const detailsKey = normalizeKey(details);
  const actionKey = normalizeKey([
    event.action,
    event.type,
    event.operacao,
    event.operation,
    event.acao,
    event.tipoAcao,
    event.actionType,
    event.kind,
    event.event,
    event.status,
    event.label,
    details,
  ].filter(Boolean).join(' '));
  if (!actionKey.includes('DELETE') && !actionKey.includes('EXCL') && !actionKey.includes('REMOV')) return false;

  const actionUsers = Array.isArray(dataStore.settings?.actionUsers) ? dataStore.settings.actionUsers : [];
  const resolvedUser = resolveActionUserName(actionUsers, event);
  if (!resolvedUser || normalizeKey(resolvedUser) === 'PROGRAMA') return false;

  const eventStore = normalizeStoreKey(event.storeId || event.store || event.loja);
  if (eventStore && eventStore !== normalizeStoreKey(ctx.storeId)) return false;

  const eventDate = normalizeCaixaDateKey(event.date || event.data || event.day);
  if (eventDate && eventDate !== normalizeCaixaDateKey(ctx.date)) return false;

  const eventCategory = normalizeCaixaCategory(event.field || event.category || event.categoria || event.tipo || event.typeName);
  const categoryLabelKey = normalizeKey(ctx.category);
  if (eventCategory && eventCategory !== ctx.category && !detailsKey.includes(categoryLabelKey)) return false;

  const itemId = String(ctx.item?.id ?? ctx.item?._id ?? ctx.item?.uuid ?? '').trim();
  const eventItemId = String(event.itemId ?? event.annotationId ?? event.productId ?? event.idItem ?? '').trim();
  if (itemId && eventItemId && itemId === eventItemId) return true;

  const descKey = normalizeKey(getCaixaItemDescription(ctx.item));
  const amountDigits = normalizeNumericText(getCaixaItemTotal(ctx.item).toFixed(2));
  const eventAmountDigits = normalizeNumericText(
    event.oldValue ?? event.value ?? event.valor ?? event.amount ?? event.total ?? details,
  );
  const hasDescriptionMatch =
    !!descKey &&
    (detailsKey.includes(descKey) ||
      normalizeKey(event.descricao || event.description || event.produto || event.product || event.name).includes(descKey));
  const hasAmountMatch = amountDigits && eventAmountDigits.includes(amountDigits);

  if (hasDescriptionMatch && hasAmountMatch) return true;
  if (hasDescriptionMatch && eventCategory === ctx.category) return true;
  if (hasAmountMatch && eventCategory === ctx.category && !detailsKey && !descKey) return true;
  return false;
};

function mergeProgramCaixaBranch(
  currentValue: Record<string, any> = {},
  incomingValue: Record<string, any> = {},
  context: { programAuditEvents?: any[]; clientId?: string; machineName?: string } = {},
): Record<string, any> {
  const next = mergeStoreBranch(currentValue || {}, incomingValue || {});
  const events = Array.isArray(context.programAuditEvents) ? context.programAuditEvents : [];

  Object.entries(incomingValue || {}).forEach(([storeId, storePayload]) => {
    if (!storePayload || typeof storePayload !== 'object' || Array.isArray(storePayload)) return;
    const currentStore = currentValue?.[storeId] || {};
    const nextStore = next?.[storeId] || {};

    Object.entries(storePayload).forEach(([date, incomingDay]) => {
      if (!incomingDay || typeof incomingDay !== 'object' || Array.isArray(incomingDay)) return;
      const currentDay = currentStore?.[date] || {};
      const nextDay = nextStore?.[date] || {};

      CAIXA_ITEM_CATEGORIES.forEach((category) => {
        const currentItems = Array.isArray(currentDay?.[category]) ? currentDay[category] : [];
        const incomingItems = Array.isArray((incomingDay as any)?.[category]) ? (incomingDay as any)[category] : [];
        const incomingKeyCounts = new Map<string, number>();
        incomingItems.forEach((item: any) => {
          incrementKeyCount(incomingKeyCounts, getCaixaItemKey(item));
        });
        const restoredItems: any[] = [];

        currentItems.forEach((item: any) => {
          const itemKey = getCaixaItemKey(item);
          if (consumeKeyCount(incomingKeyCounts, itemKey)) return;

          // Uma edicao pode mover o mesmo item entre PIX, dinheiro, cartao e
          // boleto. Nesse caso ele desaparece da categoria antiga, mas nao foi
          // excluido: o mesmo ID passa a existir em outra categoria do payload.
          // Tratar o movimento antes da protecao contra exclusao evita restaurar
          // a copia antiga e somar o valor duas vezes.
          const movedToCategory = CAIXA_ITEM_CATEGORIES.find((candidateCategory) => {
            if (candidateCategory === category) return false;
            const candidateItems = Array.isArray((incomingDay as any)?.[candidateCategory])
              ? (incomingDay as any)[candidateCategory]
              : [];
            return candidateItems.some((candidate: any) => getCaixaItemKey(candidate) === itemKey);
          });
          if (movedToCategory) {
            appendCaixaMovementLog({
              ts: getLocalDateTimeString(),
              event: 'program_item_move_accepted',
              source: 'program',
              storeId,
              date,
              fromCategory: category,
              toCategory: movedToCategory,
              itemKey,
              description: getCaixaItemDescription(item),
              total: Number(getCaixaItemTotal(item).toFixed(2)),
              clientId: sanitizeLogText(context.clientId),
              machineName: sanitizeLogText(context.machineName),
            });
            return;
          }

          const hasExplicitDelete = events.some((event) =>
            programDeleteEventMatchesItem(event, { storeId, date, category, item })
          );
          if (hasExplicitDelete) return;

          const hasDeleteEvent = events.some((event) => {
            const actionKey = normalizeKey([
              event?.action,
              event?.type,
              event?.operacao,
              event?.operation,
              event?.acao,
              event?.tipoAcao,
              event?.actionType,
              event?.kind,
              event?.event,
              event?.status,
              event?.label,
              event?.details,
            ].filter(Boolean).join(' '));
            return actionKey.includes('DELETE') || actionKey.includes('EXCL') || actionKey.includes('REMOV');
          });
          if (hasDeleteEvent) {
            appendSyncAudit({
              ts: getLocalDateTimeString(),
              event: 'program_delete_event_not_matched',
              source: 'program',
              storeId,
              date,
              category,
              itemKey,
              description: getCaixaItemDescription(item),
              total: Number(getCaixaItemTotal(item).toFixed(2)),
              clientId: sanitizeLogText(context.clientId),
              machineName: sanitizeLogText(context.machineName),
              sampleEvents: events.slice(-5).map((event: any) => ({
                action: sanitizeLogText(event?.action),
                storeId: sanitizeLogText(event?.storeId || event?.store || event?.loja),
                date: sanitizeLogText(event?.date || event?.data || event?.day),
                field: sanitizeLogText(event?.field || event?.category || event?.categoria || event?.tipo || event?.typeName),
                details: sanitizeLogText(event?.details || event?.description || event?.descricao),
                oldValue: event?.oldValue,
                value: event?.value ?? event?.valor ?? event?.amount ?? event?.total,
                userName: sanitizeLogText(event?.userName || event?.usuario || event?.user || event?.actionUserName),
              })),
            });
          }

          restoredItems.push(item);
          appendSyncAudit({
            ts: getLocalDateTimeString(),
            event: 'prevented_program_implicit_delete',
            source: 'program',
            storeId,
            date,
            category,
            itemKey,
            description: getCaixaItemDescription(item),
            total: Number(getCaixaItemTotal(item).toFixed(2)),
            clientId: sanitizeLogText(context.clientId),
            machineName: sanitizeLogText(context.machineName),
            currentCount: currentItems.length,
            incomingCount: incomingItems.length,
          });
          appendCaixaMovementLog({
            ts: getLocalDateTimeString(),
            event: 'server_restored_missing_item',
            reason: 'incoming_program_payload_removed_item_without_matching_delete_event',
            source: 'program',
            storeId,
            date,
            category,
            itemKey,
            description: getCaixaItemDescription(item),
            total: Number(getCaixaItemTotal(item).toFixed(2)),
            clientId: sanitizeLogText(context.clientId),
            machineName: sanitizeLogText(context.machineName),
            currentCount: currentItems.length,
            incomingCount: incomingItems.length,
          });
        });

        if (restoredItems.length > 0) {
          next[storeId] = { ...(next[storeId] || {}) };
          next[storeId][date] = { ...(next[storeId][date] || {}) };
          next[storeId][date][category] = [...incomingItems, ...restoredItems];
        }
      });
    });
  });

  return next;
}

function buildProgramCaixaMergeSummary(
  beforeValue: Record<string, any> = {},
  incomingValue: Record<string, any> = {},
  afterValue: Record<string, any> = {},
) {
  const summaries: any[] = [];

  Object.entries(incomingValue || {}).forEach(([storeId, storePayload]) => {
    if (!storePayload || typeof storePayload !== 'object' || Array.isArray(storePayload)) return;

    Object.entries(storePayload).forEach(([date, incomingDay]) => {
      if (!incomingDay || typeof incomingDay !== 'object' || Array.isArray(incomingDay)) return;

      CAIXA_ITEM_CATEGORIES.forEach((category) => {
        if (!Object.prototype.hasOwnProperty.call(incomingDay, category)) return;

        const beforeItems = Array.isArray(beforeValue?.[storeId]?.[date]?.[category])
          ? beforeValue[storeId][date][category]
          : [];
        const incomingItems = Array.isArray((incomingDay as any)?.[category])
          ? (incomingDay as any)[category]
          : [];
        const afterItems = Array.isArray(afterValue?.[storeId]?.[date]?.[category])
          ? afterValue[storeId][date][category]
          : [];

        summaries.push({
          storeId,
          date,
          category,
          beforeCount: beforeItems.length,
          incomingCount: incomingItems.length,
          afterCount: afterItems.length,
          beforeTotal: Number(beforeItems.reduce((sum: number, item: any) => sum + getCaixaItemTotal(item), 0).toFixed(2)),
          incomingTotal: Number(incomingItems.reduce((sum: number, item: any) => sum + getCaixaItemTotal(item), 0).toFixed(2)),
          afterTotal: Number(afterItems.reduce((sum: number, item: any) => sum + getCaixaItemTotal(item), 0).toFixed(2)),
        });
      });
    });
  });

  return summaries;
}

function buildProgramAuditLogs(
  oldCaixa: Record<string, any> = {},
  newCaixa: Record<string, any> = {},
  oldFech: Record<string, any> = {},
  newFech: Record<string, any> = {},
) {
  const accessLogs: any[] = [];
  const timeline: any[] = [];
  const now = Date.now();
  let seq = 0;

  const pushAccess = (storeId: 'loja1' | 'loja2', date: string, details: string) => {
    seq += 1;
    accessLogs.push({
      id: `program_access_${now}_${seq}`,
      timestamp: now + seq,
      storeId,
      action: 'edit',
      status: 'success',
      userName: 'PROGRAMA',
      details: sanitizeLogText(details),
    });
  };

  const pushTimeline = (storeId: 'loja1' | 'loja2', date: string, field: string, oldValue: any, newValue: any, description: string) => {
    seq += 1;
    timeline.push({
      id: `program_timeline_${now}_${seq}`,
      timestamp: now + seq,
      module: 'fechamento',
      storeId,
      action: 'update',
      date,
      field,
      oldValue: typeof oldValue === 'number' ? Number(oldValue.toFixed(2)) : oldValue,
      newValue: typeof newValue === 'number' ? Number(newValue.toFixed(2)) : newValue,
      description: sanitizeLogText(description),
    });
  };

  const stores: ('loja1' | 'loja2')[] = ['loja1', 'loja2'];
  const catKeys = ['dinheiro', 'pix', 'cartao', 'boleto', 'sobra', 'sangria', 'despesa'];
  const label: Record<string, string> = {
    dinheiro: 'Dinheiro',
    pix: 'PIX',
    cartao: 'Cartão',
    boleto: 'Boleto',
    sobra: 'Sobra',
    sangria: 'Sangria',
    despesa: 'Despesa',
  };

  stores.forEach((storeId) => {
    const oC = oldCaixa?.[storeId] || {};
    const nC = newCaixa?.[storeId] || {};
    const oF = oldFech?.[storeId] || {};
    const nF = newFech?.[storeId] || {};
    const dates = new Set<string>([
      ...Object.keys(oC || {}),
      ...Object.keys(nC || {}),
      ...Object.keys(oF || {}),
      ...Object.keys(nF || {}),
    ]);

    dates.forEach((date) => {
      const oldDayCaixa = oC?.[date] || {};
      const newDayCaixa = nC?.[date] || {};
      const oldDayFech = oF?.[date] || {};
      const newDayFech = nF?.[date] || {};

      const catMap = {
        dinheiro: { old: sumItems(oldDayCaixa?.dinheiro), now: sumItems(newDayCaixa?.dinheiro) },
        pix: { old: sumItems(oldDayCaixa?.pix), now: sumItems(newDayCaixa?.pix) },
        cartao: { old: sumItems(oldDayCaixa?.cartao), now: sumItems(newDayCaixa?.cartao) },
        boleto: { old: sumItems(oldDayCaixa?.boleto), now: sumItems(newDayCaixa?.boleto) },
        sobra: { old: toNum(oldDayFech?.sobra), now: toNum(newDayFech?.sobra) },
        sangria: {
          old: (Array.isArray(oldDayFech?.sangrias) ? oldDayFech.sangrias : []).reduce((s: number, x: any) => s + toNum(x?.valor), 0),
          now: (Array.isArray(newDayFech?.sangrias) ? newDayFech.sangrias : []).reduce((s: number, x: any) => s + toNum(x?.valor), 0),
        },
        despesa: {
          old: (Array.isArray(oldDayFech?.despesas) ? oldDayFech.despesas : []).reduce((s: number, x: any) => s + toNum(x?.valor), 0),
          now: (Array.isArray(newDayFech?.despesas) ? newDayFech.despesas : []).reduce((s: number, x: any) => s + toNum(x?.valor), 0),
        },
      };

      catKeys.forEach((k) => {
        const oldVal = catMap[k as keyof typeof catMap].old;
        const newVal = catMap[k as keyof typeof catMap].now;
        if (Math.abs(oldVal - newVal) > 0.0001) {
          const details = `${storeId.toUpperCase()} ${date} ${label[k]}: R$ ${oldVal.toFixed(2)} -> R$ ${newVal.toFixed(2)}`;
          pushAccess(storeId, date, details);
          pushTimeline(storeId, date, k, oldVal, newVal, `Programa alterou ${label[k]} de R$ ${oldVal.toFixed(2)} para R$ ${newVal.toFixed(2)}`);
        }
      });

      const oldNome = String(oldDayFech?.nomeDigital || '').trim();
      const newNome = String(newDayFech?.nomeDigital || '').trim();
      if (oldNome !== newNome) {
        const details = `${storeId.toUpperCase()} ${date} Nome digital: "${oldNome || '-'}" -> "${newNome || '-'}"`;
        pushAccess(storeId, date, details);
        pushTimeline(storeId, date, 'nomeDigital', oldNome, newNome, `Programa alterou nome digital para ${newNome || '-'}`);
      }
    });
  });

  return { accessLogs, timeline };
}

function appendProgramAudit(
  storeId: 'loja1' | 'loja2',
  action: 'create' | 'update' | 'delete',
  module: 'caixa' | 'fechamento',
  date: string,
  details: string,
  userName?: string,
  field?: string,
  oldValue?: any,
  newValue?: any,
) {
  const now = Date.now();
  const accessLog = {
    id: `program_access_${now}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: now,
    storeId,
    action: action === 'delete' ? 'delete' : 'edit',
    status: 'success',
    userName: sanitizeLogText(userName || 'PROGRAMA') || 'PROGRAMA',
    details: sanitizeLogText(details),
    date,
  };

  const timeline = {
    id: `program_timeline_${now}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: now,
    module,
    storeId,
    action,
    date,
    field,
    oldValue,
    newValue,
    description: sanitizeLogText(details),
  };

  dataStore.settings = {
    ...(dataStore.settings || {}),
    accessLogs: [...(dataStore.settings?.accessLogs || []), accessLog].slice(-2000),
    timeline: [...(dataStore.settings?.timeline || []), timeline].slice(-2000),
  };
}

function buildUserContextFromObjects(...sources: any[]) {
  const merged: Record<string, any> = {};
  sources.forEach((src) => {
    if (!src || typeof src !== 'object') return;
    Object.assign(merged, src);
  });
  return merged;
}

function appendProgramAuditEvents(events: any[] = []) {
  if (!Array.isArray(events) || events.length === 0) return;

  const existingAccessSignatures = new Set<string>(
    (dataStore.settings?.accessLogs || []).map((x: any) =>
      [
        String(x?.storeId || ''),
        String(x?.action || ''),
        String(x?.date || ''),
        String(x?.details || ''),
        String(x?.timestamp || ''),
      ].join('|')
    )
  );
  const existingTimelineSignatures = new Set<string>(
    (dataStore.settings?.timeline || []).map((x: any) =>
      [
        String(x?.storeId || ''),
        String(x?.action || ''),
        String(x?.module || ''),
        String(x?.date || ''),
        String(x?.description || ''),
        String(x?.timestamp || ''),
      ].join('|')
    )
  );
  const accessToAdd: any[] = [];
  const timelineToAdd: any[] = [];

  const actionUsers = Array.isArray(dataStore.settings?.actionUsers) ? dataStore.settings.actionUsers : [];
  events.forEach((ev: any, idx: number) => {
    if (!ev || !ev.storeId || !ev.action || !ev.details) return;
    const baseId = String(ev.id || `program_evt_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`);
    const ts = Number(ev.timestamp) || Date.now();
    const safeDetails = sanitizeLogText(ev.details);
    const accessId = `${baseId}_a`;
    const timelineId = `${baseId}_t`;
    const accessSignature = [String(ev.storeId), String(ev.action), String(ev.date || ''), safeDetails, String(ts)].join('|');
    const timelineAction = ev.action === 'delete' ? 'delete' : 'update';
    const timelineModule = ev.module || 'caixa';
    const timelineSignature = [
      String(ev.storeId),
      String(timelineAction),
      String(timelineModule),
      String(ev.date || ''),
      safeDetails,
      String(ts),
    ].join('|');

    const resolvedUserName = resolveActionUserName(actionUsers, ev);
    const effectiveUserName = resolvedUserName && resolvedUserName.toUpperCase() !== 'PROGRAMA'
      ? resolvedUserName
      : resolveActionUserName(actionUsers, { ...ev, ...(dataStore.settings || {}) });
    if (!existingAccessSignatures.has(accessSignature)) {
      accessToAdd.push({
        id: accessId,
        timestamp: ts,
        storeId: ev.storeId,
        action: ev.action === 'delete' ? 'delete' : 'edit',
        status: 'success',
        userName: effectiveUserName,
        details: safeDetails,
        date: ev.date,
      });
      existingAccessSignatures.add(accessSignature);
    }

    if (!existingTimelineSignatures.has(timelineSignature)) {
      timelineToAdd.push({
        id: timelineId,
        timestamp: ts,
        module: timelineModule,
        storeId: ev.storeId,
        action: timelineAction,
        date: ev.date,
        field: ev.field,
        oldValue: ev.oldValue,
        newValue: ev.newValue,
        description: safeDetails,
      });
      existingTimelineSignatures.add(timelineSignature);
    }
  });

  if (accessToAdd.length === 0 && timelineToAdd.length === 0) return;

  dataStore.settings = {
    ...(dataStore.settings || {}),
    accessLogs: [...(dataStore.settings?.accessLogs || []), ...accessToAdd].slice(-2000),
    timeline: [...(dataStore.settings?.timeline || []), ...timelineToAdd].slice(-2000),
  };
}

type ProgramAnnotationAudit = {
  storeId: 'loja1' | 'loja2';
  action: 'update' | 'delete';
  date: string;
  details: string;
  field?: string;
  oldValue?: any;
  newValue?: any;
};

function buildProgramAnnotationAuditLogs(
  oldCaixa: Record<string, any> = {},
  newCaixa: Record<string, any> = {},
): ProgramAnnotationAudit[] {
  const buildCountedItemMap = (items: any[] = []) => {
    const seen = new Map<string, number>();
    const map = new Map<string, any>();
    items.forEach((item) => {
      const baseKey = getCaixaItemKey(item);
      const occurrence = seen.get(baseKey) || 0;
      seen.set(baseKey, occurrence + 1);
      map.set(`${baseKey}#${occurrence}`, item);
    });
    return map;
  };

  const audits: ProgramAnnotationAudit[] = [];
  const stores: ('loja1' | 'loja2')[] = ['loja1', 'loja2'];
  const categorias = ['dinheiro', 'pix', 'cartao', 'boleto'];
  const categoriaLabel: Record<string, string> = {
    dinheiro: 'Dinheiro',
    pix: 'PIX',
    cartao: 'Cartao',
    boleto: 'Boleto',
  };

  stores.forEach((storeId) => {
    const oldStore = oldCaixa?.[storeId] || {};
    const newStore = newCaixa?.[storeId] || {};
    const dates = new Set<string>([...Object.keys(oldStore), ...Object.keys(newStore)]);

    dates.forEach((date) => {
      const oldDay = oldStore?.[date] || {};
      const newDay = newStore?.[date] || {};

      categorias.forEach((categoria) => {
        const oldItems = Array.isArray(oldDay?.[categoria]) ? oldDay[categoria] : [];
        const newItems = Array.isArray(newDay?.[categoria]) ? newDay[categoria] : [];
        const oldMap = buildCountedItemMap(oldItems);
        const newMap = buildCountedItemMap(newItems);
        const nomeCat = categoriaLabel[categoria] || categoria;

        oldMap.forEach((oldItem, id) => {
          const nextItem = newMap.get(id);
          const oldDesc = String(oldItem?.descricao || '-');
          const oldVal = toNum(oldItem?.valor);
          const oldQtd = toNum(oldItem?.quantidade || 1);
          const oldTotal = oldVal * (oldQtd || 1);

          if (!nextItem) {
            audits.push({
              storeId,
              action: 'delete',
              date,
              details: `${storeId.toUpperCase()} ${date} excluiu item em ${nomeCat} | descricao: ${oldDesc} | Valor: R$ ${oldTotal.toFixed(2)}`,
              field: categoria,
              oldValue: oldTotal,
            });
            return;
          }

          const newDesc = String(nextItem?.descricao || '-');
          const newVal = toNum(nextItem?.valor);
          const newQtd = toNum(nextItem?.quantidade || 1);
          const newTotal = newVal * (newQtd || 1);
          const changed =
            oldDesc !== newDesc ||
            Math.abs(oldVal - newVal) > 0.0001 ||
            Math.abs(oldQtd - newQtd) > 0.0001;
          if (!changed) return;

          audits.push({
            storeId,
            action: 'update',
            date,
            details: `${storeId.toUpperCase()} ${date} editou item em ${nomeCat} | descricao: ${oldDesc} -> ${newDesc} | Valor: R$ ${oldTotal.toFixed(2)} -> R$ ${newTotal.toFixed(2)}`,
            field: categoria,
            oldValue: oldTotal,
            newValue: newTotal,
          });
        });
      });
    });
  });

  return audits;
}

// Arquivo de persistência de dados
const defaultDataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const resolvedDataFile = process.env.DATA_FILE || path.join(defaultDataDir, 'data.json');
const DATA_FILE = path.resolve(resolvedDataFile);
const DATA_DIR = path.dirname(DATA_FILE);
const CLOUD_SYNC_QUEUE_FILE = path.join(path.dirname(DATA_FILE), 'cloud-sync-pending.json');
const FISCAL_SUMMARY_DIR = path.join(DATA_DIR, 'resumo-fiscal');
const FISCAL_SUMMARY_FILE = path.join(FISCAL_SUMMARY_DIR, 'resumo-6-meses.json');
const DEFAULT_FISCAL_ARCHIVE_DIR = path.join(DATA_DIR, 'arquivo-fiscal-central');
function getFiscalArchiveDir() {
  const configured = String(dataStore?.settings?.fiscalArchivePath
    || process.env.FISCAL_ARCHIVE_DIR || '').trim();
  if (!configured) return path.resolve(DEFAULT_FISCAL_ARCHIVE_DIR);
  // Caminhos relativos acompanham a pasta data quando o sistema for restaurado
  // em outro disco ou diretório. Caminhos absolutos continuam permitidos.
  return path.resolve(path.isAbsolute(configured) ? configured : path.join(DATA_DIR, configured));
}
// O Node pode iniciar como SYSTEM antes do login do Windows. Nesse caso,
// LOCALAPPDATA aponta para o perfil do sistema, enquanto o Danado SIM+ salva
// o cache SEFAZ no perfil do usuário. Esta opção liga os dois processos.
const SEFAZ_PENDING_DIR = path.resolve(process.env.SEFAZ_PENDING_DIR
  || path.join(process.env.LOCALAPPDATA || '', 'Danado SIM', 'Fiscal', 'SEFAZ'));
const DAILY_BACKUP_DIR = path.resolve(process.cwd(), 'backups-diarios');
const integrityFile = path.join(DAILY_BACKUP_DIR, 'integridade-base.json');
let integrityBlocked = false;
let integrityBaseline: Record<string, number> = {};

function storageCounts(snapshot: Record<string, any>) {
  const counts: Record<string, number> = {};
  for (const branch of ['caixa', 'fechamento', 'lancamentos']) {
    for (const [store, days] of Object.entries(snapshot[branch] || {})) {
      counts[`${branch}/${store}`] = Object.keys(days || {}).length;
    }
  }
  let purchaseTotal = 0;
  for (const [month, rows] of Object.entries(snapshot.settings?.purchaseEntries || {})) {
    if (!Array.isArray(rows)) continue;
    const year = month.slice(0, 4);
    counts[`compras/${year}`] = (counts[`compras/${year}`] || 0) + rows.length;
    purchaseTotal += rows.length;
  }
  counts['compras/total'] = purchaseTotal;
  return counts;
}

function checkStorageIntegrity(snapshot: Record<string, any> | null, phase: string, source = 'server') {
  if (integrityBlocked) throw new Error('Base bloqueada para recuperação.');
  const observed = snapshot ? storageCounts(snapshot) : {};
  const losses = Object.entries(integrityBaseline).flatMap(([section, expected]) => {
    const actual = observed[section] ?? 0;
    return expected >= 5 && (actual === 0 || (expected - actual >= 10 && actual <= expected / 2))
      ? [{ section, expected, actual }] : [];
  });
  if (snapshot && !losses.length) return;
  integrityBlocked = true;
  const event = {
    ts: getLocalDateTimeString(), event: 'storage_integrity_blocked', phase, source,
    reason: snapshot ? 'large_history_loss' : 'base_missing_or_unreadable',
    dataFile: DATA_FILE, losses,
    files: Object.fromEntries(Object.entries(splitDirs).map(([key, dir]) =>
      [key, listJsonFiles(dir).map(file => path.basename(file))])),
  };
  appendSyncAudit(event);
  console.error('[StorageGuard]', JSON.stringify(event));
  throw new Error('Integridade da base não confirmada. Consulte o log de auditoria.');
}

function recordStorageIntegrity(snapshot: Record<string, any>) {
  const counts = storageCounts(snapshot);
  safeWriteJson(integrityFile, { counts });
  integrityBaseline = counts;
}
let lastDailyBackupDate = '';

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch (error) {
  console.error('[Server] Erro ao preparar pasta de dados:', error);
}

// Função para carregar dados do arquivo
const SPLIT_STORAGE_VERSION = 1;
const splitDirs = {
  caixa: path.join(DATA_DIR, 'caixa'),
  fechamento: path.join(DATA_DIR, 'fechamento'),
  lancamentos: path.join(DATA_DIR, 'lancamentos'),
  compras: path.join(DATA_DIR, 'compras'),
};

const pad2 = (value: number | string) => String(value).padStart(2, '0');
const MIN_OPERATION_YEAR = 2022;

function isDateBeforeMinimum(value: any) {
  const match = String(value || '').match(/^(\d{4})-\d{2}(?:-\d{2})?$/);
  return !!match && Number(match[1]) < MIN_OPERATION_YEAR;
}

function safeFilePart(value: any) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'sem-chave';
}

function safeWriteJson(filePath: string, data: any) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(data, null, 2);
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf-8') === serialized) return false;
  } catch {}
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, serialized, 'utf-8');
  fs.renameSync(tmp, filePath);
  return true;
}

function readJsonFile(filePath: string) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (error) {
    console.error(`[Storage] Erro ao ler ${filePath}:`, error);
    return null;
  }
}

function listJsonFiles(dir: string) {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith('.json'))
      .map((name) => path.join(dir, name));
  } catch (error) {
    console.error(`[Storage] Erro ao listar ${dir}:`, error);
    return [];
  }
}

function clearJsonFiles(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  for (const filePath of listJsonFiles(dir)) fs.unlinkSync(filePath);
}

function periodFromDate(dateKey: string, mode: 'semester' | 'year' | 'month') {
  const match = String(dateKey || '').match(/^(\d{4})-(\d{2})/);
  const year = match?.[1] || 'sem-ano';
  const month = Number(match?.[2] || 1);
  if (mode === 'month') return `${year}-${pad2(month)}`;
  if (mode === 'year') return year;
  return `${year}-${month <= 6 ? '01_06' : '07_12'}`;
}

function splitStoreDateBranch(branch: any, mode: 'semester' | 'year') {
  const grouped: Record<string, any> = {};
  if (!branch || typeof branch !== 'object') return grouped;
  for (const [storeId, byDate] of Object.entries(branch)) {
    if (!byDate || typeof byDate !== 'object') continue;
    for (const [dateKey, value] of Object.entries(byDate as Record<string, any>)) {
      const period = periodFromDate(dateKey, mode);
      const fileKey = `${safeFilePart(storeId)}-${period}`;
      grouped[fileKey] ||= {};
      grouped[fileKey][storeId] ||= {};
      grouped[fileKey][storeId][dateKey] = value;
    }
  }
  return grouped;
}

function writeStoreDateBranch(dir: string, branch: any, mode: 'semester' | 'year') {
  fs.mkdirSync(dir, { recursive: true });
  const grouped = splitStoreDateBranch(branch, mode);
  const expectedFiles = new Set(Object.keys(grouped).map((fileKey) => `${fileKey}.json`));
  for (const filePath of listJsonFiles(dir)) {
    if (!expectedFiles.has(path.basename(filePath))) fs.unlinkSync(filePath);
  }
  for (const [fileKey, payload] of Object.entries(grouped)) {
    safeWriteJson(path.join(dir, `${fileKey}.json`), payload);
  }
}

function readStoreDateBranch(dir: string) {
  const merged: Record<string, any> = {};
  for (const filePath of listJsonFiles(dir)) {
    const payload = readJsonFile(filePath);
    if (!payload || typeof payload !== 'object') continue;
    for (const [storeId, byDate] of Object.entries(payload)) {
      merged[storeId] ||= {};
      Object.assign(merged[storeId], byDate || {});
    }
  }
  return merged;
}

function splitPurchaseEntriesByYear(purchaseEntries: any) {
  const grouped: Record<string, any> = {};
  if (!purchaseEntries || typeof purchaseEntries !== 'object') return grouped;
  for (const [monthKey, entries] of Object.entries(purchaseEntries)) {
    const year = String(monthKey).match(/^(\d{4})-/)?.[1] || 'sem-ano';
    grouped[year] ||= {};
    grouped[year][monthKey] = entries;
  }
  return grouped;
}

function writePurchaseEntries(purchaseEntries: any) {
  fs.mkdirSync(splitDirs.compras, { recursive: true });
  const grouped = splitPurchaseEntriesByYear(purchaseEntries);
  const expectedFiles = new Set(Object.keys(grouped)
    .map((year) => `compras-${safeFilePart(year)}.json`));
  for (const filePath of listJsonFiles(splitDirs.compras)) {
    if (!expectedFiles.has(path.basename(filePath))) fs.unlinkSync(filePath);
  }
  for (const [year, payload] of Object.entries(grouped)) {
    safeWriteJson(path.join(splitDirs.compras, `compras-${safeFilePart(year)}.json`), payload);
  }
}

function readPurchaseEntries() {
  const merged: Record<string, any> = {};
  for (const filePath of listJsonFiles(splitDirs.compras)) {
    const payload = readJsonFile(filePath);
    if (!payload || typeof payload !== 'object') continue;
    Object.assign(merged, payload);
  }
  return merged;
}

function readPurchaseEntriesByYear(year: string | number) {
  const filePath = path.join(splitDirs.compras, `compras-${safeFilePart(year)}.json`);
  const payload = readJsonFile(filePath);
  return payload && typeof payload === 'object' ? payload : {};
}

function readPurchaseEntriesByMonth(monthKey: string) {
  const year = String(monthKey || '').match(/^(\d{4})-\d{2}$/)?.[1];
  if (!year) return [];
  const yearEntries = readPurchaseEntriesByYear(year);
  const entries = (yearEntries as Record<string, any[]>)[monthKey];
  return Array.isArray(entries) ? entries : [];
}

function readStoreDateBranchPeriod(dir: string, storeId: string, period: string) {
  const filePath = path.join(dir, `${safeFilePart(storeId)}-${safeFilePart(period)}.json`);
  const payload = readJsonFile(filePath);
  if (!payload || typeof payload !== 'object') return {};
  return (payload as Record<string, any>)[storeId] || {};
}

function filterStoreDateBranchByMonth(branch: Record<string, any>, monthKey: string) {
  const out: Record<string, any> = {};
  Object.entries(branch || {}).forEach(([dateKey, value]) => {
    if (String(dateKey).startsWith(`${monthKey}-`)) out[dateKey] = value;
  });
  return out;
}

function sanitizeSettingsForBootstrap(settings: any = {}) {
  const light = { ...(settings || {}) };
  delete light.purchaseEntries;
  return {
    ...light,
    accessLogs: (light.accessLogs || []).map((item: any) => ({
      ...item,
      details: sanitizeLogText(item?.details),
      description: sanitizeLogText(item?.description),
      userName: sanitizeLogText(item?.userName),
      field: sanitizeLogText(item?.field),
    })),
    timeline: (light.timeline || []).map((item: any) => ({
      ...item,
      details: sanitizeLogText(item?.details),
      description: sanitizeLogText(item?.description),
      userName: sanitizeLogText(item?.userName),
      field: sanitizeLogText(item?.field),
    })),
  };
}

function buildLightDataFile(data: Record<string, any>) {
  const settings = { ...(data.settings || {}) };
  delete (settings as any).purchaseEntries;
  const light = {
    ...data,
    settings,
    _storage: {
      version: SPLIT_STORAGE_VERSION,
      split: true,
      updatedAt: getLocalDateTimeString(),
      folders: {
        caixa: 'data/caixa',
        fechamento: 'data/fechamento',
        lancamentos: 'data/lancamentos',
        compras: 'data/compras',
      },
    },
  };
  delete (light as any).caixa;
  delete (light as any).fechamento;
  delete (light as any).lancamentos;
  return light;
}

function materializeSplitData(baseData: Record<string, any>) {
  const caixa = readStoreDateBranch(splitDirs.caixa);
  const fechamento = readStoreDateBranch(splitDirs.fechamento);
  const lancamentos = readStoreDateBranch(splitDirs.lancamentos);
  const purchaseEntries = readPurchaseEntries();
  const settings = { ...(baseData.settings || {}) };
  if (Object.keys(purchaseEntries).length > 0) settings.purchaseEntries = purchaseEntries;
  return {
    ...baseData,
    settings,
    caixa,
    fechamento,
    lancamentos,
  };
}

function loadDataFromFile() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const data = fs.readFileSync(DATA_FILE, 'utf-8');
      return materializeSplitData(JSON.parse(data));
    }
  } catch (error) {
    console.error('[Server] Erro ao carregar dados:', error);
  }
  return null;
}

// Função para salvar dados no arquivo
function saveDataToFile(data: Record<string, any>, source = 'server') {
  checkStorageIntegrity(data, 'save', source);
  try {
    writeStoreDateBranch(splitDirs.caixa, data.caixa || {}, 'semester');
    writeStoreDateBranch(splitDirs.fechamento, data.fechamento || {}, 'year');
    writeStoreDateBranch(splitDirs.lancamentos, data.lancamentos || {}, 'year');
    writePurchaseEntries(data.settings?.purchaseEntries || {});
    safeWriteJson(DATA_FILE, buildLightDataFile(data));
    recordStorageIntegrity(data);
    scheduleCloudPush();
  } catch (error) {
    integrityBlocked = true;
    appendSyncAudit({ ts: getLocalDateTimeString(), event: 'storage_write_failed', source, dataFile: DATA_FILE });
    console.error('[Server] Erro ao salvar dados:', error);
    throw error;
  }
}

function createDailyBackup(reason = 'automatico') {
  try {
    checkStorageIntegrity(dataStore, 'daily_backup');
    const now = new Date();
    const pad = (value: number, size = 2) => String(value).padStart(size, '0');
    const dateKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const timeKey = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const unique = Math.random().toString(36).slice(2, 8);
    fs.mkdirSync(DAILY_BACKUP_DIR, { recursive: true });
    const fileName = `backup-completo-${dateKey}_${timeKey}-${unique}.json`;
    const filePath = path.join(DAILY_BACKUP_DIR, fileName);
    const snapshot = {
      backupType: 'completo-diario',
      reason,
      createdAt: getLocalDateTimeString(),
      sourceFile: DATA_FILE,
      data: dataStore,
    };
    safeWriteJson(filePath, snapshot);
    lastDailyBackupDate = dateKey;
    console.log(`[Backup] Backup diario criado: ${filePath}`);
    return filePath;
  } catch (error) {
    console.error('[Backup] Falha ao criar backup diario:', error);
    return null;
  }
}

function checkDailyBackupSchedule() {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  const dateKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  if (now.getHours() === 20 && now.getMinutes() === 0 && lastDailyBackupDate !== dateKey) {
    createDailyBackup('agendado-20h');
  }
}

type CloudSyncQueue = {
  id: string;
  createdAt: string;
  updatedAt: string;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
  payload: Record<string, any>;
};

let cloudPushTimer: NodeJS.Timeout | null = null;
let cloudPushInFlight = false;
let cloudPushQueued = false;
let cloudSyncQueue: CloudSyncQueue | null = null;

const createCloudSyncId = () =>
  `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const buildCloudSyncPayload = (cloudSyncId: string) => ({
  cloudSyncId,
  source: 'site',
  settings: {
    ...(dataStore.settings || {}),
    // As rotas e a tela de Compras usam os arquivos separados por ano.
    // Ler esses arquivos no momento do envio evita propagar uma copia antiga
    // mantida em memoria quando dados foram restaurados com o Node aberto.
    purchaseEntries: readPurchaseEntries(),
  },
  stores: dataStore.stores || {},
  debts: dataStore.debts || [],
  saldoDia: dataStore.saldoDia || 0,
  caixa: dataStore.caixa || {},
  fechamento: dataStore.fechamento || {},
  lancamentos: dataStore.lancamentos || {},
});

const buildCloudSyncChunks = (payload: Record<string, any>, queueId: string) => {
  const settings = { ...(payload.settings || {}) };
  const purchaseEntries = settings.purchaseEntries;
  const purchaseOptions = settings.purchaseOptions;
  const fiscalMobileSummary = settings.fiscalMobileSummary;
  delete settings.purchaseEntries;
  delete settings.purchaseOptions;
  delete settings.fiscalMobileSummary;
  const base = { source: payload.source || 'site' };
  const chunks = [
    { name: 'base', data: { ...base, settings, stores: payload.stores || {}, debts: payload.debts || [], saldoDia: payload.saldoDia || 0 } },
    { name: 'caixa', data: { ...base, caixa: payload.caixa || {} } },
    { name: 'fechamento', data: { ...base, fechamento: payload.fechamento || {} } },
    { name: 'lancamentos', data: { ...base, lancamentos: payload.lancamentos || {} } },
    { name: 'compras', data: { ...base, settings: { purchaseEntries: purchaseEntries || {}, purchaseOptions: purchaseOptions || {} } } },
    { name: 'fiscal', data: { ...base, settings: { fiscalMobileSummary: fiscalMobileSummary || null } } },
  ];
  return chunks.map((chunk, index) => {
    const cloudSyncId = `${queueId}-${index + 1}-${chunk.name}`;
    return { ...chunk, cloudSyncId, data: { ...chunk.data, cloudSyncId } };
  });
};

const persistCloudSyncQueue = () => {
  try {
    if (!cloudSyncQueue) {
      if (fs.existsSync(CLOUD_SYNC_QUEUE_FILE)) fs.unlinkSync(CLOUD_SYNC_QUEUE_FILE);
      return;
    }
    fs.mkdirSync(path.dirname(CLOUD_SYNC_QUEUE_FILE), { recursive: true });
    const tempFile = `${CLOUD_SYNC_QUEUE_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(cloudSyncQueue, null, 2), 'utf-8');
    try {
      fs.renameSync(tempFile, CLOUD_SYNC_QUEUE_FILE);
    } catch {
      fs.copyFileSync(tempFile, CLOUD_SYNC_QUEUE_FILE);
      fs.unlinkSync(tempFile);
    }
  } catch (error) {
    console.error('[CloudSync] Falha ao persistir fila:', error);
  }
};

const loadCloudSyncQueue = () => {
  try {
    if (!fs.existsSync(CLOUD_SYNC_QUEUE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(CLOUD_SYNC_QUEUE_FILE, 'utf-8'));
    if (parsed?.id && parsed?.payload && typeof parsed.payload === 'object') {
      parsed.payload.cloudSyncId = parsed.id;
      cloudSyncQueue = {
        ...parsed,
        attempts: Number(parsed.attempts || 0),
        nextAttemptAt: Number(parsed.nextAttemptAt || 0),
      };
      console.log(`[${getLocalDateTimeString()}] [CloudSync] Envio pendente restaurado: ${cloudSyncQueue?.id}`);
    }
  } catch (error) {
    console.error('[CloudSync] Falha ao restaurar fila:', error);
  }
};

const cloudRetryDelay = (attempts: number) => {
  const steps = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];
  return steps[Math.min(Math.max(attempts - 1, 0), steps.length - 1)];
};

const summarizeCloudSyncHttpError = (status: number, responseText: string, responseBody: any) => {
  const confirmedId = String(responseBody?.cloudSyncId || 'ausente');
  const content = String(responseText || '').trim();
  const isHtml = /^<!doctype html/i.test(content) || /^<html/i.test(content);
  const jsonMessage = responseBody?.message || responseBody?.error || responseBody?.details;
  const detail = jsonMessage
    ? String(jsonMessage)
    : isHtml
      ? 'resposta_html_do_render'
      : content
        ? content.replace(/\s+/g, ' ').slice(0, 120)
        : 'sem_corpo';

  return `HTTP ${status}; confirmacao=${confirmedId}; detalhe=${detail}`;
};

function armCloudPush(delayMs: number) {
  if (!ENABLE_CLOUD_PUSH || !CLOUD_SYNC_URL || !CLOUD_SYNC_TOKEN) return;
  if (cloudPushTimer) clearTimeout(cloudPushTimer);
  cloudPushTimer = setTimeout(() => {
    cloudPushTimer = null;
    void pushDataToCloud();
  }, Math.max(0, delayMs));
}

async function pushDataToCloud() {
  if (integrityBlocked) return;
  if (!ENABLE_CLOUD_PUSH || !CLOUD_SYNC_URL || !CLOUD_SYNC_TOKEN || !cloudSyncQueue) return;
  if (cloudPushInFlight) {
    cloudPushQueued = true;
    return;
  }

  const queued = cloudSyncQueue;
  const waitMs = queued.nextAttemptAt - Date.now();
  if (waitMs > 0) {
    armCloudPush(waitMs);
    return;
  }

  cloudPushInFlight = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90_000);
  try {
    const chunks = buildCloudSyncChunks(queued.payload, queued.id);
    for (const chunk of chunks) {
      const resp = await fetch(CLOUD_SYNC_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sync-token': CLOUD_SYNC_TOKEN,
          'x-cloud-sync-id': chunk.cloudSyncId,
        },
        body: JSON.stringify(chunk.data),
        signal: controller.signal,
      });
      const responseText = await resp.text().catch(() => '');
      let responseBody: any = null;
      try {
        responseBody = responseText ? JSON.parse(responseText) : null;
      } catch {
        responseBody = null;
      }
      const confirmed = resp.ok && responseBody?.success === true
        && responseBody?.cloudSyncId === chunk.cloudSyncId;
      if (!confirmed) {
        throw new Error(`${chunk.name}: ${summarizeCloudSyncHttpError(resp.status, responseText, responseBody)}`);
      }
    }

    if (cloudSyncQueue?.id === queued.id) {
      cloudSyncQueue = null;
      persistCloudSyncQueue();
    }
    // Confirmações são muito frequentes; exibir somente quando o modo de
    // diagnóstico estiver habilitado para não poluir o terminal.
    if (DEBUG_SYNC) {
      console.log(`[CloudSync] Confirmado pela nuvem: ${queued.id}`);
    }
  } catch (error: any) {
    if (cloudSyncQueue?.id === queued.id) {
      const attempts = queued.attempts + 1;
      const delay = cloudRetryDelay(attempts);
      cloudSyncQueue = {
        ...queued,
        attempts,
        nextAttemptAt: Date.now() + delay,
        lastError: String(error?.message || error),
      };
      persistCloudSyncQueue();
      console.error(
        `[${getLocalDateTimeString()}] [CloudSync] Envio pendente ${queued.id}; tentativa ${attempts}; nova tentativa em ${Math.round(delay / 1000)}s:`,
        error?.message || error,
      );
    }
  } finally {
    clearTimeout(timeout);
    cloudPushInFlight = false;
    if (cloudPushQueued) {
      cloudPushQueued = false;
      armCloudPush(250);
    } else if (cloudSyncQueue) {
      armCloudPush(Math.max(250, cloudSyncQueue.nextAttemptAt - Date.now()));
    }
  }
}

function scheduleCloudPush() {
  if (!ENABLE_CLOUD_PUSH || !CLOUD_SYNC_URL || !CLOUD_SYNC_TOKEN) return;
  const now = getLocalDateTimeString();
  const id = createCloudSyncId();
  cloudSyncQueue = {
    id,
    createdAt: cloudSyncQueue?.createdAt || now,
    updatedAt: now,
    attempts: 0,
    nextAttemptAt: Date.now() + 700,
    payload: buildCloudSyncPayload(id),
  };
  persistCloudSyncQueue();
  if (cloudPushInFlight) {
    cloudPushQueued = true;
    return;
  }
  armCloudPush(700);
}

function startCloudSyncKeepAlive() {
  if (!ENABLE_CLOUD_PUSH || !CLOUD_SYNC_URL || !CLOUD_SYNC_TOKEN) {
    console.log('[CloudSync] Sincronizacao automatica com a nuvem desativada.');
    return;
  }

  const reconcile = () => {
    if (cloudSyncQueue) {
      armCloudPush(Math.max(250, cloudSyncQueue.nextAttemptAt - Date.now()));
      return;
    }
    scheduleCloudPush();
  };

  // Envia o estado atual logo depois que o servidor inicia, sem depender
  // de o navegador abrir o localhost.
  setTimeout(reconcile, 2_000);

  // Mantem o Render ativo e reconcilia periodicamente todo o estado local.
  setInterval(reconcile, CLOUD_KEEPALIVE_MS);
  console.log(
    `[CloudSync] Sincronizacao autonoma ativa a cada ${Math.round(CLOUD_KEEPALIVE_MS / 60_000)} minuto(s).`,
  );
}

// Middleware
app.use(cors({
  origin: true,
  credentials: true
}));

// Diagnostico temporario de rede. Nao registra corpo, cookies, tokens ou senhas.
// Ajuda a identificar o computador e o ponto exato de uma interrupcao.
app.use((req: Request, res: Response, next: any) => {
  const diagnostic = {
    startedAt: Date.now(),
    socketBytesRead: req.socket.bytesRead,
    logged: false,
  };
  (req as any).__netDiagnostic = diagnostic;

  const writeDiagnostic = (event: string, extra = '') => {
    if (!NET_DIAG) return;
    if (diagnostic.logged) return;
    diagnostic.logged = true;
    const elapsedMs = Date.now() - diagnostic.startedAt;
    const receivedBytes = Math.max(0, req.socket.bytesRead - diagnostic.socketBytesRead);
    const declaredBytes = String(req.headers['content-length'] || 'desconhecido');
    const userAgent = String(req.headers['user-agent'] || '').replace(/[\r\n]/g, ' ').slice(0, 180);
    const referer = String(req.headers.referer || '').replace(/[\r\n]/g, ' ').slice(0, 180);
    console.warn(
      `[${getLocalDateTimeString()}] [NET-DIAG] evento=${event} ip=${getClientIp(req) || 'desconhecido'} `
      + `metodo=${req.method} rota=${req.originalUrl || req.url} duracaoMs=${elapsedMs} `
      + `bytesDeclarados=${declaredBytes} bytesSocket=${receivedBytes} status=${res.statusCode} `
      + `referer=${JSON.stringify(referer)} navegador=${JSON.stringify(userAgent)}${extra ? ` ${extra}` : ''}`
    );
  };

  req.once('aborted', () => writeDiagnostic('request-aborted'));
  res.once('close', () => {
    if (!res.writableEnded) writeDiagnostic('response-closed-before-finish');
  });
  res.once('finish', () => {
    const elapsedMs = Date.now() - diagnostic.startedAt;
    const syncRoute = (req.originalUrl || req.url).startsWith('/api/sync/');
    if (res.statusCode >= 400 || (syncRoute && elapsedMs >= 3000)) {
      writeDiagnostic(res.statusCode >= 400 ? 'http-error' : 'slow-sync');
    }
  });
  next();
});
app.use('/api/backup/restore-full', express.json({ limit: '32mb' }));
app.use(express.json({ limit: '10mb' }));

const parseCookies = (cookieHeader: string | undefined) => {
  const out: Record<string, string> = {};
  String(cookieHeader || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .forEach((pair) => {
      const eq = pair.indexOf('=');
      if (eq <= 0) return;
      const k = decodeURIComponent(pair.slice(0, eq).trim());
      const v = decodeURIComponent(pair.slice(eq + 1).trim());
      out[k] = v;
    });
  return out;
};

const hasSessionAuth = (req: Request) => {
  if (!WEB_LOGIN_USER || !WEB_LOGIN_PASS) return true;
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE] === 'ok';
};

const hasAppBypass = (req: Request) => {
  if (!APP_BYPASS_TOKEN) return false;
  const headerToken = String(req.headers['x-app-token'] || req.headers['x-sync-token'] || '');
  return headerToken === APP_BYPASS_TOKEN;
};

const isAuthEnabled = () => !!(WEB_LOGIN_USER && WEB_LOGIN_PASS);

// Login simples para proteger acesso web público em produção.
app.get('/login', (_req: Request, res: Response) => {
  if (!isAuthEnabled()) {
    return res.redirect('/');
  }
  return res.status(200).send(`
    <!doctype html>
    <html lang="pt-BR">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>Login</title>
        <style>
          body{font-family:Arial,sans-serif;background:#0b1220;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
          .box{background:#111827;padding:24px;border-radius:12px;min-width:320px;border:1px solid #374151}
          input{width:100%;padding:10px 12px;margin:8px 0;border-radius:8px;border:1px solid #374151;background:#0f172a;color:#e5e7eb}
          button{width:100%;padding:10px 12px;border-radius:8px;border:0;background:#2563eb;color:white;font-weight:600;cursor:pointer}
          .err{color:#f87171;min-height:18px}
        </style>
      </head>
      <body>
        <form class="box" method="POST" action="/login">
          <h2 style="margin-top:0">Acesso protegido</h2>
          <label>Usuário</label>
          <input name="user" autocomplete="username" />
          <label>Senha</label>
          <input name="pass" type="password" autocomplete="current-password" />
          <div class="err">${''}</div>
          <button type="submit">Entrar</button>
        </form>
      </body>
    </html>
  `);
});

app.post('/login', express.urlencoded({ extended: false }), (req: Request, res: Response) => {
  if (!isAuthEnabled()) return res.redirect('/');
  const user = normalizeAuthValue(req.body?.user || '');
  const pass = normalizeAuthValue(req.body?.pass || '');
  if (user === WEB_LOGIN_USER && pass === WEB_LOGIN_PASS) {
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=ok; Path=/; HttpOnly; SameSite=Lax${secure}`);
    return res.redirect('/');
  }
  return res.status(401).send(`
    <!doctype html>
    <html lang="pt-BR">
      <head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>Login</title></head>
      <body style="font-family:Arial;background:#0b1220;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center">
        <form method="POST" action="/login" style="background:#111827;padding:24px;border-radius:12px;min-width:320px;border:1px solid #374151">
          <h2 style="margin-top:0">Acesso protegido</h2>
          <label>Usuário</label>
          <input name="user" style="width:100%;padding:10px;margin:8px 0;border-radius:8px;border:1px solid #374151;background:#0f172a;color:#e5e7eb" />
          <label>Senha</label>
          <input name="pass" type="password" style="width:100%;padding:10px;margin:8px 0;border-radius:8px;border:1px solid #374151;background:#0f172a;color:#e5e7eb" />
          <div style="color:#f87171;min-height:18px">Usuário ou senha inválidos</div>
          <button style="width:100%;padding:10px;border-radius:8px;border:0;background:#2563eb;color:white;font-weight:600" type="submit">Entrar</button>
        </form>
      </body>
    </html>
  `);
});

app.post('/logout', (_req: Request, res: Response) => {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax`);
  return res.json({ success: true });
});

// Em produção online (Render), bloqueia qualquer escrita pública.
// Escrita só é permitida com token enviado pelo servidor local.
app.use((req: Request, res: Response, next) => {
  const isApiRoute = req.path.startsWith('/api/');
  if (isApiRoute && integrityBlocked) {
    return res.status(503).json({ success: false, message: 'Base bloqueada para recuperação. Consulte a auditoria do servidor.' });
  }
  const isAuthRoute = req.path === '/login' || req.path === '/logout';
  const isAuthenticatedNativeRoute = isNativeRoute(req.method, req.path);
  const providedSyncToken = String(req.headers['x-sync-token'] || '');
  const hasSyncTokenAuth = !!SYNC_TOKEN && providedSyncToken === SYNC_TOKEN;

  // As rotas nativas possuem autenticação Bearer e autorização próprias.
  // A lista é exata por método e caminho; nenhuma rota legada é liberada aqui.
  if (isAuthenticatedNativeRoute) return next();

  // Proteção de leitura/escrita para APIs quando login está ativo:
  // aceita sessão web OU token de bypass do app.
  if (isAuthEnabled() && isApiRoute && req.path !== '/api/health') {
    if (!hasSessionAuth(req) && !hasAppBypass(req) && !hasSyncTokenAuth) {
      return res.status(401).json({ success: false, error: 'unauthorized' });
    }
  }

  // Proteção para páginas web públicas.
  if (isAuthEnabled() && !isApiRoute && !isAuthRoute) {
    if (!hasSessionAuth(req)) {
      return res.redirect('/login');
    }
  }

  const isWriteMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase());
  if (!SYNC_TOKEN || !isApiRoute || !isWriteMethod) return next();

  const appBypassWritePaths = new Set([
    '/api/settings/clear-occurrences-by-date',
  ]);
  if (appBypassWritePaths.has(req.path) && hasAppBypass(req)) {
    return next();
  }

  if (!hasSyncTokenAuth) {
    return res.status(401).json({ success: false, error: 'write_blocked' });
  }
  return next();
});

// Dados em memória (para teste local)
// Em produção, isso seria um banco de dados
let dataStore: Record<string, any> = {
  stores: {},
  categories: [],
  entries: [],
  debts: [],
  settings: {},
  saldoDia: 0,
  caixa: {},
  fechamento: {},
  lancamentos: {},
};

// Recuperar primeiro qualquer transação nativa interrompida. O servidor não
// começa a atender requisições se o diário não puder ser resolvido.
const integrityReference = readJsonFile(integrityFile);
if (integrityReference?.counts) {
  integrityBaseline = integrityReference.counts;
} else {
  const recentBackups = listJsonFiles(DAILY_BACKUP_DIR)
    .filter(file => path.basename(file).startsWith('backup-completo-')).sort().slice(-3);
  for (const file of recentBackups) {
    const snapshot = readJsonFile(file)?.data;
    if (!snapshot) continue;
    for (const [section, count] of Object.entries(storageCounts(snapshot))) {
      integrityBaseline[section] = Math.max(integrityBaseline[section] || 0, count);
    }
  }
}
const pendingStorageJournal = path.join(DATA_DIR, '.native-transaction.json');
if (fs.existsSync(pendingStorageJournal)) {
  checkStorageIntegrity(readJsonFile(pendingStorageJournal)?.before ?? null, 'journal_recovery');
}
const nativeRecovery = recoverNativeStorage({ dataDir: DATA_DIR, dataFile: DATA_FILE });
if (nativeRecovery.result !== 'none') {
  console.log(`[NativeStorage] Recuperação na inicialização: ${nativeRecovery.result}`);
}

// Carregar dados do arquivo na inicialização
const loadedData = nativeRecovery.data || loadDataFromFile();
checkStorageIntegrity(loadedData, 'startup');
if (loadedData) {
  dataStore = loadedData;
  if (!normalizeSalesPassword(dataStore.settings?.senhaVendas)) {
    appendSyncAudit({ ts: getLocalDateTimeString(), event: 'sales_password_missing_on_startup', source: 'server' });
  }
  console.log('[Server] Dados carregados do arquivo');
  const startupLancamentosSync = syncLancamentosFromFechamento(
    dataStore.lancamentos || {},
    dataStore.fechamento || {},
    dataStore.settings || {},
  );
  dataStore.lancamentos = startupLancamentosSync.lancamentos;
  if (startupLancamentosSync.changes.length > 0) {
    appendSyncAudit({
      ts: getLocalDateTimeString(),
      event: 'fechamento_to_lancamentos_startup_repair',
      source: 'server',
      changedDays: startupLancamentosSync.changes.length,
      changes: startupLancamentosSync.changes.slice(0, 200),
    });
    console.log(`[Sync] Fechamento -> Lancamentos: ${startupLancamentosSync.changes.length} dia(s) reparado(s) na inicializacao.`);
  }
  saveDataToFile(dataStore);
  console.log('[Storage] Estrutura de dados separada carregada/atualizada');
}
loadCloudSyncQueue();
if (cloudSyncQueue) {
  armCloudPush(Math.max(500, cloudSyncQueue.nextAttemptAt - Date.now()));
}

const sharedFiscalReader = createClippFiscalReader();
const nativeHandlers = createNativeHandlers({
  getData: () => dataStore,
  replaceData: (next: Record<string, any>) => { dataStore = next; },
  dataDir: DATA_DIR,
  dataFile: DATA_FILE,
  backupDir: DAILY_BACKUP_DIR,
  secret: NATIVE_SESSION_SECRET,
  enabled: true,
  beforeCommit: (next: Record<string, any>) => checkStorageIntegrity(next, 'native_write', 'program'),
  afterCommit: (next: Record<string, any>) => {
    recordStorageIntegrity(next);
    scheduleCloudPush();
  },
  auditSalesPasswordRestore: (event: string, req: Request) => appendSyncAudit({
    ts: getLocalDateTimeString(), event, source: 'native_restore', clientIp: getClientIp(req),
  }),
  fiscalReader: sharedFiscalReader,
  priceService: createClippPriceService({
    dataDir: DATA_DIR,
    executable: process.env.CLIPP_ISQL_PATH || '',
    user: process.env.CLIPP_PRICE_DB_USER || '',
    password: process.env.CLIPP_PRICE_DB_PASSWORD || '',
    stores: {
      loja1: { database: process.env.CLIPP_DATABASE || '',
        user: process.env.CLIPP_PRICE_DB_USER_LOJA1 || process.env.CLIPP_PRICE_DB_USER || '',
        password: process.env.CLIPP_PRICE_DB_PASSWORD_LOJA1 || process.env.CLIPP_PRICE_DB_PASSWORD || '' },
      loja2: { database: process.env.CLIPP_DATABASE_LOJA2 || '',
        user: process.env.CLIPP_PRICE_DB_USER_LOJA2 || process.env.CLIPP_PRICE_DB_USER || '',
        password: process.env.CLIPP_PRICE_DB_PASSWORD_LOJA2 || process.env.CLIPP_PRICE_DB_PASSWORD || '' },
      loja3: { database: process.env.CLIPP_DATABASE_LOJA3 || '',
        user: process.env.CLIPP_PRICE_DB_USER_LOJA3 || process.env.CLIPP_PRICE_DB_USER || '',
        password: process.env.CLIPP_PRICE_DB_PASSWORD_LOJA3 || process.env.CLIPP_PRICE_DB_PASSWORD || '' },
    },
  }),
});
registerNativeRoutes(app, nativeHandlers);

// Leitura móvel do arquivo fiscal. O aplicativo usa esta rota somente para
// documentos já marcados como arquivados; nenhuma escrita é permitida aqui.
app.get('/api/mobile/fiscal-document/:accessKey', (req: Request, res: Response) => {
  const key = String(req.params.accessKey || '').replace(/\D/g, '');
  if (key.length !== 44)
    return res.status(400).json({ success: false, message: 'Chave fiscal inválida.' });
  const cache = path.join(DATA_DIR, 'fiscal-document-cache', `${key}.pdf`);
  const root = getFiscalArchiveDir();
  const year = `20${key.slice(2, 4)}`;
  const month = key.slice(4, 6);
  const candidates = [cache];
  try {
    for (const item of fs.readdirSync(root, { withFileTypes: true })) {
      if (!item.isDirectory() || item.name === '_sistema') continue;
      candidates.push(path.join(root, item.name, 'PDF', year, month, `${key}.pdf`));
    }
  } catch { /* arquivo fiscal ainda não configurado nesta máquina */ }
  const file = candidates.find(candidate => {
    try {
      const descriptor = fs.openSync(candidate, 'r');
      const header = Buffer.alloc(5);
      const count = fs.readSync(descriptor, header, 0, 5, 0);
      fs.closeSync(descriptor);
      return count === 5 && header.toString('ascii') === '%PDF-';
    } catch { return false; }
  });
  if (!file) return res.status(404).json({ success: false, message: 'PDF ainda não disponível neste servidor.' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  return res.sendFile(file);
});

const fiscalSummaryRefreshMs = Math.max(30_000,
  Number(process.env.FISCAL_SUMMARY_REFRESH_MS || 30_000));
let fiscalSummaryRefreshing = false;
const fiscalCollectorExecutable = path.resolve(process.cwd(), 'tools', 'fiscal-collector', 'Danado Fiscal Collector.exe');
// O coletor recebe do Node as regras atuais de período, lote e prioridades definidas no .env.clipp.
let fiscalCollectorRunning = false;
let clippArchiveImportRunning = false;
function runClippArchiveImport() {
  if (clippArchiveImportRunning) return;
  const importScript = path.resolve(process.cwd(), 'scripts', 'build-fiscal-archive.mjs');
  const indexScript = path.resolve(process.cwd(), 'scripts', 'build-fiscal-archive-index.mjs');
  if (!fs.existsSync(importScript) || !fs.existsSync(indexScript)) return;
  clippArchiveImportRunning = true;
  const runScript = (script: string, done: (code: number | null) => void) => {
    const child = spawn(process.execPath, [script], {
      cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => console.log(`[Fiscal/Arquivo] ${String(chunk).trim()}`));
    child.stderr.on('data', chunk => console.error(`[Fiscal/Arquivo] ${String(chunk).trim()}`));
    child.once('close', done);
  };
  runScript(importScript, importCode => {
    if (importCode !== 0) {
      clippArchiveImportRunning = false;
      console.error(`[Fiscal/Arquivo] Importação do Clipp terminou com código ${importCode}.`);
      return;
    }
    runScript(indexScript, indexCode => {
      clippArchiveImportRunning = false;
      console.log(`[Fiscal/Arquivo] Índice atualizado com código ${indexCode}.`);
      void refreshFiscalSummary(true);
    });
  });
}
function runFiscalCollector() {
  if (fiscalCollectorRunning || !fs.existsSync(fiscalCollectorExecutable)) return;
  fiscalCollectorRunning = true;
  const archiveDir = getFiscalArchiveDir();
  fs.mkdirSync(archiveDir, { recursive: true });
  const child = spawn(fiscalCollectorExecutable, [], {
    cwd: process.cwd(),
    env: { ...process.env, FISCAL_ARCHIVE_DIR: archiveDir },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => console.log(`[Fiscal/Coletor] ${String(chunk).trim()}`));
  child.stderr.on('data', chunk => console.error(`[Fiscal/Coletor] ${String(chunk).trim()}`));
  child.once('close', code => {
    fiscalCollectorRunning = false;
    console.log(`[Fiscal/Coletor] Finalizado com código ${code}.`);
    void refreshFiscalSummary(true);
  });
}

function effectiveLaunchValues(storeId: string, dateKey: string) {
  const launchValues = dataStore.lancamentos?.[storeId]?.[dateKey]?.values || {};
  const [year, month] = dateKey.split('-').map(Number);
  const monthData = (dataStore.stores?.[storeId]?.months || [])
    .find((item: any) => Number(item?.year) === year && Number(item?.month) === month);
  const storedValues = (monthData?.entries || [])
    .find((item: any) => String(item?.date || '') === dateKey)?.values || {};
  return { ...storedValues, ...launchValues };
}

function fiscalMoney(value: any) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const text = String(value ?? '').trim().replace(/R\$/gi, '').replace(/\s/g, '');
  if (!text) return 0;
  const normalized = text.includes(',') ? text.replace(/\./g, '').replace(',', '.') : text;
  const parsed = Number(normalized.replace(/[^0-9+\-.]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function calculateConfiguredCash(storeId: string, monthKey: string) {
  const [year, month] = monthKey.split('-').map(Number);
  const config = dataStore.settings?.customSaldoByStoreMonth?.[storeId]?.[monthKey]
    ?? createCounterDefaults(storeId, year, month);
  if (typeof config !== 'object') return 0;
  const selection = Array.isArray(config.selection) ? config.selection.map(String) : [];
  if (!selection.length) return fiscalMoney(config.total);
  const fallbackDays = Array.isArray(config.days) ? config.days.map(Number) : [];
  let total = 0;
  for (const key of selection) {
    const [maybeStore, maybeCategory] = String(key).split(':', 2);
    const sourceStore = maybeCategory ? maybeStore : storeId;
    const category = maybeCategory || maybeStore;
    const selectedDays = Array.isArray(config.daysBySelection?.[key])
      ? config.daysBySelection[key]
      : Array.isArray(config.daysByStore?.[sourceStore])
        ? config.daysByStore[sourceStore] : fallbackDays;
    for (const rawDay of selectedDays) {
      const day = Number(rawDay);
      if (!Number.isInteger(day) || day < 1 || day > 31) continue;
      const values = effectiveLaunchValues(sourceStore, `${monthKey}-${pad2(day)}`);
      total += fiscalMoney(values?.[category]);
    }
  }
  return Math.round(total * 100) / 100;
}

function readFiscalSummaryFromDisk() {
  try {
    if (!fs.existsSync(FISCAL_SUMMARY_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(FISCAL_SUMMARY_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    console.error('[Fiscal/Resumo] Falha ao ler cache:', error);
    return null;
  }
}

function fiscalSummaryContent(summary: any) {
  if (!summary || typeof summary !== 'object') return null;
  const { updatedAt: _ignoredUpdatedAt, ...content } = summary;
  return content;
}

function persistFiscalSummary(summary: any) {
  const previous = dataStore.settings?.fiscalMobileSummary || readFiscalSummaryFromDisk();
  if (JSON.stringify(fiscalSummaryContent(previous))
      === JSON.stringify(fiscalSummaryContent(summary))) {
    return false;
  }
  fs.mkdirSync(FISCAL_SUMMARY_DIR, { recursive: true });
  safeWriteJson(FISCAL_SUMMARY_FILE, summary);
  dataStore.settings ||= {};
  dataStore.settings.fiscalMobileSummary = summary;
  // O resumo fiscal pertence ao Clipp e não deve regravar os arquivos separados
  // de Caixa, Fechamento, Lançamentos ou Compras. Apenas o índice leve precisa
  // receber o novo resumo para o aplicativo e para a sincronização com o Render.
  safeWriteJson(DATA_FILE, buildLightDataFile(dataStore));
  scheduleCloudPush();
  return true;
}

function readSefazPendingDocuments() {
  const rows: any[] = [];
  for (const storeId of ['loja1', 'loja2', 'loja3']) {
    try {
      const file = path.join(SEFAZ_PENDING_DIR, storeId, 'pendentes.json');
      if (!fs.existsSync(file)) continue;
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      const stored = state?.Documents ?? state?.documents ?? {};
      const documents = Array.isArray(stored) ? stored : Object.values(stored);
      for (const raw of documents as any[]) {
        const accessKey = String(raw?.AccessKey ?? raw?.accessKey ?? '').replace(/\D/g, '');
        const emissionDate = String(raw?.EmissionDate ?? raw?.emissionDate ?? '');
        if (accessKey.length !== 44 || !emissionDate) continue;
        rows.push({
          storeId,
          documentType: 'NF não cadastrada',
          emissionDate,
          recipient: String(raw?.Recipient ?? raw?.recipient ?? 'Empresa não informada'),
          accessKey,
          total: Number(raw?.Total ?? raw?.total ?? 0),
          source: 'SEFAZ MDe direto',
        });
      }
    } catch (error) {
      console.error(`[Fiscal/Resumo] Cache SEFAZ de ${storeId} ignorado:`, error);
    }
  }
  return rows;
}

function readArchivedFiscalKeys() {
  const keys = new Set<string>();
  try {
    const statusFile = path.join(getFiscalArchiveDir(), '_sistema', 'documentos-arquivados.json');
    const parsed = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    for (const key of Object.entries(parsed || {})
      .filter(([, value]: any) => value?.Xml === true || value?.xml === true
        || value?.Pdf === true || value?.pdf === true)
      .map(([key]) => String(key))) keys.add(key);
  } catch { }
  try {
    const indexFile = path.join(getFiscalArchiveDir(), '_sistema', 'chaves-arquivadas.txt');
    for (const line of fs.readFileSync(indexFile, 'utf8').split(/\r?\n/)) {
      const key = line.trim();
      if (/^\d{44}$/.test(key)) keys.add(key);
    }
  } catch { }
  return keys;
}

async function refreshFiscalSummary(forceRefresh = false) {
  if (fiscalSummaryRefreshing) return dataStore.settings?.fiscalMobileSummary || readFiscalSummaryFromDisk();
  const sources = dataStore.settings?.clippSources;
  if (!sharedFiscalReader.configured?.(sources))
    return dataStore.settings?.fiscalMobileSummary || readFiscalSummaryFromDisk();
  fiscalSummaryRefreshing = true;
  try {
    const result = await sharedFiscalReader.read({ months: 36, sources, forceRefresh });
    const clippDocuments = Array.isArray(result?.documents) ? result.documents : [];
    const knownFiscalKeys = new Set(clippDocuments
      .map((row: any) => `${String(row?.storeId || '')}|${String(row?.accessKey || '').replace(/\D/g, '')}`));
    const sefazDocuments = readSefazPendingDocuments()
      .filter((row: any) => !knownFiscalKeys.has(`${row.storeId}|${row.accessKey}`));
    const allDocuments = [...clippDocuments, ...sefazDocuments];
    const archivedKeys = readArchivedFiscalKeys();
    const today = new Date();
    const cutoff24 = new Date(today.getFullYear(), today.getMonth() - 23, 1);
    const cutoff36 = new Date(today.getFullYear(), today.getMonth() - 35, 1);
    const documents = allDocuments
      .filter((row: any) => ['NF de entrada', 'NF não cadastrada', 'NF-e'].includes(String(row?.documentType || '')))
      .map((row: any) => ({
        storeId: String(row.storeId || ''),
        type: String(row.documentType || ''),
        date: String(row.emissionDate || '').slice(0, 10),
        emissionDate: String(row.emissionDate || ''),
        company: String(row.recipient || 'Empresa não informada'),
        accessKey: String(row.accessKey || '').replace(/\D/g, ''),
        value: Math.round(Number(row.total || 0) * 100) / 100,
        archived: archivedKeys.has(String(row.accessKey || '').replace(/\D/g, '')),
      }))
      .filter((row: any) => {
        if (!/^loja[123]$/.test(row.storeId) || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) return false;
        if (String(row.company || '').toLocaleUpperCase('pt-BR').includes('SEA TELECOM')) return false;
        const date = new Date(`${row.date}T00:00:00`);
        return date >= (row.type === 'NF-e' ? cutoff36 : cutoff24);
      })
      .sort((a: any, b: any) => b.date.localeCompare(a.date));
    const monthKey = getLocalDateString().slice(0, 7);
    const systemByStore: Record<string, number> = {};
    for (const storeId of ['loja1', 'loja2', 'loja3']) {
      systemByStore[storeId] = Math.round(clippDocuments
        .filter((row: any) => String(row.storeId || '') === storeId
          && String(row.emissionDate || '').startsWith(monthKey)
          && ['NF-e', 'NFC-e'].includes(String(row.documentType || ''))
          && String(row.status || '') === 'Autorizada'
          && row.includedInClippTotal === true)
        .reduce((sum: number, row: any) => sum + Number(row.total || 0), 0) * 100) / 100;
    }
    const summary = {
      version: 3,
      months: 36,
      updatedAt: new Date().toISOString(),
      documents,
      systemMonth: monthKey,
      systemByStore,
    };
    const changed = persistFiscalSummary(summary);
    if (changed) {
      console.log(`[Fiscal/Resumo] Alterado: ${documents.length} documento(s), seis meses.`);
      return summary;
    }
    console.log(`[Fiscal/Resumo] Sem alteração: ${documents.length} documento(s). Nenhum arquivo regravado.`);
    return dataStore.settings?.fiscalMobileSummary || readFiscalSummaryFromDisk() || summary;
  } catch (error) {
    console.error('[Fiscal/Resumo] Não foi possível atualizar; cache anterior preservado:', error);
    return dataStore.settings?.fiscalMobileSummary || readFiscalSummaryFromDisk();
  } finally {
    fiscalSummaryRefreshing = false;
  }
}

app.get('/api/fiscal/resumo', (_req: Request, res: Response) => {
  const summary = dataStore.settings?.fiscalMobileSummary || readFiscalSummaryFromDisk();
  if (!summary) return res.status(503).json({ success: false, message: 'Resumo fiscal ainda não disponível.' });
  return res.json({ success: true, data: summary });
});

app.get('/api/alcy/indicadores', async (req: Request, res: Response) => {
  if (String(req.query.refresh || '') === '1') {
    await refreshFiscalSummary(true);
  }
  const summary = dataStore.settings?.fiscalMobileSummary || readFiscalSummaryFromDisk();
  const monthKey = getLocalDateString().slice(0, 7);
  if (!summary || summary.systemMonth !== monthKey || !summary.systemByStore) {
    return res.status(503).json({ success: false, message: 'Indicadores do Sistema Alcy ainda não atualizados.' });
  }
  const systemByStore = summary.systemByStore;
  const stores = ['loja1', 'loja2', 'loja3'].map((storeId) => {
    const cash = calculateConfiguredCash(storeId, monthKey);
    const system = Number(systemByStore?.[storeId] || 0);
    const missingInvoices = Math.max(0, Math.round((cash - system) * 100) / 100);
    return {
      storeId,
      value: missingInvoices,
      missingInvoices,
      cash,
      system,
    };
  });
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  return res.json({ success: true, data: { month: monthKey, updatedAt: summary?.updatedAt || null, stores } });
});
// ==================== APIs REST ====================

// Health check
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: getLocalDateTimeString() });
});

app.get('/api/access/context', (req: Request, res: Response) => {
  const now = new Date();
  const defaultDate = new Date(now);
  defaultDate.setDate(defaultDate.getDate() - 1);

  const hour = now.getHours();
  const clientIp = getClientIp(req);
  const specialMorning = true;
  const fechamentoPreviousDay = isFechamentoPreviousDayWindow(hour);

  res.json({
    success: true,
    data: {
      // No Render, SYNC_TOKEN identifica o servidor que recebe o espelho do
      // computador local. O navegador e o aplicativo apenas consultam dados;
      // somente o Node local, portando esse token, pode atualizar o espelho.
      readOnly: Boolean(SYNC_TOKEN),
      clientIp,
      directSalesLogin: AUTO_SALES_LOGIN_IPS.has(clientIp),
      specialMorning,
      fechamentoPreviousDay,
      serverDate: getLocalDateString(now),
      serverTime: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
      defaultDate: fechamentoPreviousDay ? getLocalDateString(defaultDate) : getLocalDateString(now),
      morningWindow: {
        start: `${String(MORNING_PANEL_START_HOUR).padStart(2, '0')}:00`,
        end: `${String(MORNING_PANEL_END_HOUR).padStart(2, '0')}:00`,
      },
    },
    timestamp: getLocalDateTimeString(now),
  });
});

// ==================== STORES ====================
app.get('/api/stores', (_req: Request, res: Response) => {
  res.json(dataStore.stores);
});

app.post('/api/stores', (req: Request, res: Response) => {
  const { id, storeName, cnpj } = req.body;
  const store = { id, storeName, cnpj, createdAt: getLocalDateTimeString() };
  dataStore.stores.push(store);
  res.json(store);
});

// ==================== CATEGORIES ====================
app.get('/api/categories/:storeId', (req: Request, res: Response) => {
  const { storeId } = req.params;
  const categories = dataStore.categories.filter((c: any) => c.storeId === storeId);
  res.json(categories);
});

app.post('/api/categories', (req: Request, res: Response) => {
  const { id, storeId, name, operation, order } = req.body;
  const category = { id, storeId, name, operation, order, createdAt: getLocalDateTimeString() };
  dataStore.categories.push(category);
  res.json(category);
});

app.put('/api/categories/:id', (req: Request, res: Response) => {
  const { id } = req.params;
  const { name, operation, order } = req.body;
  const index = dataStore.categories.findIndex((c: any) => c.id === id);
  if (index !== -1) {
    dataStore.categories[index] = { ...dataStore.categories[index], name, operation, order, updatedAt: getLocalDateTimeString() };
    res.json(dataStore.categories[index]);
  } else {
    res.status(404).json({ error: 'Category not found' });
  }
});

app.delete('/api/categories/:id', (req: Request, res: Response) => {
  const { id } = req.params;
  dataStore.categories = dataStore.categories.filter((c: any) => c.id !== id);
  res.json({ success: true });
});

// ==================== ENTRIES ====================
app.get('/api/entries/:storeId/:year/:month', (req: Request, res: Response) => {
  const { storeId, year, month } = req.params;
  const monthStr = String(month).padStart(2, '0');
  const datePrefix = `${year}-${monthStr}`;
  const entries = dataStore.entries.filter((e: any) => 
    e.storeId === storeId && e.date.startsWith(datePrefix)
  );
  res.json(entries);
});

app.post('/api/entries', (req: Request, res: Response) => {
  const { id, storeId, date, values } = req.body;
  const entry = { id, storeId, date, values, createdAt: getLocalDateTimeString() };
  dataStore.entries.push(entry);
  res.json(entry);
});

app.put('/api/entries/:id', (req: Request, res: Response) => {
  const { id } = req.params;
  const { values } = req.body;
  const index = dataStore.entries.findIndex((e: any) => e.id === id);
  if (index !== -1) {
    dataStore.entries[index] = { ...dataStore.entries[index], values, updatedAt: getLocalDateTimeString() };
    res.json(dataStore.entries[index]);
  } else {
    res.status(404).json({ error: 'Entry not found' });
  }
});

// ==================== DEBTS ====================
app.get('/api/debts', (_req: Request, res: Response) => {
  res.json(dataStore.debts);
});

app.post('/api/debts', (req: Request, res: Response) => {
  const { id, personName, description, amount, date } = req.body;
  const debt = { id, personName, description, amount, date, paid: false, createdAt: getLocalDateTimeString() };
  dataStore.debts.push(debt);
  res.json(debt);
});

app.put('/api/debts/:id', (req: Request, res: Response) => {
  const { id } = req.params;
  const { paid, paidDate, paidAmount } = req.body;
  const index = dataStore.debts.findIndex((d: any) => d.id === id);
  if (index !== -1) {
    dataStore.debts[index] = { ...dataStore.debts[index], paid, paidDate, paidAmount, updatedAt: getLocalDateTimeString() };
    res.json(dataStore.debts[index]);
  } else {
    res.status(404).json({ error: 'Debt not found' });
  }
});

app.delete('/api/debts/:id', (req: Request, res: Response) => {
  const { id } = req.params;
  dataStore.debts = dataStore.debts.filter((d: any) => d.id !== id);
  res.json({ success: true });
});

const validateSalesPasswordForSettingsClear = (req: Request, res: Response) => {
  const incomingPassword = String(req.body?.password || '').trim();
  const salesPassword = String(dataStore.settings?.senhaVendas || '2512').trim();
  if (!incomingPassword || incomingPassword !== salesPassword) {
    res.status(401).json({
      success: false,
      message: 'Senha de vendas inválida.',
    });
    return false;
  }
  return true;
};

// Limpeza explícita do relatório de acessos (persistente em arquivo)
app.post('/api/settings/clear-access-logs', (req: Request, res: Response) => {
  try {
    if (!validateSalesPasswordForSettingsClear(req, res)) return;
    const currentSettings = dataStore.settings || {};
    dataStore.settings = {
      ...currentSettings,
      accessLogs: [],
    };
    saveDataToFile(dataStore);
    return res.json({
      success: true,
      message: 'Relatório de acessos limpo com sucesso.',
      timestamp: getLocalDateTimeString(),
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: 'Falha ao limpar relatório de acessos.',
      error: String(error?.message || error),
    });
  }
});

// Limpeza explícita da timeline de alterações (persistente em arquivo)
app.post('/api/settings/clear-timeline', (req: Request, res: Response) => {
  try {
    if (!validateSalesPasswordForSettingsClear(req, res)) return;
    const currentSettings = dataStore.settings || {};
    dataStore.settings = {
      ...currentSettings,
      timeline: [],
    };
    saveDataToFile(dataStore);
    return res.json({
      success: true,
      message: 'Timeline limpa com sucesso.',
      timestamp: getLocalDateTimeString(),
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: 'Falha ao limpar timeline.',
      error: String(error?.message || error),
    });
  }
});

app.post('/api/settings/clear-occurrences-by-date', (req: Request, res: Response) => {
  try {
    if (!validateSalesPasswordForSettingsClear(req, res)) return;
    const date = String(req.body?.date || '').slice(0, 10);
    const storeId = String(req.body?.storeId || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ success: false, message: 'Data inválida.' });
    }

    const localDateFromTimestamp = (timestamp: any) => {
      const d = new Date(Number(timestamp || 0));
      if (!Number.isFinite(d.getTime())) return '';
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    };
    const itemDate = (item: any) => String(item?.date || '').slice(0, 10) || localDateFromTimestamp(item?.timestamp);
    const matches = (item: any) => itemDate(item) === date && (!storeId || item?.storeId === storeId);

    const currentSettings = dataStore.settings || {};
    const beforeAccess = Array.isArray(currentSettings.accessLogs) ? currentSettings.accessLogs.length : 0;
    const beforeTimeline = Array.isArray(currentSettings.timeline) ? currentSettings.timeline.length : 0;
    const accessLogs = (currentSettings.accessLogs || []).filter((item: any) => !matches(item));
    const timeline = (currentSettings.timeline || []).filter((item: any) => !matches(item));

    dataStore.settings = {
      ...currentSettings,
      accessLogs,
      timeline,
    };
    saveDataToFile(dataStore);

    return res.json({
      success: true,
      date,
      storeId,
      removedAccessLogs: beforeAccess - accessLogs.length,
      removedTimeline: beforeTimeline - timeline.length,
      timestamp: getLocalDateTimeString(),
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: 'Falha ao limpar ocorrências do dia.',
      error: String(error?.message || error),
    });
  }
});

// ==================== APP DATA SYNC ====================
// Salvar dados do AppContext (settings, stores, debts, saldoDia)
const mergeCustomSaldoByStoreMonth = (current: any = {}, incoming: any = {}) => {
  const merged: Record<string, any> = { ...(current || {}) };
  Object.entries(incoming || {}).forEach(([storeId, months]: [string, any]) => {
    const mergedMonths: Record<string, any> = { ...(merged[storeId] || {}) };
    Object.entries(months || {}).forEach(([monthKey, incomingConfig]: [string, any]) => {
      const currentConfig = mergedMonths[monthKey];
      const parseUpdatedAt = (value: any) => {
        const raw = String(value?.updatedAt || '').trim();
        if (!raw) return 0;
        const parsed = Date.parse(raw.replace(' ', 'T'));
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const currentTime = parseUpdatedAt(currentConfig);
      const incomingTime = parseUpdatedAt(incomingConfig);
      // Uma aba antiga do site pode continuar sincronizando em segundo plano.
      // Ela nunca deve restaurar dias/categorias anteriores sobre uma configuração nova.
      if (!currentConfig || incomingTime >= currentTime || (incomingTime === 0 && currentTime === 0))
        mergedMonths[monthKey] = incomingConfig;
    });
    merged[storeId] = mergedMonths;
  });
  return merged;
};

const mergeCustomSaldoHistory = (current: any[] = [], incoming: any[] = []) => {
  const byId = new Map<string, any>();
  [...(current || []), ...(incoming || [])].forEach((item: any) => {
    if (item?.id) byId.set(String(item.id), item);
  });
  return Array.from(byId.values())
    .sort((a: any, b: any) => Number(a?.timestamp || 0) - Number(b?.timestamp || 0))
    .slice(-500);
};

const logContadorChanges = (
  currentSettings: any,
  incomingSettings: any,
  context: { source?: string; clientId?: string; machineName?: string; clientIp?: string; actor?: string },
) => {
  const incomingConfigs = incomingSettings?.customSaldoByStoreMonth;
  if (!incomingConfigs || typeof incomingConfigs !== 'object') return;

  const history = Array.isArray(incomingSettings?.customSaldoHistory)
    ? incomingSettings.customSaldoHistory
    : [];

  Object.entries(incomingConfigs).forEach(([storeId, months]: [string, any]) => {
    Object.entries(months || {}).forEach(([monthKey, after]: [string, any]) => {
      const before = currentSettings?.customSaldoByStoreMonth?.[storeId]?.[monthKey];
      if (JSON.stringify(before || null) === JSON.stringify(after || null)) return;

      const matchingHistory = [...history]
        .reverse()
        .find((item: any) => item?.storeId === storeId && item?.monthKey === monthKey);
      appendContadorMovementLog({
        ts: getLocalDateTimeString(),
        event: 'contador_config_updated',
        source: sanitizeLogText(context.source || 'site'),
        clientId: sanitizeLogText(context.clientId),
        machineName: sanitizeLogText(context.machineName),
        clientIp: sanitizeLogText(context.clientIp),
        actor: sanitizeLogText(matchingHistory?.actor || context.actor || 'Nao identificado'),
        action: sanitizeLogText(matchingHistory?.action || 'update'),
        storeId: sanitizeLogText(storeId),
        monthKey: sanitizeLogText(monthKey),
        previousSelectionLabels: matchingHistory?.previousSelectionLabels || [],
        selectionLabels: matchingHistory?.selectionLabels || [],
        before: before || null,
        after: after || null,
      });
    });
  });
};

app.post('/api/sync/save', (req: Request, res: Response) => {
  const {
    source = 'site',
    settings,
    stores,
    debts,
    saldoDia,
    caixa,
    fechamento,
    lancamentos,
    lancamentosCompacto,
    programAuditEvents,
    clientId,
    machineName,
    actionUserName,
    actionPassword,
    userName,
    username,
    user,
    actorName,
    actor,
    password,
    pass,
    senha,
    senhaAcao,
    senha_acao,
    action_password,
    user_password,
    senhaUsuario,
    senhaUsuarioAcao,
    senha_usuario_acao,
    syncMeta,
    cloudSyncId,
  } = req.body;
  if (source === 'program' && caixa && typeof caixa === 'object') {
    const auditEvents = Array.isArray(programAuditEvents) ? programAuditEvents : [];
    const rejectedDays = summarizeCaixaPayload(caixa).flatMap(({ storeId, date, counts }) => {
      if (Object.values(counts).some(count => count > 0)) return [];
      const previousDay = dataStore.caixa?.[storeId]?.[date];
      const unconfirmed = CAIXA_ITEM_CATEGORIES.flatMap(category =>
        (Array.isArray(previousDay?.[category]) ? previousDay[category] : [])
          .filter((item: any) => !auditEvents.some(event =>
            programDeleteEventMatchesItem(event, { storeId, date, category, item }))));
      return unconfirmed.length ? [{ storeId, date, protectedItems: unconfirmed.length }] : [];
    });
    if (rejectedDays.length) {
      appendSyncAudit({
        ts: getLocalDateTimeString(), event: 'program_empty_caixa_day_rejected', source,
        clientId: sanitizeLogText(clientId), machineName: sanitizeLogText(machineName),
        clientIp: getClientIp(req), days: rejectedDays,
      });
      return res.status(409).json({
        success: false,
        error: 'empty_caixa_day_rejected',
        message: 'O servidor preservou o dia com movimento. Recarregue o Caixa antes de sincronizar.',
      });
    }
  }
  const dataStoreBeforeRequest = JSON.stringify(dataStore);
  const previousSalesPassword = normalizeSalesPassword(dataStore.settings?.senhaVendas);
  const auditSalesPasswordSync = (event: string) => appendSyncAudit({
    ts: getLocalDateTimeString(),
    event,
    source: source === 'site' || source === 'program' ? source : 'other',
    clientId: sanitizeLogText(clientId),
    machineName: sanitizeLogText(machineName),
    clientIp: getClientIp(req),
  });
  if (settings && Object.hasOwn(settings, 'senhaVendas') && !normalizeSalesPassword(settings.senhaVendas)) {
    delete settings.senhaVendas;
    auditSalesPasswordSync('sales_password_empty_sync_ignored');
  }
  if (lancamentos && typeof lancamentos === 'object') {
    const invalidLaunchDate = Object.values(lancamentos as Record<string, any>)
      .flatMap((byDate: any) => Object.keys(byDate || {}))
      .find(isDateBeforeMinimum);
    if (invalidLaunchDate) return res.status(400).json({ success: false,
      message: `Não é permitido criar ou alterar lançamentos anteriores a ${MIN_OPERATION_YEAR}.` });
  }
  if (DEBUG_SYNC) {
    console.log('[DEBUG] Sync/Save recebido');
  console.log('[DEBUG] Lancamentos:', lancamentos ? 'SIM' : 'NÃO');
  console.log('[DEBUG] Settings:', settings ? 'SIM' : 'NÃO');
  }
  // Modo estabilização temporário: força sincronização "ambos" para reduzir conflitos de bloqueio.
  const currentSyncPreference = dataStore.settings?.syncPreference;
  const syncPreference = currentSyncPreference === 'site' || currentSyncPreference === 'program'
    ? currentSyncPreference
    : 'program';
  const hasSyncTokenAuth = !!SYNC_TOKEN && String(req.headers['x-sync-token'] || '') === SYNC_TOKEN;
  const sourceAllowed = true;
  const programEventContext = {
    actionUserName,
    actionPassword,
    userName,
    username,
    user,
    actorName,
    actor,
    password,
    pass,
    senha,
    senhaAcao,
    senha_acao,
    action_password,
    user_password,
    senhaUsuario,
    senhaUsuarioAcao,
    senha_usuario_acao,
  };
  const normalizedProgramAuditEvents = Array.isArray(programAuditEvents)
    ? programAuditEvents.map((ev: any) => ({ ...programEventContext, ...ev }))
    : [];
  if (source === 'program' && caixa) {
    const storeDays = summarizeCaixaPayload(caixa);
    const incomingCount = storeDays.reduce((total, day) => total +
      Object.values(day.counts).reduce((count, value) => count + value, 0), 0);
    const addedCount = storeDays.reduce((total, day) => total +
      Object.entries(day.counts).reduce((count, [category, value]) => count +
        Math.max(0, value - (dataStore.caixa?.[day.storeId]?.[day.date]?.[category]?.length || 0)), 0), 0);
    if (addedCount >= 20) {
      appendSyncAudit({ ts: getLocalDateTimeString(), event: 'large_caixa_sync_received', source,
        clientId: sanitizeLogText(clientId), machineName: sanitizeLogText(machineName),
        clientIp: getClientIp(req), serverRevision: dataStore._syncMeta?.caixaFechamentoVersion ?? 0,
        clientRevision: syncMeta?.caixaFechamentoVersion ?? req.body?._syncMeta?.caixaFechamentoVersion,
        incomingCount, addedCount, storeDays });
    }
    appendCaixaMovementLog({
      ts: getLocalDateTimeString(),
      event: 'program_caixa_payload_received',
      source,
      clientId: sanitizeLogText(clientId),
      machineName: sanitizeLogText(machineName),
      syncVersion: Number(syncMeta?.caixaFechamentoVersion ?? req.body?._syncMeta?.caixaFechamentoVersion),
      auditEventsCount: normalizedProgramAuditEvents.length,
      storeDays,
    });
  }
  if (source === 'program' && normalizedProgramAuditEvents.length > 0) {
    normalizedProgramAuditEvents.forEach((event: any) => {
      appendCaixaMovementLog({
        ts: getLocalDateTimeString(),
        event: 'program_audit_event_received',
        source,
        clientId: sanitizeLogText(clientId),
        machineName: sanitizeLogText(machineName),
        action: sanitizeLogText(event?.action),
        storeId: sanitizeLogText(event?.storeId || event?.store || event?.loja),
        date: sanitizeLogText(event?.date || event?.data || event?.day),
        field: sanitizeLogText(event?.field || event?.category || event?.categoria || event?.tipo || event?.typeName),
        itemId: sanitizeLogText(event?.itemId || event?.annotationId || event?.productId || event?.idItem),
        oldField: sanitizeLogText(event?.oldField),
        newField: sanitizeLogText(event?.newField),
        oldDescription: sanitizeLogText(event?.oldDescription),
        newDescription: sanitizeLogText(event?.newDescription),
        details: sanitizeLogText(event?.details || event?.description || event?.descricao),
        oldValue: event?.oldValue,
        newValue: event?.newValue,
        userName: sanitizeLogText(event?.userName || event?.actionUserName || event?.usuario || event?.user),
      });
    });
  }

  if (!sourceAllowed) {
    if (source === 'site' && settings) {
      const has = (k: string) => Object.prototype.hasOwnProperty.call(settings, k);
      const partialSettings: Record<string, any> = {};
      let changed = false;

      if (has('senhaVendas') && typeof settings.senhaVendas === 'string' && settings.senhaVendas.trim()) {
        partialSettings.senhaVendas = settings.senhaVendas.trim();
      }
      if (has('actionUsers') && Array.isArray(settings.actionUsers)) {
        partialSettings.actionUsers = settings.actionUsers;
      }
      if (has('accessLogs') && Array.isArray(settings.accessLogs)) {
        partialSettings.accessLogs = settings.accessLogs;
      }
      if (has('timeline') && Array.isArray(settings.timeline)) {
        partialSettings.timeline = settings.timeline;
      }
      if (has('customSaldoByStoreMonth') && settings.customSaldoByStoreMonth && typeof settings.customSaldoByStoreMonth === 'object') {
        partialSettings.customSaldoByStoreMonth = settings.customSaldoByStoreMonth;
      }
      if (has('customSaldoHistory') && Array.isArray(settings.customSaldoHistory)) {
        partialSettings.customSaldoHistory = settings.customSaldoHistory;
      }
      if (has('customSaldoBackups') && Array.isArray(settings.customSaldoBackups)) {
        partialSettings.customSaldoBackups = settings.customSaldoBackups;
      }
      if (has('customSaldoSelection') && Array.isArray(settings.customSaldoSelection)) {
        partialSettings.customSaldoSelection = settings.customSaldoSelection;
      }
      if (has('customSaldoDays') && Array.isArray(settings.customSaldoDays)) {
        partialSettings.customSaldoDays = settings.customSaldoDays;
      }
      if (has('clippSources') && settings.clippSources && typeof settings.clippSources === 'object') {
        partialSettings.clippSources = settings.clippSources;
      }
      if (has('historicalPurchaseXmlPath') && typeof settings.historicalPurchaseXmlPath === 'string') {
        partialSettings.historicalPurchaseXmlPath = settings.historicalPurchaseXmlPath.trim();
      }
      if (has('fiscalArchivePath') && typeof settings.fiscalArchivePath === 'string') {
        const requestedPath = settings.fiscalArchivePath.trim();
        partialSettings.fiscalArchivePath = requestedPath || 'arquivo-fiscal-central';
      }
      if (has('purchaseEntries') || has('purchaseOptions')) {
        appendPurchaseMovementLog({
          ts: getLocalDateTimeString(),
          event: 'general_sync_purchase_payload_rejected',
          source,
          clientId: sanitizeLogText(clientId),
          machineName: sanitizeLogText(machineName),
          clientIp: getClientIp(req),
          reason: 'Compras so podem ser alteradas pelas rotas /api/compras.',
          incomingEntriesSummary: has('purchaseEntries')
            ? summarizePurchaseEntries(settings.purchaseEntries || {})
            : undefined,
          incomingOptionsSummary: has('purchaseOptions')
            ? summarizePurchaseOptions(settings.purchaseOptions || {})
            : undefined,
        });
      }

      if (Object.keys(partialSettings).length > 0) {
        if (partialSettings.customSaldoByStoreMonth) {
          partialSettings.customSaldoByStoreMonth = mergeCustomSaldoByStoreMonth(
            dataStore.settings?.customSaldoByStoreMonth || {},
            partialSettings.customSaldoByStoreMonth
          );
        }
        if (Array.isArray(partialSettings.customSaldoHistory)) {
          partialSettings.customSaldoHistory = mergeCustomSaldoHistory(
            dataStore.settings?.customSaldoHistory || [], partialSettings.customSaldoHistory
          );
        }
        logContadorChanges(dataStore.settings || {}, partialSettings, {
          source,
          clientId,
          machineName,
          clientIp: getClientIp(req),
          actor: actionUserName || userName || username || user || actorName || actor,
        });
        dataStore.settings = {
          ...(dataStore.settings || {}),
          ...partialSettings,
        };
        changed = true;
      }
      if (changed) {
        saveDataToFile(dataStore);
        if (normalizeSalesPassword(dataStore.settings?.senhaVendas) !== previousSalesPassword) {
          auditSalesPasswordSync('sales_password_sync_changed');
        }
        return res.json({
          success: true,
          partial: true,
          message: 'settings parciais sincronizadas',
          timestamp: getLocalDateTimeString(),
        });
      }
    }
    // Permite somente troca da preferência de sincronização para destravar o modo.
    if (settings?.syncPreference && ['site', 'program', 'both'].includes(settings.syncPreference)) {
      dataStore.settings = { ...(dataStore.settings || {}), syncPreference: settings.syncPreference };
      saveDataToFile(dataStore);
      return res.json({
        success: true,
        partial: true,
        message: 'syncPreference atualizado',
        timestamp: getLocalDateTimeString(),
      });
    }
    return res.json({
      success: true,
      ignored: true,
      reason: `source_blocked_by_sync_preference:${syncPreference}`,
      timestamp: getLocalDateTimeString(),
    });
  }

  if (settings) {
    const incomingSettings = { ...settings };
    // O Render e somente leitura para navegador e aplicativo, mas o Node local
    // e a fonte autoritativa do espelho. Compras presentes no pacote autenticado
    // de nuvem precisam acompanhar o restante dos dados; os demais clientes
    // continuam obrigados a usar as rotas parciais /api/compras.
    const isAuthenticatedCloudPush = hasSyncTokenAuth && !!cloudSyncId;
    const generalSyncSentPurchaseEntries = Object.prototype.hasOwnProperty.call(incomingSettings, 'purchaseEntries');
    const generalSyncSentPurchaseOptions = Object.prototype.hasOwnProperty.call(incomingSettings, 'purchaseOptions');
    if (!isAuthenticatedCloudPush && (generalSyncSentPurchaseEntries || generalSyncSentPurchaseOptions)) {
      appendPurchaseMovementLog({
        ts: getLocalDateTimeString(),
        event: 'general_sync_purchase_payload_rejected',
        source,
        clientId: sanitizeLogText(clientId),
        machineName: sanitizeLogText(machineName),
        clientIp: getClientIp(req),
        reason: 'Compras so podem ser alteradas pelas rotas /api/compras.',
        incomingEntriesSummary: generalSyncSentPurchaseEntries
          ? summarizePurchaseEntries(incomingSettings.purchaseEntries || {})
          : undefined,
        incomingOptionsSummary: generalSyncSentPurchaseOptions
          ? summarizePurchaseOptions(incomingSettings.purchaseOptions || {})
          : undefined,
      });
      delete (incomingSettings as any).purchaseEntries;
      delete (incomingSettings as any).purchaseOptions;
    }
    const programSentPurchaseEntries =
      source === 'program' && Object.prototype.hasOwnProperty.call(incomingSettings, 'purchaseEntries');
    const programSentPurchaseOptions =
      source === 'program' && Object.prototype.hasOwnProperty.call(incomingSettings, 'purchaseOptions');
    if (programSentPurchaseEntries || programSentPurchaseOptions) {
      appendPurchaseMovementLog({
        ts: getLocalDateTimeString(),
        event: 'program_purchase_payload_ignored',
        source,
        clientId: sanitizeLogText(clientId),
        machineName: sanitizeLogText(machineName),
        incomingEntriesSummary: programSentPurchaseEntries
          ? summarizePurchaseEntries(incomingSettings.purchaseEntries || {})
          : undefined,
        incomingOptionsSummary: programSentPurchaseOptions
          ? summarizePurchaseOptions(incomingSettings.purchaseOptions || {})
          : undefined,
      });
      delete (incomingSettings as any).purchaseEntries;
      delete (incomingSettings as any).purchaseOptions;
    }
    const hasPurchaseEntries =
      source !== 'program' && Object.prototype.hasOwnProperty.call(incomingSettings, 'purchaseEntries');
    const hasPurchaseOptions =
      source !== 'program' && Object.prototype.hasOwnProperty.call(incomingSettings, 'purchaseOptions');
    const purchaseEntriesDiff = hasPurchaseEntries
      ? diffPurchaseEntries(dataStore.settings?.purchaseEntries || {}, incomingSettings.purchaseEntries || {})
      : [];
    const currentPurchaseOptionsForLog = hasPurchaseOptions
      ? sanitizePurchaseOptionsForServer(dataStore.settings?.purchaseOptions || {}, dataStore.settings?.purchaseOptions)
      : undefined;
    const incomingPurchaseOptionsForLog = hasPurchaseOptions
      ? sanitizePurchaseOptionsForServer(incomingSettings.purchaseOptions || {}, dataStore.settings?.purchaseOptions)
      : undefined;
    const purchaseHistoryItems = hasPurchaseOptions
      ? getNewPurchaseHistoryItems(currentPurchaseOptionsForLog, incomingPurchaseOptionsForLog)
      : [];
    const purchaseOptionsChanged = hasPurchaseOptions
      ? JSON.stringify(currentPurchaseOptionsForLog) !== JSON.stringify(incomingPurchaseOptionsForLog)
      : false;
    const shouldLogPurchaseMovement = (hasPurchaseEntries && purchaseEntriesDiff.length > 0) || purchaseHistoryItems.length > 0;
    if (shouldLogPurchaseMovement) {
      appendPurchaseMovementLog({
        ts: getLocalDateTimeString(),
        event: purchaseHistoryItems.length > 0 ? 'purchase_history_received' : 'purchase_entries_received',
        source,
        clientId: sanitizeLogText(clientId),
        machineName: sanitizeLogText(machineName),
        hasPurchaseEntries,
        hasPurchaseOptions,
        currentEntriesSummary: hasPurchaseEntries
          ? summarizePurchaseEntries(dataStore.settings?.purchaseEntries || {})
          : undefined,
        incomingEntriesSummary: hasPurchaseEntries
          ? summarizePurchaseEntries(incomingSettings.purchaseEntries || {})
          : undefined,
        entriesDiff: hasPurchaseEntries ? purchaseEntriesDiff : undefined,
        currentOptionsSummary: hasPurchaseOptions
          ? summarizePurchaseOptions(currentPurchaseOptionsForLog)
          : undefined,
        incomingOptionsSummary: hasPurchaseOptions
          ? summarizePurchaseOptions(incomingPurchaseOptionsForLog)
          : undefined,
        historyItems: purchaseHistoryItems,
      });
    }
    if (Array.isArray(incomingSettings.actionUsers)) {
      const seen = new Set<string>();
      for (const user of incomingSettings.actionUsers) {
        const pass = String(user?.password || '').trim();
        if (!pass) continue;
        if (seen.has(pass)) {
          return res.status(400).json({
            success: false,
            error: 'duplicate_action_user_password',
            message: 'Nao e permitido repetir senha em usuarios de acao.',
          });
        }
        seen.add(pass);
      }
    }
    logContadorChanges(dataStore.settings || {}, incomingSettings, {
      source,
      clientId,
      machineName,
      clientIp: getClientIp(req),
      actor: actionUserName || userName || username || user || actorName || actor,
    });
    delete (incomingSettings as any).syncPreference;
    const mergeRemoteLogs = (current: any[] = [], incoming: any[] = [], limit: number) => {
      const merged = new Map<string, any>();
      [...current, ...incoming].forEach((item: any) => {
        const key = String(
          item?.id ||
          `${item?.timestamp || ''}|${item?.storeId || ''}|${item?.date || ''}|${item?.action || ''}|${item?.details || item?.description || ''}`
        );
        merged.set(key, item);
      });
      return Array.from(merged.values())
        .sort((a: any, b: any) => Number(a?.timestamp || 0) - Number(b?.timestamp || 0))
        .slice(-limit);
    };
    if (isAuthenticatedCloudPush) {
      if (Array.isArray(incomingSettings.accessLogs)) {
        dataStore.settings = {
          ...(dataStore.settings || {}),
          // O localhost é a fonte autoritativa das ocorrências. Substituir a
          // lista permite propagar também exclusões e limpezas para o Render.
          accessLogs: incomingSettings.accessLogs.slice(-2000),
        };
      }
      if (Array.isArray(incomingSettings.timeline)) {
        dataStore.settings = {
          ...(dataStore.settings || {}),
          timeline: incomingSettings.timeline.slice(-2000),
        };
      }
    }
    // accessLogs/timeline são autoritativos no servidor para evitar perda por sobrescrita de sync concorrente.
    delete (incomingSettings as any).accessLogs;
    delete (incomingSettings as any).timeline;
    if (source === 'program') {
      // Evita que o programa desktop sobrescreva dados gerenciados no site.
      delete (incomingSettings as any).actionUsers;
      delete (incomingSettings as any).senhaVendas;
      delete (incomingSettings as any).purchaseEntries;
      delete (incomingSettings as any).purchaseOptions;
    }

    const nextPurchaseEntries = hasPurchaseEntries
      ? mergePurchaseEntries({}, incomingSettings.purchaseEntries || {})
      : (dataStore.settings?.purchaseEntries || {});
    const incomingPurchaseOptions = hasPurchaseOptions ? (incomingSettings.purchaseOptions || {}) : undefined;
    const nextPurchaseOptions = hasPurchaseOptions
      ? sanitizePurchaseOptionsForServer(incomingPurchaseOptions, dataStore.settings?.purchaseOptions)
      : (dataStore.settings?.purchaseOptions || {});
    delete (incomingSettings as any).purchaseEntries;
    delete (incomingSettings as any).purchaseOptions;

    if ((incomingSettings as any).customSaldoByStoreMonth && typeof (incomingSettings as any).customSaldoByStoreMonth === 'object') {
      (incomingSettings as any).customSaldoByStoreMonth = mergeCustomSaldoByStoreMonth(
        dataStore.settings?.customSaldoByStoreMonth || {},
        (incomingSettings as any).customSaldoByStoreMonth
      );
    }
    if (Array.isArray((incomingSettings as any).customSaldoHistory)) {
      (incomingSettings as any).customSaldoHistory = mergeCustomSaldoHistory(
        dataStore.settings?.customSaldoHistory || [],
        (incomingSettings as any).customSaldoHistory
      );
    }
    if (Array.isArray((incomingSettings as any).customSaldoBackups)) {
      (incomingSettings as any).customSaldoBackups = mergeCustomSaldoHistory(
        dataStore.settings?.customSaldoBackups || [],
        (incomingSettings as any).customSaldoBackups
      );
    }

    dataStore.settings = {
      ...(dataStore.settings || {}),
      ...incomingSettings,
      purchaseEntries: nextPurchaseEntries,
      purchaseOptions: nextPurchaseOptions,
      syncPreference,
    };
    if (shouldLogPurchaseMovement) {
      appendPurchaseMovementLog({
        ts: getLocalDateTimeString(),
        event: purchaseHistoryItems.length > 0 ? 'purchase_history_applied' : 'purchase_entries_applied',
        source,
        clientId: sanitizeLogText(clientId),
        machineName: sanitizeLogText(machineName),
        savedEntriesSummary: hasPurchaseEntries
          ? summarizePurchaseEntries(dataStore.settings?.purchaseEntries || {})
          : undefined,
        savedOptionsSummary: hasPurchaseOptions
          ? summarizePurchaseOptions(dataStore.settings?.purchaseOptions || {})
          : undefined,
      });
    }
    if (DEBUG_SYNC) {
      console.log('[DEBUG] fieldMappingCompacto1:', settings.fieldMappingCompacto1);
    }
  }
  // Stores/Lancamentos devem ser autoritativos do SITE.
  // O programa desktop só controla Caixa/Fechamento.
  if (stores && source !== 'program') dataStore.stores = stores;
  if (debts) dataStore.debts = debts;
  const oldCaixaSnapshot = JSON.parse(JSON.stringify(dataStore.caixa || {}));
  const oldFechSnapshot = JSON.parse(JSON.stringify(dataStore.fechamento || {}));
  const beforeCaixaJson = JSON.stringify(dataStore.caixa || {});
  const beforeFechamentoJson = JSON.stringify(dataStore.fechamento || {});

  if (saldoDia !== undefined) dataStore.saldoDia = saldoDia;
  const caixaSourceAllowed = hasSyncTokenAuth || source === syncPreference;
  const fechamentoSourceAllowed = hasSyncTokenAuth || source === syncPreference;
  const beforeCaixaStores = Object.keys(dataStore.caixa || {});
  const beforeFechStores = Object.keys(dataStore.fechamento || {});
  let mergedCaixaStores: string[] = [];
  let mergedFechStores: string[] = [];
  const currentSyncMeta = ensureSyncMeta();
  const hasCaixaFechamentoPayload = Boolean((caixa && caixaSourceAllowed) || (fechamento && fechamentoSourceAllowed));
  const incomingCaixaFechamentoVersion = Number(syncMeta?.caixaFechamentoVersion ?? req.body?._syncMeta?.caixaFechamentoVersion);
  let programCaixaMergeSummary: any[] = [];

  if (source === 'program' && hasCaixaFechamentoPayload) {
    if (!Number.isFinite(incomingCaixaFechamentoVersion)) {
      appendSyncAudit({
        ts: getLocalDateTimeString(),
        event: 'strict_reject_missing_version',
        source,
        clientId: sanitizeLogText(clientId),
        machineName: sanitizeLogText(machineName),
        currentVersion: currentSyncMeta.caixaFechamentoVersion,
        storeIds: [...Object.keys(caixa || {}), ...Object.keys(fechamento || {})],
      });
      return res.status(409).json({
        success: false,
        error: 'missing_sync_version',
        message: 'Cliente sem versao de sincronizacao. Recarregue os dados antes de salvar.',
        currentSyncMeta,
        timestamp: getLocalDateTimeString(),
      });
    }
    if (incomingCaixaFechamentoVersion !== currentSyncMeta.caixaFechamentoVersion) {
      appendSyncAudit({
        ts: getLocalDateTimeString(),
        event: 'strict_reject_stale_version',
        source,
        clientId: sanitizeLogText(clientId),
        machineName: sanitizeLogText(machineName),
        incomingVersion: incomingCaixaFechamentoVersion,
        currentVersion: currentSyncMeta.caixaFechamentoVersion,
        storeIds: [...Object.keys(caixa || {}), ...Object.keys(fechamento || {})],
      });
      return res.status(409).json({
        success: false,
        error: 'stale_sync_version',
        message: 'Dados antigos rejeitados para evitar sobrescrita.',
        currentSyncMeta,
        timestamp: getLocalDateTimeString(),
      });
    }
  }

  if (caixa && caixaSourceAllowed) {
    dataStore.caixa = source === 'program'
      ? mergeProgramCaixaBranch(dataStore.caixa || {}, caixa || {}, {
          programAuditEvents: normalizedProgramAuditEvents,
          clientId,
          machineName,
        })
      : mergeStoreBranch(dataStore.caixa || {}, caixa || {});
    if (source === 'program') {
      programCaixaMergeSummary = buildProgramCaixaMergeSummary(oldCaixaSnapshot, caixa || {}, dataStore.caixa || {});
    }
    mergedCaixaStores = Object.keys(caixa || {});
  }
  if (fechamento && fechamentoSourceAllowed) {
    dataStore.fechamento = mergeStoreBranch(dataStore.fechamento || {}, fechamento || {});
    mergedFechStores = Object.keys(fechamento || {});
    const lancamentosSync = syncLancamentosFromFechamento(
      dataStore.lancamentos || {},
      fechamento || {},
      dataStore.settings || {},
    );
    dataStore.lancamentos = lancamentosSync.lancamentos;
    if (lancamentosSync.changes.length > 0) {
      appendSyncAudit({
        ts: getLocalDateTimeString(),
        event: 'fechamento_to_lancamentos_applied',
        source,
        clientId: sanitizeLogText(clientId),
        machineName: sanitizeLogText(machineName),
        clientIp: getClientIp(req),
        changedDays: lancamentosSync.changes.length,
        changes: lancamentosSync.changes.slice(0, 200),
      });
    }
  }

  // Quando o programa já envia eventos explícitos, evita duplicar logs via diff.
  const hasProgramAuditEvents = source === 'program' && Array.isArray(programAuditEvents) && programAuditEvents.length > 0;

  if (source === 'program' && caixa && caixaSourceAllowed && !hasProgramAuditEvents) {
    const rawAudits = buildProgramAnnotationAuditLogs(oldCaixaSnapshot, dataStore.caixa || {});
    const suppressedDeletes = rawAudits.filter((audit) => audit.action === 'delete');
    if (suppressedDeletes.length > 0) {
      appendSyncAudit({
        ts: getLocalDateTimeString(),
        event: 'suppressed_program_implicit_delete_audit',
        source,
        clientId: sanitizeLogText(clientId),
        machineName: sanitizeLogText(machineName),
        count: suppressedDeletes.length,
        items: suppressedDeletes.slice(0, 20).map((audit) => ({
          storeId: audit.storeId,
          date: audit.date,
          field: audit.field,
          oldValue: audit.oldValue,
          details: sanitizeLogText(audit.details),
        })),
      });
    }
    const audits = rawAudits.filter((audit) => audit.action !== 'delete');
    audits.forEach((audit) => {
      appendProgramAudit(
        audit.storeId,
        audit.action === 'delete' ? 'delete' : 'update',
        'caixa',
        audit.date,
        audit.details,
        undefined,
        audit.field,
        audit.oldValue,
        audit.newValue,
      );
    });
  }

  if (hasProgramAuditEvents) {
    appendProgramAuditEvents(normalizedProgramAuditEvents);
  }

  if (false && source === 'program' && (caixa || fechamento)) {
    const { accessLogs, timeline } = buildProgramAuditLogs(
      oldCaixaSnapshot,
      dataStore.caixa || {},
      oldFechSnapshot,
      dataStore.fechamento || {},
    );

    // Se não houver diff detectado, cria 1 log mínimo para não parecer "sem ação".
    const fallbackNow = Date.now();
    const finalAccess = accessLogs.length
      ? accessLogs
      : [{
          id: `program_${fallbackNow}`,
          timestamp: fallbackNow,
          action: 'edit',
          status: 'success',
          userName: 'PROGRAMA',
          details: 'Atualizacao enviada pelo programa desktop',
        }];
    const finalTimeline = timeline.length
      ? timeline
      : [{
          id: `timeline_program_${fallbackNow}`,
          timestamp: fallbackNow,
          module: 'fechamento',
          storeId: 'loja1',
          action: 'update',
          date: getLocalDateString(),
          description: 'Alteracao recebida do programa desktop',
        }];

    dataStore.settings = {
      ...(dataStore.settings || {}),
      accessLogs: [...(dataStore.settings?.accessLogs || []), ...finalAccess].slice(-2000),
      timeline: [...(dataStore.settings?.timeline || []), ...finalTimeline].slice(-2000),
    };
  }

  const caixaFechamentoChanged =
    beforeCaixaJson !== JSON.stringify(dataStore.caixa || {}) ||
    beforeFechamentoJson !== JSON.stringify(dataStore.fechamento || {});

  if (hasCaixaFechamentoPayload && caixaFechamentoChanged) {
    const meta = ensureSyncMeta();
    meta.caixaFechamentoVersion = Number(meta.caixaFechamentoVersion || 0) + 1;
    meta.caixaFechamentoUpdatedAt = getLocalDateTimeString();
    meta.caixaFechamentoUpdatedBy = source;
    meta.caixaFechamentoClientId = sanitizeLogText(clientId);
    meta.caixaFechamentoMachineName = sanitizeLogText(machineName);
  } else if (source === 'program' && hasCaixaFechamentoPayload) {
    appendSyncAudit({
      ts: getLocalDateTimeString(),
      event: 'program_no_change_no_version_bump',
      source,
      clientId: sanitizeLogText(clientId),
      machineName: sanitizeLogText(machineName),
      incomingVersion: incomingCaixaFechamentoVersion,
      currentVersion: ensureSyncMeta().caixaFechamentoVersion,
      mergedCaixaStores,
      mergedFechStores,
    });
  }
  
  // Alteracoes manuais do site continuam autoritativas. Atualizacoes vindas
  // do programa sao derivadas do Fechamento acima e preservam manualFields.
  if (lancamentos && source !== 'program') {
    dataStore.lancamentos = lancamentos;
  }
  
  const dataStoreChanged = dataStoreBeforeRequest !== JSON.stringify(dataStore);
  if (dataStoreChanged) saveDataToFile(dataStore, source === 'program' ? 'program' : 'site');
  if (normalizeSalesPassword(dataStore.settings?.senhaVendas) !== previousSalesPassword) {
    auditSalesPasswordSync('sales_password_sync_changed');
  }
  const ignoredFields: string[] = [];
  if (caixa && !caixaSourceAllowed) ignoredFields.push('caixa');
  if (fechamento && !fechamentoSourceAllowed) ignoredFields.push('fechamento');
  appendSyncAudit({
    ts: getLocalDateTimeString(),
    source,
    syncPreference,
    hasSyncTokenAuth,
    actionUserName,
    mergedCaixaStores,
    mergedFechStores,
    beforeCaixaStores,
    beforeFechStores,
    afterCaixaStores: Object.keys(dataStore.caixa || {}),
    afterFechStores: Object.keys(dataStore.fechamento || {}),
    ignoredFields,
    caixaFechamentoChanged,
    programCaixaMergeSummary: programCaixaMergeSummary.slice(0, 80),
    hasProgramAuditEvents,
    programAuditEventsCount: Array.isArray(programAuditEvents) ? programAuditEvents.length : 0,
    clientId: sanitizeLogText(clientId),
    machineName: sanitizeLogText(machineName),
    syncMeta: ensureSyncMeta(),
  });
  res.json({
    success: true,
    timestamp: getLocalDateTimeString(),
    ignoredFields,
    syncMeta: ensureSyncMeta(),
    cloudSyncId: sanitizeLogText(cloudSyncId || req.headers['x-cloud-sync-id']),
  });
});

// Carregar dados do AppContext (sem userId, sincroniza tudo)
app.get('/api/sync/load', (_req: Request, res: Response) => {
  const syncMeta = ensureSyncMeta();
  const sanitizeLogs = (items: any[] = []) =>
    items.map((item) => ({
      ...item,
      details: sanitizeLogText(item?.details),
      description: sanitizeLogText(item?.description),
      userName: sanitizeLogText(item?.userName),
      field: sanitizeLogText(item?.field),
    }));

  res.json({
    success: true,
    data: {
      settings: {
        ...(dataStore.settings || {}),
        accessLogs: sanitizeLogs(dataStore.settings?.accessLogs || []),
        timeline: sanitizeLogs(dataStore.settings?.timeline || []),
      },
      stores: dataStore.stores || {},
      debts: dataStore.debts || [],
      saldoDia: dataStore.saldoDia || 0,
      caixa: dataStore.caixa || {},
      fechamento: dataStore.fechamento || {},
      lancamentos: dataStore.lancamentos || {},
      _syncMeta: syncMeta,
    },
    timestamp: getLocalDateTimeString()
  });
});

// O aplicativo carrega somente a área que o usuário abriu. Isso mantém cada
// resposta pequena e evita transferir Caixa, Compras e Fiscal ao mesmo tempo.
app.get('/api/mobile/section/:section', (req: Request, res: Response) => {
  const section = String(req.params.section || '').toLowerCase();
  const settings = dataStore.settings || {};
  const commonSettings = {
    caixaCategories: settings.caixaCategories || [],
    fechamentoCategories: settings.fechamentoCategories || [],
    fieldMappingLan1: settings.fieldMappingLan1 || [],
    fieldMappingLan2: settings.fieldMappingLan2 || [],
  };
  const data: Record<string, any> = {
    settings: commonSettings,
    stores: {}, caixa: {}, fechamento: {}, lancamentos: {},
  };
  if (section === 'fechamento' || section === 'dashboard') {
    data.stores = dataStore.stores || {};
    data.fechamento = dataStore.fechamento || {};
    data.lancamentos = dataStore.lancamentos || {};
  } else if (section === 'compras') {
    data.settings = {
      ...commonSettings,
      purchaseEntries: settings.purchaseEntries || readPurchaseEntries(),
      purchaseOptions: settings.purchaseOptions || {},
    };
  } else if (section === 'fiscal') {
    data.settings = {
      ...commonSettings,
      fiscalMobileSummary: settings.fiscalMobileSummary || readFiscalSummaryFromDisk() || {},
    };
  } else {
    return res.status(400).json({ success: false, message: 'Área do aplicativo inválida.' });
  }
  return res.json({ success: true, data, timestamp: getLocalDateTimeString() });
});

// Rota alternativa com userId (para compatibilidade)
app.get('/api/sync/load/:userId', (_req: Request, res: Response) => {
  const syncMeta = ensureSyncMeta();
  const sanitizeLogs = (items: any[] = []) =>
    items.map((item) => ({
      ...item,
      details: sanitizeLogText(item?.details),
      description: sanitizeLogText(item?.description),
      userName: sanitizeLogText(item?.userName),
      field: sanitizeLogText(item?.field),
    }));

  res.json({
    success: true,
    data: {
      settings: {
        ...(dataStore.settings || {}),
        accessLogs: sanitizeLogs(dataStore.settings?.accessLogs || []),
        timeline: sanitizeLogs(dataStore.settings?.timeline || []),
      },
      stores: dataStore.stores || {},
      debts: dataStore.debts || [],
      saldoDia: dataStore.saldoDia || 0,
      caixa: dataStore.caixa || {},
      fechamento: dataStore.fechamento || {},
      lancamentos: dataStore.lancamentos || {},
      _syncMeta: syncMeta,
    },
    timestamp: getLocalDateTimeString()
  });
});

// Carregamento leve para telas que nao precisam do historico completo.
// Mantem /api/sync/load intacto para compatibilidade com programas e app antigo.
app.get('/api/sync/bootstrap', (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: {
      settings: sanitizeSettingsForBootstrap(dataStore.settings || {}),
      stores: dataStore.stores || {},
      debts: dataStore.debts || [],
      saldoDia: dataStore.saldoDia || 0,
      _syncMeta: ensureSyncMeta(),
    },
    timestamp: getLocalDateTimeString(),
  });
});

app.get('/api/compras/:year', (req: Request, res: Response) => {
  const year = String(req.params.year || '');
  res.json({
    success: true,
    year,
    data: readPurchaseEntriesByYear(year),
    timestamp: getLocalDateTimeString(),
  });
});

app.get('/api/compras/:year/:month', (req: Request, res: Response) => {
  const year = String(req.params.year || '');
  const month = pad2(req.params.month || '');
  const monthKey = `${year}-${month}`;
  res.json({
    success: true,
    monthKey,
    data: readPurchaseEntriesByMonth(monthKey),
    timestamp: getLocalDateTimeString(),
  });
});

app.post('/api/compras/options', (req: Request, res: Response) => {
  const incomingOptions = req.body?.purchaseOptions || req.body?.options || {};
  dataStore.settings = {
    ...(dataStore.settings || {}),
    purchaseOptions: sanitizePurchaseOptionsForServer(incomingOptions, dataStore.settings?.purchaseOptions),
  };
  saveDataToFile(dataStore);
  res.json({
    success: true,
    data: dataStore.settings.purchaseOptions,
    timestamp: getLocalDateTimeString(),
  });
});

app.post('/api/compras/:year/:month', (req: Request, res: Response) => {
  const year = String(req.params.year || '');
  const month = pad2(req.params.month || '');
  const monthKey = `${year}-${month}`;
  const source = sanitizeLogText(req.body?.source || 'site');
  const clientId = sanitizeLogText(req.body?.clientId || '');
  const machineName = sanitizeLogText(req.body?.machineName || '');
  const entries = Array.isArray(req.body?.entries)
    ? req.body.entries
    : Array.isArray(req.body?.purchaseEntries)
      ? req.body.purchaseEntries
      : [];
  if (!/^\d{4}$/.test(year) || Number(year) < MIN_OPERATION_YEAR
      || entries.some((entry: any) => [entry?.dueDate, entry?.issueDate, entry?.paidDate]
        .some(isDateBeforeMinimum))) {
    return res.status(400).json({ success: false,
      message: `Não é permitido criar ou alterar compras anteriores a ${MIN_OPERATION_YEAR}.` });
  }
  const currentEntries = Array.isArray(dataStore.settings?.purchaseEntries?.[monthKey])
    ? dataStore.settings.purchaseEntries[monthKey]
    : [];
  const entriesDiff = diffPurchaseEntries(
    { [monthKey]: currentEntries },
    { [monthKey]: entries },
  );
  const hasPurchaseOptions = !!(req.body?.purchaseOptions || req.body?.options);
  const currentOptions = sanitizePurchaseOptionsForServer(
    dataStore.settings?.purchaseOptions || {},
    dataStore.settings?.purchaseOptions,
  );
  const incomingOptions = hasPurchaseOptions
    ? sanitizePurchaseOptionsForServer(
        req.body.purchaseOptions || req.body.options,
        dataStore.settings?.purchaseOptions,
      )
    : currentOptions;
  const historyItems = hasPurchaseOptions
    ? getNewPurchaseHistoryItems(currentOptions, incomingOptions)
    : [];
  const shouldLogMovement = entriesDiff.length > 0 || historyItems.length > 0;

  if (shouldLogMovement) {
    appendPurchaseMovementLog({
      ts: getLocalDateTimeString(),
      event: historyItems.length > 0 ? 'purchase_history_received' : 'purchase_entries_received',
      source,
      clientId,
      machineName,
      monthKey,
      hasPurchaseEntries: true,
      hasPurchaseOptions,
      currentEntriesSummary: summarizePurchaseEntries({ [monthKey]: currentEntries }),
      incomingEntriesSummary: summarizePurchaseEntries({ [monthKey]: entries }),
      entriesDiff,
      currentOptionsSummary: hasPurchaseOptions ? summarizePurchaseOptions(currentOptions) : undefined,
      incomingOptionsSummary: hasPurchaseOptions ? summarizePurchaseOptions(incomingOptions) : undefined,
      historyItems,
    });
  }

  dataStore.settings = {
    ...(dataStore.settings || {}),
    purchaseEntries: {
      ...(dataStore.settings?.purchaseEntries || {}),
      [monthKey]: entries,
    },
  };

  if (req.body?.purchaseOptions || req.body?.options) {
    dataStore.settings.purchaseOptions = incomingOptions;
  }

  saveDataToFile(dataStore);
  if (shouldLogMovement) {
    appendPurchaseMovementLog({
      ts: getLocalDateTimeString(),
      event: historyItems.length > 0 ? 'purchase_history_applied' : 'purchase_entries_applied',
      source,
      clientId,
      machineName,
      monthKey,
      savedEntriesSummary: summarizePurchaseEntries({ [monthKey]: entries }),
      savedOptionsSummary: hasPurchaseOptions
        ? summarizePurchaseOptions(dataStore.settings.purchaseOptions || {})
        : undefined,
    });
  }
  res.json({
    success: true,
    monthKey,
    count: entries.length,
    timestamp: getLocalDateTimeString(),
  });
});

app.get('/api/periodo/:branch/:storeId/:year/:month', (req: Request, res: Response) => {
  const branch = String(req.params.branch || '');
  const storeId = String(req.params.storeId || '');
  const year = String(req.params.year || '');
  const month = pad2(req.params.month || '');
  const monthKey = `${year}-${month}`;
  const semester = `${year}-${Number(month) <= 6 ? '01_06' : '07_12'}`;

  if (!['caixa', 'fechamento', 'lancamentos'].includes(branch)) {
    return res.status(400).json({ success: false, error: 'branch_invalido' });
  }

  if (branch === 'caixa') {
    const bySemester = readStoreDateBranchPeriod(splitDirs.caixa, storeId, semester);
    return res.json({
      success: true,
      branch,
      storeId,
      monthKey,
      data: filterStoreDateBranchByMonth(bySemester, monthKey),
      timestamp: getLocalDateTimeString(),
    });
  }

  const dir = branch === 'fechamento' ? splitDirs.fechamento : splitDirs.lancamentos;
  const byYear = readStoreDateBranchPeriod(dir, storeId, year);
  return res.json({
    success: true,
    branch,
    storeId,
    monthKey,
    data: filterStoreDateBranchByMonth(byYear, monthKey),
    timestamp: getLocalDateTimeString(),
  });
});

app.get('/api/dashboard/:year', (req: Request, res: Response) => {
  const year = Number(req.params.year || 0);
  if (!Number.isFinite(year) || year < 1900) {
    return res.status(400).json({ success: false, error: 'ano_invalido' });
  }

  const monthRows = Array.from({ length: 12 }, (_v, idx) => {
    const month = idx + 1;
    const monthKey = `${year}-${pad2(month)}`;
    const compras = readPurchaseEntriesByMonth(monthKey).reduce(
      (sum, item: any) => sum + Number(item?.amount || 0),
      0,
    );
    const comprasFornecedor = readPurchaseEntriesByMonth(monthKey).reduce(
      (sum, item: any) => String(item?.difType || '').toUpperCase() === 'F'
        ? sum + Number(item?.amount || 0)
        : sum,
      0,
    );

    const vendasPorLoja: Record<string, number> = {};
    Object.entries(dataStore.stores || {}).forEach(([storeId, store]: [string, any]) => {
      const monthData = (store?.months || []).find((m: any) => Number(m?.year) === year && Number(m?.month) === month);
      const categories = Array.isArray(store?.categories) ? store.categories : [];
      const valuesByDay = new Map<string, Record<string, number>>();
      for (const entry of monthData?.entries || []) {
        if (typeof entry?.date === 'string' && entry.date.startsWith(`${monthKey}-`)) {
          valuesByDay.set(entry.date, entry.values || {});
        }
      }
      for (const [date, entry] of Object.entries(dataStore.lancamentos?.[storeId] || {}) as [string, any][]) {
        if (date.startsWith(`${monthKey}-`)) {
          valuesByDay.set(date, { ...valuesByDay.get(date), ...(entry?.values || {}) });
        }
      }
      const vendas = Array.from(valuesByDay.values()).reduce((sum, values) => {
        const entryTotal = categories.reduce((entrySum: number, cat: any) => {
          if (cat?.operation === 'null') return entrySum;
          const value = Number(values[cat?.id] || 0);
          return entrySum + (cat?.operation === 'subtract' ? -value : value);
        }, 0);
        return sum + entryTotal;
      }, 0);
      vendasPorLoja[storeId] = vendas;
    });

    return {
      month,
      monthKey,
      compras,
      comprasFornecedor,
      vendasPorLoja,
      vendas: Object.values(vendasPorLoja).reduce((sum, value) => sum + Number(value || 0), 0),
    };
  });

  res.json({
    success: true,
    year,
    data: monthRows,
    timestamp: getLocalDateTimeString(),
  });
});

// ==================== SYNC ENDPOINTS (Desktop App) ====================

// Health check para o programa desktop
app.get('/api/sync/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: getLocalDateTimeString() });
});

// Adicionar anotação
app.post('/api/sync/annotation/add', (req: Request, res: Response) => {
  try {
    const { storeId, date, annotation } = req.body;
    console.log('[Server] Recebendo anotação:', { storeId, date, annotation });
    
    if (!dataStore.caixa[storeId]) {
      dataStore.caixa[storeId] = {};
    }
    if (!dataStore.caixa[storeId][date]) {
      dataStore.caixa[storeId][date] = { annotations: [] };
    }
    
    const newAnnotation = {
      id: Date.now(),
      ...annotation,
      createdAt: getLocalDateTimeString(),
    };
    
    dataStore.caixa[storeId][date].annotations.push(newAnnotation);
    saveDataToFile(dataStore);
    if (DEBUG_SYNC) console.log('[Server] Anotação adicionada com sucesso:', newAnnotation);
    
    res.json({ success: true, data: newAnnotation });
  } catch (error) {
    console.error('[Server] Erro ao adicionar anotação:', error);
    res.status(500).json({ success: false, error: String(error) });
  }
});

// Atualizar anotação
app.post('/api/sync/annotation/update', (req: Request, res: Response) => {
  try {
    const { storeId, date, id, annotation } = req.body;
    const actionUsers = Array.isArray(dataStore.settings?.actionUsers) ? dataStore.settings.actionUsers : [];
    if (DEBUG_SYNC) {
      console.log('[DEBUG][annotation/update] keys:', Object.keys(req.body || {}));
    }

    if (dataStore.caixa[storeId] && dataStore.caixa[storeId][date]) {
      const annotations = dataStore.caixa[storeId][date].annotations || [];
      const index = annotations.findIndex((a: any) => a.id == id);
      
      if (index !== -1) {
        const previous = { ...annotations[index] };
        annotations[index] = { ...annotations[index], ...annotation, updatedAt: getLocalDateTimeString() };
        const resolvedUserName = resolveActionUserName(
          actionUsers,
          buildUserContextFromObjects(req.body, annotation, previous, annotations[index])
        );
        const oldValue = toNum(previous?.valor);
        const newValue = toNum(annotations[index]?.valor);
        appendProgramAudit(
          storeId,
          'update',
          'caixa',
          date,
          `${storeId.toUpperCase()} ${date} editou item em ${annotations[index]?.categoria || 'categoria'} | descricao: ${previous?.descricao || '-'} -> ${annotations[index]?.descricao || '-'} | Valor: R$ ${oldValue.toFixed(2)} -> R$ ${newValue.toFixed(2)}`,
          resolvedUserName,
          annotations[index]?.categoria || 'anotacao',
          oldValue,
          newValue
        );
        saveDataToFile(dataStore);
        res.json({ success: true, data: annotations[index] });
      } else {
        res.status(404).json({ success: false, error: 'Anotação não encontrada' });
      }
    } else {
      res.status(404).json({ success: false, error: 'Data ou loja não encontrada' });
    }
  } catch (error) {
    console.error('[Server] Erro ao atualizar anotação:', error);
    res.status(500).json({ success: false, error: String(error) });
  }
});

// Deletar anotação
app.post('/api/sync/annotation/delete', (req: Request, res: Response) => {
  try {
    const { storeId, date, id } = req.body;
    const actionUsers = Array.isArray(dataStore.settings?.actionUsers) ? dataStore.settings.actionUsers : [];
    if (DEBUG_SYNC) {
      console.log('[DEBUG][annotation/delete] keys:', Object.keys(req.body || {}));
    }
    
    if (dataStore.caixa[storeId] && dataStore.caixa[storeId][date]) {
      const annotations = dataStore.caixa[storeId][date].annotations || [];
      const index = annotations.findIndex((a: any) => a.id == id);
      
      if (index !== -1) {
        const removed = annotations[index];
        const resolvedUserName = resolveActionUserName(
          actionUsers,
          buildUserContextFromObjects(req.body, removed)
        );
        const removedValue = toNum(removed?.valor);
        annotations.splice(index, 1);
        appendProgramAudit(
          storeId,
          'delete',
          'caixa',
          date,
          `${storeId.toUpperCase()} ${date} excluiu item em ${removed?.categoria || 'categoria'} | descricao: ${removed?.descricao || '-'} | Valor: R$ ${removedValue.toFixed(2)}`,
          resolvedUserName
        );
        saveDataToFile(dataStore);
        res.json({ success: true });
      } else {
        res.status(404).json({ success: false, error: 'Anotação não encontrada' });
      }
    } else {
      res.status(404).json({ success: false, error: 'Data ou loja não encontrada' });
    }
  } catch (error) {
    console.error('[Server] Erro ao deletar anotação:', error);
    res.status(500).json({ success: false, error: String(error) });
  }
});

// Salvar fechamento
app.post('/api/sync/closing/save', (req: Request, res: Response) => {
  try {
    const { storeId, date, closing } = req.body;
    if (DEBUG_SYNC) console.log('[Server] Recebendo fechamento:', { storeId, date });
    
    if (!dataStore.fechamento[storeId]) {
      dataStore.fechamento[storeId] = {};
    }
    
    dataStore.fechamento[storeId][date] = {
      ...closing,
      updatedAt: getLocalDateTimeString(),
    };
    
    saveDataToFile(dataStore);
    if (DEBUG_SYNC) console.log('[Server] Fechamento salvo com sucesso');
    
    res.json({ success: true, data: dataStore.fechamento[storeId][date] });
  } catch (error) {
    console.error('[Server] Erro ao salvar fechamento:', error);
    res.status(500).json({ success: false, error: String(error) });
  }
});

// Obter anotações de uma data
app.get('/api/sync/annotations/:storeId/:date', (req: Request, res: Response) => {
  try {
    const { storeId, date } = req.params;
    
    if (dataStore.caixa[storeId] && dataStore.caixa[storeId][date]) {
      res.json({ success: true, data: dataStore.caixa[storeId][date].annotations || [] });
    } else {
      res.json({ success: true, data: [] });
    }
  } catch (error) {
    console.error('[Server] Erro ao obter anotações:', error);
    res.status(500).json({ success: false, error: String(error) });
  }
});

// Obter fechamento de uma data
app.get('/api/sync/closing/:storeId/:date', (req: Request, res: Response) => {
  try {
    const { storeId, date } = req.params;
    
    if (dataStore.fechamento[storeId] && dataStore.fechamento[storeId][date]) {
      res.json({ success: true, data: dataStore.fechamento[storeId][date] });
    } else {
      res.json({ success: true, data: {} });
    }
  } catch (error) {
    console.error('[Server] Erro ao obter fechamento:', error);
    res.status(500).json({ success: false, error: String(error) });
  }
});

// ==================== STATIC FILES ====================
// Serve static files from dist/client in production
if (process.env.NODE_ENV === 'production') {
  const distPath = path.join(__dirname, 'public');
  app.use(express.static(distPath));
  app.get('*', (_req: Request, res: Response) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
} else {
  // Em desenvolvimento, redirecionar para Vite
  app.get('/', (req: Request, res: Response) => {
    const host = req.get('host') || 'localhost:5173';
    const ipAddress = host.split(':')[0];
    const viteUrl = `http://${ipAddress}:5173`;
    
    res.send(`
      <!DOCTYPE html>
      <html>
        <head>
          <title>Danado SIM</title>
          <meta charset="UTF-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0" />
          <script type="module" src="${viteUrl}/@vite/client"><\/script>
          <script type="module" src="${viteUrl}/client/src/main.tsx"><\/script>
        </head>
        <body>
          <div id="root"><\/div>
        </body>
      </html>
    `);
  });
}

// Conexões podem ser encerradas pelo cliente durante o envio (queda de rede,
// fechamento do programa ou suspensão do computador). Mantém o terminal
// legível sem ocultar outros erros reais.
app.use((error: any, req: Request, res: Response, next: any) => {
  const aborted =
    error?.type === 'request.aborted' ||
    error?.code === 'ECONNABORTED' ||
    String(error?.message || '').toLowerCase() === 'request aborted';
  if (!aborted) return next(error);
  const diagnostic = (req as any).__netDiagnostic;
  if (NET_DIAG && !diagnostic?.logged) {
    const elapsedMs = diagnostic ? Date.now() - diagnostic.startedAt : -1;
    const receivedBytes = diagnostic
      ? Math.max(0, req.socket.bytesRead - diagnostic.socketBytesRead) : -1;
    console.warn(
      `[${getLocalDateTimeString()}] [NET-DIAG] evento=body-parser-aborted `
      + `ip=${getClientIp(req) || 'desconhecido'} metodo=${req.method} rota=${req.originalUrl || req.url} `
      + `duracaoMs=${elapsedMs} bytesDeclarados=${String(req.headers['content-length'] || 'desconhecido')} `
      + `bytesSocket=${receivedBytes} erro=${JSON.stringify(String(error?.message || error?.code || 'request_aborted'))}`
    );
    if (diagnostic) diagnostic.logged = true;
  }
  if (!res.headersSent) res.status(400).json({ success: false, error: 'request_aborted' });
});

// ==================== START SERVER ====================
const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Server] Running on http://0.0.0.0:${PORT}`);
  console.log(`[Server] API available at http://0.0.0.0:${PORT}/api`);
  console.log(`[Backup] Backup completo diario agendado para 20:00 em: ${DAILY_BACKUP_DIR}`);
  checkDailyBackupSchedule();
  setInterval(checkDailyBackupSchedule, 30_000);
  startCloudSyncKeepAlive();
  setTimeout(() => void refreshFiscalSummary(true), 5_000);
  setInterval(() => void refreshFiscalSummary(false), fiscalSummaryRefreshMs);
  setTimeout(runFiscalCollector, 90_000);
  setInterval(runFiscalCollector, 65 * 60_000);
  // Aproveita automaticamente XML/PDF que o Clipp Store grava nas três lojas,
  // inclusive NF-e e NFC-e de saída, sem consultar novamente a SEFAZ.
  setTimeout(runClippArchiveImport, 4 * 60_000);
  setInterval(runClippArchiveImport, 4 * 60 * 60_000);
});
