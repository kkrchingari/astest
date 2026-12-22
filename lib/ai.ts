import { GoogleGenAI } from "@google/genai";

export interface AIMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AICallOptions {
  json?: boolean;
  temperature?: number;
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
}

const OPENROUTER_FALLBACK_MODELS = [
  ...(process.env.OPENROUTER_MODEL ? [process.env.OPENROUTER_MODEL] : []),
  'openai/gpt-4o-mini',
  'meta-llama/llama-3.3-70b-instruct',
  'openai/gpt-oss-120b',
  'nvidia/nemotron-3.5-super-vl:free',
];

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function cleanJsonFences(text: string): string {
  return text.replace(/```json/gi, '').replace(/```/g, '').trim();
}

export function extractJson<T = any>(raw: string): T {
  const cleaned = cleanJsonFences(raw || '');
  if (!cleaned) {
    throw new Error('Empty JSON response from AI');
  }

  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Try extracting the first JSON object or array substring
    const firstObj = cleaned.indexOf('{');
    const lastObj = cleaned.lastIndexOf('}');
    const firstArr = cleaned.indexOf('[');
    const lastArr = cleaned.lastIndexOf(']');

    let candidate = '';
    if (firstArr !== -1 && (firstObj === -1 || firstArr < firstObj) && lastArr > firstArr) {
      candidate = cleaned.slice(firstArr, lastArr + 1);
    } else if (firstObj !== -1 && lastObj > firstObj) {
      candidate = cleaned.slice(firstObj, lastObj + 1);
    } else {
      candidate = cleaned;
    }

    // Replace unescaped literal control chars that break JSON.parse
    const sanitized = candidate.replace(/[\u0000-\u001F\u007F]/g, (ch) => {
      if (ch === '\n' || ch === '\r' || ch === '\t') return ' ';
      return '';
    });

    return JSON.parse(sanitized) as T;
  }
}

function buildGeminiInput(nonSystemMessages: AIMessage[]): string {
  if (nonSystemMessages.length === 0) {
    return 'Proceed according to the instructions and return the requested response.';
  }

  if (nonSystemMessages.length === 1) {
    return nonSystemMessages[0].content;
  }

  // Format multi-turn conversation as an explicit transcript so assistant-first
  // conversations (like persona greetings) always work reliably.
  const formatted = nonSystemMessages
    .map((m) => {
      const label = m.role === 'assistant' ? 'CLIENT_PERSONA' : 'ASTROLOGER';
      return `${label}: ${m.content}`;
    })
    .join('\n');

  return `${formatted}\n\nRespond naturally as the next CLIENT_PERSONA message only (do not include the prefix).`;
}

// Gemini usually answers in about 2s but occasionally stalls. If the first request
// is still waiting after this long, send a second one and use whichever answers first.
const HEDGE_AFTER_MS = 4000;

export async function withHedge<T>(request: () => Promise<T>, afterMs = HEDGE_AFTER_MS): Promise<T> {
  const first = request();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<'slow'>((resolve) => {
    timer = setTimeout(() => resolve('slow'), afterMs);
  });
  try {
    const result = await Promise.race([first.then((value) => ({ value })), slow]);
    if (result !== 'slow') return result.value;
  } finally {
    clearTimeout(timer);
  }
  try {
    return await Promise.any([first, request()]);
  } catch (err: any) {
    throw err?.errors?.[0] || err;
  }
}

const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-helium'];

async function callGemini(messages: AIMessage[], opts: AICallOptions): Promise<string> {
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('GEMINI_API_KEY is not configured');
  }

  const systemParts = messages.filter((m) => m.role === 'system').map((m) => m.content);
  const nonSystemMessages = messages.filter((m) => m.role !== 'system');
  const systemInstruction = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;
  const input = buildGeminiInput(nonSystemMessages);

  let lastError: any = null;
  for (const model of GEMINI_MODELS) {
    try {
      const request: any = {
        model,
        input,
        store: false,
      };

      if (systemInstruction) {
        request.system_instruction = systemInstruction;
      }

      if (opts.thinkingLevel) {
        request.generation_config = { thinking_level: opts.thinkingLevel };
      }

      if (opts.json) {
        request.response_format = {
          type: 'text',
          mime_type: 'application/json',
        };
      }

      const interaction = (await Promise.race([
        withHedge(() => ai.interactions.create(request)),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`Gemini (${model}) timed out after 30s`)), 30000)
        ),
      ])) as any;

      const rawText = interaction?.output_text?.trim() || '';
      if (!rawText) {
        throw new Error(`Gemini (${model}) returned an empty response`);
      }

      return opts.json ? cleanJsonFences(rawText) : rawText;
    } catch (err: any) {
      lastError = err;
      console.warn(`Gemini model ${model} failed, trying next:`, err?.message || err);
    }
  }

  throw lastError || new Error('All Gemini models failed');
}

async function callOpenRouter(messages: AIMessage[], opts: AICallOptions): Promise<string> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is not configured');
  }

  let lastError: any = null;
  const models = Array.from(new Set(OPENROUTER_FALLBACK_MODELS));

  // Ensure OpenRouter always has at least one non-system message if supported models require it
  const formattedMessages =
    messages.every((m) => m.role === 'system')
      ? [...messages, { role: 'user' as const, content: 'Proceed according to the instructions.' }]
      : messages;

  for (const model of models) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': process.env.APP_URL || 'https://astrolive.app',
          'X-Title': 'Astrolive Vetting',
        },
        body: JSON.stringify({
          model,
          messages: formattedMessages.map((m) => ({
            role: m.role,
            content: m.content,
          })),
          temperature: opts.temperature ?? 0.2,
          ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
        }),
        signal: controller.signal,
      });

      clearTimeout(timeout);

      const responseText = await response.text().catch(() => '');
      if (!response.ok) {
        lastError = new Error(`OpenRouter (${model}) HTTP ${response.status}`);
        console.warn(`OpenRouter model ${model} failed (${response.status}), trying next...`);
        continue;
      }

      if (!responseText) {
        lastError = new Error(`OpenRouter (${model}) returned empty body`);
        continue;
      }

      const data = JSON.parse(responseText);
      const text = data.choices?.[0]?.message?.content?.trim() || '';
      if (!text) {
        lastError = new Error(`OpenRouter (${model}) returned empty content`);
        continue;
      }

      return opts.json ? cleanJsonFences(text) : text;
    } catch (err: any) {
      clearTimeout(timeout);
      lastError = err;
      console.warn(`OpenRouter fallback error (${model}):`, err?.message || err);
    }
  }

  throw lastError || new Error('All OpenRouter fallback models failed');
}

export async function callAI(messages: AIMessage[], opts: AICallOptions = {}): Promise<string> {
  // 1. Primary: Gemini (gemini-helium via Interactions API)
  try {
    return await callGemini(messages, opts);
  } catch (geminiErr: any) {
    console.warn('Gemini primary call failed, falling back to OpenRouter:', geminiErr?.message || geminiErr);
  }

  // 2. Fallback: OpenRouter multi-model chain
  try {
    return await callOpenRouter(messages, opts);
  } catch (openRouterErr: any) {
    console.error('OpenRouter fallback also failed:', openRouterErr?.message || openRouterErr);
    throw new Error('AI service is temporarily unavailable. Please retry in a moment.');
  }
}
