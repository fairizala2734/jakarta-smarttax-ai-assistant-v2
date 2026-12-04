import { Controller, Get, Module, Post } from '@nestjs/common';
import { loadAppConfig } from '../config/env';

@Controller('api/auth')
export class AuthController {
  @Get('session')
  getSession() {
    const cfg = loadAppConfig();
    if (!cfg.authEnabled) {
      return {
        configured: false,
        user: {
          local: true,
          id: 'local-developer',
          email: 'local@jakarta-smarttax.local',
          name: 'Local Developer',
          role: 'developer',
        },
        csrf_token: 'local-dev-csrf',
      };
    }
    return {
      configured: true,
      user: null,
      csrf_token: null,
    };
  }

  @Post('logout')
  logout() {
    return { ok: true };
  }
}

@Module({
  controllers: [AuthController],
})
export class AuthModule {}
