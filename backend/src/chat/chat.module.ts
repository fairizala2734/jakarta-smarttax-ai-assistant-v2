import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { InferenceModule } from '../inference/inference.module';
import { CalculatorModule } from '../calculator/calculator.module';

@Module({
  imports: [RetrievalModule, InferenceModule, CalculatorModule],
  controllers: [ChatController],
  providers: [ChatService],
})
export class ChatModule {}
