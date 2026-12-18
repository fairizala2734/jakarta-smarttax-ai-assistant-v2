import { Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { BossService } from '../db/boss.service';
import {
  AccountTrashService,
  TRASH_PURGE_QUEUE,
  TRASH_SWEEP_QUEUE,
} from './account-trash.service';

export interface AccountTrashPurgeJobPayload {
  userId?: string;
  trashCycleId?: string;
}

@Injectable()
export class AccountTrashWorker implements OnApplicationBootstrap {
  private readonly logger = new Logger(AccountTrashWorker.name);

  constructor(
    private readonly trashService: AccountTrashService,
    @Optional() private readonly bossService?: BossService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const schemaReady = await this.trashService.isTrashSchemaReady();
    if (!schemaReady) {
      this.logger.warn(
        'Migrasi 0014_account_trash.sql belum diterapkan; worker penghapusan otomatis Trash dilewati secara aman.',
      );
      return;
    }

    if (this.bossService?.isReady()) {
      const boss = this.bossService.getClient();

      await boss.createQueue(TRASH_PURGE_QUEUE);
      await boss.createQueue(TRASH_SWEEP_QUEUE);
      await boss.work(TRASH_PURGE_QUEUE, async (jobs) => {
        for (const job of jobs) {
          await this.handlePurgeJob(job.data as AccountTrashPurgeJobPayload);
        }
      });

      await boss.work(TRASH_SWEEP_QUEUE, async () => {
        await this.trashService.sweepDueTrashedAccounts();
      });

      // Periodic hourly sweep ensures overdue trashed accounts are always purged even if a delayed job was lost
      if (typeof boss.schedule === 'function') {
        await boss.schedule(TRASH_SWEEP_QUEUE, '0 * * * *', {}, { retryLimit: 3 });
      }
      this.logger.log('pg-boss worker terdaftar untuk account-trash-purge dan account-trash-sweep');
    }

    // Catch up any already-overdue trashed accounts after service restart (never touches non-trashed accounts)
    try {
      const result = await this.trashService.sweepDueTrashedAccounts();
      if (result.purged > 0 || result.failed > 0) {
        this.logger.log(
          `Catch-up Trash saat startup selesai: processed=${result.processed}, purged=${result.purged}, failed=${result.failed}`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `Catch-up Trash saat startup gagal (akan dicoba ulang pada sweep berikutnya): operasi gagal`,
      );
    }
  }

  async handlePurgeJob(payload: AccountTrashPurgeJobPayload): Promise<void> {
    const userId = typeof payload?.userId === 'string' ? payload.userId.trim() : '';
    const trashCycleId =
      typeof payload?.trashCycleId === 'string' ? payload.trashCycleId.trim() : '';
    if (!userId || !trashCycleId) {
      this.logger.warn('Melewati job account-trash-purge dengan payload tidak lengkap.');
      return;
    }

    const res = await this.trashService.purgeAccountPermanently({
      mode: 'auto',
      targetUserId: userId,
      expectedCycleId: trashCycleId,
    });
    if (!res.purged && res.reason) {
      this.logger.debug(`Job account-trash-purge dilewati dengan aman: reason=${res.reason}`);
    }
  }
}
