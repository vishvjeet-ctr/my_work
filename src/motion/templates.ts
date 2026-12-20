/**
 * Category-Matched Vertical (1080x1920) Bang Motion Templates.
 * Adapted from Bang Motion (https://github.com/bangtutorial/bang-motion)
 * Copyright (c) 2026 Bang Tutorial — Licensed under the MIT License.
 */

export type MotionTemplateId =
  | 'editorial_journalism'
  | 'tech_hud'
  | 'collage_paper'
  | 'punchy_pop'
  | 'scoreboard_telemetry'
  | 'data_flow_diagram';

export interface MotionTemplateInput {
  templateId: MotionTemplateId;
  headline: string;
  calloutBadge?: string;
  metricValue?: string;
  metricLabel?: string;
  diagramSteps?: [string, string, string];
  durationSec: number;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function conciseWords(text: string, maxWords: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Key Signal';
  const words = cleaned.split(' ');
  return words.slice(0, maxWords).join(' ');
}

function extractNumericMetric(text: string): { value: string; label: string } {
  const numMatch = /(\d+(?:\.\d+)?\s*(?:%|ms|s|x|k|m|b|x)?)/i.exec(text);
  if (numMatch?.[1]) {
    return { value: numMatch[1].trim(), label: 'MEASURED SIGNAL' };
  }
  return { value: '01', label: 'CORE MECHANIC' };
}

function deriveDiagramSteps(text: string): [string, string, string] {
  const parts = text
    .split(/->|→|then|,|\./)
    .map((p) => conciseWords(p, 3))
    .filter((p) => p.length >= 2);
  if (parts.length >= 3) {
    return [parts[0]!, parts[1]!, parts[2]!];
  }
  return ['INPUT SIGNAL', 'CORE ENGINE', 'VERIFIED OUTPUT'];
}

/**
 * Maps topic category and scene intent to one of the 6 category-matched Bang Motion templates.
 */
export function selectMotionTemplateForScene(params: {
  categoryKey?: string;
  visualStrategy?: string;
  visualDescription?: string;
  onScreenText?: string;
  narrationText?: string;
}): MotionTemplateId {
  const combined = `${params.visualDescription ?? ''} ${params.onScreenText ?? ''} ${params.narrationText ?? ''}`;
  if (
    params.visualStrategy === 'diagram' ||
    /\b(diagram|workflow|pipeline|architecture|flow|step|queue|state machine|system)\b/i.test(combined)
  ) {
    return 'data_flow_diagram';
  }

  switch (params.categoryKey) {
    case 'politics':
    case 'world_news':
    case 'business_startups':
      return 'editorial_journalism';
    case 'technology_ai':
    case 'science_education':
      return 'tech_hud';
    case 'interesting_facts':
      return 'collage_paper';
    case 'comedy_memes':
    case 'entertainment_celebrities':
      return 'punchy_pop';
    case 'sports':
    case 'gaming':
      return 'scoreboard_telemetry';
    default:
      return 'tech_hud';
  }
}

function splitHighlightSpan(headline: string, hlClass: string): string {
  const words = conciseWords(headline, 7).split(' ');
  if (words.length <= 1) {
    return `<span class="hl ${hlClass}"><i></i><span>${escapeHtml(words[0] ?? 'Signal')}</span></span>`;
  }
  const hiIdx = Math.max(0, Math.min(words.length - 1, Math.floor(words.length / 2)));
  return words
    .map((w, idx) =>
      idx === hiIdx
        ? `<span class="hl ${hlClass}"><i></i><span>${escapeHtml(w)}</span></span>`
        : escapeHtml(w)
    )
    .join(' ');
}

export function renderMotionTemplateHtml(input: MotionTemplateInput): string {
  const dur = Math.max(1.5, Number(input.durationSec.toFixed(2)));
  const headline = conciseWords(input.headline, 7);
  const badge = escapeHtml(conciseWords(input.calloutBadge || 'LIVE BRIEF', 4).toUpperCase());
  const metric = input.metricValue
    ? { value: escapeHtml(input.metricValue), label: escapeHtml(input.metricLabel ?? 'KEY METRIC') }
    : extractNumericMetric(headline);

  if (input.templateId === 'editorial_journalism') {
    const lineHtml = splitHighlightSpan(headline, 'under');
    return `<!doctype html>
<html lang="en">
<!-- Adapted from Bang Motion (https://github.com/bangtutorial/bang-motion) - MIT - Copyright (c) 2026 Bang Tutorial -->
<head><meta charset="utf-8"><style>
  html,body{margin:0;width:1080px;height:1920px;background:#0c1220;overflow:hidden;font-family:Georgia,"Times New Roman",serif;color:#f8fafc}
  #stage{position:relative;width:1080px;height:1920px;overflow:hidden;background:radial-gradient(circle at 20% 25%,#1e293b 0%,#0c1220 75%)}
  #world{position:absolute;inset:0;transform-origin:540px 760px;will-change:transform}
  .grain{position:absolute;inset:-240px;opacity:.22;background-image:radial-gradient(rgba(248,250,252,.16) 1px,transparent 1px);background-size:28px 28px}
  .accentBar{position:absolute;left:72px;top:310px;width:12px;height:420px;background:#f59e0b;transform:scaleY(0);transform-origin:top}
  .card{position:absolute;left:110px;top:310px;width:740px;padding:42px;border-radius:18px;background:rgba(15,23,42,.92);border:1px solid rgba(245,158,11,.35);opacity:0}
  .kicker{font-family:system-ui,Arial,sans-serif;font-size:32px;font-weight:800;letter-spacing:.14em;color:#f59e0b;text-transform:uppercase}
  .stat{font-family:system-ui,Arial,sans-serif;font-size:112px;font-weight:800;color:#fff;margin:14px 0 4px}
  .line{position:absolute;left:110px;top:820px;width:760px;font-size:74px;font-weight:700;line-height:1.12;color:#f8fafc;opacity:0}
  .hl{position:relative;display:inline-block}
  .hl.under i{position:absolute;left:0;right:0;bottom:-6px;height:10px;background:#f59e0b;transform:scaleX(0);transform-origin:0 50%}
  svg.rule{position:absolute;left:72px;top:770px;width:780px;height:12px}
</style></head>
<body>
<div id="stage"><div id="world">
  <div class="grain" id="bg"></div>
  <div class="accentBar" id="bar"></div>
  <div class="card" id="cardA">
    <div class="kicker">${badge}</div>
    <div class="stat">${metric.value}</div>
    <div class="kicker" style="color:#94a3b8;font-size:26px">${escapeHtml(metric.label)}</div>
  </div>
  <svg class="rule" viewBox="0 0 780 12"><line id="ruleLine" x1="0" y1="6" x2="780" y2="6" stroke="#334155" stroke-width="4" stroke-dasharray="780" stroke-dashoffset="780"/></svg>
  <div class="line" id="line1">${lineHtml}</div>
</div></div>
<!-- GSAP_BUNDLE -->
<script>
  const W=1080,H=1920,DUR=${dur};
  const world=document.getElementById('world'),bg=document.getElementById('bg');
  const cam={x:-32,y:24,s:1.05,bx:0};
  function applyCam(){world.style.transform='translate3d('+cam.x.toFixed(2)+'px,'+cam.y.toFixed(2)+'px,0) scale('+cam.s.toFixed(4)+')';bg.style.transform='translate3d('+cam.bx.toFixed(2)+'px,0,0)';}
  const tl=gsap.timeline({paused:true});
  tl.to(cam,{x:0,y:0,s:1.0,bx:-28,duration:1.1,ease:'power2.out',onUpdate:applyCam},0)
    .to('#bar',{scaleY:1,duration:0.6,ease:'power3.out'},0.1)
    .to('#cardA',{opacity:1,y:-10,duration:0.65,ease:'power3.out'},0.15)
    .to('#ruleLine',{strokeDashoffset:0,duration:0.8,ease:'power2.inOut'},0.4)
    .to('#line1',{opacity:1,y:-14,duration:0.6,ease:'power3.out'},0.55)
    .to('.hl i',{scaleX:1,duration:0.5,ease:'power2.out'},0.95)
    .to(cam,{x:16,y:-16,s:1.035,bx:-56,duration:Math.max(0.5,DUR-1.1),ease:'sine.inOut',onUpdate:applyCam},1.1)
    .to({},{duration:.01},DUR);
  window.OPENER={W,H,DURATION:DUR,tl,ready:true,seek(t){tl.pause(t,false);applyCam();}};
  applyCam();
</script></body></html>`;
  }

  if (input.templateId === 'collage_paper') {
    const lineHtml = splitHighlightSpan(headline, 'marker');
    return `<!doctype html>
<html lang="en">
<!-- Adapted from Bang Motion (https://github.com/bangtutorial/bang-motion) - MIT - Copyright (c) 2026 Bang Tutorial -->
<head><meta charset="utf-8"><style>
  html,body{margin:0;width:1080px;height:1920px;background:#f4e9d3;overflow:hidden;font-family:system-ui,"Segoe UI",Arial,sans-serif;color:#221e1b}
  #stage{position:relative;width:1080px;height:1920px;overflow:hidden;background:radial-gradient(circle at 75% 20%,#e9dcc1 0%,#f4e9d3 72%)}
  #world{position:absolute;inset:0;transform-origin:540px 760px;will-change:transform}
  .paper{position:absolute;inset:-300px;opacity:.35;background-image:radial-gradient(rgba(34,30,27,.16) 1.5px,transparent 1.5px);background-size:32px 32px}
  .cut{position:absolute;left:92px;top:310px;width:760px;padding:44px;border-radius:26px;background:#fffdf8;border:3px solid #221e1b;box-shadow:14px 18px 0 rgba(34,30,27,.18);opacity:0}
  .tag{display:inline-block;padding:8px 20px;border-radius:999px;background:#f26b1d;color:#fff;font-size:28px;font-weight:800;letter-spacing:.08em}
  .num{font-size:120px;font-weight:900;letter-spacing:-.04em;color:#1f9e95;margin-top:16px}
  .line{position:absolute;left:92px;top:830px;width:780px;font-size:74px;font-weight:800;line-height:1.1;color:#221e1b;opacity:0}
  .hl{position:relative;display:inline-block;padding:0 10px}
  .hl.marker i{position:absolute;inset:48% -4px -2px;background:#f2b807;opacity:.65;z-index:-1;transform:scaleX(0) rotate(-1.5deg);transform-origin:0 50%}
  svg.anno{position:absolute;left:64px;top:276px;width:820px;height:480px;overflow:visible}
</style></head>
<body>
<div id="stage"><div id="world">
  <div class="paper" id="paper"></div>
  <div class="cut" id="cutA">
    <div class="tag">${badge}</div>
    <div class="num">${metric.value}</div>
  </div>
  <svg class="anno" viewBox="0 0 820 480"><path id="ring" d="M24 220 C16 60 220 12 420 14 C640 16 790 92 784 232 C778 370 610 444 404 440 C190 436 30 350 24 220 Z" fill="none" stroke="#d63b2f" stroke-width="7" stroke-linecap="round" stroke-dasharray="2200" stroke-dashoffset="2200"/></svg>
  <div class="line" id="line1">${lineHtml}</div>
</div></div>
<!-- GSAP_BUNDLE -->
<script>
  const W=1080,H=1920,DUR=${dur};
  const world=document.getElementById('world'),paper=document.getElementById('paper');
  const cam={x:28,y:20,s:1.05,px:0};
  function applyCam(){world.style.transform='translate3d('+cam.x.toFixed(2)+'px,'+cam.y.toFixed(2)+'px,0) scale('+cam.s.toFixed(4)+')';paper.style.transform='translate3d('+cam.px.toFixed(2)+'px,0,0)';}
  const tl=gsap.timeline({paused:true});
  tl.to(cam,{x:0,y:0,s:1.0,px:32,duration:1.0,ease:'power2.out',onUpdate:applyCam},0)
    .fromTo('#cutA',{y:50,rotate:-3,opacity:0},{y:0,rotate:-1,opacity:1,duration:0.7,ease:'back.out(1.4)'},0.1)
    .to('#ring',{strokeDashoffset:0,duration:0.9,ease:'power2.inOut'},0.45)
    .to('#line1',{opacity:1,y:-12,duration:0.55,ease:'power3.out'},0.6)
    .to('.hl i',{scaleX:1,duration:0.45,ease:'power2.out'},0.95)
    .to(cam,{x:-14,y:-18,s:1.03,px:64,duration:Math.max(0.5,DUR-1.0),ease:'sine.inOut',onUpdate:applyCam},1.0)
    .to({},{duration:.01},DUR);
  window.OPENER={W,H,DURATION:DUR,tl,ready:true,seek(t){tl.pause(t,false);applyCam();}};
  applyCam();
</script></body></html>`;
  }

  if (input.templateId === 'punchy_pop') {
    const lineHtml = splitHighlightSpan(headline, 'pill');
    return `<!doctype html>
<html lang="en">
<!-- Adapted from Bang Motion (https://github.com/bangtutorial/bang-motion) - MIT - Copyright (c) 2026 Bang Tutorial -->
<head><meta charset="utf-8"><style>
  html,body{margin:0;width:1080px;height:1920px;background:#140c2b;overflow:hidden;font-family:system-ui,"Segoe UI",Arial,sans-serif;color:#fff}
  #stage{position:relative;width:1080px;height:1920px;overflow:hidden;background:radial-gradient(circle at 65% 25%,#4c1d95 0%,#140c2b 70%)}
  #world{position:absolute;inset:0;transform-origin:540px 760px;will-change:transform}
  .bg-layer{position:absolute;inset:-240px;background-image:radial-gradient(rgba(244,114,182,.22) 3px,transparent 3px);background-size:56px 56px}
  .stamp{position:absolute;left:76px;top:300px;display:inline-block;padding:16px 32px;border-radius:18px;background:#f43f5e;color:#fff;font-size:40px;font-weight:900;letter-spacing:.06em;transform:rotate(-3deg);opacity:0}
  .card{position:absolute;left:76px;top:430px;width:780px;padding:48px;border-radius:32px;background:rgba(30,27,75,.9);border:3px solid #a855f7;opacity:0}
  .line{font-size:84px;font-weight:900;line-height:1.06;color:#fff;opacity:0}
  .hl.pill{position:relative;display:inline-block;padding:4px 20px}
  .hl.pill i{position:absolute;inset:0;border-radius:16px;background:#ec4899;z-index:-1;transform:scaleX(0);transform-origin:0 50%}
  svg.spark{position:absolute;right:180px;top:260px;width:160px;height:160px}
</style></head>
<body>
<div id="stage"><div id="world">
  <div class="bg-layer" id="bg"></div>
  <svg class="spark" viewBox="0 0 120 120"><polygon id="star" points="60,8 73,45 112,60 73,75 60,112 47,75 8,60 47,45" fill="#facc15" opacity="0"/></svg>
  <div class="stamp" id="stamp">${badge}</div>
  <div class="card" id="cardA">
    <div class="line" id="line1">${lineHtml}</div>
  </div>
</div></div>
<!-- GSAP_BUNDLE -->
<script>
  const W=1080,H=1920,DUR=${dur};
  const world=document.getElementById('world'),bg=document.getElementById('bg');
  const cam={x:-24,y:32,s:1.08,bx:0};
  function applyCam(){world.style.transform='translate3d('+cam.x.toFixed(2)+'px,'+cam.y.toFixed(2)+'px,0) scale('+cam.s.toFixed(4)+')';bg.style.transform='translate3d('+cam.bx.toFixed(2)+'px,0,0)';}
  const tl=gsap.timeline({paused:true});
  tl.to(cam,{x:0,y:0,s:1.0,bx:-40,duration:0.8,ease:'power3.out',onUpdate:applyCam},0)
    .to('#stamp',{opacity:1,scale:1,duration:0.45,ease:'back.out(2)'},0.1)
    .to('#cardA',{opacity:1,y:-14,duration:0.55,ease:'power3.out'},0.2)
    .to('#line1',{opacity:1,duration:0.4},0.3)
    .to('.hl i',{scaleX:1,duration:0.4,ease:'power2.out'},0.55)
    .to('#star',{opacity:1,rotation:90,duration:0.9,ease:'back.out(1.7)'},0.4)
    .to(cam,{x:18,y:-16,s:1.04,bx:-80,duration:Math.max(0.5,DUR-0.8),ease:'sine.inOut',onUpdate:applyCam},0.8)
    .to({},{duration:.01},DUR);
  window.OPENER={W,H,DURATION:DUR,tl,ready:true,seek(t){tl.pause(t,false);applyCam();}};
  applyCam();
</script></body></html>`;
  }

  if (input.templateId === 'scoreboard_telemetry') {
    const lineHtml = splitHighlightSpan(headline, 'pill');
    return `<!doctype html>
<html lang="en">
<!-- Adapted from Bang Motion (https://github.com/bangtutorial/bang-motion) - MIT - Copyright (c) 2026 Bang Tutorial -->
<head><meta charset="utf-8"><style>
  html,body{margin:0;width:1080px;height:1920px;background:#06120e;overflow:hidden;font-family:system-ui,"Segoe UI",Arial,sans-serif;color:#f8fafc}
  #stage{position:relative;width:1080px;height:1920px;overflow:hidden;background:radial-gradient(circle at 30% 25%,#064e3b 0%,#06120e 72%)}
  #world{position:absolute;inset:0;transform-origin:540px 760px;will-change:transform}
  .grid{position:absolute;inset:-240px;background-image:linear-gradient(rgba(34,197,94,.12) 1px,transparent 1px),linear-gradient(90deg,rgba(34,197,94,.12) 1px,transparent 1px);background-size:64px 64px}
  .card{position:absolute;left:72px;top:310px;width:780px;padding:44px;border-radius:26px;background:rgba(6,24,18,.9);border:2px solid #22c55e;opacity:0}
  .live{display:inline-block;padding:8px 18px;border-radius:10px;background:#22c55e;color:#052e16;font-size:28px;font-weight:900;letter-spacing:.1em}
  .score{font-size:128px;font-weight:900;color:#4ade80;margin:16px 0 8px}
  .barWrap{width:100%;height:24px;border-radius:999px;background:rgba(255,255,255,.12);overflow:hidden;margin-top:16px}
  .barFill{width:78%;height:100%;background:linear-gradient(90deg,#22c55e,#eab308);transform:scaleX(0);transform-origin:0 50%}
  .line{position:absolute;left:72px;top:850px;width:780px;font-size:74px;font-weight:800;line-height:1.1;color:#fff;opacity:0}
  .hl.pill{position:relative;display:inline-block;padding:4px 16px}
  .hl.pill i{position:absolute;inset:0;border-radius:12px;background:#16a34a;z-index:-1;transform:scaleX(0);transform-origin:0 50%}
</style></head>
<body>
<div id="stage"><div id="world">
  <div class="grid" id="grid"></div>
  <div class="card" id="cardA">
    <div class="live">${badge}</div>
    <div class="score">${metric.value}</div>
    <div class="barWrap"><div class="barFill" id="fillA"></div></div>
  </div>
  <div class="line" id="line1">${lineHtml}</div>
</div></div>
<!-- GSAP_BUNDLE -->
<script>
  const W=1080,H=1920,DUR=${dur};
  const world=document.getElementById('world'),grid=document.getElementById('grid');
  const cam={x:-28,y:22,s:1.05,gx:0};
  function applyCam(){world.style.transform='translate3d('+cam.x.toFixed(2)+'px,'+cam.y.toFixed(2)+'px,0) scale('+cam.s.toFixed(4)+')';grid.style.transform='translate3d('+cam.gx.toFixed(2)+'px,0,0)';}
  const tl=gsap.timeline({paused:true});
  tl.to(cam,{x:0,y:0,s:1.0,gx:-40,duration:1.0,ease:'power2.out',onUpdate:applyCam},0)
    .to('#cardA',{opacity:1,y:-12,duration:0.6,ease:'power3.out'},0.15)
    .to('#fillA',{scaleX:1,duration:0.9,ease:'power2.out'},0.45)
    .to('#line1',{opacity:1,y:-12,duration:0.55,ease:'power3.out'},0.6)
    .to('.hl i',{scaleX:1,duration:0.45,ease:'power2.out'},0.95)
    .to(cam,{x:16,y:-16,s:1.03,gx:-80,duration:Math.max(0.5,DUR-1.0),ease:'sine.inOut',onUpdate:applyCam},1.0)
    .to({},{duration:.01},DUR);
  window.OPENER={W,H,DURATION:DUR,tl,ready:true,seek(t){tl.pause(t,false);applyCam();}};
  applyCam();
</script></body></html>`;
  }

  if (input.templateId === 'data_flow_diagram') {
    const [s1, s2, s3] = input.diagramSteps ?? deriveDiagramSteps(headline);
    return `<!doctype html>
<html lang="en">
<!-- Adapted from Bang Motion (https://github.com/bangtutorial/bang-motion) - MIT - Copyright (c) 2026 Bang Tutorial -->
<head><meta charset="utf-8"><style>
  html,body{margin:0;width:1080px;height:1920px;background:#0a111f;overflow:hidden;font-family:system-ui,"Segoe UI",Arial,sans-serif;color:#f8fafc}
  #stage{position:relative;width:1080px;height:1920px;overflow:hidden;background:radial-gradient(circle at 50% 35%,#172554 0%,#0a111f 75%)}
  #world{position:absolute;inset:0;transform-origin:540px 760px;will-change:transform}
  .grid{position:absolute;inset:-240px;background-image:radial-gradient(rgba(148,163,184,.22) 1.5px,transparent 1.5px);background-size:40px 40px}
  .kicker{position:absolute;left:72px;top:240px;font-size:32px;font-weight:800;letter-spacing:.14em;color:#38bdf8;text-transform:uppercase;opacity:0}
  .node{position:absolute;left:120px;width:680px;padding:34px 40px;border-radius:22px;background:rgba(15,23,42,.92);border:2px solid #38bdf8;font-size:46px;font-weight:800;color:#fff;box-shadow:0 20px 50px rgba(0,0,0,.45);opacity:0}
  svg.flows{position:absolute;left:120px;top:300px;width:680px;height:780px;overflow:visible}
  .line{position:absolute;left:72px;top:1140px;width:780px;font-size:58px;font-weight:800;line-height:1.12;color:#e2e8f0;opacity:0}
</style></head>
<body>
<div id="stage"><div id="world">
  <div class="grid" id="grid"></div>
  <div class="kicker" id="kicker">${badge}</div>
  <svg class="flows" viewBox="0 0 680 780">
    <path id="p1" d="M 340 130 L 340 280" fill="none" stroke="#38bdf8" stroke-width="6" stroke-dasharray="200" stroke-dashoffset="200"/>
    <path id="p2" d="M 340 420 L 340 570" fill="none" stroke="#22c55e" stroke-width="6" stroke-dasharray="200" stroke-dashoffset="200"/>
  </svg>
  <div class="node" id="n1" style="top:310px">1. ${escapeHtml(s1)}</div>
  <div class="node" id="n2" style="top:590px;border-color:#818cf8">2. ${escapeHtml(s2)}</div>
  <div class="node" id="n3" style="top:870px;border-color:#22c55e">3. ${escapeHtml(s3)}</div>
  <div class="line" id="line1">${escapeHtml(headline)}</div>
</div></div>
<!-- GSAP_BUNDLE -->
<script>
  const W=1080,H=1920,DUR=${dur};
  const world=document.getElementById('world'),grid=document.getElementById('grid');
  const cam={x:-20,y:24,s:1.05,gx:0};
  function applyCam(){world.style.transform='translate3d('+cam.x.toFixed(2)+'px,'+cam.y.toFixed(2)+'px,0) scale('+cam.s.toFixed(4)+')';grid.style.transform='translate3d('+cam.gx.toFixed(2)+'px,0,0)';}
  const tl=gsap.timeline({paused:true});
  tl.to(cam,{x:0,y:0,s:1.0,gx:-36,duration:1.1,ease:'power2.out',onUpdate:applyCam},0)
    .to('#kicker',{opacity:1,duration:0.45},0.1)
    .to('#n1',{opacity:1,y:-10,duration:0.5,ease:'power3.out'},0.2)
    .to('#p1',{strokeDashoffset:0,duration:0.45,ease:'power2.inOut'},0.5)
    .to('#n2',{opacity:1,y:-10,duration:0.5,ease:'power3.out'},0.75)
    .to('#p2',{strokeDashoffset:0,duration:0.45,ease:'power2.inOut'},1.05)
    .to('#n3',{opacity:1,y:-10,duration:0.5,ease:'power3.out'},1.3)
    .to('#line1',{opacity:1,y:-10,duration:0.55,ease:'power3.out'},1.55)
    .to(cam,{x:14,y:-18,s:1.03,gx:-68,duration:Math.max(0.5,DUR-1.1),ease:'sine.inOut',onUpdate:applyCam},1.1)
    .to({},{duration:.01},DUR);
  window.OPENER={W,H,DURATION:DUR,tl,ready:true,seek(t){tl.pause(t,false);applyCam();}};
  applyCam();
</script></body></html>`;
  }

  // Default: 'tech_hud'
  const lineHtml = splitHighlightSpan(headline, 'pill');
  return `<!doctype html>
<html lang="en">
<!-- Adapted from Bang Motion (https://github.com/bangtutorial/bang-motion) - MIT - Copyright (c) 2026 Bang Tutorial -->
<head><meta charset="utf-8"><style>
  html,body{margin:0;width:1080px;height:1920px;background:#070b14;overflow:hidden;font-family:system-ui,"Segoe UI",Arial,sans-serif;color:#f8fafc}
  #stage{position:relative;width:1080px;height:1920px;overflow:hidden;background:radial-gradient(circle at 30% 20%,#172554 0%,#070b14 68%)}
  #world{position:absolute;inset:0;transform-origin:540px 760px;will-change:transform}
  .grid{position:absolute;inset:-300px;background-image:radial-gradient(rgba(56,189,248,.22) 2px,transparent 2px);background-size:48px 48px}
  .card{position:absolute;left:72px;width:780px;top:340px;padding:48px;border-radius:28px;background:rgba(15,23,42,.88);border:2px solid rgba(56,189,248,.45);box-shadow:0 28px 80px rgba(0,0,0,.55);opacity:0}
  .metric{font-size:132px;font-weight:800;letter-spacing:-.04em;color:#38bdf8;line-height:1}
  .label{font-size:36px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:#94a3b8;margin-top:14px}
  .line{position:absolute;left:72px;width:780px;top:820px;font-size:74px;font-weight:800;line-height:1.08;color:#f8fafc;opacity:0}
  .hl.pill{position:relative;display:inline-block;padding:4px 18px;border-radius:14px;color:#fff}
  .hl.pill i{position:absolute;inset:0;border-radius:14px;background:#0284c7;z-index:-1;transform:scaleX(0);transform-origin:0 50%}
  svg.conn{position:absolute;left:72px;top:220px;width:820px;height:960px;overflow:visible}
</style></head>
<body>
<div id="stage"><div id="world">
  <div class="grid" id="grid"></div>
  <svg class="conn" viewBox="0 0 820 960">
    <path id="trace" d="M 40 480 L 40 60 L 760 60 L 760 120" fill="none" stroke="#38bdf8" stroke-width="6" stroke-linecap="round" stroke-dasharray="1300" stroke-dashoffset="1300"/>
  </svg>
  <div class="card" id="cardA">
    <div class="metric">${metric.value}</div>
    <div class="label">${badge}</div>
  </div>
  <div class="line" id="line1">${lineHtml}</div>
</div></div>
<!-- GSAP_BUNDLE -->
<script>
  const W=1080,H=1920,DUR=${dur};
  const world=document.getElementById('world'),grid=document.getElementById('grid');
  const cam={x:-40,y:30,scale:1.06,gx:0};
  function applyCam(){world.style.transform='translate3d('+cam.x.toFixed(2)+'px,'+cam.y.toFixed(2)+'px,0) scale('+cam.scale.toFixed(4)+')';grid.style.transform='translate3d('+cam.gx.toFixed(2)+'px,0,0)';}
  const tl=gsap.timeline({paused:true});
  tl.set('#cardA',{y:40,opacity:0},0)
    .to(cam,{x:0,y:0,scale:1.0,gx:-36,duration:1.1,ease:'power2.out',onUpdate:applyCam},0)
    .to('#cardA',{y:0,opacity:1,duration:0.7,ease:'power3.out'},0.15)
    .to('#trace',{strokeDashoffset:0,duration:1.0,ease:'power2.inOut'},0.3)
    .to('#line1',{y:-12,opacity:1,duration:0.6,ease:'power3.out'},0.65)
    .to('.hl i',{scaleX:1,duration:0.45,ease:'power2.out'},0.95)
    .to(cam,{x:14,y:-18,scale:1.035,gx:-72,duration:Math.max(0.5,DUR-1.1),ease:'sine.inOut',onUpdate:applyCam},1.1)
    .to({},{duration:.01},DUR);
  window.OPENER={W,H,DURATION:DUR,tl,ready:true,seek(t){tl.pause(t,false);applyCam();}};
  applyCam();
</script></body></html>`;
}
