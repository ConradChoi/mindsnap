import type { SentimentAnalyzer, SentimentResult } from './analyzer.js';

const URL = 'https://language.googleapis.com/v1/documents:annotateText';
const TIMEOUT_MS = 15_000;

type GoogleResponse = { documentSentiment?: { score?: number; magnitude?: number }; entities?: { name: string; type: string; salience: number }[] };

// Same request as supabase/functions/analyze-sentiment: one annotateText call (sentiment + entities).
// The key goes in a header, and every error thrown here is a fixed message: the worker stores error_message
// where the user can read it, and network errors may otherwise carry the URL or key.
export class GoogleNlAnalyzer implements SentimentAnalyzer {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async analyze(text: string): Promise<SentimentResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': this.apiKey },
        body: JSON.stringify({
          document: { type: 'PLAIN_TEXT', content: text, language: 'ko' },
          features: { extractDocumentSentiment: true, extractEntities: true },
          encodingType: 'UTF8',
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new Error('Google API request failed');
    }
    if (!res.ok) throw new Error(`Google API error (status ${res.status})`);
    let body: GoogleResponse;
    try {
      body = (await res.json()) as GoogleResponse;
    } catch {
      throw new Error('Google API returned an invalid response');
    }
    // proto3 JSON drops zero values, so inside documentSentiment a missing field means 0; no documentSentiment at all
    // means there is no result, which is stored as null (not a fake neutral 0)
    const ds = body.documentSentiment;
    return {
      score: ds ? (ds.score ?? 0) : null,
      magnitude: ds ? (ds.magnitude ?? 0) : null,
      entities: (body.entities ?? []).map((e) => ({ name: e.name, type: e.type, salience: e.salience })),
    };
  }
}
