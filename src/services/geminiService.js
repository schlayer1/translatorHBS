import { getLanguage } from '../data/languages';

const CENTRAL_GEMINI_CONFIG_URL = 'https://appportalhbs.vercel.app/gemini-config.json';
const MODEL_CONFIG_CACHE_KEY = 'hbs_gemini_model_config_v1';
const CONFIG_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CONFIG_RETRY_COOLDOWN_MS = 60 * 1000;
const CONFIG_FETCH_TIMEOUT_MS = 2500;
const VALID_MODEL_ID_RE = /^gemini-[a-z0-9._-]+$/i;

// Known stable Free-Tier model identifiers in order of preference (offline fallback)
const DEFAULT_TRUSTED_MODELS = [
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-flash-latest',
];

const DEFAULT_THINKING_NATIVE_PREFIXES = ['gemini-helium', 'gemini-4-'];

const DEFAULT_EXCLUDED_MODELS = [
  'gemini-1.0-pro',
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-2.0-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
  'gemini-3.5-flash',
  'gemini-3.7-flash',
  'gemini-3-flash-preview',
  'gemini-3-pro-preview',
  'gemini-3.1-flash-lite-preview',
  'gemini-3.1-pro-preview',
  'gemini-pro-latest',
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-4-neon',
];

const DEFAULT_MODEL_CONFIG = {
  cascade: DEFAULT_TRUSTED_MODELS,
  thinkingNativePrefixes: DEFAULT_THINKING_NATIVE_PREFIXES,
  excluded: DEFAULT_EXCLUDED_MODELS,
};

let inMemoryConfig = null;
let inMemoryConfigFetchedAt = 0;
let lastConfigRefreshFailedAt = 0;
let inFlightConfigRefresh = null;
let cachedWorkingModel = null;

function sanitizeModelConfig(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.cascade)) return null;

  const excludedSet = new Set(DEFAULT_EXCLUDED_MODELS.map((m) => m.toLowerCase()));
  if (Array.isArray(raw.excluded)) {
    for (const item of raw.excluded) {
      if (typeof item === 'string') {
        const clean = item.trim().toLowerCase();
        if (clean) excludedSet.add(clean);
      }
    }
  }

  const cascade = [];
  for (const item of raw.cascade) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!VALID_MODEL_ID_RE.test(clean) || excludedSet.has(clean.toLowerCase())) continue;
    if (!cascade.includes(clean)) cascade.push(clean);
  }
  if (cascade.length === 0) return null;

  const thinkingNativePrefixes = Array.isArray(raw.thinkingNativePrefixes)
    ? raw.thinkingNativePrefixes
        .filter((p) => typeof p === 'string' && VALID_MODEL_ID_RE.test(p.trim()))
        .map((p) => p.trim())
    : [];

  return {
    cascade,
    thinkingNativePrefixes:
      thinkingNativePrefixes.length > 0
        ? thinkingNativePrefixes
        : DEFAULT_THINKING_NATIVE_PREFIXES,
    excluded: Array.from(excludedSet),
  };
}

function readPersistedConfig() {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(MODEL_CONFIG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const config = sanitizeModelConfig(parsed?.config);
    const fetchedAt = Number(parsed?.fetchedAt || 0);
    if (!config || !Number.isFinite(fetchedAt)) return null;
    return { config, fetchedAt };
  } catch {
    return null;
  }
}

async function refreshModelConfig(force = false) {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') {
    return inMemoryConfig || DEFAULT_MODEL_CONFIG;
  }

  const now = Date.now();
  if (!force && inMemoryConfig && now - inMemoryConfigFetchedAt < CONFIG_CACHE_TTL_MS) {
    return inMemoryConfig;
  }
  if (!force && now - lastConfigRefreshFailedAt < CONFIG_RETRY_COOLDOWN_MS) {
    return inMemoryConfig || readPersistedConfig()?.config || DEFAULT_MODEL_CONFIG;
  }
  if (inFlightConfigRefresh) {
    return inFlightConfigRefresh;
  }

  inFlightConfigRefresh = (async () => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CONFIG_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(CENTRAL_GEMINI_CONFIG_URL, {
        method: 'GET',
        signal: controller.signal,
        cache: 'no-cache',
        headers: { Accept: 'application/json' },
      });
      clearTimeout(timeoutId);
      if (res.ok) {
        const json = await res.json().catch(() => null);
        const sanitized = sanitizeModelConfig(json);
        if (sanitized) {
          const fetchedAt = Date.now();
          inMemoryConfig = sanitized;
          inMemoryConfigFetchedAt = fetchedAt;
          lastConfigRefreshFailedAt = 0;
          try {
            localStorage.setItem(
              MODEL_CONFIG_CACHE_KEY,
              JSON.stringify({ config: sanitized, fetchedAt })
            );
          } catch {
            // ignore quota/storage errors
          }
          return sanitized;
        }
      }
    } catch {
      clearTimeout(timeoutId);
    } finally {
      inFlightConfigRefresh = null;
    }

    lastConfigRefreshFailedAt = Date.now();
    return inMemoryConfig || readPersistedConfig()?.config || DEFAULT_MODEL_CONFIG;
  })();

  return inFlightConfigRefresh;
}

function getModelConfig() {
  const now = Date.now();
  if (inMemoryConfig) {
    if (now - inMemoryConfigFetchedAt >= CONFIG_CACHE_TTL_MS) {
      void refreshModelConfig();
    }
    return inMemoryConfig;
  }

  const persisted = readPersistedConfig();
  if (persisted) {
    inMemoryConfig = persisted.config;
    inMemoryConfigFetchedAt = persisted.fetchedAt;
    if (now - persisted.fetchedAt >= CONFIG_CACHE_TTL_MS) {
      void refreshModelConfig();
    }
    return persisted.config;
  }

  void refreshModelConfig();
  return DEFAULT_MODEL_CONFIG;
}

function isThinkingNativeModel(modelName, prefixes) {
  return prefixes.some((p) =>
    p.endsWith('-') ? modelName.startsWith(p) : modelName === p || modelName.startsWith(`${p}-`)
  );
}

export async function discoverBestModel() {
  const config = getModelConfig();
  return { model: cachedWorkingModel || config.cascade[0] || DEFAULT_TRUSTED_MODELS[0], version: 'v1beta' };
}

async function executeGeminiRequest({ key, systemInstruction, prompt, temperature = 0.2 }) {
  const config = getModelConfig();
  const customKey = (key || '').trim();

  // 1. Primärer Pfad: Sicherer Serverless-Proxy (/api/gemini)
  try {
    const proxyRes = await fetch('/api/gemini', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        apiKey: customKey || 'serverless-proxy',
        systemPrompt: systemInstruction,
        userPrompt: prompt,
        model: cachedWorkingModel || 'auto',
        temperature,
        responseMimeType: 'application/json',
      }),
    });

    if (proxyRes.ok) {
      const data = await proxyRes.json();
      if (data?.text) {
        cachedWorkingModel = data.model || config.cascade[0] || DEFAULT_TRUSTED_MODELS[0];
        return {
          candidateText: data.text,
          modelUsed: cachedWorkingModel,
          versionUsed: 'v1beta',
        };
      }
    }

    if (proxyRes.status !== 404) {
      const errData = await proxyRes.json().catch(() => ({}));
      throw new Error(errData?.error || `HTTP ${proxyRes.status} vom Gemini-Proxy`);
    }
  } catch (proxyErr) {
    if (proxyErr?.message && !proxyErr.message.includes('404')) {
      throw proxyErr;
    }
  }

  // 2. Fallback bei 404 nur mit persönlichem Key
  if (!customKey) {
    throw new Error('Der Gemini-Server-Proxy (/api/gemini) ist nicht erreichbar.');
  }

  const candidateModels = cachedWorkingModel
    ? [cachedWorkingModel, ...config.cascade.filter((m) => m !== cachedWorkingModel)]
    : config.cascade;

  const clampedTemperature =
    typeof temperature === 'number' && Number.isFinite(temperature)
      ? Math.max(0, Math.min(2, temperature))
      : 0.2;

  let lastError = null;
  for (const model of candidateModels) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(customKey)}`;
    const generationConfig = {
      responseMimeType: 'application/json',
      maxOutputTokens: 2048,
    };
    if (!isThinkingNativeModel(model, config.thinkingNativePrefixes)) {
      generationConfig.temperature = clampedTemperature;
    }
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: `${systemInstruction}\n\n${prompt}` }] }],
          generationConfig,
        }),
      });
      if (response.ok) {
        const data = await response.json();
        const parts = Array.isArray(data.candidates?.[0]?.content?.parts)
          ? data.candidates[0].content.parts
          : [];
        const nonThoughtParts = parts.filter(
          (p) => !p?.thought && typeof p?.text === 'string' && p.text.trim().length > 0
        );
        const candidateText =
          nonThoughtParts.length > 0
            ? nonThoughtParts.map((p) => p.text).join('\n')
            : parts[0]?.text;
        if (candidateText) {
          cachedWorkingModel = model;
          return { candidateText, modelUsed: model, versionUsed: 'v1beta' };
        }
      } else {
        const errData = await response.json().catch(() => ({}));
        const errMsg = errData.error?.message || `HTTP ${response.status}`;
        lastError = new Error(errMsg);
        if (response.status === 400 && (errMsg.includes('API_KEY_INVALID') || errMsg.includes('key not valid'))) {
          throw new Error('Der eingegebene Gemini API-Schlüssel ist ungültig. Bitte prüfe den Schlüssel in den Optionen.');
        }
      }
    } catch (e) {
      lastError = e;
      if (e.message?.includes('ungültig')) throw e;
    }
  }

  throw lastError || new Error('Kein funktionierendes Gemini-Modell erreichbar.');
}

export const geminiService = {
  // Live end-to-end test via Proxy (oder optional mit persönlichem Key)
  async testConnection(key = '') {
    const config = await refreshModelConfig();
    const cleanKey = (key || '').trim();
    const testResult = await executeGeminiRequest({
      key: cleanKey,
      systemInstruction: 'Du bist ein KI-Tester. Antworte als JSON: {"status": "ok"}',
      prompt: 'Test',
      temperature: 0.1,
    });

    return {
      success: true,
      activeModel: testResult.modelUsed,
      version: testResult.versionUsed,
      availableCount: config.cascade.length,
    };
  },

  async translate({ text, sourceLang, targetLang, simplified = false, pedagogicalTone = 'student', isSpokenInput = false, apiKey = '' }) {
    const key = (apiKey || '').trim();

    const sourceObj = getLanguage(sourceLang);
    const targetObj = getLanguage(targetLang);
    const sourceName = sourceObj?.name || sourceLang;
    const targetName = targetObj?.name || targetLang;
    const isStudentMode = pedagogicalTone === 'student';

    const systemInstruction = `Du bist ein hochengagierter, pädagogischer Sprach- und Kulturmittler für die Staatliche Regelschule Heimbürgeschule Kahla.
Deine Übersetzungen dürfen NIEMALS klingen wie ein stumpfer, wörtlicher Standard-Google-Übersetzer.
Stattdessen übersetzt du mit Herz, pädagogischem Sachverstand und kultureller Sensibilität für Schülerinnen, Schüler und Familien, die Deutsch als Zweitsprache (DaZ) lernen.

PÄDAGOGISCHE LEITLINIEN:
1. ZIELGRUPPE & TONFALL:
${isStudentMode 
  ? '- SCHÜLER-MODUS (Kindgerecht & Ermutigend): Sprich das Kind freundlich, respektvoll und auf Augenhöhe an (vertraute Du-Form in der Zielsprache). Verwende klare, kurze Sätze. Baue ermutigende Wärme ein ("Du schaffst das", "Wir helfen dir").' 
  : '- ELTERN-MODUS (Wertschätzend & Partnerschaftlich): Sprich die Eltern respektvoll und höflich an (formelle Höflichkeitsform in der Zielsprache, z. B. ukr. "Ви", russ. "Вы", rum. "Dumneavoastră", ung. "Önök"). Vermeide unzugängliches deutsches Behördendeutsch (Amtsdeutsch). Formuliere Anliegen klar, einladend und kooperativ.'}

2. SCHULBEGRIFFE & KULTURKONTEXT:
- Typische deutsche Schulbegriffe (z. B. "Hausaufgabenheft", "Wandertag", "Mensa", "Schultasche", "Krankmeldung", "Entschuldigung") nicht nur wörtlich übersetzen, sondern so formulieren, dass der praktische Sinn für die Familie sofort verständlich ist.

3. SPRACHNIVEAU:
${simplified ? '- VEREINFACHTE SPRACHE AKTIV: Extrem einfach, elementarer Wortschatz (DaZ Niveau A1), keine Schachtelsätze.' : '- Natürliches, lebendiges und grammatikalisch einwandfreies Idiom der Zielsprache.'}

4. LAUTSCHRIFT (PHONETIK):
- Gib bei Sprachen mit nicht-lateinischer Schrift (z. B. Ukrainisch, Russisch, Arabisch, Farsi) IMMER eine leicht lesbare Lautschrift in lateinischen Buchstaben an, damit die deutsche Lehrkraft den Satz auch selbst laut und verständlich vorlesen kann.

5. MIKROFON-SPRACHEINGABE / AKZENT-KORREKTUR:
${isSpokenInput 
  ? '- Der Text stammt aus einer MIKROFON-SPRACHAUFNAHME im Klassenzimmer (mit möglichem Akzent von DaZ-Kindern oder Hintergrundunruhe). Korrigiere automatisch typische Hörfehler (z. B. "seite vier zig" -> "Seite 40", "haus auf gabe" -> "Hausaufgabe", "ich mus klo" -> "Darf ich auf die Toilette gehen?") und übersetze den beabsichtigten Sinn fehlerfrei!' 
  : '- Schriftliche Eingabe.'}

Ausgangssprache: ${sourceName}
Zielsprache: ${targetName}

Gib deine Antwort AUSSCHLIESSLICH als valides JSON in folgendem Format zurück:
{
  "translation": "Die pädagogisch feinfühlige, natürliche Übersetzung",
  "phonetic": "Lautschrift für die Lehrkraft in lateinischen Buchstaben",
  "pedagogicalTip": "Ein kurzer didaktischer Hinweis für die Lehrkraft falls sinnvoll (z.B. zur Aussprache oder kulturellen Einordnung, sonst leer)"
}`;

    const prompt = `Übersetze folgenden Text von ${sourceName} nach ${targetName}:\n"${text}"`;

    const { candidateText, modelUsed } = await executeGeminiRequest({
      key,
      systemInstruction,
      prompt,
      temperature: 0.2,
    });

    try {
      const parsed = JSON.parse(candidateText);
      return {
        translation: parsed.translation || '',
        phonetic: parsed.phonetic || '',
        pedagogicalTip: parsed.pedagogicalTip || '',
        modelUsed,
      };
    } catch (e) {
      return {
        translation: candidateText.trim(),
        phonetic: '',
        pedagogicalTip: '',
        modelUsed,
      };
    }
  },

  async polishAndTranslateParentLetter({ germanDraft, targetLang = 'uk', apiKey = '' }) {
    const key = (apiKey || '').trim();

    const targetObj = getLanguage(targetLang);
    const targetName = targetObj?.name || targetLang;
    const flag = targetObj?.flag || '🌐';

    const systemInstruction = `Du bist ein hochqualifizierter Text- und Sprachexperte für Schulkommunikation an der Staatlichen Regelschule Heimbürgeschule Kahla (auf dem Niveau von DeepL Write und professioneller Redaktion).

Deine Aufgabe:
Eine Lehrkraft hat einen deutschen Entwurf oder Stichpunkte für ein Elternanschreiben verfasst, das über die Schulplattform EduPage verschickt werden soll.
Die Empfänger sind Eltern, die Deutsch noch nicht fließend beherrschen (Muttersprache: ${targetName}).

Führe zwei Schritte durch:
1. DEUTSCHER TEXT-SCHLIFF (DeepL Write Niveau):
   - Verwandle den Entwurf in ein stilistisch einwandfreies, herzliches, glasklares und professionelles deutsches Elternanschreiben.
   - Angemessene Anrede ("Liebe Eltern," oder "Sehr geehrte Eltern,"), übersichtliche Absätze, freundliche Grußformel.
   - Kein unverständliches Amtsdeutsch, sondern partnerschaftlich und lösungsorientiert.
2. ZIELSPRACHEN-ÜBERSETZUNG (${targetName}):
   - Übersetze den polierten Text in natürliches, respektvolles und fehlerfreies ${targetName}.
   - Verwende die angemessene Höflichkeitsform (im Ukrainischen "Ви", im Rumänischen "Dumneavoastră", im Ungarischen "Önök").
   - Kulturell einfühlsam und klar.

Antworte AUSSCHLIESSLICH als valides JSON:
{
  "polishedGerman": "Der perfekt geschliffene deutsche Text",
  "translatedLetter": "Die hochwertige Übersetzung in ${targetName}",
  "bilingualEduPageText": "🇩🇪 [Deutsche Fassung]\n\n...\n\n────────────────────\n${flag} [${targetName} / Übersetzung]\n\n...",
  "writingTips": "Kurzer didaktischer Tipp oder organisatorischer Hinweis (sonst leer)"
}`;

    const prompt = `Hier ist der deutsche Entwurf der Lehrkraft für EduPage:\n"""\n${germanDraft}\n"""`;

    const { candidateText, modelUsed } = await executeGeminiRequest({
      key,
      systemInstruction,
      prompt,
      temperature: 0.3,
    });

    try {
      const parsed = JSON.parse(candidateText);
      const bilingual = parsed.bilingualEduPageText || 
`🇩🇪 [Deutsche Fassung]
${parsed.polishedGerman}

────────────────────
${flag} [${targetName} / Übersetzung]
${parsed.translatedLetter}`;

      return {
        polishedGerman: parsed.polishedGerman || germanDraft,
        translatedLetter: parsed.translatedLetter || '',
        bilingualEduPageText: bilingual,
        writingTips: parsed.writingTips || '',
        modelUsed,
      };
    } catch (e) {
      return {
        polishedGerman: germanDraft,
        translatedLetter: candidateText.trim(),
        bilingualEduPageText: `${germanDraft}\n\n---\n\n${candidateText.trim()}`,
        writingTips: '',
        modelUsed,
      };
    }
  },

};

