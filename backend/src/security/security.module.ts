import { Global, Module } from '@nestjs/common';
import { AuditLogService } from './audit-log.service';
import { SecurityMiddleware } from './security.middleware';

@Global()
@Module({
  providers: [AuditLogService, SecurityMiddleware],
  exports: [AuditLogService, SecurityMiddleware],
})
export class SecurityModule {}
