import { Body, Controller, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import { Response } from 'express';
import type { AuthenticatedRequest } from '../auth/session.guard';
import { ChatService, ChatStreamRequest } from './chat.service';

@Controller('api/chat')
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  @Post('stream')
  async stream(
    @Body() body: ChatStreamRequest,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    if (!req.authContext?.user?.id) {
      throw new UnauthorizedException('Autentikasi diperlukan untuk memulai percakapan.');
    }
    await this.chatService.streamChat(body, res, req.authContext);
  }
}
