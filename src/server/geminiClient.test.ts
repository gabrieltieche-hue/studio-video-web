import test from 'node:test';
import assert from 'node:assert/strict';
import { ThinkingLevel, type GoogleGenAI } from '@google/genai';
import {
  DEFAULT_GEMINI_MODEL,
  FALLBACK_GEMINI_MODEL,
  adaptConfigForModel,
  extractJsonFromModelText,
  formatGeminiErrorMessage,
  generateContentWithRetry,
  isNonRetryableGeminiError,
  isTransientGeminiError,
} from './geminiClient';

function createMockAi(
  handler: (callIndex: number, params: { model: string; config?: Record<string, unknown> }) => Promise<{ text: string }>
): { ai: GoogleGenAI; calls: Array<{ model: string; config?: Record<string, unknown> }> } {
  const calls: Array<{ model: string; config?: Record<string, unknown> }> = [];
  const ai = {
    models: {
      generateContent: async (params: { model: string; config?: Record<string, unknown> }) => {
        calls.push({ model: params.model, config: params.config as Record<string, unknown> | undefined });
        return handler(calls.length, params);
      },
    },
  } as unknown as GoogleGenAI;
  return { ai, calls };
}

test('generateContentWithRetry retries transient 503 with backoff and succeeds on primary model', async () => {
  const sleeps: number[] = [];
  const { ai, calls } = createMockAi(async (idx) => {
    if (idx === 1) {
      throw new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}');
    }
    return { text: '{"ok":true}' };
  });

  const res = await generateContentWithRetry(
    ai,
    {
      model: DEFAULT_GEMINI_MODEL,
      contents: 'test prompt',
      config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
    },
    {
      retryDelaysMs: [250, 500],
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    }
  );

  assert.equal(res.text, '{"ok":true}');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, DEFAULT_GEMINI_MODEL);
  assert.equal(calls[1].model, DEFAULT_GEMINI_MODEL);
  assert.deepEqual(sleeps, [250]);
});

test('generateContentWithRetry falls back to gemini-3.1-flash-lite and drops incompatible thinkingConfig after persistent 503', async () => {
  const sleeps: number[] = [];
  const { ai, calls } = createMockAi(async (_idx, params) => {
    if (params.model === DEFAULT_GEMINI_MODEL) {
      throw new Error('Got status: 503 UNAVAILABLE. {"error":{"code":503,"status":"UNAVAILABLE"}}');
    }
    return { text: '{"ok":"fallback"}' };
  });

  const res = await generateContentWithRetry(
    ai,
    {
      model: DEFAULT_GEMINI_MODEL,
      contents: 'test prompt',
      config: {
        responseMimeType: 'application/json',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      },
    },
    {
      maxPrimaryAttempts: 2,
      maxFallbackAttempts: 1,
      retryDelaysMs: [100, 200],
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    }
  );

  assert.equal(res.text, '{"ok":"fallback"}');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].model, DEFAULT_GEMINI_MODEL);
  assert.equal(calls[1].model, DEFAULT_GEMINI_MODEL);
  assert.equal(calls[2].model, FALLBACK_GEMINI_MODEL);
  assert.equal(calls[2].config?.thinkingConfig, undefined);
  assert.equal(calls[2].config?.responseMimeType, 'application/json');
  assert.deepEqual(sleeps, [100, 200]);
});

test('generateContentWithRetry does NOT retry non-transient 400 API_KEY_INVALID and formats clean French error', async () => {
  let sleepCalled = false;
  const { ai, calls } = createMockAi(async () => {
    throw new Error('{"error":{"code":400,"message":"API key not valid","status":"API_KEY_INVALID"}}');
  });

  await assert.rejects(
    () =>
      generateContentWithRetry(
        ai,
        { model: DEFAULT_GEMINI_MODEL, contents: 'test' },
        {
          sleepFn: async () => {
            sleepCalled = true;
          },
        }
      ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Clé API Gemini invalide/);
      assert.ok(!err.message.includes('{"error"'));
      assert.equal(isNonRetryableGeminiError(err), true);
      assert.equal(isTransientGeminiError(err), false);
      return true;
    }
  );

  assert.equal(calls.length, 1);
  assert.equal(sleepCalled, false);
});

test('formatGeminiErrorMessage translates 503 and 429 JSON dumps into readable French', () => {
  const err503 = new Error(
    '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'
  );
  const msg503 = formatGeminiErrorMessage(err503);
  assert.match(msg503, /temporairement saturé \(503\)/);
  assert.ok(!msg503.includes('{"error"'));

  const err429 = new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}');
  const msg429 = formatGeminiErrorMessage(err429);
  assert.match(msg429, /Quota ou débit Gemini/);
});

test('adaptConfigForModel removes thinkingConfig only for fallback flash-lite model', () => {
  const cfg = {
    responseMimeType: 'application/json',
    thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
  };
  assert.equal(adaptConfigForModel(cfg, DEFAULT_GEMINI_MODEL)?.thinkingConfig?.thinkingLevel, ThinkingLevel.LOW);
  assert.equal(adaptConfigForModel(cfg, FALLBACK_GEMINI_MODEL)?.thinkingConfig, undefined);
});

test('extractJsonFromModelText repairs unescaped internal quotes, raw newlines, and trailing commas', () => {
  const raw = [
    '```json',
    '{',
    '  "cues": [',
    '    {"start": 0.0, "end": 2.5, "text": "Il a dit "bonjour" à tout le monde\net il est parti"},',
    '  ],',
    '}',
    '```',
  ].join('\n');

  const parsed = extractJsonFromModelText<{ cues: Array<{ start: number; end: number; text: string }> }>(
    raw,
    { cues: [] }
  );
  assert.equal(parsed.cues.length, 1);
  assert.match(parsed.cues[0].text, /bonjour/);
  assert.match(parsed.cues[0].text, /\n/);
});

test('extractJsonFromModelText recovers completed items from truncated JSON responses', () => {
  const truncated =
    '{"cues":[{"start":0.0,"end":2.0,"text":"Premier segment"},{"start":2.1,"end":4.5,"text":"Deuxième segment"},{"start":4.6,"end":6.0,"text":"Troisième segment coupé en plein mil';

  const parsed = extractJsonFromModelText<{ cues: Array<{ start: number; end: number; text: string }> }>(
    truncated,
    { cues: [] }
  );
  assert.equal(parsed.cues.length, 2);
  assert.equal(parsed.cues[0].text, 'Premier segment');
  assert.equal(parsed.cues[1].text, 'Deuxième segment');
});
