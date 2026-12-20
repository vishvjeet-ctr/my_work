import { z } from 'zod';
import { LLMAdapter, SearchAdapter } from '../adapters/interfaces.js';
import { FactCheckReport, ScriptDocument } from '../types/pipeline.js';

const ExtractedClaimsSchema = z.object({
  claims: z.array(z.string().min(3)).max(8),
});

const BatchVerifySchema = z.object({
  results: z.array(
    z.object({
      claim: z.string().min(3),
      verdict: z.enum(['verified', 'uncertain', 'unsupported']),
      evidenceSummary: z.string().min(3),
    })
  ),
});

const MAX_CLAIMS_TO_CHECK = 8;

/**
 * Verifies factual claims in a script against web search results without inventing citations.
 */
export async function runFactCheck(
  llm: LLMAdapter,
  search: SearchAdapter,
  script: ScriptDocument,
  mode: 'mock' | 'live'
): Promise<FactCheckReport> {
  const extracted = await llm.generateStructured(
    `Extract up to ${MAX_CLAIMS_TO_CHECK} specific factual, technical, or historical claims from this script that require source verification. Return JSON { "claims": string[] }.\n\nSCRIPT:\n${script.fullNarrationText}`,
    ExtractedClaimsSchema,
    { stage: 'fact_checker_extract', temperature: 0.1 }
  );

  const claimsToVerify = extracted.claims.slice(0, MAX_CLAIMS_TO_CHECK);
  const searchedClaims = await Promise.all(
    claimsToVerify.map(async (claim) => {
      const results = await search.search(claim, {
        maxResults: 3,
        depth: 'basic',
        stage: 'fact_checker',
      });
      return { claim, results };
    })
  );

  const batchVerification = await llm.generateStructured(
    [
      `Evaluate each claim below strictly against its retrieved search snippets.`,
      `CLAIMS_AND_SNIPPETS: ${JSON.stringify(searchedClaims)}`,
      `Rules: For every item in CLAIMS_AND_SNIPPETS, mark "unsupported" if contradicted or fabricated; mark "uncertain" if evidence is incomplete; mark "verified" only if directly supported by the snippets. Do not invent citations. Return JSON { "results": [{ "claim": string, "verdict": "verified"|"uncertain"|"unsupported", "evidenceSummary": string }] }.`,
    ].join('\n\n'),
    BatchVerifySchema,
    { stage: 'fact_checker_verify', temperature: 0.1 }
  );

  const verdicts: FactCheckReport['claims'] = searchedClaims.map((item, idx) => {
    const matched =
      batchVerification.results.find((r) => r.claim === item.claim) ?? batchVerification.results[idx];
    return {
      claim: item.claim,
      verdict: matched?.verdict ?? 'uncertain',
      evidenceSummary: matched?.evidenceSummary ?? 'No verification summary returned.',
      sourceUrls: item.results.map((r) => r.url),
    };
  });

  const unsupportedClaims = verdicts.filter((c) => c.verdict === 'unsupported');
  const uncertainRatio =
    verdicts.length > 0 ? verdicts.filter((c) => c.verdict === 'uncertain').length / verdicts.length : 0;

  const passed = unsupportedClaims.length === 0 && uncertainRatio <= 0.4;
  const revisionInstructions = passed
    ? undefined
    : [
        unsupportedClaims.length > 0
          ? `Remove or correct unsupported claims: ${unsupportedClaims.map((c) => `"${c.claim}" (${c.evidenceSummary})`).join('; ')}`
          : '',
        uncertainRatio > 0.4
          ? 'Soften or remove unverified factual claims marked uncertain.'
          : '',
      ]
        .filter(Boolean)
        .join(' ');

  return {
    passed,
    mode,
    checkedCount: verdicts.length,
    claims: verdicts,
    revisionInstructions,
  };
}
