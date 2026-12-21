import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { DatabaseModule } from './db/database.module';
import { SecurityModule } from './security/security.module';
import { SecurityMiddleware } from './security/security.middleware';
import { HealthModule } from './health/health.module';
import { AuthModule } from './auth/auth.module';
import { SessionGuard } from './auth/session.guard';
import { KnowledgeModule } from './knowledge/knowledge.module';
import { RetrievalModule } from './retrieval/retrieval.module';
import { CalculatorModule } from './calculator/calculator.module';
import { InferenceModule } from './inference/inference.module';
import { ConversationsModule } from './conversations/conversations.module';
import { ChatModule } from './chat/chat.module';
import { QualityModule } from './quality/quality.module';

@Module({
  imports: [
    DatabaseModule,
    SecurityModule,
    HealthModule,
    AuthModule,
    KnowledgeModule,
    RetrievalModule,
    CalculatorModule,
    InferenceModule,
    ConversationsModule,
    ChatModule,
    QualityModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useExisting: SessionGuard,
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(SecurityMiddleware).forRoutes('*');
  }
}
