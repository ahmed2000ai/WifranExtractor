import { getGeminiApiKey } from '../src/main/ocr/geminiClient';

const key = getGeminiApiKey();
console.log('Gemini Developer API Key configured:', Boolean(key && key.length > 10));
console.log('Key prefix:', key ? key.slice(0, 4) + '...' : 'none');
