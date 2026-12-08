import {
  READONLY_HTML_LIMITS,
  startReadonlyHtmlWalk,
  type ReadonlyHtmlWalkSink,
} from "./note-html-readonly-markdown.js";

/**
 * C4d-2: the read-only fallback renderer's own span scanner.
 *
 * The fallback tokenizer is more lenient than the strict document parser, so
 * the strict scanner's boundaries cannot be used on a body the strict parser
 * rejects. This scanner drives the fallback's own loop with the tree build off,
 * so every boundary is a whole top-level entry as that tokenizer sees it.
 *
 * No production caller. The whole render, `noteHtmlReadonlyMarkdown`, is the
 * parity oracle and is unchanged.
 */

/** A contiguous run of whole top-level entries in the fallback tokenizer's tree. */
export interface ReadonlySpan {
  /** First UTF-16 index of the span, inclusive. */
  readonly start: number;
  /** One past the span's last index. */
  readonly end: number;
  /** Tokens this span costs, including the bytes between its entries. */
  readonly tokens: number;
  /** Tokens consumed before this span's first byte, as the walk counted them. Seed a reader with this. */
  readonly count: number;
}

/** What a finished scan found. */
export interface ReadonlySpanScanResult {
  readonly spans: readonly ReadonlySpan[];
}

/** A scan in progress: step it, then take its result. */
export interface ReadonlySpanScannerHandle {
  /**
   * Run one step, consuming at most `maxTokens` tokens; returns true when the
   * body is finished. A step that is not a positive whole number raises a
   * `RangeError`: it is a caller error, not a request for the whole body.
   */
  step(maxTokens?: number): boolean;
  readonly done: boolean;
  /** The result, once finished. Throws the scan's first refusal if it failed. */
  take(): ReadonlySpanScanResult;
}

/**
 * Packs whole top-level entries into spans as they begin.
 *
 * Only an entry's start is needed. When the next entry begins, the previous
 * entry's weight is the tokens between the two starts, so the current span ends
 * exactly there and the next one begins at that entry; the last span runs to
 * the end of the body. That keeps spans contiguous and no boundary can fall
 * inside an entry.
 *
 * A budget that is missing, zero, negative or not a number is no budget at all:
 * the body becomes one span. A single entry heavier than the budget becomes a
 * span of its own rather than being cut.
 */
class SpanPacker {
  private readonly budget: number;
  private readonly spans: ReadonlySpan[] = [];
  private pending: { token: number; start: number } | undefined;
  private start = 0;
  private startToken = 0;
  private tokens = 0;
  private first = true;

  constructor(budget: number) {
    this.budget = Number.isSafeInteger(budget) && budget > 0 ? budget : Number.POSITIVE_INFINITY;
  }

  add(token: number, start: number): void {
    const previous = this.pending;
    if (previous === undefined) {
      this.pending = { token, start };
      return;
    }
    this.weigh(previous, token - previous.token);
    this.pending = { token, start };
  }

  finish(end: number, token: number): readonly ReadonlySpan[] {
    const pending = this.pending;
    if (pending === undefined) return this.spans;
    this.weigh(pending, token - pending.token);
    this.spans.push({
      start: this.start,
      end,
      tokens: this.tokens,
      count: this.startToken,
    });
    return this.spans;
  }

  private weigh(entry: { token: number; start: number }, weight: number): void {
    // The first span begins at offset 0, so the tokens before the first entry
    // are part of it; every later span begins at an entry start.
    if (this.first) {
      weight += entry.token;
      this.first = false;
    }
    if (this.tokens > 0 && this.tokens + weight > this.budget) {
      this.spans.push({
        start: this.start,
        end: entry.start,
        tokens: this.tokens,
        count: this.startToken,
      });
      this.start = entry.start;
      this.startToken = entry.token;
      this.tokens = 0;
    }
    this.tokens += weight;
  }
}

class ReadonlySpanScanner implements ReadonlySpanScannerHandle {
  private readonly walker: ReturnType<typeof startReadonlyHtmlWalk>;
  private readonly packer: SpanPacker;
  private readonly length: number;
  private result: ReadonlySpanScanResult | undefined;

  constructor(html: string, budget: number) {
    // The walker validates the body (type and whole-note bytes) before any work,
    // exactly as the whole parse does.
    const packer = new SpanPacker(budget);
    const sink: ReadonlyHtmlWalkSink = {
      entry: (token, start) => packer.add(token, start),
    };
    this.walker = startReadonlyHtmlWalk(html, READONLY_HTML_LIMITS, sink);
    this.length = html.length;
    this.packer = packer;
  }

  step(maxTokens: number = Number.POSITIVE_INFINITY): boolean {
    return this.walker.step(maxTokens);
  }

  get done(): boolean {
    return this.walker.done;
  }

  take(): ReadonlySpanScanResult {
    // Rethrows the first refusal, or refuses an unfinished scan.
    this.walker.take();
    if (this.result === undefined)
      this.result = { spans: this.packer.finish(this.length, this.walker.tokens) };
    return this.result;
  }
}

/** Start a scan that can stop and resume; the whole-body call is `scanReadonlySpans`. */
export function startReadonlySpanScan(
  html: string,
  tokenBudget: number,
): ReadonlySpanScannerHandle {
  return new ReadonlySpanScanner(html, tokenBudget);
}

/**
 * Cut a body into runs of whole top-level entries no heavier than `tokenBudget`,
 * without building a tree, in as many steps as it takes.
 *
 * The walk is the fallback tokenizer's own loop with the tree build off, so a
 * boundary can only fall where that loop has finished a whole top-level entry,
 * and every cap the whole render enforces is enforced here at the same token in
 * the same class: the byte bound on the whole body, the token count carried
 * across steps, and the depth of the one stack. The caps are per note, never
 * per span, so this scanner refuses exactly the bodies the whole render refuses.
 *
 * A boundary never falls inside an entry, so every span starts from the same
 * stack — `[root]`. An entry heavier than the budget becomes a span of its own.
 *
 * The budget is a scheduling choice, not a refusal: a body with no entries
 * produces no spans. A budget that is missing, zero, negative or not a number
 * means no budget at all — the body becomes one span. A step of zero is a
 * different matter: a caller slicing by time that reaches zero would otherwise
 * be handed the whole body in one call, so it is refused with a `RangeError`.
 */
export function scanReadonlySpans(
  html: string,
  tokenBudget: number,
  /**
   * Tokens one step may consume before the scan yields, or omitted for one
   * whole-body step. A smaller value proves the scan resumes where it stopped.
   */
  stepTokens: number = Number.POSITIVE_INFINITY,
): ReadonlySpanScanResult {
  // Checked here, not in the walker: this is the caller's mistake, not the
  // body's, and the body's own refusals must keep arriving as they do today.
  if (
    stepTokens !== Number.POSITIVE_INFINITY &&
    (!Number.isSafeInteger(stepTokens) || stepTokens <= 0)
  )
    throw new RangeError("a step must consume a positive whole number of tokens");
  const scan = startReadonlySpanScan(html, tokenBudget);
  while (!scan.step(stepTokens)) {
    // Step until the whole body has been walked.
  }
  return scan.take();
}
