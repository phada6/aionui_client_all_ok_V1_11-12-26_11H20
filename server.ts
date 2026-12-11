import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { getStore } from '@netlify/blobs';
import { GoogleGenAI, Type } from '@google/genai';
import { buildN8nDocumentPayload, ensureProcessedAttachments, extractAttachmentFromBuffer, type ClaraverseProcessedAttachment } from './server/claraAttachmentService';
import { registerMissionStepImportExportRoutes } from './server/missionStepRoutes';
import { claraPapierTravailService } from './src/client/services/claraPapierTravailService';
import type { MissionStepDocBlock, MissionStepDocumentData } from './src/client/types/missionStepDocument';
import type { ParsedBaseTable } from './src/client/utils/missionStepsFormatData';

const CURRENT_FILENAME = typeof __filename !== 'undefined' ? __filename : import.meta.url ? fileURLToPath(import.meta.url) : path.join(process.cwd(), 'server.ts');
const CURRENT_DIRNAME = path.dirname(CURRENT_FILENAME);

function normalizeN8nBaseUrl(rawUrl?: string): string {
  const trimmed = (rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://2dl3ntnj.rpcld.co/webhook';
  return trimmed.endsWith('/webhook') ? trimmed : `${trimmed}/webhook`;
}

function resolveN8nTimeoutMs(rawTimeoutMs?: string): number {
  const parsed = Number(rawTimeoutMs);
  if (Number.isFinite(parsed) && parsed >= 30_000 && parsed <= 60 * 60 * 1000) {
    return Math.floor(parsed);
  }
  return 10 * 60 * 1000; // 10 minutes par défaut (dépasse la limite Cloudflare 120s via callback asynchrone)
}

function readCliArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  const eqPrefix = `${flag}=`;
  const matched = process.argv.find((arg) => arg.startsWith(eqPrefix));
  return matched ? matched.slice(eqPrefix.length) : undefined;
}

const runtimeEnv: Record<string, string | undefined> = process.env;
try {
  const localEnvPath = path.join(CURRENT_DIRNAME, '.env');
  if (!runtimeEnv['GEMINI_API_KEY'] && fs.existsSync(localEnvPath) && typeof (process as unknown as { loadEnvFile?: (p: string) => void }).loadEnvFile === 'function') {
    (process as unknown as { loadEnvFile: (p: string) => void }).loadEnvFile(localEnvPath);
  }
} catch {
  // Ignore .env load errors
}
const PORT = Number(readCliArg('--port') || runtimeEnv.PORT || 3000);
const HOST = readCliArg('--host') || runtimeEnv.HOST || '0.0.0.0';
const JWT_SECRET = (runtimeEnv['JWT_SECRET'] || '').trim() || 'e-audit-secret-production-2026';
const N8N_BASE_URL = normalizeN8nBaseUrl(runtimeEnv['N8N_BASE_URL'] || 'https://2dl3ntnj.rpcld.co/webhook');
const N8N_MULTI_ENDPOINT = (runtimeEnv['N8N_MULTI_WORKFLOW_ENDPOINT'] || '').trim() || 'https://providerbridge.netlify.app/api/providers/n8n/processor';
const N8N_TIMEOUT_MS = resolveN8nTimeoutMs(runtimeEnv['N8N_TIMEOUT_MS']);
const ADMIN_PORTAL_PASSCODE = (runtimeEnv['ADMIN_PORTAL_PASSCODE'] || '1234').trim();
const IS_SERVERLESS_RUNTIME = Boolean(runtimeEnv.AWS_LAMBDA_FUNCTION_NAME || (globalThis as Record<string, unknown>).__EAUDIT_SERVERLESS__);
const DATA_FILE = IS_SERVERLESS_RUNTIME ? '/tmp/.eaudit-store.json' : path.join(CURRENT_DIRNAME, '.eaudit-store.json');

interface PendingN8nCallback {
  jobId: string;
  token: string;
  endpoint: string;
  caseName: string;
  routeKey: string;
  timeoutHandle: ReturnType<typeof setTimeout>;
  resolve: (result: { content: string; metadata: Record<string, unknown> }) => void;
}

const pendingN8nCallbacks = new Map<string, PendingN8nCallback>();

function formatDurationMinutes(ms: number): string {
  const minutes = Math.round((ms / 60_000) * 10) / 10;
  return minutes >= 1 ? `${minutes} min` : `${Math.round(ms / 1000)} s`;
}

function isUnreachableCallbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '0.0.0.0') return true;
  if (/^10\./.test(lower) || /^192\.168\./.test(lower) || /^172\.(1[6-9]|2\d|3[0-1])\./.test(lower)) return true;
  // Les domaines proxy Google AI Studio (ais-dev-* / ais-pre-*) et les origines iFrame Google bloquent les POST serveur-à-serveur (302/404)
  if (/^ais-(dev|pre)-/i.test(lower)) return true;
  if (/(^|\.)google\.[a-z]{2,3}(\.[a-z]{2})?$/i.test(lower) || /\.googleusercontent\.com$/i.test(lower) || /\.gstatic\.com$/i.test(lower) || /\.googleapis\.com$/i.test(lower)) return true;
  return false;
}

export function resolvePublicBaseUrlFromRequest(req: Request): string | undefined {
  const envUrl = (runtimeEnv['PUBLIC_APP_URL'] || '').trim().replace(/\/+$/, '');
  if (envUrl) {
    try {
      const parsed = new URL(envUrl);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !isUnreachableCallbackHost(parsed.hostname)) {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed PUBLIC_APP_URL
    }
  }

  const forwardedProto = typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase() : '';
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : req.protocol === 'https' ? 'https' : 'http';

  const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0].trim() : '';
  const rawHost = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
  if (rawHost && /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost)) {
    try {
      const candidate = new URL(`${proto}://${rawHost}`);
      if (isUnreachableCallbackHost(candidate.hostname)) {
        // Ne jamais retomber sur req.headers.origin (souvent https://www.google.com dans une iFrame AI Studio)
        return undefined;
      }
      return candidate.origin;
    } catch {
      // Fall through to Origin check only if rawHost could not be parsed
    }
  }

  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (originHeader) {
    try {
      const originUrl = new URL(originHeader);
      if (originUrl.protocol === 'https:' && !isUnreachableCallbackHost(originUrl.hostname)) {
        return originUrl.origin;
      }
    } catch {
      // Ignore invalid origin header
    }
  }

  return undefined;
}

function resolveTrackingBaseUrlFromRequest(req: Request): string | undefined {
  const envUrl = (runtimeEnv['PUBLIC_APP_URL'] || '').trim().replace(/\/+$/, '');
  if (envUrl) {
    try {
      const parsed = new URL(envUrl);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed PUBLIC_APP_URL
    }
  }

  const forwardedProto = typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase() : '';
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : req.protocol === 'https' ? 'https' : 'http';

  const forwardedHost = typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0].trim() : '';
  const rawHost = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
  if (rawHost && /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost)) {
    try {
      return new URL(`${proto}://${rawHost}`).origin;
    } catch {
      // Fall through to Origin check
    }
  }

  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (originHeader) {
    try {
      const originUrl = new URL(originHeader);
      if (originUrl.protocol === 'https:' || originUrl.protocol === 'http:') {
        return originUrl.origin;
      }
    } catch {
      // Ignore invalid origin header
    }
  }

  return undefined;
}

function isAsyncN8nAck(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (obj.async === true || obj.accepted === true) return true;
  if (typeof obj.status === 'string' && obj.status.toLowerCase() === 'accepted') return true;
  return false;
}

// ---------------------------------------------------------------------------
// Types & Persistent Store (Local JSON / Netlify Blobs in serverless)
// ---------------------------------------------------------------------------

export type ClientStatus = 'autorise' | 'bloque' | 'suspendu' | 'en_attente';
export type RegistrationMode = 'cas1' | 'cas2';

export interface SaasSoftwareInfo {
  id: string;
  name: string;
}

export const SAAS_SOFTWARES: SaasSoftwareInfo[] = [
  { id: 'e-audit-pro', name: 'E-audit pro' },
  { id: 'e-revision', name: 'E-revision' },
  { id: 'e-audit-plan', name: 'E-audit plan' },
  { id: 'e-cartographie', name: 'E-cartographie' },
  { id: 'e-controle', name: 'E-contrôle' },
  { id: 'e-data-analyst', name: 'E-Data analyst' },
  { id: 'e-cia-exam-part1', name: 'E-CIA exam part 1' },
  { id: 'e-cia-exam-part2', name: 'E-CIA exam part 2' },
  { id: 'e-cia-exam-part3', name: 'E-CIA exam part 3' },
  { id: 'e-syscohada-revise', name: 'E-Syscohada révisé' },
  { id: 'bibliotheque', name: 'Bibliothèque' },
];

export const API_KEY_REGEX = /^[A-Z]{4}-\d{4}$/;

export interface SoftwareSubscription {
  id: string;
  softwareId: string;
  softwareName: string;
  debutAbonnement: string;
  finAbonnement: string;
  apiKey: string;
}

export interface StoredUser {
  id: string;
  username: string;
  nom?: string;
  prenom?: string;
  email?: string;
  passwordHash: string;
  role: 'admin' | 'user';
  status?: ClientStatus;
  subscriptions?: SoftwareSubscription[];
  clientApiKeys?: Record<string, string>;
  createdAt: number;
}

export type WorkflowType = 'n8n' | 'n8n-multi-workflow';

export interface StoredConversation {
  id: string;
  userId: string;
  name: string;
  type: WorkflowType;
  createdAt: number;
  updatedAt: number;
}

export interface StoredMessage {
  id: string;
  conversationId: string;
  userId: string;
  role: 'user' | 'assistant';
  content: string;
  metadata?: Record<string, unknown>;
  createdAt: number;
}

export interface StoredMissionShareComment {
  id: string;
  shareId: string;
  authorName: string;
  authorRole: 'owner' | 'reviewer';
  messageId?: string;
  content: string;
  createdAt: number;
}

export interface StoredMissionShare {
  id: string;
  shareToken: string;
  ownerUserId: string;
  ownerDisplayName: string;
  conversationId: string;
  title: string;
  allowComments: boolean;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
  comments: StoredMissionShareComment[];
}

export interface StoredSharedFolderFile {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  direction: 'output' | 'received';
  uploadedByEmail: string;
  contentText?: string;
  jsonContent?: unknown;
  createdAt: number;
}

export interface StoredSharedFolder {
  id: string;
  shareToken: string;
  ownerUserId: string;
  ownerEmail?: string;
  ownerDisplayName: string;
  name: string;
  authorizedEmails: string[];
  allowExternalUpload: boolean;
  files: StoredSharedFolderFile[];
  createdAt: number;
  updatedAt: number;
}

interface StoreData {
  users: StoredUser[];
  conversations: StoredConversation[];
  messages: StoredMessage[];
  customWorkflowsByUser?: Record<string, unknown[]>;
  sequentialWorkflowsByUser?: Record<string, unknown[]>;
  missionShares?: StoredMissionShare[];
  sharedFolders?: StoredSharedFolder[];
  onboardingRoutingConfig?: Record<string, unknown>;
  settings?: {
    registrationMode: RegistrationMode;
  };
}

interface AuthRequest extends Request {
  user?: {
    id: string;
    username: string;
    role: 'admin' | 'user';
  };
}

const store: StoreData = {
  users: [],
  conversations: [],
  messages: [],
  customWorkflowsByUser: {},
  sequentialWorkflowsByUser: {},
  missionShares: [],
  sharedFolders: [],
  settings: {
    registrationMode: 'cas1',
  },
};

let storeLoadedOnce = false;

function getRegistrationMode(): RegistrationMode {
  return store.settings?.registrationMode === 'cas2' ? 'cas2' : 'cas1';
}

function getUserStatus(user: StoredUser): ClientStatus {
  if (user.role === 'admin') return 'autorise';
  if (user.status === 'bloque' || user.status === 'suspendu' || user.status === 'en_attente' || user.status === 'autorise') {
    return user.status;
  }
  return 'autorise';
}

function normalizeApiKey(raw?: string): string {
  return (raw || '').trim().toUpperCase();
}

function generateApiKey(): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let alpha = '';
  for (let i = 0; i < 4; i++) {
    alpha += letters[Math.floor(Math.random() * letters.length)];
  }
  const num = Math.floor(1000 + Math.random() * 9000);
  return `${alpha}-${num}`;
}

function parseDateBoundsMs(dateStr: string, endOfDay: boolean): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return Number.NaN;
  const iso = `${dateStr}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`;
  return Date.parse(iso);
}

interface EvaluatedSoftwareSecurity {
  softwareId: string;
  softwareName: string;
  hasSubscription: boolean;
  debutAbonnement: string;
  finAbonnement: string;
  clientApiKey: string;
  apiKeyFormatValid: boolean;
  apiKeyConform: boolean;
  periodValid: boolean;
  daysRemaining: number;
  nodeUnlocked: boolean;
  isActive: boolean;
}

function evaluateSoftwareSecurity(user: StoredUser, softwareId: string): EvaluatedSoftwareSecurity {
  const softwareInfo = SAAS_SOFTWARES.find((s) => s.id === softwareId);
  const softwareName = softwareInfo?.name || softwareId;
  const sub = (user.subscriptions || []).find((s) => s.softwareId === softwareId);
  const clientApiKey = normalizeApiKey(user.clientApiKeys?.[softwareId]);
  const backendApiKey = normalizeApiKey(sub?.apiKey);

  const apiKeyFormatValid = API_KEY_REGEX.test(clientApiKey);
  const apiKeyConform = Boolean(sub) && API_KEY_REGEX.test(backendApiKey) && apiKeyFormatValid && clientApiKey === backendApiKey;

  const now = Date.now();
  const startMs = sub ? parseDateBoundsMs(sub.debutAbonnement, false) : Number.NaN;
  const endMs = sub ? parseDateBoundsMs(sub.finAbonnement, true) : Number.NaN;
  const periodPositiveGap = !Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs > startMs;
  const periodValid = Boolean(sub) && periodPositiveGap && now >= startMs && now <= endMs;
  const daysRemaining = !Number.isNaN(endMs) ? Math.max(0, Math.ceil((endMs - now) / 86_400_000)) : 0;

  const nodeUnlocked = user.role === 'admin' || (Boolean(sub) && apiKeyConform && periodValid);
  const isActive = user.role === 'admin' || (getUserStatus(user) === 'autorise' && nodeUnlocked);

  return {
    softwareId,
    softwareName,
    hasSubscription: Boolean(sub),
    debutAbonnement: sub?.debutAbonnement || '',
    finAbonnement: sub?.finAbonnement || '',
    clientApiKey,
    apiKeyFormatValid,
    apiKeyConform,
    periodValid,
    daysRemaining,
    nodeUnlocked,
    isActive,
  };
}

function buildClientSoftwareAccessMap(user: StoredUser): Record<string, EvaluatedSoftwareSecurity> {
  const map: Record<string, EvaluatedSoftwareSecurity> = {};
  for (const sw of SAAS_SOFTWARES) {
    map[sw.id] = evaluateSoftwareSecurity(user, sw.id);
  }
  return map;
}

function buildClientSubscriptionsView(user: StoredUser) {
  const subs = user.subscriptions || [];
  return subs.map((sub, idx) => {
    const sec = evaluateSoftwareSecurity(user, sub.softwareId);
    return {
      no: idx + 1,
      id: sub.id,
      softwareId: sub.softwareId,
      softwareName: sub.softwareName || sec.softwareName,
      debutAbonnement: sub.debutAbonnement,
      finAbonnement: sub.finAbonnement,
      clientApiKey: sec.clientApiKey,
      apiKeyConform: sec.apiKeyConform,
      periodValid: sec.periodValid,
      daysRemaining: sec.daysRemaining,
      isActive: sec.isActive,
    };
  });
}

function sanitizeClientUser(user: StoredUser) {
  return {
    id: user.id,
    username: user.username,
    nom: user.nom || '',
    prenom: user.prenom || '',
    email: user.email || '',
    role: user.role,
    status: getUserStatus(user),
    clientApiKeys: user.clientApiKeys || {},
    subscriptionsView: buildClientSubscriptionsView(user),
    softwareAccess: buildClientSoftwareAccessMap(user),
    registrationMode: getRegistrationMode(),
  };
}

function ensureDefaultAdmin(): boolean {
  let changed = false;
  if (!store.settings) {
    store.settings = { registrationMode: 'cas1' };
    changed = true;
  }

  const ohadaAdmin = store.users.find((u) => u.username.toUpperCase() === 'OHADA');
  if (!ohadaAdmin) {
    store.users.push({
      id: 'user_admin_ohada',
      username: 'OHADA',
      nom: 'ADMIN',
      prenom: 'OHADA',
      email: 'ohada.save@gmail.com',
      passwordHash: bcrypt.hashSync('LEADER00', 10),
      role: 'admin',
      status: 'autorise',
      subscriptions: [],
      clientApiKeys: {},
      createdAt: Date.now(),
    });
    changed = true;
  } else if (ohadaAdmin.role !== 'admin' || ohadaAdmin.status !== 'autorise') {
    ohadaAdmin.role = 'admin';
    ohadaAdmin.status = 'autorise';
    changed = true;
  }

  const defaultEmail = 'ohada.save@gmail.com';
  if (!store.users.some((u) => u.username.toLowerCase() === defaultEmail)) {
    store.users.push({
      id: 'user_default_admin',
      username: defaultEmail,
      nom: 'ADMIN',
      prenom: 'E-Audit',
      email: defaultEmail,
      passwordHash: bcrypt.hashSync('LEADER00', 10),
      role: 'admin',
      status: 'autorise',
      subscriptions: [],
      clientApiKeys: {},
      createdAt: Date.now(),
    });
    changed = true;
  }
  return changed;
}

function loadStoreFromFile(): void {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<StoreData>;
      if (Array.isArray(parsed.users)) store.users = parsed.users;
      if (Array.isArray(parsed.conversations)) store.conversations = parsed.conversations;
      if (Array.isArray(parsed.messages)) store.messages = parsed.messages;
      if (parsed.customWorkflowsByUser && typeof parsed.customWorkflowsByUser === 'object' && !Array.isArray(parsed.customWorkflowsByUser)) {
        store.customWorkflowsByUser = parsed.customWorkflowsByUser;
      }
      if (parsed.sequentialWorkflowsByUser && typeof parsed.sequentialWorkflowsByUser === 'object' && !Array.isArray(parsed.sequentialWorkflowsByUser)) {
        store.sequentialWorkflowsByUser = parsed.sequentialWorkflowsByUser;
      }
      if (Array.isArray(parsed.missionShares)) {
        store.missionShares = parsed.missionShares;
      }
      if (Array.isArray(parsed.sharedFolders)) {
        store.sharedFolders = parsed.sharedFolders;
      }
      if (parsed.onboardingRoutingConfig && typeof parsed.onboardingRoutingConfig === 'object' && !Array.isArray(parsed.onboardingRoutingConfig)) {
        store.onboardingRoutingConfig = parsed.onboardingRoutingConfig;
      }
      if (parsed.settings && (parsed.settings.registrationMode === 'cas1' || parsed.settings.registrationMode === 'cas2')) {
        store.settings = { registrationMode: parsed.settings.registrationMode };
      }
    }
  } catch (err) {
    console.warn('[Store] Failed to load persisted JSON store, starting fresh:', err);
  }

  if (ensureDefaultAdmin()) {
    saveStoreToFile();
  }
}

function saveStoreToFile(): void {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[Store] Unable to persist store to disk:', err);
  }
}

function hasNetlifyBlobsContext(): boolean {
  return Boolean((globalThis as Record<string, unknown>).netlifyBlobsContext);
}

export async function ensureStoreLoaded(forceRefresh = false): Promise<void> {
  if (hasNetlifyBlobsContext()) {
    if (!storeLoadedOnce || forceRefresh) {
      try {
        const blobStore = getStore({ name: 'eaudit-data', consistency: 'strong' });
        const parsed = (await blobStore.get('store.json', { type: 'json' })) as Partial<StoreData> | null;
        if (parsed && typeof parsed === 'object') {
          store.users = Array.isArray(parsed.users) ? parsed.users : [];
          store.conversations = Array.isArray(parsed.conversations) ? parsed.conversations : [];
          store.messages = Array.isArray(parsed.messages) ? parsed.messages : [];
          store.customWorkflowsByUser = parsed.customWorkflowsByUser && typeof parsed.customWorkflowsByUser === 'object' && !Array.isArray(parsed.customWorkflowsByUser) ? parsed.customWorkflowsByUser : {};
          store.sequentialWorkflowsByUser = parsed.sequentialWorkflowsByUser && typeof parsed.sequentialWorkflowsByUser === 'object' && !Array.isArray(parsed.sequentialWorkflowsByUser) ? parsed.sequentialWorkflowsByUser : {};
          store.missionShares = Array.isArray(parsed.missionShares) ? parsed.missionShares : [];
          store.sharedFolders = Array.isArray(parsed.sharedFolders) ? parsed.sharedFolders : [];
          store.onboardingRoutingConfig =
            parsed.onboardingRoutingConfig && typeof parsed.onboardingRoutingConfig === 'object' && !Array.isArray(parsed.onboardingRoutingConfig)
              ? parsed.onboardingRoutingConfig
              : undefined;
        }
        if (ensureDefaultAdmin()) {
          await blobStore.setJSON('store.json', store);
        }
        storeLoadedOnce = true;
        return;
      } catch (err) {
        console.warn('[Store] Netlify Blobs read failed, falling back to local JSON:', err);
      }
    } else {
      return;
    }
  }

  if (!storeLoadedOnce) {
    loadStoreFromFile();
    storeLoadedOnce = true;
  }
}

async function saveStoreAsync(): Promise<void> {
  saveStoreToFile();
  if (hasNetlifyBlobsContext()) {
    try {
      const blobStore = getStore({ name: 'eaudit-data', consistency: 'strong' });
      await blobStore.setJSON('store.json', store);
    } catch (err) {
      console.warn('[Store] Netlify Blobs write failed:', err);
    }
  }
}

if (!IS_SERVERLESS_RUNTIME) {
  loadStoreFromFile();
  storeLoadedOnce = true;
}

// ---------------------------------------------------------------------------
// n8n Switch-Case Router & Response Normalizer (from claraApiService.ts)
// ---------------------------------------------------------------------------

const SENTINEL_DATABASE = '__INTERNAL__DATABASE__';
const SENTINEL_NOTIFICATION = '__INTERNAL__NOTIFICATION__';
const SENTINEL_LEAD_BALANCE = '__INTERNAL__LEAD_BALANCE__';
const SENTINEL_ETAT_FIN = '__INTERNAL__ETAT_FIN__';
const SENTINEL_TEMPLATE_TABLE = '__INTERNAL__TEMPLATE_TABLE__';
const SENTINEL_EDITEUR = '__INTERNAL__EDITEUR__';
const SENTINEL_DATA_ANALYST = '__INTERNAL__DATA_ANALYST__';
const CASE53_WORKFLOW_COMMAND_BUILDER_ENDPOINT = process.env.N8N_WORKFLOW_COMMAND_BUILDER_URL || 'https://2dl3ntnj.rpcld.co/webhook/bdb53066-5491-4b10-8901-2b74169b8f4a';

function isCase53Endpoint(endpoint?: string): boolean {
  if (!endpoint) return false;
  return endpoint === CASE53_WORKFLOW_COMMAND_BUILDER_ENDPOINT || endpoint.includes('bdb53066-5491-4b10-8901-2b74169b8f4a');
}

function resolveEndpointFromRouteKey(routeKey: string): string {
  switch (routeKey) {
    case 'design':
      return `${N8N_BASE_URL}/integration_windows`;
    case 'n8n_doc':
      return `${N8N_BASE_URL}/n8n_doc`;
    case 'htlm_processor':
      return `${N8N_BASE_URL}/htlm_processor`;
    case 'database_endpoint':
      return `${N8N_BASE_URL}/integration_database`;
    case 'cia_cours':
      return `${N8N_BASE_URL}/cia_cours_gemini`;
    case 'cia_qcm':
      return `${N8N_BASE_URL}/qcm_cia_gemini`;
    case 'cia_synthese':
      return `${N8N_BASE_URL}/synthese_cia_gemini`;
    case 'algorithme':
      return `${N8N_BASE_URL}/algorithme`;
    case 'visualisation':
      return `${N8N_BASE_URL}/visualisation`;
    case 'notification':
      return SENTINEL_NOTIFICATION;
    case 'document':
      return `${N8N_BASE_URL}/integration_document`;
    case 'implementation_modelisation':
      return `${N8N_BASE_URL}/implementation_modelisation`;
    case 'implementation_programme_controle':
      return `${N8N_BASE_URL}/implementation_programme_controle`;
    case 'implementation_cartographie':
      return `${N8N_BASE_URL}/implementation_cartographie`;
    case 'programme_controle_comptes':
      return `${N8N_BASE_URL}/programme_controle_comptes`;
    case 'revue_manager':
      return `${N8N_BASE_URL}/revue_manager`;
    case 'lead_balance':
      return SENTINEL_LEAD_BALANCE;
    case 'regles_comptables':
      return `${N8N_BASE_URL}/regles_comptables`;
    case 'recos_revision':
      return `${N8N_BASE_URL}/recos_revision`;
    case 'etat_fin':
      return SENTINEL_ETAT_FIN;
    case 'editeur':
      return SENTINEL_EDITEUR;
    case 'leadsheet':
      return `${N8N_BASE_URL}/leadsheet`;
    case 'revue_analytique':
      return `${N8N_BASE_URL}/revue_analytique`;
    case 'plan_audit':
      return `${N8N_BASE_URL}/plan_audit`;
    case 'programme_travail':
      return `${N8N_BASE_URL}/template`;
    case 'data_analyst_aleatoire_simple':
      return SENTINEL_DATA_ANALYST;
    case 'modelisation_designer':
      return `${N8N_BASE_URL}/modelisation_designer`;
    case 'architecture_conception_design':
      return `${N8N_BASE_URL}/architecture_conception_design`;
    case 'workflow_sequentiel_62':
      return (runtimeEnv['N8N_NODE62_ENDPOINT'] || '').trim() || `${N8N_BASE_URL}/architecture_conception_design`;
    case 'workflow_command_builder':
      return CASE53_WORKFLOW_COMMAND_BUILDER_ENDPOINT;
    case 'recos_controle_interne':
      return `${N8N_BASE_URL}/recos_contrôle_interne_comptable`;
    case 'recos_revision_comptes':
      return `${N8N_BASE_URL}/recos_revision_compte`;
    case 'rapport_synthese_cac':
      return `${N8N_BASE_URL}/rapport_synthese_cac`;
    case 'methodo_audit':
      return `${N8N_BASE_URL}/methodo_audit`;
    case 'guide_des_commandes':
      return `${N8N_BASE_URL}/guide_des_commandes`;
    case 'guide_intelligent':
      return `${N8N_BASE_URL}/guide_intelligent`;
    case 'guide_menu_contextuel':
      return `${N8N_BASE_URL}/guide_menu_contextuel`;
    case 'guide_produit':
      return `${N8N_BASE_URL}/guide_produit`;
    case 'methodo_revision':
      return `${N8N_BASE_URL}/methodo_revision`;
    case 'heatmap_risque':
      return `${N8N_BASE_URL}/heatmap_risque`;
    case 'template_table_unicolonne':
    case 'template_table_simple':
    case 'template_table_etape_de_mission':
    case 'template_table_feuille_couverture_test_audit':
    case 'template_table_frap':
    case 'template_table_syntheses_frap':
    case 'template_table_rapport_provisoire':
    case 'template_table_rapport_final':
    case 'template_table_suivi_recos':
      return SENTINEL_TEMPLATE_TABLE;
    case 'default':
    default:
      return `${N8N_BASE_URL}/template`;
  }
}

export function getN8nEndpointWithInfo(userMessage: string, hasAttachments = false): { endpoint: string; caseName: string; routeKey: string } {
  const msg = userMessage;
  // Ignorer les mentions purement descriptives de colonnes dans [Modele] / [Extension] (ex. Case 10 qui liste "... document" dans [Modele])
  const msgSansModele = msg.replace(/^.*\[(?:Modele|Modèle|Extension)\].*$/gim, '');
  let routeKey: string;
  let caseName: string;

  // PRIORITÉ 0: CASE 53 ([Workflow command builder]), ROUTEURS EXPLICITES [Router] / [Database] / [Document] & NODE 62
  if (/\[Workflow\s+command\s+builder\]\s*[:=]\s*["'«“]?\s*Activate\b/i.test(msg) || /workflow\s+command\s+builder/i.test(msg)) {
    routeKey = 'workflow_command_builder';
    caseName = 'Case 53';
  } else if (/\[Router\]\s*[:=]\s*["'«“]?\s*(?:integration_)?Database\b/i.test(msg) || /\[Database\]\s*[:=]/i.test(msg)) {
    routeKey = 'database_endpoint';
    caseName = 'Case 10';
  } else if (/\[Router\]\s*[:=]\s*["'«“]?\s*(?:integration_)?Document\b/i.test(msg) || /\[Document\]\s*[:=]/i.test(msg)) {
    routeKey = 'document';
    caseName = 'Case 9';
  } else if (/\[(?:Node|Case)\s*62\]/i.test(msg)) {
    routeKey = 'workflow_sequentiel_62';
    caseName = 'Case 62';
  }
  // PRIORITÉ 1A: MODES ET GUIDES (doivent passer AVANT Case 52 afin qu'un node basculé en Mode Methodo / Guide route vers le bon endpoint)
  else if (/methodo(?:logie)?\s+audit/i.test(msg)) {
    routeKey = 'methodo_audit';
    caseName = 'Case 28';
  } else if (/methodo(?:logie)?\s+r[ée]vision/i.test(msg)) {
    routeKey = 'methodo_revision';
    caseName = 'Case 33';
  } else if (/guide\s+des\s+commandes/i.test(msg)) {
    routeKey = 'guide_des_commandes';
    caseName = 'Case 29';
  } else if (/guide\s+intelligent/i.test(msg)) {
    routeKey = 'guide_intelligent';
    caseName = 'Case 30';
  } else if (msg.includes('Guide menu contextuel')) {
    routeKey = 'guide_menu_contextuel';
    caseName = 'Case 31';
  } else if (msg.includes('Guide produit')) {
    routeKey = 'guide_produit';
    caseName = 'Case 32';
  }
  // PRIORITÉ 1B: CASES SPÉCIFIQUES OUTILS & COMMAND USER (Cases 11-27, 34-43, 45-48, 50-51)
  // Cases 11-13: CIA (Cours, QCM, Synthèse)
  else if ((msg.includes('CIA') || msg.includes('cia') || msg.includes('Cia')) && (msg.includes('Cours') || msg.includes('COURS') || msg.includes('cours'))) {
    routeKey = 'cia_cours';
    caseName = 'Case 11';
  } else if ((msg.includes('CIA') || msg.includes('cia') || msg.includes('Cia')) && (msg.includes('Qcm') || msg.includes('QCM') || msg.includes('Question'))) {
    routeKey = 'cia_qcm';
    caseName = 'Case 12';
  } else if ((msg.includes('CIA') || msg.includes('cia') || msg.includes('Cia')) && (msg.includes('Synthèse') || msg.includes('Synthese') || msg.includes('synthèse') || msg.includes('synthese'))) {
    routeKey = 'cia_synthese';
    caseName = 'Case 13';
  } else if (msg.includes('Heatmap') || msg.includes('heatmap')) {
    routeKey = 'heatmap_risque';
    caseName = 'Case 34';
  }
  // Cases 23, 25-27: Recommandations et Rapports
  else if (msg.includes('Recos contrôle interne comptable')) {
    routeKey = 'recos_controle_interne';
    caseName = 'Case 25';
  } else if (msg.includes('Recos revision des comptes')) {
    routeKey = 'recos_revision_comptes';
    caseName = 'Case 26';
  } else if (msg.includes('Recos_revision')) {
    routeKey = 'recos_revision';
    caseName = 'Case 23';
  } else if (msg.includes('Rapport de synthèse CAC')) {
    routeKey = 'rapport_synthese_cac';
    caseName = 'Case 27';
  }
  // Cases 16-22, 24: Implémentation et Programmes
  else if (msg.includes('Implementation_modelisation')) {
    routeKey = 'implementation_modelisation';
    caseName = 'Case 16';
  } else if (msg.includes('Implementation_programme_controle')) {
    routeKey = 'implementation_programme_controle';
    caseName = 'Case 17';
  } else if (msg.includes('Implementation_cartographie')) {
    routeKey = 'implementation_cartographie';
    caseName = 'Case 18';
  } else if (msg.includes('Programme_controle_comptes')) {
    routeKey = 'programme_controle_comptes';
    caseName = 'Case 19';
  } else if (msg.includes('Revue manager')) {
    routeKey = 'revue_manager';
    caseName = 'Case 20';
  } else if (msg.includes('Lead_balance')) {
    routeKey = 'lead_balance';
    caseName = 'Case 21';
  } else if (msg.includes('Règles et méthodes comptables')) {
    routeKey = 'regles_comptables';
    caseName = 'Case 22';
  } else if (msg.includes('Etat fin')) {
    routeKey = 'etat_fin';
    caseName = 'Case 24';
  }
  // Case 45: Leadsheet
  else if (msg.includes('Leadsheet')) {
    routeKey = 'leadsheet';
    caseName = 'Case 45';
  }
  // Case 46: Revue analytique
  else if (msg.includes('Revue analytique')) {
    routeKey = 'revue_analytique';
    caseName = 'Case 46';
  }
  // Case 48: Plan audit
  else if (msg.includes('Plan_audit')) {
    routeKey = 'plan_audit';
    caseName = 'Case 48';
  }
  // Case 50: Data analyst / [DATA Analyst]
  else if (msg.includes('Data analyst') || msg.includes('Data Analyst') || /\[DATA\s+Analyst\]/i.test(msg)) {
    routeKey = 'data_analyst_aleatoire_simple';
    caseName = 'Case 50';
  }
  // Case 51: Modélisation design
  else if (msg.includes('Modélisation design') || msg.includes('Modelisation design') || (/\[DATA\s+Architecture\s+Mod[ée]lisation\s+Design\]/i.test(msg) && /Case\s*51/i.test(msg))) {
    routeKey = 'modelisation_designer';
    caseName = 'Case 51';
  }
  // Cases 35-43: Templates de tables (génération locale)
  else if (msg.includes('Template_table_unicolonne')) {
    routeKey = 'template_table_unicolonne';
    caseName = 'Case 35';
  } else if (msg.includes('Template_table_simple')) {
    routeKey = 'template_table_simple';
    caseName = 'Case 36';
  } else if (msg.includes('Template_table_etape_de_mission')) {
    routeKey = 'template_table_etape_de_mission';
    caseName = 'Case 37';
  } else if (msg.includes('Template_table_feuille_couverture_test_audit')) {
    routeKey = 'template_table_feuille_couverture_test_audit';
    caseName = 'Case 38';
  } else if (msg.includes('Template_table_frap')) {
    routeKey = 'template_table_frap';
    caseName = 'Case 39';
  } else if (msg.includes('Template_table_synthèses_frap')) {
    routeKey = 'template_table_syntheses_frap';
    caseName = 'Case 40';
  } else if (msg.includes('Template_table_rapport_provisoire')) {
    routeKey = 'template_table_rapport_provisoire';
    caseName = 'Case 41';
  } else if (msg.includes('Template_table_rapport_final')) {
    routeKey = 'template_table_rapport_final';
    caseName = 'Case 42';
  } else if (msg.includes('Template_table_suivi_recos')) {
    routeKey = 'template_table_suivi_recos';
    caseName = 'Case 43';
  }
  // PRIORITÉ 1C: CASE 52 — Architecture conception design ([Nature de [Etape de mission]], Workflows clients, [DATA Architecture Modélisation Design])
  // Passé AVANT les correspondances génériques (Editeur, Design, Database, Document, hasAttachments, Programme de travail)
  else if (msg.includes('[Nature de [Etape de mission]]') || msg.includes('[Modelisation client]') || msg.includes('[Workflow client]') || /\[DATA\s+Architecture\s+Mod[ée]lisation\s+Design\]/i.test(msg)) {
    routeKey = 'architecture_conception_design';
    caseName = 'Case 52';
  }
  // [DATA Reviewer] hors contexte Case 52 explicite -> Case 20 Revue manager
  else if (/\[DATA\s+Reviewer\]/i.test(msg)) {
    routeKey = 'revue_manager';
    caseName = 'Case 20';
  }
  // PRIORITÉ 1D: Cases 44, 2-7, 9-10 (mots-clés génériques) et Case 49 (Programme de travail)
  else if (msg.includes('Editeur') || msg.includes('editeur')) {
    routeKey = 'editeur';
    caseName = 'Case 44';
  } else if (msg.includes('Design')) {
    routeKey = 'design';
    caseName = 'Case 2';
  } else if (msg.includes('n8n_doc')) {
    routeKey = 'n8n_doc';
    caseName = 'Case 3';
  } else if (msg.includes('Htlm_processor')) {
    routeKey = 'htlm_processor';
    caseName = 'Case 4';
  } else if (msg.includes('Algorithme')) {
    routeKey = 'algorithme';
    caseName = 'Case 6';
  } else if (msg.includes('Visualisation')) {
    routeKey = 'visualisation';
    caseName = 'Case 7';
  } else if (/\bdatabase\b/i.test(msgSansModele)) {
    routeKey = 'database_endpoint';
    caseName = 'Case 10';
  } else if (/\bdocument\b/i.test(msgSansModele)) {
    routeKey = 'document';
    caseName = 'Case 9';
  }
  // Si des pièces jointes (Word/PDF/Excel) sont envoyées hors workflow spécialisé, router vers Case 9 (integration_document) plutôt que Case 49 / Case 8 / Case 1
  else if (hasAttachments) {
    routeKey = 'document';
    caseName = 'Case 9';
  }
  // Case 49: Programme de travail (après Case 9 Document, Case 10 Database et Case 52)
  else if (msg.includes('Programme de travail') || msg.includes('/Programme de travail') || msg.includes('programme de travail')) {
    routeKey = 'programme_travail';
    caseName = 'Case 49';
  }
  // PRIORITÉ 2: CASES PAR DÉFAUT (Cases 1 et 8)
  else if (!msg.includes('Command') && !msg.includes('command') && !msg.includes('/') && !/\[DATA\b/i.test(msg)) {
    routeKey = 'notification';
    caseName = 'Case 8';
  } else {
    routeKey = 'default';
    caseName = 'Case 1';
  }

  const endpoint = resolveEndpointFromRouteKey(routeKey);
  console.log(`🔀 Router → ${caseName} : ${routeKey} -> ${endpoint}`);
  return { endpoint, caseName, routeKey };
}

function detectTableType(tableKey: string, tableData: unknown): 'header' | 'data_array' | 'download' | 'unknown' {
  const lowerKey = tableKey.toLowerCase();

  if (tableData && typeof tableData === 'object' && !Array.isArray(tableData)) {
    const record = tableData as Record<string, unknown>;
    const keys = Object.keys(record);
    const hasSimpleValues = keys.every((k) => typeof record[k] !== 'object' || record[k] === null);

    const hasDownloadKeywords = lowerKey.includes('telecharger') || lowerKey.includes('download') || keys.some((k) => k.toLowerCase().includes('telecharger'));
    const hasUrls = keys.some((k) => typeof record[k] === 'string' && ((record[k] as string).startsWith('http://') || (record[k] as string).startsWith('https://')));

    if (hasDownloadKeywords || hasUrls) {
      return 'download';
    }

    if (hasSimpleValues) {
      return 'header';
    }
  }

  if (Array.isArray(tableData) && tableData.length > 0) {
    return 'data_array';
  }

  return 'unknown';
}

function convertHeaderTableToMarkdown(data: Record<string, unknown>, tableIndex = 0): string {
  const entries = Object.entries(data);

  if (tableIndex === 0) {
    let md = '| Rubrique | Description |\n|----------|-------------|\n';
    entries.forEach(([key, value]) => {
      const formattedKey = key.charAt(0).toUpperCase() + key.slice(1);
      md += `| **${formattedKey}** | ${String(value ?? '-')} |\n`;
    });
    return md + '\n';
  }

  if (entries.length === 1) {
    const [key, value] = entries[0];
    const headerText = key.charAt(0).toUpperCase() + key.slice(1);
    const cellValue = String(value ?? '')
      .replace(/\\n/g, '\n')
      .replace(/\n/g, '\n\n')
      .trim();
    let md = `\n| **${headerText}** |\n`;
    md += `|${'-'.repeat(headerText.length + 6)}|\n`;
    md += `| ${cellValue.replace(/\n\n/g, '<br><br>')} |\n\n`;
    return md;
  }

  let md = '| Rubrique | Description |\n|----------|-------------|\n';
  entries.forEach(([key, value]) => {
    const formattedKey = key.charAt(0).toUpperCase() + key.slice(1);
    md += `| **${formattedKey}** | ${String(value ?? '-')} |\n`;
  });
  return md + '\n\n';
}

function convertArrayTableToMarkdown(tableName: string, data: Record<string, unknown>[]): string {
  if (!data || data.length === 0) {
    return tableName ? `### ${tableName}\n\n*Aucune donnée disponible*\n\n` : '';
  }

  let md = tableName ? `### ${tableName}\n\n` : '';
  const columns = Object.keys(data[0]);
  const headers = columns.map((col) => col.charAt(0).toUpperCase() + col.slice(1).replace(/_/g, ' '));

  md += '| ' + headers.join(' | ') + ' |\n';
  md += '|' + columns.map(() => '---').join('|') + '|\n';

  data.forEach((row) => {
    const cells = columns.map((col) => {
      const value = row[col];
      if (value === null || value === undefined) return '-';
      let cleanValue = String(value).replace(/\|/g, '\\|').replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanValue.length > 200) {
        cleanValue = cleanValue.substring(0, 197) + '...';
      }
      return cleanValue || '-';
    });
    md += '| ' + cells.join(' | ') + ' |\n';
  });

  return md + '\n';
}

function convertDownloadTableToMarkdown(data: unknown): string {
  let md = '## 📥 Ressources et Téléchargements\n\n';
  if (data && typeof data === 'object') {
    Object.entries(data as Record<string, unknown>).forEach(([key, value]) => {
      const formattedKey = key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ');
      if (typeof value === 'string' && (value.startsWith('http://') || value.startsWith('https://'))) {
        md += `🔗 **[${formattedKey}](${value})**\n\n`;
      } else {
        md += `**${formattedKey}**: ${String(value ?? '')}\n\n`;
      }
    });
  } else {
    md += `${String(data ?? '')}\n\n`;
  }
  return md;
}

function convertGenericStructureToMarkdown(data: unknown, depth = 0): string {
  let md = '';
  const indent = '  '.repeat(depth);

  if (Array.isArray(data)) {
    data.forEach((item, index) => {
      md += `${indent}- **Item ${index + 1}**:\n`;
      md += convertGenericStructureToMarkdown(item, depth + 1);
    });
  } else if (typeof data === 'object' && data !== null) {
    Object.entries(data as Record<string, unknown>).forEach(([key, value]) => {
      if (typeof value === 'object' && value !== null) {
        md += `${indent}**${key}**:\n`;
        md += convertGenericStructureToMarkdown(value, depth + 1);
      } else {
        md += `${indent}**${key}**: ${String(value ?? '')}\n`;
      }
    });
  } else {
    md += `${indent}${String(data ?? '')}\n`;
  }
  return md;
}

function isModelisationDesignKey(key: string): boolean {
  const norm = key
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[[\]\s_-]+/g, ' ')
    .trim();
  return norm === 'modelisation design' || norm === 'design modelisation';
}

function normalizeColToken(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getObjectEntryCaseInsensitive(obj: Record<string, unknown>, targetKey: string): unknown {
  if (targetKey in obj) return obj[targetKey];
  const normTarget = normalizeColToken(targetKey);
  const foundKey = Object.keys(obj).find((k) => normalizeColToken(k) === normTarget);
  return foundKey ? obj[foundKey] : undefined;
}

function findDesignLevelValue(designObj: Record<string, unknown>, levelNum: number): unknown {
  const regex = new RegExp(`^\\[?\\s*niveau\\s*${levelNum}\\s*\\]?$`, 'i');
  const key = Object.keys(designObj).find((k) => regex.test(k.trim()));
  return key ? designObj[key] : undefined;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function getRiskCellClass(colName: string, cellValue: string): string {
  const normCol = normalizeColToken(colName);
  const isRiskColumn = normCol.includes('critic') || normCol.includes('probab') || normCol.includes('impact') || normCol.includes('priorit') || normCol.includes('niveau');
  if (!isRiskColumn) return '';

  const normVal = normalizeColToken(cellValue);
  if (normVal.includes('critique') || normVal.includes('eleve') || /\bforte?\b/.test(normVal) || normVal.includes('high') || normVal.includes('(p1)')) {
    return 'eaudit-cell-risk-high';
  }
  if (normVal.includes('moyen') || normVal.includes('modere') || normVal.includes('medium') || normVal.includes('(p2)') || normVal.includes('(p3)')) {
    return 'eaudit-cell-risk-med';
  }
  if (normVal.includes('faible') || normVal.includes('mineur') || normVal.includes('low') || normVal.includes('(p4)')) {
    return 'eaudit-cell-risk-low';
  }
  return '';
}

function buildColumnPathsFromDesignSpec(designSpec: Record<string, unknown>): {
  pathMap: Map<string, string[]>;
  orderedNormKeys: string[];
} {
  const pathMap = new Map<string, string[]>();
  const orderedNormKeys: string[] = [];

  const registerPath = (leafName: string, path: string[]) => {
    const norm = normalizeColToken(leafName);
    if (!norm) return;
    if (!pathMap.has(norm)) {
      orderedNormKeys.push(norm);
    }
    pathMap.set(norm, path.filter(Boolean));
  };

  const designBlocks: Array<Record<string, unknown>> = [];
  if (findDesignLevelValue(designSpec, 1) !== undefined) {
    designBlocks.push(designSpec);
  } else {
    Object.values(designSpec).forEach((val) => {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        designBlocks.push(val as Record<string, unknown>);
      }
    });
  }

  designBlocks.forEach((block) => {
    const rawL1 = findDesignLevelValue(block, 1);
    const l1 = Array.isArray(rawL1) ? String(rawL1[0] ?? '').trim() : typeof rawL1 === 'string' ? rawL1.trim() : '';
    const rawL2 = findDesignLevelValue(block, 2);
    const rawL3 = findDesignLevelValue(block, 3);
    const rawL4 = findDesignLevelValue(block, 4);
    const rawCovered = getObjectEntryCaseInsensitive(block, 'Colonnes couvertes');

    if (Array.isArray(rawL2)) {
      rawL2.forEach((item2) => {
        const name2 = String(item2 ?? '').trim();
        if (!name2) return;
        const children3 = rawL3 && typeof rawL3 === 'object' && !Array.isArray(rawL3) ? getObjectEntryCaseInsensitive(rawL3 as Record<string, unknown>, name2) : undefined;

        if (Array.isArray(children3) && children3.length > 0) {
          children3.forEach((item3) => {
            const name3 = String(item3 ?? '').trim();
            if (!name3) return;
            const children4 = rawL4 && typeof rawL4 === 'object' && !Array.isArray(rawL4) ? getObjectEntryCaseInsensitive(rawL4 as Record<string, unknown>, name3) : undefined;

            if (Array.isArray(children4) && children4.length > 0) {
              children4.forEach((item4) => {
                const name4 = String(item4 ?? '').trim();
                if (name4) registerPath(name4, [l1, name2, name3, name4]);
              });
            } else {
              registerPath(name3, [l1, name2, name3]);
            }
          });
        } else {
          registerPath(name2, [l1, name2]);
        }
      });
    } else if (rawL2 && typeof rawL2 === 'object') {
      Object.entries(rawL2 as Record<string, unknown>).forEach(([group2, children]) => {
        if (Array.isArray(children)) {
          children.forEach((leaf) => {
            const leafName = String(leaf ?? '').trim();
            if (leafName) registerPath(leafName, [l1, group2.trim(), leafName]);
          });
        }
      });
    }

    if (Array.isArray(rawCovered)) {
      rawCovered.forEach((colItem) => {
        const colName = String(colItem ?? '').trim();
        if (!colName) return;
        const norm = normalizeColToken(colName);
        if (!pathMap.has(norm)) {
          registerPath(colName, l1 ? [l1, colName] : [colName]);
        }
      });
    }
  });

  return { pathMap, orderedNormKeys };
}

function convertDesignTableToHtml(data: Record<string, unknown>[], designSpec: Record<string, unknown>): string {
  if (!Array.isArray(data) || data.length === 0) {
    return '\n\n*Aucune donnée disponible*\n\n';
  }

  const rawColumns = Object.keys(data[0]);
  const { pathMap, orderedNormKeys } = buildColumnPathsFromDesignSpec(designSpec);

  const rawColByNorm = new Map<string, string>();
  rawColumns.forEach((col) => {
    rawColByNorm.set(normalizeColToken(col), col);
  });

  const firstCoveredIdx = rawColumns.findIndex((c) => pathMap.has(normalizeColToken(c)));
  const leadingUncovered = firstCoveredIdx > 0 ? rawColumns.slice(0, firstCoveredIdx) : [];
  const usedNorms = new Set<string>(leadingUncovered.map((c) => normalizeColToken(c)));
  const finalColumns: Array<{ rawKey: string; path: string[] }> = [];

  const formatLeafDisplay = (col: string) => (normalizeColToken(col) === 'no' ? 'N°' : col.charAt(0).toUpperCase() + col.slice(1).replace(/_/g, ' '));

  leadingUncovered.forEach((col) => {
    finalColumns.push({ rawKey: col, path: [formatLeafDisplay(col)] });
  });

  orderedNormKeys.forEach((norm) => {
    const matchedRaw = rawColByNorm.get(norm);
    if (matchedRaw && !usedNorms.has(norm)) {
      usedNorms.add(norm);
      finalColumns.push({ rawKey: matchedRaw, path: pathMap.get(norm) || [formatLeafDisplay(matchedRaw)] });
    }
  });

  rawColumns.forEach((col) => {
    const norm = normalizeColToken(col);
    if (!usedNorms.has(norm)) {
      usedNorms.add(norm);
      finalColumns.push({ rawKey: col, path: pathMap.get(norm) || [formatLeafDisplay(col)] });
    }
  });

  const colCount = finalColumns.length;
  const maxDepth = Math.max(1, ...finalColumns.map((c) => c.path.length));
  const occupied: boolean[][] = Array.from({ length: maxDepth }, () => Array<boolean>(colCount).fill(false));

  let theadHtml = '';
  for (let r = 0; r < maxDepth; r++) {
    let rowHtml = '';
    for (let c = 0; c < colCount; c++) {
      if (occupied[r][c]) continue;
      const path = finalColumns[c].path;
      if (r >= path.length) continue;

      const label = path[r];
      const isLeaf = r === path.length - 1;
      const rowspan = isLeaf ? maxDepth - r : 1;
      let colspan = 1;

      if (!isLeaf) {
        const prefix = path.slice(0, r + 1).join('\u0000');
        for (let c2 = c + 1; c2 < colCount; c2++) {
          if (occupied[r][c2]) break;
          const p2 = finalColumns[c2].path;
          if (p2.length <= r + 1) break;
          if (p2.slice(0, r + 1).join('\u0000') !== prefix) break;
          colspan++;
        }
      }

      for (let rr = r; rr < r + rowspan; rr++) {
        for (let cc = c; cc < c + colspan; cc++) {
          occupied[rr][cc] = true;
        }
      }

      const attrs = (colspan > 1 ? ` colspan="${colspan}"` : '') + (rowspan > 1 ? ` rowspan="${rowspan}"` : '');
      rowHtml += `<th${attrs}>${escapeHtml(label)}</th>`;
    }
    theadHtml += `<tr>${rowHtml}</tr>`;
  }

  let tbodyHtml = '';
  data.forEach((row) => {
    let rowCellsHtml = '';
    finalColumns.forEach(({ rawKey }) => {
      const value = row ? row[rawKey] : undefined;
      const rawStr = value === null || value === undefined || String(value).trim() === '' ? '-' : String(value).trim();
      const riskClass = rawStr !== '-' ? getRiskCellClass(rawKey, rawStr) : '';
      const classAttr = riskClass ? ` class="${riskClass}"` : '';
      const safeText = escapeHtml(rawStr).replace(/\r?\n/g, '<br/>');
      rowCellsHtml += `<td${classAttr}>${safeText}</td>`;
    });
    tbodyHtml += `<tr>${rowCellsHtml}</tr>`;
  });

  return `\n\n<table class="eaudit-design-table min-w-full" data-design-table="true"><thead>${theadHtml}</thead><tbody>${tbodyHtml}</tbody></table>\n\n`;
}

function renderTableBlock(tableKey: string, tableData: unknown, index: number, designSpec?: Record<string, unknown> | null): string {
  const tableType = detectTableType(tableKey, tableData);
  switch (tableType) {
    case 'header':
      return convertHeaderTableToMarkdown(tableData as Record<string, unknown>, index);
    case 'data_array':
      if (designSpec) {
        return convertDesignTableToHtml(tableData as Record<string, unknown>[], designSpec);
      }
      return convertArrayTableToMarkdown('', tableData as Record<string, unknown>[]);
    case 'download':
      return convertDownloadTableToMarkdown(tableData);
    default:
      return convertGenericStructureToMarkdown({ [tableKey]: tableData });
  }
}

function convertStructuredDataToMarkdown(data: Record<string, unknown>): string {
  let markdown = '';
  try {
    if (claraPapierTravailService.detectPapierTravail(data)) {
      const converted = claraPapierTravailService.convertJsonPapierTravailToMarkdown(data);
      if (converted.trim() !== '') {
        return converted;
      }
    }

    // Format Programme contrôle comptes: Tableau entete + Tableau processus
    if ('Tableau entete' in data && 'Tableau processus' in data) {
      const tableauEntete = data['Tableau entete'];
      if (tableauEntete && typeof tableauEntete === 'object' && !Array.isArray(tableauEntete)) {
        markdown += convertHeaderTableToMarkdown(tableauEntete as Record<string, unknown>, 0);
      }
      const tableauProcessus = data['Tableau processus'];
      if (Array.isArray(tableauProcessus)) {
        markdown += convertArrayTableToMarkdown('', tableauProcessus as Record<string, unknown>[]);
      }
      return markdown;
    }

    const etapeMissionKey = Object.keys(data).find((key) => key.toLowerCase().includes('etape') || key.toLowerCase().includes('mission') || key.toLowerCase().includes('programme') || key.toLowerCase().includes('recos') || key.toLowerCase().includes('tableau')) || Object.keys(data)[0];
    const etapeMission = data[etapeMissionKey];
    if (!Array.isArray(etapeMission)) {
      return convertGenericStructureToMarkdown(data);
    }

    let designSpec: Record<string, unknown> | null = null;
    const rootDesignKey = Object.keys(data).find((k) => isModelisationDesignKey(k));
    if (rootDesignKey && data[rootDesignKey] && typeof data[rootDesignKey] === 'object' && !Array.isArray(data[rootDesignKey])) {
      designSpec = data[rootDesignKey] as Record<string, unknown>;
    }

    // Format Case 25: Toutes les tables dans un seul objet [{ "table 1": ..., "table 2": ... }]
    if (etapeMission.length === 1 && etapeMission[0] && typeof etapeMission[0] === 'object' && !Array.isArray(etapeMission[0])) {
      const firstElement = etapeMission[0] as Record<string, unknown>;
      const keys = Object.keys(firstElement);
      const inlineDesignKey = keys.find((k) => isModelisationDesignKey(k));
      if (!designSpec && inlineDesignKey && firstElement[inlineDesignKey] && typeof firstElement[inlineDesignKey] === 'object' && !Array.isArray(firstElement[inlineDesignKey])) {
        designSpec = firstElement[inlineDesignKey] as Record<string, unknown>;
      }
      const hasTableKeys = keys.some((key) => /^table\s+\d+$/i.test(key));
      if (hasTableKeys) {
        const sortedKeys = keys
          .filter((k) => !isModelisationDesignKey(k))
          .sort((a, b) => {
            const numA = parseInt(a.match(/\d+/)?.[0] || '0', 10);
            const numB = parseInt(b.match(/\d+/)?.[0] || '0', 10);
            return numA - numB;
          });
        sortedKeys.forEach((tableKey, index) => {
          markdown += renderTableBlock(tableKey, firstElement[tableKey], index, designSpec);
        });
        return markdown;
      }
    }

    if (!designSpec) {
      for (const item of etapeMission) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const itemObj = item as Record<string, unknown>;
          const dk = Object.keys(itemObj).find((k) => isModelisationDesignKey(k));
          if (dk && itemObj[dk] && typeof itemObj[dk] === 'object' && !Array.isArray(itemObj[dk])) {
            designSpec = itemObj[dk] as Record<string, unknown>;
            break;
          }
        }
      }
    }

    // Format original: chaque table dans un objet séparé
    (etapeMission as Record<string, unknown>[]).forEach((tableObj, index) => {
      if (!tableObj || typeof tableObj !== 'object') return;
      const tableKey = Object.keys(tableObj)[0];
      if (!tableKey) return;
      if (isModelisationDesignKey(tableKey) && designSpec) return;
      const subtitleMatch = tableKey.match(/^table\s+\d+\s*[-–:]\s*(.+)$/i);
      const rendered = renderTableBlock(tableKey, tableObj[tableKey], index, designSpec);
      if (subtitleMatch && subtitleMatch[1]?.trim() && Array.isArray(tableObj[tableKey])) {
        markdown += `### ${subtitleMatch[1].trim()}\n\n${rendered}`;
      } else {
        markdown += rendered;
      }
    });
  } catch (err) {
    markdown = `**Erreur de conversion**\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\``;
    console.error('[Normalizer] Error:', err);
  }
  return markdown;
}

function generateTemplateTable(routeKey: string): string {
  const templates: Record<string, Record<string, unknown>> = {
    template_table_unicolonne: {
      'Etape mission - Flowise': [{ 'table 1': [{ Table_unicolonne: '' }] }],
    },
    template_table_simple: {
      'Etape mission - audit': [
        {
          'table 1': Array.from({ length: 10 }, (_, i) => ({
            No: i + 1,
            'Colonne A': '',
            'Colonne B': '',
            'Colonne C': '',
            'Colonne D': '',
            'Colonne E': '',
          })),
        },
      ],
    },
    template_table_etape_de_mission: {
      'Etape mission - preparation': [
        {
          'table 1': {
            'Etape de mission': '',
            Norme: ' ',
            Méthode: '',
            Reference: 'Etape-001',
          },
        },
        {
          'table 2': Array.from({ length: 10 }, (_, i) => ({
            No: i + 1,
            'Colonne A': '',
            'Colonne B': '',
            'Colonne C': '',
            'Colonne D': '',
            'Colonne E': '',
          })),
        },
      ],
    },
    template_table_feuille_couverture_test_audit: {
      'Etape mission - Feuille couverture': [
        {
          'table 1': {
            'Etape de mission': 'Feuille couverture',
            Norme: ' ',
            Méthode: '',
            Reference: 'Feuille couverture-001',
          },
        },
        { 'table 2': { OBJECTIFS: '' } },
        { 'table 3': { '1': '', '2': ' ', '3': '', '4': '' } },
        { 'table 4': { 'Résultats des tests': '' } },
        {
          'table 5': Array.from({ length: 10 }, () => ({
            No: '',
            'domaines ': '',
            Transaction: '',
            'Solde Théorique ': '',
            'Solde Physique ': '',
            Ecart: '',
            Assertion: '',
            CTR1: '',
            'CTR 2': '',
            'CTR 3': '',
            Description: '',
            Conclusion: '',
          })),
        },
      ],
    },
    template_table_frap: {
      'Etape mission - Frap': [
        {
          'table 1': {
            'Etape de mission': 'Frap',
            Norme: '14.3 Évaluation des constats',
            Méthode: "Méthode des constats d'audit par les risques critiques",
            Reference: 'Frap-001',
          },
        },
        { 'table 2': { Intitule: '' } },
        { 'table 3': { Observation: '' } },
        { 'table 4': { Constat: '' } },
        { 'table 5': { Risque: '' } },
        { 'table 6': { Recommendation: '' } },
      ],
    },
    template_table_syntheses_frap: {
      'Etape mission - Synthèse': [
        {
          'table 1': {
            'Etape de mission': 'Synthèse',
            Norme: '',
            Méthode: '',
            Reference: 'Synthèse-001',
          },
        },
        {
          'table 2': Array.from({ length: 10 }, (_, i) => ({
            no: i + 1,
            Intitule: '',
            Observation: '',
            Constat: '',
            Risque: '',
            Recommandation: '',
          })),
        },
      ],
    },
    template_table_rapport_provisoire: {
      'Etape mission - Rapport provisoire': [
        {
          'table 1': {
            'Etape de mission': 'Rapport provisoire',
            Norme: ' ',
            Méthode: '',
            Reference: 'Rapport provisoire-001',
          },
        },
        {
          'table 2': Array.from({ length: 10 }, (_, i) => ({
            no: i + 1,
            Intitule: '',
            Observation: '',
            Constat: '',
            Risque: '',
            Recommandation: '',
            'Commentaire audite': '',
            'Commentaire auditeur': '',
          })),
        },
      ],
    },
    template_table_rapport_final: {
      'Etape mission - Rapport final': [
        {
          'table 1': {
            'Etape de mission': 'Rapport final',
            Norme: ' ',
            Méthode: '',
            Reference: 'Rapport final-001',
          },
        },
        {
          'table 2': Array.from({ length: 10 }, (_, i) => ({
            no: i + 1,
            Intitule: '',
            Observation: '',
            Constat: '',
            Risque: '',
            Recommandation: '',
            'Commentaire audite': '',
            'Commentaire auditeur': '',
            'Plan action': '',
            Responsable: '',
            Delai: '',
          })),
        },
      ],
    },
    template_table_suivi_recos: {
      'Etape mission - Suivis des recos': [
        {
          'table 1': {
            'Etape de mission': 'Suivis des recos',
            Norme: ' ',
            Méthode: '',
            Reference: 'Suivis des recos-001',
          },
        },
        {
          'table 2': Array.from({ length: 10 }, (_, i) => ({
            no: i + 1,
            Intitule: '',
            Observation: '',
            Constat: '',
            Risque: '',
            Recommandation: '',
            'Commentaire audite': '',
            'Commentaire auditeur': '',
            'Plan action': '',
            Responsable: '',
            Delai: '',
            'Evaluation Risque': '',
          })),
        },
      ],
    },
  };

  const templateData = templates[routeKey];
  if (!templateData) {
    return `**Erreur**: Template non trouvé pour ${routeKey}`;
  }
  return convertStructuredDataToMarkdown(templateData);
}

function stripMarkdownJsonFence(raw: string): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith('`json')) {
    cleaned = cleaned.substring(5);
  }
  cleaned = cleaned
    .replace(/^```json\s*/gm, '')
    .replace(/```\s*$/gm, '')
    .trim();
  cleaned = cleaned.replace(/^`+/, '').replace(/`+$/, '').trim();
  return cleaned;
}

function countQcmQuestions(etapeMission: unknown): number {
  let totalQuestions = 0;
  if (Array.isArray(etapeMission)) {
    etapeMission.forEach((tableObj) => {
      if (tableObj && typeof tableObj === 'object') {
        Object.values(tableObj as Record<string, unknown>).forEach((rows) => {
          if (Array.isArray(rows)) {
            totalQuestions += rows.filter((row) => row && typeof row === 'object' && 'Question' in row && 'Option' in row).length;
          }
        });
      }
    });
  }
  return totalQuestions;
}

interface Case52SectionPayload {
  index: number;
  title: string;
  etapeName: string;
  commandeNo?: number;
  processus?: string;
  reference?: string;
  norme?: string;
  phase?: string;
  source?: string;
  content: string;
  format?: string;
}

const CASE52_INTERNAL_KEYS = new Set(['source', 'id', 'index', 'command', 'nature', 'route', 'nature_cle', 'nature_mode', 'etape_prevue', 'nature_conforme', 'niveaux', 'lines']);

function parseOptionalInt(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw === 'string') {
    const m = raw.match(/\d+/);
    if (m) {
      const parsed = parseInt(m[0], 10);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function cleanEtapeTitle(raw: string): string {
  return raw
    .replace(/^etape\s*(?:de\s*)?mission\s*[-–:]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatDataEtapeOrDocEntryToMarkdown(item: Record<string, unknown>): string {
  const fieldsObj = item.fields && typeof item.fields === 'object' && !Array.isArray(item.fields) ? (item.fields as Record<string, unknown>) : null;
  const rows: Record<string, unknown> = {};

  if (fieldsObj) {
    for (const [k, v] of Object.entries(fieldsObj)) {
      if (v === undefined || v === null || String(v).trim() === '') continue;
      rows[k] = v;
    }
  } else {
    for (const [k, v] of Object.entries(item)) {
      if (CASE52_INTERNAL_KEYS.has(k) || typeof v === 'object') continue;
      if (v === undefined || v === null || String(v).trim() === '') continue;
      rows[k] = v;
    }
  }

  if (Object.keys(rows).length === 0) {
    return convertGenericStructureToMarkdown(item);
  }
  return convertHeaderTableToMarkdown(rows, 0);
}

function extractCase52ItemMeta(
  item: unknown,
  fallbackIndex: number
): {
  etapeName: string;
  commandeNo?: number;
  processus?: string;
  reference?: string;
  norme?: string;
  phase?: string;
  source?: string;
} {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { etapeName: `Étape de mission ${fallbackIndex + 1}` };
  }
  const obj = item as Record<string, unknown>;
  const source = typeof obj.source === 'string' ? obj.source : undefined;
  const fields = obj.fields && typeof obj.fields === 'object' && !Array.isArray(obj.fields) ? (obj.fields as Record<string, unknown>) : undefined;

  let dataHeader: Record<string, unknown> | undefined;
  let dataKeyName = '';
  if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    const dataObj = obj.data as Record<string, unknown>;
    dataKeyName = Object.keys(dataObj).find((k) => k.toLowerCase().includes('etape') || k.toLowerCase().includes('mission') || k.toLowerCase().includes('programme')) || Object.keys(dataObj)[0] || '';
    const inner = dataKeyName ? dataObj[dataKeyName] : undefined;
    if (Array.isArray(inner) && inner.length > 0 && inner[0] && typeof inner[0] === 'object' && !Array.isArray(inner[0])) {
      const firstBlock = inner[0] as Record<string, unknown>;
      const t1Key = Object.keys(firstBlock).find((k) => /^table\s*1$/i.test(k.trim())) || Object.keys(firstBlock)[0];
      const candidate = t1Key ? firstBlock[t1Key] : undefined;
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        dataHeader = candidate as Record<string, unknown>;
      }
    } else if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const stepObj = inner as Record<string, unknown>;
      const page1Key = Object.keys(stepObj).find((k) => /^page\s*1$/i.test(k.replace(/[[\]]/g, '').trim()));
      const page1Obj = page1Key && stepObj[page1Key] && typeof stepObj[page1Key] === 'object' && !Array.isArray(stepObj[page1Key]) ? (stepObj[page1Key] as Record<string, unknown>) : stepObj;
      const cover = getObjectEntryCaseInsensitive(page1Obj, '[Table Couverture]') || getObjectEntryCaseInsensitive(page1Obj, 'Table Couverture');
      if (cover && typeof cover === 'object' && !Array.isArray(cover)) {
        const metaDossier = getObjectEntryCaseInsensitive(cover as Record<string, unknown>, 'metadonnees_dossier') || cover;
        if (metaDossier && typeof metaDossier === 'object' && !Array.isArray(metaDossier)) {
          dataHeader = metaDossier as Record<string, unknown>;
        }
      }
      if (!dataHeader) {
        const metaDoc = getObjectEntryCaseInsensitive(page1Obj, 'metadonnees_document');
        if (metaDoc && typeof metaDoc === 'object' && !Array.isArray(metaDoc)) {
          dataHeader = metaDoc as Record<string, unknown>;
        }
      }
      if (!dataHeader) {
        const entete = getObjectEntryCaseInsensitive(page1Obj, '[Table entete]') || getObjectEntryCaseInsensitive(page1Obj, 'Table entete');
        if (Array.isArray(entete) && entete[0] && typeof entete[0] === 'object' && !Array.isArray(entete[0])) {
          dataHeader = entete[0] as Record<string, unknown>;
        }
      }
    }
    if (!dataHeader && 'Tableau entete' in dataObj && dataObj['Tableau entete'] && typeof dataObj['Tableau entete'] === 'object') {
      dataHeader = dataObj['Tableau entete'] as Record<string, unknown>;
    }
  }

  const pickStr = (...vals: unknown[]): string | undefined => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim();
    }
    return undefined;
  };

  const etapeFromHeader = dataHeader ? pickStr(getObjectEntryCaseInsensitive(dataHeader, 'Etape de mission'), getObjectEntryCaseInsensitive(dataHeader, 'Etape'), getObjectEntryCaseInsensitive(dataHeader, 'nature_document'), getObjectEntryCaseInsensitive(dataHeader, 'titre_procedure')) : undefined;
  const etapeFromFields = fields ? pickStr(getObjectEntryCaseInsensitive(fields, 'Etape de mission'), getObjectEntryCaseInsensitive(fields, 'Etape')) : undefined;
  const etapeDirect = pickStr(getObjectEntryCaseInsensitive(obj, 'Etape de mission'), getObjectEntryCaseInsensitive(obj, 'Etape'), obj['Sous-section'], obj['command']);
  const etapeFromKey = dataKeyName ? cleanEtapeTitle(dataKeyName) : undefined;
  const markdownTitle = typeof obj.markdown === 'string' ? obj.markdown.match(/^#{1,3}\s+(.+)$/m)?.[1]?.trim() : undefined;

  let etapeName = etapeFromHeader || etapeFromFields || etapeDirect || etapeFromKey || markdownTitle || `Étape de mission ${fallbackIndex + 1}`;
  etapeName = cleanEtapeTitle(etapeName) || `Étape de mission ${fallbackIndex + 1}`;

  const processus = (dataHeader ? pickStr(getObjectEntryCaseInsensitive(dataHeader, 'Processus'), getObjectEntryCaseInsensitive(dataHeader, 'entite'), getObjectEntryCaseInsensitive(dataHeader, 'direction_emettrice')) : undefined) || (fields ? pickStr(getObjectEntryCaseInsensitive(fields, 'Processus')) : undefined) || pickStr(getObjectEntryCaseInsensitive(obj, 'processus'), obj['Nom document']);

  const reference = (dataHeader ? pickStr(getObjectEntryCaseInsensitive(dataHeader, 'Reference'), getObjectEntryCaseInsensitive(dataHeader, 'Référence'), getObjectEntryCaseInsensitive(dataHeader, 'code_procedure')) : undefined) || (fields ? pickStr(getObjectEntryCaseInsensitive(fields, 'Reference')) : undefined) || pickStr(getObjectEntryCaseInsensitive(obj, 'Reference'));

  const norme = (dataHeader ? pickStr(getObjectEntryCaseInsensitive(dataHeader, 'Norme'), getObjectEntryCaseInsensitive(dataHeader, 'referentiel_professionnel'), getObjectEntryCaseInsensitive(dataHeader, 'cadre_normatif')) : undefined) || (fields ? pickStr(getObjectEntryCaseInsensitive(fields, 'Norme')) : undefined);
  const phase = (fields ? pickStr(getObjectEntryCaseInsensitive(fields, 'Phase')) : undefined) || pickStr(getObjectEntryCaseInsensitive(obj, 'Phase'));

  const commandeNo = parseOptionalInt(fields?.['Commande no']) ?? parseOptionalInt(obj.id) ?? (dataHeader ? parseOptionalInt(getObjectEntryCaseInsensitive(dataHeader, 'Commande no')) : undefined) ?? parseOptionalInt(obj['Commande no']);

  return { etapeName, commandeNo, processus, reference, norme, phase, source };
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function unwrapModeleDocumentRoot(item: unknown): { rootObj: Record<string, unknown>; stepKeyTitle?: string; fields?: Record<string, unknown> } | null {
  if (!isPlainRecord(item)) return null;
  const fields = isPlainRecord(item.fields) ? item.fields : undefined;

  let working: Record<string, unknown> = item;
  if (typeof working.output === 'string' && working.output.includes('{')) {
    try {
      const parsed = JSON.parse(stripMarkdownJsonFence(working.output)) as unknown;
      if (isPlainRecord(parsed)) working = parsed;
    } catch {
      // keep raw object
    }
  }
  if (isPlainRecord(working.data)) {
    working = working.data;
  }

  const keys = Object.keys(working);
  let stepKeyTitle: string | undefined;
  if (keys.length === 1 && isPlainRecord(working[keys[0]])) {
    stepKeyTitle = keys[0];
    working = working[keys[0]] as Record<string, unknown>;
  } else {
    const etapeKey = keys.find((k) => /^etape\s*(?:de\s*)?mission\s*[-–:]/i.test(k));
    if (etapeKey && isPlainRecord(working[etapeKey])) {
      stepKeyTitle = etapeKey;
      working = working[etapeKey] as Record<string, unknown>;
    }
  }

  return { rootObj: working, stepKeyTitle, fields };
}

function isModeleDocumentPayload(item: unknown): boolean {
  if (!isPlainRecord(item)) return false;
  const natureField = isPlainRecord(item.fields) ? getObjectEntryCaseInsensitive(item.fields, 'Nature de [Etape de mission]') : undefined;
  const unwrapped = unwrapModeleDocumentRoot(item);
  if (!unwrapped) return false;

  const { rootObj } = unwrapped;
  const keys = Object.keys(rootObj);
  if (keys.length === 0) return false;

  const hasPageKey = keys.some((k) => /^\[?\s*page\s*\d*\s*\]?$/i.test(k.trim()));
  const hasDocMarkers = keys.some((k) => {
    const clean = k.replace(/[[\]]/g, '').trim().toLowerCase();
    return clean === 'table couverture' || clean === 'metadonnees_document' || clean === 'corps_lettre' || clean === 'chapitre' || clean === 'sommaire' || clean.startsWith('titre_') || clean.startsWith('contenu');
  });

  if (typeof natureField === 'string' && /mod[eè]le\s*document/i.test(natureField)) {
    return hasPageKey || hasDocMarkers || keys.some((k) => isPlainRecord(rootObj[k]) || Array.isArray(rootObj[k]));
  }

  return hasPageKey || hasDocMarkers;
}

function cleanModeleDocKey(raw: string): string {
  return raw
    .replace(/^\[+|\]+$/g, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatModeleCellValue(val: unknown): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'string') return val.trim() || '—';
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) {
    const items = val.map((v) => formatModeleCellValue(v)).filter((s) => s !== '—');
    return items.length > 0 ? items.map((s) => `• ${s}`).join('\n') : '—';
  }
  if (isPlainRecord(val)) {
    const parts = Object.entries(val)
      .map(([k, v]) => `${cleanModeleDocKey(k)} : ${formatModeleCellValue(v)}`)
      .filter(Boolean);
    return parts.length > 0 ? parts.join('\n') : '—';
  }
  return String(val);
}

function normalizeHeaderLookupKey(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function convertModeleDocumentJsonToDocTemplate(item: unknown, meta: { etapeName: string; commandeNo?: number; processus?: string; reference?: string; norme?: string; phase?: string }): { content: string; format: string } | null {
  const unwrapped = unwrapModeleDocumentRoot(item);
  if (!unwrapped) return null;

  const { rootObj, stepKeyTitle } = unwrapped;
  const docLabel = meta.etapeName || (stepKeyTitle ? cleanEtapeTitle(stepKeyTitle) : 'Document de mission');
  const tables: ParsedBaseTable[] = [];
  const blocks: MissionStepDocBlock[] = [];
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}-${++seq}`;

  const pushTable = (title: string, headers: string[], rows: string[][]) => {
    const cleanHeaders = headers.map((h) => h.trim() || 'Colonne');
    if (cleanHeaders.length === 0) return;
    const safeRows = rows.length > 0 ? rows.map((r) => cleanHeaders.map((_, i) => r[i] ?? '—')) : [cleanHeaders.map(() => '—')];
    const tableIndex = tables.length;
    const tableId = `doc-tbl-${tableIndex + 1}`;
    tables.push({
      id: tableId,
      title: title || `Table ${tableIndex + 1}`,
      headers: cleanHeaders,
      rows: safeRows,
    });
    blocks.push({
      id: nextId('tbl'),
      type: 'table',
      tableId,
      tableIndex,
    });
  };

  const pushTextParagraphs = (text: string, forceBullet = false) => {
    const chunks = text
      .split(/\n{2,}/)
      .map((c) => c.trim())
      .filter(Boolean);
    for (const chunk of chunks) {
      const lines = chunk
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const isBulletChunk = forceBullet || (lines.length === 1 && /^(?:[-•*]|\u2022)\s+/.test(lines[0]));
      if (isBulletChunk && lines.length === 1) {
        blocks.push({
          id: nextId('p'),
          type: 'paragraph',
          text: lines[0].replace(/^(?:[-•*]|\u2022)\s+/, '').trim(),
          listType: 'bullet',
        });
      } else {
        blocks.push({
          id: nextId('p'),
          type: 'paragraph',
          text: chunk,
        });
      }
    }
  };

  const pushKvObjectAsTable = (title: string, obj: Record<string, unknown>) => {
    const rows: string[][] = [];
    for (const [k, v] of Object.entries(obj)) {
      const lower = k.toLowerCase();
      if (lower.includes('charte_couleur') || lower.includes('mise_en_page')) continue;
      if (isPlainRecord(v)) {
        for (const [subK, subV] of Object.entries(v)) {
          if (subK.toLowerCase().includes('charte_couleur')) continue;
          rows.push([cleanModeleDocKey(subK), formatModeleCellValue(subV)]);
        }
      } else {
        rows.push([cleanModeleDocKey(k), formatModeleCellValue(v)]);
      }
    }
    if (rows.length > 0) {
      pushTable(title, ['Rubrique', 'Description'], rows);
    }
  };

  const pushStructuredTable = (title: string, spec: Record<string, unknown>) => {
    if (typeof spec.description === 'string' && spec.description.trim()) {
      blocks.push({
        id: nextId('h3'),
        type: 'heading',
        level: 3,
        text: spec.description.trim(),
      });
    }
    const rawCols = Array.isArray(spec.colonnes) ? spec.colonnes.map((c) => String(c || '').trim()).filter(Boolean) : [];
    const rawRows = Array.isArray(spec.lignes) ? spec.lignes : Array.isArray(spec.rows) ? spec.rows : Array.isArray(spec.donnees) ? spec.donnees : [];

    let headers = rawCols;
    if (headers.length === 0 && rawRows.length > 0 && isPlainRecord(rawRows[0])) {
      headers = Object.keys(rawRows[0]);
    }
    if (headers.length === 0) return;

    const normHeaders = headers.map((h) => normalizeHeaderLookupKey(h));
    const rows: string[][] = rawRows.map((entry) => {
      if (Array.isArray(entry)) {
        return headers.map((_, idx) => formatModeleCellValue(entry[idx]));
      }
      if (isPlainRecord(entry)) {
        const entryKeys = Object.keys(entry);
        const normEntryMap = new Map<string, string>();
        entryKeys.forEach((ek) => {
          normEntryMap.set(normalizeHeaderLookupKey(ek), ek);
        });
        return headers.map((h, hIdx) => {
          if (h in entry) return formatModeleCellValue(entry[h]);
          const nh = normHeaders[hIdx];
          const matchedKey = normEntryMap.get(nh);
          if (matchedKey) return formatModeleCellValue(entry[matchedKey]);
          const words = nh.split(' ').filter((w) => w.length >= 3);
          const fuzzyKey = entryKeys.find((ek) => {
            const nek = normalizeHeaderLookupKey(ek);
            return words.some((w) => nek === w || nek.includes(w) || w.includes(nek));
          });
          if (fuzzyKey) return formatModeleCellValue(entry[fuzzyKey]);
          if (entryKeys.length === headers.length && entryKeys[hIdx]) {
            return formatModeleCellValue(entry[entryKeys[hIdx]]);
          }
          return '—';
        });
      }
      return [formatModeleCellValue(entry)];
    });

    pushTable(title, headers, rows);
  };

  const pushObjectArrayAsTable = (title: string, arr: Record<string, unknown>[]) => {
    const headers: string[] = [];
    const seen = new Set<string>();
    for (const rowObj of arr) {
      for (const k of Object.keys(rowObj)) {
        if (!seen.has(k)) {
          seen.add(k);
          headers.push(k);
        }
      }
    }
    if (headers.length === 0) return;
    const rows = arr.map((rowObj) => headers.map((h) => formatModeleCellValue(rowObj[h])));
    pushTable(title, headers, rows);
  };

  const walkEntry = (rawKey: string, val: unknown) => {
    const cleanKey = cleanModeleDocKey(rawKey);
    const lowerKey = cleanKey.toLowerCase();
    if (!cleanKey || lowerKey === 'page' || lowerKey.startsWith('charte couleur') || lowerKey.startsWith('mise en page') || val === null || val === undefined) {
      return;
    }

    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) return;
      if (/^chapitre$/i.test(lowerKey) || lowerKey.startsWith('chapitre ')) {
        blocks.push({ id: nextId('h1'), type: 'heading', level: 1, text: trimmed });
        return;
      }
      if (/^sections?$/i.test(lowerKey) || lowerKey === 'titre section' || /^titre\s+\w+/i.test(lowerKey) || /^sous[-\s]?titre/i.test(lowerKey)) {
        const level = lowerKey.startsWith('sous') ? 3 : 2;
        blocks.push({ id: nextId(`h${level}`), type: 'heading', level, text: trimmed });
        return;
      }
      pushTextParagraphs(trimmed);
      return;
    }

    if (typeof val === 'number' || typeof val === 'boolean') {
      pushTextParagraphs(String(val));
      return;
    }

    if (Array.isArray(val)) {
      if (val.length === 0) return;
      if (val.every((itemEl) => isPlainRecord(itemEl))) {
        pushObjectArrayAsTable(cleanKey, val);
        return;
      }
      val.forEach((itemEl) => {
        if (typeof itemEl === 'string' && itemEl.trim()) {
          pushTextParagraphs(itemEl.trim(), true);
        } else if (isPlainRecord(itemEl)) {
          walkEntry(cleanKey, itemEl);
        }
      });
      return;
    }

    if (isPlainRecord(val)) {
      if (Array.isArray(val.colonnes) || Array.isArray(val.lignes) || Array.isArray(val.rows) || Array.isArray(val.donnees)) {
        pushStructuredTable(cleanKey, val);
        return;
      }
      if (lowerKey.includes('couverture') || lowerKey.includes('metadonnees') || lowerKey.includes('entete')) {
        pushKvObjectAsTable(cleanKey, val);
        return;
      }
      const valKeys = Object.keys(val);
      const hasComplexChildren = valKeys.some((k) => {
        const child = val[k];
        return Array.isArray(child) || isPlainRecord(child);
      });
      if (!hasComplexChildren && !lowerKey.includes('corps') && valKeys.every((k) => /^paragraphe|^p\d+/i.test(k) === false && String(val[k] ?? '').length < 180)) {
        pushKvObjectAsTable(cleanKey, val);
        return;
      }
      for (const [subK, subV] of Object.entries(val)) {
        walkEntry(subK, subV);
      }
    }
  };

  const pageKeys = Object.keys(rootObj)
    .filter((k) => /^page\s*\d+$/i.test(k.replace(/[[\]]/g, '').trim()))
    .sort((a, b) => {
      const na = parseInt(a.match(/\d+/)?.[0] || '0', 10);
      const nb = parseInt(b.match(/\d+/)?.[0] || '0', 10);
      return na - nb;
    });

  if (pageKeys.length > 0) {
    const extraTopEntries = Object.entries(rootObj).filter(([k]) => !pageKeys.includes(k));
    if (extraTopEntries.length > 0) {
      for (const [k, v] of extraTopEntries) {
        walkEntry(k, v);
      }
    }
    pageKeys.forEach((pKey, pIdx) => {
      if (pIdx > 0 || extraTopEntries.length > 0) {
        if (blocks.length > 0 && blocks[blocks.length - 1].type !== 'page-break') {
          blocks.push({ id: nextId('pb'), type: 'page-break' });
        }
      }
      const pageVal = rootObj[pKey];
      if (isPlainRecord(pageVal)) {
        for (const [k, v] of Object.entries(pageVal)) {
          walkEntry(k, v);
        }
      }
    });
  } else {
    for (const [k, v] of Object.entries(rootObj)) {
      walkEntry(k, v);
    }
  }

  if (blocks.length === 0) return null;

  if (tables.length === 0) {
    tables.push({
      id: 'doc-tbl-meta',
      title: 'Identification du document',
      headers: ['Rubrique', 'Description'],
      rows: [
        ['Etape de mission', docLabel],
        ['Processus', meta.processus || 'Audit interne'],
        ['Norme', meta.norme || 'CRIPP / IIA'],
        ['Référence', meta.reference || `DOC-${String((meta.commandeNo ?? 0) + 1).padStart(3, '0')}`],
      ],
    });
  }

  const slug = docLabel
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

  const document: MissionStepDocumentData = {
    headerText: `Logiciel E-audit Pro – ${docLabel}`,
    footerText: `Automatisez vos activités d'audit, risques et contrôles · ${meta.processus || 'E-audit'}`,
    blocks,
    sourceFileName: `${docLabel} ([Modele document])`,
    updatedAt: Date.now(),
  };

  const payload = {
    nodeMeta: {
      id: `case52-doc-${meta.commandeNo ?? 0}-${slug || 'step'}`,
      label: docLabel,
      phase: meta.phase || 'Architecture & Conception de Mission',
      reference: meta.reference || `DOC-${String((meta.commandeNo ?? 0) + 1).padStart(3, '0')}`,
      norme: meta.norme || 'CRIPP / IIA',
    },
    tables,
    document,
  };

  return {
    content: `__DOC_TEMPLATE__${JSON.stringify(payload)}`,
    format: 'case52_modele_document',
  };
}

function normalizeCase52SubItem(item: unknown, endpoint?: string, meta?: { etapeName: string; commandeNo?: number; processus?: string; reference?: string; norme?: string; phase?: string }): { content: string; format: string } {
  if (!item || typeof item !== 'object') {
    return { content: String(item ?? ''), format: 'case52_text' };
  }

  if (!Array.isArray(item)) {
    const obj = item as Record<string, unknown>;
    if (obj.source === 'Data_etape_mission' || obj.source === 'Data_documents_entrants') {
      return {
        content: formatDataEtapeOrDocEntryToMarkdown(obj),
        format: String(obj.source),
      };
    }
    if (typeof obj.error === 'string' && !('raw' in obj)) {
      return {
        content: `⚠️ **Erreur sur cette étape** : ${obj.error}`,
        format: 'case52_item_error',
      };
    }
    if (obj.error && typeof obj.error === 'object' && !('raw' in obj)) {
      const errMsg = (obj.error as Record<string, unknown>).message;
      return {
        content: `⚠️ **Erreur sur cette étape** : ${String(errMsg || JSON.stringify(obj.error))}`,
        format: 'case52_item_error',
      };
    }
    if ('Sous-section' in obj && 'Sub-items' in obj) {
      const res = normalizeN8nResponseInternal([obj], endpoint, false);
      return { content: res.content, format: String(res.metadata.format || 'cia_accordion') };
    }
    if ('Etape mission - CIA' in obj) {
      const res = normalizeN8nResponseInternal([obj], endpoint, false);
      return { content: res.content, format: String(res.metadata.format || 'cia_qcm_accordion') };
    }
    if (isModeleDocumentPayload(obj)) {
      const resolvedMeta = meta || extractCase52ItemMeta(obj, 0);
      const docTemplate = convertModeleDocumentJsonToDocTemplate(obj, resolvedMeta);
      if (docTemplate) return docTemplate;
    }
    if ('data' in obj && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
      const innerData = obj.data as Record<string, unknown>;
      const cartographieKey = Object.keys(innerData).find((k) => k.toLowerCase().includes('etape') && k.toLowerCase().includes('cartographie'));
      if (cartographieKey) {
        const res = normalizeN8nResponseInternal([obj], endpoint, false);
        if (res.metadata.format !== 'unknown_fallback') {
          return { content: res.content, format: String(res.metadata.format || 'heatmap_risque_accordion') };
        }
      }
      if (claraPapierTravailService.detectPapierTravail(obj) || claraPapierTravailService.detectPapierTravail(innerData)) {
        const ptMd = claraPapierTravailService.convertJsonPapierTravailToMarkdown(innerData);
        if (ptMd.trim() !== '') {
          return { content: ptMd, format: 'case52_papier_travail' };
        }
      }
      const md = convertStructuredDataToMarkdown(innerData);
      return { content: md, format: 'case52_data_object' };
    }
    const directCartoKey = Object.keys(obj).find((k) => k.toLowerCase().includes('etape') && k.toLowerCase().includes('cartographie'));
    if (directCartoKey && Array.isArray(obj[directCartoKey])) {
      const res = normalizeN8nResponseInternal([{ data: obj }], endpoint, false);
      if (res.metadata.format !== 'unknown_fallback') {
        return { content: res.content, format: String(res.metadata.format || 'heatmap_risque_accordion') };
      }
    }
  }

  const objRecord = !Array.isArray(item) ? (item as Record<string, unknown>) : null;
  const needsArrayWrap = Boolean(objRecord && ('output' in objRecord || 'markdown' in objRecord || ('error' in objRecord && 'raw' in objRecord) || (Array.isArray(objRecord.data) && objRecord.data.length > 0)));
  const normalized = normalizeN8nResponseInternal(Array.isArray(item) ? item : needsArrayWrap ? [item] : item, endpoint, false);
  if (normalized.metadata.format === 'unknown_fallback' && typeof item === 'object' && item !== null && !Array.isArray(item)) {
    const obj = item as Record<string, unknown>;
    const scalarCount = Object.values(obj).filter((v) => v === null || typeof v !== 'object').length;
    if (scalarCount > 0 && scalarCount >= Object.keys(obj).length - 2) {
      return {
        content: formatDataEtapeOrDocEntryToMarkdown(obj),
        format: 'case52_kv_table',
      };
    }
  }
  return { content: normalized.content, format: String(normalized.metadata.format || 'case52_subitem') };
}

function sanitizeDirtyJsonControlAndCommas(rawText: string): string {
  const cleaned = rawText.replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let escaped = false;
  const validEscapes = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) {
        if (!validEscapes.has(ch)) {
          out += `\\${ch}`;
        } else {
          out += ch;
        }
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        const next = cleaned[i + 1] ?? '';
        if (next && !validEscapes.has(next)) {
          out += '\\\\';
        } else {
          out += ch;
          escaped = true;
        }
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === '\n') {
        out += '\\n';
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) {
        out += ' ';
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    // Drop trailing commas before closing ] or }
    if (ch === ',') {
      let j = i + 1;
      while (j < cleaned.length && /\s/.test(cleaned[j])) {
        j += 1;
      }
      if (cleaned[j] === '}' || cleaned[j] === ']') {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

function repairUnescapedQuotesInJson(rawText: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        let j = i + 1;
        while (j < rawText.length && /\s/.test(rawText[j])) {
          j += 1;
        }
        const nextNonWs = rawText[j] ?? '';
        if (nextNonWs === '' || nextNonWs === ':' || nextNonWs === ',' || nextNonWs === '}' || nextNonWs === ']') {
          inString = false;
          out += ch;
        } else {
          out += '\\"';
        }
        continue;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
    }
    out += ch;
  }

  return out;
}

function tryRecoverTruncatedCase52Json(rawText: string, force = false): unknown | null {
  if (!force && !/"Data_integrale"\s*:|Etape\s+mission\s*-/i.test(rawText)) {
    return null;
  }

  const variants = [rawText, sanitizeDirtyJsonControlAndCommas(rawText)];
  const quoteFixed = repairUnescapedQuotesInJson(variants[1]);
  if (quoteFixed !== variants[1]) variants.push(quoteFixed);

  for (const variant of variants) {
    const firstObj = variant.indexOf('{');
    const firstArr = variant.indexOf('[');
    const start = firstObj === -1 ? firstArr : firstArr === -1 ? firstObj : Math.min(firstObj, firstArr);
    if (start < 0) continue;

    const stack: string[] = [];
    const checkpoints: Array<{ pos: number; closers: string[] }> = [];
    let inString = false;
    let escaped = false;

    for (let i = start; i < variant.length; i++) {
      const ch = variant[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') {
        stack.push('}');
      } else if (ch === '[') {
        stack.push(']');
      } else if (ch === '}' || ch === ']') {
        if (stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
          checkpoints.push({ pos: i + 1, closers: [...stack] });
          if (checkpoints.length > 120) checkpoints.shift();
        }
      }
    }

    for (let idx = checkpoints.length - 1; idx >= 0; idx--) {
      const cp = checkpoints[idx];
      const repaired = variant.slice(start, cp.pos) + [...cp.closers].reverse().join('');
      try {
        const parsed = JSON.parse(repaired) as unknown;
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
      } catch {
        // try earlier checkpoint
      }
    }
  }
  return null;
}

function tryParseJsonCandidates(text: string): { ok: true; value: unknown } | { ok: false } {
  const candidates: string[] = [];
  const pushCandidate = (c: string) => {
    if (c && !candidates.includes(c)) candidates.push(c);
  };

  pushCandidate(text);
  const sanitized = sanitizeDirtyJsonControlAndCommas(text);
  pushCandidate(sanitized);
  pushCandidate(repairUnescapedQuotesInJson(sanitized));

  for (const cand of candidates) {
    try {
      return { ok: true, value: JSON.parse(cand) as unknown };
    } catch {
      // continue
    }
    const firstObj = cand.indexOf('{');
    const firstArr = cand.indexOf('[');
    const start = firstObj === -1 ? firstArr : firstArr === -1 ? firstObj : Math.min(firstObj, firstArr);
    const end = Math.max(cand.lastIndexOf('}'), cand.lastIndexOf(']'));
    if (start >= 0 && end > start) {
      try {
        return { ok: true, value: JSON.parse(cand.slice(start, end + 1)) as unknown };
      } catch {
        // ignore invalid slice
      }
    }
  }
  return { ok: false };
}

function parseFlexibleJsonString(rawText: string, depth = 0): { ok: true; value: unknown } | { ok: false } {
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return { ok: false };
  const stripped = stripMarkdownJsonFence(trimmed);

  for (const variant of stripped !== trimmed ? [trimmed, stripped] : [trimmed]) {
    const parsed = tryParseJsonCandidates(variant);
    if (parsed.ok) {
      if (typeof parsed.value === 'string' && depth < 3) {
        const inner = parsed.value.trim();
        if (/^(?:```(?:json)?\s*)?[[{]/i.test(inner)) {
          const nested = parseFlexibleJsonString(inner, depth + 1);
          if (nested.ok) return nested;
        }
      }
      return parsed;
    }
  }

  const recovered = tryRecoverTruncatedCase52Json(stripped);
  if (recovered !== null) {
    return { ok: true, value: recovered };
  }
  return { ok: false };
}

function extractCase52ItemsFromMalformedText(rawText: string): unknown[] | null {
  const keyMatch = rawText.match(/"Data_integrale"\s*:\s*\[/i);
  if (!keyMatch || keyMatch.index === undefined) {
    return null;
  }

  const arrayStart = keyMatch.index + keyMatch[0].length;
  const items: unknown[] = [];
  let inString = false;
  let escaped = false;
  let objDepth = 0;
  let itemStart = -1;

  for (let i = arrayStart; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{') {
      if (objDepth === 0) {
        itemStart = i;
      }
      objDepth += 1;
    } else if (ch === '}') {
      if (objDepth > 0) {
        objDepth -= 1;
        if (objDepth === 0 && itemStart >= 0) {
          const slice = rawText.slice(itemStart, i + 1);
          const parsedItem = parseFlexibleJsonString(slice);
          if (parsedItem.ok && isPlainRecord(parsedItem.value)) {
            items.push(parsedItem.value);
          } else {
            const recoveredItem = tryRecoverTruncatedCase52Json(slice, true);
            if (isPlainRecord(recoveredItem)) items.push(recoveredItem);
          }
          itemStart = -1;
        }
      }
    } else if (ch === ']' && objDepth === 0) {
      break;
    }
  }

  if (objDepth > 0 && itemStart >= 0) {
    const tailSlice = rawText.slice(itemStart);
    const recoveredTail = tryRecoverTruncatedCase52Json(tailSlice, true);
    if (isPlainRecord(recoveredTail)) {
      items.push(recoveredTail);
    }
  }

  return items.length > 0 ? items : null;
}

const N8N_ITEM_WRAPPER_KEYS = new Set(['json', 'paireditem', 'binary', 'error']);

function unwrapSingleN8nJsonWrapper(val: unknown): unknown {
  if (!isPlainRecord(val) || !('json' in val)) return val;
  const keys = Object.keys(val);
  if (keys.every((k) => N8N_ITEM_WRAPPER_KEYS.has(k.toLowerCase()))) {
    return val.json;
  }
  return val;
}

const TRACKING_META_KEYS = new Set(['no', 'date_heure', 'row_number', 'base_url_production', 'data_output', 'data output']);

function extractTrackingDataOutputEntry(raw: unknown): { groupKey: string; value: unknown } | null {
  const unwrapped = unwrapSingleN8nJsonWrapper(raw);
  if (!isPlainRecord(unwrapped)) return null;

  const dataOutputKey = Object.keys(unwrapped).find((k) => {
    const norm = k.trim().toLowerCase().replace(/\s+/g, '_');
    return norm === 'data_output';
  });
  if (!dataOutputKey) return null;

  const val = unwrapped[dataOutputKey];
  const keys = Object.keys(unwrapped);
  const hasTrackingMeta = keys.some((k) => {
    const norm = k.trim().toLowerCase().replace(/\s+/g, '_');
    return norm !== 'data_output' && TRACKING_META_KEYS.has(norm);
  });
  const onlyTrackingKeys = keys.every((k) => TRACKING_META_KEYS.has(k.trim().toLowerCase().replace(/\s+/g, '_')));
  const looksLikeSerializedPayload = typeof val === 'string' && (/^\uFEFF?\s*\[PARTIE\s+\d+\/\d+\]/i.test(val) || /^\uFEFF?\s*(?:```(?:json)?\s*)?[[{]/i.test(val));

  if (!hasTrackingMeta && !onlyTrackingKeys && !looksLikeSerializedPayload) {
    return null;
  }

  const noVal = getObjectEntryCaseInsensitive(unwrapped, 'No') ?? getObjectEntryCaseInsensitive(unwrapped, 'no');
  const groupKey = noVal !== undefined && noVal !== null && String(noVal).trim() !== '' ? String(noVal).trim() : '__default__';
  return { groupKey, value: val };
}

function parseTrackingChunkPrefix(text: string): { partIndex: number | null; totalParts: number | null; body: string } {
  const cleanedLeading = text.replace(/^\uFEFF/, '').replace(/^[ \t]+(?=\[PARTIE\s+\d+\/\d+\])/i, '');
  const match = cleanedLeading.match(/^\[PARTIE\s+(\d+)\/(\d+)\]\r?\n?/i);
  if (!match) {
    return { partIndex: null, totalParts: null, body: text };
  }
  const partIndex = parseInt(match[1], 10);
  const totalParts = parseInt(match[2], 10);
  return {
    partIndex: Number.isFinite(partIndex) ? partIndex : null,
    totalParts: Number.isFinite(totalParts) ? totalParts : null,
    body: cleanedLeading.slice(match[0].length),
  };
}

function unwrapDataOutputWrapper(raw: unknown): unknown {
  let current: unknown = raw;

  const parseSerializedBody = (text: string): unknown => {
    const parsed = parseFlexibleJsonString(text);
    if (parsed.ok) return parsed.value;
    const recoveredItems = extractCase52ItemsFromMalformedText(text);
    if (recoveredItems) return { Data_integrale: recoveredItems };
    return { output: text };
  };

  for (let depth = 0; depth < 6; depth++) {
    current = unwrapSingleN8nJsonWrapper(current);

    if (isPlainRecord(current)) {
      const entry = extractTrackingDataOutputEntry(current);
      if (!entry) break;

      if (typeof entry.value === 'string') {
        const { body } = parseTrackingChunkPrefix(entry.value);
        current = parseSerializedBody(body);
        continue;
      }
      if (entry.value !== undefined && entry.value !== null) {
        current = entry.value;
        continue;
      }
      break;
    }

    if (Array.isArray(current) && current.length > 0) {
      let unwrappedJsonCount = 0;
      const normalizedEls = current.map((el) => {
        const next = unwrapSingleN8nJsonWrapper(el);
        if (next !== el) unwrappedJsonCount += 1;
        return next;
      });
      const entries = normalizedEls.map((el) => extractTrackingDataOutputEntry(el));
      const hasAnyTracking = entries.some((e) => e !== null);
      if (!hasAnyTracking) {
        if (unwrappedJsonCount > 0) {
          current = normalizedEls;
        }
        break;
      }

      // Group tracking rows by execution/row "No" so split [PARTIE i/N] rows reassemble accurately
      const grouped = new Map<string, Array<{ partIndex: number | null; body: unknown }>>();
      const nonTracking: unknown[] = [];

      normalizedEls.forEach((el, idx) => {
        const entry = entries[idx];
        if (!entry) {
          if (el !== undefined && el !== null) nonTracking.push(el);
          return;
        }
        const groupList = grouped.get(entry.groupKey) || [];
        if (typeof entry.value === 'string') {
          const chunk = parseTrackingChunkPrefix(entry.value);
          groupList.push({ partIndex: chunk.partIndex, body: chunk.body });
        } else {
          groupList.push({ partIndex: null, body: entry.value });
        }
        grouped.set(entry.groupKey, groupList);
      });

      const parsedGroupResults: unknown[] = [];
      for (const groupItems of grouped.values()) {
        const allStrings = groupItems.every((item) => typeof item.body === 'string');
        const hasPartMarkers = groupItems.some((item) => item.partIndex !== null);

        if (allStrings && hasPartMarkers) {
          const ordered = [...groupItems].sort((a, b) => (a.partIndex ?? Number.MAX_SAFE_INTEGER) - (b.partIndex ?? Number.MAX_SAFE_INTEGER));
          const combinedText = ordered.map((item) => String(item.body)).join('');
          parsedGroupResults.push(parseSerializedBody(combinedText));
        } else if (allStrings && groupItems.length > 1) {
          const individual = groupItems.map((item) => parseFlexibleJsonString(String(item.body)));
          if (individual.every((res) => res.ok)) {
            individual.forEach((res) => {
              if (res.ok) parsedGroupResults.push(res.value);
            });
          } else {
            const combinedText = groupItems.map((item) => String(item.body)).join('');
            parsedGroupResults.push(parseSerializedBody(combinedText));
          }
        } else {
          for (const item of groupItems) {
            if (typeof item.body === 'string') {
              parsedGroupResults.push(parseSerializedBody(item.body));
            } else if (item.body !== undefined && item.body !== null) {
              parsedGroupResults.push(item.body);
            }
          }
        }
      }

      if (nonTracking.length === 0 && parsedGroupResults.length === 1) {
        current = parsedGroupResults[0];
        continue;
      }

      const unwrappedItems: unknown[] = [...nonTracking];
      for (const item of parsedGroupResults) {
        if (Array.isArray(item)) {
          unwrappedItems.push(...item);
        } else {
          unwrappedItems.push(item);
        }
      }

      if (unwrappedItems.length === 1) {
        current = unwrappedItems[0];
        continue;
      }
      if (unwrappedItems.length > 1) {
        current = unwrappedItems;
        continue;
      }
    }

    break;
  }

  return current;
}

function extractCase52Items(raw: unknown): unknown[] | null {
  const parseDiValue = (val: unknown): unknown[] => {
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') {
      const parsed = parseFlexibleJsonString(val);
      if (parsed.ok) {
        return Array.isArray(parsed.value) ? parsed.value : [parsed.value];
      }
      const recovered = extractCase52ItemsFromMalformedText(`{"Data_integrale": ${val}}`);
      return recovered ?? [];
    }
    if (val && typeof val === 'object') return [val];
    return [];
  };

  const getDataIntegraleValue = (obj: Record<string, unknown>): { found: true; value: unknown } | { found: false } => {
    const direct = getObjectEntryCaseInsensitive(obj, 'Data_integrale');
    if (direct !== undefined) return { found: true, value: direct };
    if (isPlainRecord(obj.data)) {
      const nested = getObjectEntryCaseInsensitive(obj.data, 'Data_integrale');
      if (nested !== undefined) return { found: true, value: nested };
    }
    if (typeof obj.data === 'string' && /"Data_integrale"\s*:/i.test(obj.data)) {
      const parsedData = parseFlexibleJsonString(obj.data);
      if (parsedData.ok && isPlainRecord(parsedData.value)) {
        const nested = getObjectEntryCaseInsensitive(parsedData.value, 'Data_integrale');
        if (nested !== undefined) return { found: true, value: nested };
      }
    }
    return { found: false };
  };

  const normalizedRaw = unwrapSingleN8nJsonWrapper(raw);

  if (normalizedRaw && typeof normalizedRaw === 'object' && !Array.isArray(normalizedRaw)) {
    const di = getDataIntegraleValue(normalizedRaw as Record<string, unknown>);
    if (di.found) {
      return parseDiValue(di.value);
    }
    return null;
  }

  if (Array.isArray(normalizedRaw) && normalizedRaw.length > 0) {
    const elements = normalizedRaw.map((el) => unwrapSingleN8nJsonWrapper(el));
    const hasDi = elements.some((el) => isPlainRecord(el) && getDataIntegraleValue(el).found);
    if (!hasDi) return null;
    const collected: unknown[] = [];
    for (const el of elements) {
      if (isPlainRecord(el)) {
        const di = getDataIntegraleValue(el);
        if (di.found) {
          collected.push(...parseDiValue(di.value));
          continue;
        }
      }
      if (el !== undefined && el !== null) {
        collected.push(el);
      }
    }
    return collected;
  }

  return null;
}

function normalizeCase52Response(rawItems: unknown[], endpoint?: string): { content: string; metadata: Record<string, unknown> } {
  const flatItems: unknown[] = [];
  for (const entry of rawItems) {
    const unwrapped = unwrapSingleN8nJsonWrapper(entry);
    const nested = extractCase52Items(unwrapped);
    if (nested) {
      flatItems.push(...nested);
    } else if (unwrapped !== undefined && unwrapped !== null) {
      flatItems.push(unwrapped);
    }
  }

  if (flatItems.length === 0) {
    return {
      content: '⚠️ Le workflow Case 52 (`Data_integrale`) n’a renvoyé aucun élément exploitable.',
      metadata: { format: 'empty', case52: true },
    };
  }

  // Deterministic ordering for elements carrying Commande no in their respective slots
  const prepared = flatItems.map((rawItem, idx) => ({
    rawItem,
    meta: extractCase52ItemMeta(rawItem, idx),
  }));
  const indexedSlots: number[] = [];
  const numberedEntries: Array<(typeof prepared)[number]> = [];
  prepared.forEach((entry, idx) => {
    if (entry.meta.commandeNo !== undefined) {
      indexedSlots.push(idx);
      numberedEntries.push(entry);
    }
  });
  if (numberedEntries.length > 1) {
    numberedEntries.sort((a, b) => (a.meta.commandeNo ?? 0) - (b.meta.commandeNo ?? 0));
    indexedSlots.forEach((slotIdx, sortedPos) => {
      prepared[slotIdx] = numberedEntries[sortedPos];
    });
  }

  const sections: Case52SectionPayload[] = prepared.map(({ rawItem, meta }, idx) => {
    const seqNum = idx + 1;
    const rendered = normalizeCase52SubItem(rawItem, endpoint, meta);
    return {
      index: seqNum,
      title: `${seqNum}. ${meta.etapeName}`,
      etapeName: meta.etapeName,
      commandeNo: meta.commandeNo,
      processus: meta.processus,
      reference: meta.reference,
      norme: meta.norme,
      phase: meta.phase,
      source: meta.source,
      content: rendered.content,
      format: rendered.format,
    };
  });

  return {
    content: `__CASE52_ACCORDION__${JSON.stringify({ sections })}`,
    metadata: {
      format: 'case52_accordion',
      totalSections: sections.length,
    },
  };
}

interface Case53SectionPayload extends Case52SectionPayload {
  commandText: string;
  nature?: string;
}

function extractCase53CommandText(rawItem: unknown, renderedContent: string): string {
  if (isPlainRecord(rawItem)) {
    const rawLines = rawItem.lines;
    if (Array.isArray(rawLines) && rawLines.length > 0) {
      const cleanedLines = rawLines.map((line) => (typeof line === 'string' ? line.trim() : String(line ?? '').trim())).filter(Boolean);
      if (cleanedLines.length > 0) {
        return cleanedLines.join('\n');
      }
    }

    if (typeof rawItem.commandText === 'string' && rawItem.commandText.trim()) {
      return rawItem.commandText.trim();
    }

    if (isPlainRecord(rawItem.fields)) {
      const fieldLines: string[] = [];
      for (const [k, v] of Object.entries(rawItem.fields)) {
        if (v === undefined || v === null) continue;
        const valStr = typeof v === 'string' ? v.trim() : String(v).trim();
        if (!valStr) continue;
        fieldLines.push(`[${k}] = ${valStr}`);
      }
      if (fieldLines.length > 0) {
        return fieldLines.join('\n');
      }
    }

    if (rawItem.source === 'Data_documents_entrants') {
      const docLines: string[] = [];
      const etape = getObjectEntryCaseInsensitive(rawItem, 'Etape de mission');
      const nomDoc = getObjectEntryCaseInsensitive(rawItem, 'Nom document');
      const processus = getObjectEntryCaseInsensitive(rawItem, 'processus');
      const cycle = getObjectEntryCaseInsensitive(rawItem, 'cycle d activité') ?? getObjectEntryCaseInsensitive(rawItem, "cycle d'activité");
      const secteur = getObjectEntryCaseInsensitive(rawItem, "secteur d'activité") ?? getObjectEntryCaseInsensitive(rawItem, 'secteur');
      const sectionsCols = getObjectEntryCaseInsensitive(rawItem, 'sections ou colonnes');
      const nbLignes = getObjectEntryCaseInsensitive(rawItem, 'Nb de ligne') ?? getObjectEntryCaseInsensitive(rawItem, 'Nb de lignes');
      const routeVal = getObjectEntryCaseInsensitive(rawItem, 'route');

      docLines.push(`[Command] = Document`);
      if (etape) docLines.push(`[Etape de mission] = ${String(etape).trim()}`);
      if (nomDoc) docLines.push(`[Nom document] = ${String(nomDoc).trim()}`);
      if (processus) docLines.push(`[Processus] = ${String(processus).trim()}`);
      if (cycle) docLines.push(`[Cycle] = ${String(cycle).trim()}`);
      if (secteur) docLines.push(`[Secteur] = ${String(secteur).trim()}`);
      if (sectionsCols) docLines.push(`[Modele] = ${String(sectionsCols).trim()}`);
      if (nbLignes !== undefined && nbLignes !== null && String(nbLignes).trim() !== '') docLines.push(`[Nb de lignes] = ${String(nbLignes).trim()}`);
      if (routeVal) docLines.push(`[Route] = ${String(routeVal).trim()}`);

      if (docLines.length > 1) {
        return docLines.join('\n');
      }
    }

    if (typeof rawItem.output === 'string' && rawItem.output.trim() && !rawItem.output.trim().startsWith('{') && !rawItem.output.trim().startsWith('[')) {
      return rawItem.output.trim();
    }
    if (typeof rawItem.markdown === 'string' && rawItem.markdown.trim()) {
      return rawItem.markdown.trim();
    }
  }

  if (typeof rawItem === 'string' && rawItem.trim()) {
    return rawItem.trim();
  }

  if (renderedContent && !renderedContent.startsWith('__')) {
    return renderedContent.trim();
  }

  return '';
}

function normalizeCase53Response(rawItems: unknown[], endpoint?: string): { content: string; metadata: Record<string, unknown> } {
  const flatItems: unknown[] = [];
  for (const entry of rawItems) {
    const unwrapped = unwrapSingleN8nJsonWrapper(entry);
    const nested = extractCase52Items(unwrapped);
    if (nested) {
      flatItems.push(...nested);
    } else if (unwrapped !== undefined && unwrapped !== null) {
      flatItems.push(unwrapped);
    }
  }

  if (flatItems.length === 0) {
    return {
      content: '⚠️ Le workflow Case 53 (`Data_integrale`) n’a renvoyé aucune commande exploitable.',
      metadata: { format: 'empty', case53: true },
    };
  }

  const prepared = flatItems.map((rawItem, idx) => ({
    rawItem,
    meta: extractCase52ItemMeta(rawItem, idx),
  }));

  // Keep Data_etape_mission items ordered deterministically by Commande no when present
  const indexedSlots: number[] = [];
  const numberedEntries: Array<(typeof prepared)[number]> = [];
  prepared.forEach((entry, idx) => {
    const isDocEntrant = isPlainRecord(entry.rawItem) && entry.rawItem.source === 'Data_documents_entrants';
    if (!isDocEntrant && entry.meta.commandeNo !== undefined) {
      indexedSlots.push(idx);
      numberedEntries.push(entry);
    }
  });
  if (numberedEntries.length > 1) {
    numberedEntries.sort((a, b) => (a.meta.commandeNo ?? 0) - (b.meta.commandeNo ?? 0));
    indexedSlots.forEach((slotIdx, sortedPos) => {
      prepared[slotIdx] = numberedEntries[sortedPos];
    });
  }

  const sections: Case53SectionPayload[] = prepared.map(({ rawItem, meta }, idx) => {
    const seqNum = idx + 1;
    const rendered = normalizeCase52SubItem(rawItem, endpoint, meta);
    const commandText = extractCase53CommandText(rawItem, rendered.content);
    const nature = isPlainRecord(rawItem) && typeof rawItem.nature === 'string' && rawItem.nature.trim() ? rawItem.nature.trim() : undefined;

    return {
      index: seqNum,
      title: `Command ${seqNum}`,
      etapeName: meta.etapeName,
      commandeNo: meta.commandeNo,
      processus: meta.processus,
      reference: meta.reference,
      norme: meta.norme,
      phase: meta.phase,
      source: meta.source,
      nature,
      commandText,
      content: rendered.content,
      format: rendered.format,
    };
  });

  return {
    content: `__CASE53_ACCORDION__${JSON.stringify({ title: `Commandes générées (${sections.length})`, sections })}`,
    metadata: {
      format: 'case53_accordion',
      totalSections: sections.length,
    },
  };
}

function unwrapN8nEnvelopeForNormalization(raw: unknown, endpoint?: string): unknown {
  let current: unknown = raw;
  const shouldUnwrapParsedValue = (val: unknown): boolean => {
    if (Array.isArray(val)) return val.length > 0;
    if (!isPlainRecord(val)) return false;
    if (getObjectEntryCaseInsensitive(val, 'Data_integrale') !== undefined || 'data' in val || 'Sous-section' in val || 'Etape mission - CIA' in val || 'tables' in val) return true;
    if (isModeleDocumentPayload(val)) return true;
    if (endpoint?.includes('architecture_conception_design') || isCase53Endpoint(endpoint)) return true;
    return Object.keys(val).some((k) => {
      const low = k.toLowerCase();
      return low.includes('etape') || low.includes('programme') || low.includes('cartographie') || isModelisationDesignKey(k);
    });
  };

  const extractEnvelopeStringCandidate = (rec: Record<string, unknown>): string | null => {
    if (typeof rec.output === 'string') return rec.output;
    if (typeof rec.text === 'string') return rec.text;
    if (typeof rec.content === 'string' && /^\uFEFF?\s*(?:```(?:json)?\s*)?[[{]/i.test(rec.content)) return rec.content;
    if (typeof rec.markdown === 'string' && /^\uFEFF?\s*(?:```(?:json)?\s*)?[[{]/i.test(rec.markdown)) return rec.markdown;
    if (typeof rec.body === 'string' && /^\uFEFF?\s*(?:```(?:json)?\s*)?[[{]/i.test(rec.body)) return rec.body;
    if (typeof rec.result === 'string' && /^\uFEFF?\s*(?:```(?:json)?\s*)?[[{]/i.test(rec.result)) return rec.result;
    if (typeof rec.payload === 'string' && /^\uFEFF?\s*(?:```(?:json)?\s*)?[[{]/i.test(rec.payload)) return rec.payload;
    if (typeof rec.response === 'string' && /^\uFEFF?\s*(?:```(?:json)?\s*)?[[{]/i.test(rec.response)) return rec.response;
    if (typeof rec.message === 'string' && /^\uFEFF?\s*(?:```(?:json)?\s*)?[[{]/i.test(rec.message)) return rec.message;
    if (isPlainRecord(rec.message) && typeof rec.message.content === 'string') return rec.message.content;
    return null;
  };

  const tryParseEnvelopeString = (candidate: string): unknown | null => {
    const parsed = parseFlexibleJsonString(candidate);
    if (parsed.ok && shouldUnwrapParsedValue(parsed.value)) {
      return parsed.value;
    }
    const recoveredItems = extractCase52ItemsFromMalformedText(candidate);
    if (recoveredItems) {
      return { Data_integrale: recoveredItems };
    }
    return null;
  };

  for (let pass = 0; pass < 7; pass++) {
    const afterDataOutput = unwrapDataOutputWrapper(current);
    if (afterDataOutput !== current) {
      current = afterDataOutput;
      continue;
    }

    if (typeof current === 'string') {
      const parsed = parseFlexibleJsonString(current);
      if (parsed.ok && (isPlainRecord(parsed.value) || Array.isArray(parsed.value))) {
        current = parsed.value;
        continue;
      }
      const recoveredItems = extractCase52ItemsFromMalformedText(current);
      if (recoveredItems) {
        current = { Data_integrale: recoveredItems };
        continue;
      }
      break;
    }

    if (isPlainRecord(current)) {
      const currentRec = current;
      if ('response' in currentRec && isPlainRecord(currentRec.response) && 'body' in currentRec.response && currentRec.response.body !== undefined) {
        current = currentRec.response.body;
        continue;
      }
      let unwrappedWrapper = false;
      for (const wrapperKey of ['body', 'result', 'payload'] as const) {
        const wrappedVal = currentRec[wrapperKey];
        if ((isPlainRecord(wrappedVal) || Array.isArray(wrappedVal)) && Object.keys(currentRec).length <= 3) {
          current = wrappedVal;
          unwrappedWrapper = true;
          break;
        }
      }
      if (unwrappedWrapper) continue;
      const strCandidate = extractEnvelopeStringCandidate(currentRec);
      if (strCandidate !== null) {
        const unwrappedVal = tryParseEnvelopeString(strCandidate);
        if (unwrappedVal !== null) {
          current = unwrappedVal;
          continue;
        }
      }
      if (typeof currentRec.data === 'string') {
        const parsed = parseFlexibleJsonString(currentRec.data);
        if (parsed.ok && (isPlainRecord(parsed.value) || Array.isArray(parsed.value))) {
          current = { ...currentRec, data: parsed.value };
          continue;
        }
      }
      break;
    }

    if (Array.isArray(current) && current.length > 0) {
      const currentArr: unknown[] = current;
      if (currentArr.length === 1 && isPlainRecord(currentArr[0])) {
        const first = currentArr[0];
        if ('response' in first && isPlainRecord(first.response) && 'body' in first.response && first.response.body !== undefined) {
          current = first.response.body;
          continue;
        }
        let unwrappedFirst = false;
        for (const wrapperKey of ['body', 'result', 'payload'] as const) {
          const wrappedVal = first[wrapperKey];
          if ((isPlainRecord(wrappedVal) || Array.isArray(wrappedVal)) && Object.keys(first).length <= 3) {
            current = wrappedVal;
            unwrappedFirst = true;
            break;
          }
        }
        if (unwrappedFirst) continue;
        const strCandidate = extractEnvelopeStringCandidate(first);
        if (strCandidate !== null) {
          const unwrappedVal = tryParseEnvelopeString(strCandidate);
          if (unwrappedVal !== null) {
            current = unwrappedVal;
            continue;
          }
        }
      }

      let changedAny = false;
      const mapped = currentArr.map((el: unknown) => {
        if (!isPlainRecord(el)) return el;
        const strCandidate = extractEnvelopeStringCandidate(el);
        if (strCandidate !== null) {
          const unwrappedVal = tryParseEnvelopeString(strCandidate);
          if (unwrappedVal !== null) {
            changedAny = true;
            return unwrappedVal;
          }
        }
        if (typeof el.data === 'string') {
          const parsed = parseFlexibleJsonString(el.data);
          if (parsed.ok && (isPlainRecord(parsed.value) || Array.isArray(parsed.value))) {
            changedAny = true;
            return { ...el, data: parsed.value };
          }
        }
        return el;
      });
      if (changedAny) {
        current = mapped;
        continue;
      }
    }

    break;
  }

  return current;
}

function tryForceNormalizeCase52Text(rawText: string, endpoint?: string): { content: string; metadata: Record<string, unknown> } | null {
  if (!rawText || !/"Data_integrale"\s*:|Etape\s+mission\s*-/i.test(rawText)) {
    return null;
  }

  const parsed = parseFlexibleJsonString(rawText);
  if (parsed.ok) {
    const unwrapped = unwrapN8nEnvelopeForNormalization(parsed.value, endpoint);
    const items = extractCase52Items(unwrapped);
    if (items) {
      return isCase53Endpoint(endpoint) ? normalizeCase53Response(items, endpoint) : normalizeCase52Response(items, endpoint);
    }
    if (endpoint?.includes('architecture_conception_design') || isCase53Endpoint(endpoint)) {
      const arr = Array.isArray(unwrapped) ? unwrapped : [unwrapped];
      if (arr.length > 0) {
        return isCase53Endpoint(endpoint) ? normalizeCase53Response(arr, endpoint) : normalizeCase52Response(arr, endpoint);
      }
    }
  }

  const recoveredItems = extractCase52ItemsFromMalformedText(rawText);
  if (recoveredItems) {
    return isCase53Endpoint(endpoint) ? normalizeCase53Response(recoveredItems, endpoint) : normalizeCase52Response(recoveredItems, endpoint);
  }

  return null;
}

export function sanitizeRawN8nJsonForMetadata(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  try {
    const serialized = JSON.stringify(raw);
    if (!serialized) return undefined;
    if (serialized.length <= 260_000) {
      return JSON.parse(serialized) as unknown;
    }
    if (Array.isArray(raw)) {
      return {
        _truncated: true,
        totalItems: raw.length,
        items: JSON.parse(JSON.stringify(raw.slice(0, 100))) as unknown[],
      };
    }
    if (typeof raw === 'object') {
      return {
        _truncated: true,
        preview: serialized.slice(0, 120_000),
      };
    }
    return String(raw).slice(0, 120_000);
  } catch {
    return undefined;
  }
}

export function normalizeN8nResponse(rawResult: unknown, endpoint?: string): { content: string; metadata: Record<string, unknown> } {
  const normalized = normalizeN8nResponseInternal(rawResult, endpoint, true);
  const rawN8nJson = sanitizeRawN8nJsonForMetadata(rawResult);
  return {
    content: normalized.content,
    metadata: rawN8nJson !== undefined ? { ...normalized.metadata, rawN8nJson } : normalized.metadata,
  };
}

function normalizeN8nResponseInternal(rawResult: unknown, endpoint: string | undefined, allowCase52: boolean): { content: string; metadata: Record<string, unknown> } {
  if (!rawResult) {
    return { content: '❌ Réponse vide du workflow n8n.', metadata: { format: 'error' } };
  }

  let result: unknown = unwrapN8nEnvelopeForNormalization(rawResult, endpoint);

  if (allowCase52 && isCase53Endpoint(endpoint)) {
    const case53Items = extractCase52Items(result);
    if (case53Items) {
      return normalizeCase53Response(case53Items, endpoint);
    }
    const itemsArr = Array.isArray(result) ? result : [result];
    return normalizeCase53Response(itemsArr, endpoint);
  }

  if (allowCase52) {
    // CASE 52: Response encapsulated in Data_integrale (or multi-step array on architecture_conception_design)
    const case52Items = extractCase52Items(result);
    if (case52Items) {
      return normalizeCase52Response(case52Items, endpoint);
    }
    if (endpoint?.includes('architecture_conception_design') && Array.isArray(result) && result.length > 0 && typeof result[0] === 'object' && result[0] !== null && !('Sous-section' in (result[0] as Record<string, unknown>)) && !('markdown' in (result[0] as Record<string, unknown>))) {
      return normalizeCase52Response(result, endpoint);
    }
  }

  // FORMAT DIRECT [Modele document]: Objet ou tableau [Modele document] hors Data_integrale
  const singleModeleCandidate = Array.isArray(result) && result.length === 1 ? result[0] : !Array.isArray(result) ? result : null;
  if (singleModeleCandidate && isModeleDocumentPayload(singleModeleCandidate)) {
    const meta = extractCase52ItemMeta(singleModeleCandidate, 0);
    const converted = convertModeleDocumentJsonToDocTemplate(singleModeleCandidate, meta);
    if (converted) {
      return {
        content: converted.content,
        metadata: { format: converted.format },
      };
    }
  }

  // 0. EXTRACTION PRÉALABLE: response.body[0].data
  if (result && typeof result === 'object' && !Array.isArray(result) && 'response' in result) {
    const resp = (result as Record<string, unknown>).response;
    if (resp && typeof resp === 'object' && 'body' in resp && Array.isArray((resp as Record<string, unknown>).body)) {
      const bodyArr = (resp as Record<string, unknown>).body as unknown[];
      if (bodyArr.length > 0 && bodyArr[0] && typeof bodyArr[0] === 'object' && 'data' in bodyArr[0]) {
        result = [{ data: (bodyArr[0] as Record<string, unknown>).data }];
      }
    }
  }

  // FORMAT CASE 49 & FORMAT 9: Array with "output" containing JSON inside markdown fence
  if (Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object' && 'output' in result[0]) {
    const outputContent = (result[0] as Record<string, unknown>).output;
    if (typeof outputContent === 'string' && (outputContent.includes('```json') || outputContent.trim().startsWith('`json'))) {
      try {
        const cleanedOutput = stripMarkdownJsonFence(outputContent);
        const parsedData = JSON.parse(cleanedOutput) as unknown;

        if (allowCase52) {
          const nestedCase52 = extractCase52Items(parsedData);
          if (nestedCase52) {
            return normalizeCase52Response(nestedCase52, endpoint);
          }
        }

        const maybeFirst = Array.isArray(parsedData) ? parsedData[0] : parsedData;
        if (maybeFirst && typeof maybeFirst === 'object' && 'Sous-section' in maybeFirst) {
          const dataArray = Array.isArray(parsedData) ? parsedData : [parsedData];
          const firstSection = String((dataArray[0] as Record<string, unknown>)['Sous-section'] || '');
          const isMethodoAudit = Boolean(endpoint?.includes('methodo_audit')) || firstSection.toLowerCase().includes('étape') || firstSection.toLowerCase().includes('etape') || firstSection.toLowerCase().includes('rôle');
          return {
            content: isMethodoAudit ? `__CIA_METHODO_ACCORDION__${JSON.stringify(dataArray)}` : `__CIA_ACCORDION__${JSON.stringify(dataArray)}`,
            metadata: {
              format: isMethodoAudit ? 'cia_methodo_accordion' : 'cia_accordion',
              totalSections: dataArray.length,
              extractedFromMarkdown: true,
            },
          };
        }

        result = [{ data: parsedData }];
      } catch (parseError) {
        const errMsg = parseError instanceof Error ? parseError.message : String(parseError);
        return {
          content: `**Erreur de parsing JSON**\n\nLe serveur a retourné des données mais le format JSON est invalide.\n\n**Détails de l'erreur:**\n${errMsg}\n\n**Contenu brut (premiers 500 caractères):**\n\`\`\`\n${outputContent.substring(0, 500)}\n\`\`\``,
          metadata: { error: 'JSON parse error', format: 'case49_output_markdown_error' },
        };
      }
    }
  }

  // FORMAT NEW: Response containing "markdown" key (array or object)
  if (Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object' && 'markdown' in result[0]) {
    const firstItem = result[0] as Record<string, unknown>;
    const rawMd = String(firstItem.markdown ?? '');
    if (allowCase52) {
      const forcedCase52 = tryForceNormalizeCase52Text(rawMd, endpoint);
      if (forcedCase52) return forcedCase52;
    }
    const isPt = claraPapierTravailService.detectPapierTravail(rawMd);
    return {
      content: isPt ? claraPapierTravailService.processMarkdownPapierTravail(rawMd) : rawMd,
      metadata: {
        format: isPt ? 'papier_travail_markdown' : 'markdown_response',
        tables_found: firstItem.tableCount ?? 0,
        totalItems: result.length,
      },
    };
  }
  if (result && typeof result === 'object' && !Array.isArray(result) && 'markdown' in result) {
    const obj = result as Record<string, unknown>;
    const rawMd = String(obj.markdown ?? '');
    if (allowCase52) {
      const forcedCase52 = tryForceNormalizeCase52Text(rawMd, endpoint);
      if (forcedCase52) return forcedCase52;
    }
    const isPt = claraPapierTravailService.detectPapierTravail(rawMd);
    return {
      content: isPt ? claraPapierTravailService.processMarkdownPapierTravail(rawMd) : rawMd,
      metadata: {
        format: isPt ? 'papier_travail_markdown' : 'markdown_response',
        tables_found: obj.tableCount ?? 0,
      },
    };
  }

  // FORMAT 7 (METHODO REVISION): Wrapped in [CADRAGE PEDAGOGIQUE] / CADRAGE / PEDAGOGIQUE
  if (Array.isArray(result) && result.length > 0) {
    for (const item of result) {
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        const sectionKey = Object.keys(record).find((key) => key.includes('[CADRAGE PEDAGOGIQUE]') || key.includes('CADRAGE') || key.includes('PEDAGOGIQUE'));
        if (sectionKey && Array.isArray(record[sectionKey])) {
          const sectionData = record[sectionKey] as unknown[];
          if (sectionData.length > 0 && sectionData[0] && typeof sectionData[0] === 'object' && 'Sous-section' in sectionData[0] && 'Sub-items' in sectionData[0]) {
            return {
              content: `__METHODO_REVISION_ACCORDION__${JSON.stringify(sectionData)}`,
              metadata: { format: 'methodo_revision_accordion', totalSections: sectionData.length, wrapped: true },
            };
          }
        }
      }
    }
  }

  // FORMAT 7 (METHODO REVISION): Direct structure with Sous-section / Sub-items matching methodo_revision patterns
  if (Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object' && 'Sous-section' in result[0] && 'Sub-items' in result[0]) {
    const firstSection = String((result[0] as Record<string, unknown>)['Sous-section'] || '');
    const isMethodoRevision = Boolean(endpoint?.includes('methodo_revision')) || firstSection.includes('AA') || firstSection.includes('Rapprochements') || firstSection.includes('Cadrage') || firstSection.toLowerCase().includes('audit') || firstSection.toLowerCase().includes('contrôle');
    if (isMethodoRevision && !endpoint?.includes('methodo_audit') && !endpoint?.includes('cia_cours')) {
      return {
        content: `__METHODO_REVISION_ACCORDION__${JSON.stringify(result)}`,
        metadata: { format: 'methodo_revision_accordion', totalSections: result.length },
      };
    }
  }

  // FORMAT 6 (CIA QCM): error + raw markdown JSON or direct "Etape mission - CIA"
  if (Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object' && 'error' in result[0] && 'raw' in result[0]) {
    const firstItem = result[0] as Record<string, unknown>;
    const rawContent = String(firstItem.raw || '');
    const jsonMatch = rawContent.match(/```json\s*([\s\S]*?)\s*```/);
    if (jsonMatch && jsonMatch[1]) {
      try {
        const parsedData = JSON.parse(jsonMatch[1].trim()) as unknown;
        if (parsedData && typeof parsedData === 'object' && 'Etape mission - CIA' in parsedData) {
          const dataArray = Array.isArray(parsedData) ? parsedData : [parsedData];
          const etapeMission = (dataArray[0] as Record<string, unknown>)['Etape mission - CIA'];
          return {
            content: `__CIA_QCM_ACCORDION__${JSON.stringify(dataArray)}`,
            metadata: {
              format: 'cia_qcm_accordion',
              qcmGroupsCount: Array.isArray(etapeMission) ? etapeMission.length : 0,
              totalQuestions: countQcmQuestions(etapeMission),
              extractedFromMarkdown: true,
            },
          };
        }
        if (parsedData && typeof parsedData === 'object' && 'Sous-section' in parsedData) {
          const dataArray = Array.isArray(parsedData) ? parsedData : [parsedData];
          const firstSection = String((dataArray[0] as Record<string, unknown>)['Sous-section'] || '');
          const isMethodoAudit = firstItem.endpoint === 'methodo_audit' || Boolean(endpoint?.includes('methodo_audit')) || firstSection.toLowerCase().includes('étape');
          return {
            content: isMethodoAudit ? `__CIA_METHODO_ACCORDION__${JSON.stringify(dataArray)}` : `__CIA_ACCORDION__${JSON.stringify(dataArray)}`,
            metadata: {
              format: isMethodoAudit ? 'cia_methodo_accordion' : 'cia_accordion',
              totalSections: dataArray.length,
              extractedFromMarkdown: true,
            },
          };
        }
      } catch (e) {
        console.error('[Normalizer] Failed extracting JSON from error/raw:', e);
      }
    }
  }

  if (Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object' && 'Etape mission - CIA' in result[0]) {
    const etapeMission = (result[0] as Record<string, unknown>)['Etape mission - CIA'];
    return {
      content: `__CIA_QCM_ACCORDION__${JSON.stringify(result)}`,
      metadata: {
        format: 'cia_qcm_accordion',
        qcmGroupsCount: Array.isArray(etapeMission) ? etapeMission.length : 0,
        totalQuestions: countQcmQuestions(etapeMission),
      },
    };
  }

  // FORMAT 7 (GUIDE DES COMMANDES): Array with data containing Sous-section / Sub-items
  if (Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object' && 'data' in result[0]) {
    const dataField = (result[0] as Record<string, unknown>).data;
    if (Array.isArray(dataField) && dataField.length > 0 && dataField[0] && typeof dataField[0] === 'object' && 'Sous-section' in dataField[0] && 'Sub-items' in dataField[0]) {
      return {
        content: `__GUIDE_COMMANDES_ACCORDION__${JSON.stringify(result)}`,
        metadata: { format: 'guide_commandes_accordion', totalSections: dataField.length },
      };
    }
  }

  // FORMAT 8 (HEATMAP RISQUE): Array with data containing "Etape mission - Cartographie"
  if (Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object' && 'data' in result[0]) {
    const dataContent = (result[0] as Record<string, unknown>).data;
    if (dataContent && typeof dataContent === 'object' && !Array.isArray(dataContent)) {
      const dataObj = dataContent as Record<string, unknown>;
      const cartographieKey = Object.keys(dataObj).find((key) => key.toLowerCase().includes('etape') && key.toLowerCase().includes('cartographie'));
      if (cartographieKey && Array.isArray(dataObj[cartographieKey])) {
        const tables = dataObj[cartographieKey] as unknown[];
        if (tables.length >= 2 && tables[0] && typeof tables[0] === 'object' && tables[1] && typeof tables[1] === 'object') {
          const t1 = tables[0] as Record<string, unknown>;
          const t2 = tables[1] as Record<string, unknown>;
          const k1 = Object.keys(t1)[0];
          const k2 = Object.keys(t2)[0];
          if (k1 && k2 && typeof t1[k1] === 'object' && !Array.isArray(t1[k1]) && Array.isArray(t2[k2])) {
            return {
              content: `__HEATMAP_RISQUE_ACCORDION__${JSON.stringify(result)}`,
              metadata: {
                format: 'heatmap_risque_accordion',
                totalRisques: (t2[k2] as unknown[]).length,
                cartographieKey,
              },
            };
          }
        }
      }
    }
  }

  // FORMAT 5 (CIA COURS & METHODO AUDIT): Direct structure with "Sous-section" / "Sub-items"
  if (Array.isArray(result) && result.length > 0 && result[0] && typeof result[0] === 'object' && 'Sous-section' in result[0] && 'Sub-items' in result[0]) {
    const firstSection = String((result[0] as Record<string, unknown>)['Sous-section'] || '');
    const isMethodoAudit = Boolean(endpoint?.includes('methodo_audit')) || firstSection.toLowerCase().includes('étape') || firstSection.toLowerCase().includes('etape');
    return {
      content: isMethodoAudit ? `__CIA_METHODO_ACCORDION__${JSON.stringify(result)}` : `__CIA_ACCORDION__${JSON.stringify(result)}`,
      metadata: {
        format: isMethodoAudit ? 'cia_methodo_accordion' : 'cia_accordion',
        totalSections: result.length,
      },
    };
  }

  // FORMAT 4A: Direct object with "data" property
  if (result && typeof result === 'object' && !Array.isArray(result) && 'data' in result) {
    const dataContent = (result as Record<string, unknown>).data;
    if (dataContent && typeof dataContent === 'object' && !Array.isArray(dataContent)) {
      const md = convertStructuredDataToMarkdown(dataContent as Record<string, unknown>);
      return {
        content: md,
        metadata: { format: 'programme_travail_data_object', contentLength: md.length },
      };
    }
  }

  // FORMAT 4B & FORMAT 1: Array responses
  if (Array.isArray(result) && result.length > 0) {
    const firstItem = result[0] as Record<string, unknown>;
    if (firstItem && typeof firstItem === 'object' && 'data' in firstItem && firstItem.data && typeof firstItem.data === 'object') {
      const md = convertStructuredDataToMarkdown(firstItem.data as Record<string, unknown>);
      return {
        content: md,
        metadata: { format: 'programme_travail_data_array', totalItems: result.length, contentLength: md.length },
      };
    }

    if (firstItem && typeof firstItem === 'object' && 'output' in firstItem) {
      const rawOutput = String(firstItem.output ?? '');
      if (allowCase52) {
        const forcedCase52 = tryForceNormalizeCase52Text(rawOutput, endpoint);
        if (forcedCase52) return forcedCase52;
      }
      const isPt = claraPapierTravailService.detectPapierTravail(rawOutput);
      return {
        content: isPt ? claraPapierTravailService.processMarkdownPapierTravail(rawOutput) : rawOutput,
        metadata: { format: isPt ? 'papier_travail_markdown' : 'array_output', totalItems: result.length },
      };
    }
  }

  // FORMAT 2 & FORMAT 3 & Provider Bridge
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const obj = result as Record<string, unknown>;
    if (Array.isArray(obj.tables)) {
      const joined = obj.tables
        .map((t) => (t && typeof t === 'object' ? String((t as Record<string, unknown>).markdown ?? '') : ''))
        .filter((s) => s.trim() !== '')
        .join('\n\n---\n\n');
      const isPt = claraPapierTravailService.detectPapierTravail(joined);
      return {
        content: isPt ? claraPapierTravailService.processMarkdownPapierTravail(joined) : joined,
        metadata: { format: isPt ? 'papier_travail_markdown' : 'tables_array', tablesFound: obj.tables.length },
      };
    }

    if (typeof obj.output === 'string') {
      if (allowCase52) {
        const forcedCase52 = tryForceNormalizeCase52Text(obj.output, endpoint);
        if (forcedCase52) return forcedCase52;
      }
      const isPt = claraPapierTravailService.detectPapierTravail(obj.output);
      return {
        content: isPt ? claraPapierTravailService.processMarkdownPapierTravail(obj.output) : obj.output,
        metadata: { format: isPt ? 'papier_travail_markdown' : 'direct_output' },
      };
    }

    if (obj.message && typeof obj.message === 'object' && typeof (obj.message as Record<string, unknown>).content === 'string') {
      const msgContent = (obj.message as Record<string, unknown>).content as string;
      if (allowCase52) {
        const forcedCase52 = tryForceNormalizeCase52Text(msgContent, endpoint);
        if (forcedCase52) return forcedCase52;
      }
      const isPt = claraPapierTravailService.detectPapierTravail(msgContent);
      return {
        content: isPt ? claraPapierTravailService.processMarkdownPapierTravail(msgContent) : msgContent,
        metadata: { format: isPt ? 'papier_travail_markdown' : 'provider_bridge' },
      };
    }

    if (claraPapierTravailService.detectPapierTravail(obj)) {
      const md = claraPapierTravailService.convertJsonPapierTravailToMarkdown(obj);
      return { content: md, metadata: { format: 'papier_travail_json_object', contentLength: md.length } };
    }

    if (
      Object.keys(obj).some((k) => {
        const lower = k.toLowerCase();
        return lower.includes('etape') || lower.includes('programme') || isModelisationDesignKey(k);
      })
    ) {
      const md = convertStructuredDataToMarkdown(obj);
      return { content: md, metadata: { format: 'modelisation_design_direct_object', contentLength: md.length } };
    }
  }

  if (Array.isArray(result) && result.length > 0 && claraPapierTravailService.detectPapierTravail(result)) {
    const md = claraPapierTravailService.convertJsonPapierTravailToMarkdown(result);
    if (md.trim() !== '') {
      return { content: md, metadata: { format: 'papier_travail_json_array', contentLength: md.length } };
    }
  }

  if (Array.isArray(result) && result.length > 0 && result.some((item) => item && typeof item === 'object' && Object.keys(item as Record<string, unknown>).some((k) => isModelisationDesignKey(k)))) {
    const md = convertStructuredDataToMarkdown({ 'Etape mission - Programme': result });
    return { content: md, metadata: { format: 'modelisation_design_direct_array', contentLength: md.length } };
  }

  if (allowCase52) {
    const serialized = typeof result === 'string' ? result : JSON.stringify(result);
    const forcedCase52 = tryForceNormalizeCase52Text(serialized, endpoint);
    if (forcedCase52) return forcedCase52;
  }

  return {
    content: `\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\``,
    metadata: { format: 'unknown_fallback' },
  };
}

function buildDataAnalystLocalResponse(userMsg: string): { content: string; metadata: Record<string, unknown> } {
  let method = 'random';
  let methodLabel = 'Aléatoire simple';
  let emoji = '🎲';

  if (userMsg.includes('Systématique') || userMsg.includes('systématique')) {
    method = 'systematic';
    methodLabel = 'Systématique';
    emoji = '📏';
  } else if (userMsg.includes('Monétaire') || userMsg.includes('monétaire') || userMsg.includes('MUS') || userMsg.includes('mus')) {
    method = 'monetary';
    methodLabel = 'Monétaire (MUS)';
    emoji = '💰';
  } else if (userMsg.includes('Stratifié') || userMsg.includes('stratifié')) {
    method = 'stratified';
    methodLabel = 'Stratifié';
    emoji = '📊';
  } else if (userMsg.includes('Enregistrements fixes') || userMsg.includes('enregistrements fixes') || userMsg.includes('Enregistrement fixe') || userMsg.includes('enregistrement fixe')) {
    method = 'fixed';
    methodLabel = 'Enregistrements fixes';
    emoji = '📌';
  } else if (userMsg.includes('Avec remise') || userMsg.includes('avec remise')) {
    method = 'with_replacement';
    methodLabel = 'Avec remise';
    emoji = '🔄';
  } else if (userMsg.includes('Calculer taille') || userMsg.includes('calculer taille')) {
    method = 'calculate-size';
    methodLabel = 'Calculer taille échantillon';
    emoji = '📐';
  } else if (/détection\s+fraude|detection\s+fraude|analyse\s+fraude/i.test(userMsg)) {
    method = 'fraud';
    methodLabel = 'Détection fraude';
    emoji = '🕵️';
  } else if (/doublons?|duplicates/i.test(userMsg)) {
    method = 'duplicates';
    methodLabel = 'Détection des doublons';
    emoji = '🔍';
  } else if (/trous?\s+de\s+séquence|gaps/i.test(userMsg)) {
    method = 'gaps';
    methodLabel = 'Trous de séquence';
    emoji = '🔢';
  } else if (/benford/i.test(userMsg)) {
    method = 'benford';
    methodLabel = 'Loi de Benford';
    emoji = '📐';
  } else if (/seuil|threshold|fractionnement/i.test(userMsg)) {
    method = 'threshold';
    methodLabel = 'Transactions sous seuil';
    emoji = '🎯';
  } else if (/week-?end|weekend/i.test(userMsg)) {
    method = 'weekend';
    methodLabel = 'Transactions week-end';
    emoji = '📅';
  } else if (/montants?\s+ronds?|round_amounts/i.test(userMsg)) {
    method = 'round_amounts';
    methodLabel = 'Montants ronds';
    emoji = '🔵';
  } else if (/aberrant|outlier/i.test(userMsg)) {
    method = 'outliers';
    methodLabel = 'Valeurs aberrantes (Outliers)';
    emoji = '📈';
  } else if (/variations?|period_changes/i.test(userMsg)) {
    method = 'period_changes';
    methodLabel = 'Variations inter-périodes';
    emoji = '📉';
  }

  const nbLignesMatch = userMsg.match(/\[Nb lignes\]\s*=\s*(\d+)/i) || userMsg.match(/Nb lignes\s*[=:]\s*(\d+)/i);
  const sampleSizeHint = nbLignesMatch ? parseInt(nbLignesMatch[1], 10) : null;

  const colonneCibleMatch = userMsg.match(/\[Colonne cible\]\s*=\s*([^[\n]+)/i) || userMsg.match(/Colonne cible\s*[=:]\s*([^[\n]+)/i);
  const colonneCibleHint = colonneCibleMatch ? colonneCibleMatch[1].trim() : null;

  const intervalMatch = userMsg.match(/\[Intervalle\]\s*=\s*(\d+)/i) || userMsg.match(/Intervalle\s*[=:]\s*(\d+)/i);
  const intervalHint = intervalMatch ? parseInt(intervalMatch[1], 10) : null;

  const fixedMatch = userMsg.match(/\[Enregistrements fixes\]\s*=\s*\[([^\]]+)\]/i) || userMsg.match(/Enregistrements fixes\s*[=:]\s*\[([^\]]+)\]/i);
  const fixedRecordsHint = fixedMatch
    ? fixedMatch[1]
        .split(',')
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => !Number.isNaN(n))
    : null;

  let paramsText = '';
  if (method === 'systematic' && intervalHint) {
    paramsText += ` · Intervalle: ${intervalHint}`;
  }
  if (sampleSizeHint) {
    paramsText += ` · ${sampleSizeHint} lignes`;
  }
  if (colonneCibleHint) {
    paramsText += ` · Colonne: ${colonneCibleHint}`;
  }
  if (method === 'fixed' && fixedRecordsHint) {
    paramsText += ` · Indices: [${fixedRecordsHint.join(', ')}]`;
  }

  const content = `| Data analyst |\n|--------------|\n| ${emoji} ${methodLabel}${paramsText} · 📂 Sélectionnez votre fichier Excel... |`;
  return {
    content,
    metadata: {
      format: 'local_data_analyst',
      caseName: 'Case 50',
      routeKey: 'data_analyst_aleatoire_simple',
      method,
      sampleSize: sampleSizeHint,
      interval: intervalHint,
      fixedRecords: fixedRecordsHint,
      monetaryColumn: colonneCibleHint,
    },
  };
}

function detectSoftwareFromMessage(userMessage: string, softwareIdHint?: string): string | null {
  const msg = userMessage;

  if (/template_table_|guide méthodologique|bonnes pratiques|biblioth/i.test(msg)) {
    return 'bibliotheque';
  }
  if (/data\s*analyst/i.test(msg)) {
    return 'e-data-analyst';
  }
  if (/etat\s*fin|liasse\s*syst|liasse\s*association/i.test(msg)) {
    return 'e-syscohada-revise';
  }
  if (/cours\s*cia|question\s*qcm|\bcia\b/i.test(msg)) {
    if (/partie\s*2|part\s*2/i.test(msg)) return 'e-cia-exam-part2';
    if (/partie\s*3|part\s*3/i.test(msg)) return 'e-cia-exam-part3';
    return 'e-cia-exam-part1';
  }
  if (/\[logiciel\]\s*[:=]\s*e-audit plan|plan_audit|e-audit plan/i.test(msg)) {
    return 'e-audit-plan';
  }
  if (/programme_controle_comptes|leadsheet|revue analytique|\/feuille couverture|recos revision|recos contrôle interne|rapport de synthèse cac|règles et méthodes comptables|evaluation des risques|methodo revision/i.test(msg)) {
    return 'e-revision';
  }
  if (/heatmap|cartographie/i.test(msg)) {
    if (softwareIdHint === 'e-audit-pro' || softwareIdHint === 'e-controle' || softwareIdHint === 'e-cartographie') {
      return softwareIdHint;
    }
    if (/\[risques critiques\]/i.test(msg)) return 'e-controle';
    if (/\[cycle\]\s*=/i.test(msg) && !/\[etape précédente\]/i.test(msg)) return 'e-cartographie';
    return 'e-audit-pro';
  }

  if (softwareIdHint && SAAS_SOFTWARES.some((s) => s.id === softwareIdHint)) {
    return softwareIdHint;
  }

  if (/programme de travail|\/frap|table_template|table synthese|table rapport|table suivi_recos|methodo audit|collecte documentaire|questionnaire prise de connaissance|référentiel|couverture|etape de mission|command|\//i.test(msg)) {
    return 'e-audit-pro';
  }

  return null;
}

function getStatusFrenchLabel(status: ClientStatus): string {
  switch (status) {
    case 'autorise':
      return 'Autorisé';
    case 'bloque':
      return 'Bloqué';
    case 'suspendu':
      return 'Suspendu';
    case 'en_attente':
      return 'En attente de validation';
  }
}

function checkClientSubscriptionBeforeN8n(user: StoredUser, userMessage: string, softwareIdHint?: string): { allowed: boolean; tableResponse?: { content: string; metadata: Record<string, unknown> } } {
  if (user.role === 'admin') {
    return { allowed: true };
  }

  const status = getUserStatus(user);
  if (status !== 'autorise') {
    return {
      allowed: false,
      tableResponse: {
        content: `| Abonnement |\n|------------|\n| Accès bloqué (${getStatusFrenchLabel(status)}). Veuillez activer un abonnement ou contacter l'administrateur E-audit. |`,
        metadata: { format: 'subscription_blocked', status },
      },
    };
  }

  if (/\[Workflow client\]|\[Modelisation client\]|\[Nature de \[Etape de mission\]\]\s*[:=]\s*Workflow client/i.test(userMessage)) {
    return { allowed: true };
  }

  const detectedSoftwareId = detectSoftwareFromMessage(userMessage, softwareIdHint);
  if (!detectedSoftwareId) {
    const hasAnyActiveSub = SAAS_SOFTWARES.some((sw) => evaluateSoftwareSecurity(user, sw.id).isActive);
    if (hasAnyActiveSub) {
      return { allowed: true };
    }
    return {
      allowed: false,
      tableResponse: {
        content: '| Abonnement |\n|------------|\n| Aucun abonnement actif trouvé. Veuillez activer un abonnement et renseigner une clé API conforme pour continuer. |',
        metadata: { format: 'subscription_required' },
      },
    };
  }

  const sec = evaluateSoftwareSecurity(user, detectedSoftwareId);
  if (sec.isActive) {
    return { allowed: true };
  }

  const reason = !sec.hasSubscription ? `Aucun abonnement actif trouvé pour ${sec.softwareName}.` : !sec.apiKeyConform ? `Clé API manquante ou non conforme pour ${sec.softwareName}.` : `La période de validité de l'abonnement pour ${sec.softwareName} a expiré ou n'est pas valide.`;

  return {
    allowed: false,
    tableResponse: {
      content: `| Abonnement |\n|------------|\n| ${reason} Veuillez activer un abonnement et renseigner une clé API conforme pour continuer. |`,
      metadata: {
        format: 'subscription_required',
        softwareId: detectedSoftwareId,
        softwareName: sec.softwareName,
        apiKeyConform: sec.apiKeyConform,
        periodValid: sec.periodValid,
      },
    },
  };
}

async function executeWorkflow(user: StoredUser, userMessage: string, workflowType: WorkflowType, attachments?: unknown[], softwareIdHint?: string, callbackContext?: { jobId: string; publicBaseUrl?: string; trackingBaseUrl?: string; customBaseUrl?: string }): Promise<{ content: string; metadata: Record<string, unknown> }> {
  // Checker abonnement / clé API dans claraApiService avant d'envoyer vers n8n
  const subCheck = checkClientSubscriptionBeforeN8n(user, userMessage, softwareIdHint);
  if (!subCheck.allowed && subCheck.tableResponse) {
    return subCheck.tableResponse;
  }

  const registerPendingCallback = (endpoint: string, caseName: string, routeKey: string) => {
    if (!callbackContext?.publicBaseUrl || !callbackContext.jobId) {
      return null;
    }
    const token = crypto.randomBytes(32).toString('hex');
    const callbackUrl = `${callbackContext.publicBaseUrl}/api/n8n/callback/${encodeURIComponent(callbackContext.jobId)}`;

    let resolveFn!: (result: { content: string; metadata: Record<string, unknown> }) => void;
    const promise = new Promise<{ content: string; metadata: Record<string, unknown> }>((resolve) => {
      resolveFn = resolve;
    });

    const timeoutHandle = setTimeout(() => {
      const active = pendingN8nCallbacks.get(callbackContext.jobId);
      if (!active) return;
      pendingN8nCallbacks.delete(callbackContext.jobId);
      const label = formatDurationMinutes(N8N_TIMEOUT_MS);
      resolveFn({
        content: `⏱️ **Timeout n8n (${label})** : Le workflow (\`${endpoint}\`) n'a pas transmis sa réponse asynchrone dans le délai configuré (${label}).`,
        metadata: { format: 'error', endpoint, caseName, routeKey, error: `Async callback timeout after ${N8N_TIMEOUT_MS}ms` },
      });
    }, N8N_TIMEOUT_MS);

    pendingN8nCallbacks.set(callbackContext.jobId, {
      jobId: callbackContext.jobId,
      token,
      endpoint,
      caseName,
      routeKey,
      timeoutHandle,
      resolve: resolveFn,
    });

    const cleanup = () => {
      const existing = pendingN8nCallbacks.get(callbackContext.jobId);
      if (existing) {
        clearTimeout(existing.timeoutHandle);
        pendingN8nCallbacks.delete(callbackContext.jobId);
      }
    };

    return { callbackUrl, token, jobId: callbackContext.jobId, promise, cleanup };
  };

  const waitForAsyncN8nCompletion = async (endpoint: string, caseName: string, routeKey: string, pendingCb: ReturnType<typeof registerPendingCallback>, ackData: unknown, jobId: string): Promise<{ content: string; metadata: Record<string, unknown> }> => {
    const ackObj = ackData && typeof ackData === 'object' && !Array.isArray(ackData) ? (ackData as Record<string, unknown>) : {};
    const statusUrl = typeof ackObj.statusUrl === 'string' && /^https?:\/\//i.test(ackObj.statusUrl) ? ackObj.statusUrl : endpoint;
    const pollEnabled = Boolean(jobId) && (ackObj.supportsPoll === true || !pendingCb);

    if (!pollEnabled && pendingCb) {
      console.log(`📡 Callback asynchrone armé pour ${pendingCb.jobId} -> ${pendingCb.callbackUrl}`);
      return await pendingCb.promise;
    }

    let cancelled = false;
    const pollPromise = (async (): Promise<{ content: string; metadata: Record<string, unknown> }> => {
      const deadline = Date.now() + N8N_TIMEOUT_MS;
      const pollIntervalMs = 3000;

      while (!cancelled && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
        if (cancelled) break;

        try {
          const pollController = new AbortController();
          const pollTimer = setTimeout(() => pollController.abort(), 15_000);
          const pollResp = await fetch(statusUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ __eauditPollJobId: jobId }),
            signal: pollController.signal,
          });
          clearTimeout(pollTimer);

          if (!pollResp.ok) {
            continue;
          }

          const rawPollText = await pollResp.text();
          if (!rawPollText.trim()) {
            continue;
          }

          const flexiblePoll = parseFlexibleJsonString(rawPollText);
          let pollJson: unknown;
          if (flexiblePoll.ok) {
            pollJson = flexiblePoll.value;
          } else {
            try {
              pollJson = JSON.parse(rawPollText) as unknown;
            } catch {
              continue;
            }
          }
          const firstItem = Array.isArray(pollJson) ? (pollJson[0] as Record<string, unknown> | undefined) : (pollJson as Record<string, unknown> | undefined);
          if (!firstItem || typeof firstItem !== 'object') {
            continue;
          }

          const pollStatus = typeof firstItem.status === 'string' ? firstItem.status.toLowerCase() : '';
          if (pollStatus === 'completed' || pollStatus === 'done' || pollStatus === 'success') {
            const payload = firstItem.data !== undefined ? firstItem.data : firstItem.result !== undefined ? firstItem.result : firstItem;
            const normalized = normalizeN8nResponse(payload, endpoint);
            console.log(`✅ Résultat asynchrone récupéré par polling pour ${jobId} (${caseName} -> ${endpoint})`);
            return {
              content: normalized.content,
              metadata: { ...normalized.metadata, endpoint, caseName, routeKey, deliveryMode: 'async_poll' },
            };
          }
          if (pollStatus === 'error' || pollStatus === 'failed') {
            return {
              content: `⚠️ **Erreur workflow n8n**: ${String(firstItem.error || firstItem.message || 'Erreur inconnue')}`,
              metadata: { format: 'error', endpoint, caseName, routeKey, deliveryMode: 'async_poll', error: String(firstItem.error || 'Workflow error') },
            };
          }
        } catch {
          // Ignorer les erreurs réseau transitoires lors du polling
        }
      }

      const label = formatDurationMinutes(N8N_TIMEOUT_MS);
      return {
        content: `⏱️ **Timeout n8n (${label})** : Le workflow (\`${endpoint}\`) n'a pas terminé dans le délai configuré (${label}).`,
        metadata: { format: 'error', endpoint, caseName, routeKey, error: `Async poll timeout after ${N8N_TIMEOUT_MS}ms` },
      };
    })();

    if (pendingCb) {
      console.log(`📡 Mode hybride Callback + Polling armé pour ${jobId} (${endpoint})`);
      try {
        return await Promise.race([pendingCb.promise, pollPromise]);
      } finally {
        cancelled = true;
        pendingCb.cleanup();
      }
    }

    console.log(`🔄 Polling asynchrone n8n armé pour ${jobId} -> ${statusUrl}`);
    try {
      return await pollPromise;
    } finally {
      cancelled = true;
    }
  };

  if (workflowType === 'n8n-multi-workflow') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), N8N_TIMEOUT_MS);
    const pendingCb = registerPendingCallback(N8N_MULTI_ENDPOINT, 'Multi-Workflow', 'n8n-multi-workflow');
    const asyncJobId = callbackContext?.jobId || '';

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: '*/*' };
      if (callbackContext?.trackingBaseUrl) {
        headers['X-Eaudit-Base-Url'] = callbackContext.trackingBaseUrl;
      }
      if (asyncJobId) {
        headers['X-Eaudit-Job-Id'] = asyncJobId;
        headers['X-Eaudit-Async-Mode'] = pendingCb ? 'callback+poll' : 'poll';
      }
      if (pendingCb) {
        headers['X-Eaudit-Callback-Url'] = pendingCb.callbackUrl;
        headers['X-Eaudit-Callback-Token'] = pendingCb.token;
      }

      let processedMultiAttachments: ClaraverseProcessedAttachment[] = [];
      if (attachments && attachments.length > 0) {
        processedMultiAttachments = await ensureProcessedAttachments(attachments);
      }
      const multiPayload =
        processedMultiAttachments.length > 0
          ? {
              message: userMessage,
              ...buildN8nDocumentPayload(userMessage, processedMultiAttachments),
              options: { timeout: N8N_TIMEOUT_MS },
            }
          : { message: userMessage, options: { timeout: N8N_TIMEOUT_MS } };

      const response = await fetch(N8N_MULTI_ENDPOINT, {
        method: 'POST',
        headers,
        body: JSON.stringify(multiPayload),
        signal: controller.signal,
      });

      clearTimeout(timer);
      if (!response.ok) {
        pendingCb?.cleanup();
        const text = await response.text();
        throw new Error(`Provider-Bridge HTTP ${response.status}: ${text.slice(0, 300)}`);
      }

      const rawText = await response.text();
      let json: unknown = {};
      if (rawText.trim()) {
        const parsedMulti = parseFlexibleJsonString(rawText);
        if (parsedMulti.ok) {
          json = parsedMulti.value;
        } else {
          try {
            json = JSON.parse(rawText) as unknown;
          } catch {
            json = { output: rawText };
          }
        }
      }
      if ((pendingCb || asyncJobId) && (response.status === 202 || isAsyncN8nAck(json))) {
        return await waitForAsyncN8nCompletion(N8N_MULTI_ENDPOINT, 'Multi-Workflow', 'n8n-multi-workflow', pendingCb, json, asyncJobId);
      }

      pendingCb?.cleanup();
      return normalizeN8nResponse(json, N8N_MULTI_ENDPOINT);
    } catch (error) {
      clearTimeout(timer);
      pendingCb?.cleanup();
      const err = error instanceof Error ? error : new Error(String(error));
      const isTimeout = err.name === 'AbortError';
      const label = formatDurationMinutes(N8N_TIMEOUT_MS);
      return {
        content: isTimeout ? `⏱️ **Timeout Multi-Workflow (${label})**\n\nL'endpoint \`${N8N_MULTI_ENDPOINT}\` n'a pas répondu dans le délai maximal configuré (${label}).` : `⚠️ **Erreur Provider-Bridge Multi-Workflow**\n\nImpossible de joindre l'endpoint \`${N8N_MULTI_ENDPOINT}\`.\n\n- **Détail**: \`${err.message}\``,
        metadata: { format: 'error', error: err.message },
      };
    }
  }

  // Standard 50-case n8n switch-case router
  const hasAttachments = Boolean(attachments && attachments.length > 0);
  const routingInfo = getN8nEndpointWithInfo(userMessage, hasAttachments);
  const { caseName, routeKey } = routingInfo;
  let endpoint = routingInfo.endpoint;
  if (callbackContext?.customBaseUrl && endpoint.startsWith(N8N_BASE_URL)) {
    const customNormalized = normalizeN8nBaseUrl(callbackContext.customBaseUrl);
    endpoint = `${customNormalized}${endpoint.slice(N8N_BASE_URL.length)}`;
  }

  if (endpoint === SENTINEL_DATABASE) {
    return {
      content: `| Database |\n|----------|\n| [Ouvrir le formulaire Database](${N8N_BASE_URL}/database) |`,
      metadata: { format: 'local_database', caseName, routeKey },
    };
  }

  if (endpoint === SENTINEL_NOTIFICATION) {
    return {
      content: '| Notification |\n|--------------|\n| Merci d’exécuter les commandes prévues dans le « Bouton démarrer » ou le Guide utilisateur. Le cas échéant, se référer à l’éditeur de la suite E-audit. |',
      metadata: { format: 'local_notification', caseName, routeKey },
    };
  }

  if (endpoint === SENTINEL_LEAD_BALANCE) {
    return {
      content: '| Lead_balance |\n|-------------|\n| 📂 Sélectionnez votre fichier Excel... |',
      metadata: { format: 'local_lead_balance', caseName, routeKey },
    };
  }

  if (endpoint === SENTINEL_ETAT_FIN) {
    return {
      content: '| Etat_fin |\n|----------|\n| 📂 Sélectionnez votre fichier Balance Excel... |',
      metadata: { format: 'local_etat_fin', caseName, routeKey },
    };
  }

  if (endpoint === SENTINEL_EDITEUR) {
    return {
      content: '| Editeur |\n|----------|\n| editeur |',
      metadata: { format: 'local_editeur', caseName: 'Case 44', routeKey: 'editeur' },
    };
  }

  if (endpoint === SENTINEL_DATA_ANALYST) {
    return buildDataAnalystLocalResponse(userMessage);
  }

  if (endpoint === SENTINEL_TEMPLATE_TABLE) {
    return {
      content: generateTemplateTable(routeKey),
      metadata: { format: 'local_template_table', caseName, routeKey },
    };
  }

  let requestBody: Record<string, unknown>;
  if (attachments && attachments.length > 0) {
    try {
      const processedAttachments = await ensureProcessedAttachments(attachments);
      const n8nDocPayload = buildN8nDocumentPayload(userMessage, processedAttachments);
      requestBody = endpoint.includes('methodo_audit') ? ({ ...n8nDocPayload, output: n8nDocPayload.question } as unknown as Record<string, unknown>) : (n8nDocPayload as unknown as Record<string, unknown>);
    } catch (attError) {
      const errMsg = attError instanceof Error ? attError.message : String(attError);
      return {
        content: `⚠️ **Erreur d'extraction du document joint**\n\n${errMsg}`,
        metadata: { format: 'error', endpoint, caseName, routeKey, error: errMsg },
      };
    }
  } else if (endpoint.includes('methodo_audit')) {
    requestBody = { output: userMessage };
  } else {
    requestBody = { question: userMessage };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), N8N_TIMEOUT_MS);
  const pendingCb = registerPendingCallback(endpoint, caseName, routeKey);
  const asyncJobId = callbackContext?.jobId || '';

  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (callbackContext?.trackingBaseUrl) {
      headers['X-Eaudit-Base-Url'] = callbackContext.trackingBaseUrl;
    }
    if (asyncJobId) {
      headers['X-Eaudit-Job-Id'] = asyncJobId;
      headers['X-Eaudit-Async-Mode'] = pendingCb ? 'callback+poll' : 'poll';
    }
    if (pendingCb) {
      headers['X-Eaudit-Callback-Url'] = pendingCb.callbackUrl;
      headers['X-Eaudit-Callback-Token'] = pendingCb.token;
    } else if (asyncJobId) {
      console.log(`🔄 Callback externe ignoré (hôte non public) → polling pur activé pour ${asyncJobId} (${caseName})`);
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    clearTimeout(timer);
    if (!response.ok) {
      pendingCb?.cleanup();
      const errorText = await response.text();
      if (response.status === 524) {
        const label = formatDurationMinutes(N8N_TIMEOUT_MS);
        return {
          content: `⏱️ **Timeout proxy distant (HTTP 524 — limite Cloudflare de 120 s)**\n\nEndpoint ciblé : \`${endpoint}\`\n\n**Analyse :** Le serveur E-audit autorise jusqu'à **${label}** d'exécution, mais le proxy Cloudflare de l'hébergeur n8n interrompt toute requête HTTP synchrone dépassant **120 secondes**.\n\n**Détail :** \`HTTP 524${errorText ? ` - ${errorText.slice(0, 260)}` : ''}\`\n\n*Solution : importez la version asynchrone (Polling + Callback 202) de ce workflow dans n8n.*`,
          metadata: { format: 'error', endpoint, caseName, routeKey, error: 'HTTP 524 Cloudflare 120s Proxy Read Timeout' },
        };
      }
      throw new Error(`HTTP ${response.status} ${response.statusText}${errorText ? ` - ${errorText.slice(0, 300)}` : ''}`);
    }

    const rawText = await response.text();
    if (!rawText.trim()) {
      if ((pendingCb || asyncJobId) && response.status === 202) {
        return await waitForAsyncN8nCompletion(endpoint, caseName, routeKey, pendingCb, {}, asyncJobId);
      }
      pendingCb?.cleanup();
      return {
        content: `⚠️ Le workflow n8n (\`${endpoint}\`) a renvoyé une réponse vide.`,
        metadata: { format: 'empty', endpoint, caseName, routeKey },
      };
    }

    let parsed: unknown;
    const parsedFlex = parseFlexibleJsonString(rawText);
    if (parsedFlex.ok) {
      parsed = parsedFlex.value;
    } else {
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch {
        parsed = { output: rawText };
      }
    }
    if ((pendingCb || asyncJobId) && (response.status === 202 || isAsyncN8nAck(parsed))) {
      return await waitForAsyncN8nCompletion(endpoint, caseName, routeKey, pendingCb, parsed, asyncJobId);
    }

    pendingCb?.cleanup();
    const normalized = normalizeN8nResponse(parsed, endpoint);
    return {
      content: normalized.content,
      metadata: { ...normalized.metadata, endpoint, caseName, routeKey },
    };
  } catch (error) {
    clearTimeout(timer);
    pendingCb?.cleanup();
    const err = error instanceof Error ? error : new Error(String(error));
    const isTimeout = err.name === 'AbortError';
    const label = formatDurationMinutes(N8N_TIMEOUT_MS);
    return {
      content: isTimeout ? `⏱️ **Timeout n8n (${label})**: Le workflow (\`${endpoint}\`) n'a pas répondu dans le délai imparti (${label}).` : `🌐 **Erreur de connexion n8n**\n\nEndpoint ciblé : \`${endpoint}\`\n\n**Détail :** \`${err.message}\`\n\n*Astuce : vérifiez que le webhook n8n est actif et accessible depuis ce serveur, ou utilisez le menu **Démarrer** pour envoyer une commande structurée.*`,
      metadata: { format: 'error', endpoint, caseName, routeKey, error: err.message },
    };
  }
}

// ---------------------------------------------------------------------------
// Auth Middleware
// ---------------------------------------------------------------------------

function getTokenFromRequest(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  return req.cookies?.eaudit_token as string | undefined;
}

function authenticateMiddleware(req: AuthRequest, res: Response, next: NextFunction): void {
  const token = getTokenFromRequest(req);
  if (!token) {
    res.status(401).json({ success: false, message: 'Authentification requise' });
    return;
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as { id: string; username: string; role: 'admin' | 'user' };
    const userExists = store.users.find((u) => u.id === decoded.id);
    if (!userExists) {
      res.status(401).json({ success: false, message: 'Session invalide' });
      return;
    }
    req.user = { id: userExists.id, username: userExists.username, role: userExists.role };
    next();
  } catch {
    res.status(401).json({ success: false, message: 'Session expirée' });
  }
}

function isHttpsRequest(req: Request): boolean {
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (typeof forwardedProto === 'string') {
    return forwardedProto.split(',')[0].trim() === 'https';
  }
  return req.secure;
}

function setAuthCookie(req: Request, res: Response, user: StoredUser, remember?: boolean): string {
  const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, JWT_SECRET, {
    expiresIn: remember ? '30d' : '24h',
  });
  const secure = isHttpsRequest(req);
  res.cookie('eaudit_token', token, {
    httpOnly: true,
    sameSite: secure ? 'none' : 'lax',
    secure,
    maxAge: (remember ? 30 : 1) * 24 * 60 * 60 * 1000,
  });
  return token;
}

// ---------------------------------------------------------------------------
// Express App Setup
// ---------------------------------------------------------------------------

export function createApiApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.url.startsWith('/.netlify/functions/api')) {
      const stripped = req.url.slice('/.netlify/functions/api'.length) || '/';
      req.url = stripped.startsWith('/api') ? stripped : `/api${stripped.startsWith('/') ? stripped : `/${stripped}`}`;
    }
    next();
  });
  app.use(cors({ origin: true, credentials: true }));
  app.use(express.json({ limit: '25mb' }));
  app.use(cookieParser());

  const authLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { ip: false, xForwardedForHeader: false },
    keyGenerator: (req: Request) => req.ip || (typeof req.headers['x-nf-client-connection-ip'] === 'string' ? req.headers['x-nf-client-connection-ip'] : '') || (typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'].split(',')[0].trim() : '') || 'unknown',
  });

  // Health Check
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'e-audit-web', port: PORT, serverless: IS_SERVERLESS_RUNTIME });
  });

  function requireAdminMiddleware(req: AuthRequest, res: Response, next: NextFunction): void {
    if (!req.user || req.user.role !== 'admin') {
      res.status(403).json({ success: false, message: 'Accès administrateur requis.' });
      return;
    }
    next();
  }

  // ── Auth Routes ────────────────────────────────────────────────────────────
  app.get('/api/auth/user', (req: Request, res: Response) => {
    const token = getTokenFromRequest(req);
    if (!token) {
      res.status(401).json({ success: false });
      return;
    }
    try {
      const decoded = jwt.verify(token, JWT_SECRET) as { id: string };
      const user = store.users.find((u) => u.id === decoded.id);
      if (!user) {
        res.status(401).json({ success: false });
        return;
      }
      res.json({ success: true, user: sanitizeClientUser(user) });
    } catch {
      res.status(401).json({ success: false });
    }
  });

  app.post('/api/auth/register', authLimiter, async (req: Request, res: Response) => {
    const { username, password, nom, prenom, email } = req.body as {
      username?: string;
      password?: string;
      nom?: string;
      prenom?: string;
      email?: string;
    };
    const cleanEmail = (email || '').trim();
    const cleanUser = (username || cleanEmail || '').trim();
    if (!cleanUser || cleanUser.length < 3) {
      res.status(400).json({ success: false, message: "L'identifiant ou email doit contenir au moins 3 caractères." });
      return;
    }
    if (!password || password.length < 6) {
      res.status(400).json({ success: false, message: 'Le mot de passe doit contenir au moins 6 caractères.' });
      return;
    }
    if (store.users.some((u) => u.username.toLowerCase() === cleanUser.toLowerCase() || (cleanEmail && (u.email || '').toLowerCase() === cleanEmail.toLowerCase()))) {
      res.status(409).json({ success: false, message: 'Cet identifiant ou email existe déjà.' });
      return;
    }

    const regMode = getRegistrationMode();
    const initialStatus: ClientStatus = regMode === 'cas2' ? 'en_attente' : 'autorise';

    const newUser: StoredUser = {
      id: `user_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      username: cleanUser,
      nom: (nom || '').trim(),
      prenom: (prenom || '').trim(),
      email: cleanEmail || (cleanUser.includes('@') ? cleanUser : ''),
      passwordHash: bcrypt.hashSync(password, 10),
      role: 'user',
      status: initialStatus,
      subscriptions: [],
      clientApiKeys: {},
      createdAt: Date.now(),
    };
    store.users.push(newUser);
    await saveStoreAsync();
    const token = setAuthCookie(req, res, newUser, true);

    res.status(201).json({
      success: true,
      token,
      user: sanitizeClientUser(newUser),
    });
  });

  app.post('/api/auth/login', authLimiter, (req: Request, res: Response) => {
    const { username, password, remember } = req.body as { username?: string; password?: string; remember?: boolean };
    const cleanUser = (username || '').trim();
    if (!cleanUser || !password) {
      res.status(400).json({ success: false, message: 'Veuillez remplir tous les champs.' });
      return;
    }

    const found = store.users.find((u) => u.username.toLowerCase() === cleanUser.toLowerCase() || ((u.email || '').trim().toLowerCase() === cleanUser.toLowerCase() && cleanUser.includes('@')));
    if (!found || !bcrypt.compareSync(password, found.passwordHash)) {
      res.status(401).json({ success: false, message: 'Identifiants invalides.' });
      return;
    }

    const token = setAuthCookie(req, res, found, remember);
    res.json({
      success: true,
      token,
      user: sanitizeClientUser(found),
    });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const secure = isHttpsRequest(req);
    res.clearCookie('eaudit_token', {
      httpOnly: true,
      sameSite: secure ? 'none' : 'lax',
      secure,
    });
    res.json({ success: true });
  });

  app.post('/api/auth/admin-access', authLimiter, (req: Request, res: Response) => {
    const { password } = req.body as { password?: string };
    if ((password || '').trim() !== ADMIN_PORTAL_PASSCODE) {
      res.status(401).json({ success: false, message: 'Mot de passe administrateur incorrect.' });
      return;
    }

    ensureDefaultAdmin();
    const adminUser = store.users.find((u) => u.username.toUpperCase() === 'OHADA') || store.users.find((u) => u.role === 'admin');
    if (!adminUser) {
      res.status(500).json({ success: false, message: 'Compte administrateur introuvable.' });
      return;
    }

    const token = setAuthCookie(req, res, adminUser, false);
    const adminToken = jwt.sign({ adminPortalUnlocked: true, unlockedBy: adminUser.id }, JWT_SECRET, { expiresIn: '12h' });
    res.json({
      success: true,
      token,
      adminToken,
      user: sanitizeClientUser(adminUser),
    });
  });

  // ── Client Subscriptions & Front-End API Keys ──────────────────────────────
  app.get('/api/client/subscriptions', authenticateMiddleware, (req: AuthRequest, res: Response) => {
    const user = store.users.find((u) => u.id === req.user!.id);
    if (!user) {
      res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
      return;
    }
    res.json({
      success: true,
      softwares: SAAS_SOFTWARES,
      user: sanitizeClientUser(user),
    });
  });

  app.put('/api/client/api-keys', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const user = store.users.find((u) => u.id === req.user!.id);
    if (!user) {
      res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
      return;
    }

    const { softwareId, apiKey, apiKeys } = req.body as {
      softwareId?: string;
      apiKey?: string;
      apiKeys?: Record<string, string>;
    };

    if (!user.clientApiKeys) {
      user.clientApiKeys = {};
    }

    if (apiKeys && typeof apiKeys === 'object') {
      for (const [swId, rawKey] of Object.entries(apiKeys)) {
        if (!SAAS_SOFTWARES.some((s) => s.id === swId)) continue;
        const normalized = normalizeApiKey(rawKey);
        if (normalized && !API_KEY_REGEX.test(normalized)) {
          res.status(400).json({ success: false, message: `Format de clé API invalide pour ${swId}. Format attendu : 4 lettres + "-" + 4 chiffres (ex: ZRAT-3427).` });
          return;
        }
        user.clientApiKeys[swId] = normalized;
      }
    } else if (softwareId) {
      if (!SAAS_SOFTWARES.some((s) => s.id === softwareId)) {
        res.status(400).json({ success: false, message: 'Logiciel inconnu.' });
        return;
      }
      const normalized = normalizeApiKey(apiKey);
      if (normalized && !API_KEY_REGEX.test(normalized)) {
        res.status(400).json({ success: false, message: 'Format de clé API invalide. Format attendu : 4 lettres + "-" + 4 chiffres (ex: ZRAT-3427).' });
        return;
      }
      user.clientApiKeys[softwareId] = normalized;
    }

    await saveStoreAsync();
    res.json({
      success: true,
      softwares: SAAS_SOFTWARES,
      user: sanitizeClientUser(user),
    });
  });

  // ── Client Modeled Workflows (Modélisation client > Workflow client) ───────
  app.get('/api/client/custom-workflows', authenticateMiddleware, (req: AuthRequest, res: Response) => {
    const workflows = store.customWorkflowsByUser?.[req.user!.id];
    res.json({
      success: true,
      workflows: Array.isArray(workflows) ? workflows : [],
    });
  });

  app.put('/api/client/custom-workflows', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const body = (req.body ?? {}) as { workflows?: unknown };
    if (!Array.isArray(body.workflows)) {
      res.status(400).json({ success: false, message: 'Le champ workflows doit être un tableau.' });
      return;
    }

    const sanitized = body.workflows.slice(0, 200);
    if (!store.customWorkflowsByUser) {
      store.customWorkflowsByUser = {};
    }
    store.customWorkflowsByUser[req.user!.id] = sanitized;
    await saveStoreAsync();

    // Persist validated TreeView export snapshot for local Python automation scripts
    if (!IS_SERVERLESS_RUNTIME) {
      try {
        const docDir = path.join(CURRENT_DIRNAME, 'Doc workflow command builder');
        fs.mkdirSync(docDir, { recursive: true });
        fs.writeFileSync(
          path.join(docDir, 'validated_treeview.json'),
          JSON.stringify(
            {
              exportedAt: new Date().toISOString(),
              section: 'Modélisation client',
              subSection: 'Workflow client',
              route: 'Case 52 (/architecture_conception_design)',
              commands: sanitized,
            },
            null,
            2
          ),
          'utf-8'
        );
      } catch (snapshotErr) {
        console.warn('[CustomWorkflows] Snapshot write skipped:', snapshotErr);
      }
    }

    res.json({
      success: true,
      workflows: sanitized,
    });
  });

  const deduplicateServerSequentialWorkflows = (list: unknown[]): unknown[] => {
    const seenIds = new Set<string>();
    return list.map((raw, idx) => {
      if (!raw || typeof raw !== 'object') return raw;
      const obj = raw as Record<string, unknown>;
      const rawId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
      let uniqueId = rawId;
      if (!uniqueId || seenIds.has(uniqueId)) {
        uniqueId = `seq_wf_${Date.now().toString(36)}_${idx + 1}_${Math.random().toString(36).slice(2, 6)}`;
      }
      seenIds.add(uniqueId);
      return uniqueId === rawId ? obj : { ...obj, id: uniqueId };
    });
  };

  // ── Client Sequential Workflows (Workflow builder - séquentiel) ────────────
  app.get('/api/client/sequential-workflows', authenticateMiddleware, (req: AuthRequest, res: Response) => {
    const seq = store.sequentialWorkflowsByUser?.[req.user!.id];
    const clean = Array.isArray(seq) ? deduplicateServerSequentialWorkflows(seq) : [];
    res.json({
      success: true,
      sequentialWorkflows: clean,
    });
  });

  app.put('/api/client/sequential-workflows', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const body = (req.body ?? {}) as { sequentialWorkflows?: unknown };
    if (!Array.isArray(body.sequentialWorkflows)) {
      res.status(400).json({ success: false, message: 'Le champ sequentialWorkflows doit être un tableau.' });
      return;
    }

    const sanitized = deduplicateServerSequentialWorkflows(body.sequentialWorkflows.slice(0, 200));
    if (!store.sequentialWorkflowsByUser) {
      store.sequentialWorkflowsByUser = {};
    }
    store.sequentialWorkflowsByUser[req.user!.id] = sanitized;
    await saveStoreAsync();

    if (!IS_SERVERLESS_RUNTIME) {
      try {
        const docDir = path.join(CURRENT_DIRNAME, 'Doc workflow command builder');
        fs.mkdirSync(docDir, { recursive: true });
        fs.writeFileSync(
          path.join(docDir, 'validated_sequential_workflows.json'),
          JSON.stringify(
            {
              exportedAt: new Date().toISOString(),
              section: 'Modélisation client',
              subSection: 'Workflow séquentiel',
              route: 'Case 52 / Node 62',
              sequentialWorkflows: sanitized,
            },
            null,
            2
          ),
          'utf-8'
        );
      } catch (snapshotErr) {
        console.warn('[SequentialWorkflows] Snapshot write skipped:', snapshotErr);
      }
    }

    res.json({
      success: true,
      sequentialWorkflows: sanitized,
    });
  });

  // ── Real-Time Collaborative Mission Sharing (SSE + Store) ──────────────────
  const shareStreamSubscribers = new Map<string, Set<Response>>();
  const SHARE_TOKEN_REGEX = /^[A-Za-z0-9_-]{16,80}$/;

  const sharePublicLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { ip: false, xForwardedForHeader: false },
    keyGenerator: (req: Request) => req.ip || (typeof req.headers['x-nf-client-connection-ip'] === 'string' ? req.headers['x-nf-client-connection-ip'] : '') || (typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'].split(',')[0].trim() : '') || 'unknown',
  });

  function broadcastMissionShareEvent(conversationId: string, eventName: string, payload: unknown): void {
    const subscribers = shareStreamSubscribers.get(conversationId);
    if (!subscribers || subscribers.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const clientRes of Array.from(subscribers)) {
      try {
        clientRes.write(frame);
      } catch {
        subscribers.delete(clientRes);
      }
    }
  }

  function sanitizeShareMessages(messages: StoredMessage[]): Array<{
    id: string;
    conversationId: string;
    userId: string;
    role: 'user' | 'assistant';
    content: string;
    metadata?: Record<string, unknown>;
    createdAt: number;
  }> {
    return messages.map((m) => ({
      id: m.id,
      conversationId: m.conversationId,
      userId: 'shared',
      role: m.role,
      content: m.content,
      metadata: m.metadata,
      createdAt: m.createdAt,
    }));
  }

  function formatShareSummary(share: StoredMissionShare) {
    const conv = store.conversations.find((c) => c.id === share.conversationId);
    return {
      id: share.id,
      shareToken: share.shareToken,
      conversationId: share.conversationId,
      conversationTitle: conv?.name || share.title,
      ownerDisplayName: share.ownerDisplayName,
      title: share.title,
      allowComments: share.allowComments,
      isActive: share.isActive,
      createdAt: share.createdAt,
      updatedAt: share.updatedAt,
      commentsCount: Array.isArray(share.comments) ? share.comments.length : 0,
    };
  }

  function getOwnerDisplayName(user: StoredUser): string {
    const full = `${user.prenom || ''} ${user.nom || ''}`.trim();
    return full || user.username || 'Auditeur E-audit';
  }

  app.get('/api/shared-missions', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    await ensureStoreLoaded();
    const userId = req.user!.id;
    const validConvIds = new Set(store.conversations.filter((c) => c.userId === userId).map((c) => c.id));
    const list = (store.missionShares || [])
      .filter((s) => s.ownerUserId === userId && s.isActive && validConvIds.has(s.conversationId))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(formatShareSummary);
    res.json({ success: true, shares: list });
  });

  app.get('/api/conversations/:id/share', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    await ensureStoreLoaded();
    const userId = req.user!.id;
    const convId = String(req.params.id);
    const conv = store.conversations.find((c) => c.id === convId && c.userId === userId);
    if (!conv) {
      res.status(404).json({ success: false, message: 'Conversation introuvable' });
      return;
    }
    const share = (store.missionShares || []).find((s) => s.conversationId === convId && s.ownerUserId === userId && s.isActive);
    res.json({
      success: true,
      share: share ? formatShareSummary(share) : null,
      comments: share && Array.isArray(share.comments) ? share.comments : [],
    });
  });

  app.post('/api/conversations/:id/share', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    await ensureStoreLoaded();
    const userId = req.user!.id;
    const currentUser = store.users.find((u) => u.id === userId);
    const convId = String(req.params.id);
    const conv = store.conversations.find((c) => c.id === convId && c.userId === userId);
    if (!conv || !currentUser) {
      res.status(404).json({ success: false, message: 'Conversation introuvable' });
      return;
    }

    const body = (req.body ?? {}) as { title?: string; allowComments?: boolean; rotateToken?: boolean };
    const cleanTitle = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 140) : conv.name;
    const allowComments = body.allowComments !== false;
    const now = Date.now();

    if (!store.missionShares) {
      store.missionShares = [];
    }

    let share = store.missionShares.find((s) => s.conversationId === convId && s.ownerUserId === userId);
    if (!share) {
      share = {
        id: `share_${now}_${crypto.randomBytes(4).toString('hex')}`,
        shareToken: crypto.randomBytes(24).toString('base64url'),
        ownerUserId: userId,
        ownerDisplayName: getOwnerDisplayName(currentUser),
        conversationId: convId,
        title: cleanTitle,
        allowComments,
        isActive: true,
        createdAt: now,
        updatedAt: now,
        comments: [],
      };
      store.missionShares.push(share);
    } else {
      if (body.rotateToken || !share.isActive) {
        share.shareToken = crypto.randomBytes(24).toString('base64url');
      }
      if (!Array.isArray(share.comments)) {
        share.comments = [];
      }
      share.title = cleanTitle;
      share.allowComments = allowComments;
      share.ownerDisplayName = getOwnerDisplayName(currentUser);
      share.isActive = true;
      share.updatedAt = now;
    }

    await saveStoreAsync();
    broadcastMissionShareEvent(convId, 'share:updated', {
      title: share.title,
      allowComments: share.allowComments,
      updatedAt: share.updatedAt,
    });

    res.json({
      success: true,
      share: formatShareSummary(share),
      comments: share.comments,
    });
  });

  app.delete('/api/conversations/:id/share', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    await ensureStoreLoaded();
    const userId = req.user!.id;
    const convId = String(req.params.id);
    const share = (store.missionShares || []).find((s) => s.conversationId === convId && s.ownerUserId === userId && s.isActive);
    if (!share) {
      res.json({ success: true });
      return;
    }
    share.isActive = false;
    share.updatedAt = Date.now();
    await saveStoreAsync();
    broadcastMissionShareEvent(convId, 'share:revoked', { shareId: share.id });
    res.json({ success: true });
  });

  app.post('/api/conversations/:id/share/comments', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    await ensureStoreLoaded();
    const userId = req.user!.id;
    const currentUser = store.users.find((u) => u.id === userId);
    const convId = String(req.params.id);
    const share = (store.missionShares || []).find((s) => s.conversationId === convId && s.ownerUserId === userId && s.isActive);
    if (!share || !currentUser) {
      res.status(404).json({ success: false, message: 'Partage actif introuvable' });
      return;
    }

    const body = (req.body ?? {}) as { content?: string; messageId?: string };
    const cleanContent = typeof body.content === 'string' ? body.content.trim().slice(0, 2000) : '';
    if (!cleanContent) {
      res.status(400).json({ success: false, message: 'Le commentaire ne peut pas être vide.' });
      return;
    }

    if (!Array.isArray(share.comments)) {
      share.comments = [];
    }

    const comment: StoredMissionShareComment = {
      id: `cmt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      shareId: share.id,
      authorName: getOwnerDisplayName(currentUser),
      authorRole: 'owner',
      messageId: typeof body.messageId === 'string' && body.messageId.trim() ? body.messageId.trim().slice(0, 120) : undefined,
      content: cleanContent,
      createdAt: Date.now(),
    };
    share.comments.push(comment);
    if (share.comments.length > 300) {
      share.comments = share.comments.slice(-300);
    }
    share.updatedAt = Date.now();
    await saveStoreAsync();

    broadcastMissionShareEvent(convId, 'comment:created', { comment });
    res.status(201).json({ success: true, comment });
  });

  app.get('/api/conversations/:id/share/stream', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    await ensureStoreLoaded();
    const userId = req.user!.id;
    const convId = String(req.params.id);
    const conv = store.conversations.find((c) => c.id === convId && c.userId === userId);
    if (!conv) {
      res.status(404).json({ success: false, message: 'Conversation introuvable' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let set = shareStreamSubscribers.get(convId);
    if (!set) {
      set = new Set<Response>();
      shareStreamSubscribers.set(convId, set);
    }
    set.add(res);
    res.write(`event: connected\ndata: ${JSON.stringify({ conversationId: convId, ts: Date.now() })}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      shareStreamSubscribers.get(convId)?.delete(res);
    });
  });

  app.get('/api/shared-missions/:token', sharePublicLimiter, async (req: Request, res: Response) => {
    await ensureStoreLoaded();
    const token = String(req.params.token || '').trim();
    if (!SHARE_TOKEN_REGEX.test(token)) {
      res.status(404).json({ success: false, message: 'Lien de partage invalide ou expiré.' });
      return;
    }

    const share = (store.missionShares || []).find((s) => s.shareToken === token && s.isActive);
    if (!share) {
      res.status(404).json({ success: false, message: 'Ce partage collaboratif a été révoqué ou n’existe plus.' });
      return;
    }

    const conv = store.conversations.find((c) => c.id === share.conversationId && c.userId === share.ownerUserId);
    if (!conv) {
      res.status(404).json({ success: false, message: 'Mission associée introuvable.' });
      return;
    }

    const messages = store.messages.filter((m) => m.conversationId === conv.id && m.userId === share.ownerUserId).sort((a, b) => a.createdAt - b.createdAt);

    res.json({
      success: true,
      mission: {
        shareId: share.id,
        title: share.title,
        conversationId: conv.id,
        conversationTitle: conv.name,
        ownerDisplayName: share.ownerDisplayName,
        allowComments: share.allowComments,
        isActive: share.isActive,
        createdAt: share.createdAt,
        updatedAt: Math.max(share.updatedAt, conv.updatedAt),
        messages: sanitizeShareMessages(messages),
        comments: Array.isArray(share.comments) ? share.comments : [],
      },
    });
  });

  app.post('/api/shared-missions/:token/comments', sharePublicLimiter, async (req: Request, res: Response) => {
    await ensureStoreLoaded();
    const token = String(req.params.token || '').trim();
    if (!SHARE_TOKEN_REGEX.test(token)) {
      res.status(404).json({ success: false, message: 'Lien de partage invalide.' });
      return;
    }

    const share = (store.missionShares || []).find((s) => s.shareToken === token && s.isActive);
    if (!share) {
      res.status(404).json({ success: false, message: 'Ce partage collaboratif n’est plus actif.' });
      return;
    }
    if (!share.allowComments) {
      res.status(403).json({ success: false, message: 'Les commentaires collaborateurs sont désactivés pour ce partage.' });
      return;
    }

    const body = (req.body ?? {}) as { authorName?: string; content?: string; messageId?: string };
    const authorName = typeof body.authorName === 'string' && body.authorName.trim() ? body.authorName.trim().slice(0, 60) : 'Collaborateur';
    const content = typeof body.content === 'string' ? body.content.trim().slice(0, 2000) : '';
    if (!content) {
      res.status(400).json({ success: false, message: 'Veuillez saisir un commentaire.' });
      return;
    }

    if (!Array.isArray(share.comments)) {
      share.comments = [];
    }

    const comment: StoredMissionShareComment = {
      id: `cmt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      shareId: share.id,
      authorName,
      authorRole: 'reviewer',
      messageId: typeof body.messageId === 'string' && body.messageId.trim() ? body.messageId.trim().slice(0, 120) : undefined,
      content,
      createdAt: Date.now(),
    };

    share.comments.push(comment);
    if (share.comments.length > 300) {
      share.comments = share.comments.slice(-300);
    }
    share.updatedAt = Date.now();
    await saveStoreAsync();

    broadcastMissionShareEvent(share.conversationId, 'comment:created', { comment });
    res.status(201).json({ success: true, comment });
  });

  app.get('/api/shared-missions/:token/stream', sharePublicLimiter, async (req: Request, res: Response) => {
    await ensureStoreLoaded();
    const token = String(req.params.token || '').trim();
    if (!SHARE_TOKEN_REGEX.test(token)) {
      res.status(404).json({ success: false, message: 'Lien de partage invalide.' });
      return;
    }

    const share = (store.missionShares || []).find((s) => s.shareToken === token && s.isActive);
    if (!share) {
      res.status(404).json({ success: false, message: 'Partage inactif.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const convId = share.conversationId;
    let set = shareStreamSubscribers.get(convId);
    if (!set) {
      set = new Set<Response>();
      shareStreamSubscribers.set(convId, set);
    }
    set.add(res);
    res.write(`event: connected\ndata: ${JSON.stringify({ shareId: share.id, ts: Date.now() })}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepAlive);
      }
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      shareStreamSubscribers.get(convId)?.delete(res);
    });
  });

  // ── Shared Folders (Google Drive-like Storage, Email Access Control & External Receive) ──
  function parseAuthorizedEmailsInput(raw: unknown): string[] {
    const list = Array.isArray(raw)
      ? raw.map((item) => String(item || ''))
      : typeof raw === 'string'
        ? raw.split(/[,;\n\r]+/)
        : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of list) {
      const clean = entry.trim().toLowerCase();
      if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) continue;
      if (!seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out.slice(0, 100);
  }

  function isEmailAuthorizedForFolder(folder: StoredSharedFolder, candidateEmail?: string): boolean {
    const clean = (candidateEmail || '').trim().toLowerCase();
    if (!clean) return false;
    if (folder.ownerEmail && folder.ownerEmail.trim().toLowerCase() === clean) return true;
    return (folder.authorizedEmails || []).some((e) => e.trim().toLowerCase() === clean);
  }

  function formatSharedFolderForClient(folder: StoredSharedFolder) {
    return {
      id: folder.id,
      shareToken: folder.shareToken,
      ownerUserId: folder.ownerUserId,
      ownerEmail: folder.ownerEmail,
      ownerDisplayName: folder.ownerDisplayName,
      name: folder.name,
      authorizedEmails: folder.authorizedEmails,
      allowExternalUpload: folder.allowExternalUpload,
      files: folder.files || [],
      createdAt: folder.createdAt,
      updatedAt: folder.updatedAt,
    };
  }

  app.get('/api/shared-folders', authenticateMiddleware, (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const currentUser = store.users.find((u) => u.id === userId);
    const userEmail = (currentUser?.email || '').trim().toLowerCase();
    const list = (store.sharedFolders || [])
      .filter((folder) => folder.ownerUserId === userId || (userEmail && isEmailAuthorizedForFolder(folder, userEmail)))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(formatSharedFolderForClient);
    res.json({ success: true, folders: list });
  });

  app.post('/api/shared-folders', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const currentUser = store.users.find((u) => u.id === userId);
    if (!currentUser) {
      res.status(401).json({ success: false, message: 'Utilisateur introuvable' });
      return;
    }

    const body = (req.body ?? {}) as { folderId?: string; name?: string; authorizedEmails?: string[] | string; allowExternalUpload?: boolean };
    const cleanName = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 120) : 'Dossier partagé E-audit';
    const emails = parseAuthorizedEmailsInput(body.authorizedEmails);
    const allowExternalUpload = body.allowExternalUpload !== false;
    const now = Date.now();

    if (!store.sharedFolders) store.sharedFolders = [];

    let folder = body.folderId
      ? store.sharedFolders.find((f) => f.id === body.folderId && f.ownerUserId === userId)
      : store.sharedFolders.find((f) => f.ownerUserId === userId && f.name.toLowerCase() === cleanName.toLowerCase());

    if (!folder) {
      folder = {
        id: `fld_${now}_${crypto.randomBytes(4).toString('hex')}`,
        shareToken: crypto.randomBytes(18).toString('base64url'),
        ownerUserId: userId,
        ownerEmail: (currentUser.email || '').trim().toLowerCase() || undefined,
        ownerDisplayName: getOwnerDisplayName(currentUser),
        name: cleanName,
        authorizedEmails: emails,
        allowExternalUpload,
        files: [],
        createdAt: now,
        updatedAt: now,
      };
      store.sharedFolders.push(folder);
    } else {
      folder.name = cleanName;
      if (emails.length > 0 || body.authorizedEmails !== undefined) {
        folder.authorizedEmails = emails;
      }
      folder.allowExternalUpload = allowExternalUpload;
      folder.updatedAt = now;
    }

    await saveStoreAsync();
    res.json({ success: true, folder: formatSharedFolderForClient(folder) });
  });

  app.post('/api/shared-folders/:id/files', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const currentUser = store.users.find((u) => u.id === userId);
    if (!currentUser) {
      res.status(401).json({ success: false, message: 'Utilisateur introuvable' });
      return;
    }

    const folderId = String(req.params.id || '');
    const folder = (store.sharedFolders || []).find((f) => f.id === folderId);
    const callerEmail = (currentUser.email || currentUser.username || '').trim().toLowerCase();
    const isOwner = folder?.ownerUserId === userId;
    const isAuthorizedEmail = Boolean(folder && isEmailAuthorizedForFolder(folder, currentUser.email));

    if (!folder || (!isOwner && !isAuthorizedEmail)) {
      res.status(404).json({ success: false, message: 'Dossier partagé introuvable ou accès refusé.' });
      return;
    }
    if (!isOwner && !folder.allowExternalUpload) {
      res.status(403).json({ success: false, message: 'Le dépôt de fichiers est désactivé pour ce dossier.' });
      return;
    }

    const body = (req.body ?? {}) as { name?: string; mimeType?: string; contentText?: string; jsonContent?: unknown; direction?: 'output' | 'received' };
    const cleanFileName = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 140) : `document_${Date.now()}.json`;
    const serializedJson = body.jsonContent !== undefined ? JSON.stringify(sanitizeRawN8nJsonForMetadata(body.jsonContent), null, 2) : undefined;
    const textBody = typeof body.contentText === 'string' ? body.contentText.slice(0, 220_000) : serializedJson || '';
    const sizeBytes = Buffer.byteLength(textBody || '', 'utf8');

    const newFile: StoredSharedFolderFile = {
      id: `sfile_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      name: cleanFileName,
      mimeType: typeof body.mimeType === 'string' && body.mimeType.trim() ? body.mimeType.trim() : cleanFileName.endsWith('.json') ? 'application/json' : 'text/plain',
      sizeBytes,
      direction: body.direction === 'received' || !isOwner ? 'received' : 'output',
      uploadedByEmail: callerEmail || 'utilisateur@eaudit',
      contentText: textBody,
      jsonContent: body.jsonContent !== undefined ? sanitizeRawN8nJsonForMetadata(body.jsonContent) : undefined,
      createdAt: Date.now(),
    };

    folder.files.push(newFile);
    if (folder.files.length > 100) {
      folder.files = folder.files.slice(-100);
    }
    folder.updatedAt = Date.now();
    await saveStoreAsync();

    res.status(201).json({ success: true, folder: formatSharedFolderForClient(folder), file: newFile });
  });

  app.delete('/api/shared-folders/:id/files/:fileId', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const folderId = String(req.params.id || '');
    const fileId = String(req.params.fileId || '');
    const folder = (store.sharedFolders || []).find((f) => f.id === folderId && f.ownerUserId === userId);
    if (!folder) {
      res.status(404).json({ success: false, message: 'Dossier introuvable.' });
      return;
    }
    folder.files = (folder.files || []).filter((fl) => fl.id !== fileId);
    folder.updatedAt = Date.now();
    await saveStoreAsync();
    res.json({ success: true, folder: formatSharedFolderForClient(folder) });
  });

  app.get('/api/shared-folders/public/:token', sharePublicLimiter, (req: Request, res: Response) => {
    const token = String(req.params.token || '').trim();
    const email = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
    if (!SHARE_TOKEN_REGEX.test(token)) {
      res.status(404).json({ success: false, message: 'Lien de dossier partagé invalide.' });
      return;
    }
    const folder = (store.sharedFolders || []).find((f) => f.shareToken === token);
    if (!folder) {
      res.status(404).json({ success: false, message: 'Ce dossier partagé est introuvable.' });
      return;
    }
    if (!email) {
      res.status(401).json({ success: false, message: 'Veuillez saisir votre email autorisé pour consulter ce dossier.' });
      return;
    }
    if (!isEmailAuthorizedForFolder(folder, email)) {
      res.status(403).json({ success: false, message: `L’adresse « ${email} » n’est pas autorisée à consulter ce dossier partagé.` });
      return;
    }
    res.json({ success: true, folder: formatSharedFolderForClient(folder) });
  });

  app.post('/api/shared-folders/public/:token/upload', sharePublicLimiter, async (req: Request, res: Response) => {
    const token = String(req.params.token || '').trim();
    if (!SHARE_TOKEN_REGEX.test(token)) {
      res.status(404).json({ success: false, message: 'Lien de dossier partagé invalide.' });
      return;
    }
    const folder = (store.sharedFolders || []).find((f) => f.shareToken === token);
    if (!folder) {
      res.status(404).json({ success: false, message: 'Ce dossier partagé est introuvable.' });
      return;
    }
    const body = (req.body ?? {}) as { email?: string; name?: string; mimeType?: string; contentText?: string; jsonContent?: unknown };
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!isEmailAuthorizedForFolder(folder, email)) {
      res.status(403).json({ success: false, message: 'Email non autorisé pour déposer un document dans ce dossier.' });
      return;
    }
    if (!folder.allowExternalUpload) {
      res.status(403).json({ success: false, message: 'La réception de documents est désactivée sur ce dossier partagé.' });
      return;
    }
    const cleanFileName = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 140) : `depot_${Date.now()}.txt`;
    let parsedJson: unknown = body.jsonContent;
    if (parsedJson === undefined && typeof body.contentText === 'string' && (cleanFileName.endsWith('.json') || body.contentText.trim().startsWith('{') || body.contentText.trim().startsWith('['))) {
      try {
        parsedJson = JSON.parse(body.contentText.trim());
      } catch {
        // non-JSON text
      }
    }
    const textBody = typeof body.contentText === 'string' ? body.contentText.slice(0, 220_000) : parsedJson !== undefined ? JSON.stringify(parsedJson, null, 2) : '';
    const newFile: StoredSharedFolderFile = {
      id: `sfile_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      name: cleanFileName,
      mimeType: typeof body.mimeType === 'string' && body.mimeType.trim() ? body.mimeType.trim() : 'text/plain',
      sizeBytes: Buffer.byteLength(textBody, 'utf8'),
      direction: 'received',
      uploadedByEmail: email,
      contentText: textBody,
      jsonContent: parsedJson !== undefined ? sanitizeRawN8nJsonForMetadata(parsedJson) : undefined,
      createdAt: Date.now(),
    };
    folder.files.push(newFile);
    if (folder.files.length > 100) folder.files = folder.files.slice(-100);
    folder.updatedAt = Date.now();
    await saveStoreAsync();

    res.status(201).json({ success: true, folder: formatSharedFolderForClient(folder), file: newFile });
  });

  // ── Admin SaaS Management Routes (Composant ADMIN & CLIENT - Back end) ─────
  app.post('/api/admin/unlock', authenticateMiddleware, authLimiter, (req: AuthRequest, res: Response) => {
    if (!req.user || req.user.role !== 'admin') {
      res.status(403).json({ success: false, message: 'Accès administrateur réservé aux comptes administrateurs.' });
      return;
    }
    const { password } = req.body as { password?: string };
    if ((password || '').trim() !== ADMIN_PORTAL_PASSCODE) {
      res.status(401).json({ success: false, message: 'Mot de passe administrateur incorrect.' });
      return;
    }
    const adminToken = jwt.sign({ adminPortalUnlocked: true, unlockedBy: req.user.id }, JWT_SECRET, { expiresIn: '12h' });
    res.json({ success: true, adminToken });
  });

  app.get('/api/admin/overview', authenticateMiddleware, requireAdminMiddleware, (_req: AuthRequest, res: Response) => {
    const clients = store.users
      .filter((u) => u.role !== 'admin')
      .map((client, idx) => {
        const subs = (client.subscriptions || []).map((sub, subIdx) => {
          const sec = evaluateSoftwareSecurity(client, sub.softwareId);
          return {
            no: subIdx + 1,
            id: sub.id,
            softwareId: sub.softwareId,
            softwareName: sub.softwareName || sec.softwareName,
            debutAbonnement: sub.debutAbonnement,
            finAbonnement: sub.finAbonnement,
            apiKey: sub.apiKey,
            clientApiKey: sec.clientApiKey,
            apiKeyConform: sec.apiKeyConform,
            periodValid: sec.periodValid,
            daysRemaining: sec.daysRemaining,
            isActive: sec.isActive,
          };
        });
        return {
          no: idx + 1,
          id: client.id,
          username: client.username,
          nom: client.nom || '',
          prenom: client.prenom || '',
          email: client.email || '',
          status: getUserStatus(client),
          createdAt: client.createdAt,
          subscriptions: subs,
        };
      });

    res.json({
      success: true,
      registrationMode: getRegistrationMode(),
      softwares: SAAS_SOFTWARES,
      clients,
    });
  });

  app.put('/api/admin/settings', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const { registrationMode } = req.body as { registrationMode?: RegistrationMode };
    if (registrationMode !== 'cas1' && registrationMode !== 'cas2') {
      res.status(400).json({ success: false, message: 'Mode d’inscription invalide (cas1 ou cas2).' });
      return;
    }
    store.settings = { registrationMode };
    await saveStoreAsync();
    res.json({ success: true, registrationMode });
  });

  app.get('/api/onboarding/routing', authenticateMiddleware, (_req: AuthRequest, res: Response) => {
    res.json({
      success: true,
      routingConfig: store.onboardingRoutingConfig || null,
    });
  });

  app.put('/api/admin/onboarding-routing', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const body = (req.body ?? {}) as { routingConfig?: Record<string, unknown> };
    if (!body.routingConfig || typeof body.routingConfig !== 'object' || Array.isArray(body.routingConfig)) {
      res.status(400).json({ success: false, message: 'Configuration de routing onboarding invalide.' });
      return;
    }
    store.onboardingRoutingConfig = {
      ...body.routingConfig,
      updatedAt: Date.now(),
    };
    await saveStoreAsync();
    res.json({
      success: true,
      routingConfig: store.onboardingRoutingConfig,
    });
  });

  app.post('/api/admin/clients', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const { nom, prenom, email, username, password, status } = req.body as {
      nom?: string;
      prenom?: string;
      email?: string;
      username?: string;
      password?: string;
      status?: ClientStatus;
    };
    const cleanEmail = (email || '').trim();
    const cleanUser = (username || cleanEmail || '').trim();
    if (!cleanUser || cleanUser.length < 3) {
      res.status(400).json({ success: false, message: "L'identifiant ou email doit contenir au moins 3 caractères." });
      return;
    }
    if (!password || password.length < 6) {
      res.status(400).json({ success: false, message: 'Le mot de passe doit contenir au moins 6 caractères.' });
      return;
    }
    if (store.users.some((u) => u.username.toLowerCase() === cleanUser.toLowerCase())) {
      res.status(409).json({ success: false, message: 'Ce compte client existe déjà.' });
      return;
    }

    const validStatuses: ClientStatus[] = ['autorise', 'bloque', 'suspendu', 'en_attente'];
    const clientStatus: ClientStatus = status && validStatuses.includes(status) ? status : 'autorise';

    const newClient: StoredUser = {
      id: `user_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      username: cleanUser,
      nom: (nom || '').trim(),
      prenom: (prenom || '').trim(),
      email: cleanEmail,
      passwordHash: bcrypt.hashSync(password, 10),
      role: 'user',
      status: clientStatus,
      subscriptions: [],
      clientApiKeys: {},
      createdAt: Date.now(),
    };
    store.users.push(newClient);
    await saveStoreAsync();
    res.status(201).json({ success: true, clientId: newClient.id });
  });

  app.patch('/api/admin/clients/bulk-status', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const { userIds, status } = req.body as { userIds?: string[]; status?: ClientStatus };
    const validStatuses: ClientStatus[] = ['autorise', 'bloque', 'suspendu', 'en_attente'];
    if (!Array.isArray(userIds) || userIds.length === 0) {
      res.status(400).json({ success: false, message: 'Veuillez sélectionner au moins un client.' });
      return;
    }
    if (!status || !validStatuses.includes(status)) {
      res.status(400).json({ success: false, message: 'Statut invalide.' });
      return;
    }

    const idSet = new Set(userIds);
    let updatedCount = 0;
    for (const user of store.users) {
      if (user.role !== 'admin' && idSet.has(user.id)) {
        user.status = status;
        updatedCount += 1;
      }
    }

    if (updatedCount === 0) {
      res.status(404).json({ success: false, message: 'Aucun client correspondant trouvé.' });
      return;
    }

    await saveStoreAsync();
    res.json({ success: true, updatedCount, status });
  });

  app.post('/api/admin/clients/bulk-subscriptions', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const { userIds, softwareId, debutAbonnement, finAbonnement, apiKey } = req.body as {
      userIds?: string[];
      softwareId?: string;
      debutAbonnement?: string;
      finAbonnement?: string;
      apiKey?: string;
    };

    if (!Array.isArray(userIds) || userIds.length === 0) {
      res.status(400).json({ success: false, message: 'Veuillez sélectionner au moins un client.' });
      return;
    }

    const sw = SAAS_SOFTWARES.find((s) => s.id === softwareId);
    if (!sw) {
      res.status(400).json({ success: false, message: 'Logiciel invalide.' });
      return;
    }

    const debut = (debutAbonnement || '').trim();
    const fin = (finAbonnement || '').trim();
    const startMs = parseDateBoundsMs(debut, false);
    const endMs = parseDateBoundsMs(fin, true);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
      res.status(400).json({ success: false, message: 'Les dates d’abonnement sont invalides (fin doit être postérieure au début).' });
      return;
    }

    const normalizedProvidedKey = normalizeApiKey(apiKey);
    if (normalizedProvidedKey && !API_KEY_REGEX.test(normalizedProvidedKey)) {
      res.status(400).json({ success: false, message: 'Format de clé API invalide. Exemple attendu : ZRAT-3427 (4 lettres + "-" + 4 chiffres).' });
      return;
    }

    const idSet = new Set(userIds);
    let updatedCount = 0;
    for (const client of store.users) {
      if (client.role !== 'admin' && idSet.has(client.id)) {
        if (!client.subscriptions) client.subscriptions = [];
        const assignedKey = normalizedProvidedKey || generateApiKey();
        const existing = client.subscriptions.find((s) => s.softwareId === sw.id);
        if (existing) {
          existing.debutAbonnement = debut;
          existing.finAbonnement = fin;
          existing.apiKey = assignedKey;
        } else {
          client.subscriptions.push({
            id: `sub_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            softwareId: sw.id,
            softwareName: sw.name,
            debutAbonnement: debut,
            finAbonnement: fin,
            apiKey: assignedKey,
          });
        }
        updatedCount += 1;
      }
    }

    if (updatedCount === 0) {
      res.status(404).json({ success: false, message: 'Aucun client correspondant trouvé.' });
      return;
    }

    await saveStoreAsync();
    res.status(201).json({ success: true, updatedCount });
  });

  app.patch('/api/admin/clients/:userId/status', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const client = store.users.find((u) => u.id === req.params.userId && u.role !== 'admin');
    if (!client) {
      res.status(404).json({ success: false, message: 'Client introuvable.' });
      return;
    }
    const { status } = req.body as { status?: ClientStatus };
    const validStatuses: ClientStatus[] = ['autorise', 'bloque', 'suspendu', 'en_attente'];
    if (!status || !validStatuses.includes(status)) {
      res.status(400).json({ success: false, message: 'Statut invalide.' });
      return;
    }
    client.status = status;
    await saveStoreAsync();
    res.json({ success: true, status });
  });

  app.patch('/api/admin/clients/:userId/password', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const client = store.users.find((u) => u.id === req.params.userId && u.role !== 'admin');
    if (!client) {
      res.status(404).json({ success: false, message: 'Client introuvable.' });
      return;
    }
    const { password } = req.body as { password?: string };
    if (!password || password.length < 6) {
      res.status(400).json({ success: false, message: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' });
      return;
    }
    client.passwordHash = bcrypt.hashSync(password, 10);
    await saveStoreAsync();
    res.json({ success: true });
  });

  app.put('/api/admin/clients/:userId', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const client = store.users.find((u) => u.id === req.params.userId && u.role !== 'admin');
    if (!client) {
      res.status(404).json({ success: false, message: 'Client introuvable.' });
      return;
    }
    const { nom, prenom, email, username, password, status } = req.body as {
      nom?: string;
      prenom?: string;
      email?: string;
      username?: string;
      password?: string;
      status?: ClientStatus;
    };

    const cleanUser = typeof username === 'string' ? username.trim() : client.username;
    if (!cleanUser || cleanUser.length < 3) {
      res.status(400).json({ success: false, message: "L'identifiant / login doit contenir au moins 3 caractères." });
      return;
    }
    if (store.users.some((u) => u.id !== client.id && u.username.toLowerCase() === cleanUser.toLowerCase())) {
      res.status(409).json({ success: false, message: 'Cet identifiant / login est déjà utilisé par un autre compte.' });
      return;
    }

    const validStatuses: ClientStatus[] = ['autorise', 'bloque', 'suspendu', 'en_attente'];
    if (status !== undefined && !validStatuses.includes(status)) {
      res.status(400).json({ success: false, message: 'Statut invalide.' });
      return;
    }

    if (typeof password === 'string' && password.length > 0 && password.length < 6) {
      res.status(400).json({ success: false, message: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' });
      return;
    }

    client.username = cleanUser;
    if (typeof nom === 'string') client.nom = nom.trim();
    if (typeof prenom === 'string') client.prenom = prenom.trim();
    if (typeof email === 'string') client.email = email.trim();
    if (status !== undefined) client.status = status;
    if (typeof password === 'string' && password.length >= 6) {
      client.passwordHash = bcrypt.hashSync(password, 10);
    }

    await saveStoreAsync();
    res.json({
      success: true,
      client: {
        id: client.id,
        username: client.username,
        nom: client.nom || '',
        prenom: client.prenom || '',
        email: client.email || '',
        status: getUserStatus(client),
      },
    });
  });

  app.post('/api/admin/clients/:userId/subscriptions', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const client = store.users.find((u) => u.id === req.params.userId && u.role !== 'admin');
    if (!client) {
      res.status(404).json({ success: false, message: 'Client introuvable.' });
      return;
    }
    const { softwareId, debutAbonnement, finAbonnement, apiKey } = req.body as {
      softwareId?: string;
      debutAbonnement?: string;
      finAbonnement?: string;
      apiKey?: string;
    };

    const sw = SAAS_SOFTWARES.find((s) => s.id === softwareId);
    if (!sw) {
      res.status(400).json({ success: false, message: 'Logiciel invalide.' });
      return;
    }

    const debut = (debutAbonnement || '').trim();
    const fin = (finAbonnement || '').trim();
    const startMs = parseDateBoundsMs(debut, false);
    const endMs = parseDateBoundsMs(fin, true);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
      res.status(400).json({ success: false, message: 'Les dates d’abonnement sont invalides (fin doit être postérieure au début).' });
      return;
    }

    const cleanKey = normalizeApiKey(apiKey) || generateApiKey();
    if (!API_KEY_REGEX.test(cleanKey)) {
      res.status(400).json({ success: false, message: 'Format de clé API invalide. Exemple attendu : ZRAT-3427 (4 lettres + "-" + 4 chiffres).' });
      return;
    }

    if (!client.subscriptions) client.subscriptions = [];
    const existing = client.subscriptions.find((s) => s.softwareId === sw.id);
    if (existing) {
      existing.debutAbonnement = debut;
      existing.finAbonnement = fin;
      existing.apiKey = cleanKey;
    } else {
      client.subscriptions.push({
        id: `sub_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        softwareId: sw.id,
        softwareName: sw.name,
        debutAbonnement: debut,
        finAbonnement: fin,
        apiKey: cleanKey,
      });
    }

    await saveStoreAsync();
    res.status(201).json({ success: true });
  });

  app.put('/api/admin/clients/:userId/subscriptions/:subId', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const client = store.users.find((u) => u.id === req.params.userId && u.role !== 'admin');
    if (!client) {
      res.status(404).json({ success: false, message: 'Client introuvable.' });
      return;
    }
    const sub = (client.subscriptions || []).find((s) => s.id === req.params.subId);
    if (!sub) {
      res.status(404).json({ success: false, message: 'Abonnement introuvable.' });
      return;
    }

    const { debutAbonnement, finAbonnement, apiKey } = req.body as {
      debutAbonnement?: string;
      finAbonnement?: string;
      apiKey?: string;
    };

    const debut = (debutAbonnement || sub.debutAbonnement).trim();
    const fin = (finAbonnement || sub.finAbonnement).trim();
    const startMs = parseDateBoundsMs(debut, false);
    const endMs = parseDateBoundsMs(fin, true);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
      res.status(400).json({ success: false, message: 'Dates invalides.' });
      return;
    }

    const cleanKey = apiKey !== undefined ? normalizeApiKey(apiKey) : sub.apiKey;
    if (!API_KEY_REGEX.test(cleanKey)) {
      res.status(400).json({ success: false, message: 'Format de clé API invalide. Exemple : ZRAT-3427.' });
      return;
    }

    sub.debutAbonnement = debut;
    sub.finAbonnement = fin;
    sub.apiKey = cleanKey;

    await saveStoreAsync();
    res.json({ success: true });
  });

  app.delete('/api/admin/clients/:userId/subscriptions/:subId', authenticateMiddleware, requireAdminMiddleware, async (req: AuthRequest, res: Response) => {
    const client = store.users.find((u) => u.id === req.params.userId && u.role !== 'admin');
    if (!client) {
      res.status(404).json({ success: false, message: 'Client introuvable.' });
      return;
    }
    client.subscriptions = (client.subscriptions || []).filter((s) => s.id !== req.params.subId);
    await saveStoreAsync();
    res.json({ success: true });
  });

  // ── Isolated Conversations & Messages Routes ───────────────────────────────
  app.get('/api/conversations', authenticateMiddleware, (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const list = store.conversations.filter((c) => c.userId === userId).sort((a, b) => b.updatedAt - a.updatedAt);
    res.json({ success: true, conversations: list });
  });

  app.post('/api/conversations', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const { name, type } = req.body as { name?: string; type?: WorkflowType };
    const now = Date.now();
    const conv: StoredConversation = {
      id: `conv_${now}_${Math.random().toString(36).slice(2, 7)}`,
      userId,
      name: (name || 'Nouvelle mission E-audit').trim().slice(0, 120),
      type: type === 'n8n-multi-workflow' ? 'n8n-multi-workflow' : 'n8n',
      createdAt: now,
      updatedAt: now,
    };
    store.conversations.push(conv);
    await saveStoreAsync();
    res.status(201).json({ success: true, conversation: conv });
  });

  app.get('/api/conversations/:id', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const conv = store.conversations.find((c) => c.id === req.params.id && c.userId === userId);
    if (!conv) {
      res.status(404).json({ success: false, message: 'Conversation introuvable' });
      return;
    }
    const messages = store.messages.filter((m) => m.conversationId === conv.id && m.userId === userId).sort((a, b) => a.createdAt - b.createdAt);
    let healedAny = false;
    for (const msg of messages) {
      if (msg.role !== 'assistant' || typeof msg.content !== 'string' || msg.content.startsWith('__')) {
        continue;
      }
      const trimmedContent = msg.content.trim();
      const looksLikeRawCase52 = /^(?:```(?:json)?\s*)?(?:\{\s*"Data_integrale"|\[\s*\{\s*"Data_integrale"|\{\s*"data"\s*:\s*\{\s*"Etape\s+mission\s*-)/i.test(trimmedContent);
      if (!looksLikeRawCase52) {
        continue;
      }
      const endpointHint = msg.metadata && typeof msg.metadata.endpoint === 'string' ? msg.metadata.endpoint : undefined;
      const healed = tryForceNormalizeCase52Text(msg.content, endpointHint);
      if (healed && healed.content.startsWith('__')) {
        msg.content = healed.content;
        msg.metadata = { ...(msg.metadata || {}), ...healed.metadata };
        healedAny = true;
      }
    }
    if (healedAny) {
      await saveStoreAsync();
    }
    res.json({ success: true, conversation: conv, messages });
  });

  app.delete('/api/conversations/:id', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const idx = store.conversations.findIndex((c) => c.id === req.params.id && c.userId === userId);
    if (idx === -1) {
      res.status(404).json({ success: false, message: 'Conversation introuvable' });
      return;
    }
    store.conversations.splice(idx, 1);
    store.messages = store.messages.filter((m) => !(m.conversationId === req.params.id && m.userId === userId));
    if (Array.isArray(store.missionShares)) {
      for (const s of store.missionShares) {
        if (s.conversationId === req.params.id && s.ownerUserId === userId && s.isActive) {
          s.isActive = false;
          s.updatedAt = Date.now();
          broadcastMissionShareEvent(req.params.id, 'share:revoked', { shareId: s.id });
        }
      }
    }
    await saveStoreAsync();
    res.json({ success: true });
  });

  app.delete('/api/conversations/:id/messages/:messageId', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const convId = String(req.params.id);
    const msgId = String(req.params.messageId);
    const conv = store.conversations.find((c) => c.id === convId && c.userId === userId);
    if (!conv) {
      res.status(404).json({ success: false, message: 'Conversation introuvable' });
      return;
    }
    const before = store.messages.length;
    store.messages = store.messages.filter((m) => !(m.id === msgId && m.conversationId === convId && m.userId === userId));
    if (store.messages.length === before) {
      res.status(404).json({ success: false, message: 'Message introuvable' });
      return;
    }
    conv.updatedAt = Date.now();
    await saveStoreAsync();
    broadcastMissionShareEvent(convId, 'message:deleted', { messageId: msgId });
    res.json({ success: true });
  });

  app.post('/api/conversations/:id/messages', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const convId = String(req.params.id);
    const conv = store.conversations.find((c) => c.id === convId && c.userId === userId);
    if (!conv) {
      res.status(404).json({ success: false, message: 'Conversation introuvable' });
      return;
    }
    const body = req.body as { role?: 'user' | 'assistant'; content?: string; metadata?: Record<string, unknown> };
    const content = typeof body?.content === 'string' ? body.content : '';
    if (!content.trim()) {
      res.status(400).json({ success: false, message: 'Contenu du message requis' });
      return;
    }
    const role: 'user' | 'assistant' = body?.role === 'user' ? 'user' : 'assistant';
    const newMessage: StoredMessage = {
      id: `msg_${Date.now()}_${role === 'user' ? 'u' : 'a'}_${crypto.randomUUID().slice(0, 8)}`,
      conversationId: conv.id,
      userId,
      role,
      content,
      metadata: body?.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata : undefined,
      createdAt: Date.now(),
    };
    store.messages.push(newMessage);
    conv.updatedAt = Date.now();
    await saveStoreAsync();
    broadcastMissionShareEvent(conv.id, 'message:created', { message: { ...newMessage, userId: 'shared' } });
    res.json({ success: true, message: newMessage, conversation: conv });
  });

  app.patch('/api/conversations/:id/messages/:messageId', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const { content, metadataPatch } = req.body as { content?: string; metadataPatch?: Record<string, unknown> };
    const msg = store.messages.find((m) => m.id === req.params.messageId && m.conversationId === req.params.id && m.userId === userId);
    if (!msg) {
      res.status(404).json({ success: false, message: 'Message introuvable' });
      return;
    }
    let changed = false;
    if (typeof content === 'string') {
      msg.content = content;
      changed = true;
    }
    if (metadataPatch && typeof metadataPatch === 'object' && !Array.isArray(metadataPatch)) {
      const existingMeta = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
      const nextMeta: Record<string, unknown> = { ...existingMeta };
      for (const [key, val] of Object.entries(metadataPatch)) {
        if (key === 'consoData' && val && typeof val === 'object' && !Array.isArray(val)) {
          const prevConso = existingMeta.consoData && typeof existingMeta.consoData === 'object' ? (existingMeta.consoData as Record<string, unknown>) : {};
          nextMeta.consoData = { ...prevConso, ...(val as Record<string, unknown>) };
        } else {
          nextMeta[key] = val;
        }
      }
      msg.metadata = nextMeta;
      changed = true;
    }
    if (changed) {
      await saveStoreAsync();
      broadcastMissionShareEvent(msg.conversationId, 'message:updated', { message: { ...msg, userId: 'shared' } });
    }
    res.json({ success: true, message: msg });
  });

  interface WorkflowJob {
    id: string;
    userId: string;
    conversationId: string;
    status: 'pending' | 'completed';
    userMessage: StoredMessage;
    assistantMessage?: StoredMessage;
    conversation: StoredConversation;
    createdAt: number;
    finishedAt?: number;
  }

  const workflowJobs = new Map<string, WorkflowJob>();

  function pruneOldWorkflowJobs(): void {
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [jobId, job] of workflowJobs.entries()) {
      if (job.finishedAt && job.finishedAt < cutoff) {
        workflowJobs.delete(jobId);
      }
    }
  }

  app.get('/api/conversations/:id/jobs/:jobId', authenticateMiddleware, (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const convId = String(req.params.id);
    const jobIdParam = String(req.params.jobId);
    const job = workflowJobs.get(jobIdParam);
    if (!job || job.userId !== userId || job.conversationId !== convId) {
      res.status(404).json({ success: false, message: 'Tâche introuvable' });
      return;
    }
    res.json({
      success: true,
      status: job.status,
      userMessage: job.userMessage,
      assistantMessage: job.assistantMessage,
      conversation: job.conversation,
    });
  });

  app.post('/api/n8n/callback/:jobId', (req: Request, res: Response) => {
    const jobIdParam = String(req.params.jobId || '');
    if (!/^job_[a-zA-Z0-9_]+$/.test(jobIdParam)) {
      res.status(400).json({ success: false, message: 'Identifiant de tâche invalide' });
      return;
    }

    const pending = pendingN8nCallbacks.get(jobIdParam);
    if (!pending) {
      res.status(404).json({ success: false, message: 'Tâche introuvable ou expirée' });
      return;
    }

    const receivedToken = typeof req.headers['x-eaudit-callback-token'] === 'string' ? req.headers['x-eaudit-callback-token'].trim() : '';
    const expectedBuf = Buffer.from(pending.token, 'utf-8');
    const receivedBuf = Buffer.from(receivedToken, 'utf-8');
    if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
      res.status(401).json({ success: false, message: 'Jeton callback invalide' });
      return;
    }

    clearTimeout(pending.timeoutHandle);
    pendingN8nCallbacks.delete(jobIdParam);

    const payload = req.body as unknown;
    if (payload === undefined || payload === null || (typeof payload === 'string' && !payload.trim())) {
      pending.resolve({
        content: `⚠️ Le workflow n8n (\`${pending.endpoint}\`) a renvoyé un callback vide.`,
        metadata: { format: 'empty', endpoint: pending.endpoint, caseName: pending.caseName, routeKey: pending.routeKey, deliveryMode: 'async_callback' },
      });
      res.json({ success: true, jobId: jobIdParam });
      return;
    }

    let parsedPayload: unknown = payload;
    if (typeof payload === 'string') {
      const parsedCb = parseFlexibleJsonString(payload);
      if (parsedCb.ok) {
        parsedPayload = parsedCb.value;
      } else {
        try {
          parsedPayload = JSON.parse(payload) as unknown;
        } catch {
          parsedPayload = { output: payload };
        }
      }
    }

    const normalized = normalizeN8nResponse(parsedPayload, pending.endpoint);
    console.log(`✅ Callback asynchrone reçu pour ${jobIdParam} (${pending.caseName} -> ${pending.endpoint})`);
    pending.resolve({
      content: normalized.content,
      metadata: { ...normalized.metadata, endpoint: pending.endpoint, caseName: pending.caseName, routeKey: pending.routeKey, deliveryMode: 'async_callback' },
    });
    res.json({ success: true, jobId: jobIdParam });
  });

  app.post('/api/conversations/:id/send', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const currentUser = store.users.find((u) => u.id === userId);
    if (!currentUser) {
      res.status(401).json({ success: false, message: 'Utilisateur introuvable' });
      return;
    }

    const convId = String(req.params.id);
    const conv = store.conversations.find((c) => c.id === convId && c.userId === userId);
    if (!conv) {
      res.status(404).json({ success: false, message: 'Conversation introuvable' });
      return;
    }

    const { content, attachments, softwareId } = req.body as { content?: string; attachments?: unknown[]; softwareId?: string };
    const trimmed = (content || '').trim();
    const hasIncomingAttachments = Array.isArray(attachments) && attachments.length > 0;
    if (!trimmed && !hasIncomingAttachments) {
      res.status(400).json({ success: false, message: 'Le message est vide' });
      return;
    }

    let preparedAttachments: ClaraverseProcessedAttachment[] | undefined;
    if (hasIncomingAttachments) {
      try {
        preparedAttachments = await ensureProcessedAttachments(attachments);
      } catch (attErr) {
        const msg = attErr instanceof Error ? attErr.message : 'Erreur lors du traitement des pièces jointes.';
        res.status(400).json({ success: false, message: msg });
        return;
      }
    }

    const effectiveContent = trimmed || `Analyse des documents joints (${preparedAttachments?.map((a) => a.name).join(', ') || 'document'})`;

    const userMsg: StoredMessage = {
      id: `msg_${Date.now()}_u_${crypto.randomUUID().slice(0, 8)}`,
      conversationId: conv.id,
      userId,
      role: 'user',
      content: effectiveContent,
      metadata:
        preparedAttachments && preparedAttachments.length > 0
          ? {
              attachments: preparedAttachments.map((att) => ({
                id: att.id,
                name: att.name,
                filename: att.filename,
                type: att.type,
                mimeType: att.mimeType,
                size: att.size,
                processed: true,
                extractedText: att.extractedText.slice(0, 60000),
                hierarchicalData: att.hierarchicalData,
                structuredData: att.structuredData,
                tables: att.tables,
                sheets: att.sheets,
                tableCount: att.tableCount,
                pageCount: att.pageCount,
                rawBase64: att.rawBase64 && att.rawBase64.length <= 3 * 1024 * 1024 ? att.rawBase64 : undefined,
                parserEngine: att.parserEngine,
                processingResult: att.processingResult,
              })),
            }
          : undefined,
      createdAt: Date.now(),
    };
    store.messages.push(userMsg);

    // Update conversation title if it's still generic
    if (conv.name === 'Nouvelle mission E-audit' || conv.name === 'New Conversation') {
      const firstLine = effectiveContent.split('\n')[0].replace(/^-\s*/, '').slice(0, 60);
      conv.name = firstLine || conv.name;
    }
    conv.updatedAt = Date.now();
    await saveStoreAsync();
    broadcastMissionShareEvent(conv.id, 'message:created', { message: { ...userMsg, userId: 'shared' } });

    const workflowAttachments: unknown[] | undefined = preparedAttachments || attachments;
    const trackingBaseUrl = resolveTrackingBaseUrlFromRequest(req);
    if (IS_SERVERLESS_RUNTIME) {
      const result = await executeWorkflow(currentUser, effectiveContent, conv.type, workflowAttachments, softwareId, { jobId: '', trackingBaseUrl });
      const assistantMsg: StoredMessage = {
        id: `msg_${Date.now()}_a_${crypto.randomUUID().slice(0, 8)}`,
        conversationId: conv.id,
        userId,
        role: 'assistant',
        content: result.content,
        metadata: result.metadata,
        createdAt: Date.now(),
      };
      store.messages.push(assistantMsg);
      conv.updatedAt = Date.now();
      await saveStoreAsync();
      broadcastMissionShareEvent(conv.id, 'message:created', { message: { ...assistantMsg, userId: 'shared' } });
      res.json({
        success: true,
        pending: false,
        userMessage: userMsg,
        assistantMessage: assistantMsg,
        conversation: conv,
      });
      return;
    }

    pruneOldWorkflowJobs();
    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const job: WorkflowJob = {
      id: jobId,
      userId,
      conversationId: conv.id,
      status: 'pending',
      userMessage: userMsg,
      conversation: conv,
      createdAt: Date.now(),
    };
    workflowJobs.set(jobId, job);

    const publicBaseUrl = resolvePublicBaseUrlFromRequest(req);
    const executionPromise = executeWorkflow(currentUser, effectiveContent, conv.type, workflowAttachments, softwareId, { jobId, publicBaseUrl, trackingBaseUrl }).then(async (result) => {
      const assistantMsg: StoredMessage = {
        id: `msg_${Date.now()}_a_${crypto.randomUUID().slice(0, 8)}`,
        conversationId: conv.id,
        userId,
        role: 'assistant',
        content: result.content,
        metadata: result.metadata,
        createdAt: Date.now(),
      };
      store.messages.push(assistantMsg);
      conv.updatedAt = Date.now();
      await saveStoreAsync();
      broadcastMissionShareEvent(conv.id, 'message:created', { message: { ...assistantMsg, userId: 'shared' } });

      job.status = 'completed';
      job.assistantMessage = assistantMsg;
      job.conversation = conv;
      job.finishedAt = Date.now();
      return assistantMsg;
    });

    const raceOutcome = await Promise.race([executionPromise.then((assistantMsg) => ({ done: true as const, assistantMsg })), new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), 2000))]);

    if (raceOutcome.done) {
      res.json({
        success: true,
        pending: false,
        jobId,
        userMessage: userMsg,
        assistantMessage: raceOutcome.assistantMsg,
        conversation: conv,
      });
      return;
    }

    res.status(202).json({
      success: true,
      pending: true,
      jobId,
      userMessage: userMsg,
      conversation: conv,
    });
  });

  // ── Direct Command Execution Route (Workflow Command Builder / Atelier pratique) ──
  interface N8nExecutionJob {
    id: string;
    userId: string;
    status: 'pending' | 'completed';
    result?: { content: string; metadata: Record<string, unknown> };
    createdAt: number;
    finishedAt?: number;
  }

  const n8nExecJobs = new Map<string, N8nExecutionJob>();

  function pruneOldN8nExecJobs(): void {
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [execId, job] of n8nExecJobs.entries()) {
      if (job.finishedAt && job.finishedAt < cutoff) {
        n8nExecJobs.delete(execId);
      }
    }
  }

  app.get('/api/n8n/jobs/:jobId', authenticateMiddleware, (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const jobIdParam = String(req.params.jobId || '');
    const job = n8nExecJobs.get(jobIdParam);
    if (!job || job.userId !== userId) {
      res.status(404).json({ ok: false, success: false, message: 'Tâche d’exécution introuvable' });
      return;
    }
    res.json({
      ok: true,
      success: true,
      status: job.status,
      content: job.result?.content,
      metadata: job.result?.metadata,
    });
  });

  function validateSafeWebhookUrl(rawUrl: string): { ok: true; baseUrl: string } | { ok: false; message: string } {
    try {
      const parsedBase = new URL(rawUrl.trim());
      const host = parsedBase.hostname.toLowerCase();
      const isPrivateIpv4 = /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^127\./.test(host) || /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);
      if (!['http:', 'https:'].includes(parsedBase.protocol) || host === 'localhost' || host === '::1' || host === '[::1]' || host === '0.0.0.0' || host.endsWith('.local') || isPrivateIpv4) {
        return { ok: false, message: 'URL n8n non autorisée.' };
      }
      return { ok: true, baseUrl: parsedBase.toString().replace(/\/+$/, '') };
    } catch {
      return { ok: false, message: 'URL n8n invalide.' };
    }
  }

  function buildSequentialNodeRoutedCommand(params: { commandText: string; mode?: string; previousContext?: string; sourceKind?: string; nodeName?: string }): { routedCommand: string; normalizedMode: string } {
    const rawMode = (params.mode || 'normal').trim().toLowerCase();
    const normalizedMode = rawMode === 'demo' || rawMode === 'avance' || rawMode === 'methodo' || rawMode === 'guide-commandes' || rawMode === 'manuel' ? rawMode : 'normal';

    const rawLines = (params.commandText || '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    const cleanedLines = rawLines.filter((line) => {
      if (/^\[Demo\]\s*[:=]/i.test(line)) return false;
      if (/^\[Mode\]\s*[:=]/i.test(line)) return false;
      if (/^-?\s*\[Methodo(?:logie)?\s+audit\]\s*[:=]/i.test(line)) return false;
      if (/^-?\s*\[Methodo(?:logie)?\s+r[ée]vision\]\s*[:=]/i.test(line)) return false;
      if (/^-?\s*\[Guide\s+des\s+commandes\]\s*[:=]/i.test(line)) return false;
      return true;
    });

    const body = cleanedLines.join('\n');
    const isRevisionContext = /e-revision|programme_controle_comptes|leadsheet|revue analytique|recos revision|recos contrôle interne|règles et méthodes comptables|rapport de synthèse cac/i.test(body);

    const finalLines: string[] = [];
    if (normalizedMode === 'demo') {
      finalLines.push('[Demo] = Activate', ...cleanedLines);
    } else if (normalizedMode === 'avance') {
      finalLines.push('[Mode] = Avancé', ...cleanedLines);
    } else if (normalizedMode === 'methodo') {
      finalLines.push('[Mode] = Avancé', isRevisionContext ? '- [Methodo revision] : Activate' : '- [Methodo audit] : Activate', ...cleanedLines);
    } else if (normalizedMode === 'guide-commandes') {
      finalLines.push('[Mode] = Avancé', '[Guide des commandes] : Activate', ...cleanedLines);
    } else if (normalizedMode === 'manuel') {
      finalLines.push('[Mode] = Manuel', ...cleanedLines);
    } else {
      finalLines.push(...cleanedLines);
    }

    // Pour un node command_builder en mode normal/demo/avance/manuel sans marqueur explicite et hors commande spécialisée, conserver le routage Case 52
    if (params.sourceKind === 'command_builder' && normalizedMode !== 'methodo' && normalizedMode !== 'guide-commandes') {
      const joinedCheck = finalLines.join('\n');
      const hasClientMarker = /\[Nature de \[Etape de mission\]\]|\[Modelisation client\]|\[Workflow client\]/i.test(joinedCheck);
      const hasSpecializedCommand = /Template_table_|Data analyst|\bCIA\b|Heatmap|Lead_balance|Etat fin|Plan_audit|Leadsheet|Revue analytique|Implementation_|Programme_controle_comptes|Recos/i.test(joinedCheck);
      if (!hasClientMarker && !hasSpecializedCommand) {
        finalLines.push('[Nature de [Etape de mission]] = Workflow client');
      }
    }

    const prevCtx = typeof params.previousContext === 'string' ? params.previousContext.trim() : '';
    if (prevCtx && !finalLines.some((l) => /^\[Contexte étape précédente\]/i.test(l))) {
      finalLines.push(`[Contexte étape précédente] = ${prevCtx}`);
    }

    const routedCommand = finalLines.join('\n').trim() || (params.nodeName ? `[Command] = Etape de mission\n[Etape de mission] = ${params.nodeName}` : '');
    return { routedCommand, normalizedMode };
  }

  function getGeminiServerClient(): GoogleGenAI | null {
    const apiKey = (runtimeEnv['GEMINI_API_KEY'] || '').trim();
    if (!apiKey) return null;
    return new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }

  function parseTaggedVariablesFromCommand(commandText: string): Record<string, string> {
    const map: Record<string, string> = {};
    const lines = (commandText || '').replace(/\r\n/g, '\n').split('\n');
    let currentKey = '';
    for (const rawLine of lines) {
      const m = rawLine.match(/^\s*\[([^\]]+)\]\s*=\s*(.*)$/);
      if (m) {
        currentKey = m[1].trim();
        map[currentKey] = (m[2] || '').trim();
      } else if (currentKey) {
        map[currentKey] = `${map[currentKey]}\n${rawLine}`.trim();
      }
    }
    return map;
  }

  function detectAgentNodeCatalogKey(commandText: string, sourceKind: string): string | null {
    const lower = (commandText || '').toLowerCase();
    if (/\[node\s+agent\s+dashboard\]/i.test(lower) || /\[node_agent_dashboard_/i.test(lower)) return 'node_agent_dashboard';
    if (/\[node\s+dossier\s+partag[ée]\]/i.test(lower) || /\[node_dossier_partage_/i.test(lower)) return 'node_dossier_partage';
    if (/\[node\s+code\s+js\]/i.test(lower) || /\[node_code_js_/i.test(lower)) return 'node_code_js';
    if (/\[node\s+contexte\s+data\]/i.test(lower) || /\[node_contexte_data_/i.test(lower)) return 'node_contexte_data';
    if (/\[node\s+http\s+request\]/i.test(lower) || /\[node_http_request_/i.test(lower)) return 'node_http_request';
    if (/\[node\s+agent\s+skill\s+office\]/i.test(lower) || /\[node_agent_skill_office_/i.test(lower) || /skill_office_anthropic\]/i.test(lower)) return 'node_agent_skill_office';
    if (/\[node\s+llm\s+google\]/i.test(lower) || /\[node_llm_google_/i.test(lower)) return 'node_llm_google';
    if (/\[node\s+agent\s+python\s+repl\]/i.test(lower) || /\[node_python_repl_/i.test(lower)) return 'node_python_repl';
    if (/\[node\s+agent\s+websearch\]/i.test(lower) || /\[node_agent_websearch_/i.test(lower)) return 'node_agent_websearch';
    if (/\[node\s+agent\s+revue\s+manager\]/i.test(lower) || /\[node_revue_manager_/i.test(lower) || /\[checklist_revue_manager\]/i.test(lower)) return 'node_revue_manager';
    if (/\[node\s+trigger\]/i.test(lower) || /\[node_trigger_/i.test(lower)) return 'node_trigger';
    if (/\[node\s+schedule\]/i.test(lower) || /\[node_schedule_/i.test(lower)) return 'node_schedule';
    if (/\[node\s+relance\s+audit[ée]?\]/i.test(lower) || /\[node_relance_audite_/i.test(lower)) return 'node_relance_audite';
    if (/\[node\s+email\]/i.test(lower) || /\[node_email_/i.test(lower)) return 'node_email';
    if (/\[data\s+prompt\]/i.test(lower) && /llm direct serveur/i.test(lower)) return 'node_llm_google';
    if (sourceKind === 'agent_node') return 'node_llm_google';
    return null;
  }

  function loadAnthropicOfficeSkillSpec(
    skillSelection: string,
    exampleDocLabel: string,
    prepared?: ClaraverseProcessedAttachment[]
  ): { skillId: 'docx' | 'xlsx' | 'pptx' | 'pdf'; skillSourcePath: string; skillInstructions: string } {
    const selLower = (skillSelection || '').toLowerCase();
    const docNamesLower = `${exampleDocLabel || ''} ${(prepared || []).map((a) => `${a.name} ${a.type}`).join(' ')}`.toLowerCase();

    let skillId: 'docx' | 'xlsx' | 'pptx' | 'pdf' = 'docx';
    if (selLower.startsWith('xlsx')) {
      skillId = 'xlsx';
    } else if (selLower.startsWith('pptx')) {
      skillId = 'pptx';
    } else if (selLower.startsWith('pdf')) {
      skillId = 'pdf';
    } else if (selLower.startsWith('docx')) {
      skillId = 'docx';
    } else {
      // Auto detection from attached example document
      if (/\.(xlsx?|xlsm|xlsb|csv)\b/.test(docNamesLower) || /\bexcel\b/.test(docNamesLower)) {
        skillId = 'xlsx';
      } else if (/\.(pptx?|ppt)\b/.test(docNamesLower)) {
        skillId = 'pptx';
      } else if (/\.pdf\b/.test(docNamesLower)) {
        skillId = 'pdf';
      } else {
        skillId = 'docx';
      }
    }

    const readSafe = (relPath: string): string => {
      try {
        const full = path.join(CURRENT_DIRNAME, relPath);
        if (fs.existsSync(full)) {
          return fs.readFileSync(full, 'utf8');
        }
      } catch {
        // Fallback below
      }
      return '';
    };

    if (skillId === 'docx') {
      const anthropicDocxSkill = readSafe('skills/docx/SKILL.md');
      const docxJsGuide = readSafe('skills/docx/docx-js.md');
      if (anthropicDocxSkill) {
        const combined = docxJsGuide ? `${anthropicDocxSkill.slice(0, 6500)}\n\n--- Extraits docx-js.md ---\n${docxJsGuide.slice(0, 4000)}` : anthropicDocxSkill.slice(0, 8500);
        return {
          skillId: 'docx',
          skillSourcePath: 'skills/docx/SKILL.md',
          skillInstructions: combined,
        };
      }
    }

    const coworkSkillsMd = readSafe('assistant/cowork/cowork-skills.md');
    if (coworkSkillsMd) {
      const marker = `id: ${skillId}`;
      const startIdx = coworkSkillsMd.indexOf(marker);
      if (startIdx >= 0) {
        const nextSep = coworkSkillsMd.indexOf('\nid: ', startIdx + marker.length);
        const section = (nextSep >= 0 ? coworkSkillsMd.slice(startIdx, nextSep) : coworkSkillsMd.slice(startIdx)).slice(0, 6500);
        return {
          skillId,
          skillSourcePath: `assistant/cowork/cowork-skills.md#${skillId}`,
          skillInstructions: section,
        };
      }
    }

    return {
      skillId,
      skillSourcePath: `skills/${skillId}/SKILL.md`,
      skillInstructions: `Anthropic Office Skill (${skillId.toUpperCase()}): Reproduire fidèlement la structure hiérarchique, les titres, les tableaux et le formatage du document exemple en injectant les données JSON d'entrée.`,
    };
  }

  function buildAttachmentsPromptContext(prepared?: ClaraverseProcessedAttachment[]): string {
    if (!prepared || prepared.length === 0) return '';
    return prepared
      .map((att, idx) => {
        const snippet = (att.extractedText || '').replace(/\s+/g, ' ').trim().slice(0, 4500);
        return `Document ${idx + 1}: ${att.name} (${att.type || 'fichier'})\nExtrait:\n${snippet || '(contenu binaire ou vide)'}`;
      })
      .join('\n\n');
  }

  function resolveJsonInputForAgent(previousJson: unknown, prevContext: string): unknown {
    if (previousJson !== undefined && previousJson !== null) {
      return previousJson;
    }
    const trimmed = (prevContext || '').trim();
    if (!trimmed) return {};
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.parse(trimmed) as unknown;
      } catch {
        // Fallback below
      }
    }
    const fenced = trimmed.match(/```json\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1].trim()) as unknown;
      } catch {
        // Fallback below
      }
    }
    return { rawText: trimmed };
  }

  function buildDeterministicDashboardFromJson(rawJson: unknown, title: string, libPref: string): Record<string, unknown> {
    const preferredEngine = libPref.toLowerCase().startsWith('recharts') ? 'recharts' : libPref.toLowerCase().startsWith('d3') ? 'd3' : 'both';

    // Extract array of objects from JSON if nested under common wrapper keys
    let records: Array<Record<string, unknown>> = [];
    const pickArray = (val: unknown, depth = 0): Array<Record<string, unknown>> | null => {
      if (depth > 3 || !val) return null;
      if (Array.isArray(val)) {
        const objRows = val.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && !Array.isArray(r));
        if (objRows.length > 0) return objRows;
        return null;
      }
      if (typeof val === 'object') {
        const obj = val as Record<string, unknown>;
        for (const k of ['data', 'items', 'rows', 'results', 'records', 'sample', 'cumulativeSteps']) {
          if (obj[k] !== undefined) {
            const found = pickArray(obj[k], depth + 1);
            if (found) return found;
          }
        }
        for (const childVal of Object.values(obj)) {
          const found = pickArray(childVal, depth + 1);
          if (found) return found;
        }
      }
      return null;
    };

    records = pickArray(rawJson) || [];
    if (records.length === 0 && rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)) {
      const obj = rawJson as Record<string, unknown>;
      const kvRows: Array<Record<string, unknown>> = [];
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          kvRows.push({ Indicateur: k, Valeur: v });
        } else if (Array.isArray(v)) {
          kvRows.push({ Indicateur: k, Valeur: v.length });
        } else if (v && typeof v === 'object') {
          kvRows.push({ Indicateur: k, Valeur: Object.keys(v as Record<string, unknown>).length });
        }
      }
      records = kvRows;
    }

    if (records.length === 0) {
      records = [{ Rubrique: 'Données reçues', Volume: typeof rawJson === 'string' ? rawJson.length : 1 }];
    }

    const sampleKeys = Array.from(new Set(records.slice(0, 20).flatMap((r) => Object.keys(r || {}))));
    const toNum = (v: unknown): number | null => {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string' && /^[\s+-]*\d[\d\s.,]*$/.test(v.trim())) {
        const parsed = Number(v.replace(/\s+/g, '').replace(',', '.'));
        return Number.isFinite(parsed) ? parsed : null;
      }
      return null;
    };

    const numericKeys = sampleKeys.filter((k) => records.slice(0, 15).some((r) => toNum(r[k]) !== null)).slice(0, 3);
    const labelKey = sampleKeys.find((k) => !numericKeys.includes(k)) || sampleKeys[0] || 'label';
    const effectiveNumKeys = numericKeys.length > 0 ? numericKeys : ['_count'];

    const chartRows = records.slice(0, 20).map((row, idx) => {
      const item: Record<string, string | number> = {
        [labelKey]: String(row[labelKey] ?? `Ligne ${idx + 1}`).slice(0, 28),
      };
      if (numericKeys.length === 0) {
        item._count = 1;
      } else {
        for (const nk of numericKeys) {
          item[nk] = toNum(row[nk]) ?? 0;
        }
      }
      return item;
    });

    const primaryMetricKey = effectiveNumKeys[0];
    const primaryValues = chartRows.map((r) => Number(r[primaryMetricKey] || 0));
    const sumPrimary = primaryValues.reduce((a, b) => a + b, 0);
    const maxPrimary = primaryValues.length > 0 ? Math.max(...primaryValues) : 0;
    const avgPrimary = primaryValues.length > 0 ? sumPrimary / primaryValues.length : 0;

    const palette = ['#0ea5e9', '#8b5cf6', '#10b981', '#f59e0b'];
    const series = effectiveNumKeys.map((k, idx) => ({
      key: k,
      label: k === '_count' ? 'Occurrences' : k,
      color: palette[idx % palette.length],
    }));

    return {
      title: title || 'Dashboard Data Visualisation',
      subtitle: `${records.length} enregistrement(s) analysé(s) depuis les données JSON précédentes`,
      preferredEngine,
      kpis: [
        { label: 'Enregistrements', value: records.length, sublabel: 'Source JSON précédente', tone: 'neutral' },
        { label: `Total (${primaryMetricKey === '_count' ? 'Volume' : primaryMetricKey})`, value: Math.round(sumPrimary * 100) / 100, tone: 'positive' },
        { label: 'Moyenne', value: Math.round(avgPrimary * 100) / 100, tone: 'neutral' },
        { label: 'Maximum détecté', value: Math.round(maxPrimary * 100) / 100, tone: 'warning' },
      ],
      charts: [
        {
          id: 'chart_recharts_main',
          title: `Analyse Recharts par ${labelKey}`,
          subtitle: `Métriques : ${series.map((s) => s.label).join(', ')}`,
          library: 'recharts',
          chartType: 'bar',
          xKey: labelKey,
          series,
          data: chartRows,
        },
        {
          id: 'chart_d3_distribution',
          title: `Répartition D3.js (${series[0].label})`,
          subtitle: 'Vue interactive D3 (Barres, Donut, Treemap)',
          library: 'd3',
          chartType: chartRows.length <= 8 ? 'pie' : 'treemap',
          xKey: labelKey,
          series: [series[0]],
          data: chartRows,
        },
      ],
      insights: [
        `Jeu de données structuré sur ${records.length} ligne(s) avec l’axe principal « ${labelKey} ».`,
        `Indicateur dominant « ${series[0].label} » : total cumulé de ${new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2 }).format(sumPrimary)} (max ${new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2 }).format(maxPrimary)}).`,
      ],
      rawDataset: records.slice(0, 40),
    };
  }

  async function executeAgentNodeServer(params: { catalogKey: string; commandText: string; previousContext?: string; previousJson?: unknown; nodeName?: string; preparedAttachments?: ClaraverseProcessedAttachment[]; currentUser: StoredUser; softwareId?: string; trackingBaseUrl?: string; customBaseUrl?: string }): Promise<{ content: string; metadata: Record<string, unknown> } | null> {
    const vars = parseTaggedVariablesFromCommand(params.commandText);
    const getVar = (suffix: string, fallback = '') => {
      const exact = Object.entries(vars).find(([k]) => k.toLowerCase().endsWith(suffix.toLowerCase()) || k.toLowerCase() === suffix.toLowerCase());
      return exact ? exact[1].trim() : fallback;
    };

    const attachmentsContext = buildAttachmentsPromptContext(params.preparedAttachments);
    const prevContext = (params.previousContext || '').trim();
    const ai = getGeminiServerClient();

    if (params.catalogKey === 'node_trigger') {
      const typeDecl = getVar('Type_declencheur', 'Manuel / Lancement séquence');
      const sourceEv = getVar('Evenement_source', 'Ouverture dossier de mission');
      const payload = getVar('Payload_initial', prevContext || 'Initialisation de la chaîne séquentielle.');
      const docNames = params.preparedAttachments?.map((a) => a.name).join(', ') || 'Aucune pièce jointe';
      const content = [`## ⚡ Déclencheur Workflow (${params.nodeName || 'Trigger'})`, '', '| Paramètre Trigger | Valeur configurée |', '|---|---|', `| **Type de déclencheur** | ${typeDecl} |`, `| **Événement source** | ${sourceEv} |`, `| **Documents transmis** | ${docNames} |`, `| **Horodatage** | ${new Date().toLocaleString('fr-FR')} |`, '', '### Contexte / Payload transmis aux étapes suivantes', payload].join('\n');
      return {
        content,
        metadata: { format: 'markdown', caseName: 'Trigger Node', routeKey: 'node_trigger', endpoint: '/api/workflow/execute-node#trigger' },
      };
    }

    if (params.catalogKey === 'node_schedule') {
      const freq = getVar('Frequence', 'Hebdomadaire (Lundi 08:00)');
      const cronExpr = getVar('Expression_CRON', '0 8 * * 1');
      const tz = getVar('Fuseau_horaire', 'UTC');
      const tachePlan = getVar('Tache_planifiee', 'Contrôle périodique automatisé et génération du livrable .doc.');
      const content = [`## 🗓️ Planification d’exécution (${params.nodeName || 'Schedule Node'})`, '', '| Propriété Schedule | Configuration |', '|---|---|', `| **Fréquence** | ${freq} |`, `| **Expression CRON** | \`${cronExpr}\` |`, `| **Fuseau horaire** | ${tz} |`, `| **Statut planification** | Actif · Prêt pour récurrence |`, '', '### Tâche planifiée', tachePlan, prevContext ? `\n### Contexte chaîné\n${prevContext}` : ''].filter(Boolean).join('\n');
      return {
        content,
        metadata: { format: 'markdown', caseName: 'Schedule Node', routeKey: 'node_schedule', endpoint: '/api/workflow/execute-node#schedule' },
      };
    }

    if (params.catalogKey === 'node_llm_google') {
      if (!ai) {
        return {
          content: '⚠️ **Clé Google AI Studio (`GEMINI_API_KEY`) non configurée côté serveur.**\n\nAjoutez `GEMINI_API_KEY` dans **Paramètres > Secrets** de l’application puis relancez ce node LLM.',
          metadata: {
            format: 'error',
            caseName: 'Google AI Studio (Gemini)',
            routeKey: 'node_llm_google',
            endpoint: 'https://generativelanguage.googleapis.com',
            error: 'GEMINI_API_KEY manquante dans l’environnement serveur (Paramètres > Secrets).',
          },
        };
      }
      const tache = getVar('Tache', params.commandText);
      const formatSortie = getVar('Format_sortie', 'Rapport Markdown structuré + Tableaux');
      const requestedModel = getVar('Modele_Gemini', 'gemini-4-hydrogen');
      const modelId = requestedModel === 'gemini-4.5-pro' ? 'gemini-4.5-pro' : 'gemini-4-hydrogen';

      const promptParts = ['Tu es un auditeur interne & expert-comptable senior utilisant E-audit Pro.', `Tâche demandée ([Tache]) :\n${tache}`, `Format de restitution attendu : ${formatSortie} (Markdown propre avec titres ## et tableaux | ... | modélisables en document Word .doc).`, prevContext ? `Contexte issu des étapes précédentes :\n${prevContext}` : '', attachmentsContext ? `Contenu des pièces jointes :\n${attachmentsContext}` : ''].filter(Boolean).join('\n\n---\n\n');

      try {
        const resp = await ai.models.generateContent({
          model: modelId,
          contents: promptParts,
        });
        const text = (resp.text || '').trim();
        if (!text) {
          return {
            content: 'Aucune réponse textuelle retournée par le modèle Gemini.',
            metadata: { format: 'error', caseName: `Gemini (${modelId})`, routeKey: 'node_llm_google', error: 'Réponse Gemini vide.' },
          };
        }
        return {
          content: text,
          metadata: { format: 'markdown', caseName: `Gemini (${modelId})`, routeKey: 'node_llm_google', endpoint: 'server/@google/genai' },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Erreur appel Google GenAI SDK';
        return {
          content: `❌ **Erreur Gemini (${modelId}) :** ${errMsg}`,
          metadata: { format: 'error', caseName: `Gemini (${modelId})`, routeKey: 'node_llm_google', error: errMsg },
        };
      }
    }

    if (params.catalogKey === 'node_agent_websearch') {
      if (!ai) {
        return {
          content: '⚠️ **Clé Google AI Studio (`GEMINI_API_KEY`) requise pour Agent Websearch (Google Search Grounding).**\n\nConfigurez `GEMINI_API_KEY` dans **Paramètres > Secrets** puis relancez la recherche.',
          metadata: {
            format: 'error',
            caseName: 'Agent Websearch (Google Search)',
            routeKey: 'node_agent_websearch',
            error: 'GEMINI_API_KEY manquante dans l’environnement serveur.',
          },
        };
      }
      const query = getVar('Tache', getVar('Requete_web', params.commandText));
      const refDomain = getVar('Referentiel', 'IIA IPPF / COSO / ISA / SYSCOHADA');
      const prompt = ['Effectue une recherche web documentée sur le sujet suivant (sans inventer de références) :', `Requête : ${query}`, `Référentiel / Domaine prioritaire : ${refDomain}`, prevContext ? `Contexte anonymisé :\n${prevContext.slice(0, 800)}` : '', 'Restitue une synthèse claire en français avec tableaux comparatifs et recommandations d’audit.'].filter(Boolean).join('\n\n');

      try {
        const resp = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: prompt,
          config: { tools: [{ googleSearch: {} }] },
        });
        const baseText = (resp.text || '').trim();
        const chunks = (resp as unknown as { candidates?: Array<{ groundingMetadata?: { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> } }> }).candidates?.[0]?.groundingMetadata?.groundingChunks || [];
        const links = chunks
          .map((c) => c.web)
          .filter((w): w is { uri: string; title?: string } => Boolean(w?.uri))
          .slice(0, 8);
        const sourcesBlock = links.length > 0 ? `\n\n### 🔗 Sources Web vérifiées\n${links.map((l, idx) => `${idx + 1}. [${l.title || l.uri}](${l.uri})`).join('\n')}` : '';
        return {
          content: `${baseText}${sourcesBlock}`.trim(),
          metadata: { format: 'markdown', caseName: 'Agent Websearch (Google Search)', routeKey: 'node_agent_websearch', endpoint: 'server/@google/genai#googleSearch' },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Erreur Agent Websearch';
        return {
          content: `❌ **Erreur Agent Websearch :** ${errMsg}`,
          metadata: { format: 'error', caseName: 'Agent Websearch', routeKey: 'node_agent_websearch', error: errMsg },
        };
      }
    }

    if (params.catalogKey === 'node_python_repl') {
      const tache = getVar('Tache', params.commandText);
      const libs = getVar('Librairies_cibles', 'pandas, numpy, scipy');
      const scriptInit = getVar('Script_optionnel', '');

      if (ai) {
        const prompt = ['Tu es un Agent Data Analyst Python REPL spécialisé en audit financier et analytique.', `Tâche à exécuter ([Tache]) :\n${tache}`, `Librairies autorisées : ${libs}`, scriptInit ? `Script Python fourni en amorce :\n\`\`\`python\n${scriptInit}\n\`\`\`` : '', prevContext ? `Données / contexte précédent :\n${prevContext}` : '', attachmentsContext ? `Jeux de données & pièces jointes :\n${attachmentsContext}` : '', 'Produis impérativement :\n1. Un bloc ```python ... ``` complet, propre et exécutable répondant à la tâche.\n2. Des tableaux Markdown (| ... |) présentant les résultats calculés et anomalies détectées sur les données disponibles.']
          .filter(Boolean)
          .join('\n\n---\n\n');

        try {
          const resp = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: prompt,
          });
          return {
            content: (resp.text || '').trim(),
            metadata: { format: 'markdown', caseName: 'Agent Python REPL (Gemini)', routeKey: 'node_python_repl', endpoint: 'server/@google/genai#python_repl' },
          };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Erreur Agent Python REPL';
          return {
            content: `❌ **Erreur Agent Python REPL :** ${errMsg}`,
            metadata: { format: 'error', caseName: 'Agent Python REPL', routeKey: 'node_python_repl', error: errMsg },
          };
        }
      }

      return {
        content: '⚠️ **Clé Google AI Studio (`GEMINI_API_KEY`) requise côté serveur pour l’Agent Python REPL.**\n\nConfigurez `GEMINI_API_KEY` dans **Paramètres > Secrets** afin de générer et exécuter l’analyse Python correspondant à `[Tache]`.',
        metadata: {
          format: 'error',
          caseName: 'Agent Python REPL',
          routeKey: 'node_python_repl',
          error: 'GEMINI_API_KEY manquante dans l’environnement serveur (Paramètres > Secrets).',
        },
      };
    }

    if (params.catalogKey === 'node_revue_manager') {
      const checklistRaw = vars['CHECKLIST_REVUE_MANAGER'] || '';
      let checklistArr: Array<{ ordre: number; critere: string; obligatoire: boolean }> = [];
      try {
        const parsed = JSON.parse(checklistRaw);
        if (Array.isArray(parsed)) checklistArr = parsed;
      } catch {
        // Fallback if empty
      }
      const roleSup = getVar('Role_superviseur', 'Manager Audit / Directeur de mission');
      const politique = getVar('Politique_validation', 'Strict : 100% des points obligatoires requis');
      const consigne = getVar('Tache', 'Contrôler chaque point de la checklist ci-dessous.');

      if (ai) {
        const checklistText = checklistArr.length > 0 ? checklistArr.map((c) => `${c.ordre}. [${c.obligatoire ? 'OBLIGATOIRE' : 'RECOMMANDÉ'}] ${c.critere}`).join('\n') : '1. Exhaustivité du périmètre\n2. Traçabilité des preuves\n3. Clarté des constats & recommandations';
        const prompt = [`Tu agis en qualité de ${roleSup} réalisant une Revue Manager d’audit.`, `Politique d’acceptation : ${politique}`, `Consigne : ${consigne}`, `Checklist à respecter impérativement :\n${checklistText}`, prevContext ? `Livrables à évaluer :\n${prevContext}` : '', attachmentsContext ? `Pièces jointes du dossier :\n${attachmentsContext}` : '', 'Restitue impérativement :\n1. Un tableau Markdown de contrôle de la checklist avec colonnes : `| N° | Critère Checklist | Obligatoire | Verdict (Conforme / Réserve / Non conforme) | Justification & Action corrective |`\n2. Une décision globale de supervision et les points à corriger avant signature.']
          .filter(Boolean)
          .join('\n\n---\n\n');

        try {
          const resp = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: prompt,
          });
          return {
            content: (resp.text || '').trim(),
            metadata: { format: 'markdown', caseName: 'Agent Revue Manager (Checklist)', routeKey: 'node_revue_manager', endpoint: 'server/@google/genai#revue_manager' },
          };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Erreur Agent Revue Manager';
          return {
            content: `❌ **Erreur Agent Revue Manager :** ${errMsg}`,
            metadata: { format: 'error', caseName: 'Agent Revue Manager', routeKey: 'node_revue_manager', error: errMsg },
          };
        }
      }

      // Fallback toward real Case 20 (revue_manager) n8n route if GEMINI_API_KEY is not set
      const case20Prompt = `${params.commandText}\nRevue manager\n[Politique] = ${politique}\n${prevContext ? `[Contexte] = ${prevContext}` : ''}`;
      return await executeWorkflow(params.currentUser, case20Prompt, 'n8n', params.preparedAttachments, params.softwareId, {
        jobId: '',
        trackingBaseUrl: params.trackingBaseUrl,
        customBaseUrl: params.customBaseUrl,
      });
    }

    if (params.catalogKey === 'node_relance_audite') {
      const cible = getVar('Audite_cible', 'Direction Auditée');
      const niveau = getVar('Niveau_relance', 'Relance 1 · Rappel courtois');
      const echeance = getVar('Echeance', 'Sous 5 jours ouvrés');
      const tache = getVar('Tache', 'Relancer les pièces justificatives et plans d’action en retard.');

      if (ai) {
        const prompt = ['Rédige une note et un tableau de relance professionnelle à destination de l’audité (formatable en document Word .doc).', `Destinataire : ${cible} | Niveau : ${niveau} | Nouvelle échéance : ${echeance}`, `Consignes : ${tache}`, prevContext ? `Points ouverts issus des étapes précédentes :\n${prevContext}` : '', attachmentsContext ? `Pièces jointes :\n${attachmentsContext}` : ''].filter(Boolean).join('\n\n');
        try {
          const resp = await ai.models.generateContent({ model: 'gemini-4-hydrogen', contents: prompt });
          const text = (resp.text || '').trim();
          if (text) {
            return {
              content: text,
              metadata: { format: 'markdown', caseName: 'Relance Audité', routeKey: 'node_relance_audite', endpoint: 'server/@google/genai#relance' },
            };
          }
        } catch (relErr) {
          console.warn('[Agent Relance] Fallback template after Gemini error:', relErr);
        }
      }

      const content = [`## 🔔 Note de relance — ${cible}`, '', '| Paramètre de relance | Détail |', '|---|---|', `| **Destinataire** | ${cible} |`, `| **Niveau de relance** | ${niveau} |`, `| **Nouvelle échéance** | ${echeance} |`, '', '### Objet & éléments attendus', tache, prevContext ? `\n### Points en attente issus du workflow\n${prevContext}` : '', `\n### Projet de message de relance\nMadame, Monsieur,\n\nDans le cadre de la mission d’audit en cours (${niveau}), nous vous prions de bien vouloir nous transmettre les éléments ci-dessus au plus tard **${echeance}**.\n\nCordialement,\nL’équipe d’audit.`].filter(Boolean).join('\n');

      return {
        content,
        metadata: { format: 'markdown', caseName: 'Relance Audité', routeKey: 'node_relance_audite', endpoint: '/api/workflow/execute-node#relance' },
      };
    }

    if (params.catalogKey === 'node_email') {
      const to = getVar('Destinataire', 'direction.auditee@entreprise.com');
      const cc = getVar('Copie_CC', '');
      const objet = getVar('Objet', '[E-Audit] Transmission de livrable');
      const ton = getVar('Ton', 'Institutionnel & Constructif');
      const tache = getVar('Tache', 'Synthétiser les travaux de la séquence.');

      if (ai) {
        const prompt = ['Rédige un brouillon d’email d’audit complet, clair et prêt à envoyer.', `À : ${to}${cc ? ` | CC : ${cc}` : ''} | Objet : ${objet} | Ton : ${ton}`, `Instructions : ${tache}`, prevContext ? `Contenu de l’étape précédente à synthétiser :\n${prevContext}` : '', attachmentsContext ? `Pièces jointes mentionnées :\n${attachmentsContext}` : ''].filter(Boolean).join('\n\n');
        try {
          const resp = await ai.models.generateContent({ model: 'gemini-4-hydrogen', contents: prompt });
          const text = (resp.text || '').trim();
          if (text) {
            return {
              content: text,
              metadata: { format: 'markdown', caseName: 'Email Node', routeKey: 'node_email', endpoint: 'server/@google/genai#email' },
            };
          }
        } catch (emailErr) {
          console.warn('[Agent Email] Fallback template after Gemini error:', emailErr);
        }
      }

      const content = ['## ✉️ Brouillon d’email généré', '', '| Champ | Valeur |', '|---|---|', `| **À** | ${to} |`, cc ? `| **CC** | ${cc} |` : null, `| **Objet** | ${objet} |`, `| **Ton** | ${ton} |`, '', '### Corps du message', 'Bonjour,', '', tache, prevContext ? `\n**Synthèse des résultats :**\n${prevContext}` : '', '', 'Vous trouverez ci-joint le livrable Word (.doc) modélisé depuis notre espace de workflow.', '', 'Bien cordialement,'].filter((x) => x !== null).join('\n');

      return {
        content,
        metadata: { format: 'markdown', caseName: 'Email Node', routeKey: 'node_email', endpoint: '/api/workflow/execute-node#email' },
      };
    }

    if (params.catalogKey === 'node_agent_skill_office') {
      if (!ai) {
        return {
          content: '⚠️ **Clé Google AI Studio (`GEMINI_API_KEY`) requise côté serveur pour l’Agent Skill Office (Anthropic).**\n\nConfigurez `GEMINI_API_KEY` dans **Paramètres > Secrets** puis relancez ce node.',
          metadata: {
            format: 'error',
            caseName: 'Agent Skill Office (Anthropic)',
            routeKey: 'node_agent_skill_office',
            error: 'GEMINI_API_KEY manquante dans l’environnement serveur.',
          },
        };
      }

      const skillChoice = getVar('Skill_office_anthropic', 'Auto (détecté selon le document exemple)');
      const rawJsonVar = getVar('Input_json_precedent', '{{etape_precedente_json}}');
      const exampleDocVar = getVar('Document_format_exemple', '{{document_exemple_joint}}');
      const userAdditionalContext = getVar('Contexte_additionnel_utilisateur', '');
      const modelingMode = getVar('Mode_modelisation_skill', 'Modéliser les données JSON selon la structure exacte du document exemple');
      const requestedModel = getVar('Modele_Gemini', 'gemini-4-hydrogen');
      const modelId = requestedModel === 'gemini-4.5-pro' ? 'gemini-4.5-pro' : 'gemini-4-hydrogen';

      // 1. Resolve JSON input from previous step (or manually pasted JSON)
      const hasManualJson = Boolean(rawJsonVar && rawJsonVar !== '{{etape_precedente_json}}');
      const prevJsonText = params.previousJson !== undefined && params.previousJson !== null ? JSON.stringify(params.previousJson, null, 2).slice(0, 24000) : '';
      const inputJsonBlock = [hasManualJson ? rawJsonVar : '', prevJsonText || (prevContext && prevContext !== rawJsonVar ? prevContext : '')].filter(Boolean).join('\n\n');

      // 2. Resolve example format document(s) from TreeView attachments + reference examples preserving layout/tables
      const exampleAttachmentsFormatted = (params.preparedAttachments || [])
        .map((att, idx) => {
          const rawText = (att.extractedText || '').trim().slice(0, 8000);
          const tablesPreview = att.tables && att.tables.length > 0 ? `\nTableaux structurés extraits:\n${JSON.stringify(att.tables.slice(0, 6), null, 2).slice(0, 4500)}` : att.sheets ? `\nFeuilles Excel extraites:\n${JSON.stringify(att.sheets, null, 2).slice(0, 4500)}` : '';
          return `### Document Format Exemple ${idx + 1} : ${att.name} (${att.type || 'fichier'})\n${rawText || '(contenu textuel vide)'}${tablesPreview}`;
        })
        .join('\n\n');

      const referenceExamplesList = Object.entries(vars)
        .filter(([k]) => /^Exemple de reference/i.test(k))
        .map(([k, v]) => `- ${k} : ${v}`)
        .join('\n');

      const exampleDocLabel = exampleDocVar && exampleDocVar !== '{{document_exemple_joint}}' ? exampleDocVar : (params.preparedAttachments || []).map((a) => a.name).join(', ') || 'Aucun fichier joint';

      // 3. Load Anthropic Office skill specification from project root (skills/docx/SKILL.md or cowork-skills.md)
      const loadedSkill = loadAnthropicOfficeSkillSpec(skillChoice, exampleDocLabel, params.preparedAttachments);

      const promptParts = [
        `Tu es un Agent Skill Office spécialisé en modélisation documentaire (format ${loadedSkill.skillId.toUpperCase()}) utilisant les spécifications officielles Anthropic présentes dans le dépôt (${loadedSkill.skillSourcePath}).`,
        `## 1. Spécification de la Skill Office Anthropic (${loadedSkill.skillSourcePath})\n${loadedSkill.skillInstructions}`,
        `## 2. Mode de modélisation demandé\n${modelingMode}`,
        `## 3. Input : Données JSON de l'étape précédente à modéliser\n${inputJsonBlock || '(Aucune donnée JSON reçue de l’étape précédente — utiliser les exemples ou signaler les champs manquants sans inventer de chiffres.)'}`,
        `## 4. Contexte : Document représentant le format exemple (${exampleDocLabel})\n${exampleAttachmentsFormatted || '(Aucun fichier binaire joint — se référer aux exemples de référence ci-dessous ou au nom du format exemple.)'}${referenceExamplesList ? `\n\nExemples de référence TreeView :\n${referenceExamplesList}` : ''}`,
        userAdditionalContext ? `## 5. Contexte additionnel fourni par l'utilisateur\n${userAdditionalContext}` : '',
        [
          '## Consignes strictes de restitution',
          `1. Analyse la structure exacte du document format exemple (titres, sous-sections, colonnes de tableaux, libellés, ordre des rubriques, ton et conventions de présentation).`,
          `2. Injecte et modélise les données JSON issues de l'étape précédente à l'intérieur de cette structure exacte (sans perdre d'informations et sans inventer de données absentes du JSON ou du contexte utilisateur).`,
          `3. Restitue le livrable modélisé en Markdown propre (titres ## / ###, tableaux | ... |) prêt pour l'export natif Office (${loadedSkill.skillId === 'xlsx' ? '.xlsx' : '.doc'}) dans Slide Menu D.`,
          modelingMode.toLowerCase().includes('script')
            ? `4. Ajoute à la fin un bloc de code exécutable (${loadedSkill.skillId === 'xlsx' ? 'JavaScript ExcelJS' : loadedSkill.skillId === 'pptx' ? 'JavaScript PptxGenJS' : 'JavaScript docx-js conforme à skills/docx/docx-js.md'}) reproduisant ce document avec les mêmes données.`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
      ]
        .filter(Boolean)
        .join('\n\n---\n\n');

      try {
        const resp = await ai.models.generateContent({
          model: modelId,
          contents: promptParts,
        });
        const text = (resp.text || '').trim();
        if (!text) {
          return {
            content: 'Aucune réponse retournée par l’Agent Skill Office.',
            metadata: {
              format: 'error',
              caseName: `Agent Skill Office (${loadedSkill.skillId.toUpperCase()})`,
              routeKey: 'node_agent_skill_office',
              error: 'Réponse Gemini vide.',
            },
          };
        }
        return {
          content: text,
          metadata: {
            format: 'markdown',
            caseName: `Agent Skill Office (${loadedSkill.skillId.toUpperCase()} · Anthropic)`,
            routeKey: 'node_agent_skill_office',
            endpoint: `server/@google/genai#${loadedSkill.skillSourcePath}`,
            skillId: loadedSkill.skillId,
            skillSourcePath: loadedSkill.skillSourcePath,
          },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Erreur Agent Skill Office';
        return {
          content: `❌ **Erreur Agent Skill Office (${loadedSkill.skillId.toUpperCase()}) :** ${errMsg}`,
          metadata: {
            format: 'error',
            caseName: `Agent Skill Office (${loadedSkill.skillId.toUpperCase()})`,
            routeKey: 'node_agent_skill_office',
            error: errMsg,
          },
        };
      }
    }

    if (params.catalogKey === 'node_code_js') {
      const scriptJs = getVar('Script_JS', 'return json;');
      const timeoutNum = Math.max(100, Math.min(5000, Number(getVar('Timeout_ms', '3000')) || 3000));
      const formatSortie = getVar('Format_sortie', 'JSON structuré + Aperçu lisible');
      const inputJson = resolveJsonInputForAgent(params.previousJson, prevContext);
      const itemsList = Array.isArray(inputJson) ? inputJson : [inputJson];
      const logs: string[] = [];

      const sandbox = {
        json: inputJson,
        $json: inputJson,
        items: itemsList,
        $input: {
          all: () => itemsList,
          first: () => itemsList[0],
          item: { json: inputJson },
        },
        rawContext: prevContext,
        console: {
          log: (...args: unknown[]) => logs.push(args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')),
          warn: (...args: unknown[]) => logs.push(`[WARN] ${args.map((a) => String(a)).join(' ')}`),
          error: (...args: unknown[]) => logs.push(`[ERR] ${args.map((a) => String(a)).join(' ')}`),
        },
        JSON,
        Math,
        Date,
        Object,
        Array,
        String,
        Number,
        Boolean,
        Map,
        Set,
        RegExp,
      };

      try {
        const wrapped = `(function() {\n${scriptJs}\n})()`;
        const script = new vm.Script(wrapped);
        const outputVal = script.runInNewContext(sandbox, { timeout: timeoutNum });
        const safeJson = sanitizeRawN8nJsonForMetadata(outputVal ?? null);
        const pretty = JSON.stringify(safeJson ?? null, null, 2) || 'null';

        let content = '';
        if (formatSortie.includes('JSON brut')) {
          content = `\`\`\`json\n${pretty.slice(0, 32000)}\n\`\`\``;
        } else if (formatSortie.includes('Tableau Markdown') && Array.isArray(safeJson) && safeJson.length > 0 && typeof safeJson[0] === 'object') {
          const rows = safeJson.slice(0, 30) as Array<Record<string, unknown>>;
          const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r || {})))).slice(0, 10);
          const header = `| ${cols.join(' | ')} |`;
          const sep = `| ${cols.map(() => '---').join(' | ')} |`;
          const body = rows.map((r) => `| ${cols.map((c) => String(r[c] ?? '').replace(/\|/g, '\\|').slice(0, 80)).join(' | ')} |`).join('\n');
          content = [`## 💻 Code JavaScript exécuté (${params.nodeName || 'Node Code JS'})`, '', `${header}\n${sep}\n${body}`, '', `<details><summary>JSON de sortie (${rows.length} éléments)</summary>\n\n\`\`\`json\n${pretty.slice(0, 18000)}\n\`\`\`\n</details>`].join('\n');
        } else {
          content = [
            `## 💻 Code JavaScript exécuté (${params.nodeName || 'Node Code JS'})`,
            '',
            logs.length > 0 ? `**Console :**\n\`\`\`\n${logs.slice(0, 20).join('\n')}\n\`\`\`\n` : '',
            '**Sortie JSON retournée au node suivant :**',
            `\`\`\`json\n${pretty.slice(0, 24000)}\n\`\`\``,
          ]
            .filter(Boolean)
            .join('\n');
        }

        return {
          content,
          metadata: {
            format: 'markdown',
            caseName: 'Node Code JS',
            routeKey: 'node_code_js',
            endpoint: 'server/node:vm',
            rawN8nJson: safeJson,
          },
        };
      } catch (vmErr) {
        const msg = vmErr instanceof Error ? vmErr.message : String(vmErr);
        return {
          content: `❌ **Erreur d’exécution JavaScript (${params.nodeName || 'Node Code JS'}) :** \`${msg}\``,
          metadata: {
            format: 'error',
            caseName: 'Node Code JS',
            routeKey: 'node_code_js',
            error: msg,
          },
        };
      }
    }

    if (params.catalogKey === 'node_contexte_data') {
      const modeCumul = getVar('Mode_cumul', 'Tous les nœuds précédents');
      const inclureMd = getVar('Inclure_resume_markdown', 'Oui (JSON brut + résumé Markdown)');
      const resolved = resolveJsonInputForAgent(params.previousJson, prevContext);
      const safeJson = sanitizeRawN8nJsonForMetadata(resolved);
      const pretty = JSON.stringify(safeJson ?? {}, null, 2) || '{}';

      const stepsArr = safeJson && typeof safeJson === 'object' && !Array.isArray(safeJson)
        ? ((Object.values(safeJson as Record<string, unknown>).find((v) => Array.isArray(v)) as Array<{ stepIndex?: number; label?: string; markdownSummary?: string }>) || [])
        : [];

      const tableRows = stepsArr
        .map((s) => `| ${s.stepIndex ?? '-'} | ${s.label || 'Node'} | ${inclureMd.startsWith('Oui') ? String(s.markdownSummary || '').replace(/\|/g, '\\|').slice(0, 120) : 'JSON inclus'} |`)
        .join('\n');

      const content = [
        `## 🧩 Contexte Data cumulé (${params.nodeName || 'Contexte Data'})`,
        '',
        `- **Périmètre :** ${modeCumul}`,
        `- **Nodes agrégés :** ${stepsArr.length}`,
        '',
        tableRows ? `| Étape | Node source | Aperçu |\n|---|---|---|\n${tableRows}\n` : '',
        '**Contexte JSON cumulé transmis aux étapes suivantes :**',
        `\`\`\`json\n${pretty.slice(0, 24000)}\n\`\`\``,
      ]
        .filter(Boolean)
        .join('\n');

      return {
        content,
        metadata: {
          format: 'markdown',
          caseName: 'Contexte Data (Cumul JSON)',
          routeKey: 'node_contexte_data',
          endpoint: 'server/context-aggregator',
          rawN8nJson: safeJson,
        },
      };
    }

    if (params.catalogKey === 'node_http_request') {
      const method = (getVar('Methode', 'GET') || 'GET').toUpperCase();
      const rawUrl = getVar('Url', '').trim();
      if (!rawUrl) {
        return {
          content: '⚠️ **URL manquante dans HTTP Request.** Renseignez une URL ou utilisez **Importer cURL** dans Configurer.',
          metadata: { format: 'error', caseName: 'HTTP Request', routeKey: 'node_http_request', error: 'URL requise.' },
        };
      }

      const urlCheck = validateSafeWebhookUrl(rawUrl);
      if (!urlCheck.ok) {
        return {
          content: `⛔ **URL bloquée (${rawUrl}) :** ${urlCheck.message}`,
          metadata: { format: 'error', caseName: 'HTTP Request', routeKey: 'node_http_request', error: urlCheck.message },
        };
      }

      const inputJson = resolveJsonInputForAgent(params.previousJson, prevContext);
      const serializedPrevJson = JSON.stringify(inputJson ?? {});

      let finalUrlObj: URL;
      try {
        finalUrlObj = new URL(rawUrl);
      } catch {
        return {
          content: `⚠️ **URL invalide :** \`${rawUrl}\``,
          metadata: { format: 'error', caseName: 'HTTP Request', routeKey: 'node_http_request', error: 'URL invalide.' },
        };
      }

      const queryJsonRaw = getVar('Query_params', '{}');
      try {
        const qp = JSON.parse(queryJsonRaw) as Record<string, unknown>;
        if (qp && typeof qp === 'object' && !Array.isArray(qp)) {
          for (const [k, v] of Object.entries(qp)) {
            if (k && v !== undefined && v !== null) {
              finalUrlObj.searchParams.set(k, String(v));
            }
          }
        }
      } catch {
        // Ignore malformed query JSON
      }

      const headers: Record<string, string> = {};
      const headersRaw = getVar('Headers', '{}');
      try {
        const parsedHeaders = JSON.parse(headersRaw) as Record<string, unknown>;
        if (parsedHeaders && typeof parsedHeaders === 'object' && !Array.isArray(parsedHeaders)) {
          for (const [k, v] of Object.entries(parsedHeaders)) {
            if (k && v !== undefined && v !== null) headers[k] = String(v);
          }
        }
      } catch {
        // Ignore malformed headers JSON
      }

      const authType = getVar('Auth_type', 'Aucun');
      const authVal = getVar('Auth_valeur', '').trim();
      if (authVal) {
        if (authType.startsWith('Bearer')) headers['Authorization'] = authVal.startsWith('Bearer ') ? authVal : `Bearer ${authVal}`;
        else if (authType.startsWith('Basic')) headers['Authorization'] = `Basic ${Buffer.from(authVal, 'utf8').toString('base64')}`;
        else if (authType.includes('API Key')) headers['X-API-Key'] = authVal;
      }

      const bodyType = getVar('Body_type', 'none').toLowerCase();
      let bodyText = getVar('Body', '');
      if (bodyText.includes('{{etape_precedente_json}}')) {
        bodyText = bodyText.replace(/\{\{etape_precedente_json\}\}/g, serializedPrevJson);
      }
      if (bodyType === 'json' && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/json';
      } else if (bodyType === 'form-urlencoded' && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }

      const timeoutMs = Math.max(1000, Math.min(120_000, Number(getVar('Timeout_ms', '30000')) || 30_000));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const canSendBody = method !== 'GET' && method !== 'HEAD' && bodyType !== 'none' && bodyText.trim().length > 0;
        const resp = await fetch(finalUrlObj.toString(), {
          method,
          headers,
          body: canSendBody ? bodyText : undefined,
          signal: controller.signal,
        });
        clearTimeout(timer);

        const rawRespText = await resp.text();
        let parsedResp: unknown = rawRespText;
        try {
          parsedResp = JSON.parse(rawRespText) as unknown;
        } catch {
          parsedResp = { status: resp.status, body: rawRespText };
        }

        const safeJson = sanitizeRawN8nJsonForMetadata(parsedResp);
        const pretty = JSON.stringify(safeJson ?? {}, null, 2) || '{}';

        return {
          content: [
            `## 🌐 HTTP Request (${method} ${resp.status} ${resp.statusText})`,
            '',
            `- **Endpoint :** \`${finalUrlObj.toString()}\``,
            `- **Statut HTTP :** \`${resp.status} ${resp.statusText}\``,
            '',
            '**Réponse JSON reçue :**',
            `\`\`\`json\n${pretty.slice(0, 26000)}\n\`\`\``,
          ].join('\n'),
          metadata: {
            format: resp.ok ? 'markdown' : 'error',
            caseName: `HTTP ${method} (${resp.status})`,
            routeKey: 'node_http_request',
            endpoint: finalUrlObj.toString(),
            rawN8nJson: safeJson,
            ...(resp.ok ? {} : { error: `HTTP ${resp.status} ${resp.statusText}` }),
          },
        };
      } catch (httpErr) {
        clearTimeout(timer);
        const msg = httpErr instanceof Error ? httpErr.message : String(httpErr);
        return {
          content: `❌ **Erreur HTTP Request (${method} ${rawUrl}) :** \`${msg}\``,
          metadata: { format: 'error', caseName: 'HTTP Request', routeKey: 'node_http_request', endpoint: rawUrl, error: msg },
        };
      }
    }

    if (params.catalogKey === 'node_dossier_partage') {
      const directionRaw = getVar('Direction', 'Output — Stocker dans le dossier partagé');
      const isInputMode = directionRaw.toLowerCase().startsWith('input');
      const folderName = getVar('Nom_dossier', 'Dossier Mission Audit Partagé').trim() || 'Dossier Mission Audit Partagé';
      const fileName = getVar('Nom_fichier', 'livrable_etape.json').trim() || 'livrable_etape.json';
      const emailsRaw = getVar('Emails_autorises', '');
      const authorizedEmails = parseAuthorizedEmailsInput(emailsRaw);
      const allowExternalUpload = !getVar('Autoriser_depot_externe', 'Oui').toLowerCase().startsWith('non');
      const contentMode = getVar('Contenu_source', 'Auto').toLowerCase();

      if (!store.sharedFolders) store.sharedFolders = [];
      let folder = store.sharedFolders.find((f) => f.ownerUserId === params.currentUser.id && f.name.toLowerCase() === folderName.toLowerCase());
      const now = Date.now();
      if (!folder) {
        folder = {
          id: `fld_${now}_${crypto.randomBytes(4).toString('hex')}`,
          shareToken: crypto.randomBytes(18).toString('base64url'),
          ownerUserId: params.currentUser.id,
          ownerEmail: (params.currentUser.email || '').trim().toLowerCase() || undefined,
          ownerDisplayName: getOwnerDisplayName(params.currentUser),
          name: folderName,
          authorizedEmails,
          allowExternalUpload,
          files: [],
          createdAt: now,
          updatedAt: now,
        };
        store.sharedFolders.push(folder);
      } else {
        if (authorizedEmails.length > 0) {
          folder.authorizedEmails = Array.from(new Set([...folder.authorizedEmails, ...authorizedEmails]));
        }
        folder.allowExternalUpload = allowExternalUpload;
        folder.updatedAt = now;
      }

      const baseShareOrigin = (params.trackingBaseUrl || '').replace(/\/+$/, '');
      const shareUrl = baseShareOrigin ? `${baseShareOrigin}/?sharedFolder=${encodeURIComponent(folder.shareToken)}` : `/?sharedFolder=${encodeURIComponent(folder.shareToken)}`;

      if (!isInputMode) {
        const inputJson = resolveJsonInputForAgent(params.previousJson, prevContext);
        let textToStore = '';
        let jsonToStore: unknown;
        if (contentMode.includes('markdown')) {
          textToStore = prevContext || JSON.stringify(inputJson, null, 2);
        } else if (contentMode.includes('json')) {
          jsonToStore = sanitizeRawN8nJsonForMetadata(inputJson);
          textToStore = JSON.stringify(jsonToStore, null, 2);
        } else {
          jsonToStore = sanitizeRawN8nJsonForMetadata(inputJson);
          textToStore = params.previousJson !== undefined && params.previousJson !== null ? JSON.stringify(jsonToStore, null, 2) : prevContext || JSON.stringify(jsonToStore, null, 2);
        }

        const storedFile: StoredSharedFolderFile = {
          id: `sfile_${now}_${crypto.randomBytes(4).toString('hex')}`,
          name: fileName,
          mimeType: fileName.endsWith('.json') ? 'application/json' : fileName.endsWith('.md') ? 'text/markdown' : 'text/plain',
          sizeBytes: Buffer.byteLength(textToStore || '', 'utf8'),
          direction: 'output',
          uploadedByEmail: (params.currentUser.email || params.currentUser.username || 'owner').toLowerCase(),
          contentText: textToStore.slice(0, 220_000),
          jsonContent: jsonToStore,
          createdAt: now,
        };
        folder.files.push(storedFile);
        if (folder.files.length > 100) folder.files = folder.files.slice(-100);
        folder.updatedAt = now;
        await saveStoreAsync();

        const rawPayload = {
          mode: 'output',
          folderId: folder.id,
          folderName: folder.name,
          shareUrl,
          authorizedEmails: folder.authorizedEmails,
          allowExternalUpload: folder.allowExternalUpload,
          savedFile: { id: storedFile.id, name: storedFile.name, sizeBytes: storedFile.sizeBytes },
          totalFilesInFolder: folder.files.length,
        };

        return {
          content: [
            `## 📂 Dossier Partagé (Output enregistré · Google Drive E-audit)`,
            '',
            '| Propriété | Valeur |',
            '|---|---|',
            `| **Dossier** | ${folder.name} |`,
            `| **Fichier enregistré** | \`${storedFile.name}\` (${storedFile.sizeBytes} octets) |`,
            `| **Emails autorisés** | ${folder.authorizedEmails.length > 0 ? folder.authorizedEmails.join(', ') : '_Propriétaire uniquement_'} |`,
            `| **Réception de documents** | ${folder.allowExternalUpload ? 'Activée (les emails autorisés peuvent déposer des fichiers)' : 'Lecture seule'} |`,
            `| **Lien d’accès & dépôt** | [Ouvrir le dossier partagé](${shareUrl}) |`,
            '',
            `**URL partageable :** \`${shareUrl}\``,
          ].join('\n'),
          metadata: {
            format: 'markdown',
            caseName: 'Dossier Partagé (Output)',
            routeKey: 'node_dossier_partage',
            endpoint: '/api/shared-folders',
            rawN8nJson: rawPayload,
          },
        };
      }

      // Input mode: read stored & externally received documents
      await saveStoreAsync();
      const allFiles = folder.files || [];
      const matchingSpecific = fileName && fileName !== 'livrable_etape.json' ? allFiles.filter((f) => f.name.toLowerCase() === fileName.toLowerCase()) : [];
      const selectedFiles = matchingSpecific.length > 0 ? matchingSpecific : allFiles;
      const receivedCount = selectedFiles.filter((f) => f.direction === 'received').length;

      const rowsMd = selectedFiles
        .slice(-20)
        .map((f) => `| ${f.name} | ${f.direction === 'received' ? 'Reçu (externe)' : 'Output workflow'} | ${f.uploadedByEmail} | ${f.sizeBytes} o | ${new Date(f.createdAt).toLocaleString('fr-FR')} |`)
        .join('\n');

      const rawPayload = {
        mode: 'input',
        folderId: folder.id,
        folderName: folder.name,
        shareUrl,
        authorizedEmails: folder.authorizedEmails,
        filesCount: selectedFiles.length,
        receivedCount,
        files: selectedFiles.map((f) => ({
          id: f.id,
          name: f.name,
          direction: f.direction,
          uploadedByEmail: f.uploadedByEmail,
          jsonContent: f.jsonContent,
          contentText: (f.contentText || '').slice(0, 8000),
          createdAt: f.createdAt,
        })),
      };

      return {
        content: [
          `## 📥 Dossier Partagé (Input · Lecture & Documents reçus)`,
          '',
          `- **Dossier :** ${folder.name} (${selectedFiles.length} fichier(s), dont **${receivedCount} reçu(s)**)`,
          `- **Lien Drive :** [Ouvrir & déposer](${shareUrl})`,
          '',
          rowsMd ? `| Fichier | Source | Auteur | Taille | Date |\n|---|---|---|---|---|\n${rowsMd}` : '_Aucun fichier présent dans ce dossier pour le moment._',
        ].join('\n'),
        metadata: {
          format: 'markdown',
          caseName: 'Dossier Partagé (Input)',
          routeKey: 'node_dossier_partage',
          endpoint: '/api/shared-folders',
          rawN8nJson: rawPayload,
        },
      };
    }

    if (params.catalogKey === 'node_agent_dashboard') {
      const libPref = getVar('Librairie_viz', 'Mixte Recharts + D3.js (Recommandé)');
      const typesPref = getVar('Types_graphiques', 'Barres, Courbe, Donut, Treemap');
      const countPref = getVar('Nombre_graphiques', '2 graphiques complémentaires');
      const tache = getVar('Tache', 'Construire un dashboard Recharts et D3.js à partir des données JSON de l’étape précédente.');
      const requestedModel = getVar('Modele_Gemini', 'gemini-4-hydrogen');
      const modelId = requestedModel === 'gemini-4.5-pro' ? 'gemini-4.5-pro' : 'gemini-4-hydrogen';

      const inputJson = resolveJsonInputForAgent(params.previousJson, prevContext);
      const fallbackDashboard = buildDeterministicDashboardFromJson(inputJson, params.nodeName || 'Dashboard Analytique', libPref);

      if (ai) {
        const jsonSnippet = JSON.stringify(inputJson ?? {}, null, 2).slice(0, 18000);
        const prompt = [
          'Tu es un expert Data Visualisation React (Recharts & D3.js).',
          `Consigne : ${tache}`,
          `Librairie souhaitée : ${libPref} | Types demandés : ${typesPref} | Nombre : ${countPref}`,
          `Données JSON source de l'étape précédente :\n\`\`\`json\n${jsonSnippet}\n\`\`\``,
          attachmentsContext ? `Contexte pièces jointes :\n${attachmentsContext.slice(0, 4000)}` : '',
          [
            'Réponds UNIQUEMENT par un objet JSON valide (sans texte avant ni après) respectant exactement ce schéma :',
            '{',
            '  "title": "Titre du dashboard",',
            '  "subtitle": "Sous-titre synthétique",',
            '  "preferredEngine": "both" | "recharts" | "d3",',
            '  "kpis": [{"label":"...", "value": 123, "delta":"+12%", "tone":"positive"|"warning"|"critical"|"neutral"}],',
            '  "charts": [{',
            '    "id": "c1",',
            '    "title": "Titre graphique",',
            '    "subtitle": "Description",',
            '    "library": "recharts" | "d3",',
            '    "chartType": "bar" | "line" | "area" | "pie" | "treemap",',
            '    "xKey": "categorie",',
            '    "series": [{"key": "montant", "label": "Montant", "color": "#0ea5e9"}],',
            '    "data": [{"categorie": "A", "montant": 100}]',
            '  }],',
            '  "insights": ["Constat 1 basé sur les données réelles", "Constat 2"]',
            '}',
            'Règles strictes : utilise exclusivement les valeurs réelles présentes dans le JSON source ; génère au moins un graphique library="recharts" et un graphique library="d3" (sauf préférence explicite contraire).',
          ].join('\n'),
        ]
          .filter(Boolean)
          .join('\n\n');

        try {
          const resp = await ai.models.generateContent({ model: modelId, contents: prompt });
          const rawOut = (resp.text || '').trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
          const parsed = JSON.parse(rawOut) as Record<string, unknown>;
          if (parsed && Array.isArray(parsed.charts) && parsed.charts.length > 0) {
            const finalPayload = {
              ...fallbackDashboard,
              ...parsed,
              rawDataset: Array.isArray(parsed.rawDataset) ? parsed.rawDataset : fallbackDashboard.rawDataset,
            };
            return {
              content: `__DASHBOARD_VIZ__${JSON.stringify(finalPayload)}`,
              metadata: {
                format: 'dashboard_viz',
                caseName: 'Agent Dashboard (Recharts + D3.js)',
                routeKey: 'node_agent_dashboard',
                endpoint: 'server/@google/genai#dashboard_viz',
                rawN8nJson: sanitizeRawN8nJsonForMetadata(finalPayload),
              },
            };
          }
        } catch (dashErr) {
          console.warn('[Agent Dashboard] Fallback deterministic dashboard after Gemini error/parse:', dashErr);
        }
      }

      return {
        content: `__DASHBOARD_VIZ__${JSON.stringify(fallbackDashboard)}`,
        metadata: {
          format: 'dashboard_viz',
          caseName: 'Agent Dashboard (Recharts + D3.js)',
          routeKey: 'node_agent_dashboard',
          endpoint: 'server/dashboard-engine',
          rawN8nJson: sanitizeRawN8nJsonForMetadata(fallbackDashboard),
        },
      };
    }

    return null;
  }

  app.post('/api/n8n/execute', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const currentUser = store.users.find((u) => u.id === userId);
    if (!currentUser) {
      res.status(401).json({ ok: false, success: false, message: 'Utilisateur introuvable' });
      return;
    }

    const { message, baseUrl, attachments, softwareId, asyncJob } = (req.body ?? {}) as {
      message?: string;
      baseUrl?: string;
      attachments?: unknown[];
      softwareId?: string;
      asyncJob?: boolean;
    };

    const trimmed = typeof message === 'string' ? message.trim() : '';
    const hasIncomingAttachments = Array.isArray(attachments) && attachments.length > 0;
    if (!trimmed && !hasIncomingAttachments) {
      res.status(400).json({ ok: false, success: false, message: 'Le message de commande est requis.' });
      return;
    }

    let customBaseUrl: string | undefined;
    if (typeof baseUrl === 'string' && baseUrl.trim()) {
      const check = validateSafeWebhookUrl(baseUrl);
      if (!check.ok) {
        res.status(400).json({ ok: false, success: false, message: check.message });
        return;
      }
      customBaseUrl = check.baseUrl;
    }

    let preparedAttachments: ClaraverseProcessedAttachment[] | undefined;
    if (hasIncomingAttachments) {
      try {
        preparedAttachments = await ensureProcessedAttachments(attachments);
      } catch (attErr) {
        const msg = attErr instanceof Error ? attErr.message : 'Erreur lors du traitement des pièces jointes.';
        res.status(400).json({ ok: false, success: false, message: msg });
        return;
      }
    }

    const effectiveContent = trimmed || `Analyse des documents joints (${preparedAttachments?.map((a) => a.name).join(', ') || 'document'})`;
    const trackingBaseUrl = resolveTrackingBaseUrlFromRequest(req);
    const publicBaseUrl = resolvePublicBaseUrlFromRequest(req);

    if (asyncJob === true && !IS_SERVERLESS_RUNTIME) {
      pruneOldN8nExecJobs();
      const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const job: N8nExecutionJob = {
        id: jobId,
        userId,
        status: 'pending',
        createdAt: Date.now(),
      };
      n8nExecJobs.set(jobId, job);

      const execPromise = executeWorkflow(currentUser, effectiveContent, 'n8n', preparedAttachments || attachments, softwareId, {
        jobId,
        publicBaseUrl,
        trackingBaseUrl,
        customBaseUrl,
      }).then((result) => {
        job.status = 'completed';
        job.result = result;
        job.finishedAt = Date.now();
        return result;
      });

      const raceOutcome = await Promise.race([execPromise.then((result) => ({ done: true as const, result })), new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), 2000))]);

      if (raceOutcome.done) {
        res.json({
          ok: true,
          success: true,
          pending: false,
          jobId,
          content: raceOutcome.result.content,
          metadata: raceOutcome.result.metadata,
        });
        return;
      }

      res.status(202).json({
        ok: true,
        success: true,
        pending: true,
        jobId,
      });
      return;
    }

    try {
      const result = await executeWorkflow(currentUser, effectiveContent, 'n8n', preparedAttachments || attachments, softwareId, {
        jobId: '',
        trackingBaseUrl,
        customBaseUrl,
      });
      res.json({
        ok: true,
        success: true,
        pending: false,
        content: result.content,
        metadata: result.metadata,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Erreur exécution n8n';
      res.status(502).json({ ok: false, success: false, message: detail });
    }
  });

  // ── General Node Execution Endpoint (Sequential Workflow Nodes -> Switch Router 53 endpoints) ──
  app.post('/api/workflow/execute-node', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;
    const currentUser = store.users.find((u) => u.id === userId);
    if (!currentUser) {
      res.status(401).json({ ok: false, success: false, message: 'Utilisateur introuvable' });
      return;
    }

    const { nodeId, nodeName, sourceKind, mode, commandText, previousContext, previousJson, attachments, softwareId, baseUrl, asyncJob } = (req.body ?? {}) as {
      nodeId?: string;
      nodeName?: string;
      sourceKind?: string;
      mode?: string;
      commandText?: string;
      previousContext?: string;
      previousJson?: unknown;
      attachments?: unknown[];
      softwareId?: string;
      baseUrl?: string;
      asyncJob?: boolean;
    };

    const trimmedCommand = typeof commandText === 'string' ? commandText.trim() : '';
    const hasIncomingAttachments = Array.isArray(attachments) && attachments.length > 0;
    if (!trimmedCommand && !hasIncomingAttachments) {
      res.status(400).json({ ok: false, success: false, message: 'Le contenu de commande du node est requis.' });
      return;
    }

    let customBaseUrl: string | undefined;
    if (typeof baseUrl === 'string' && baseUrl.trim()) {
      const check = validateSafeWebhookUrl(baseUrl);
      if (!check.ok) {
        res.status(400).json({ ok: false, success: false, message: check.message });
        return;
      }
      customBaseUrl = check.baseUrl;
    }

    let preparedAttachments: ClaraverseProcessedAttachment[] | undefined;
    if (hasIncomingAttachments) {
      try {
        preparedAttachments = await ensureProcessedAttachments(attachments);
      } catch (attErr) {
        const msg = attErr instanceof Error ? attErr.message : 'Erreur lors du traitement des pièces jointes.';
        res.status(400).json({ ok: false, success: false, message: msg });
        return;
      }
    }

    const effectiveSourceKind = typeof sourceKind === 'string' ? sourceKind : 'command_builder';
    const agentCatalogKey = detectAgentNodeCatalogKey(trimmedCommand, effectiveSourceKind);

    if (agentCatalogKey) {
      try {
        const agentResult = await executeAgentNodeServer({
          catalogKey: agentCatalogKey,
          commandText: trimmedCommand,
          previousContext,
          previousJson,
          nodeName,
          preparedAttachments,
          currentUser,
          softwareId,
          trackingBaseUrl: resolveTrackingBaseUrlFromRequest(req),
          customBaseUrl,
        });
        if (agentResult) {
          res.json({
            ok: true,
            success: true,
            pending: false,
            routedCommand: trimmedCommand,
            content: agentResult.content,
            metadata: {
              ...agentResult.metadata,
              nodeId,
              nodeName,
              nodeSourceKind: effectiveSourceKind,
              routedCommand: trimmedCommand,
            },
          });
          return;
        }
      } catch (agentErr) {
        const detail = agentErr instanceof Error ? agentErr.message : 'Erreur exécution agent serveur';
        res.status(500).json({ ok: false, success: false, message: detail });
        return;
      }
    }

    const { routedCommand, normalizedMode } = buildSequentialNodeRoutedCommand({
      commandText: trimmedCommand || `Analyse des documents joints (${preparedAttachments?.map((a) => a.name).join(', ') || 'document'})`,
      mode,
      previousContext,
      sourceKind: effectiveSourceKind,
      nodeName,
    });

    const routePreview = getN8nEndpointWithInfo(routedCommand, Boolean(preparedAttachments?.length));
    const trackingBaseUrl = resolveTrackingBaseUrlFromRequest(req);
    const publicBaseUrl = resolvePublicBaseUrlFromRequest(req);

    const enrichMetadata = (meta: Record<string, unknown> | undefined) => ({
      ...(meta || {}),
      nodeId,
      nodeName,
      nodeMode: normalizedMode,
      nodeSourceKind: effectiveSourceKind,
      routedCommand,
      caseName: typeof meta?.caseName === 'string' ? meta.caseName : routePreview.caseName,
      routeKey: typeof meta?.routeKey === 'string' ? meta.routeKey : routePreview.routeKey,
      endpoint: typeof meta?.endpoint === 'string' ? meta.endpoint : routePreview.endpoint,
    });

    if (asyncJob === true && !IS_SERVERLESS_RUNTIME) {
      pruneOldN8nExecJobs();
      const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const job: N8nExecutionJob = {
        id: jobId,
        userId,
        status: 'pending',
        createdAt: Date.now(),
      };
      n8nExecJobs.set(jobId, job);

      const execPromise = executeWorkflow(currentUser, routedCommand, 'n8n', preparedAttachments || attachments, softwareId, {
        jobId,
        publicBaseUrl,
        trackingBaseUrl,
        customBaseUrl,
      }).then((result) => {
        const enriched = {
          content: result.content,
          metadata: enrichMetadata(result.metadata),
        };
        job.status = 'completed';
        job.result = enriched;
        job.finishedAt = Date.now();
        return enriched;
      });

      const raceOutcome = await Promise.race([execPromise.then((result) => ({ done: true as const, result })), new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), 2000))]);

      if (raceOutcome.done) {
        res.json({
          ok: true,
          success: true,
          pending: false,
          jobId,
          routedCommand,
          content: raceOutcome.result.content,
          metadata: raceOutcome.result.metadata,
        });
        return;
      }

      res.status(202).json({
        ok: true,
        success: true,
        pending: true,
        jobId,
        routedCommand,
        metadata: {
          nodeId,
          nodeMode: normalizedMode,
          nodeSourceKind: effectiveSourceKind,
          caseName: routePreview.caseName,
          routeKey: routePreview.routeKey,
          endpoint: routePreview.endpoint,
        },
      });
      return;
    }

    try {
      const result = await executeWorkflow(currentUser, routedCommand, 'n8n', preparedAttachments || attachments, softwareId, {
        jobId: '',
        trackingBaseUrl,
        customBaseUrl,
      });
      res.json({
        ok: true,
        success: true,
        pending: false,
        routedCommand,
        content: result.content,
        metadata: enrichMetadata(result.metadata),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Erreur exécution node séquentiel';
      res.status(502).json({ ok: false, success: false, message: detail });
    }
  });

  // ── Claraverse Document Extraction Route (Word, Excel, PDF, Text) ──────────
  app.post('/api/attachments/extract', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      const { files } = req.body as {
        files?: Array<{
          name?: string;
          filename?: string;
          mimeType?: string;
          base64Content?: string;
          textContent?: string;
        }>;
      };

      if (!Array.isArray(files) || files.length === 0) {
        res.status(400).json({ success: false, message: 'Aucun fichier fourni pour extraction.' });
        return;
      }

      const extracted = [];
      for (const file of files.slice(0, 12)) {
        const fileName = String(file.filename || file.name || 'document').trim() || 'document';
        const mimeType = String(file.mimeType || '');
        let buffer: Buffer;

        if (typeof file.base64Content === 'string' && file.base64Content.trim()) {
          const cleanBase64 = file.base64Content.replace(/^data:[^;]+;base64,/, '');
          buffer = Buffer.from(cleanBase64, 'base64');
        } else if (typeof file.textContent === 'string') {
          buffer = Buffer.from(file.textContent, 'utf8');
        } else {
          continue;
        }

        const parsed = await extractAttachmentFromBuffer(buffer, fileName, mimeType);
        extracted.push(parsed);
      }

      res.json({ success: true, attachments: extracted });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Erreur lors de l’extraction des documents.';
      res.status(500).json({ success: false, message });
    }
  });

  app.post('/api/onboarding/generate-sequential-workflow', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        workflowName?: string;
        businessProfile?: string;
        periodicityMode?: string;
        periodicityDetail?: string;
        tasks?: Array<{
          id?: string;
          stepOrder?: number;
          tache?: string;
          document?: string;
          resultat?: string;
          rubrique?: string;
          actions?: Array<{ label?: string; subActions?: string[] }>;
        }>;
        catalogSummary?: Array<{
          sourceKind?: string;
          id?: string;
          name?: string;
          category?: string;
          description?: string;
          variableKeys?: string[];
        }>;
        feedbackMessage?: string;
        existingWorkflowSummary?: string;
      };

      const tasks = Array.isArray(body.tasks) ? body.tasks : [];
      if (tasks.length === 0) {
        res.status(400).json({ success: false, message: 'Veuillez décrire au moins une tâche séquentielle (tâche, document, résultat, rubrique).' });
        return;
      }

      const ai = getGeminiServerClient();
      if (!ai) {
        res.status(503).json({
          success: false,
          code: 'GEMINI_KEY_MISSING',
          message: 'Clé Google AI Studio (GEMINI_API_KEY) non configurée côté serveur. Vérifiez Paramètres > Secrets ou utilisez le matching standard local.',
        });
        return;
      }

      const catalogText = (Array.isArray(body.catalogSummary) ? body.catalogSummary : [])
        .slice(0, 90)
        .map((c) => `- [${c.sourceKind || 'agent_node'}] id="${c.id}" | ${c.name} (${c.category || ''}): ${(c.description || '').slice(0, 120)} | vars: ${(c.variableKeys || []).join(', ')}`)
        .join('\n');

      const tasksText = tasks
        .map((t, idx) => {
          const actionsStr =
            Array.isArray(t.actions) && t.actions.length > 0
              ? `\n   Actions détaillées: ${t.actions.map((a) => `${a.label || ''}${Array.isArray(a.subActions) && a.subActions.length > 0 ? ` [${a.subActions.join(' -> ')}]` : ''}`).join(' | ')}`
              : '';
          return `${idx + 1}. [taskId=${t.id || `t_${idx + 1}`}] Tâche="${t.tache || ''}" | Document="${t.document || ''}" | Résultat="${t.resultat || ''}" | Rubrique="${t.rubrique || ''}"${actionsStr}`;
        })
        .join('\n');

      const prompt = [
        `Tu es l'architecte d'automatisation E-audit. Ton rôle est de faire le matching exact entre les tâches séquentielles décrites par l'utilisateur et les nodes standards disponibles dans "Workflow builder - séquentiel".`,
        ``,
        `Profil métier de l'utilisateur : ${body.businessProfile || 'Auditeur interne'}`,
        `Périodicité / Cadre : ${body.periodicityMode || 'mission'} (${body.periodicityDetail || 'Séquentiel'})`,
        `Nom souhaité du workflow : ${body.workflowName || 'Workflow automatisé E-audit'}`,
        body.existingWorkflowSummary ? `Workflow existant à améliorer :\n${body.existingWorkflowSummary}` : '',
        body.feedbackMessage ? `Retour / ajustement demandé par l'utilisateur :\n${body.feedbackMessage}` : '',
        ``,
        `Tâches séquentielles à automatiser :`,
        tasksText,
        ``,
        `Catalogue officiel des nodes standards disponibles (choisis uniquement des id existants dans cette liste) :`,
        catalogText,
        ``,
        `Règles :`,
        `1. Retourne une séquence ordonnée de nodes correspondant aux tâches (tu peux ajouter un node_trigger en entrée si pertinent, et un node_revue_manager ou node_agent_skill_office / node_agent_dashboard en sortie si la tâche implique synthèse/gabarit/dashboard).`,
        `2. Pour chaque node sélectionné, fournis sourceKind ('agent_node' ou 'command_user'), catalogId (si agent_node) ou commandUserId (si command_user), taskId correspondant, nodeName explicite en français, reasoning court expliquant le matching, et variableOverrides (tableau de paires key/value pour Tache, Document_cible, Rubrique_audit, Format_sortie, etc.).`,
      ]
        .filter(Boolean)
        .join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          systemInstruction: 'Tu es un moteur de matching strict entre méthodologie d’audit/contrôle et nodes de workflow séquentiel E-audit. Réponds uniquement en JSON conforme au schéma.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              workflowName: { type: Type.STRING, description: 'Nom final du workflow séquentiel en français.' },
              workflowDescription: { type: Type.STRING, description: 'Courte description méthodologique.' },
              matchedNodes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    taskId: { type: Type.STRING, description: 'Identifiant taskId de la tâche associée, si applicable.' },
                    sourceKind: { type: Type.STRING, description: 'agent_node ou command_user' },
                    catalogId: { type: Type.STRING, description: 'ID exact du node dans WORKFLOW_DATA_CATALOG (si agent_node).' },
                    commandUserId: { type: Type.STRING, description: 'ID exact de la commande (si command_user).' },
                    nodeName: { type: Type.STRING, description: 'Libellé du node dans le pipeline séquentiel.' },
                    reasoning: { type: Type.STRING, description: 'Justification courte du matching tâche -> node.' },
                    variables: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          key: { type: Type.STRING },
                          value: { type: Type.STRING },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });

      const rawText = (response.text ?? '{}').trim();
      const parsed = JSON.parse(rawText) as {
        workflowName?: string;
        workflowDescription?: string;
        matchedNodes?: Array<{
          taskId?: string;
          sourceKind?: string;
          catalogId?: string;
          commandUserId?: string;
          nodeName?: string;
          reasoning?: string;
          variables?: Array<{ key?: string; value?: string }>;
        }>;
      };

      const matchedNodes = (Array.isArray(parsed.matchedNodes) ? parsed.matchedNodes : []).map((m) => {
        const variableOverrides: Record<string, string> = {};
        if (Array.isArray(m.variables)) {
          for (const kv of m.variables) {
            if (kv?.key && kv?.value !== undefined) {
              variableOverrides[kv.key] = String(kv.value);
            }
          }
        }
        return {
          taskId: m.taskId || undefined,
          sourceKind: m.commandUserId && !m.catalogId ? ('command_user' as const) : m.sourceKind === 'command_user' ? ('command_user' as const) : ('agent_node' as const),
          catalogId: m.catalogId || undefined,
          commandUserId: m.commandUserId || undefined,
          nodeName: m.nodeName || 'Node séquentiel',
          reasoning: m.reasoning || 'Matching agent Gemini',
          variableOverrides,
        };
      });

      res.json({
        success: true,
        plan: {
          workflowName: parsed.workflowName || body.workflowName || 'Workflow automatisé E-audit',
          workflowDescription: parsed.workflowDescription || 'Workflow généré par l’agent d’automatisation.',
          matchedNodes,
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Erreur lors de la génération du workflow avec l’agent Gemini.';
      console.error('[OnboardingAgent] Gemini generation error:', error);
      res.status(502).json({
        success: false,
        message: `Erreur Agent Gemini : ${msg}`,
      });
    }
  });

  app.post('/api/agent/workspace-chat', authenticateMiddleware, async (req: AuthRequest, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        mode?: 'intelligent' | 'partner';
        message?: string;
        history?: Array<{ role: string; content: string }>;
        authorizedWorkflows?: Array<{ id: string; nom: string; referenceCode: string; nodesCount: number; stepsPreview: string }>;
        commandBuilders?: Array<{ id: string; name: string; category: string; referenceCode: string }>;
        commandUsers?: Array<{ id: string; label: string; logicielId: string; logicielLabel: string; phaseLabel: string; referenceCode: string }>;
        agentNodes?: Array<{ catalogId: string; shortLabel: string; name: string; categoryId: string; description: string }>;
        activities?: Array<{ id: string; titre: string; periodicite: string; workflowId: string; statut: string; heureExecution: string }>;
      };

      const mode = body.mode === 'partner' ? 'partner' : 'intelligent';
      const userMessage = String(body.message || '').trim();
      if (!userMessage) {
        res.status(400).json({ success: false, message: 'Message requis.' });
        return;
      }

      const workflowsList = Array.isArray(body.authorizedWorkflows) ? body.authorizedWorkflows : [];
      const commandBuildersList = Array.isArray(body.commandBuilders) ? body.commandBuilders : [];
      const commandUsersList = Array.isArray(body.commandUsers) ? body.commandUsers : [];
      const agentNodesList = Array.isArray(body.agentNodes) ? body.agentNodes : [];
      const activitiesList = Array.isArray(body.activities) ? body.activities : [];

      const normalizeText = (s: string): string =>
        s
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '');

      const normalizedMsg = normalizeText(userMessage);
      const tokens = normalizedMsg
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3);

      const scoreTextMatch = (haystack: string): number => {
        const normH = normalizeText(haystack);
        let score = 0;
        for (const t of tokens) {
          if (normH.includes(t)) score += t.length >= 5 ? 3 : 1;
        }
        return score;
      };

      const hasExecuteIntent = /\b(execute|executer|lance|lancer|demarre|demarrer|joue|jouer|run|applique|appliquer|genere|generer)\b/.test(normalizedMsg);
      const hasComposeIntent =
        /\b(combine|combiner|combinaison|compose|composer|cree|creer|nouveau workflow|workflow dynamique|enchaine|enchainer|assemble|assembler|inexistant|sur mesure|multi[- ]?etapes?)\b/.test(normalizedMsg) ||
        /\b(puis|ensuite|suivi de|et apres|avec un node|et un export|et une revue)\b/.test(normalizedMsg);

      const findDeterministicFallback = () => {
        const scoredWf = workflowsList
          .map((w) => ({ item: w, score: scoreTextMatch(`${w.nom} ${w.stepsPreview} ${w.referenceCode}`) }))
          .sort((a, b) => b.score - a.score);
        const scoredCb = commandBuildersList
          .map((c) => ({ item: c, score: scoreTextMatch(`${c.name} ${c.category} ${c.referenceCode}`) }))
          .sort((a, b) => b.score - a.score);
        const scoredCu = commandUsersList
          .map((u) => ({ item: u, score: scoreTextMatch(`${u.label} ${u.logicielLabel} ${u.phaseLabel} ${u.referenceCode}`) }))
          .sort((a, b) => b.score - a.score);
        const scoredAg = agentNodesList
          .map((a) => ({ item: a, score: scoreTextMatch(`${a.shortLabel} ${a.name} ${a.description}`) }))
          .sort((a, b) => b.score - a.score);

        // 1. Dynamic workflow composition when combining nodes or requesting an unlisted workflow
        if (hasComposeIntent || (hasExecuteIntent && scoredWf[0]?.score < 3 && (scoredCb[0]?.score >= 2 || scoredCu[0]?.score >= 2 || scoredAg[0]?.score >= 2))) {
          const steps: Array<{ sourceKind: 'command_builder' | 'command_user' | 'agent_node' | 'sequential_subflow'; targetId: string; label: string; logicielLabel?: string; reasoning?: string }> = [];

          if (scoredWf[0] && scoredWf[0].score >= 3) {
            steps.push({
              sourceKind: 'sequential_subflow',
              targetId: scoredWf[0].item.id,
              label: scoredWf[0].item.nom,
              reasoning: 'Workflow existant pertinent intégré en sous-séquence.',
            });
          }
          for (const entry of scoredCb.slice(0, 2)) {
            if (entry.score >= 2) {
              steps.push({
                sourceKind: 'command_builder',
                targetId: entry.item.id,
                label: entry.item.name,
                logicielLabel: 'Command Builder',
                reasoning: `Command builder (${entry.item.category}) aligné sur votre demande.`,
              });
            }
          }
          for (const entry of scoredCu.slice(0, 2)) {
            if (entry.score >= 2) {
              steps.push({
                sourceKind: 'command_user',
                targetId: entry.item.id,
                label: entry.item.label,
                logicielLabel: entry.item.logicielLabel,
                reasoning: `Node classique ${entry.item.logicielLabel} (${entry.item.phaseLabel}).`,
              });
            }
          }
          for (const entry of scoredAg.slice(0, 2)) {
            if (entry.score >= 2) {
              steps.push({
                sourceKind: 'agent_node',
                targetId: entry.item.catalogId,
                label: entry.item.shortLabel,
                logicielLabel: 'Agents & Nodes',
                reasoning: entry.item.description.slice(0, 120),
              });
            }
          }

          if (steps.length === 0 && commandUsersList[0]) {
            steps.push({
              sourceKind: 'command_user',
              targetId: commandUsersList[0].id,
              label: commandUsersList[0].label,
              logicielLabel: commandUsersList[0].logicielLabel,
              reasoning: 'Point d’entrée métier sélectionné.',
            });
          }
          if (steps.length === 1) {
            const officeNode = agentNodesList.find((a) => a.catalogId === 'node_agent_skill_office') || agentNodesList.find((a) => a.catalogId === 'node_revue_manager') || agentNodesList[0];
            if (officeNode) {
              steps.push({
                sourceKind: 'agent_node',
                targetId: officeNode.catalogId,
                label: officeNode.shortLabel,
                logicielLabel: 'Agents & Nodes',
                reasoning: 'Consolidation et livrable structuré de fin de chaîne.',
              });
            }
          }

          if (steps.length > 0) {
            const wfTitle = `Dynamique · ${userMessage.slice(0, 44).trim()}${userMessage.length > 44 ? '…' : ''}`;
            return {
              actionType: 'compose_dynamic_workflow' as const,
              suggestedWorkflowId: null,
              targetNodeKind: undefined,
              targetNodeId: null,
              autoExecute: hasExecuteIntent,
              dynamicWorkflowPlan: {
                nom: wfTitle,
                description: `Workflow dynamique assemblé par l’Agent ${mode === 'partner' ? 'Partner' : 'Intelligent'} à partir de votre demande.`,
                autoExecute: hasExecuteIntent,
                steps,
              },
              reply: [
                `### Workflow dynamique créé : ${wfTitle}`,
                '',
                `J’ai combiné **${steps.length} node(s)** pour répondre à votre demande et je l’ai classé dans **Workflows dynamiques** (Workflow Menu) :`,
                ...steps.map((s, idx) => `${idx + 1}. **${s.label}**${s.logicielLabel ? ` _(${s.logicielLabel})_` : ''} — ${s.reasoning || 'Étape de séquence'}`),
              ].join('\n'),
            };
          }
        }

        // 2. Single command builder or classic node execution request
        if (hasExecuteIntent) {
          const topWf = scoredWf[0];
          const topCb = scoredCb[0];
          const topCu = scoredCu[0];
          const topAg = scoredAg[0];
          const bestNonWfScore = Math.max(topCb?.score || 0, topCu?.score || 0, topAg?.score || 0);

          if (topWf && topWf.score >= bestNonWfScore && topWf.score >= 2) {
            return {
              actionType: 'execute_workflow' as const,
              suggestedWorkflowId: topWf.item.id,
              targetNodeKind: 'sequential_subflow' as const,
              targetNodeId: topWf.item.id,
              autoExecute: true,
              dynamicWorkflowPlan: null,
              reply: `Exécution lancée pour le workflow **${topWf.item.nom}** (${topWf.item.referenceCode}). Suivez l’avancement dans **Pipeline séquentiel** et **Exécution séquentielle multi-endpoints**.`,
            };
          }
          if (topCb && topCb.score >= (topCu?.score || 0) && topCb.score >= (topAg?.score || 0) && topCb.score >= 2) {
            return {
              actionType: 'execute_command_builder' as const,
              suggestedWorkflowId: null,
              targetNodeKind: 'command_builder' as const,
              targetNodeId: topCb.item.id,
              autoExecute: true,
              dynamicWorkflowPlan: null,
              reply: `Exécution du Command Builder **${topCb.item.name}** (${topCb.item.category}) lancée dans le pipeline séquentiel.`,
            };
          }
          if (topCu && topCu.score >= (topAg?.score || 0) && topCu.score >= 2) {
            return {
              actionType: 'execute_command_user' as const,
              suggestedWorkflowId: null,
              targetNodeKind: 'command_user' as const,
              targetNodeId: topCu.item.id,
              autoExecute: true,
              dynamicWorkflowPlan: null,
              reply: `Exécution du node classique **${topCu.item.label}** _(Logiciel : ${topCu.item.logicielLabel})_ lancée dans le pipeline séquentiel.`,
            };
          }
          if (topAg && topAg.score >= 2) {
            return {
              actionType: 'execute_agent_node' as const,
              suggestedWorkflowId: null,
              targetNodeKind: 'agent_node' as const,
              targetNodeId: topAg.item.catalogId,
              autoExecute: true,
              dynamicWorkflowPlan: null,
              reply: `Exécution du node d’orchestration **${topAg.item.shortLabel}** lancée dans le pipeline séquentiel.`,
            };
          }
        }

        const fallbackWf = scoredWf[0]?.score > 0 ? scoredWf[0].item : workflowsList[0];
        const summaryLines = [
          mode === 'partner' ? '### Agent Partner · Orchestration & Planification' : '### Agent Intelligent · Orchestration & Nodes',
          '',
          `Message reçu : « ${userMessage} »`,
          '',
          workflowsList.length > 0 ? `**Workflows autorisés (${workflowsList.length}) :** ${workflowsList.map((w) => `\`${w.nom}\``).join(', ')}.` : '**Aucun workflow autorisé pour le moment.** Vous pouvez néanmoins exécuter des Command Builders, des nodes classiques par logiciel ou me demander de **combiner un workflow dynamique**.',
          mode === 'partner' && activitiesList.length > 0
            ? `\n**Activités périodiques (${activitiesList.length}) :** ${activitiesList
                .slice(0, 4)
                .map((a) => `${a.titre} (${a.periodicite} · ${a.heureExecution})`)
                .join(' ; ')}.`
            : '',
          fallbackWf ? `\nSuggestion : lancez **${fallbackWf.nom}** ou demandez-moi par exemple : _« Combine E-audit pro et Revue Manager dans un workflow dynamique »_.` : '',
        ]
          .filter(Boolean)
          .join('\n');

        return {
          actionType: 'chat' as const,
          suggestedWorkflowId: fallbackWf?.id || null,
          targetNodeKind: undefined,
          targetNodeId: null,
          autoExecute: false,
          dynamicWorkflowPlan: null,
          reply: summaryLines,
        };
      };

      const ai = getGeminiServerClient();
      if (!ai) {
        const fb = findDeterministicFallback();
        res.json({ success: true, ...fb });
        return;
      }

      const historyText = Array.isArray(body.history)
        ? body.history
            .slice(-6)
            .map((m) => `${m.role === 'user' ? 'Utilisateur' : 'Agent'}: ${String(m.content || '').slice(0, 360)}`)
            .join('\n')
        : '';

      const wfSummary = workflowsList.length > 0 ? workflowsList.map((w) => `- [workflow] id="${w.id}" | nom="${w.nom}" (${w.referenceCode}) | ${w.nodesCount} nodes | ${w.stepsPreview}`).join('\n') : 'Aucun workflow autorisé.';
      const cbSummary = commandBuildersList.length > 0 ? commandBuildersList.slice(0, 50).map((c) => `- [command_builder] id="${c.id}" | nom="${c.name}" | cat="${c.category}" | ref="${c.referenceCode}"`).join('\n') : 'Aucun command builder.';
      const cuSummary = commandUsersList.length > 0 ? commandUsersList.slice(0, 90).map((u) => `- [command_user] id="${u.id}" | label="${u.label}" | logiciel="${u.logicielLabel}" | phase="${u.phaseLabel}"`).join('\n') : 'Aucun node classique.';
      const agSummary = agentNodesList.length > 0 ? agentNodesList.slice(0, 45).map((a) => `- [agent_node] id="${a.catalogId}" | label="${a.shortLabel}" (${a.name}) | ${a.description.slice(0, 90)}`).join('\n') : 'Aucun agent node.';
      const actSummary =
        mode === 'partner' && activitiesList.length > 0
          ? activitiesList.map((a) => `- ${a.titre} (${a.periodicite} · ${a.heureExecution} · ${a.statut} · wf=${a.workflowId || 'aucun'})`).join('\n')
          : '';

      const prompt = [
        mode === 'partner'
          ? 'Tu es l’Agent Partner E-audit. Tu aides les associés/managers à piloter les activités périodiques, exécuter des workflows autorisés, exécuter des Command Builders ou nodes classiques par logiciel, et créer des combinaisons dynamiques.'
          : 'Tu es l’Agent Intelligent E-audit. Tu aides l’utilisateur à exécuter des workflows autorisés, des Command Builders, des nodes classiques par logiciel, et à combiner dynamiquement des nodes/workflows pour créer de nouveaux workflows dynamiques.',
        '',
        'Règles d’orchestration :',
        '1. Si l’utilisateur pose une question générale -> actionType="chat".',
        '2. Si l’utilisateur demande d’exécuter un workflow existant précis -> actionType="execute_workflow", targetId=<id du workflow>, autoExecute=true.',
        '3. Si l’utilisateur demande d’exécuter un Command Builder précis -> actionType="execute_command_builder", targetId=<id du command_builder>, autoExecute=true.',
        '4. Si l’utilisateur demande d’exécuter un node classique d’un logiciel (E-audit, E-Révision, etc.) -> actionType="execute_command_user", targetId=<id du command_user>, autoExecute=true.',
        '5. Si l’utilisateur demande d’exécuter un agent/node d’orchestration précis -> actionType="execute_agent_node", targetId=<catalogId>, autoExecute=true.',
        '6. Si l’utilisateur demande une combinaison de plusieurs nodes/workflows, ou un workflow qui n’existe pas encore -> actionType="compose_dynamic_workflow", fournis dynamicWorkflowPlan avec nom, description, autoExecute (true si exécution demandée tout de suite), et steps (2 à 6 étapes choisies UNIQUEMENT parmi les IDs exacts des catalogues ci-dessous).',
        '',
        `Workflows séquentiels autorisés :\n${wfSummary}`,
        `\nCommand Builders disponibles :\n${cbSummary}`,
        `\nNodes classiques par logiciel (Command user) :\n${cuSummary}`,
        `\nAgents & Nodes d’orchestration :\n${agSummary}`,
        actSummary ? `\nActivités Partner planifiées :\n${actSummary}` : '',
        historyText ? `\nHistorique récent :\n${historyText}` : '',
        `\nDemande utilisateur :\n${userMessage}`,
      ]
        .filter(Boolean)
        .join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          systemInstruction: 'Réponds strictement en JSON conforme au schéma. La propriété reply doit être rédigée en français clair et concis.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              reply: { type: Type.STRING, description: 'Réponse claire en français (Markdown léger).' },
              actionType: {
                type: Type.STRING,
                description: 'chat | execute_workflow | execute_command_builder | execute_command_user | execute_agent_node | compose_dynamic_workflow',
              },
              targetId: { type: Type.STRING, description: 'ID exact du workflow, command_builder, command_user ou agent_node ciblé.' },
              autoExecute: { type: Type.BOOLEAN, description: 'true si l’utilisateur demande une exécution immédiate.' },
              dynamicWorkflowPlan: {
                type: Type.OBJECT,
                properties: {
                  nom: { type: Type.STRING },
                  description: { type: Type.STRING },
                  autoExecute: { type: Type.BOOLEAN },
                  steps: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        sourceKind: { type: Type.STRING, description: 'sequential_subflow | command_builder | command_user | agent_node' },
                        targetId: { type: Type.STRING },
                        label: { type: Type.STRING },
                        logicielLabel: { type: Type.STRING },
                        reasoning: { type: Type.STRING },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });

      const rawText = (response.text ?? '{}').trim();
      let parsed: {
        reply?: string;
        actionType?: string;
        targetId?: string;
        autoExecute?: boolean;
        dynamicWorkflowPlan?: {
          nom?: string;
          description?: string;
          autoExecute?: boolean;
          steps?: Array<{ sourceKind?: string; targetId?: string; label?: string; logicielLabel?: string; reasoning?: string }>;
        };
      } = {};
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { reply: rawText, actionType: 'chat' };
      }

      const validActionTypes = new Set(['chat', 'execute_workflow', 'execute_command_builder', 'execute_command_user', 'execute_agent_node', 'compose_dynamic_workflow']);
      const actionType = (validActionTypes.has(parsed.actionType || '') ? parsed.actionType : 'chat') as
        | 'chat'
        | 'execute_workflow'
        | 'execute_command_builder'
        | 'execute_command_user'
        | 'execute_agent_node'
        | 'compose_dynamic_workflow';

      const wfIds = new Set(workflowsList.map((w) => w.id));
      const cbIds = new Set(commandBuildersList.map((c) => c.id));
      const cuIds = new Set(commandUsersList.map((u) => u.id));
      const agIds = new Set(agentNodesList.map((a) => a.catalogId));

      let validatedPlan: {
        nom: string;
        description: string;
        autoExecute: boolean;
        steps: Array<{ sourceKind: 'command_builder' | 'command_user' | 'agent_node' | 'sequential_subflow'; targetId: string; label: string; logicielLabel?: string; reasoning?: string }>;
      } | null = null;

      if (actionType === 'compose_dynamic_workflow' && parsed.dynamicWorkflowPlan && Array.isArray(parsed.dynamicWorkflowPlan.steps)) {
        const cleanSteps = parsed.dynamicWorkflowPlan.steps
          .map((s) => {
            const tid = String(s.targetId || '');
            let kind: 'command_builder' | 'command_user' | 'agent_node' | 'sequential_subflow' | null = null;
            if (cbIds.has(tid)) kind = 'command_builder';
            else if (cuIds.has(tid)) kind = 'command_user';
            else if (agIds.has(tid)) kind = 'agent_node';
            else if (wfIds.has(tid)) kind = 'sequential_subflow';
            if (!kind) return null;
            return {
              sourceKind: kind,
              targetId: tid,
              label: s.label || 'Étape dynamique',
              logicielLabel: s.logicielLabel || undefined,
              reasoning: s.reasoning || undefined,
            };
          })
          .filter((s): s is NonNullable<typeof s> => Boolean(s));

        if (cleanSteps.length > 0) {
          validatedPlan = {
            nom: parsed.dynamicWorkflowPlan.nom || `Dynamique · ${userMessage.slice(0, 40)}`,
            description: parsed.dynamicWorkflowPlan.description || 'Combinaison dynamique créée par l’Agent.',
            autoExecute: Boolean(parsed.dynamicWorkflowPlan.autoExecute ?? parsed.autoExecute ?? hasExecuteIntent),
            steps: cleanSteps,
          };
        }
      }

      if (actionType === 'compose_dynamic_workflow' && !validatedPlan) {
        const fb = findDeterministicFallback();
        res.json({ success: true, ...fb });
        return;
      }

      let targetNodeKind: 'command_builder' | 'command_user' | 'agent_node' | 'sequential_subflow' | undefined;
      let targetNodeId: string | null = null;
      let suggestedWorkflowId: string | null = null;

      const rawTargetId = String(parsed.targetId || '');
      if (actionType === 'execute_workflow' && wfIds.has(rawTargetId)) {
        targetNodeKind = 'sequential_subflow';
        targetNodeId = rawTargetId;
        suggestedWorkflowId = rawTargetId;
      } else if (actionType === 'execute_command_builder' && cbIds.has(rawTargetId)) {
        targetNodeKind = 'command_builder';
        targetNodeId = rawTargetId;
      } else if (actionType === 'execute_command_user' && cuIds.has(rawTargetId)) {
        targetNodeKind = 'command_user';
        targetNodeId = rawTargetId;
      } else if (actionType === 'execute_agent_node' && agIds.has(rawTargetId)) {
        targetNodeKind = 'agent_node';
        targetNodeId = rawTargetId;
      } else if (actionType !== 'compose_dynamic_workflow') {
        const matchedWf = workflowsList.find((w) => normalizedMsg.includes(normalizeText(w.nom)));
        suggestedWorkflowId = matchedWf?.id || null;
      }

      res.json({
        success: true,
        reply: (parsed.reply || '').trim() || 'Je suis prêt à exécuter ou combiner vos nodes selon votre besoin.',
        actionType: targetNodeId || validatedPlan ? actionType : 'chat',
        suggestedWorkflowId,
        targetNodeKind,
        targetNodeId,
        autoExecute: Boolean(parsed.autoExecute ?? (targetNodeId ? hasExecuteIntent : false)),
        dynamicWorkflowPlan: validatedPlan,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Erreur Agent Chat.';
      res.status(502).json({ success: false, message: msg });
    }
  });

  registerMissionStepImportExportRoutes(app, authenticateMiddleware);

  return app;
}

async function createServer(): Promise<void> {
  await ensureStoreLoaded();
  const app = createApiApp();

  // Vite / Static Frontend Serving
  if (process.env.NODE_ENV !== 'production') {
    const vitePkg = 'vite';
    const { createServer: createViteServer } = (await import(/* @vite-ignore */ vitePkg)) as typeof import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(CURRENT_DIRNAME, 'dist');
    app.use(express.static(distDir));
    app.use((_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = app.listen(PORT, HOST, () => {
    console.log(`🚀 E-audit Web Server running on http://${HOST}:${PORT} (timeout n8n: ${N8N_TIMEOUT_MS / 1000}s)`);
  });
  httpServer.on('error', (err) => {
    console.error('❌ HTTP Server error:', err);
  });
  httpServer.timeout = N8N_TIMEOUT_MS + 15_000;
  httpServer.requestTimeout = N8N_TIMEOUT_MS + 15_000;
  httpServer.headersTimeout = N8N_TIMEOUT_MS + 20_000;
  httpServer.keepAliveTimeout = 65_000;
}

if (!IS_SERVERLESS_RUNTIME && process.env.EAUDIT_DISABLE_AUTOSTART !== 'true') {
  process.on('unhandledRejection', (reason) => {
    console.error('⚠️ Unhandled Promise Rejection:', reason);
  });
  process.on('uncaughtException', (err) => {
    console.error('⚠️ Uncaught Exception:', err);
  });
  void createServer().catch((err) => {
    console.error('❌ Failed to start E-audit server:', err);
    process.exit(1);
  });
}
