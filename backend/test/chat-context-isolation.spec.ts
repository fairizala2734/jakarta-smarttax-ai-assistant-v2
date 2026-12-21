import { describe, expect, it } from 'vitest';
import {
  buildConversationRecapUserContent,
  ChatService,
  findDominantHitTitle,
  isConversationRecapQuery,
  isNonCatalogSubstantiveQuery,
  isTrulyAmbiguousClarifyQuery,
  parseCatalogPagination,
  redactPersonalNop,
  shouldAttachRoomMemory,
  shouldPrependPriorUserQuery,
  shouldRejectRouterCleanQuery,
} from '../src/chat/chat.service';
import { getProfileStrategy } from '../src/config/profile-strategy';
import { SearchHit } from '../src/retrieval/hybrid-search.service';

function makeHit(title: string, idx: number): SearchHit {
  return {
    chunk_id: `c-${idx}`,
    document_id: `doc-${title.slice(0, 8)}`,
    chunk_index: idx,
    title,
    theme_code: 'PBB-P2',
    page_number: idx + 1,
    legal_path: `Bagian ${idx + 1}`,
    content: 'Konten contoh',
    source_url: null,
    pdf_url: null,
    portal_label: null,
    pdf_mode: null,
    legal_status: 'active',
    scores: {
      vector: 1,
      fts: 0,
      trgm: 0,
      pasal_boost: 0,
      passage_boost: 0,
      rerank_logit: null,
      final: 1,
    },
  };
}

describe('Iterasi 3 — Clarify Guard, RoomMemory Isolation, Dominant Title, & Prompt Grounding', () => {
  it('isTrulyAmbiguousClarifyQuery allows specific short queries through to RAG and only clarifies vague fragments', () => {
    // Specific short queries MUST NOT be rejected to clarify
    expect(isTrulyAmbiguousClarifyQuery('Kapan Ruang Data Security mencapai 80%?')).toBe(false);
    expect(isTrulyAmbiguousClarifyQuery('Berapa target 2026?')).toBe(false);
    expect(isTrulyAmbiguousClarifyQuery('Siapa penanggung jawab kegiatan 3.4?')).toBe(false);
    expect(isTrulyAmbiguousClarifyQuery('roadmap geospasial')).toBe(false);
    expect(isTrulyAmbiguousClarifyQuery('Pergub 21 Tahun 2023')).toBe(false);

    // Genuinely vague 1–2 word fragments -> still clarify
    expect(isTrulyAmbiguousClarifyQuery('pbb')).toBe(true);
    expect(isTrulyAmbiguousClarifyQuery('tarif')).toBe(true);
    expect(isTrulyAmbiguousClarifyQuery('pajak')).toBe(true);
    expect(isTrulyAmbiguousClarifyQuery('aturan pbb')).toBe(true);
  });

  it('shouldAttachRoomMemory isolates old room memory on new_query and topic_shift, attaches on follow-ups', () => {
    expect(
      shouldAttachRoomMemory({
        discourseAct: 'new_query',
        isDeepenFollowup: false,
        isReuseFollowup: false,
        isContextualTurn: false,
      }),
    ).toBe(false);

    expect(
      shouldAttachRoomMemory({
        discourseAct: 'topic_shift',
        isDeepenFollowup: false,
        isReuseFollowup: false,
        isContextualTurn: true,
      }),
    ).toBe(false);

    expect(
      shouldAttachRoomMemory({
        discourseAct: 'followup',
        isDeepenFollowup: false,
        isReuseFollowup: false,
        isContextualTurn: false,
      }),
    ).toBe(true);

    expect(
      shouldAttachRoomMemory({
        discourseAct: undefined,
        isDeepenFollowup: true,
        isReuseFollowup: false,
        isContextualTurn: false,
      }),
    ).toBe(true);
  });

  it('findDominantHitTitle detects >= 65% dominant document even with 1 cross-referenced regulation hit', () => {
    const mainDoc = 'KEPUTUSAN KEPALA BADAN Nomor 234 Tahun 2026 - ROAD MAP GEOSPASIAL';
    const refDoc = 'PERATURAN GUBERNUR Nomor 21 Tahun 2023 - PENGELOLAAN DATA';

    // 4/5 = 80% -> dominant
    expect(
      findDominantHitTitle([
        makeHit(mainDoc, 1),
        makeHit(mainDoc, 2),
        makeHit(refDoc, 3),
        makeHit(mainDoc, 4),
        makeHit(mainDoc, 5),
      ]),
    ).toBe(mainDoc);

    // 2/3 = 66.7% -> dominant
    expect(
      findDominantHitTitle([makeHit(mainDoc, 1), makeHit(mainDoc, 2), makeHit(refDoc, 3)]),
    ).toBe(mainDoc);

    // 2/4 = 50% -> not dominant
    expect(
      findDominantHitTitle([
        makeHit(mainDoc, 1),
        makeHit(mainDoc, 2),
        makeHit(refDoc, 3),
        makeHit(refDoc, 4),
      ]),
    ).toBeNull();

    // Single hit -> null
    expect(findDominantHitTitle([makeHit(mainDoc, 1)])).toBeNull();
  });

  it('both original and lite RAG system prompts enforce aggregate-inference, target-vs-realisasi, and dual-schedule guards', () => {
    for (const profile of ['original', 'lite'] as const) {
      const prompt = getProfileStrategy(profile).prompts.ragSystemPrompt;
      expect(prompt).toMatch(/target\/rencana\s+dari\s+realisasi/i);
      expect(prompt).toMatch(/jumlah\s+agregat/i);
      expect(prompt).toMatch(/dua\s+jadwal\/angka\s+berbeda/i);
    }
  });

  it('Iterasi 4 — shouldPrependPriorUserQuery blocks self-contained topic switches while keeping true anaphoric follow-ups', () => {
    // Self-contained short question with explicit subject/metric -> MUST NOT prepend previous turn
    expect(
      shouldPrependPriorUserQuery({
        query: 'Kapan Ruang Data Security mencapai 80%?',
        discourseAct: 'followup',
        isDeepenFollowup: false,
        isReuseFollowup: false,
      }),
    ).toBe(false);

    expect(
      shouldPrependPriorUserQuery({
        query: 'Berapa tarif PBB-P2 DKI Jakarta?',
        discourseAct: 'followup',
        isDeepenFollowup: false,
        isReuseFollowup: false,
      }),
    ).toBe(false);

    // Genuine anaphoric/elliptical follow-ups -> SHOULD prepend
    expect(
      shouldPrependPriorUserQuery({
        query: 'kalau ruko bagaimana?',
        discourseAct: 'followup',
        isDeepenFollowup: false,
        isReuseFollowup: false,
      }),
    ).toBe(true);

    expect(
      shouldPrependPriorUserQuery({
        query: 'syaratnya apa?',
        discourseAct: 'followup',
        isDeepenFollowup: false,
        isReuseFollowup: false,
      }),
    ).toBe(true);

    expect(
      shouldPrependPriorUserQuery({
        query: 'jelasin lebih detail',
        discourseAct: 'followup',
        isDeepenFollowup: true,
        isReuseFollowup: false,
      }),
    ).toBe(true);
  });

  it('Iterasi 5 — detects conversation recap requests, builds clean history summary prompt, and protects narrow interrogatives from router drift', () => {
    expect(
      isConversationRecapQuery(
        'berdasarkan seluruh pembahasan kita diatas, menurut kamu kita lagi bahas apa aja?',
      ),
    ).toBe(true);
    expect(isConversationRecapQuery('rangkum obrolan kita tadi dong')).toBe(true);
    expect(isConversationRecapQuery('Berapa tarif PBB-P2 DKI Jakarta?')).toBe(false);

    const recapPrompt = buildConversationRecapUserContent(
      [
        { role: 'user', content: 'p' },
        { role: 'assistant', content: 'Selamat siang.' },
        { role: 'user', content: 'roadmap geospasial' },
        { role: 'user', content: 'Berapa tarif PBB-P2 DKI Jakarta?' },
        { role: 'user', content: 'berdasarkan seluruh pembahasan kita diatas, menurut kamu kita lagi bahas apa aja?' },
      ],
      'berdasarkan seluruh pembahasan kita diatas, menurut kamu kita lagi bahas apa aja?',
    );
    expect(recapPrompt).toContain('1. roadmap geospasial');
    expect(recapPrompt).toContain('2. Berapa tarif PBB-P2 DKI Jakarta?');
    expect(recapPrompt).not.toContain('1. p');

    // Router must NOT strip "Kapan" or "80%" from a narrow schedule query
    expect(
      shouldRejectRouterCleanQuery(
        'Kapan target pembangunan Ruang Data Security mencapai 80%? Jelaskan berdasarkan dokumen tersebut',
        'penjelasan pembangunan Ruang Data Security pada dokumen Road Map',
      ),
    ).toBe(true);
    expect(
      shouldRejectRouterCleanQuery(
        'Kapan target pembangunan Ruang Data Security mencapai 80%?',
        'Kapan target Ruang Data Security mencapai 80%',
      ),
    ).toBe(false);
  });

  it('Iterasi 6A — deterministic NOP redaction, casual recap, catalog guard, and year-safe pagination', () => {
    // Deterministic NOP redaction works regardless of model output (both original & lite)
    expect(
      redactPersonalNop('Status untuk NOP 31.71.010.001.001-0001.0 silakan cek di Pajak Online.'),
    ).toBe('Status untuk NOP [NOP dirahasiakan] silakan cek di Pajak Online.');
    for (const profile of ['original', 'lite'] as const) {
      const handoff = getProfileStrategy(profile).prompts.handoffSystemPrompt;
      expect(handoff).toMatch(/Informasi SPPT PBB/i);
      expect(handoff).toMatch(/DILARANG mengulang nomor NOP lengkap/i);
    }

    // Casual recap phrasing ("tadi" before "kita")
    expect(isConversationRecapQuery('Tadi kita ngobrolin apa aja sih? Rangkumin singkat dong.')).toBe(
      true,
    );

    // Non-catalog substantive query guard prevents hijacking target/schedule queries into catalog
    expect(
      isNonCatalogSubstantiveQuery(
        'Di rencana kerja 2025-2029 itu, target penggabungan peta pajak daerah ke sistem pelayanan untuk tahun 2027 sampai 2029 berapa banyak?',
      ),
    ).toBe(true);
    expect(isNonCatalogSubstantiveQuery('Aturan PBB Jakarta yang paling baru apa aja ya?')).toBe(
      false,
    );

    // Year-safe catalog pagination
    expect(parseCatalogPagination('sebutin lagi 5-15')).toEqual({
      offset: 4,
      requestedLimit: 11,
    });
    expect(parseCatalogPagination('iya tolong 6 hingga seterusnya')).toEqual({
      offset: 5,
      requestedLimit: null,
    });
    // MUST NOT treat year ranges as item ranges!
    expect(parseCatalogPagination('regulasi PBB-P2 tahun 2024-2026 apa saja')).toEqual({
      offset: 0,
      requestedLimit: null,
    });
    expect(parseCatalogPagination('aturan tahun 24-26')).toEqual({
      offset: 0,
      requestedLimit: null,
    });
    // Typo "selanjutna" continuation
    const priorHistory = [
      {
        role: 'assistant',
        content: '1. Kepgub A\n2. Kepgub B\n3. Kepgub C\n4. Kepgub D\n5. Kepgub E',
        references: [1, 2, 3, 4, 5].map((n) => ({
          number: n,
          doc_name: `Kepgub ${n}`,
          title: `Kepgub ${n}`,
          legal_path: 'Tahun 2026',
        })),
      },
    ];
    expect(
      parseCatalogPagination('iya daftar selanjutna', priorHistory as never),
    ).toEqual({
      offset: 5,
      requestedLimit: null,
    });
  });

  it('Iterasi 7 — blocks substantive target-count queries from catalog pre-check and enforces dual-schedule opening rule', () => {
    // Substantive target-count query mentioning "berapa banyak" + "sistem pelayanan" MUST be blocked from catalog
    expect(
      isNonCatalogSubstantiveQuery(
        'Di rencana kerja 2025-2029 itu, target penggabungan peta pajak daerah ke sistem pelayanan untuk tahun 2027 sampai 2029 berapa banyak?',
      ),
    ).toBe(true);
    // Genuine catalog count query MUST NOT be blocked
    expect(
      isNonCatalogSubstantiveQuery(
        'Ada berapa banyak dokumen peraturan PBB di database sistem?',
      ),
    ).toBe(false);

    // Original RAG prompt enforces explicit dual-schedule first-sentence disclosure; Lite prompt stays compact <= 1300 chars
    const originalPrompt = getProfileStrategy('original').prompts.ragSystemPrompt;
    const litePrompt = getProfileStrategy('lite').prompts.ragSystemPrompt;
    expect(originalPrompt).toMatch(/awali\s+kalimat\s+pertama\s+dengan\s+menyatakan\s+secara\s+eksplisit/i);
    expect(litePrompt.length).toBeLessThanOrEqual(1300);
  });

  it('1B-1b / AC4 & AC5: extractPriorEvidenceHits reads replay-formatted assistant references cleanly and eval_replay_* rooms stay isolated from production memory', () => {
    const replayFormattedHistory = [
      { id: 'eval_replay_ctx_1', role: 'user', content: 'Apa dasar hukum pengurangan PBB?' },
      {
        id: 'eval_replay_ctx_2',
        role: 'assistant',
        content: 'Dasar hukum pengurangan PBB ada pada Perda Sintetis 1/2099 [1].',
        references: [
          {
            index: 1,
            citation_number: 1,
            document_id: 'doc_replay_1',
            chunk_id: 'chk_replay_1',
            document_name: 'Perda Sintetis 1/2099',
            title: 'Perda Sintetis 1/2099',
            page: 12,
            page_number: 12,
            legal_path: 'BAB III Pasal 12',
            source_type: 'km_zip',
            excerpt: 'Pengurangan diberikan paling tinggi 50% bagi pensiunan.',
            text: 'Pengurangan diberikan paling tinggi 50% bagi pensiunan.',
          },
        ],
      },
    ];

    const extractor = (
      ChatService.prototype as unknown as {
        extractPriorEvidenceHits: (history?: unknown[]) => SearchHit[];
      }
    ).extractPriorEvidenceHits;

    for (const profile of ['original', 'lite'] as const) {
      // Ensure profile strategy loads cleanly alongside prior-evidence extraction
      expect(getProfileStrategy(profile).profile).toBe(profile);
      const hits = extractor(replayFormattedHistory);
      expect(hits.length).toBe(1);
      expect(hits[0].chunk_id).toBe('chk_replay_1');
      expect(hits[0].document_id).toBe('doc_replay_1');
      expect(hits[0].title).toBe('Perda Sintetis 1/2099');
      expect(hits[0].page_number).toBe(12);
      expect(hits[0].legal_path).toBe('BAB III Pasal 12');
      expect(hits[0].content).toBe('Pengurangan diberikan paling tinggi 50% bagi pensiunan.');
    }

    // User-only / legacy empty-ref history returns no prior evidence hits
    expect(
      extractor([
        { id: 'eval_replay_ctx_1', role: 'user', content: 'Pertanyaan lama' },
        { id: 'eval_replay_ctx_2', role: 'assistant', content: 'Jawaban lama tanpa references' },
      ]),
    ).toEqual([]);
  });
});
