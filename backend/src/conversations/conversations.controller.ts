import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../auth/session.guard';
import {
  ConversationsService,
  HistoryPayloadDto,
} from './conversations.service';

@Controller('api/history')
export class ConversationsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  /**
   * Derives owner strictly from server-verified session.
   * Ignores any client-supplied X-JST-Account-ID header to prevent IDOR.
   */
  private resolveAccountId(req: AuthenticatedRequest): string {
    if (!req.authContext?.user?.id) {
      throw new UnauthorizedException('Autentikasi diperlukan.');
    }
    return req.authContext.user.id;
  }

  @Get('index')
  getIndex(@Req() req: AuthenticatedRequest) {
    return this.conversationsService.getHistory(this.resolveAccountId(req), false);
  }

  @Get()
  getFull(@Req() req: AuthenticatedRequest) {
    return this.conversationsService.getHistory(this.resolveAccountId(req), true);
  }

  @Patch()
  patchHistory(
    @Req() req: AuthenticatedRequest,
    @Body() body: HistoryPayloadDto,
  ) {
    return this.conversationsService.patchHistory(this.resolveAccountId(req), body);
  }

  @Get('rooms/:id')
  getRoom(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
  ) {
    return this.conversationsService.getRoom(this.resolveAccountId(req), id);
  }

  @Delete('rooms/:id')
  deleteRoom(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
  ) {
    return this.conversationsService.deleteRoom(this.resolveAccountId(req), id);
  }

  @Post('rooms/:id/continuation')
  continueRoom(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() body: { continue_room?: boolean },
  ) {
    return this.conversationsService.continueRoom(
      this.resolveAccountId(req),
      id,
      Boolean(body?.continue_room),
    );
  }
}
