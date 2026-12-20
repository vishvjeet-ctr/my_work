import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, { Browser, Page } from 'puppeteer';
import { keyOutStudioPortraitBackdrop } from './portraitKeyer.js';
import { EpisodeScene } from './storyIntelligence.js';

export interface SceneSpeakerTimelineSegment {
  speakerId: string;
  startMs: number;
  endMs: number;
  emotion?: string;
  envelopes: number[]; // one normalized RMS value (0..1) per frame within [startMs, endMs]
}

export interface ArticulatedCharacterInput {
  characterId: string;
  name: string;
  cutoutPngPath: string;
}

export interface ArticulatedSceneRenderParams {
  ffmpegPath: string;
  scene: EpisodeScene;
  backgroundPath: string;
  characters: ArticulatedCharacterInput[];
  speakerSegments: SceneSpeakerTimelineSegment[];
  outputMp4Path: string;
  durationMs: number;
  fps?: number;
  width?: number;
  height?: number;
}

/**
 * Parses a PCM WAV file into per-frame normalized RMS amplitudes (0..1) for audio-synced
 * mouth articulation and conversational gesture beats.
 */
export function extractWavFrameEnvelopes(
  wavBuf: Buffer,
  fps: number,
  expectedDurationMs: number
): number[] {
  const durationSec = Math.max(0.2, expectedDurationMs / 1000);
  const totalFrames = Math.max(1, Math.ceil(durationSec * fps));

  let offset = 12;
  let sampleRate = 24000;
  let bitsPerSample = 16;
  let channels = 1;
  let dataStart = 44;
  let dataLen = Math.max(0, wavBuf.length - 44);

  while (offset + 8 <= wavBuf.length) {
    const chunkId = wavBuf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = wavBuf.readUInt32LE(offset + 4);
    if (chunkId === 'fmt ') {
      channels = Math.max(1, wavBuf.readUInt16LE(offset + 10));
      sampleRate = Math.max(8000, wavBuf.readUInt32LE(offset + 12));
      bitsPerSample = Math.max(8, wavBuf.readUInt16LE(offset + 22));
    } else if (chunkId === 'data') {
      dataStart = offset + 8;
      dataLen = Math.min(chunkSize, Math.max(0, wavBuf.length - dataStart));
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8)) * channels;
  const totalSamples = Math.floor(dataLen / bytesPerSample);
  const samplesPerFrame = Math.max(1, Math.floor(sampleRate / fps));
  const out: number[] = new Array(totalFrames).fill(0);

  for (let f = 0; f < totalFrames; f++) {
    const s0 = Math.min(totalSamples, f * samplesPerFrame);
    const s1 = Math.min(totalSamples, s0 + samplesPerFrame);
    let sumSq = 0;
    let count = 0;
    for (let s = s0; s < s1; s++) {
      const bp = dataStart + s * bytesPerSample;
      if (bp + 2 <= wavBuf.length) {
        const v = wavBuf.readInt16LE(bp) / 32768;
        sumSq += v * v;
        count++;
      }
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    out[f] = Math.min(1, rms * 4.6);
  }
  return out;
}

/**
 * Ensures a transparent foreground cutout PNG exists for a character reference portrait.
 */
export async function ensureCharacterCutoutPng(portraitPngPath: string): Promise<string> {
  const cutoutPath = portraitPngPath.replace(/\.png$/i, '_cutout.png');
  if (existsSync(cutoutPath)) {
    return cutoutPath;
  }
  if (!existsSync(portraitPngPath)) {
    throw new Error(`Missing character portrait for cutout: ${portraitPngPath}`);
  }
  await keyOutStudioPortraitBackdrop(portraitPngPath, cutoutPath);
  return cutoutPath;
}

const ARTICULATED_STAGE_HTML = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><style>body{margin:0;background:#000;overflow:hidden;}</style></head>
<body>
<canvas id="out" width="720" height="1280"></canvas>
<script>
function loadImg(src) {
  return new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error('Failed to decode scene asset image'));
    i.src = src;
  });
}

function smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function rotatePt(px, py, ox, oy, ang, aspect) {
  const dx = (px - ox) * aspect;
  const dy = py - oy;
  const c = Math.cos(ang), s = Math.sin(ang);
  return [ox + (dx * c - dy * s) / aspect, oy + dx * s + dy * c];
}

function analyzeCharacter(img) {
  const c = document.createElement('canvas');
  c.width = img.width;
  c.height = img.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const d = ctx.getImageData(0, 0, c.width, c.height).data;

  let minX = c.width, maxX = 0, minY = c.height, maxY = 0;
  for (let y = 0; y < c.height; y++) {
    for (let x = 0; x < c.width; x++) {
      if (d[(y * c.width + x) * 4 + 3] > 24) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const bw = Math.max(16, maxX - minX + 1);
  const bh = Math.max(16, maxY - minY + 1);
  const norm = document.createElement('canvas');
  norm.width = bw;
  norm.height = bh;
  const nctx = norm.getContext('2d');
  nctx.drawImage(c, minX, minY, bw, bh, 0, 0, bw, bh);
  const nd = nctx.getImageData(0, 0, bw, bh).data;

  let sumHx = 0, cntHx = 0;
  for (let y = Math.round(bh * 0.12); y < Math.round(bh * 0.28); y++) {
    for (let x = 0; x < bw; x++) {
      if (nd[(y * bw + x) * 4 + 3] > 40) { sumHx += x; cntHx++; }
    }
  }
  const headCx = cntHx ? sumHx / cntHx / bw : 0.5;

  const findDarkEye = (x0Ratio, x1Ratio) => {
    const x0 = Math.max(0, Math.round(bw * x0Ratio));
    const x1 = Math.min(bw - 1, Math.round(bw * x1Ratio));
    const y0 = Math.round(bh * 0.10);
    const y1 = Math.round(bh * 0.24);
    let bx = (x0 + x1) / 2, by = bh * 0.18, best = 1e9;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = (y * bw + x) * 4;
        if (nd[i + 3] < 120) continue;
        const lum = nd[i] * 0.3 + nd[i + 1] * 0.59 + nd[i + 2] * 0.11;
        if (lum < best) { best = lum; bx = x; by = y; }
      }
    }
    return { u: bx / bw, v: by / bh };
  };

  const leftEye = findDarkEye(headCx - 0.16, headCx - 0.03);
  const rightEye = findDarkEye(headCx + 0.03, headCx + 0.16);
  const eyeV = (leftEye.v + rightEye.v) / 2;

  let mouthV = eyeV + 0.078;
  let bestMouthScore = -1;
  const mx0 = Math.max(0, Math.round((headCx - 0.045) * bw));
  const mx1 = Math.min(bw - 1, Math.round((headCx + 0.045) * bw));
  for (let y = Math.round((eyeV + 0.04) * bh); y <= Math.min(bh - 1, Math.round((eyeV + 0.115) * bh)); y++) {
    let dark = 0;
    for (let x = mx0; x <= mx1; x++) {
      const i = (y * bw + x) * 4;
      if (nd[i + 3] > 120) {
        dark += (255 - (nd[i] * 0.3 + nd[i + 1] * 0.59 + nd[i + 2] * 0.11));
      }
    }
    if (dark > bestMouthScore) { bestMouthScore = dark; mouthV = y / bh; }
  }

  return {
    canvas: norm,
    bw,
    bh,
    headCx,
    leftEye: { u: leftEye.u, v: eyeV },
    rightEye: { u: rightEye.u, v: eyeV },
    mouth: { u: headCx, v: mouthV },
  };
}

function createWebGlCharRenderer(w, h) {
  const glCanvas = document.createElement('canvas');
  glCanvas.width = w;
  glCanvas.height = h;
  const gl = glCanvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: true });
  if (!gl) throw new Error('WebGL context unavailable in Puppeteer');

  const vsSrc = \`
    attribute vec2 aPos;
    attribute vec2 aUv;
    varying vec2 vUv;
    void main() {
      gl_Position = vec4(aPos * 2.0 - 1.0, 0.0, 1.0);
      gl_Position.y = -gl_Position.y;
      vUv = aUv;
    }
  \`;
  const fsSrc = \`
    precision mediump float;
    varying vec2 vUv;
    uniform sampler2D uTex;
    uniform vec2 uLeftEye;
    uniform vec2 uRightEye;
    uniform vec2 uMouth;
    uniform float uBlink;
    uniform float uMouthOpen;
    uniform float uGazeX;

    void main() {
      vec2 uv = vUv;
      // Eye iris glance shift
      float dl = length((uv - uLeftEye) / vec2(0.036, 0.022));
      float dr = length((uv - uRightEye) / vec2(0.036, 0.022));
      if (dl < 1.0) uv.x -= uGazeX * 0.011 * (1.0 - dl);
      if (dr < 1.0) uv.x -= uGazeX * 0.011 * (1.0 - dr);

      // Eyelid blink squeeze
      float lashAlpha = 0.0;
      if (uBlink > 0.02) {
        vec2 el = (uv - uLeftEye) / vec2(0.052, 0.028);
        vec2 er = (uv - uRightEye) / vec2(0.052, 0.028);
        float dMin = min(length(el), length(er));
        if (dMin < 1.0) {
          float fall = 1.0 - dMin;
          vec2 eCenter = length(el) < length(er) ? uLeftEye : uRightEye;
          uv.y = eCenter.y + (uv.y - eCenter.y) / max(0.10, 1.0 - 0.90 * uBlink * fall);
          if (abs(uv.y - eCenter.y) < 0.0045 * uBlink) {
            lashAlpha = 0.80 * uBlink * fall;
          }
        }
      }

      // Speech lip cavity modulation (horizontal oval synced to speech amplitude)
      float cavityAlpha = 0.0;
      if (uMouthOpen > 0.05) {
        vec2 mRel = (uv - (uMouth + vec2(0.0, 0.004))) / vec2(0.034, 0.010 * uMouthOpen + 0.002);
        float mDist = length(mRel);
        if (mDist < 1.0) {
          cavityAlpha = (1.0 - smoothstep(0.35, 1.0, mDist)) * min(0.86, uMouthOpen * 0.95);
        }
      }

      vec4 col = texture2D(uTex, clamp(uv, 0.0, 1.0));
      if (lashAlpha > 0.0) {
        col.rgb = mix(col.rgb, vec3(0.12, 0.07, 0.06) * col.a, lashAlpha);
      }
      if (cavityAlpha > 0.0 && col.a > 0.2) {
        col.rgb = mix(col.rgb, vec3(0.24, 0.06, 0.09) * col.a, cavityAlpha);
      }
      gl_FragColor = col;
    }
  \`;

  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
  gl.linkProgram(prog);
  gl.useProgram(prog);

  const cols = 20, rows = 34;
  const baseUvs = new Float32Array((cols + 1) * (rows + 1) * 2);
  let k = 0;
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      baseUvs[k++] = c / cols;
      baseUvs[k++] = r / rows;
    }
  }
  const indices = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      const b = a + 1;
      const d = (r + 1) * (cols + 1) + c;
      const e = d + 1;
      indices.push(a, b, d, b, e, d);
    }
  }

  const posBuf = gl.createBuffer();
  const uvBuf = gl.createBuffer();
  const idxBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
  gl.bufferData(gl.ARRAY_BUFFER, baseUvs, gl.STATIC_DRAW);
  const aUvLoc = gl.getAttribLocation(prog, 'aUv');
  gl.enableVertexAttribArray(aUvLoc);
  gl.vertexAttribPointer(aUvLoc, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);

  const uLeftEye = gl.getUniformLocation(prog, 'uLeftEye');
  const uRightEye = gl.getUniformLocation(prog, 'uRightEye');
  const uMouth = gl.getUniformLocation(prog, 'uMouth');
  const uBlink = gl.getUniformLocation(prog, 'uBlink');
  const uMouthOpen = gl.getUniformLocation(prog, 'uMouthOpen');
  const uGazeX = gl.getUniformLocation(prog, 'uGazeX');
  const posArray = new Float32Array(baseUvs.length);

  function createTex(canvas) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    return t;
  }

  function renderChar(charInfo, tex, opts) {
    const { cx, groundY, heightPx, t, speechAmp, isSpeaking, gazeDir, isWalking, phaseOffset } = opts;
    const aspect = charInfo.bw / charInfo.bh;
    const charW = heightPx * aspect;
    const charH = heightPx;
    const leftNorm = (cx - charW * 0.5) / w;
    const topNorm = (groundY - charH) / h;
    const wNorm = charW / w;
    const hNorm = charH / h;

    const breath = Math.sin(t * 2.8 + phaseOffset) * 0.018;
    const headAng = isSpeaking
      ? Math.sin(t * 6.8 + phaseOffset) * (0.065 + speechAmp * 0.095)
      : Math.sin(t * 1.6 + phaseOffset) * 0.045;
    const headTurn = gazeDir * 0.016 + (isSpeaking ? Math.sin(t * 3.4) * 0.010 : 0);

    const gSpeed = isSpeaking ? 5.2 : (isWalking ? 5.0 : 1.9);
    const gAmp = isSpeaking ? Math.min(0.14, 0.09 + speechAmp * 0.08) : (isWalking ? 0.11 : 0.04);
    const lArmAng = Math.sin(t * gSpeed + phaseOffset) * gAmp + (isSpeaking ? -0.06 : 0);
    const rArmAng = -Math.cos(t * (gSpeed * 0.92) + phaseOffset) * (gAmp * 0.95) + (isSpeaking ? 0.06 : 0);

    const walkPh = t * 5.8 + phaseOffset;
    const lLegAng = isWalking ? Math.sin(walkPh) * 0.20 : Math.sin(t * 1.5 + phaseOffset) * 0.05;
    const rLegAng = isWalking ? -Math.sin(walkPh) * 0.20 : -Math.sin(t * 1.5 + phaseOffset) * 0.05;
    const hipSway = Math.sin(t * 1.5 + phaseOffset) * 0.015;
    const stepLift = isWalking ? Math.abs(Math.sin(walkPh)) * 0.015 : Math.abs(Math.sin(t * 1.8 + phaseOffset)) * 0.004;

    for (let i = 0; i < baseUvs.length; i += 2) {
      const u = baseUvs[i], v = baseUvs[i + 1];
      let du = u, dv = v;

      // 1. Ribcage breathing & grounded weight shift
      const wTorso = smoothstep(0.28, 0.36, v) * (1 - smoothstep(0.58, 0.68, v));
      dv -= breath * 0.50 * wTorso + stepLift;
      du += (u - 0.5) * breath * 0.70 * wTorso + hipSway * smoothstep(0.36, 0.65, v) * (1 - smoothstep(0.76, 0.96, v));

      // 2. Head tilt, nod & conversational glance
      const wHead = 1 - smoothstep(0.27, 0.36, v);
      if (wHead > 0.001) {
        const [rx, ry] = rotatePt(du, dv, charInfo.headCx, 0.33, headAng, aspect);
        du = du + (rx - du) * wHead + headTurn * wHead * (1 - smoothstep(0.05, 0.30, v));
        dv = dv + (ry - dv) * wHead + (isSpeaking ? speechAmp * 0.008 * wHead : 0);
      }

      // 3. Left & Right Arm / Hand gestures (outward-biased rotation so chest mesh never self-intersects)
      const wLArm = (1 - smoothstep(0.15, 0.30, u)) * smoothstep(0.28, 0.36, v) * (1 - smoothstep(0.58, 0.68, v));
      if (wLArm > 0.001) {
        const [rx, ry] = rotatePt(du, dv, 0.24, 0.34, Math.min(0.06, lArmAng), aspect);
        du += (rx - du) * wLArm - (isSpeaking ? 0.022 * Math.abs(Math.sin(t * 4.8 + phaseOffset)) * wLArm : 0);
        dv += (ry - dv) * wLArm - (isSpeaking ? 0.026 * Math.abs(Math.sin(t * 4.8 + phaseOffset)) * wLArm : 0);
      }
      const wRArm = smoothstep(0.70, 0.85, u) * smoothstep(0.28, 0.36, v) * (1 - smoothstep(0.58, 0.68, v));
      if (wRArm > 0.001) {
        const [rx, ry] = rotatePt(du, dv, 0.76, 0.34, Math.max(-0.06, rArmAng), aspect);
        du += (rx - du) * wRArm + (isSpeaking ? 0.022 * Math.abs(Math.cos(t * 4.4 + phaseOffset)) * wRArm : 0);
        dv += (ry - dv) * wRArm - (isSpeaking ? 0.026 * Math.abs(Math.cos(t * 4.4 + phaseOffset)) * wRArm : 0);
      }

      // 4. Lower legs & boots below hip/groin (v > 0.65)
      const wLegV = smoothstep(0.64, 0.76, v);
      if (wLegV > 0.001) {
        const wLeft = (1 - smoothstep(0.45, 0.52, u)) * wLegV;
        const wRight = smoothstep(0.48, 0.55, u) * wLegV;
        if (wLeft > 0.001) {
          const [rx, ry] = rotatePt(du, dv, 0.40, 0.62, lLegAng, aspect);
          du += (rx - du) * wLeft;
          dv += (ry - dv) * wLeft - (isWalking ? Math.max(0, Math.sin(walkPh)) * 0.032 * wLeft : 0);
        }
        if (wRight > 0.001) {
          const [rx, ry] = rotatePt(du, dv, 0.60, 0.62, rLegAng, aspect);
          du += (rx - du) * wRight;
          dv += (ry - dv) * wRight - (isWalking ? Math.max(0, -Math.sin(walkPh)) * 0.032 * wRight : 0);
        }
      }

      posArray[i] = leftNorm + du * wNorm;
      posArray[i + 1] = topNorm + dv * hNorm;
    }

    // Periodic blink + occasional quick blink
    const blinkCycle = (t + phaseOffset * 0.65) % 2.6;
    const blinkAmt = blinkCycle < 0.18 ? Math.sin((blinkCycle / 0.18) * Math.PI) : 0;
    const mouthOpen = isSpeaking ? Math.min(1, speechAmp * 1.30) : 0;

    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform2f(uLeftEye, charInfo.leftEye.u, charInfo.leftEye.v);
    gl.uniform2f(uRightEye, charInfo.rightEye.u, charInfo.rightEye.v);
    gl.uniform2f(uMouth, charInfo.mouth.u, charInfo.mouth.v);
    gl.uniform1f(uBlink, blinkAmt);
    gl.uniform1f(uMouthOpen, mouthOpen);
    gl.uniform1f(uGazeX, gazeDir);

    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, posArray, gl.DYNAMIC_DRAW);
    const aPosLoc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPosLoc);
    gl.vertexAttribPointer(aPosLoc, 2, gl.FLOAT, false, 0, 0);
    gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
    return glCanvas;
  }

  return { createTex, renderChar };
}

window.__STAGE_GLR = null;
window.__SCENE = null;

window.initArticulatedScene = async function(cfg) {
  const out = document.getElementById('out');
  out.width = cfg.width;
  out.height = cfg.height;
  if (!window.__STAGE_GLR) {
    window.__STAGE_GLR = createWebGlCharRenderer(cfg.width, cfg.height);
  }
  const glr = window.__STAGE_GLR;
  const bg = await loadImg(cfg.bgDataUrl);
  const chars = [];
  for (const ch of cfg.characters) {
    const img = await loadImg(ch.dataUrl);
    const info = analyzeCharacter(img);
    chars.push({
      characterId: ch.characterId,
      info,
      tex: glr.createTex(info.canvas),
      phaseOffset: chars.length * 1.35 + 0.25,
    });
  }
  // Deterministic atmospheric particles (rain or embers/dust)
  const particles = Array.from({ length: 42 }, (_, idx) => ({
    x: ((idx * 197) % 1000) / 1000,
    y: ((idx * 353) % 1000) / 1000,
    speed: 0.35 + ((idx * 71) % 100) / 120,
    size: 1.5 + (idx % 3),
  }));
  window.__SCENE = { cfg, bg, chars, particles, glr };
  return true;
};

window.renderArticulatedFrame = function(frameIdx) {
  const s = window.__SCENE;
  const { cfg, bg, chars, particles, glr } = s;
  const out = document.getElementById('out');
  const ctx = out.getContext('2d');
  const W = cfg.width, H = cfg.height;
  const t = frameIdx / cfg.fps;
  const tMs = t * 1000;
  const p = Math.min(1, t / Math.max(0.1, cfg.durationSec));

  // Find active speaking segment + amplitude at time tMs
  let activeSpeakerId = null;
  let speechAmp = 0;
  for (const seg of cfg.speakerSegments) {
    if (tMs >= seg.startMs && tMs <= seg.endMs) {
      activeSpeakerId = seg.speakerId;
      const localFrame = Math.floor(((tMs - seg.startMs) / 1000) * cfg.fps);
      speechAmp = seg.envelopes[Math.min(seg.envelopes.length - 1, Math.max(0, localFrame))] || 0;
      break;
    }
  }

  // Background parallax motion matching camera choreography
  ctx.clearRect(0, 0, W, H);
  let zoom = 1.08;
  let panXRatio = 0.5;
  let panYRatio = 0.5;
  switch (cfg.movement) {
    case 'push_in': zoom = 1.04 + 0.12 * p; break;
    case 'pull_back': zoom = 1.16 - 0.11 * p; break;
    case 'pan_left': panXRatio = 1 - p; break;
    case 'pan_right': panXRatio = p; break;
    case 'tilt_up': panYRatio = 1 - p; break;
    case 'tilt_down': panYRatio = p; break;
    case 'tracking': panXRatio = p; panYRatio = 0.35; break;
    default:
      panXRatio = 0.5 + 0.35 * Math.sin(p * Math.PI);
      panYRatio = 0.5 - 0.25 * Math.cos(p * Math.PI);
      break;
  }
  const bgW = W * zoom;
  const bgH = H * zoom;
  ctx.drawImage(bg, -(bgW - W) * panXRatio, -(bgH - H) * panYRatio, bgW, bgH);

  // Subtle floor shadow gradient so characters stand grounded above safe subtitle band
  const floorGrad = ctx.createLinearGradient(0, H * 0.62, 0, H);
  floorGrad.addColorStop(0, 'rgba(6,12,24,0)');
  floorGrad.addColorStop(1, 'rgba(6,12,24,0.72)');
  ctx.fillStyle = floorGrad;
  ctx.fillRect(0, H * 0.62, W, H * 0.38);

  const isWalkingScene = cfg.movement === 'tracking' || cfg.movement === 'push_in';
  const count = chars.length;
  const shot = String(cfg.shotType || 'medium').toLowerCase();
  const isCloseUp = shot === 'close_up' || shot === 'reaction' || shot === 'closeup';
  const isOTS = shot === 'over_the_shoulder' || shot === 'two_shot_confrontation';
  const isLowAngle = shot === 'low_angle';
  const isReveal = shot === 'cinematic_reveal' || shot === 'wide_establishing';

  // Close-up: true chest/shoulders-up framing (legs clipped cleanly off-bottom)
  const groundY = isCloseUp
    ? Math.round(H * 1.48)
    : isOTS
    ? Math.round(H * 0.96)
    : isLowAngle
    ? Math.round(H * 0.93)
    : Math.round(H * 0.82);
  const charHeight = isCloseUp
    ? Math.round(H * 1.32)
    : isOTS
    ? Math.round(H * 0.64)
    : isLowAngle
    ? Math.round(H * (count === 1 ? 0.68 : 0.60))
    : isReveal
    ? Math.round(H * (count === 1 ? 0.50 : 0.46))
    : Math.round(H * (count === 1 ? 0.54 : 0.49));

  chars.forEach((ch, idx) => {
    const isSpeaking = activeSpeakerId
      ? ch.characterId === activeSpeakerId
      : (count === 1 || idx === (Math.floor(t / 2.2) % count));

    // In close-up/reaction shots, focus purely on the active speaker cleanly (no background miniature dolls)
    if (isCloseUp && count >= 2 && !isSpeaking) {
      return;
    }

    let cx = count === 1
      ? Math.round(W * (0.50 + Math.sin(t * 0.7) * 0.02))
      : Math.round(W * (idx === 0 ? 0.28 : 0.72));
    let scaleBoost = isSpeaking ? 1.03 : 0.98;

    if (isCloseUp) {
      cx = Math.round(W * (0.50 + Math.sin(t * 0.8) * 0.015));
      scaleBoost = 1.0;
    } else if (isOTS && count >= 2) {
      // Proportional knees-up confrontation framing (keep adult body heights realistic)
      cx = Math.round(W * (idx === 0 ? 0.30 : 0.70));
      scaleBoost = isSpeaking ? 1.05 : 0.95;
    } else if (isLowAngle) {
      scaleBoost = isSpeaking ? 1.06 : 0.96;
    } else if (isReveal && count >= 2) {
      cx = Math.round(W * (idx === 0 ? 0.26 : 0.74));
      scaleBoost = isSpeaking ? 1.03 : 0.97;
    }

    const gazeDir = count === 1
      ? Math.sin(t * 1.1) * 0.8
      : (idx === 0 ? 0.85 : -0.85);

    // Grounded contact shadow
    const sg = ctx.createRadialGradient(cx, groundY - 4, 8, cx, groundY - 4, W * 0.16);
    sg.addColorStop(0, 'rgba(0,0,0,0.58)');
    sg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = sg;
    ctx.beginPath();
    ctx.ellipse(cx, groundY - 4, W * 0.16, W * 0.032, 0, 0, Math.PI * 2);
    ctx.fill();

    const layer = glr.renderChar(ch.info, ch.tex, {
      cx,
      groundY,
      heightPx: charHeight * scaleBoost,
      t,
      speechAmp: isSpeaking ? speechAmp : 0,
      isSpeaking,
      gazeDir,
      isWalking: isWalkingScene,
      phaseOffset: ch.phaseOffset,
    });
    ctx.drawImage(layer, 0, 0);
  });

  // Atmospheric weather particles (rain / embers / mist motes)
  ctx.save();
  if (cfg.atmosphere === 'rain') {
    ctx.strokeStyle = 'rgba(190, 220, 255, 0.34)';
    ctx.lineWidth = 1.6;
    particles.forEach((pt) => {
      const px = ((pt.x + t * 0.12) % 1) * W;
      const py = ((pt.y + t * pt.speed * 1.6) % 1) * H;
      ctx.beginPath();
      ctx.moveTo(px, py);
      ctx.lineTo(px - 6, py + 24);
      ctx.stroke();
    });
  } else {
    ctx.fillStyle = cfg.atmosphere === 'warm_glow'
      ? 'rgba(255, 200, 120, 0.36)'
      : 'rgba(165, 215, 255, 0.30)';
    particles.forEach((pt) => {
      const px = ((pt.x + Math.sin(t * 0.8 + pt.y * 6) * 0.02 + 1) % 1) * W;
      const py = ((pt.y - t * pt.speed * 0.14 + 10) % 1) * H;
      ctx.beginPath();
      ctx.arc(px, py, pt.size, 0, Math.PI * 2);
      ctx.fill();
    });
  }
  ctx.restore();

  return out.toDataURL('image/jpeg', 0.90);
};
</script>
</body>
</html>`;

export interface ArticulatedBrowserSession {
  renderScene(params: ArticulatedSceneRenderParams): Promise<void>;
  close(): Promise<void>;
}

/**
 * Opens a single shared headless Chromium WebGL/Canvas2D session so all scenes in an episode
 * animate characters cleanly without repeated browser launch overhead.
 */
export async function createArticulatedPuppetSession(): Promise<ArticulatedBrowserSession> {
  const executableOverride = process.env.PUPPETEER_EXECUTABLE_PATH?.trim() || undefined;
  const browser: Browser = await puppeteer.launch({
    headless: executableOverride ? true : 'shell',
    ...(executableOverride ? { executablePath: executableOverride } : {}),
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
    ],
  });

  const page: Page = await browser.newPage();
  const canvasW = 720;
  const canvasH = 1280;
  await page.setViewport({ width: canvasW, height: canvasH });
  await page.setContent(ARTICULATED_STAGE_HTML, { waitUntil: 'domcontentloaded' });

  let sessionQueue: Promise<void> = Promise.resolve();
  const withSessionLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = sessionQueue;
    let release!: () => void;
    sessionQueue = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  return {
    async renderScene(params: ArticulatedSceneRenderParams): Promise<void> {
      return withSessionLock(async () => {
        const fps = params.fps ?? 30;
      const outW = params.width ?? 1080;
      const outH = params.height ?? 1920;
      const durationSec = Math.max(2, params.durationMs / 1000);
      const totalFrames = Math.max(2, Math.round(durationSec * fps));

      await mkdir(path.dirname(params.outputMp4Path), { recursive: true });
      const tmpMp4 = `${params.outputMp4Path}.tmp.mp4`;
      await rm(tmpMp4, { force: true }).catch(() => undefined);

      const bgBuf = await readFile(params.backgroundPath);
      const charPayloads = await Promise.all(
        params.characters.slice(0, 2).map(async (ch) => {
          const buf = await readFile(ch.cutoutPngPath);
          return {
            characterId: ch.characterId,
            dataUrl: `data:image/png;base64,${buf.toString('base64')}`,
          };
        })
      );

      await page.evaluate(
        (cfg) =>
          (
            globalThis as unknown as { initArticulatedScene: (c: unknown) => Promise<boolean> }
          ).initArticulatedScene(cfg),
        {
          width: canvasW,
          height: canvasH,
          fps,
          durationSec,
          movement: params.scene.cameraMovement,
          shotType: params.scene.shotType,
          atmosphere: params.scene.lightingAtmosphere,
          bgDataUrl: `data:image/png;base64,${bgBuf.toString('base64')}`,
          characters: charPayloads,
          speakerSegments: params.speakerSegments,
        }
      );

      const ff = spawn(params.ffmpegPath, [
        '-y',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        '-framerate',
        String(fps),
        '-i',
        'pipe:0',
        '-vf',
        `scale=${outW}:${outH}:flags=lanczos,setsar=1,format=yuv420p`,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '18',
        '-an',
        tmpMp4,
      ]);

      let ffStderr = '';
      ff.stderr.on('data', (chunk) => {
        ffStderr += chunk.toString();
      });

      try {
        for (let i = 0; i < totalFrames; i++) {
          const dataUrl = await page.evaluate(
            (idx) =>
              (
                globalThis as unknown as { renderArticulatedFrame: (n: number) => string }
              ).renderArticulatedFrame(idx),
            i
          );
          const jpgBuf = Buffer.from(dataUrl.slice('data:image/jpeg;base64,'.length), 'base64');
          if (!ff.stdin.write(jpgBuf)) {
            await new Promise<void>((resolve) => ff.stdin.once('drain', resolve));
          }
        }
        ff.stdin.end();
        const code = await new Promise<number>((resolve, reject) => {
          ff.on('error', reject);
          ff.on('close', (c) => resolve(c ?? 1));
        });
        if (code !== 0) {
          throw new Error(`FFmpeg articulated encode failed (${code}): ${ffStderr.slice(-400)}`);
        }
        await rename(tmpMp4, params.outputMp4Path);
      } finally {
        await rm(tmpMp4, { force: true }).catch(() => undefined);
      }
      });
    },

    async close(): Promise<void> {
      await browser.close().catch(() => undefined);
    },
  };
}
