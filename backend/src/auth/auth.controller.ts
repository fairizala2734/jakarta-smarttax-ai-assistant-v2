import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Response } from 'express';
import { loadAppConfig } from '../config/env';
import {
  type ActivateAccountDto,
  AuthService,
  type ChangePasswordDto,
  type LoginDto,
  type RegisterDto,
  type ResetPasswordDto,
  type UpdatePreferencesDto,
  type UpdateProfileDto,
} from './auth.service';
import {
  type AuthenticatedRequest,
  buildClearSessionCookieHeader,
  buildSessionCookieHeader,
  extractSessionCookie,
} from './session.guard';

function isSecureRequest(req: AuthenticatedRequest): boolean {
  const cfg = loadAppConfig();
  if (cfg.sessionCookieSecure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').toLowerCase();
  return proto === 'https';
}

@Controller('api/auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Get('session')
  async getSession(@Req() req: AuthenticatedRequest) {
    const rawToken = extractSessionCookie(req);
    return this.authService.getSessionPayload(rawToken);
  }

  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  async register(@Body() body: RegisterDto, @Req() req: AuthenticatedRequest) {
    const ipHint = req.ip || req.socket?.remoteAddress || null;
    return this.authService.register(body, { ipHint });
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: LoginDto,
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const ipHint = req.ip || req.socket?.remoteAddress || null;
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null;
    const result = await this.authService.login(body, { ipHint, userAgent });
    const secure = isSecureRequest(req);
    res.setHeader(
      'Set-Cookie',
      buildSessionCookieHeader(result.rawSessionToken, result.expiresAt, secure),
    );
    return {
      user: result.user,
      preferences: result.preferences,
      csrf_token: result.rawCsrfToken,
    };
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    const rawToken = extractSessionCookie(req);
    await this.authService.logout(rawToken);
    const secure = isSecureRequest(req);
    res.setHeader('Set-Cookie', buildClearSessionCookieHeader(secure));
    return { ok: true };
  }

  @Post('activate')
  @HttpCode(HttpStatus.OK)
  async activate(@Body() body: ActivateAccountDto, @Req() req: AuthenticatedRequest) {
    const ipHint = req.ip || req.socket?.remoteAddress || null;
    return this.authService.activateAccountWithToken(body, { ipHint });
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() body: ResetPasswordDto, @Req() req: AuthenticatedRequest) {
    const ipHint = req.ip || req.socket?.remoteAddress || null;
    return this.authService.resetPasswordWithToken(body, { ipHint });
  }

  @Get('profile')
  async getProfile(@Req() req: AuthenticatedRequest) {
    if (!req.authContext) throw new UnauthorizedException();
    return { user: req.authContext.user };
  }

  @Patch('profile')
  async updateProfile(@Req() req: AuthenticatedRequest, @Body() body: UpdateProfileDto) {
    if (!req.authContext) throw new UnauthorizedException();
    const user = await this.authService.updateProfile(req.authContext, body);
    return { user };
  }

  @Get('preferences')
  async getPreferences(@Req() req: AuthenticatedRequest) {
    if (!req.authContext) throw new UnauthorizedException();
    const preferences = await this.authService.getPreferences(req.authContext);
    return { preferences };
  }

  @Patch('preferences')
  async updatePreferences(@Req() req: AuthenticatedRequest, @Body() body: UpdatePreferencesDto) {
    if (!req.authContext) throw new UnauthorizedException();
    const preferences = await this.authService.updatePreferences(req.authContext, body);
    return { preferences };
  }

  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  async changePassword(@Req() req: AuthenticatedRequest, @Body() body: ChangePasswordDto) {
    if (!req.authContext) throw new UnauthorizedException();
    const ipHint = req.ip || req.socket?.remoteAddress || null;
    return this.authService.changePassword(req.authContext, body, { ipHint });
  }

  @Get('sessions')
  async listSessions(@Req() req: AuthenticatedRequest) {
    if (!req.authContext) throw new UnauthorizedException();
    const sessions = await this.authService.listOwnSessions(req.authContext);
    return { sessions };
  }

  @Post('sessions/:id/revoke')
  @HttpCode(HttpStatus.OK)
  async revokeSession(@Req() req: AuthenticatedRequest, @Param('id') id: string) {
    if (!req.authContext) throw new UnauthorizedException();
    return this.authService.revokeOwnSession(req.authContext, id);
  }

  @Post('sessions/revoke-all')
  @HttpCode(HttpStatus.OK)
  async revokeAllSessions(
    @Req() req: AuthenticatedRequest,
    @Body() body?: { include_current?: boolean },
  ) {
    if (!req.authContext) throw new UnauthorizedException();
    return this.authService.revokeAllOwnSessions(req.authContext, Boolean(body?.include_current));
  }
}
