import type { StateKV } from "../state/kv.js";
import type { EmbeddingProvider, Lesson } from "../types.js";
import { embedQuery } from "../providers/embedding/query.js";
import { logger } from "../logger.js";
import { currentLesson, listIndexedLessons } from "./lessons.js";
import { stripLikelyCredentials } from "./privacy.js";

// The judge may use 1500 ms of the hook's 2000 ms, so a slow embedding must give way early,
// and repeated failures stop calling the provider for a while. One slow answer must not: with a
// cooldown after every timeout, 80 of 100 replayed prompts lost semantic search (2026-12-23).
const DEADLINE_MS = 700;
const COOLDOWN_MS = 30_000;
const FAILURES_BEFORE_COOLDOWN = 3;
const TEXT_LIMIT = 3000;
// Cohere accepts at most 96 texts in one call, the lowest limit among the supported providers.
const EMBED_BATCH = 96;
// More unembedded lessons than this means a cold index: warm it in the background, do not hold up a prompt.
const INLINE_EMBED_LIMIT = 20;

/** The prompt leads; the tail of the last two turns resolves short follow-ups such as "continue". */
export function semanticQueryText(prompt: string, previous: string): string {
  let recent = "";
  try {
    const turns = JSON.parse(previous) as Array<{ text?: unknown }>;
    if (Array.isArray(turns)) {
      recent = turns.slice(-2).map(turn => typeof turn?.text === "string" ? stripLikelyCredentials(turn.text).slice(-300) : "").join("\n");
    }
  } catch { /* Other clients may send plain text or nothing. */ }
  return `${stripLikelyCredentials(prompt).slice(0, 2000)}\n${recent}`.slice(0, TEXT_LIMIT);
}

function normalized(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const value of vector) sum += value * value;
  const length = Math.sqrt(sum);
  if (!Number.isFinite(length) || length === 0) throw new Error("Unusable embedding");
  return vector.map(value => value / length);
}

// debt: ceiling: vectors live in memory and are rebuilt after a restart (557 lessons, a few batch
// calls); upgrade: persist them once the corpus makes that rebuild slow or costly.
export class LessonSemanticIndex {
  private readonly vectors = new Map<string, { text: string; vector: Float32Array }>();
  private syncing: Promise<void> | null = null;
  private retryAt = 0;
  private failures = 0;

  constructor(
    private readonly provider: EmbeddingProvider,
    private readonly deadlineMs = DEADLINE_MS,
    private readonly cooldownMs = COOLDOWN_MS,
  ) {}

  private missing(lessons: Lesson[]): Lesson[] {
    return lessons.filter(lesson => this.vectors.get(lesson.id)?.text !== lesson.content);
  }

  async sync(kv: StateKV): Promise<void> {
    this.syncing ??= (async () => {
      // Read the lessons again for every batch, so a lesson deleted meanwhile is never sent.
      for (;;) {
        const lessons = (await listIndexedLessons(kv)).filter(lesson => lesson.content.trim());
        const live = new Set(lessons.map(lesson => lesson.id));
        for (const id of this.vectors.keys()) if (!live.has(id)) this.vectors.delete(id);
        const batch = this.missing(lessons).slice(0, EMBED_BATCH).map(({ id, content }) => ({ id, content }));
        if (!batch.length) return;
        const embedded = await this.provider.embedBatch(
          batch.map(lesson => stripLikelyCredentials(lesson.content).slice(0, TEXT_LIMIT)));
        if (embedded.length !== batch.length) throw new Error("Lesson embedding count mismatch");
        batch.forEach((lesson, i) =>
          this.vectors.set(lesson.id, { text: lesson.content, vector: normalized(embedded[i]!) }));
      }
    })().finally(() => { this.syncing = null; });
    return this.syncing;
  }

  private noteFailure(): void {
    if (++this.failures < FAILURES_BEFORE_COOLDOWN) return;
    this.failures = 0;
    this.retryAt = Date.now() + this.cooldownMs;
  }

  /** Null means "use keyword search": cold index, slow or failed embedding. Never throws. */
  async search(kv: StateKV, query: string, excluded: ReadonlySet<string>, limit = 10): Promise<Lesson[] | null> {
    if (Date.now() < this.retryAt) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ranked = await Promise.race([
        this.rank(kv, query, excluded, limit),
        new Promise<null>(resolve => { timer = setTimeout(() => {
          this.noteFailure();
          resolve(null);
        }, this.deadlineMs); }),
      ]);
      if (ranked) this.failures = 0;
      return ranked;
    } catch (error) {
      this.noteFailure();
      logger.warn("lesson semantic search unavailable; using keyword search", {
        error: error instanceof Error ? error.name : "unknown" });
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async rank(kv: StateKV, query: string, excluded: ReadonlySet<string>, limit: number): Promise<Lesson[] | null> {
    const missing = this.missing((await listIndexedLessons(kv)).filter(lesson => lesson.content.trim()));
    if (missing.length > INLINE_EMBED_LIMIT) {
      if (!this.syncing) void this.sync(kv).catch(() => this.noteFailure());
      return null;
    }
    const [vector] = await Promise.all([
      embedQuery(this.provider, query).then(normalized),
      missing.length ? this.sync(kv) : undefined,
    ]);
    const indexed = (await listIndexedLessons(kv)).filter(lesson => lesson.content.trim());
    // A lesson saved while an older sync ran is not embedded yet; keywords can already find it.
    if (this.missing(indexed).length) return null;
    const lessons = indexed.filter(lesson => !excluded.has(lesson.id));
    const scored = lessons.map(lesson => {
      const entry = this.vectors.get(lesson.id)!;
      if (entry.vector.length !== vector.length) throw new Error("Lesson embedding dimension mismatch");
      let score = 0;
      for (let i = 0; i < vector.length; i++) score += vector[i]! * entry.vector[i]!;
      return { id: lesson.id, score };
    }).sort((a, b) => b.score - a.score).slice(0, limit);
    return (await Promise.all(scored.map(({ id }) => currentLesson(kv, id))))
      .filter((lesson): lesson is Lesson => lesson !== null);
  }
}
