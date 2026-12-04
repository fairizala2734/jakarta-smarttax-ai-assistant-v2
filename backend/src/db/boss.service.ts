import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import PgBoss from 'pg-boss';
import { loadAppConfig } from '../config/env';

@Injectable()
export class BossService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BossService.name);
  private boss: PgBoss | null = null;
  private ready = false;

  async onModuleInit(): Promise<void> {
    const cfg = loadAppConfig();
    this.boss = new PgBoss({
      connectionString: cfg.databaseUrl,
      schema: 'pgboss',
    });
    this.boss.on('error', (err) => {
      this.logger.error(`pg-boss error: ${err.message}`);
    });
    await this.boss.start();
    await this.boss.createQueue('room-memory-summarize');
    await this.boss.createQueue('km-post-ingest');
    this.ready = true;
    this.logger.log('pg-boss started and queues registered.');
  }

  async onModuleDestroy(): Promise<void> {
    if (this.boss) {
      await this.boss.stop();
      this.ready = false;
    }
  }

  isReady(): boolean {
    return this.ready;
  }

  getClient(): PgBoss {
    if (!this.boss) {
      throw new Error('pg-boss has not been initialized');
    }
    return this.boss;
  }
}
