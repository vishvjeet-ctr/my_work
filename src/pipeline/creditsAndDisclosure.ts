import { AssetRecord, DisclosureSummary, SceneAssetBinding } from '../types/pipeline.js';

/**
 * Compiles deduplicated attribution credits for all assets bound in the rendered video.
 */
export function compileAttributionCredits(
  assets: AssetRecord[],
  bindings: SceneAssetBinding[]
): string {
  const usedIds = new Set(bindings.map((b) => b.assetId));
  const credits = new Set<string>();

  for (const asset of assets) {
    if (!usedIds.has(asset.id)) continue;
    if (asset.attributionRequired && asset.requiredCreditText) {
      credits.add(asset.requiredCreditText.trim());
    }
  }

  if (credits.size === 0) return '';
  return ['Credits & Attributions:', ...Array.from(credits).map((c) => `- ${c}`)].join('\n');
}

/**
 * Computes YouTube synthetic-media disclosure recommendation strictly from realistic asset provenance.
 */
export function evaluateSyntheticMediaDisclosure(
  assets: AssetRecord[],
  bindings: SceneAssetBinding[]
): DisclosureSummary {
  const usedIds = new Set(bindings.map((b) => b.assetId));
  const reasons = new Set<string>();

  for (const asset of assets) {
    if (!usedIds.has(asset.id) && asset.assetType !== 'thumbnail') continue;
    if (asset.requiresDisclosure && asset.isRealistic) {
      reasons.add(asset.disclosureReason ?? `Asset ${asset.id} contains realistic synthetic depiction.`);
    }
  }

  return {
    suggestedContainsSyntheticMedia: reasons.size > 0,
    reasons: Array.from(reasons),
    operatorOverrideAllowed: true,
  };
}
