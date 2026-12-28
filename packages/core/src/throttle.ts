/**
 * Runs `run` at most once per `ms`: right away when the last run is older than that, otherwise
 * once at the end of the window, however many requests came in meanwhile. Without `ms` every
 * request runs at once.
 *
 * `run` returns whether it delivered something: a run that found nothing new does not open a
 * window, so the next change is not held back by it.
 */
export class Throttle {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastRunAt = 0;
  private pending = false;

  constructor(
    private readonly ms: number | undefined,
    private readonly run: () => boolean
  ) {}

  request() {
    if (!this.ms) {
      this.run();
      return;
    }
    const wait = this.lastRunAt + this.ms - Date.now();
    if (wait <= 0 && !this.timer) {
      this.fire();
      return;
    }
    this.pending = true;
    if (!this.timer) {
      this.timer = setTimeout(
        () => {
          this.timer = undefined;
          if (this.pending) this.fire();
        },
        Math.max(wait, 0)
      );
    }
  }

  cancel() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = false;
  }

  private fire() {
    this.pending = false;
    if (this.run()) this.lastRunAt = Date.now();
  }
}
