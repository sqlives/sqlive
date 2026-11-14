import type { ExecuteOptions, SqlDriver, SqlRow, SqlStatement } from '../types';
import type { WorkerOpenOptions, WorkerOpenResult, WorkerRequest, WorkerResponse } from './protocol';

/** Omit that keeps each member of the request union apart. */
type RequestBody = WorkerRequest extends infer R ? (R extends any ? Omit<R, 'id'> : never) : never;

type Pending = { resolve: (value: any) => void; reject: (err: any) => void };

/**
 * Main-thread side of the web driver: forwards every call to a worker running
 * {@link startSqliteWasmWorker}. The worker answers in order, which is what makes a read issued
 * after a write observe it.
 */
export class WorkerSqlDriver implements SqlDriver {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  /** Time spent inside the worker for the last execute, without the message round trip. */
  lastWorkerMs = 0;
  info?: WorkerOpenResult;

  private constructor(private readonly worker: Worker) {
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const response = event.data;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      if (response.ok) {
        if (response.workerMs !== undefined) this.lastWorkerMs = response.workerMs;
        pending.resolve(response.result);
      } else {
        const err = new Error(response.error.message);
        err.name = response.error.name;
        pending.reject(err);
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      const err = new Error(`sqlite worker failed: ${event.message}`);
      this.pending.forEach((pending) => pending.reject(err));
      this.pending.clear();
    };
  }

  static async open(worker: Worker, options: WorkerOpenOptions): Promise<WorkerSqlDriver> {
    const driver = new WorkerSqlDriver(worker);
    driver.info = await driver.call({ type: 'open', options });
    return driver;
  }

  get name(): string {
    return `wasm:${this.info?.vfs || 'unknown'}`;
  }

  private call<T>(request: RequestBody): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...request, id });
    });
  }

  execute(statements: SqlStatement[], options?: ExecuteOptions): Promise<SqlRow[][]> {
    return this.call({ type: 'execute', statements, options });
  }

  async close(): Promise<void> {
    await this.call({ type: 'close' });
    this.worker.terminate();
  }

  async destroy(): Promise<void> {
    await this.call({ type: 'destroy' });
    this.worker.terminate();
  }
}
