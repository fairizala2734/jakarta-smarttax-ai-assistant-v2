import { Injectable } from '@nestjs/common';
import { loadAppConfig } from '../config/env';

@Injectable()
export class InferenceQueueService {
  private readonly maxConcurrent: number;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor() {
    const cfg = loadAppConfig();
    this.maxConcurrent = cfg.aiProfile === 'original' ? 2 : 1;
  }

  getStats() {
    return {
      max_concurrent: this.maxConcurrent,
      active: this.active,
      queued: this.waiters.length,
    };
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active++;
      return () => this.release();
    }

    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    this.active++;
    return () => this.release();
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiters.shift();
    if (next) next();
  }
}
