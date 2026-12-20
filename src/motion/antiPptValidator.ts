/**
 * Anti-PPT Structural Validator for Bang Motion scenes.
 * Adapted from Bang Motion (https://github.com/bangtutorial/bang-motion)
 * Copyright (c) 2026 Bang Tutorial — Licensed under the MIT License.
 */

export interface AntiPptCheck {
  name: string;
  passed: boolean;
  details: string;
}

export interface AntiPptValidationResult {
  passed: boolean;
  checks: AntiPptCheck[];
}

/**
 * Inspects generated HTML/GSAP motion source statically before browser rendering to reject
 * static slide-deck / PowerPoint patterns and verify offline-first compliance.
 */
export function validateBangMotionHtml(html: string): AntiPptValidationResult {
  const checks: AntiPptCheck[] = [];

  // 1. Reject slide-deck section fades (>= 3 section/scene blocks toggled via opacity/autoAlpha)
  const sectionCount = (html.match(/<(?:section|div)\b[^>]*class="[^"]*\bscene\b[^"]*"/gi) ?? []).length
    + (html.match(/<section\b/gi) ?? []).length;
  const usesAutoAlphaToggle = /autoAlpha\s*:\s*0/i.test(html);
  checks.push({
    name: 'no_fade_section_deck',
    passed: sectionCount < 3 || !usesAutoAlphaToggle,
    details: `sectionOrSceneCount=${sectionCount}, autoAlphaZero=${usesAutoAlphaToggle}`,
  });

  // 2. Verify continuous camera/world rig + deterministic window.OPENER contract
  const hasOpenerApi = /window\.OPENER\s*=/.test(html) && /seek\s*\(/.test(html) && /\bDURATION\b/.test(html);
  const hasWorldRig = /id=["']world["']/.test(html) || /id=["']cam["']/.test(html) || /applyCam/.test(html);
  checks.push({
    name: 'continuous_camera_world_rig',
    passed: hasOpenerApi && hasWorldRig,
    details: `hasOpenerApi=${hasOpenerApi}, hasWorldRig=${hasWorldRig}`,
  });

  // 3. Reject text-heavy PowerPoint slides (eyebrow + heading + body paragraph + credit stacks)
  const longHeadlineMatches = [...html.matchAll(/class="[^"]*\b(?:line|headline)\b[^"]*"[^>]*>([\s\S]*?)<\/(?:div|h1|h2|p)>/gi)]
    .map((m) => m[1]!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((txt) => txt.split(/\s+/).filter(Boolean).length > 10);
  checks.push({
    name: 'concise_kinetic_copy',
    passed: longHeadlineMatches.length === 0,
    details:
      longHeadlineMatches.length === 0
        ? 'All kinetic focal lines are concise (<=10 words).'
        : `Overly dense slide copy detected: ${longHeadlineMatches.slice(0, 2).join(' | ')}`,
  });

  // 4. Layered composition check (background surface + visual/SVG + foreground typography)
  const hasBackgroundLayer = /(?:grain|paper|mesh|grid|bg-layer|backdrop)/i.test(html);
  const hasGraphicLayer = /<svg\b/i.test(html) || /class="[^"]*\b(?:cut|card|node|bar|stat|mockup)\b/i.test(html);
  checks.push({
    name: 'layered_composition',
    passed: hasBackgroundLayer && hasGraphicLayer,
    details: `hasBackgroundLayer=${hasBackgroundLayer}, hasGraphicLayer=${hasGraphicLayer}`,
  });

  // 5. Enforce offline bundle hygiene (no runtime CDN scripts or Google Fonts links)
  const externalAssets = [
    ...html.matchAll(/<(?:script|link|img)[^>]+(?:src|href)=["'](https?:\/\/[^"']+)["']/gi),
  ].map((m) => m[1]!);
  checks.push({
    name: 'zero_external_cdns',
    passed: externalAssets.length === 0,
    details:
      externalAssets.length === 0
        ? 'All scripts, fonts, and styles are locally bundled.'
        : `External CDN references forbidden at render time: ${externalAssets.join(', ')}`,
  });

  return {
    passed: checks.every((c) => c.passed),
    checks,
  };
}
