import { Body, Controller, Post } from '@nestjs/common';
import { HybridSearchService } from './hybrid-search.service';

@Controller('api/rag')
export class RetrievalController {
  constructor(private readonly hybridSearchService: HybridSearchService) {}

  @Post('backfill-embeddings')
  async backfillEmbeddings() {
    return this.hybridSearchService.backfillMissingEmbeddings();
  }

  @Post('search')
  async search(
    @Body() body: { query?: string; domain?: string; top_k?: number },
  ) {
    const query = (body?.query || '').trim();
    const domain = (body?.domain || 'PBB-P2').trim();
    const topK = Math.min(Math.max(Number(body?.top_k || 6), 1), 20);
    if (!query) {
      return { hits: [], timings_ms: { embed: 0, sql: 0, rerank: 0, total: 0 }, candidates_considered: 0 };
    }
    return this.hybridSearchService.search(query, domain, topK);
  }
}
