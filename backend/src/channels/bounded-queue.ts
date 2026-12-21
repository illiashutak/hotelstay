/**
 * FIFO of a fixed capacity between the request handlers and the workers. The synchronisation
 * primitive is a promise per waiting worker; atomicity comes from the single thread of the
 * event loop: no method awaits between a check and the change that follows it.
 */
export interface Place<T> {
  put(item: T): void;
  cancel(): void;
}

export class BoundedQueue<T> {
  private readonly items: T[] = [];
  private readonly waiting: ((item: T | undefined) => void)[] = [];
  private reserved = 0;
  private closed = false;

  constructor(readonly capacity: number) {}

  /** Items that wait for a worker. */
  get length(): number {
    return this.items.length;
  }

  /**
   * Claims a place, or returns undefined when the queue is full. The caller may then await
   * (e.g. to store the request) and must end with put() or cancel().
   */
  tryReserve(): Place<T> | undefined {
    if (this.items.length + this.reserved >= this.capacity) {
      return undefined;
    }
    this.reserved += 1;
    let open = true;
    const release = () => {
      if (!open) {
        throw new Error('the place is already used');
      }
      open = false;
      this.reserved -= 1;
    };
    return {
      put: (item) => {
        release();
        const worker = this.waiting.shift();
        if (worker) {
          worker(item);
        } else {
          this.items.push(item);
        }
      },
      cancel: release,
    };
  }

  /** The oldest item. While the queue is empty the caller sleeps; undefined once closed. */
  take(): Promise<T | undefined> {
    if (this.closed) {
      return Promise.resolve(undefined);
    }
    if (this.items.length > 0) {
      return Promise.resolve(this.items.shift());
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  /** Wakes every worker; items still waiting are not handed out any more. */
  close(): void {
    this.closed = true;
    for (const worker of this.waiting.splice(0)) {
      worker(undefined);
    }
  }
}
