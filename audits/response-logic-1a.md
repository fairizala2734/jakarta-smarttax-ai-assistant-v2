# Audit Statis Menyeluruh Logika Sistem dan Kualitas Jawaban — Tahap 1A

## Identitas Audit

- **Plan ID:** `JST-20261221-011`
- **Status Rencana:** `APPROVED`
- **Branch:** `audit-jst-v2-readonly`
- **Base Commit (SHA-256 penuh):** `2b362e2bf28840bf80d2a3fe22774a79745880507bd01ecac34df40a30eced9f`
- **Target Profil:** `both` (`lite` dan `original`)
- **Jenis Audit:** Audit statis (*read-only*) terhadap kode sumber pada Base Commit. Tidak ada perubahan kode, konfigurasi, pengujian, migrasi, atau eksekusi runtime (`npm`, test, build, DB, model AI, browser live).
- **Dampak Versi Aplikasi:** Tetap (tidak ada rilis, perubahan versi, atau perubahan kelompok data evaluasi).

---

## 1. Ringkasan Eksekutif

### Keputusan Utama & Status per Area (A–I)

| Area | Cakupan | Status Statis | Ringkasan Temuan Utama |
| :--- | :--- | :---: | :--- |
| **A** | Input, perintah lokal, tema, konteks & kelanjutan | `PASS WITH NOTES` | Perintah `/context`, validasi judul, dan isolasi draft bersih; `maxConcurrent = 2` di-hardcode untuk kedua profil dan `roomContext` memakai `roomBudget` yang belum menyisakan `systemReserve + sourceReserve` (`F-10`). |
| **B** | Batas permintaan, otorisasi & proteksi data | `PASS WITH NOTES` | Pertahanan berlapis (`SecurityMiddleware` + `SessionGuard` + `validateUserPromptSecurity`) berjalan fail-closed (`Essential`); `redactPersonalNop` baru bekerja pada `done.answer`, bukan token stream (`F-14`). |
| **C** | Universal Router, keputusan cepat & fallback | `FAIL` | Pintu auto-kalkulator PBB-P2 berjalan sebelum cek `domain`/`explicitOtherTax` sehingga dapat membajak rute tema pajak lain (`F-06`); `enableUniversalRouter: true` pada kedua profil menjadikan `runV1SemanticRouter` fallback semi-usang dan prompt sosial/katalog masih hardcode `PBB-P2` (`F-12`); `completeShort` tanpa `AbortSignal` (`F-13`). |
| **D** | Memori percakapan, batas akun/room & konteks | `FAIL` | `priorSingleDocId` mengunci dokumen lama pada semua pertanyaan `<= 6 kata` tanpa cek `topic_shift`/`new_query` (`F-05`); `room_memories` menuntut UUID murni padahal UI/continueRoom membuat ID ber-prefix `draft-`/`session-` (`F-09`). |
| **E** | Retrieval, reranking, struktur & pemahaman dokumen | `FAIL` | Hardcoding nomor regulasi/tahun/nominal di `legal-parser.ts` dan `hybrid-search.service.ts` (`F-03`); 10 adjustment heuristik bypass `rerankMinLogit` tanpa batas bawah (`F-04`); sidecar ONNX belum mengimplementasikan panggilan HTTP (`F-13`); guard kontradiksi status hukum hanya cek relasi pertama (`F-15`). |
| **F** | System prompt, instruksi model & token budgeting | `FAIL` | Kontradiksi & duplikasi `systemPrefixes` vs `baseRagPrompt` (`F-07`); `buildLiteGroundingNote` over-specific & diinjeksi 2x (`F-03`); `deepDiveMaxTokens (4400) > replyReserve (3200)` pada `original` dan `disableThinking` di `lite` tidak konsisten (`F-10`). |
| **G** | Kalkulator deterministik & validasi angka | `FAIL` | Mesin `decimal.js` solid (`Essential`), tetapi dipicu sebelum cek `domain === 'PBB-P2'`, `fmtRp` di `chat.service.ts` mengonversi string `decimal.js` ke IEEE-754 `Number(v)`, dan `validateCalculationAnswer` hanya cek integer akhir (`F-06`). |
| **H** | Pascaproses, sitasi, streaming & Panel Sumber | `FAIL` | `page.tsx` tidak mengabaikan `error` setelah `done` dan tidak flush buffer EOF tanpa newline (`F-01`); `injectGroundedFallbackCitations` dapat menyuntikkan `[1]` ke jawaban penolakan/`missingRequestedDoc` (`F-02`); `alignPasalCitations` tidak memverifikasi identitas dokumen lintas regulasi (`F-11`); potensi beda token stream vs `done.answer` (`F-14`). |
| **I** | Keterwakilan pengujian terhadap chat aktual | `FAIL` | `qualityReplay.ts` tidak mengirim `references` pada `history` multi-turn sehingga reuse/deepening/priorSingleDocId tak teruji; `evaluation-trace.util.ts` membaca field salah (`rerank` bukan `rerank_logit`; `snippet` bukan `excerpt`) sehingga selalu `null`/`undefined`; rute non-RAG tidak mengirim `evaluation_trace` (`F-08`). |

### Risiko Terbesar (Prioritas Tertinggi untuk Tahap 1B)
1. **Integritas stream & terminal chat utama (`F-01`)** — event `error` setelah `done` atau EOF tanpa newline dapat merusak pesan yang sebenarnya sudah selesai di `page.tsx`.
2. **Sitasi paksa pada penolakan & salah ikat pasal lintas dokumen (`F-02`, `F-11`)** — menyuntikkan `[1]` pada kalimat penolakan/dokumen tak tersedia atau mengikat `Pasal N` ke dokumen yang salah.
3. **Aturan *over-specific* terhardcode & bypass batas reranker (`F-03`, `F-04`)** — aturan khusus regulasi tertentu (`Kepgub 339/2026`, `Pergub 17/2024`, dll.) rentan usang saat regulasi berganti dan melemahkan filter anti-halusinasi ONNX Reranker.
4. **Kebocoran konteks lintas topik & rute kalkulator lintas tema (`F-05`, `F-06`)** — pertanyaan mandiri `<= 6` kata terseret ke dokumen sebelumnya (`priorSingleDocId`), dan kalkulator PBB-P2 dapat membajak room tema pajak lain.
5. **Kontradiksi prompt & ketimpangan alat uji (`F-07`, `F-08`)** — instruksi saling bertabrakan di `systemPrefixes` dan hilangnya `references` + `rerank_score` pada jalur evaluasi/replay.

### Pengaman `Essential` yang Aman dan Wajib Dipertahankan
- **Otorisasi & CSRF fail-closed berlapis:** `SecurityMiddleware` + `SessionGuard` + `resolveRoutePolicy` + `validateUserPromptSecurity` (`B`).
- **Isolasi korpus & sumber:** `km-ingestion.service.ts:315` (`WHERE source_format = 'km_zip'`) menjaga `direct_pdf`/`direct_excel` tidak tertimpa `supersedes`; isolasi `Daftar Isi` di `direct-source-ingestion.service.ts:245-254`.
- **Inti aritmetika `decimal.js`:** `CalculatorService.calculatePbb()` (`calculator.service.ts:114-170`) dengan presisi 28 digit & `ROUND_HALF_UP`.
- **Isolasi ruang evaluasi & sanitasi referensi:** `isIsolatedEvaluationRoom()` (`evaluation-trace.util.ts:104-108`), `sanitizeClientReferences()` (`citation.util.ts:416-458`), dan `chatStreamReader.ts` (yang sudah patuh satu terminal efektif & flush EOF).
- **Kunci kepemilikan akun pada riwayat & memori:** `ConversationsService` memakai `FOR SHARE` pada `users` + `FOR UPDATE` pada `account_history_state` (`conversations.service.ts:156-166`).

---

## 2. Peta Alur Pemrosesan Pertanyaan hingga Jawaban

```mermaid
flowchart TD
    U["1. Input Pengguna (page.tsx:872)"] --> CMD{"Perintah lokal /context?\n(chatCommands.ts / chatContext.ts)"}
    CMD -- Ya --> CTX_UI["Tampilkan panel konteks lokal\n(tanpa request backend)"]
    CMD -- Tidak --> GATE["Cek gate frontend:\ncanStartSessionGeneration(max=2),\nroomContext.exhausted, cooldown\n(page.tsx:890-902)"]
    GATE --> API["POST /api/chat/stream\n(history + refs 4 msg terakhir)\n(page.tsx:934-1008)"]
    API --> SEC["2. SecurityMiddleware (security.middleware.ts)\nHeaders, Body <=2MiB, Rate 30/min, Cookie, Origin"]
    SEC --> GUARD["3. SessionGuard (session.guard.ts)\nSession DB, Origin+CSRF, RBAC"]
    GUARD --> CTRL["ChatController.stream (chat.controller.ts:10-20)"]
    CTRL --> PG["4. Prompt Security Guard\nvalidateUserPromptSecurity (chat.service.ts:1595)"]
    PG -- Ditolak --> OUT_SEC["Stream penolakan LLM terisolasi -> done\n(tanpa evaluation_trace)"]
    PG -- Lolos --> FAST["5. fastRoute sosial murni\n(engagement.util.ts:29 / chat.service.ts:1670)"]
    FAST -- Cocok --> OUT_SOC1["streamSocialOrNavigation -> done"]
    FAST -- Tidak --> CALC{"6. Deteksi Kalkulator\ntryExtractAndCalculate / reconstructFollowup\n(chat.service.ts:1704-1752)"}
    CALC -- inputOnly & !asksLegalBasis --> OUT_CALC["Stream narasi kalkulator + validasi angka\n+ remap sitasi insentif -> done"]
    CALC -- INCOMPLETE_CALC_RE --> OUT_CALC_ASK["Stream klarifikasi NJOP -> done"]
    CALC -- Tidak / +LegalBasis --> PRE["7. Pre-check deterministik sebelum Router:\n(a) Personal NOP -> account_handoff (L1987)\n(b) Conversation Recap (L2014)\n(c) Pure Time/Scold (L2037)\n(d) Explicit Doc Count / Catalog Expand (L2079)"]
    PRE -- Cocok --> OUT_PRE["streamSimpleRoute / streamDocumentCatalog -> done"]
    PRE -- Tidak --> RTR["8. Universal Router (L2154-2163)\nFallback: runV1SemanticRouter (L2165-2173)"]
    RTR -- reformat / catalog / handoff / clarify / social / nav --> OUT_RTR["Dispatch rute non-RAG -> done"]
    RTR -- passage_rag / default --> OOS{"9. Out-of-scope Non-Tax?\n(L2438)"}
    OOS -- Ya --> INSUF["12. Insufficient Evidence (hits=0) -> done\n(dengan evaluation_trace jika opt-in)"]
    OOS -- Tidak --> MEM["10. Room Memory (UUID only) + Prior Evidence\nDeepen / Reuse / Hybrid Search (L2445-2663)"]
    MEM --> RET["HybridSearchService.search\nmissing_requested_doc -> Embed -> SQL Hybrid\n-> Rerank + 11 Boost + protectedChunkIds\n-> Focus/Collection/Overview/Neighbors"]
    RET -- hits=0 & !detectedCalc --> INSUF
    RET -- hits>0 --> PROMPT["11. Prompt Assembly (L2754-3131)\nsources + context -> userBody + systemPrefixes\n+ baseRagPrompt + computeDynamicMaxTokens"]
    PROMPT --> LLM["LlmClientService.streamChatCompletion\n+ Opening Legal Verification (L3155-3229)"]
    LLM --> POST["13. Post-processing (L3244-3254)\nvalidateCalculationAnswer -> remapSequentialCitations\n(dedup, LaTeX, alignPasal, fallback [1]) -> redactPersonalNop"]
    POST --> DONE["Event done NDJSON + pg-boss room-memory-summarize"]
    DONE --> FE["14. Frontend Stream Reader (page.tsx:1079-1241)\nTimpa content dgn done.answer, render Markdown/KaTeX,\nSourcePanel.tsx, sync useServerHistory.ts"]
```

### Titik Penghentian & Pengubahan Keputusan Utama
1. **Frontend gate (`page.tsx:879-902`):** menghentikan slash command tak dikenal, `/context`, antrean >2 sesi, konteks penuh, dan cooldown.
2. **Keamanan HTTP & prompt (`security.middleware.ts:122-196`, `session.guard.ts:72-119`, `chat.service.ts:1595-1664`):** memutus 413/429/401/403 atau `security_guard` sebelum router/RAG.
3. **Bypass pre-router (`chat.service.ts:1670-2152`):** `fastRoute`, `detectedCalc`, `INCOMPLETE_CALC_RE`, `isPersonalAccountLookup`, `isConversationRecapQuery`, `isPureTimeOrScold`, `isExplicitDocCountQuery`, `isCatalogExpandFollowup` memutus sebelum Universal Router.
4. **Override pasca-router (`chat.service.ts:2193-2435`):** `reformat_previous` dicek sebelum `tool_route`; `canUseCatalog` dapat mengubah `document_catalog` → `passage_rag`/`social_or_meta`; `isTrulyAmbiguousClarifyQuery` membatalkan `clarify`; `shouldBypassSocialOrMetaForCorpusQuery` membatalkan `social_or_meta`; `isPureNonTaxOffTopic` & `isPurePermissionToAsk` mengalihkan `passage_rag` → `social`.
5. **Bypass pasca-rerank (`hybrid-search.service.ts:2078-2335, 3208-3408`):** `requestedSingleChapter`, `isSingleDocSummary`, `detectInDocumentFocusIntent`, dan `detectDominantOverviewDocument` mengganti daftar chunk standar dengan ekstraksi penuh/stratified.
6. **Penimpaan jawaban akhir (`chat.service.ts:3171-3180, 3244-3254`, `page.tsx:1162`):** `detectLegalConclusionContradiction` mengganti kalimat pembuka; `validateCalculationAnswer` mengganti/menempelkan `detectedCalc.markdown`; `remapSequentialCitations` & `redactPersonalNop` mengubah teks akhir di `done.answer` yang menimpa token stream di UI.

---

## 3. Inventaris Aturan dan Interaksi Antarkomponen (Area A–I)

Total aturan/mekanisme utama yang diinventarisasi: **36 aturan** lintas 9 area (A–I). Jalur yang belum terjangkau secara statis (karena sifat runtime/eksternal): perilaku bobot model GGUF/ONNX nyata, isi korpus PostgreSQL aktual, dan eksekusi pg-boss/PostgreSQL nyata.

| ID | Area | Lokasi (`path:baris`) | Simbol | Pemicu & Pengecualian | Efek & Profil | Klasifikasi | Interaksi / Tes Eksisting |
| :--- | :---: | :--- | :--- | :--- | :--- | :---: | :--- |
| `R-A01` | A | `frontend/src/lib/chatCommands.ts:1-10`, `chatContext.ts:87`, `page.tsx:879-886` | `getLocalChatCommand`, `resolveCommandInput` | Input berawalan `/`; hanya `/context` diizinkan. | Membuka panel konteks lokal tanpa memanggil API (`both`). | `Essential` | `chat-commands.test.cjs` |
| `R-A02` | A | `frontend/src/lib/chatContext.ts:3-11`, `page.tsx:649-650, 895` | `roomContext`, `estimateTextTokens` | Pesan tak gagal + input; `exhausted` jika `>= policy.roomBudget`. | Memblokir kirim baru di client (`both`). | `Conflicting` | Terkait `F-10`; `chat-context.test.cjs` |
| `R-A03` | A | `frontend/src/lib/chatHistoryState.ts:42-53`, `page.tsx:890` | `canStartSessionGeneration` | `maxConcurrent = 2` hardcoded di `page.tsx:890`. | Membatasi 2 sesi paralel di client (`both`), meski `lite` 1 slot. | `Overlapping` | Terkait `F-10`; `chat-history-state.test.cjs` |
| `R-A04` | A | `frontend/src/app/page.tsx:931-944` | `historyForApi` | Semua pesan valid; `references` hanya 4 pesan terakhir. | Mengirim seluruh riwayat room + refs 4 turn terakhir (`both`). | `Essential` | Berbeda dgn `qualityReplay.ts` (`F-08`). |
| `R-A05` | A | `frontend/src/lib/useServerHistory.ts:28-236`, `historyMerge.ts:13-57` | `useServerHistory`, `mergeHistory` | Sync debounced 500ms, 409 rebase 3-way, draft `draft-<uuid>`. | Menjaga integritas riwayat multi-tab; ID `draft-` memutus `room_memories` (`F-09`). | `Essential` / `Conflicting` | `history-sync.test.cjs`, `history-recovery.test.cjs` |
| `R-B01` | B | `backend/src/security/security.middleware.ts:76-199` | `SecurityMiddleware.use` | Semua `/api/*`; batas body 2/9/33 MiB, rate 30/min chat, cookie, Origin. | Pertahanan HTTP lapis-1 fail-closed (`both`). | `Essential` | Berlapis sengaja dgn `SessionGuard`; `security.spec.ts` |
| `R-B02` | B | `backend/src/auth/access-policy.ts:41-103`, `session.guard.ts:69-120` | `resolveRoutePolicy`, `SessionGuard` | Semua route; deny-by-default (`admin` untuk path tak dikenal), Origin+CSRF. | Validasi sesi DB, CSRF, RBAC (`both`). | `Essential` | `local-auth.spec.ts`, `security.spec.ts` |
| `R-B03` | B | `backend/src/security/prompt-security.util.ts:23-62`, `chat.service.ts:1595-1664` | `validateUserPromptSecurity`, `redactPiiForLogs` | `msg.length > 4000` atau 6 pola prompt injection; tidak memeriksa `history`. | Memutus ke penolakan LLM terisolasi (`both`). | `Essential` | `security.spec.ts` (celah: `history` tak dipindai) |
| `R-B04` | B | `backend/src/chat/chat.service.ts:116-119, 1250, 1295, 1867, 3254` | `redactPersonalNop` | Regex 18 digit NOP pada `account_handoff` input & `done.answer`. | Menyensor NOP di `done.answer` (`both`), belum di token stream (`F-14`). | `Essential` / `Overlapping` | `phase3-core.spec.ts` |
| `R-C01` | C | `backend/src/chat/engagement.util.ts:29-75`, `chat.service.ts:1670-1688` | `fastRoute` | Sapaan/terima kasih/konfirmasi murni tanpa `?` & kata pajak. | Bypass router & RAG ke `streamSocialOrNavigation` (`both`). | `Essential` | `phase3-core.spec.ts` |
| `R-C02` | C | `backend/src/chat/chat.service.ts:1987-2152` | Pre-router guards (NOP, recap, time/scold, doc count, catalog expand) | Berjalan sebelum Universal Router; mengecualikan `detectedCalc`/`otherTax`/`preHasSpecificDocRef`. | Menghemat 1 panggilan LLM dan melindungi dari bias router (`both`). | `Essential` / `Overlapping` | Tumpang tindih dgn `tool_route` di Universal Router. |
| `R-C03` | C | `backend/src/config/profile-strategy.ts:240, 297, 409-544`, `chat.service.ts:864-903, 2154-2163` | `runUniversalRouter`, `parseUniversalRouterJson` | Aktif di **kedua** profil bila `!detectedCalc && !otherTax`. | Menghasilkan `discourse_act`, `tool_route`, `clean_query`, `style` (`both`). | `Essential` | `profile-strategy.spec.ts`; tanpa `AbortSignal` (`F-13`). |
| `R-C04` | C | `backend/src/chat/chat.service.ts:810-862, 2165-2173`, `engagement.util.ts:133-148` | `runV1SemanticRouter`, `buildV1RouterSystemPrompt` | Hanya aktif jika `universalDecision === null && !mustGround && !otherTax`. | Fallback router v1; komentar di kode masih mengira dipakai `original` (`F-12`). | `Potentially obsolete` | Tidak ada tes khusus fallback v1. |
| `R-C05` | C | `backend/src/chat/chat.service.ts:185-211, 2534-2548`, `profile-strategy.ts:437-456` | `shouldRejectRouterCleanQuery`, `hasInventedRouterNumber` | Menolak `clean_query` yang membuang anchor hukum atau mengarang angka/kata insentif. | Mencegah drift query oleh router (`both`). | `Essential` | `profile-strategy.spec.ts` |
| `R-C06` | C | `backend/src/chat/chat.service.ts:2193-2386` | Override pasca-router (`reformat`, `canUseCatalog`, `clarify`, `social`, `off-topic`) | Menjaga query substantif dari salah rute `clarify`/`social_or_meta`/`catalog`. | Mengoreksi misroute LLM router (`both`). | `Overlapping` | Sebagian tumpang tindih dengan pre-router `R-C02`. |
| `R-D01` | D | `backend/src/conversations/conversations.service.ts:289-327`, `chat.service.ts:755-774, 3313-3327` | `updateRoomMemory`, `loadRoomMemory` | Hanya memproses `roomId` berformat UUID murni & `accountId` UUID aktif. | Memori tidak pernah tersimpan untuk ID `draft-*`/`session-*` (`F-09`). | `Potentially obsolete` | `account-isolation.spec.ts` |
| `R-D02` | D | `backend/src/chat/chat.service.ts:556-572, 2778-2788` | `shouldAttachRoomMemory` | Aktif pada `followup`/`deepen`/`reuse`/`contextual`; diblokir pada `topic_shift`. | Isolasi memori lintas topik (`both`). | `Essential` | `chat-context-isolation.spec.ts` |
| `R-D03` | D | `backend/src/chat/chat.service.ts:522-550, 2549-2590` | `shouldPrependPriorUserQuery` | Hanya untuk follow-up eliptis/anaforis/pendalaman; panjang `< 95`. | Mencegah polusi query mandiri (`both`). | `Essential` | `chat-context-isolation.spec.ts` |
| `R-D04` | D | `backend/src/chat/chat.service.ts:2599-2627` | `priorSingleDocId` | Aktif jika `priorUniqueDocIds.length === 1` dan salah satu dari 6 syarat termasuk `isShortEllipticalTurn` (`<= 6` kata). | Mengunci dokumen lama meski `discourse_act === 'topic_shift'` (`F-05`). | `Conflicting` | Tidak ada tes untuk `topic_shift` `<= 6` kata. |
| `R-D05` | D | `backend/src/chat/chat.service.ts:776-808, 2455-2480` | `extractPriorEvidenceHits`, `isDeepenFollowup`, `canReuseEvidence` | Mengambil `references` asisten terakhir; `theme_code` di-hardcode `'PBB-P2'` (`L785`). | Mendukung reuse & deepening multi-turn (`both`). | `Over-specific` | Gagal teruji saat replay (`F-08`). |
| `R-E01` | E | `backend/src/retrieval/legal-parser.ts:12-81, 350-528` | `TAX_QUERY_ALIASES`, `passageScore`, `lexicalExpansions` | Mencocokkan istilah pajak lalu menyuntikkan nomor regulasi & nominal spesifik. | Menarik regulasi lama secara hardcoded (`F-03`, `both`). | `Over-specific` | `phase3-core.spec.ts` |
| `R-E02` | E | `backend/src/retrieval/hybrid-search.service.ts:1925-1938` | `missing_requested_doc` | Cek `requestedDocumentLabel` di DB; bila absen, strip filter dokumen & cari alternatif. | Melindungi dari halusinasi regulasi tak tersedia (`both`). | `Essential` | Berinteraksi buruk dgn `R-H01` (`F-02`). |
| `R-E03` | E | `backend/src/retrieval/hybrid-search.service.ts:3027-3201` | ONNX Rerank + 11 adjustment + `protectedChunkIds` | Menambah bobot 11 heuristik (termasuk regulasi/tahun hardcoded) & bypass `rerankMinLogit`. | Meloloskan chunk di bawah `rerankMinLogit` (`F-03`, `F-04`, `both`). | `Conflicting` / `Over-specific` | `profile-strategy.spec.ts` |
| `R-E04` | E | `backend/src/retrieval/section-expansion.util.ts:183-544`, `hybrid-search.service.ts:2066-2335, 3208-3408` | `detectInDocumentFocusIntent`, `selectStratifiedSummaryHits`, `requestedSingleChapter` | Ekspansi bab/sub-bab/koleksi/ringkasan terstratifikasi; `hasSmartTaxPlatformSignal` spesifik JST. | Meningkatkan cakupan dokumen panjang (`both`); ada bias istilah JST (`L113, L250`). | `Essential` / `Over-specific` | `section-expansion.util.ts` -> `section-expansion.spec.ts`, `document-overview-coverage.spec.ts` |
| `R-E05` | E | `backend/src/retrieval/onnx-embedding.service.ts:32-37, 180`, `onnx-reranker.service.ts:31-36, 115` | Cabang `EMBEDDING_SIDECAR_URL` / `RERANKER_SIDECAR_URL` | `aiProfile === 'original'` dan env sidecar diset. | `isReady()` return `true` tetapi eksekusi melempar error/kosong (`F-13`). | `Potentially obsolete` | Tidak ada tes sidecar. |
| `R-E06` | E | `backend/src/retrieval/structured-context.service.ts:68-236`, `chat.service.ts:3155-3229` | `extractVerifiedRelationsFromHits`, `detectLegalConclusionContradiction` | Cek status cabut/ubah dari teks hit + DB; verifikasi 220 char pertama stream. | Hanya cek `relations[0]` & `repealed_full` di kalimat pertama (`F-15`). | `Essential` / `Unverified` | `phase6-structured.spec.ts` |
| `R-F01` | F | `backend/src/config/profile-strategy.ts:103-316`, `document-adaptive-plan.util.ts:67-82` | `LITE_STRATEGY`, `ORIGINAL_STRATEGY`, `computeDynamicMaxTokens` | Penentuan budget token, sampling, prompt per profil. | Ketidakselarasan `roomBudget`, `deepDiveMaxTokens`, `ragTopK` (`F-10`). | `Conflicting` | `profile-strategy.spec.ts`, `document-adaptive-plan.spec.ts` |
| `R-F02` | F | `backend/src/chat/chat.service.ts:621-687, 2830-2858` | `buildLiteGroundingNote` | Profil `lite` + `tanah kosong` (Pergub 17/2024) atau `bebas/pembebasan` (Kepgub 339/2026). | Hardcode 2 regulasi & diinjeksi 2x ke prompt (`F-03`). | `Over-specific` / `Redundant` | `profile-strategy.spec.ts` |
| `R-F03` | F | `backend/src/chat/chat.service.ts:2854-3121` | `systemPrefixes` & `baseRagPrompt` | Menggabungkan hingga >10 blok prefix instruksi secara kondisional. | Konflik antar-instruksi & false-positive regex polar (`F-07`). | `Conflicting` / `Overlapping` | Celah tes interaksi antar-prefix. |
| `R-F04` | F | `backend/src/inference/llm-client.service.ts:26-211`, `inference-queue.service.ts:10-41` | `LlmClientService`, `InferenceQueueService` | Antrean slot `2` (`original`) / `1` (`lite`); SSE parsing `<think>`. | `completeShort` tanpa `AbortSignal`; `<think>` terbelah lintas chunk (`F-13`). | `Essential` / `Conflicting` | Celah tes abort router & split `<think>`. |
| `R-G01` | G | `backend/src/calculator/calculator.service.ts:114-170, 361-529` | `calculatePbb`, `tryExtractAndCalculate`, `mergeCalcFollowup` | Deteksi verb hitung + NJOP atau follow-up kalkulator. | Presisi `decimal.js` terjaga; dipanggil sebelum cek `domain === 'PBB-P2'` (`F-06`). | `Essential` / `Conflicting` | `phase3-core.spec.ts` |
| `R-G02` | G | `backend/src/chat/chat.service.ts:1754-1755, 2790-2791`, `calculator.service.ts:536-577` | `fmtRp`, `validateCalculationAnswer` | Format nominal ke prompt & validasi angka keluaran LLM. | `Number(v)` memutus presisi `decimal.js`; validator hanya cek integer akhir (`F-06`). | `Conflicting` | Celah tes nominal besar/desimal & komponen tengah. |
| `R-H01` | H | `backend/src/chat/citation.util.ts:46-130, 311-385` | `remapSequentialCitations`, `injectGroundedFallbackCitations` | Dedup, normalisasi LaTeX, align pasal, fallback `[1]`, remap berurutan. | Menyuntikkan `[1]` ke penolakan/`missingRequestedDoc` (`F-02`); beda stream vs `done` (`F-14`). | `Essential` / `Conflicting` | `phase3-core.spec.ts` |
| `R-H02` | H | `backend/src/chat/citation.util.ts:268-309` | `alignPasalCitations` | Mencocokkan `Pasal N` berdekatan dengan `[k]` terhadap `hits`. | Tidak mengecek identitas dokumen saat rebind lintas dokumen (`F-11`). | `Conflicting` | Celah tes multi-dokumen dengan Pasal sama. |
| `R-H03` | H | `frontend/src/app/page.tsx:1079-1241`, `chatStreamReader.ts:50-220`, `SourcePanel.tsx:42-199` | Stream loop `page.tsx` vs `readChatNdjsonStream` | Membaca NDJSON `/api/chat/stream`; `page.tsx` tidak memakai `chatStreamReader.ts`. | `page.tsx` memproses `error` setelah `done` & tak flush EOF tanpa `\n` (`F-01`). | `Conflicting` / `Redundant` | `chat-stream-reader.test.cjs` hanya uji `chatStreamReader.ts`, bukan `page.tsx`. |
| `R-I01` | I | `backend/src/chat/evaluation-trace.util.ts:90-350`, `frontend/src/lib/qualityReplay.ts:251-409`, `AdminTestPanel.tsx:130-250`, `retrieval.controller.ts:13-24`, `knowledge.controller.ts:476-635` | `buildEvaluationTrace`, `replayCaseViaActualChat`, `AdminTestPanel`, `RetrievalController`, legacy `evaluate` | Opt-in trace Admin, replay `eval_replay_*`, uji bebas `eval_test_*`, `/api/rag/search`, legacy `EVAL_DATASET`. | Replay multi-turn tanpa `references`, `rerank_score` selalu `null`, `snippet` `undefined`, rute non-RAG tanpa trace (`F-08`). | `Conflicting` / `Unverified` | `evaluation-trace.spec.ts`, `chat-evaluation-stream.spec.ts`, `quality-replay.test.cjs`, `admin-dashboard.test.cjs` |

---

## 4. Perbandingan Profil `lite` vs `original`

| Aspek | Profil `lite` (CPU) | Profil `original` (GPU) | Lokasi Kode & Catatan Audit |
| :--- | :--- | :--- | :--- |
| **Slot LLM & Antrean** | `1` slot (`maxConcurrent = 1`) | `2` slot (`maxConcurrent = 2`) | `inference-queue.service.ts:12`; frontend `page.tsx:890` tetap mengizinkan `2` sesi paralel pada kedua profil (`F-10`). |
| **Konteks per Slot (`slotCtxLimit`)** | `8192` | `12288` | `profile-strategy.ts:210, 267`. |
| **`contextPolicy` (`roomBudget` / `reply` / `source` / `system`)** | `6792` / `1400` / `2600` / `1200` | `9088` / `3200` / `4800` / `1400` | `profile-strategy.ts:203-209, 260-266`. `roomBudget` = `limit - replyReserve`, tidak menyisakan `sourceReserve + systemReserve` (`F-10`). |
| **`ragTopK` (Standar / Deepen)** | `5` (deepen maks `7`) | `8` (deepen maks `12`) | `profile-strategy.ts:211, 268`, `chat.service.ts:2594-2598`. Aturan `rag-ingestion-profile.md:24` menyebut `lite topK = 6` (selisih 1); `RetrievalController` default `6`. |
| **Batas Output (`ragMaxTokens` / `deepDiveMaxTokens`)** | `750` / `1400` | `3200` / `4400` | `profile-strategy.ts:212-213, 269-270`. Pada `original`, `deepDiveMaxTokens (4400)` > `replyReserve (3200)` (`F-10`). |
| **Batas Karakter Ekspansi (`section` / `collection` / `summary`)** | `5.000` / `5.400` (maks 12) / `5.800` (maks 6) | `12.000` / `13.500` (maks 18) / `11.500` (maks 9) | `section-expansion.util.ts:357, 521-522`, `hybrid-search.service.ts:2116, 2301-2312`. |
| **Router (`enableUniversalRouter` / `maxTokens` / `timeoutMs`)** | `true` / `110` / `90.000 ms` | `true` / `180` / `15.000 ms` | `profile-strategy.ts:239-243, 296-300`. Timeout `90s` di `lite` tanpa `AbortSignal` berisiko mengunci 1-satunya slot (`F-13`). |
| **Sampling (`ragTemp` / `repeat` / `freq` / `pres`)** | `0.2` / `1.12` / `0.15` / `0.12` | `0.15` / `1.10` / `0` / `0` | `profile-strategy.ts:219-228, 276-285`. |
| **Grounding Helper & Thinking** | `buildLiteGroundingNote` aktif; `\n/no_think` untuk Qwen3; `disableThinking` + `llmDeepDiveTimeoutMs` hanya saat `focusedDocumentMeta` | `buildLiteGroundingNote` mati; tanpa `/no_think`; thinking sesuai `LLM_THINKING` | `chat.service.ts:1569-1572, 2830-2834, 3150-3152`. Inkonsistensi `disableThinking` saat `wantsDetailedSummary` di `lite` (`F-10`). |
| **Embedding & Reranker** | `multilingual-e5-small` (`384-dim`, prefix `query:`/`passage:`), ONNX INT8 CPU | `BAAI/bge-m3` (`1024-dim`, CLS pooling), `bge-reranker-v2-m3` ONNX INT8 (cabang sidecar belum terimplementasi) | `onnx-embedding.service.ts:32-59, 187-189`, `onnx-reranker.service.ts:31-55` (`F-13`). |

---

## 5. Daftar Temuan Material

> **Catatan Pemisahan Bukti:** Seluruh status `FAIL` / `PASS WITH NOTES` di bawah ini adalah **verifikasi statis terhadap kode sumber**. Dampak empiris terhadap kualitas jawaban aktual, tingkat kesalahan model, atau latensi pada layanan live berstatus **`UNVERIFIED`** hingga diuji pada Tahap 1C / evaluasi terisolasi.

### `F-01` — Stream Reader Chat Utama (`page.tsx`) Memproses `error` Setelah `done` dan Tidak Flush Buffer EOF
- **Area & Profil:** H · `both` (`lite` & `original`)
- **Klasifikasi:** `Conflicting` & `Redundant` (duplikasi logika parser NDJSON di `page.tsx` vs `chatStreamReader.ts`)
- **Status Statis:** `FAIL` · **Severity:** `HIGH` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `frontend/src/app/page.tsx:1079-1194` (sisi chat utama) vs `frontend/src/lib/chatStreamReader.ts:92-95, 178-183` (sisi replay/AdminTestPanel).
  - Input: stream `/api/chat/stream` mengirim event `done` diikuti event `error` (atau event `done` pada baris terakhir tanpa trailing `\n`).
  - Aturan: `page.tsx:1120-1123` langsung `throw new Error(...)` pada `evt.type === "error"` tanpa mengecek `if (completed) continue;`, dan setelah `while (true)` berakhir (`L1081`), sisa `buffer` + `decoder.decode()` tidak pernah di-parse.
  - Efek: pesan yang sudah menerima `done` ditimpa status `failed: true` dan embel-embel `*[Respons belum lengkap...]*` (`L1208-1213`), atau dianggap terhenti sebelum selesai (`L1194`). Bertentangan dengan aturan `frontend-nextjs.md:12`.
- **Akar Masalah (Terverifikasi Statis):** `page.tsx` masih mempertahankan loop reader NDJSON lama alih-alih memakai `readChatNdjsonStream` yang sudah memiliki guard satu terminal efektif dan flush EOF.
- **Tindakan Terkecil Tahap 1B:** Satukan pembacaan stream `page.tsx` ke `readChatNdjsonStream` (atau tambahkan guard `if (completed) continue` + flush `decoder.decode()` & sisa `buffer` di `page.tsx`).
- **Risiko Regresi:** Perubahan urutan callback `thinking`/`token`/`context`/`status` di `page.tsx` dapat memengaruhi RAF batching dan indikator status jika adaptor event tidak dipetakan setara.
- **Skenario 1C:** `S-01`.

### `F-02` — Injeksi Sitasi Pengganti (`injectGroundedFallbackCitations`) Menempelkan `[1]` pada Jawaban Penolakan & `missingRequestedDoc`
- **Area & Profil:** H, E · `both`
- **Klasifikasi:** `Conflicting`
- **Status Statis:** `FAIL` · **Severity:** `HIGH` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - Sisi 1: `backend/src/chat/chat.service.ts:2835-2840, 2860-2866` memerintahkan LLM mengawali kalimat pertama dengan klarifikasi bahwa `missingRequestedDoc` belum tersedia, baru menjelaskan dokumen alternatif di paragraf berikutnya.
  - Sisi 2: `backend/src/chat/citation.util.ts:53-59, 116-127` (`injectGroundedFallbackCitations`) dipanggil oleh `remapSequentialCitations` (`L328-331`) bila jawaban LLM tidak mengandung `[k]`. Guard penolakan di `L54` hanya mencocokkan 3 pembuka kalimat (`tidak ada informasi`, `informasi tersebut belum ditemukan`, `topik ini berada di luar`). Jika redaksi penolakan/klarifikasi berbeda (mis. *"Peraturan X belum tersedia di sistem saat ini"*), `L116-127` memaksa menyuntikkan `[1]` ke baris substantif pertama.
  - Efek: Kalimat penolakan atau klarifikasi ketiadaan dokumen mendapat badge `[1]` yang merujuk pada dokumen alternatif di Panel Sumber.
- **Akar Masalah (Terverifikasi Statis):** Pengecualian penolakan terlalu sempit dan fallback `injectedCount === 0` memaksa injeksi `[1]` tanpa memeriksa apakah baris tersebut adalah kalimat penolakan/klarifikasi ketiadaan dokumen.
- **Tindakan Terkecil Tahap 1B:** Perluas deteksi baris penolakan/klarifikasi ketiadaan dokumen (berbasis pola umum, bukan judul regulasi) agar baris tersebut dilewati, dan jangan memaksa injeksi `[1]` jika seluruh jawaban adalah penolakan tanpa klaim substantif yang cocok.
- **Risiko Regresi:** Jawaban substantif valid dari model kecil yang lupa menulis `[k]` bisa kehilangan sitasi jika deteksi penolakan terlalu agresif (false positive).
- **Skenario 1C:** `S-02`.

### `F-03` — Hardcoding Nomor Regulasi, Pasal, Tahun, dan Nominal Spesifik pada Retrieval & Prompt
- **Area & Profil:** E, F · `both` (dan `buildLiteGroundingNote` khusus `lite`)
- **Klasifikasi:** `Over-specific` & `Redundant`
- **Status Statis:** `FAIL` · **Severity:** `HIGH` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `backend/src/retrieval/legal-parser.ts:36-50` (`TAX_QUERY_ALIASES`): menyuntikkan teks `Kepgub 339 tahun 2026`, `Pergub 16 tahun 2024`, `Pergub 17 tahun 2024`, `Pergub 86 tahun 2020`, `Pergub 115 tahun 2017`, `Rp2.000.000.000`, `Rp650.000.000`, `40%`, `60%` ke `expandTaxQuery` dan `lexicalExpansions`.
  - `backend/src/retrieval/hybrid-search.service.ts:3043-3124`: hardcode penalti/boost untuk `Perda 16/2011`, `Perda 1/2024 Pasal 31-36`, `UU 1/2022 Pasal 38-43`, `Nomor 339 Tahun 2026`, penalti `-3.8` untuk tahun `202[45]`, dan boost tahun `202[3-9]`.
  - `backend/src/chat/chat.service.ts:621-687, 2830-2834, 2855-2858`: `buildLiteGroundingNote` men-hardcode kesimpulan Pergub 17/2024 & batas Rp2M/Rp650jt Kepgub 339/2026 lalu menyisipkannya **dua kali** (di `userBody` dan `systemPrefixes`).
  - `backend/src/chat/chat.service.ts:2591-2593`: menempelkan string `Pergub 17 tahun 2024 persentase NJOP 40% hunian 60% selain hunian tanah kosong` ke `retrievalQuery` saat `detectedCalc && asksLegalBasisWithCalc`.
  - Efek: Melanggar larangan hardcoding nomor regulasi (`AGENTS.md`, `rag-ingestion-profile.md:11`). Ketika regulasi baru terbit (mis. 2027) atau pengguna menanyakan tahun historis/pajak lain, retrieval dan prompt tetap bias ke nomor/angka lama.
- **Akar Masalah (Terverifikasi Statis):** Tambalan kasus-per-kasus (*point patches*) untuk mengatasi kelemahan recall/reasoning model kecil `1.7B` menumpuk di 3 lapisan berbeda.
- **Tindakan Terkecil Tahap 1B:** Ganti hardcode nomor regulasi/tahun dengan sinyal umum berbasis metadata DB (`legal_status`, tahun dokumen relatif terhadap `MAX(year)` di domain) dan terminologi konsep pajak generik; hapus duplikasi injeksi `buildLiteGroundingNote` dan evaluasi penonaktifannya secara terkontrol di 1C.
- **Risiko Regresi:** Penurunan recall sementara pada kueri singkat/slang di `lite` jika ekspansi konsep generik belum sebanding dengan sinyal kata kunci sebelumnya.
- **Skenario 1C:** `S-03`.

### `F-04` — 10 Adjustment Heuristik di Reranker Melewati Filter Anti-Halusinasi `rerankMinLogit` Tanpa Batas Bawah
- **Area & Profil:** E · `both`
- **Klasifikasi:** `Conflicting` (menimpa gerbang filter ONNX Reranker)
- **Status Statis:** `FAIL` · **Severity:** `HIGH` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - Sisi 1: `backend/src/config/profile-strategy.ts:237, 294` menetapkan `rerankMinLogit: -5.0` sebagai ambang batas relevansi ONNX Reranker.
  - Sisi 2: `backend/src/retrieval/hybrid-search.service.ts:3155-3169` menambahkan chunk ke `protectedChunkIds` bila salah satu dari 10 adjustment heuristik `> 0` (tanpa batas bawah `logit`, berbeda dari `titleTopicAdjust` yang mensyaratkan `logit >= rw.rerankMinLogit - 1.5`). Kemudian `L3196` meloloskan seluruh `protectedChunkIds` tanpa mengecek `rerank_logit`.
  - Efek: Chunk yang sangat tidak relevan menurut cross-encoder (mis. `logit = -9.5`) tetap lolos ke konteks LLM hanya karena mengandung kata kunci regex seperti `kelebihan pembayaran` atau `wajib merahasiakan`.
- **Akar Masalah (Terverifikasi Statis):** Perlindungan chunk berbasis kata kunci tidak memiliki *floor* skor cross-encoder.
- **Tindakan Terkecil Tahap 1B:** Terapkan batas bawah logit terkalibrasi (mis. `logit >= rw.rerankMinLogit - margin`) untuk seluruh `protectedChunkIds` berbasis heuristik (kecuali kecocokan eksplisit `pasal_boost` pada dokumen yang diminta).
- **Risiko Regresi:** Chunk relevan dengan OCR buruk yang mendapat logit rendah bisa tersaring keluar bila margin terlalu ketat.
- **Skenario 1C:** `S-04`.

### `F-05` — `priorSingleDocId` Mengunci Dokumen Lama Saat `topic_shift` pada Pertanyaan Singkat `<= 6` Kata
- **Area & Profil:** D, E · `both`
- **Klasifikasi:** `Conflicting`
- **Status Statis:** `FAIL` · **Severity:** `HIGH` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - Sisi 1: `backend/src/chat/chat.service.ts:556-572` (`shouldAttachRoomMemory`) secara eksplisit memblokir memori saat `discourseAct === 'topic_shift'`, dan `shouldPrependPriorUserQuery` (`L522-550`) membatasi prepend hanya pada follow-up eliptis.
  - Sisi 2: `backend/src/chat/chat.service.ts:2604-2621` menetapkan `isShortEllipticalTurn = query.split(/\s+/).length <= 6 && !hasRequestedDocument(query)` lalu memasukkan `isShortEllipticalTurn` ke syarat `priorSingleDocId` **tanpa memeriksa `universalDecision?.discourse_act === 'topic_shift' || 'new_query'`** dan tanpa mengecek apakah pertanyaan memiliki subjek mandiri.
  - Efek: Setelah giliran 1 membahas 1 dokumen (mis. Roadmap JST), jika giliran 2 bertanya mandiri `<= 6` kata (mis. *"Berapa tarif PBB-P2 DKI Jakarta?"* — 5 kata), `priorSingleDocId` tetap diteruskan ke `hybridSearchService.search` (`L2626`) dan dapat menarik ringkasan/bab dari dokumen lama (`hybrid-search.service.ts:2053-2055, 2076, 2201`).
- **Akar Masalah (Terverifikasi Statis):** Definisi `isShortEllipticalTurn` hanya memakai panjang kata `<= 6` tanpa sinyal diskursus atau anafora.
- **Tindakan Terkecil Tahap 1B:** Batalkan `priorSingleDocId` saat `universalDecision?.discourse_act === 'topic_shift'` atau `introducesNewTaxTopic`, dan syaratkan sinyal anaforis/kontekstual (bukan semata jumlah kata `<= 6`).
- **Risiko Regresi:** Follow-up sangat singkat tanpa kata tunjuk (mis. *"bab 2?"* atau *"syaratnya?"*) perlu tetap tertangkap lewat `hasExplicitSingleChapter`, `discourse_act === 'followup'`, atau sinyal anafora.
- **Skenario 1C:** `S-05`.

### `F-06` — Kalkulator PBB-P2 Aktif Lintas Domain Pajak, Konversi `Number(v)` di Prompt, dan Validasi Angka Parsial
- **Area & Profil:** G, C · `both`
- **Klasifikasi:** `Conflicting` & `Over-specific`
- **Status Statis:** `FAIL` · **Severity:** `HIGH` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `backend/src/chat/chat.service.ts:1704` (`tryExtractAndCalculate`) dan `L1907-1931` (`INCOMPLETE_CALC_RE`) dieksekusi **sebelum** cek `domain === 'PBB-P2'` maupun `explicitOtherTax` (L1982). Di room `BPHTB`/`PBJT`, *"hitung pajak rumah NJOP 1 miliar"* langsung dihitung sebagai PBB-P2.
  - `backend/src/chat/chat.service.ts:1754-1755, 2790-2791` memformat nominal dengan `Number(v).toLocaleString(...)` alih-alih `formatRupiah` berbasis `Decimal` (`calculator.service.ts:105-110`), melanggar aturan presisi `decimal.js` sebelum pembulatan (`backend-nestjs.md:15-16`).
  - `backend/src/calculator/calculator.service.ts:536-577` (`validateCalculationAnswer`) hanya mengecek digit integer `pokok`/`total` akhir; kesalahan LLM pada `NJOPKP`, `Dasar Pengenaan`, `Denda`, atau angka sen di belakang koma tetap lolos `true`.
- **Akar Masalah (Terverifikasi Statis):** Guard domain belum dipasang pada pintu kalkulator PBB-P2, helper pemformatan diduplikasi memakai `Number`, dan validator keluaran belum memverifikasi seluruh komponen wajib.
- **Tindakan Terkecil Tahap 1B:** Batasi auto-kalkulator PBB-P2 pada `domain === 'PBB-P2'` (atau eksplisit menyebut PBB), gunakan formatter berbasis `Decimal` dari `calculator.service.ts`, dan perluas `validateCalculationAnswer` untuk memverifikasi komponen kunci (`njop_total`, `dasar_pengenaan`, `pokok`, `denda`, `total`).
- **Risiko Regresi:** Validasi komponen yang terlalu ketat bisa memicu fallback ke template markdown kaku jika LLM memformat angka dengan singkatan (mis. `Rp 1 miliar` alih-alih `Rp 1.000.000.000`).
- **Skenario 1C:** `S-06`.

### `F-07` — Kontradiksi, False Positive, dan Duplikasi Instruksi pada `systemPrefixes` & `baseRagPrompt`
- **Area & Profil:** F · `both`
- **Klasifikasi:** `Conflicting` & `Overlapping`
- **Status Statis:** `FAIL` · **Severity:** `HIGH` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - **Konflik pembuka:** `chat.service.ts:2991-2994` (`noRepeatPreambleNote`: *"DILARANG menulis paragraf perkenalan judul panjang atau ringkasan tujuan umum"*) digabungkan di atas `ORIGINAL_OVERVIEW_SYSTEM_PROMPT` (`profile-strategy.ts:155`: *"Awali langsung dengan identitas resmi dokumen dan gambaran umum tujuannya"*).
  - **False positive regex polar:** `chat.service.ts:2894-2902` (`asksPolarPermissionOrProhibition`) memicu instruksi paksa *"Tidak. Data tidak boleh dibagikan secara bebas kepada siapa saja"* pada setiap query yang memuat kata `bolehkah`, `wajibkah`, atau `dilarang` — tanpa memeriksa apakah topiknya terkait kerahasiaan data (berbeda dari `hybrid-search.service.ts:3093-3096` yang mensyaratkan kata `data|informasi|peta|geospasial|rahasia`).
  - **Konflik panjang jawaban:** `asksSimpleEverydayLanguage` (`L2912-2920`, maks 300–550 karakter) dapat aktif bersamaan dengan `focusedDocumentMeta`/`deepeningMeta` (instruksi rinci lengkap) dan tumpang tindih dengan `universalDecision.style === 'layman'` (`L3083-3087`).
  - **Duplikasi blok:** `missingRequestedDoc` ditulis di `userBody` (`L2835-2840`) DAN `systemPrefixes` (`L2860-2866`); `liteGroundingNote` ditulis di `userBody` (`L2833`) DAN `systemPrefixes` (`L2857`).
- **Akar Masalah (Terverifikasi Statis):** Penambahan blok prefix kondisional secara ad-hoc tanpa resolusi prioritas dan tanpa pagar eksklusivitas antar-mode.
- **Tindakan Terkecil Tahap 1B:** Perketat guard `asksPolarPermissionOrProhibition` agar hanya aktif untuk konteks kerahasiaan/berbagi data (atau ganti menjadi aturan polar generik tanpa kalimat hardcoded), buat prioritas eksklusif antara gaya ringkas vs deep-dive, dan hilangkan duplikasi blok yang identik.
- **Risiko Regresi:** Mengurangi pengulangan instruksi pada model `1.7B` (`lite`) bisa sedikit menurunkan kepatuhan format jika penempatan satu-satunya tidak berada di posisi prioritas tinggi.
- **Skenario 1C:** `S-07`.

### `F-08` — Kesenjangan Keterwakilan Replay Multi-Turn & Field Hilang pada `evaluation_trace`
- **Area & Profil:** I · `both`
- **Klasifikasi:** `Conflicting` (alat evaluasi tidak merepresentasikan jalur chat aktual)
- **Status Statis:** `FAIL` · **Severity:** `HIGH` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `frontend/src/lib/qualityReplay.ts:270-274`: `historyPayload` hanya mengirim `{ id, role, content }` tanpa `references` (berbeda dari `page.tsx:938-943` yang mengirim `references` 4 pesan terakhir). Akibatnya pada replay multi-turn, `extractPriorEvidenceHits(req.history)` (`chat.service.ts:776`) selalu `[]` sehingga `isDeepenFollowup`, `canReuseEvidence`, dan `priorSingleDocId` tidak terpicu.
  - `backend/src/chat/evaluation-trace.util.ts:158-163`: membaca `scoresObj?.rerank`, padahal `SearchHit.scores` (`hybrid-search.service.ts:112`) memakai `rerank_logit` → `rerank_score` selalu `null`.
  - `backend/src/chat/evaluation-trace.util.ts:264-267`: membaca `anyRef.snippet`, padahal `AnswerReference` (`citation.util.ts:15-16`) memakai `excerpt`/`text` → `final_citations[].snippet` selalu `undefined`.
  - `backend/src/chat/evaluation-trace.util.ts:278-283`: `markerMapping` mencocokkan `document_id + page` tanpa `chunk_id`/`legal_path`, sehingga dua pasal di halaman sama terpetakan ke `prompt_marker` pertama.
  - `backend/src/chat/chat.service.ts:2711, 3258`: `evaluation_trace` hanya dilampirkan pada rute `insufficient_evidence` dan `passage_rag`/`calculator+rag`, tidak pada `calculator` murni, `document_catalog`, `social`, `account_handoff`, `clarify`, `reformat_previous`, `conversation_recap`, atau `security_guard`.
  - *Beda tujuan yang disengaja (bukan cacat):* `AdminTestPanel` (`Uji Retrieval` → `POST /api/rag/search`, `top_k = 6`) memang mengisolasi pencarian tanpa router/LLM; `Uji Live LLM` (`history: []`) memang untuk uji single-turn bersih; legacy `POST /api/rag/evaluate` (`knowledge.controller.ts:476-635`) sudah dilepas dari frontend dan tidak representatif untuk chat aktual (memakai `completeShort` + skor keyword heuristik).
- **Akar Masalah (Terverifikasi Statis):** Ketidaksesuaian nama properti antara `SearchHit`/`AnswerReference` dengan `evaluation-trace.util.ts`, serta `selected_context` di Quality Lab belum membawa `references` saat replay.
- **Tindakan Terkecil Tahap 1B:** Perbaiki pembacaan `rerank_logit`, `excerpt`/`text`, dan matching `chunk_id`/`legal_path` di `evaluation-trace.util.ts`; sertakan `references` tersanitasi pada `historyPayload` replay multi-turn; lampirkan `evaluation_trace` minimal (rute & metadata) pada rute non-RAG bila `evaluationCaptureAllowed`.
- **Risiko Regresi:** Ukuran payload replay/trace meningkat sedikit bila `references` disertakan (tetap terlindungi oleh batas 128 KiB di `evaluation-trace.util.ts:8`).
- **Skenario 1C:** `S-08`.

### `F-09` — Jalur `room_memories` Tidak Aktif untuk Room Ber-Prefix (`draft-*`, `session-*`) & Menimpa Ringkasan 1 Giliran
- **Area & Profil:** D · `both`
- **Klasifikasi:** `Potentially obsolete` / `Conflicting`
- **Status Statis:** `FAIL` · **Severity:** `MEDIUM` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `frontend/src/lib/useServerHistory.ts:144` membuat room baru ber-ID `draft-${crypto.randomUUID()}`; `backend/src/conversations/conversations.service.ts:250` (`continueRoom`) membuat ID `session-${Date.now()}`.
  - Namun `chat.service.ts:758` (`loadRoomMemory`) dan `conversations.service.ts:296` (`updateRoomMemory`) langsung `return` bila `roomId` bukan UUID murni.
  - Sementara `chat.service.ts:3313-3327` tetap mengantrekan job pg-boss `room-memory-summarize` untuk setiap `req.room_id` non-evaluation, yang akhirnya dibuang diam-diam oleh worker. Selain itu, `conversations.service.ts:305` menimpa `summary_text` hanya dengan 1 giliran terakhir (`Tanya: ... | Jawab: ...`).
- **Akar Masalah (Terverifikasi Statis):** Kontrak format ID room antara frontend/history state (`draft-*`, `session-*`) dan skema `conversations.id` (UUID) tidak selaras.
- **Tindakan Terkecil Tahap 1B:** Putuskan secara eksplisit apakah `room_memories` akan diselaraskan format ID-nya (atau hanya enqueue job bila `isValidUuid(req.room_id)` agar tidak membuang job pg-boss sia-sia).
- **Risiko Regresi:** Mengubah format ID room di frontend dapat memengaruhi tautan `/chat?room=...` dan riwayat lama yang sudah tersimpan di `account_history_state`.
- **Skenario 1C:** `S-09`.

### `F-10` — Ketidakselarasan Anggaran Konteks, `deepDiveMaxTokens`, `ragTopK`, Slot `lite`, dan `disableThinking`
- **Area & Profil:** F, A · `lite` dan `original`
- **Klasifikasi:** `Conflicting`
- **Status Statis:** `PASS WITH NOTES` · **Severity:** `MEDIUM` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `backend/src/config/profile-strategy.ts:203-209, 260-266`: `roomBudget` (`6792` lite, `9088` original) dihitung dari `limit - replyReserve`, padahal `systemReserve + sourceReserve` (`3800` lite, `6200` original) tidak dikurangi — frontend `roomContext` (`chatContext.ts:7-11`) baru memblokir saat estimasi room hampir memenuhi seluruh `slotCtxLimit`.
  - `profile-strategy.ts:263, 270`: pada `original`, `deepDiveMaxTokens (4400)` > `replyReserve (3200)`.
  - `profile-strategy.ts:211`: `LITE_STRATEGY.budget.ragTopK = 5`, berbeda dari aturan `rag-ingestion-profile.md:24` (`topK = 6`).
  - `frontend/src/app/page.tsx:890`: `canStartSessionGeneration(..., 2)` mengizinkan 2 chat paralel bahkan pada profil `lite` yang hanya memiliki `1` slot (`inference-queue.service.ts:12`).
  - `backend/src/chat/chat.service.ts:3125, 3150-3152`: pada `lite`, `effectiveMaxTokens` dinaikkan untuk `focusedDocumentMeta || wantsDetailedSummary`, tetapi `disableThinking: true` dan `timeoutMs: cfg.llmDeepDiveTimeoutMs` hanya aktif untuk `focusedDocumentMeta`.
- **Akar Masalah (Terverifikasi Statis):** Konstanta budget diperbarui terpisah di beberapa tempat tanpa satu rumus konsisten.
- **Tindakan Terkecil Tahap 1B:** Selaraskan rumus `contextPolicy`, samakan syarat `disableThinking`/`llmDeepDiveTimeoutMs` pada `lite` untuk `focusedDocumentMeta || wantsDetailedSummary || deepeningMeta`, dan klarifikasi nilai resmi `lite.ragTopK` (`5` vs `6`).
- **Risiko Regresi:** Menurunkan `roomBudget` secara drastis akan membuat percakapan lebih cepat meminta "Lanjutkan di chat baru".
- **Skenario 1C:** `S-10`.

### `F-11` — `alignPasalCitations` Tidak Memverifikasi Identitas Dokumen Saat Rebind Lintas Regulasi
- **Area & Profil:** H · `both`
- **Klasifikasi:** `Conflicting`
- **Status Statis:** `PASS WITH NOTES` · **Severity:** `MEDIUM` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `backend/src/chat/citation.util.ts:268-309`: `findBestHitIndexForPasal(pasalNum)` mencari `hits.findIndex` pertama yang memuat `Pasal N` tanpa mengecek nama/nomor regulasi di sekitar klausa.
  - Efek: Pada jawaban perbandingan dua regulasi yang sama-sama memiliki `Pasal 3`, jika indeks `[k]` dari LLM meleset, `alignPasalCitations` dapat mengikatkan sitasi regulasi B ke `hits[0]` (regulasi A).
- **Akar Masalah (Terverifikasi Statis):** Pencocokan hanya menggunakan nomor `Pasal` sebagai kunci tunggal.
- **Tindakan Terkecil Tahap 1B:** Jika klausa sekitar menyebut identitas regulasi tertentu, batasi pencarian `findBestHitIndexForPasal` pada `hits` yang cocok dokumennya; jika ambigu di lebih dari 1 dokumen, pertahankan atau hapus marker alih-alih salah ikat.
- **Risiko Regresi:** Berpotensi melewatkan perbaikan indeks pada jawaban 1 dokumen jika pengecekan dokumen terlalu ketat.
- **Skenario 1C:** `S-11`.

### `F-12` — Hardcoding Tema `"PBB-P2"` pada Prompt Sosial/Katalog/Prior Evidence & Fallback `runV1SemanticRouter` Semi-Usang
- **Area & Profil:** C, F, D · `both`
- **Klasifikasi:** `Over-specific` & `Potentially obsolete`
- **Status Statis:** `PASS WITH NOTES` · **Severity:** `MEDIUM` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `profile-strategy.ts:104-106` (`SHARED_SOCIAL_BASE`), `L182` (`LITE_CATALOG_SYSTEM_PROMPT`), `chat.service.ts:1428, 1439-1442` (`streamSocialOrNavigation`), dan `chat.service.ts:785` (`extractPriorEvidenceHits`) men-hardcode `"PBB-P2"` meski aplikasi mendukung 5 tema (`PBB-P2`, `PBJT`, `BPHTB`, `REKLAME`, `PAT`).
  - `chat.service.ts:2154-2173`: `enableUniversalRouter` bernilai `true` di kedua profil, menjadikan `runV1SemanticRouter` hanya fallback bila `runUniversalRouter` return `null`. Sementara `UniversalRouterDecision` tidak memiliki `tool_route: 'navigate'`, sehingga deteksi lintas pajak bergantung sepenuhnya pada regex `explicitOtherTax` (`engagement.util.ts:78-83`), yang mengembalikan `null` bila pengguna menyebut >= 2 pajak berbeda sekaligus.
- **Akar Masalah (Terverifikasi Statis):** Sisa migrasi dari fokus awal PBB-P2 dan transisi router v1 → Universal Router.
- **Tindakan Terkecil Tahap 1B:** Parametrisasi nama tema aktif (`TAX_THEME_NAMES[domain]`) pada prompt sosial/katalog dan `extractPriorEvidenceHits`; dokumentasikan atau rapikan peran fallback `runV1SemanticRouter`.
- **Risiko Regresi:** Perubahan kalimat prompt sosial dapat memengaruhi gaya sapaan singkat jika tidak diuji pada tema `PBB-P2` maupun tema lain.
- **Skenario 1C:** `S-12`.

### `F-13` — `completeShort` Tanpa `AbortSignal`, Split `<think>` Lintas Chunk SSE, dan Cabang Sidecar ONNX Tidak Lengkap
- **Area & Profil:** F, E · `lite` (timeout 90s) & `original` (sidecar env)
- **Klasifikasi:** `Conflicting` & `Potentially obsolete`
- **Status Statis:** `PASS WITH NOTES` · **Severity:** `MEDIUM` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `backend/src/inference/llm-client.service.ts:26-66`: `completeShort` tidak menerima `AbortSignal` dari `streamChat`; jika klien memutus koneksi saat router berjalan (hingga `90_000 ms` di `lite`), slot `InferenceQueueService` tetap terkunci sampai timeout.
  - `backend/src/inference/llm-client.service.ts:176-186`: deteksi `<think>`/`</think>` hanya memeriksa substring dalam 1 chunk SSE tunggal; tag yang terbelah lintas chunk akan lolos sebagai token jawaban.
  - `backend/src/retrieval/onnx-embedding.service.ts:32-37, 99-105, 180` dan `onnx-reranker.service.ts:31-36, 93-99, 115`: bila `EMBEDDING_SIDECAR_URL`/`RERANKER_SIDECAR_URL` diset pada `original`, `isReady()` return `true` namun `embedBatch()` melempar error dan `rerank()` mengembalikan `Map` kosong.
- **Akar Masalah (Terverifikasi Statis):** Implementasi parser/cancel tidak seragam dan fitur sidecar GPU lama hanya tersisa di `onModuleInit`/`isReady`.
- **Tindakan Terkecil Tahap 1B:** Teruskan `abortController.signal` ke `completeShort`; tambahkan buffer kecil untuk batas tag `<think>`/`</think>` di `streamChatCompletion`; hapus atau lengkapi cabang env sidecar ONNX agar tidak fail-open/silent-fail.
- **Risiko Regresi:** Buffer `<think>` yang salah batas dapat menahan 6–8 karakter terakhir di akhir stream jika tidak di-flush saat EOF.
- **Skenario 1C:** `S-13`.

### `F-14` — Divergensi Token Stream vs `done.answer` & Potensi Kebocoran NOP Sementara Sebelum `done`
- **Area & Profil:** H, B · `both`
- **Klasifikasi:** `Overlapping` / `Conflicting`
- **Status Statis:** `PASS WITH NOTES` · **Severity:** `MEDIUM` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `backend/src/chat/chat.service.ts:1281, 1847, 3236` langsung mengirim token mentah ke stream, sedangkan `redactPersonalNop` baru dipanggil sebelum event `done` (`L1295, 1867, 3254`).
  - Pada `security_guard` (`L1636-1639`) dan `calculator` (`L1851-1855`), jika stream gagal di tengah jalan, blok `catch` mengirim teks fallback ke stream di atas token parsial; lalu `page.tsx:1162` menimpa seluruh tampilan dengan `evt.answer`.
  - Efek: NOP yang sempat terucap oleh model dapat tampil sementara selama streaming sebelum hilang di `done`, dan pengguna dapat melihat teks meloncat/berubah drastis saat `done` tiba.
- **Akar Masalah (Terverifikasi Statis):** Sanitasi/validasi dijalankan sepenuhnya pasca-stream tanpa pengamanan pada jendela stream.
- **Tindakan Terkecil Tahap 1B:** Pastikan prompt `account_handoff` tetap tidak menerima NOP mentah (sudah disensor di `L1250`), sensor juga NOP pada `query` sebelum masuk prompt RAG (`L2852`), dan hindari mengirim token fallback menumpuk di `catch` bila `rawAnswer` sudah berisi token.
- **Risiko Regresi:** Menyensor NOP pada `query` sebelum retrieval dapat mengubah teks jika angka 18 digit kebetulan bukan NOP (pola `PERSONAL_NOP_RE` sangat spesifik dengan pemisah titik/tanda hubung `XX.XX.XXX.XXX.XXX-XXXX.X`).
- **Skenario 1C:** `S-14`.

### `F-15` — Guard Kontradiksi Status Hukum Hanya Memeriksa `relations[0]` dan `repealed_full` pada 220 Karakter Pertama
- **Area & Profil:** E, H · `both`
- **Klasifikasi:** `Unverified` / `Over-specific` (cakupan parsial)
- **Status Statis:** `PASS WITH NOTES` · **Severity:** `LOW` · **Dampak Empiris Runtime:** `UNVERIFIED`
- **Bukti Alur:**
  - `backend/src/retrieval/structured-context.service.ts:207-236` (`detectLegalConclusionContradiction`) hanya mengecek `relations[0]` dan hanya aksi `repealed_full`, serta `chat.service.ts:3207-3214` hanya menyangga hingga akhir kalimat pertama / 220 karakter.
  - Efek: Kontradiksi pada regulasi kedua (dalam pertanyaan perbandingan) atau pada `repealed_partial`/`transitional_conditional` tidak terdeteksi.
- **Akar Masalah (Terverifikasi Statis):** Pengaman pembuka dirancang minimal untuk menghindari latensi TTFT berlebih.
- **Tindakan Terkecil Tahap 1B:** Iterasi seluruh `verifiedRelations` yang cocok targetnya pada `detectLegalConclusionContradiction` tanpa memperbesar jendela buffer TTFT.
- **Risiko Regresi:** False positive penggantian pembuka jika kalimat pembuka membahas dua regulasi dengan status berbeda.
- **Skenario 1C:** `S-15`.

---

## 6. Klasifikasi Sumber Masalah & Rekomendasi Konsolidasi Tahap 1B

### Pemisahan Sumber Masalah & Kesiapan Perencanaan
- **Siap direncanakan langsung di Tahap 1B (cacat deterministik pada kode aplikasi, tanpa menunggu reproduksi korpus):** `F-01`, `F-02`, `F-04` (penambahan *floor* `rerank_logit` yang aman pada `protectedChunkIds`), `F-05`, `F-06`, `F-07`, `F-08`, `F-10`, `F-11`, `F-12`, `F-13`, `F-14`, `F-15`.
- **Memerlukan reproduksi runtime / keputusan desain sebelum eksekusi penuh:**
  - `F-03` (**kode + ketergantungan korpus/model**): penghapusan hardcode nomor regulasi (`TAX_QUERY_ALIASES`, boost reranker, `buildLiteGroundingNote`) memerlukan reproduksi dan uji regresi terhadap korpus aktual di kedua profil (`lite` & `original`) agar recall model `1.7B` tidak turun.
  - `F-09` (**keputusan desain arsitektur**): penyelarasan format ID room `room_memories` vs ID ber-prefix `draft-*`/`session-*` memerlukan keputusan Planner/Pengguna agar tidak memutus riwayat tersimpan.
- **Model AI / Runtime / Kualitas Jawaban Aktual:** **`UNVERIFIED`** (tidak disimpulkan dari audit statis; baru dapat diukur setelah konsolidasi 1B dan pengujian 1C / baseline 13F).

### Urutan Paket Perubahan Tahap 1B (Dapat Diuji Terpisah)

Pengurutan di bawah ini disusun berdasarkan **dampak, jangkauan, kekuatan bukti statis, dan dependensi antarpaket**:

| Urutan | Paket 1B | Temuan Terkait | Kesiapan | Fokus Perubahan & Rasional Urutan | Dependensi |
| :---: | :--- | :--- | :---: | :--- | :--- |
| **1** | **Paket 1B-1: Stabilitas Stream & Alat Ukur** | `F-01` (`HIGH`), `F-08` (`HIGH`), `F-13` (`MEDIUM`) | Siap direncanakan | Satukan stream reader `page.tsx` dengan `chatStreamReader.ts`; perbaiki `evaluation-trace.util.ts` (`rerank_logit`, `excerpt`, `chunk_id`) & `references` pada `qualityReplay.ts`; teruskan `AbortSignal` ke `completeShort`, perbaiki split `<think>` & cabang sidecar ONNX. **Rasional:** jangkauan lintas seluruh sesi & menjadi prasyarat alat ukur agar pengujian 1C seluruh paket berikutnya valid. | Tidak ada (pondasi verifikasi 1C). |
| **2** | **Paket 1B-2: Integritas Sitasi, Privasi & Kalkulator** | `F-02` (`HIGH`), `F-06` (`HIGH`), `F-11` (`MEDIUM`), `F-14` (`MEDIUM`) | Siap direncanakan | Perketat `injectGroundedFallbackCitations` terhadap penolakan/`missingRequestedDoc`; verifikasi dokumen di `alignPasalCitations`; batasi kalkulator PBB-P2 ke domain `PBB-P2`, pakai formatter `Decimal`, perluas `validateCalculationAnswer`; sensor NOP di input RAG & rapikan fallback stream error. **Rasional:** dampak tertinggi pada ketepatan angka, sitasi, dan privasi yang langsung terlihat pengguna dengan bukti statis deterministik penuh. | Bergantung pada alat ukur Paket `1B-1`. |
| **3** | **Paket 1B-3: Floor Reranker, Isolasi Konteks & Konsolidasi Prompt** | `F-04` (`HIGH`), `F-05` (`HIGH`), `F-07` (`HIGH`), `F-10` (`MEDIUM`), `F-12` (`MEDIUM`), `F-15` (`LOW`) | Siap direncanakan | Tambahkan *floor* `rerank_logit` pada `protectedChunkIds` (`F-04`); blokir `priorSingleDocId` pada `topic_shift`/`new_query` (`F-05`); hilangkan kontradiksi/duplikasi `systemPrefixes` vs `baseRagPrompt` & perketat `asksPolarPermissionOrProhibition` (`F-07`); selaraskan budget `lite`/`original`, tema aktif, dan guard pembuka (`F-10`, `F-12`, `F-15`). **Rasional:** menuntaskan seluruh 3 temuan `HIGH` deterministik tersisa yang saling berinteraksi di orkestrasi retrieval-konteks-prompt sebelum menyentuh hardcode regulasi. | Bergantung pada Paket `1B-1`. |
| **4** | **Paket 1B-4: Pembersihan Hardcode Regulasi Retrieval & Prompt** | `F-03` (`HIGH`) | Butuh reproduksi runtime | Gantikan hardcode nomor regulasi/tahun/nominal di `legal-parser.ts`, `hybrid-search.service.ts`, dan `chat.service.ts` (`buildLiteGroundingNote`) dengan sinyal generik berbasis metadata DB. **Rasional:** meski berseverity `HIGH`, diletakkan setelah `1B-1`–`1B-3` karena membutuhkan alat ukur `1B-1`, floor reranker `1B-3`, dan reproduksi/uji regresi terhadap korpus nyata di kedua profil sebelum dilepas. | Bergantung pada `1B-1`, `1B-3`, dan uji reproduksi korpus. |
| **5** | **Paket 1B-5: Penyelarasan Desain `room_memories`** | `F-09` (`MEDIUM`) | Butuh keputusan desain | Putuskan apakah `room_memories` diselaraskan ke format ID room aktif atau enqueue pg-boss dibatasi hanya untuk UUID valid. **Rasional:** dampak lebih rendah (tidak memblokir percakapan atau merusak sitasi/angka) dan bergantung pada keputusan arsitektur riwayat tanpa migrasi destruktif. | Keputusan Planner/Pengguna. |

---

## 7. Pasangan Skenario Pengujian Regresi untuk Tahap 1C

Semua skenario di bawah ini bersifat **sintetis** (tidak dijalankan pada Tahap 1A; status empiris: **`UNVERIFIED`**). Setiap temuan material memiliki minimal 1 skenario **Pemicu (P)** dan 1 skenario **Kontrol (K)** untuk menjaga kemampuan lain.

| ID | Temuan | Profil | Skenario Pemicu (P) vs Kontrol (K) | Prasyarat & Jalur / Keluaran Terukur | Variasi Generalisasi & Tes Lama |
| :--- | :---: | :---: | :--- | :--- | :--- |
| `S-01` | `F-01` | `both` | **P:** Stream mengirim `done` lalu `error`, atau `done` tanpa `\n` akhir.<br>**K:** Stream mengirim `error` sebelum `done` (koneksi putus). | **P:** `page.tsx` tetap menampilkan `done.answer`, `failed === false`, mengabaikan `error` pasca-`done`.<br>**K:** `failed === true` & pesan error tampil. | UTF-8 multi-byte terbelah di batas chunk. Tes lama: `chat-stream-reader.test.cjs` (celah: belum menguji `page.tsx`). |
| `S-02` | `F-02` | `both` | **P:** Tanya regulasi yang tidak ada di DB (`missing_requested_doc` aktif); LLM menjawab *"Regulasi X belum tersedia..."* tanpa `[k]`.<br>**K:** Tanya tarif valid; model kecil menjawab akurat dari hit `[1]` tetapi lupa menulis `[1]`. | **P:** Kalimat klarifikasi ketiadaan dokumen **tidak** ditempeli `[1]`; `references` hanya untuk paragraf alternatif bila ada.<br>**K:** `[1]` tetap disisipkan pada klaim substantif yang cocok overlap. | Variasi redaksi penolakan (*"Belum ditemukan ketentuan..."*, *"Saat ini sistem belum memuat..."*). Tes lama: `phase3-core.spec.ts` (celah: belum uji `missing_requested_doc` + fallback). |
| `S-03` | `F-03` | `both` | **P:** Korpus sintetis hanya memuat regulasi baru tahun 2027 (bukan 2026) tentang batas pembebasan NJOP; tanyakan *"batas pembebasan PBB rumah tapak"* tanpa tahun.<br>**K:** Pertanyaan slang/non-formal (*"pajak rumah bebas 100% syaratnya apa"*) pada korpus standar. | **P:** Retrieval tidak menyuntikkan nomor regulasi lama atau mempenalti regulasi 2027; jawaban mengikuti korpus 2027.<br>**K:** Recall dokumen pembebasan terbaru tetap masuk top-K pada `lite` dan `original`. | Uji juga topik `tanah kosong`, `keberatan`, dan `kelebihan bayar` dengan nomor regulasi sintetis baru. Tes lama: `profile-strategy.spec.ts` (celah: belum uji penggantian tahun/regulasi). |
| `S-04` | `F-04` | `both` | **P:** Query berisi kata `kelebihan pembayaran` namun kandidat dari korpus hanya membahas topik tak relevan dengan `rerank_logit = -9.0`.<br>**K:** Kandidat relevan dengan `Pasal` cocok atau `rerank_logit = -3.5`. | **P:** Chunk dengan `logit = -9.0` ditolak (`hits = []` → `insufficient_evidence`).<br>**K:** Chunk relevan tetap lolos dan masuk konteks. | Uji untuk semua 10 adjustment heuristik. Tes lama: `profile-strategy.spec.ts` (celah: belum uji `logit < -5` vs `protectedChunkIds`). |
| `S-05` | `F-05` | `both` | **P:** Turn 1 membahas 1 dokumen (mis. Dokumen A); Turn 2 bertanya singkat mandiri `<= 6` kata tentang topik lain (*"Berapa tarif PBB-P2 DKI?"*) dengan `discourse_act = 'topic_shift'`.<br>**K:** Turn 1 membahas Dokumen A; Turn 2 bertanya anaforis (*"Detail bab 2 dokumen itu"* / *"jelasin lebih lanjut"*). | **P:** `priorSingleDocId === null`; retrieval mencari lintas korpus, tidak mengunci Dokumen A.<br>**K:** `priorSingleDocId === docA.id`; konteks tetap terikat ke Dokumen A. | Variasi panjang 3–6 kata dengan/tanpa kata tunjuk. Tes lama: `chat-context-isolation.spec.ts` (celah: belum uji `priorSingleDocId` saat `topic_shift`). |
| `S-06` | `F-06` | `both` | **P:** (a) Di room `BPHTB`, tanyakan *"hitung pajak rumah NJOP 1 miliar"*; (b) di room `PBB-P2`, uji NJOP besar/desimal dan LLM salah menulis `Dasar Pengenaan`.<br>**K:** Di room `PBB-P2`, simulasi tunggal & dual-scenario (40% vs 60%) dengan denda keterlambatan. | **P:** (a) Tidak masuk kalkulator PBB-P2; (b) `fmtRp` memakai `Decimal` eksak & validator mendeteksi salah komponen.<br>**K:** Hasil eksak `decimal.js` tetap lolos validasi dan disajikan natural. | Uji juga `INCOMPLETE_CALC_RE` di room `PBJT`/`BPHTB`. Tes lama: `phase3-core.spec.ts` (celah: belum uji domain non-PBB & salah komponen tengah). |
| `S-07` | `F-07` | `both` | **P:** (a) Tanya *"Bolehkah Wajib Pajak mengajukan keberatan SPPT?"*; (b) Follow-up *"jelaskan lebih sederhana"* setelah `focusedDocumentMeta`.<br>**K:** Tanya *"Apakah data NJOP wajib pajak boleh dibagikan bebas ke siapa saja?"*. | **P:** (a) Tidak menyuntikkan kalimat paksa kerahasiaan data; (b) Tidak ada instruksi panjang yang bertabrakan di `systemPrompt`.<br>**K:** Tetap menjawab tegas menolak pembagian data bebas sesuai pasal kerahasiaan. | Uji juga `documentSummaryMeta` saat `alreadyIntroducedSameDoc = true` di `original`. Celah tes: belum ada tes interaksi antar-prefix. |
| `S-08` | `F-08` | `both` | **P:** Replay kasus `multi_turn` lewat `replayCaseViaActualChat` dengan `selected_context` memiliki `references`; cek `evaluation_trace` pada RAG & kalkulator.<br>**K:** Replay kasus `single_turn` dan pengguna non-Admin mengirim `evaluation_capture: true`. | **P:** Request replay membawa `references`; `rerank_score` terisi dari `rerank_logit`; `final_citations[].snippet` terisi; rute non-RAG tetap mengirim metadata trace.<br>**K:** Non-Admin tetap tidak pernah menerima `evaluation_trace`. | Uji 2 chunk berbeda di halaman yang sama untuk `marker_mapping`. Tes lama: `quality-replay.test.cjs`, `evaluation-trace.spec.ts`. |
| `S-09` | `F-09` | `both` | **P:** Kirim chat pada room baru dari UI (`draft-<uuid>`) lalu lanjutkan pertanyaan kontekstual.<br>**K:** Kirim chat pada room isolasi `eval_test_*` / `eval_replay_*`. | **P:** Perilaku `room-memory-summarize` dan `loadRoomMemory` konsisten (tidak membuang job diam-diam).<br>**K:** Room evaluasi tetap tidak pernah mengantrekan job memori. | Uji juga setelah `continueRoom` (`session-<ts>`). Tes lama: `account-isolation.spec.ts`, `chat-evaluation-stream.spec.ts`. |
| `S-10` | `F-10` | `lite` & `original` | **P:** Hitung sisa konteks `roomContext` saat room mendekati batas pada `lite` (`8192`) dan `original` (`12288`); uji `wantsDetailedSummary` di `lite`.<br>**K:** Percakapan normal 5–10 giliran di kedua profil tidak prematur diblokir. | **P:** Total `room + system + source + reply` tidak melebihi `slotCtxLimit`; `disableThinking` & `llmDeepDiveTimeoutMs` konsisten pada deep-dive `lite`.<br>**K:** Room normal tetap berjalan lancar. | Uji 2 tab paralel pada profil `lite` (`1` slot). Tes lama: `chat-context.test.cjs`, `document-adaptive-plan.spec.ts`. |
| `S-11` | `F-11` | `both` | **P:** `hits` berisi Dokumen A (`Pasal 3`) di `[1]` dan Dokumen B (`Pasal 3`) di `[2]`; LLM menulis *"Sesuai Pasal 3 Dokumen B [3]"*.<br>**K:** 1 dokumen, LLM salah indeks `[2]` untuk `Pasal 3` yang ada di `[1]`. | **P:** Tidak salah ikat ke `[1]` (Dokumen A); terikat ke `[2]` (Dokumen B) atau marker invalid dihapus.<br>**K:** Tetap dikoreksi ke `[1]`. | Variasi pola `[k] (Pasal N)` dan `Pasal N ... [k]`. Tes lama: `phase3-core.spec.ts` (celah: belum uji multi-dokumen Pasal sama). |
| `S-12` | `F-12` | `both` | **P:** Di room `BPHTB` atau `PBJT`, kirim sapaan *"Halo pagi"* atau *"ada berapa regulasi?"*.<br>**K:** Di room `PBB-P2`, kirim sapaan dan tanya daftar regulasi. | **P:** Prompt sosial/katalog menyebut tema aktif (`BPHTB`/`PBJT`), bukan hardcoded `PBB-P2`.<br>**K:** Perilaku `PBB-P2` tetap identik. | Uji juga pertanyaan menyebut 2 pajak lain sekaligus untuk navigasi. Tes lama: `tax-navigation.test.cjs`. |
| `S-13` | `F-13` | `both` | **P:** (a) Abort request saat `runUniversalRouter` menunggu respons; (b) SSE mengirim `</th` dan `ink>Halo` di 2 chunk terpisah; (c) `original` dengan `EMBEDDING_SIDECAR_URL` diset.<br>**K:** Streaming normal dengan `<think>...</think>` utuh dalam 1 chunk dan ONNX lokal. | **P:** (a) Slot antrean langsung bebas; (b) `</think>` tidak bocor ke token jawaban; (c) tidak silent-fail.<br>**K:** Thinking tetap tersembunyi dan token mengalir normal. | Uji pembatalan pada `lite` dengan `timeoutMs = 90s`. Celah tes: belum ada tes unit `llm-client.service.ts`. |
| `S-14` | `F-14` | `both` | **P:** Query memuat NOP 18 digit atau stream kalkulator putus di tengah token.<br>**K:** Jawaban kalkulator normal tanpa error. | **P:** NOP tidak masuk prompt RAG dan tidak muncul sementara di token stream; fallback `catch` tidak menumpuk teks rusak.<br>**K:** Token streaming dan `done.answer` konsisten. | Uji pada `account_handoff`, `calculator`, dan `passage_rag`. Tes lama: `phase3-core.spec.ts`. |
| `S-15` | `F-15` | `both` | **P:** Pertanyaan membandingkan status 2 regulasi di mana regulasi kedua berstatus `repealed_full` atau `repealed_partial` dan LLM menyangkalnya.<br>**K:** LLM menjawab akurat sejak kalimat pertama. | **P:** Kontradiksi pada regulasi kedua atau pencabutan sebagian terdeteksi.<br>**K:** Pembuka akurat tidak ditimpa. | Variasi posisi klausa sangkalan. Tes lama: `phase6-structured.spec.ts`. |

### Skenario Uji Gabungan Lintas Area (Tahap 1C)
- **`S-X1` (Area D + E + H):** Multi-turn `Dokumen A → topic_shift ke regulasi tak tersedia (missing_requested_doc)` — memastikan `priorSingleDocId` tidak mengunci Dokumen A **dan** `injectGroundedFallbackCitations` tidak menempelkan `[1]` pada kalimat klarifikasi ketiadaan regulasi.
- **`S-X2` (Area A + C + G + H):** Di room non-PBB (`BPHTB`) dengan riwayat panjang mendekati batas konteks, tanyakan *"hitung pajak rumah NJOP 1 miliar"* lalu tekan Stop di tengah stream — memastikan kalkulator PBB-P2 tidak membajak, `AbortSignal` membebaskan slot, dan `page.tsx` menutup terminal stream dengan bersih.
- **`S-X3` (Area E + F + I):** Replay kasus `multi_turn` pada kedua profil (`lite` & `original`) via `qualityReplay.ts` dengan `evaluation_capture: true` — memastikan `references` diteruskan, `rerank_score` & `snippet` terisi, `protectedChunkIds` menghormati floor logit, dan tidak ada kontradiksi `systemPrefixes`.

---

## 8. Keterbatasan Verifikasi & Cek Silang ID

### Keterbatasan Verifikasi Tahap 1A
1. **Hanya analisis statis:** Tidak ada eksekusi `npm`, Vitest, `node --test`, `tsc`, build, PostgreSQL, ONNX, `llama-server`, atau browser nyata.
2. **Dampak empiris `UNVERIFIED`:** Audit ini tidak mengukur akurasi hukum aktual, proporsi halusinasi, latensi p50/p95, atau kepatuhan model GGUF (`Gemma 4 E4B` / `Qwen3 1.7B`) terhadap prompt.
3. **Referensi dinamis & data korpus:** Isi tabel `documents`, `document_chunks`, `km_structured_artifacts`, dan riwayat pengguna tidak dibuka (sesuai batas privasi). Efektivitas nyata penyederhanaan hardcode (`F-03`, `F-04`) bergantung pada kualitas indeks dan metadata korpus aktual.
4. **Cakupan file tambahan yang ditelusuri:** Seluruh file pada Section 3 (A–I) diperiksa; tidak ada akses ke `.env`, `docs/`, `backend/data/`, `staging/`, lockfile, atau log runtime.

### Matriks Cek Silang ID (Tanpa ID Yatim)

| Temuan | Aturan Inventaris | Skenario 1C | Paket 1B |
| :---: | :--- | :---: | :---: |
| `F-01` | `R-H03` | `S-01`, `S-X2` | `1B-1` |
| `F-02` | `R-E02`, `R-H01` | `S-02`, `S-X1` | `1B-2` |
| `F-03` | `R-E01`, `R-E03`, `R-F02` | `S-03`, `S-X3` | `1B-4` |
| `F-04` | `R-E03` | `S-04`, `S-X3` | `1B-3` |
| `F-05` | `R-D04` | `S-05`, `S-X1` | `1B-3` |
| `F-06` | `R-G01`, `R-G02` | `S-06`, `S-X2` | `1B-2` |
| `F-07` | `R-F03` | `S-07`, `S-X3` | `1B-3` |
| `F-08` | `R-A04`, `R-I01` | `S-08`, `S-X3` | `1B-1` |
| `F-09` | `R-A05`, `R-D01` | `S-09` | `1B-5` |
| `F-10` | `R-A02`, `R-A03`, `R-F01` | `S-10` | `1B-3` |
| `F-11` | `R-H02` | `S-11` | `1B-2` |
| `F-12` | `R-C04`, `R-D05`, `R-F01` | `S-12` | `1B-3` |
| `F-13` | `R-C03`, `R-E05`, `R-F04` | `S-13`, `S-X2` | `1B-1` |
| `F-14` | `R-B04`, `R-H01` | `S-14` | `1B-2` |
| `F-15` | `R-E06` | `S-15` | `1B-3` |
