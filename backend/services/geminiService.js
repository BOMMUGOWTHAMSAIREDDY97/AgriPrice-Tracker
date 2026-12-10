require('dotenv').config();
const dataService = require('./dataService');

class GeminiService {
  constructor() {
    this.apiKey = process.env.GEMINI_API_KEY || '';
    this.model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    this.fallbackModels = [
      this.model,
      process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash',
      'gemini-flash-latest'
    ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);
    this.cache = new Map();
    this.cacheTTL = 30 * 60 * 1000; // 30 min cache (conserve quota)
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async callGemini(prompt, systemInstruction = '', retries = 2, history = []) {
    if (!this.apiKey) {
      throw new Error('Gemini API key is not configured.');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 22000);

    const contents = [];
    for (const turn of history) {
      if (!turn || !turn.text) continue;
      contents.push({
        role: turn.sender === 'user' ? 'user' : 'model',
        parts: [{ text: String(turn.text) }]
      });
    }
    contents.push({
      role: 'user',
      parts: [{ text: prompt }]
    });

    const payload = { contents };
    if (systemInstruction) {
      payload.systemInstruction = {
        parts: [{ text: systemInstruction }]
      };
    }

    let lastError = null;

    try {
      for (const modelName of this.fallbackModels) {
        const modelUrl = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${this.apiKey}`;
        for (let attempt = 1; attempt <= retries; attempt++) {
          const response = await fetch(modelUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: controller.signal
          });

          if ((response.status === 429 || response.status === 503) && attempt < retries) {
            const backoffMs = 800;
            console.warn(`Gemini model ${modelName} rate-limited/overloaded (${response.status}). Retrying in ${backoffMs}ms (attempt ${attempt}/${retries})...`);
            await this.sleep(backoffMs);
            if (controller.signal.aborted) {
              throw new Error('Gemini request timed out after 22 seconds.');
            }
            continue;
          }

          if (!response.ok) {
            const errText = await response.text();
            lastError = new Error(`Gemini API Error (${response.status}): ${errText}`);
            if (response.status === 404 || response.status === 429 || response.status === 503) {
              console.warn(`Gemini model ${modelName} unavailable (${response.status}). Trying fallback...`);
              break;
            }
            throw lastError;
          }

          const data = await response.json();
          const candidate = data.candidates && data.candidates[0];
          if (candidate && candidate.content && candidate.content.parts) {
            const textParts = candidate.content.parts
              .filter(p => !p.thought && p.text)
              .map(p => p.text);
            if (textParts.length > 0) {
              if (modelName !== this.model) {
                console.log(`Mandi AI responded via fallback model: ${modelName}`);
              }
              return textParts.join('\n');
            }
          }

          lastError = new Error('Empty response from Gemini API');
          break;
        }
      }

      throw lastError || new Error('Gemini API unavailable after retries on all models.');
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error('Gemini request timed out after 22 seconds.');
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  async getAdvisory({ commodity, market, state, currentPrice, forecastPrice, expectedChange, horizon = 7, action = 'WAIT', language = 'English' }) {
    const cacheKey = `advisory||${commodity}||${market}||${horizon}||${language}`;
    const cached = this.cache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp < this.cacheTTL)) {
      return cached.data;
    }

    let langInstruction = `Respond in English.`;
    if (language && language !== 'English') {
      langInstruction = `CRITICAL INSTRUCTION: You MUST write the ENTIRE advisory response in fluent, natural ${language} script (e.g. Hindi in Devanagari, Telugu in Telugu script, Tamil in Tamil script, etc.). Use simple, respectful, and crystal-clear agricultural terminology that a rural Indian farmer easily understands.`;
    }

    const prompt = `You are a senior Indian agricultural market analyst and agronomist. 
Analyze this specific mandi forecast for an Indian farmer or trader:
- Commodity: ${commodity}
- Mandi / Market: ${market} (${state || 'India'})
- Current Live Modal Price: ₹${currentPrice}/quintal
- ${horizon}-Day ML Target Price: ₹${forecastPrice}/quintal (${expectedChange >= 0 ? '+' : ''}${expectedChange}% projected movement)
- ML Model Recommended Action: ${action}
- Language: ${language}

${langInstruction}

Provide an actionable, realistic, and practical advisory broken down into 3 clear sections:
1. "Strategic Verdict": (1-2 sentences on holding vs selling vs phased liquidation)
2. "Key Market Drivers": (2 concise bullet points explaining seasonality, crop perishability, and arrival pressures)
3. "Risk Management Tip": (1 practical recommendation on storage, moisture/grade preservation, or local transport cost offset)

Keep the tone encouraging, professional, and directly useful for farmers.`;

    try {
      const commentary = await this.callGemini(prompt);
      const result = {
        status: 'success',
        commodity,
        market,
        language,
        action,
        commentary,
        model: this.model,
        timestamp: new Date().toISOString()
      };

      this.cache.set(cacheKey, {
        data: result,
        timestamp: Date.now()
      });

      return result;
    } catch (err) {
      console.error('Gemini advisory error:', err.message);

      // Multilingual fallback messages for farmers
      const fallbackTexts = {
        Hindi: `**रणनीतिक सलाह:** ${action === 'WAIT' ? 'मंडी आवक घटने के कारण स्टॉक रोकें और ऊंची कीमत का इंतजार करें।' : action === 'SELL' ? 'बाजार गिरावट की आशंका में चरणबद्ध तरीके से फसल बेचें।' : 'स्थानीय आवक पर नजर रखें और लचीली बिक्री रणनीति अपनाएं।'}\n\n**प्रमुख बाजार कारक:**\n• ${horizon} दिनों में ${expectedChange >= 0 ? '+' : ''}${expectedChange}% मूल्य परिवर्तन का अनुमान।\n• वर्तमान भाव ₹${currentPrice}/क्विंटल से लक्ष्य ₹${forecastPrice}/क्विंटल।\n\n**जोखिम प्रबंधन:** फसल की गुणवत्ता बनाए रखें और उचित भंडारण सुनिश्चित करें।`,
        Telugu: `**వ్యూహాత్మక సలహా:** ${action === 'WAIT' ? 'మండి రాకలు తగ్గడంతో నిల్వ చేసి మంచి ధర కోసం వేచి ఉండండి।' : action === 'SELL' ? 'ధర తగ్గే అవకాశం ఉన్నందున దశలవారీగా అమ్మండి।' : 'స్థానిక మార్కెట్ పరిస్థితులను గమనిస్తూ వ్యూహాత్మకంగా వ్యవహరించండి।'}\n\n**ముఖ్య మార్కెట్ అంశాలు:**\n• ${horizon} రోజుల్లో ${expectedChange >= 0 ? '+' : ''}${expectedChange}% ధర మార్పు అంచనా।\n• ప్రస్తుత ధర ₹${currentPrice}/క్వింటాల్ నుండి లక్ష్యం ₹${forecastPrice}/క్వింటాల్।\n\n**రిస్క్ మేనేజ్‌మెంట్:** పంట నాణ్యత నిర్వహించి, సరైన నిల్వ చేయండి।`,
        Tamil: `**மூலோபாய ஆலோசனை:** ${action === 'WAIT' ? 'வரத்து குறையும் நிலையில் கையிருப்பை தக்கவைத்து நல்ல விலை பெறுங்கள்.' : action === 'SELL' ? 'விலை வீழ்ச்சியை தடுக்க படிப்படியாக விற்பனை செய்யுங்கள்.' : 'உள்ளூர் சந்தை நிலவரத்தை கவனமாக கண்காணியுங்கள்.'}\n\n**சந்தை காரணிகள்:**\n• ${horizon} நாட்களில் ${expectedChange >= 0 ? '+' : ''}${expectedChange}% விலை மாற்றம் எதிர்பார்க்கப்படுகிறது.\n• தற்போதைய விலை ₹${currentPrice}/குவிண்டால் இலக்கு ₹${forecastPrice}/குவிண்டால்.\n\n**ரிஸ்க் மேலாண்மை:** தரமான சேமிப்பை உறுதிசெய்யுங்கள்.`,
        Gujarati: `**વ્યૂહાત્મક સલાહ:** ${action === 'WAIT' ? 'મંડી આવક ઘટવાથી સ્ટોક રાખો અને સારા ભાવ મળવાની રાહ જુઓ.' : action === 'SELL' ? 'ભાવ ઘટવાની શક્યતાને ધ્યાને લઈ તબક્કાવાર વેચાણ કરો.' : 'સ્થાનિક બજારની ગતિવિધિ પર નજર રાખો.'}\n\n**મુખ્ય બજાર પરિબળો:**\n• ${horizon} દિવસોમાં ${expectedChange >= 0 ? '+' : ''}${expectedChange}% ભાવ ફેરફાર અંદાજ.\n• હાલ ₹${currentPrice}/ક્વિન્ટલ, લક્ષ્ય ₹${forecastPrice}/ક્વિન્ટલ.\n\n**જોખમ વ્યવસ્થાપન:** ગુણવત્તા જળવાય તે માટે સૂક્ષ્મ સ્ટોરેજ સૌ પ્રથમ.`
      };

      const fallbackMsg = fallbackTexts[language] ||
        `Strategic Verdict: ${action === 'WAIT' ? 'Hold stock for higher market realization as wholesale mandi arrivals tighten.' : action === 'SELL' ? 'Consider phased liquidation to protect against anticipated market price declines.' : 'Monitor local arrivals closely and maintain flexible sales batches.'}\n\nKey Market Drivers:\n• Expected ${expectedChange >= 0 ? '+' : ''}${expectedChange}% movement over ${horizon} days based on historical mandi arrivals.\n• Modal benchmark at ₹${currentPrice}/quintal targeting ₹${forecastPrice}/quintal.\n\nRisk Management Tip: Ensure quality grading and dry storage to prevent post-harvest spoilage during holding periods.`;

      return {
        status: 'fallback',
        commodity,
        market,
        language,
        action,
        commentary: fallbackMsg,
        model: `Rule Engine (${language})`
      };
    }
  }

  async getCommodityComparison(commodity) {
    if (!commodity) return null;
    try {
      await dataService.ensureLoaded();
      return dataService.getMarketComparison(commodity);
    } catch (err) {
      console.warn('Unable to load market comparison for chat context:', err.message);
      return null;
    }
  }

  classifyErrorReason(err) {
    const msg = String(err?.message || '');
    if (msg.includes('not configured')) return 'missing_api_key';
    if (msg.includes('400') || msg.includes('API_KEY_INVALID') || msg.includes('401') || msg.includes('403')) return 'invalid_or_restricted_api_key';
    if (msg.includes('429') || msg.includes('quota') || msg.includes('RESOURCE_EXHAUSTED')) return 'quota_exceeded';
    if (msg.includes('404')) return 'model_not_found';
    if (msg.includes('503')) return 'model_overloaded';
    if (msg.includes('timed out')) return 'timeout';
    return 'api_unavailable';
  }

  buildChatFallback({ message = '', context = {}, comparison = null, isQuotaError = false }) {
    const q = String(message || '').toLowerCase();
    const commodity = context.commodity || 'selected crop';
    const market = context.market || 'selected mandi';
    const currentPrice = Number(context.currentPrice);
    const forecastPrice = Number(context.forecastPrice);
    const hasPrices = Number.isFinite(currentPrice) && Number.isFinite(forecastPrice) && currentPrice > 0;
    const diff = hasPrices ? forecastPrice - currentPrice : 0;
    const pct = hasPrices ? ((diff / currentPrice) * 100).toFixed(1) : context.expectedChange;

    const prefix = isQuotaError
      ? 'Live AI quota reached; using local market data. '
      : '';

    const allMarkets = comparison?.markets || [];
    const otherMarkets = allMarkets.filter(
      m => m.market && m.market.toLowerCase() !== market.toLowerCase()
    );
    const matchedQueryState = allMarkets.find(
      m => m.state && q.includes(m.state.toLowerCase())
    )?.state;
    const targetState = matchedQueryState || context.state;
    const stateMarkets = targetState
      ? otherMarkets.filter(m => m.state && m.state.toLowerCase() === String(targetState).toLowerCase())
      : [];
    const rankedAlternatives = stateMarkets.length > 0 ? stateMarkets : otherMarkets;
    const topAlt = rankedAlternatives[0];
    const secondAlt = rankedAlternatives[1];

    // 1. Storage / preservation / quality question (check before generic words like "best")
    if (/\b(stor\w*|cold|shelf|spoil\w*|fresh|grade|keep|moisture|rot\w*)\b|स्टोर|भंडार|నిల్వ|சேமி|સ્ટોર|साठव/.test(q)) {
      const isPerishable = /tomato|onion|potato|banana|cauliflower|brinjal|cabbage|okra|chilli|vegetable|fruit/i.test(commodity);
      return isPerishable
        ? `${prefix}For ${commodity}, sort out bruised or over-ripe pieces before transport, pack in ventilated crates/leno bags, keep out of direct sun, and avoid stacking too high so you can hold cleanly toward ₹${context.forecastPrice || 'target'}/quintal.`
        : `${prefix}For ${commodity}, dry the produce to safe moisture levels, clean out debris, use dry elevated pallets away from damp walls, and monitor pest activity before selling at ${market}.`;
    }

    // 2. Transport / profit / arbitrage margin question
    if (/\b(transport\w*|freight|truck|logistics|profit\w*|margin|net|expense)\b/.test(q)) {
      const spreadNote = topAlt && hasPrices
        ? ` Top alternative ${topAlt.market} (${topAlt.state}) is ₹${topAlt.current_price}/quintal vs ₹${currentPrice}/quintal in ${market} (gross spread ₹${(topAlt.current_price - currentPrice).toFixed(0)}/quintal).`
        : '';
      return `${prefix}For ${commodity} from ${market}, subtract per-quintal freight, loading/unloading, mandi cess, and transit weight loss before choosing an outstation market.${spreadNote}`;
    }

    // 3. Mandi comparison / best market question
    if (/\b(mandi\w*|market\w*|where|better|compare\w*|arbitrage)\b|which.*best|मंडी|మండి|சந்தை|મંડી/.test(q)) {
      if (topAlt) {
        const spread = hasPrices ? topAlt.current_price - currentPrice : null;
        const stateLabel = matchedQueryState ? ` in ${matchedQueryState}` : targetState ? ` in ${targetState}` : '';
        const altSummary = secondAlt
          ? `${topAlt.market} (${topAlt.state}) at ₹${topAlt.current_price}/quintal and ${secondAlt.market} (${secondAlt.state}) at ₹${secondAlt.current_price}/quintal`
          : `${topAlt.market} (${topAlt.state}) at ₹${topAlt.current_price}/quintal`;
        if (spread !== null && spread > 0) {
          return `${prefix}For ${commodity}${stateLabel}, ${altSummary} currently quote higher than ${market} (₹${currentPrice}/quintal) — up to +₹${spread.toFixed(0)}/quintal gross spread. Check transport cost per quintal before moving stock.`;
        }
        return `${prefix}${market} (₹${currentPrice || context.currentPrice}/quintal) is already competitive compared with ${altSummary}${stateLabel} (all-mandi avg ₹${comparison.average_price}/quintal). Selling locally saves freight.`;
      }
      return `${prefix}Compare ${market} (₹${context.currentPrice || 'N/A'}/quintal) against nearby mandis in the Market Comparison tab and verify net realization after transport costs.`;
    }

    // 4. Sell vs Hold timing question
    if (/\b(sell\w*|hold\w*|wait\w*|now|when|timing)\b|बेच|रुक|అమ్మా|ఆగా|விற்க|વેચ|थांबा/.test(q)) {
      if (hasPrices) {
        if (Number(pct) >= 3) {
          return `${prefix}For ${commodity} in ${market}, the 7-day forecast (₹${forecastPrice}/quintal) is +${pct}% above today's ₹${currentPrice}/quintal. Consider holding if storage quality is good, or sell 30–40% now and hold the rest for the target.`;
        }
        if (Number(pct) <= -3) {
          return `${prefix}For ${commodity} in ${market}, the 7-day forecast (₹${forecastPrice}/quintal) points ${pct}% below today's ₹${currentPrice}/quintal. Selling the bulk of ready stock promptly helps lock in today's stronger rate.`;
        }
        return `${prefix}For ${commodity} in ${market}, the 7-day target (₹${forecastPrice}/quintal) is only ${Number(pct) >= 0 ? '+' : ''}${pct}% from today's ₹${currentPrice}/quintal. Sell perishable/grade-A lots in 2–3 batches rather than waiting for a small gain.`;
      }
      return `${prefix}For ${commodity} in ${market}, balance immediate cash needs and crop shelf life against the ₹${context.forecastPrice}/quintal target by selling in phased batches.`;
    }

    // 5. Price / forecast / trend question
    if (/\b(price\w*|rate\w*|forecast\w*|target|trend\w*|cost)\b|भाव|कीमत|ధర|விலை|ભાવ/.test(q)) {
      const avgNote = comparison?.average_price ? ` Across ${comparison.total_markets_compared} tracked mandis, the average is ₹${comparison.average_price}/quintal.` : '';
      return `${prefix}${commodity} in ${market} is currently at ₹${context.currentPrice || 'N/A'}/quintal with a 7-day forecast of ₹${context.forecastPrice || 'N/A'}/quintal (${hasPrices && Number(pct) >= 0 ? '+' : ''}${pct ?? '0'}%).${avgNote}`;
    }

    // 6. General fallback referencing the user's question
    const highestNote = topAlt ? ` Top ${targetState || 'comparison'} mandi: ${topAlt.market} (${topAlt.state}) at ₹${topAlt.current_price}/quintal.` : '';
    return `${prefix}Regarding "${message.trim()}" for ${commodity} in ${market}: modal price is ₹${context.currentPrice || 'N/A'}/quintal vs 7-day target ₹${context.forecastPrice || 'N/A'}/quintal.${highestNote} Ask about selling timing, better mandis, transport profit, or storage for specific guidance.`;
  }

  async chat({ message, context = {}, language = 'English', history = [] }) {
    if (!message || !String(message).trim()) {
      return {
        status: 'error',
        reply: 'Please enter a question for Mandi AI.',
        language
      };
    }

    const commodity = context.commodity || 'Tomato';
    const market = context.market || 'Rajkot(Veg.Sub Yard)';
    const currentPrice = context.currentPrice || '2000';
    const forecastPrice = context.forecastPrice || '2800';
    const horizon = context.horizon || 7;
    const expectedChange = context.expectedChange ?? '';
    const action = context.action || '';

    const comparison = await this.getCommodityComparison(commodity);
    const allMarkets = comparison?.markets || [];
    const matchedMarketEntry = allMarkets.find(
      m => m.market && m.market.toLowerCase() === market.toLowerCase()
    );
    const resolvedState = context.state || matchedMarketEntry?.state || '';
    const sameStateMandis = resolvedState
      ? allMarkets
          .filter(m => m.state && m.state.toLowerCase() === String(resolvedState).toLowerCase())
          .slice(0, 4)
      : [];
    const topMandisText = allMarkets
      .slice(0, 5)
      .map(m => `${m.market} (${m.state}): ₹${m.current_price}/quintal [${m.trend}]`)
      .join('; ');
    const sameStateMandisText = sameStateMandis
      .map(m => `${m.market} (${m.district || m.state}): ₹${m.current_price}/quintal [${m.trend}]`)
      .join('; ');

    let langInstruction = 'Reply in clear, concise English.';
    if (language && language !== 'English') {
      langInstruction = `Always reply in fluent ${language} script with simple agricultural language for Indian farmers.`;
    }

    const systemPrompt = `You are "Mandi AI", an intelligent agricultural market copilot for AgriPrice Tracker.
You help Indian farmers, agri-traders, and market aggregators make data-backed buying, selling, and holding decisions across Indian APMC mandis.
Current active user context:
- Selected Commodity: ${commodity}
- Selected Mandi: ${market}${resolvedState ? ` (${resolvedState})` : ''}
- Current Modal Price: ₹${currentPrice}/quintal
- ${horizon}-Day Target: ₹${forecastPrice}/quintal${expectedChange !== '' ? ` (${Number(expectedChange) >= 0 ? '+' : ''}${expectedChange}%)` : ''}
${action ? `- Model Recommendation: ${action}` : ''}
${sameStateMandisText ? `- Top Mandis in ${resolvedState} for ${commodity}: ${sameStateMandisText}` : ''}
${topMandisText ? `- Top National Mandis for ${commodity}: ${topMandisText}` : ''}
${comparison?.average_price ? `- All-Mandi Average Price: ₹${comparison.average_price}/quintal` : ''}

Instructions:
- Directly answer the user's specific question (do NOT repeat generic boilerplate).
- If they ask which mandi is better, compare ${market} against the higher-paying comparison mandis above and remind them to factor in transport cost.
- If they ask whether to sell now or wait, weigh the current vs ${horizon}-day target price, percentage upside/downside, and crop perishability.
- If they ask about storage, give practical crop-specific post-harvest storage and grading advice.
- Keep responses concise (2-5 sentences or short bullets), actionable, and use INR (₹/quintal or ₹/kg).
- ${langInstruction}`;

    try {
      const reply = await this.callGemini(message, systemPrompt, 2, history);
      return {
        status: 'success',
        reply,
        model: this.model,
        language,
        timestamp: new Date().toISOString()
      };
    } catch (err) {
      console.error('Gemini chat error:', err.message);
      const isQuotaError = err.message.includes('429') || err.message.includes('quota') || err.message.includes('RESOURCE_EXHAUSTED');

      return {
        status: 'fallback',
        fallback_reason: this.classifyErrorReason(err),
        reply: this.buildChatFallback({
          message,
          context: { ...context, commodity, market, state: resolvedState, currentPrice, forecastPrice },
          comparison,
          isQuotaError
        })
      };
    }
  }

  async fetchTTSAudio({ text, tl = 'en' }) {
    // Clean text of markdown
    const cleanText = text
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/\*(.+?)\*/g, '$1')
      .replace(/[#•►▶]/g, '')
      .replace(/\n{2,}/g, '. ')
      .replace(/\n/g, ' ')
      .trim();

    // Chunk text by sentences/phrases (Google TTS max ~180 chars per chunk)
    const sentences = cleanText.match(/[^.!?।\n]+[.!?।\n]*/g) || [cleanText];
    const chunks = [];
    let current = '';

    for (const s of sentences) {
      if ((current + ' ' + s).length < 180) {
        current = (current + ' ' + s).trim();
      } else {
        if (current) chunks.push(current);
        current = s.trim();
        while (current.length >= 180) {
          chunks.push(current.slice(0, 170));
          current = current.slice(170);
        }
      }
    }
    if (current) chunks.push(current);

    const audioBuffers = [];
    for (const chunk of chunks.slice(0, 8)) { // limit up to 8 chunks
      if (!chunk.trim()) continue;
      const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=${encodeURIComponent(tl)}&client=tw-ob&q=${encodeURIComponent(chunk)}`;
      try {
        const res = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
          }
        });
        if (res.ok) {
          const ab = await res.arrayBuffer();
          audioBuffers.push(Buffer.from(ab));
        }
      } catch (e) {
        console.warn('TTS chunk fetch failed:', e.message);
      }
    }

    if (audioBuffers.length === 0) {
      throw new Error('Failed to generate audio chunks');
    }

    return Buffer.concat(audioBuffers);
  }

  async textToSpeech({ text, language = 'English', bcp47 = 'en-IN' }) {
    const tlMap = {
      'English': 'en',
      'Hindi': 'hi',
      'Telugu': 'te',
      'Tamil': 'ta',
      'Kannada': 'kn',
      'Marathi': 'mr',
      'Gujarati': 'gu',
      'Punjabi': 'pa',
      'Bengali': 'bn'
    };
    const tl = tlMap[language] || (bcp47 ? bcp47.split('-')[0] : 'en');
    const audioBuffer = await this.fetchTTSAudio({ text, tl });
    return {
      status: 'success',
      language,
      tl,
      audioBase64: audioBuffer.toString('base64'),
      mimeType: 'audio/mpeg'
    };
  }
}

module.exports = new GeminiService();

