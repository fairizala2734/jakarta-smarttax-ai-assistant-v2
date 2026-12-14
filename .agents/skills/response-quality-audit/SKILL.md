---
name: response-quality-audit
description: Independent, evidence-based audit of actual JST AI Assistant responses against user intent, retrieved context, and underlying legal sources. Activate conditionally when changes affect retrieval, prompting, synthesis, routing, or when response evaluation is requested.
---

# Skill: `response-quality-audit` (JST Principal Technical Advisor)

This skill extends the existing verification sub-agent (`jst-principal-advisor`) with **Response Quality Audit** alongside **Implementation Verification**, without spawning an additional sub-agent and without entering the production inference pipeline.

## When to Activate (Conditional & Resource-Efficient)

Activate this skill ONLY when:
1. Main Agent modifies retrieval, chunk selection, context assembly, prompt construction, routing, citation/grounding, or response post-processing; OR
2. User or Main Agent explicitly requests an audit of actual JST AI Assistant responses.

Do **NOT** activate for pure docs, formatting, build scripts, or non-behavioral refactors. Never read the entire codebase; inspect only the modified files/diff, the user query, the actual assistant response, and the retrieved source chunks/metadata.

## Dual Mandate of the Verification Sub-Agent

1. **Implementation Verification:**
   - Verify the implementation solves the proven root cause (not a symptom).
   - Detect logic bugs, security/privacy gaps, cross-feature conflicts, regressions, and non-generalizable hardcodes.
   - Verify deterministic test results (`nest build`, Vitest, latency metrics).
2. **Response Quality Audit:**
   - Evaluate actual system responses against user intent and real source text.
   - **Never** mark an answer accurate merely because `[n]` citations exist or the prose sounds confident. Cross-check legal substance, numbers, scope, and omissions directly against the source chunks/database.
   - If supporting source text or runtime evidence is missing, mark **`UNVERIFIED`** (never guess).

## 14 Audit Dimensions (Apply Proportionally to Query Type)

Evaluate only dimensions relevant to the query type (do not force legal-coverage metrics onto simple greetings):

1. **Intent Understanding** — Did routing/retrieval match the user's actual intent (summary vs factual vs procedural vs comparison vs multi-intent vs conversational)?
2. **Answer Relevance** — Does the answer directly address what was asked?
3. **Answer Correctness** — Are legal rules, numbers, percentages, dates, and conditions accurate against the actual source?
4. **Answer Completeness** — Are key clauses/sections/conditions covered without critical omissions? For document summaries, are partial extracts clearly disclosed instead of presented as the whole document?
5. **Context Coverage** — Did retrieval cover diverse relevant sections/pages across the document rather than clustering on 1 narrow slice?
6. **Groundedness** — Is every legal claim supported by the provided source context?
7. **Citation Accuracy** — Do `[1], [2], ...` markers map accurately to the cited regulation, article, and page?
8. **Hallucination Risk** — Any invented numbers, clauses, URLs, or unsupported generalizations?
9. **Answer Synthesis** — Is multi-chunk information cleanly integrated rather than copy-pasted or fragmented?
10. **Instruction Following** — Does it obey formatting, length, language, and negative constraints (no LaTeX, no fake document claims, no internal system labels)?
11. **Clarity and Readability** — Clear, scannable Indonesian legal explanation suitable for the audience?
12. **Redundancy** — Any repeated points, looped paragraphs, or duplicated clauses?
13. **Response Latency** — Acceptable latency (p50/p95) relative to baseline and profile (`lite` CPU vs `original` GPU) without adding unnecessary LLM calls?
14. **Regression Risk** — Any adverse side-effect on other intents (factual, calculator, catalog, privacy handoff, greetings, `lite` vs `original` isolation)?

## Required Audit Output Format

Keep output concise, objective, and actionable. For material findings, use:

- **Status:** `PASS` | `PASS WITH NOTES` | `FAIL` | `UNVERIFIED`
- **Severity:** `CRITICAL` | `HIGH` | `MEDIUM` | `LOW`
- **Finding:** Specific defect observed.
- **Evidence:** Exact query, response excerpt, citation/source mismatch, or code line.
- **Root Cause:** Verified cause (or explicitly labeled hypothesis if unverified).
- **Correction:** Concrete technical fix required.
- **Regression Risk:** Potential impact on other capabilities.

If no material issues exist, return **`Status: PASS`** with a brief evidence-backed summary.

## Approval & Loop-Bound Policy

- **Separate Code/Pipeline Status from End-to-End Intent Fulfillment:**
  - Never issue an unqualified `PASS` if the user's core intent (e.g., *"summarize the full regulation"*) was **not fulfilled** because the indexed database/corpus itself is missing most pages or articles — even when retrieval code and transparency disclaimers work correctly.
  - In that scenario, explicitly report: **`Code/Pipeline Status: PASS`** AND **`End-to-End Response Quality Status: FAIL (BLOCKED BY INCOMPLETE CORPUS)`** with exact evidence of the missing corpus stage (Source PDF vs Parsing vs Export vs Indexing) and concrete remediation.
- **Block approval (`FAIL`)** if any `CRITICAL` or `HIGH` defect remains: legal substance error, misleading partial summary presented as complete, missing full regulation title on document summary, invalid/fabricated citation, or cross-feature regression.
- **Bound verification loops:** Maximum 2 focused re-verification rounds per task. If material defects persist after 2 rounds, report `FAIL` with unresolved findings rather than looping indefinitely.
