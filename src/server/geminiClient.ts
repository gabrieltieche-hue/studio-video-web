import {
  GoogleGenAI,
  type GenerateContentParameters,
  type GenerateContentResponse,
} from '@google/genai';

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
export const FALLBACK_GEMINI_MODEL = 'gemini-3.1-flash-lite';

export interface GeminiRetryOptions {
  fallbackModel?: string | null;
  maxPrimaryAttempts?: number;
  maxFallbackAttempts?: number;
  retryDelaysMs?: number[];
  timeoutMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  onRetry?: (info: { model: string; attempt: number; error: string; delayMs: number }) => void;
}

export function getGeminiApiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return key;
}

export function isGeminiConfigured(): boolean {
  return Boolean(getGeminiApiKey());
}

export function createGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY manquante ou non configurée. Configurez-la dans Settings > Secrets.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractRawErrorInfo(err: unknown): {
  statusCode?: number;
  statusText?: string;
  innerMessage?: string;
  message: string;
} {
  const obj = (err && typeof err === 'object' ? err : {}) as {
    status?: number;
    code?: number | string;
    message?: string;
  };
  const message =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : String(err ?? 'Erreur Gemini inconnue');

  let statusCode = typeof obj.status === 'number' ? obj.status : undefined;
  let statusText: string | undefined;
  let innerMessage: string | undefined;

  const jsonMatch = message.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as {
        error?: { code?: number; status?: string; message?: string };
        code?: number;
        status?: string;
        message?: string;
      };
      const inner = parsed.error || parsed;
      if (typeof inner.code === 'number') statusCode = statusCode ?? inner.code;
      if (typeof inner.status === 'string') statusText = inner.status;
      if (typeof inner.message === 'string') innerMessage = inner.message;
    } catch {
      // ignore unparseable embedded JSON
    }
  }

  return { statusCode, statusText, innerMessage, message };
}

export class GeminiApiError extends Error {
  statusCode?: number;
  retryable: boolean;

  constructor(message: string, opts?: { statusCode?: number; retryable?: boolean; cause?: unknown }) {
    super(message);
    this.name = 'GeminiApiError';
    this.statusCode = opts?.statusCode;
    this.retryable = Boolean(opts?.retryable);
    if (opts?.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = opts.cause;
    }
  }
}

export function isSchemaTooComplexError(err: unknown): boolean {
  const { message, innerMessage } = extractRawErrorInfo(err);
  const causeMsg =
    err && typeof err === 'object' && 'cause' in err && err.cause instanceof Error
      ? err.cause.message
      : '';
  const combined = `${message} ${innerMessage || ''} ${causeMsg}`.toLowerCase();
  return (
    combined.includes('too many states for serving') ||
    combined.includes('schema produces a constraint') ||
    combined.includes('trop complexe')
  );
}

export function isNonRetryableGeminiError(err: unknown): boolean {
  if (err instanceof GeminiApiError) {
    return !err.retryable;
  }
  const { statusCode, statusText, message } = extractRawErrorInfo(err);
  const upper = `${statusText || ''} ${message}`.toUpperCase();

  if (
    upper.includes('GEMINI_API_KEY') ||
    upper.includes('API_KEY_INVALID') ||
    upper.includes('PERMISSION_DENIED') ||
    upper.includes('NOT_FOUND') ||
    upper.includes('INVALID_ARGUMENT')
  ) {
    return true;
  }

  if (statusCode === 400 || statusCode === 401 || statusCode === 403 || statusCode === 404) {
    return true;
  }

  return false;
}

export function isTransientGeminiError(err: unknown): boolean {
  if (err instanceof GeminiApiError) {
    return err.retryable;
  }
  if (isNonRetryableGeminiError(err)) return false;

  const { statusCode, statusText, message } = extractRawErrorInfo(err);
  if (statusCode === 429 || statusCode === 500 || statusCode === 502 || statusCode === 503 || statusCode === 504) {
    return true;
  }

  const upper = `${statusText || ''} ${message}`.toUpperCase();
  return (
    upper.includes('UNAVAILABLE') ||
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('DEADLINE_EXCEEDED') ||
    upper.includes('HIGH DEMAND') ||
    upper.includes('OVERLOADED') ||
    upper.includes('RATE LIMIT') ||
    upper.includes('TIMEOUT GEMINI') ||
    upper.includes('ECONNRESET') ||
    upper.includes('ETIMEDOUT') ||
    upper.includes('EAI_AGAIN') ||
    upper.includes('FETCH FAILED')
  );
}

export function formatGeminiErrorMessage(err: unknown): string {
  const { statusCode, statusText, innerMessage, message } = extractRawErrorInfo(err);
  const upper = `${statusText || ''} ${innerMessage || ''} ${message}`.toUpperCase();

  if (upper.includes('GEMINI_API_KEY')) {
    return 'Clé API Gemini absente ou non configurée. Vérifiez Settings > Secrets sur le serveur.';
  }
  if (upper.includes('API_KEY_INVALID')) {
    return 'Clé API Gemini invalide (400). Vérifiez votre clé dans Settings > Secrets.';
  }
  if (upper.includes('TOO MANY STATES FOR SERVING') || upper.includes('SCHEMA PRODUCES A CONSTRAINT')) {
    return 'Schéma JSON Gemini trop complexe (400) — bascule en mode JSON structuré recommandée.';
  }
  if (statusCode === 403 || upper.includes('PERMISSION_DENIED')) {
    return 'Accès refusé par Gemini (403). Vérifiez les droits de la clé dans Settings > Secrets.';
  }
  if (statusCode === 404 || upper.includes('NOT_FOUND')) {
    return 'Modèle Gemini introuvable ou non supporté (404).';
  }
  if (statusCode === 503 || upper.includes('UNAVAILABLE') || upper.includes('HIGH DEMAND') || upper.includes('OVERLOADED')) {
    return 'Service Gemini temporairement saturé (503). Réessayez dans quelques instants.';
  }
  if (statusCode === 429 || upper.includes('RESOURCE_EXHAUSTED') || upper.includes('RATE LIMIT')) {
    return 'Quota ou débit Gemini temporairement atteint (429). Patientez quelques secondes avant de relancer.';
  }
  if (upper.includes('TIMEOUT GEMINI')) {
    return message.trim();
  }

  if (innerMessage) {
    return `Erreur Gemini (${statusCode || 'API'}): ${innerMessage.slice(0, 180)}`;
  }

  const withoutJson = message.replace(/\s*\{[\s\S]*\}\s*$/, '').trim();
  return (withoutJson || message).slice(0, 220);
}

export function adaptConfigForModel(
  config: GenerateContentParameters['config'],
  model: string
): GenerateContentParameters['config'] {
  if (!config) return undefined;
  if (model === FALLBACK_GEMINI_MODEL && config.thinkingConfig) {
    const rest = { ...config };
    delete rest.thinkingConfig;
    return rest;
  }
  return config;
}

async function callWithOptionalTimeout(
  ai: GoogleGenAI,
  params: GenerateContentParameters,
  timeoutMs?: number
): Promise<GenerateContentResponse> {
  if (!timeoutMs || timeoutMs <= 0) {
    return ai.models.generateContent(params);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ai.models.generateContent(params),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timeout Gemini (${Math.round(timeoutMs / 1000)}s)`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function generateContentWithRetry(
  ai: GoogleGenAI,
  params: Omit<GenerateContentParameters, 'model'> & { model?: string },
  opts: GeminiRetryOptions = {}
): Promise<GenerateContentResponse> {
  const primaryModel = params.model || DEFAULT_GEMINI_MODEL;
  const fallbackModel =
    opts.fallbackModel === undefined
      ? primaryModel === DEFAULT_GEMINI_MODEL
        ? FALLBACK_GEMINI_MODEL
        : null
      : opts.fallbackModel;

  const maxPrimaryAttempts = Math.max(1, opts.maxPrimaryAttempts ?? 3);
  const maxFallbackAttempts = Math.max(1, opts.maxFallbackAttempts ?? 2);
  const retryDelays = opts.retryDelaysMs ?? [1500, 3500];
  const sleep = opts.sleepFn ?? defaultSleep;

  const modelQueue: Array<{ model: string; maxAttempts: number }> = [
    { model: primaryModel, maxAttempts: maxPrimaryAttempts },
  ];
  if (fallbackModel && fallbackModel !== primaryModel) {
    modelQueue.push({ model: fallbackModel, maxAttempts: maxFallbackAttempts });
  }

  let lastError: unknown;

  for (const stage of modelQueue) {
    for (let attempt = 1; attempt <= stage.maxAttempts; attempt++) {
      try {
        return await callWithOptionalTimeout(
          ai,
          {
            ...params,
            model: stage.model,
            config: adaptConfigForModel(params.config, stage.model),
          },
          opts.timeoutMs
        );
      } catch (err) {
        lastError = err;
        const info = extractRawErrorInfo(err);
        if (!isTransientGeminiError(err)) {
          throw new GeminiApiError(formatGeminiErrorMessage(err), {
            statusCode: info.statusCode,
            retryable: false,
            cause: err,
          });
        }
        const hasMoreInStage = attempt < stage.maxAttempts;
        const hasNextStage = stage !== modelQueue[modelQueue.length - 1];
        if (!hasMoreInStage && !hasNextStage) {
          break;
        }
        const delayMs = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)] ?? 1500;
        opts.onRetry?.({
          model: stage.model,
          attempt,
          error: formatGeminiErrorMessage(err),
          delayMs,
        });
        if (delayMs > 0) {
          await sleep(delayMs);
        }
      }
    }
  }

  const finalInfo = extractRawErrorInfo(lastError);
  throw new GeminiApiError(formatGeminiErrorMessage(lastError), {
    statusCode: finalInfo.statusCode,
    retryable: true,
    cause: lastError,
  });
}

function sanitizeLlmJson(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  const stack: Array<'{' | '['> = [];
  let expectKey = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];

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
        // Vérifie si le guillemet ferme vraiment la chaîne JSON selon le contexte suivant.
        let j = i + 1;
        while (j < input.length && /\s/.test(input[j])) j += 1;
        const next = j < input.length ? input[j] : '';
        const top = stack[stack.length - 1];
        const validAfterKey = expectKey && next === ':';
        const validAfterValue =
          !expectKey &&
          (next === ',' ||
            next === '' ||
            (top === '{' && next === '}') ||
            (top === '[' && next === ']'));

        if (validAfterKey || validAfterValue) {
          out += '"';
          inString = false;
        } else {
          out += '\\"';
        }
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
    if (ch === '{') {
      stack.push('{');
      expectKey = true;
      out += ch;
      continue;
    }
    if (ch === '[') {
      stack.push('[');
      expectKey = false;
      out += ch;
      continue;
    }
    if (ch === '}' || ch === ']') {
      stack.pop();
      expectKey = false;
      out += ch;
      continue;
    }
    if (ch === ':') {
      expectKey = false;
      out += ch;
      continue;
    }
    if (ch === ',') {
      expectKey = stack[stack.length - 1] === '{';
      out += ch;
      continue;
    }
    out += ch;
  }

  return out.replace(/,\s*([}\]])/g, '$1');
}

function recoverTruncatedJson<T>(input: string): T | null {
  const candidates: Array<{ endIdx: number; openStack: Array<'{' | '['> }> = [];
  const stack: Array<'{' | '['> = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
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
    } else if (ch === '{' || ch === '[') {
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      stack.pop();
      candidates.push({ endIdx: i + 1, openStack: [...stack] });
    }
  }

  const start = Math.max(0, candidates.length - 16);
  for (let idx = candidates.length - 1; idx >= start; idx -= 1) {
    const { endIdx, openStack } = candidates[idx];
    const prefix = input.slice(0, endIdx).replace(/,\s*$/, '');
    const suffix = [...openStack]
      .reverse()
      .map((opener) => (opener === '{' ? '}' : ']'))
      .join('');
    try {
      return JSON.parse(`${prefix}${suffix}`.replace(/,\s*([}\]])/g, '$1')) as T;
    } catch {
      // Essaie un point de coupure précédent
    }
  }
  return null;
}

export function extractJsonFromModelText<T>(rawText: string | undefined | null, fallbackValue: T): T {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();

  if (!cleaned) return fallbackValue;

  const firstObj = cleaned.indexOf('{');
  const firstArr = cleaned.indexOf('[');
  const startIdx =
    firstObj === -1 ? firstArr : firstArr === -1 ? firstObj : Math.min(firstObj, firstArr);
  const jsonSlice = startIdx > 0 ? cleaned.slice(startIdx) : cleaned;

  const attempts = [cleaned, jsonSlice, sanitizeLlmJson(jsonSlice)];
  const objMatch = cleaned.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
  if (objMatch) {
    attempts.push(objMatch[1], sanitizeLlmJson(objMatch[1]));
  }

  for (const attempt of attempts) {
    if (!attempt) continue;
    try {
      return JSON.parse(attempt) as T;
    } catch {
      // Passe à la stratégie suivante
    }
  }

  const recovered = recoverTruncatedJson<T>(sanitizeLlmJson(jsonSlice));
  if (recovered !== null) {
    return recovered;
  }

  throw new Error('Réponse JSON Gemini invalide ou tronquée.');
}
