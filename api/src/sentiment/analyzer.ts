export type SentimentEntity = { name: string; type: string; salience: number };
/** score/magnitude are null when the provider returned no document sentiment at all */
export type SentimentResult = { score: number | null; magnitude: number | null; entities: SentimentEntity[] };

export interface SentimentAnalyzer {
  analyze(text: string): Promise<SentimentResult>;
  /** true when no API key is configured: the worker does nothing (rows stay pending) */
  readonly disabled?: boolean;
}

// No-key production mode: processPending warns once and leaves rows alone instead of failing them.
export function disabledAnalyzer(): SentimentAnalyzer {
  return {
    disabled: true,
    async analyze() {
      throw new Error('sentiment analysis is not configured');
    },
  };
}

export type FakeAnalyzerOptions = Partial<SentimentResult> & {
  throws?: Error;
  delayMs?: number;
  onCall?: (text: string) => Promise<void>;
};

// Test double: records every text it was asked to analyze.
export class FakeAnalyzer implements SentimentAnalyzer {
  readonly calls: string[] = [];
  constructor(private readonly opts: FakeAnalyzerOptions = {}) {}

  async analyze(text: string): Promise<SentimentResult> {
    this.calls.push(text);
    if (this.opts.onCall) await this.opts.onCall(text);
    if (this.opts.delayMs) await new Promise((r) => setTimeout(r, this.opts.delayMs));
    if (this.opts.throws) throw this.opts.throws;
    return { score: this.opts.score === undefined ? 0 : this.opts.score, magnitude: this.opts.magnitude === undefined ? 0 : this.opts.magnitude, entities: this.opts.entities ?? [] };
  }
}
