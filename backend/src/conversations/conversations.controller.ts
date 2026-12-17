import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  ConversationsService,
  HistoryPayloadDto,
} from './conversations.service';

@Controller('api/history')
export class ConversationsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  private accountId(header?: string): string {
    return (header || 'local-developer').trim() || 'local-developer';
  }

  @Get('index')
  getIndex(@Headers('x-jst-account-id') accountHeader?: string) {
    return this.conversationsService.getHistory(this.accountId(accountHeader), false);
  }

  @Get()
  getFull(@Headers('x-jst-account-id') accountHeader?: string) {
    return this.conversationsService.getHistory(this.accountId(accountHeader), true);
  }

  @Patch()
  patchHistory(
    @Headers('x-jst-account-id') accountHeader: string | undefined,
    @Body() body: HistoryPayloadDto,
  ) {
    return this.conversationsService.patchHistory(this.accountId(accountHeader), body);
  }

  @Get('rooms/:id')
  getRoom(
    @Headers('x-jst-account-id') accountHeader: string | undefined,
    @Param('id') id: string,
  ) {
    return this.conversationsService.getRoom(this.accountId(accountHeader), id);
  }

  @Delete('rooms/:id')
  deleteRoom(
    @Headers('x-jst-account-id') accountHeader: string | undefined,
    @Param('id') id: string,
  ) {
    return this.conversationsService.deleteRoom(this.accountId(accountHeader), id);
  }

  @Post('rooms/:id/continuation')
  continueRoom(
    @Headers('x-jst-account-id') accountHeader: string | undefined,
    @Param('id') id: string,
    @Body() body: { continue_room?: boolean },
  ) {
    return this.conversationsService.continueRoom(
      this.accountId(accountHeader),
      id,
      Boolean(body?.continue_room),
    );
  }
}
