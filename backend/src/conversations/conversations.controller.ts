import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { loadAppConfig } from '../config/env';
import type { AuthenticatedRequest } from '../auth/session.guard';
import {
  ConversationsService,
  HistoryPayloadDto,
} from './conversations.service';

@Controller('api/history')
export class ConversationsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  /**
   * Derives owner strictly from server-verified session when AUTH_ENABLED=true.
   * Ignores any client-supplied X-JST-Account-ID header in account mode to prevent IDOR.
   */
  private resolveAccountId(req: AuthenticatedRequest, header?: string): string {
    const cfg = loadAppConfig();
    if (cfg.authEnabled) {
      if (!req.authContext?.user?.id) {
        throw new UnauthorizedException('Autentikasi diperlukan.');
      }
      return req.authContext.user.id;
    }
    return req.authContext?.user?.id || (header || 'local-developer').trim() || 'local-developer';
  }

  @Get('index')
  getIndex(
    @Req() req: AuthenticatedRequest,
    @Headers('x-jst-account-id') accountHeader?: string,
  ) {
    return this.conversationsService.getHistory(this.resolveAccountId(req, accountHeader), false);
  }

  @Get()
  getFull(
    @Req() req: AuthenticatedRequest,
    @Headers('x-jst-account-id') accountHeader?: string,
  ) {
    return this.conversationsService.getHistory(this.resolveAccountId(req, accountHeader), true);
  }

  @Patch()
  patchHistory(
    @Req() req: AuthenticatedRequest,
    @Headers('x-jst-account-id') accountHeader: string | undefined,
    @Body() body: HistoryPayloadDto,
  ) {
    return this.conversationsService.patchHistory(this.resolveAccountId(req, accountHeader), body);
  }

  @Get('rooms/:id')
  getRoom(
    @Req() req: AuthenticatedRequest,
    @Headers('x-jst-account-id') accountHeader: string | undefined,
    @Param('id') id: string,
  ) {
    return this.conversationsService.getRoom(this.resolveAccountId(req, accountHeader), id);
  }

  @Delete('rooms/:id')
  deleteRoom(
    @Req() req: AuthenticatedRequest,
    @Headers('x-jst-account-id') accountHeader: string | undefined,
    @Param('id') id: string,
  ) {
    return this.conversationsService.deleteRoom(this.resolveAccountId(req, accountHeader), id);
  }

  @Post('rooms/:id/continuation')
  continueRoom(
    @Req() req: AuthenticatedRequest,
    @Headers('x-jst-account-id') accountHeader: string | undefined,
    @Param('id') id: string,
    @Body() body: { continue_room?: boolean },
  ) {
    return this.conversationsService.continueRoom(
      this.resolveAccountId(req, accountHeader),
      id,
      Boolean(body?.continue_room),
    );
  }
}
