/**
 * One person's messages, handled in the order they arrived and never two at once.
 *
 * Two messages from the same person are one conversation: the second one may
 * say "the one on the left" about a list the first one is still being answered
 * with. Different people have nothing to do with each other, so their work runs
 * side by side. A failed turn does not stop the queue behind it.
 */
export class PersonQueue {
  readonly #tails = new Map<string, Promise<void>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(key) ?? Promise.resolve();
    const result = previous.then(work);
    const tail: Promise<void> = result.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(key, tail);
    void tail.then(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    return result;
  }

  /** How many people have work in flight or waiting. */
  get size(): number {
    return this.#tails.size;
  }

  /** Resolves once everything queued for the key — or for everyone — has settled. */
  async idle(key?: string): Promise<void> {
    if (key !== undefined) {
      await this.#tails.get(key);
      return;
    }
    await Promise.all(this.#tails.values());
  }
}
