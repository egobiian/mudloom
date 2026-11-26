import type { ILogger } from '../logging/logger.js';

// The queue for writes that happen inside a synchronous IEngineAPI method. The
// engine changes memory, hands the write over and returns its result in the same
// turn; the queue drains in order, one write at a time.
//
// It lives on the engine's side of the store seam and not in the implementation,
// because the engine is what knows which calls happen inside a synchronous
// method — a store sees fourteen method calls and cannot tell one call site from
// another. On the far side it would be rebuilt by every implementation, and it
// would make the interface lie: an async method that returned before it had even
// attempted its write. So an implementation writes fourteen honest methods, and this
// is where the engine decides which of them it waits for.
//
// What that buys is commands that stay synchronous, and what it costs is a
// window: a queued write can fail after the player has already been told the
// move happened, and memory and storage then disagree until the next start,
// where storage wins. That is why a failure here is logged with the operation
// and its arguments rather than dropped, and why stop() drains before the stores
// close — one move or one item is the whole exposure, and it is a known bound
// rather than a surprise.

// One write waiting its turn.
interface QueuedWrite {
  // Named in the vocabulary of the store method that will run it —
  // `players.setRoom` — because that is what a failure has to be reported as.
  operation: string;
  // The arguments as fields, logged beside the operation when the write fails:
  // a failure nobody can locate is a failure nobody can repair, and the ids are
  // what turn a line in a log into a row somebody can go and look at.
  args: Record<string, unknown>;
  run: () => Promise<void>;
}

export class WriteQueue {
  private readonly logger: ILogger;
  // The drain, as one promise chain: each write is appended to the tail, so they
  // run in the order they were enqueued and never two at once. A chain rather
  // than a list plus a running flag, because the ordering is then the language's
  // rather than this class's — there is no state that a write enqueued from
  // inside another could leave inconsistent.
  //
  // It never rejects. Every link catches its own failure, which is what keeps a
  // store that throws from becoming an unhandled rejection, and an unhandled
  // rejection from becoming the whole process.
  private tail: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(logger: ILogger) {
    this.logger = logger;
  }

  // Takes the write and returns. Nothing is awaited here: the caller is halfway
  // through a synchronous method and has already told the player what happened.
  //
  // What comes back settles once this write has had its turn, whether it
  // succeeded, failed or was dropped by a stopped queue, and it never rejects —
  // so the one caller that needs to know a write is behind it can wait on it,
  // and every other caller can leave it unread without an unhandled rejection.
  enqueue(operation: string, args: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
    if (this.stopped) {
      // Reported at error, not dropped in silence and not thrown. A write
      // arriving after the drain has begun is one this queue cannot honour —
      // the stores close behind it — and whoever wrote the code that produced it
      // is owed the operation and the arguments, since the change it describes
      // is already in memory and will be gone at the next start.
      this.logger.error('Dropped a write on a stopped queue', { operation, args });
      return Promise.resolve();
    }

    this.tail = this.tail.then(async () => {
      try {
        await run();
      } catch (error) {
        // Logged and not rethrown, because there is nobody left to throw to:
        // the call that asked for this returned turns ago. This line is the
        // whole record that memory and storage have parted company.
        this.logger.error('A write failed', {
          operation,
          args,
          error: messageOf(error),
        });
      }
    });
    return this.tail;
  }

  // Resolves once everything already handed over has been attempted. Called
  // before the stores close, so an orderly shutdown loses nothing that had been
  // accepted.
  //
  // New writes are refused from the moment this is called rather than from the
  // moment it resolves: the drain yields, and a write accepted in one of those
  // gaps would be a write whose turn came after the stores had gone. Safe to
  // call twice, and safe on a queue that never took anything.
  async stop(): Promise<void> {
    this.stopped = true;
    await this.tail;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
