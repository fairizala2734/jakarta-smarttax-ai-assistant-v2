import { Body, Controller, Post, Res } from '@nestjs/common';
import { Response } from 'express';
import { ChatService, ChatStreamRequest } from './chat.service';

@Controller('api/chat')
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  @Post('stream')
  async stream(@Body() body: ChatStreamRequest, @Res() res: Response) {
    await this.chatService.streamChat(body, res);
  }
}
