import { AccountTrashService } from './account-trash.service';
import { AccountTrashWorker } from './account-trash.worker';
import { Module } from '@nestjs/common';
import { AdminUsersController } from './admin-users.controller';
import { AuthController } from './auth.controller';
import { AUTH_REPOSITORY, PgAuthRepository } from './auth.repository';
import { AuthService } from './auth.service';
import { SessionGuard } from './session.guard';

@Module({
  controllers: [AuthController, AdminUsersController],
  providers: [
    AccountTrashService,
    AccountTrashWorker,
    {
      provide: AUTH_REPOSITORY,
      useClass: PgAuthRepository,
    },
    AuthService,
    SessionGuard,
  ],
  exports: [AuthService, SessionGuard, AUTH_REPOSITORY],
})
export class AuthModule {}
