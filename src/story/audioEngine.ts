import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TTSAdapter } from '../adapters/interfaces.js';
import { ICharacterAsset } from '../db/models/index.js';
import { buildDurationProportionalCues } from '../pipeline/subtitles.js';
import { ObjectStorageProvider } from '../storage/interfaces.js';
import { ObjectKeys } from '../storage/objectKeys.js';
import { SubtitleCue } from '../types/pipeline.js';
import { runBinary } from '../utils/processRunner.js';
import { EpisodeScene } from './storyIntelligence.js';
import { STORY_GEMINI_VOICE_MAP, STORY_KOKORO_VOICE_MAP } from './visualEngine.js';

export interface EpisodeAudioTrackRecord {
  kind: 'speech' | 'sfx' | 'music';
  sceneId?: string;
  speakerId?: string;
  voiceUsed?: string;
  cueName: string;
  localPath: string;
  storageKey?: string;
  durationMs: number;
  licenseType: string;
  isOriginalOrRoyaltyFree: boolean;
  isMock: boolean;
  checksumSha256: string;
}

export interface EpisodeAudioBundle {
  speechPerScenePaths: Map<string, string>;
  sceneDurationsMs: Map<string, number>;
  subtitleCues: SubtitleCue[];
  totalSpeechDurationMs: number;
  sfxTracks: Array<{ sceneId: string; startMs: number; path: string; cue: string }>;
  musicStemPath: string;
  audioRecords: EpisodeAudioTrackRecord[];
}

async function probeAudioDurationMs(ffprobePath: string, wavPath: string): Promise<number> {
  const probe = await runBinary(ffprobePath, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    wavPath,
  ]);
  if (probe.exitCode !== 0) {
    throw new Error(`ffprobe audio check failed for ${wavPath}: ${probe.stderr}`);
  }
  const parsed = JSON.parse(probe.stdout) as {
    streams?: Array<{ codec_type?: string }>;
    format?: { duration?: string };
  };
  if (!parsed.streams?.some((s) => s.codec_type === 'audio')) {
    throw new Error(`Missing audio stream in ${wavPath}`);
  }
  const durMs = Math.round(Number(parsed.format?.duration ?? 0) * 1000);
  if (durMs <= 0) {
    throw new Error(`Zero-duration audio in ${wavPath}`);
  }
  return durMs;
}

async function normalizeTo48kStereoWav(
  ffmpegPath: string,
  inputPath: string,
  outputPath: string,
  pitchSemitones = 0
): Promise<void> {
  const pitchFactor = Math.pow(2, pitchSemitones / 12);
  const filter =
    Math.abs(pitchSemitones) >= 0.1
      ? `aresample=48000,asetrate=48000*${pitchFactor.toFixed(4)},aresample=48000,atempo=${(1 / pitchFactor).toFixed(4)},aformat=sample_fmts=fltp:channel_layouts=stereo`
      : `aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo`;

  const res = await runBinary(ffmpegPath, [
    '-y',
    '-i',
    inputPath,
    '-af',
    filter,
    '-ac',
    '2',
    '-ar',
    '48000',
    '-c:a',
    'pcm_s16le',
    outputPath,
  ]);
  if (res.exitCode !== 0) {
    throw new Error(`FFmpeg audio normalize failed: ${res.stderr.slice(-300)}`);
  }
}

/**
 * Generates an original procedural royalty-free SFX WAV via FFmpeg synthesis (zero Content ID risk).
 */
export async function generateProceduralSfxWav(params: {
  ffmpegPath: string;
  cue: string;
  outputPath: string;
}): Promise<void> {
  await mkdir(path.dirname(params.outputPath), { recursive: true });
  let filterExpr = `aevalsrc='0.18*sin(2*PI*140*t)*exp(-4*t)':s=48000:d=0.6`;

  switch (params.cue) {
    case 'footsteps':
      filterExpr = `aevalsrc='0.22*sin(2*PI*95*t)*exp(-18*mod(t,0.35))':s=48000:d=1.2`;
      break;
    case 'door_creak':
      filterExpr = `aevalsrc='0.16*sin(2*PI*(220+160*t)*t)*sin(2*PI*6*t)*exp(-1.5*t)':s=48000:d=1.0`;
      break;
    case 'rain_ambience':
    case 'wind':
      filterExpr = `anoisesrc=c=pink:r=48000:a=0.05:d=3.0,lowpass=f=1100,afade=t=in:st=0:d=0.4,afade=t=out:st=2.5:d=0.5`;
      break;
    case 'thunder':
      filterExpr = `anoisesrc=c=brown:r=48000:a=0.22:d=2.2,lowpass=f=240,afade=t=in:st=0:d=0.1,afade=t=out:st=0.5:d=1.7`;
      break;
    case 'suspense_riser':
      filterExpr = `aevalsrc='0.15*sin(2*PI*(110+260*t)*t)*min(1,t/0.8)':s=48000:d=1.4,afade=t=out:st=1.1:d=0.3`;
      break;
    case 'whoosh':
      filterExpr = `anoisesrc=c=white:r=48000:a=0.12:d=0.55,bandpass=f=700:w=400,afade=t=in:st=0:d=0.15,afade=t=out:st=0.25:d=0.3`;
      break;
    case 'heartbeat':
      filterExpr = `aevalsrc='0.28*sin(2*PI*55*t)*(exp(-22*mod(t,0.8))+0.6*exp(-22*mod(max(0,t-0.18),0.8)))':s=48000:d=1.6`;
      break;
  }

  const res = await runBinary(params.ffmpegPath, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    filterExpr,
    '-ac',
    '2',
    '-ar',
    '48000',
    '-c:a',
    'pcm_s16le',
    params.outputPath,
  ]);
  if (res.exitCode !== 0) {
    throw new Error(`Procedural SFX generation failed (${params.cue}): ${res.stderr.slice(-300)}`);
  }
}

/**
 * Generates an original procedural royalty-free ambient music bed matching episode mood & duration.
 */
export async function generateProceduralMusicStemWav(params: {
  ffmpegPath: string;
  mood: string;
  durationSec: number;
  outputPath: string;
}): Promise<void> {
  await mkdir(path.dirname(params.outputPath), { recursive: true });
  const dur = Math.max(5, params.durationSec);
  const rootHz =
    params.mood === 'resolution_warm' || params.mood === 'hopeful_rise'
      ? 146.83 // D3 warm
      : params.mood === 'emotional_piano'
        ? 130.81 // C3
        : 110.0; // A2 mystery/suspense

  const thirdHz = params.mood === 'resolution_warm' ? rootHz * 1.25 : rootHz * 1.189;
  const fifthHz = rootHz * 1.498;
  const expr =
    `0.06*sin(2*PI*${rootHz}*t)*(0.7+0.3*sin(2*PI*0.25*t))+` +
    `0.04*sin(2*PI*${thirdHz.toFixed(2)}*t)*(0.6+0.4*cos(2*PI*0.18*t))+` +
    `0.03*sin(2*PI*${fifthHz.toFixed(2)}*t)`;

  const res = await runBinary(params.ffmpegPath, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `aevalsrc='${expr}':s=48000:d=${dur.toFixed(2)}`,
    '-af',
    `lowpass=f=1200,afade=t=in:st=0:d=1.0,afade=t=out:st=${Math.max(1, dur - 1.5).toFixed(2)}:d=1.5`,
    '-ac',
    '2',
    '-ar',
    '48000',
    '-c:a',
    'pcm_s16le',
    params.outputPath,
  ]);
  if (res.exitCode !== 0) {
    throw new Error(`Procedural music generation failed: ${res.stderr.slice(-300)}`);
  }
}

/**
 * Generates multi-voice Kokoro narration/dialogue, procedural SFX, original music stem,
 * and synchronized Hindi subtitle cues for one story episode.
 */
export async function generateEpisodeAudioBundle(params: {
  tts: TTSAdapter;
  ffmpegPath: string;
  ffprobePath: string;
  storage: ObjectStorageProvider;
  seriesKey: string;
  episodeNumber: number;
  renderVersion: number;
  scenes: EpisodeScene[];
  characters: ICharacterAsset[];
  audioDir: string;
  mode: 'mock' | 'live';
}): Promise<EpisodeAudioBundle> {
  const {
    tts,
    ffmpegPath,
    ffprobePath,
    storage,
    seriesKey,
    episodeNumber,
    renderVersion,
    scenes,
    characters,
    audioDir,
    mode,
  } = params;

  await mkdir(audioDir, { recursive: true });
  const charById = new Map(characters.map((c) => [c.characterId, c]));
  const sorted = [...scenes].sort((a, b) => a.sceneIndex - b.sceneIndex);

  const speechPerScenePaths = new Map<string, string>();
  const sceneDurationsMs = new Map<string, number>();
  const subtitleCues: SubtitleCue[] = [];
  const sfxTracks: EpisodeAudioBundle['sfxTracks'] = [];
  const audioRecords: EpisodeAudioTrackRecord[] = [];

  let timelineCursorMs = 0;
  let totalSpeechDurationMs = 0;
  const sfxCache = new Map<string, string>();

  const speechCount = sorted.length;
  const uploadPromises: Array<Promise<unknown>> = [];

  for (const scene of sorted) {
    const lineWavPaths: string[] = [];
    const lineMeta: Array<{ subtitleText: string; durationMs: number }> = [];

    for (let lIdx = 0; lIdx < scene.dialogueLines.length; lIdx++) {
      const line = scene.dialogueLines[lIdx]!;
      const charDoc = charById.get(line.speakerId);
      const isGeminiTts = tts.providerName === 'gemini_tts';
      const geminiVoiceCfg = STORY_GEMINI_VOICE_MAP[line.voiceArchetype] ?? STORY_GEMINI_VOICE_MAP.narrator;
      const kokoroVoiceCfg = STORY_KOKORO_VOICE_MAP[line.voiceArchetype] ?? STORY_KOKORO_VOICE_MAP.narrator;
      const selectedVoice = isGeminiTts
        ? geminiVoiceCfg.geminiVoiceId
        : charDoc?.voiceProfile?.kokoroVoiceId ?? kokoroVoiceCfg.kokoroVoiceId;
      const speed = isGeminiTts ? 1.0 : charDoc?.voiceProfile?.speakingRate ?? kokoroVoiceCfg.speakingRate;
      const pitchSemi = isGeminiTts ? 0 : charDoc?.voiceProfile?.pitchShiftSemitones ?? kokoroVoiceCfg.pitchShiftSemitones;

      const rawLinePath = path.join(audioDir, `${scene.sceneId}_line${lIdx}_raw.wav`);
      const normLinePath = path.join(audioDir, `${scene.sceneId}_line${lIdx}.wav`);

      const b2Key = ObjectKeys.episodeSceneAudio(
        seriesKey,
        episodeNumber,
        renderVersion,
        `${scene.sceneId}_l${lIdx}`
      );

      let reusedExisting = false;
      if (existsSync(normLinePath)) {
        const existingDur = await probeAudioDurationMs(ffprobePath, normLinePath).catch(() => 0);
        if (existingDur > 0) {
          reusedExisting = true;
        }
      }

      if (!reusedExisting) {
        const spokenInput = isGeminiTts
          ? line.textHindi.trim()
          : line.phoneticTextForTts?.trim() || line.textHindi;
        const ttsRes = await tts.synthesizeText(spokenInput, {
          voice: selectedVoice,
          speed,
          language: isGeminiTts ? 'hi' : undefined,
          style: isGeminiTts
            ? `${geminiVoiceCfg.styleCue}; scene emotion: ${line.emotion}`
            : undefined,
          stage: `ep${episodeNumber}_${scene.sceneId}_line_${lIdx}`,
        });
        await writeFile(rawLinePath, ttsRes.audioBuffer);
        await normalizeTo48kStereoWav(ffmpegPath, rawLinePath, normLinePath, pitchSemi);
        await rm(rawLinePath, { force: true }).catch(() => undefined);
      }

      const lineDurMs = await probeAudioDurationMs(ffprobePath, normLinePath);
      const normBytes = await readFile(normLinePath);
      const lineSha = createHash('sha256').update(normBytes).digest('hex');
      const headAudio = await storage.headObject(b2Key).catch(() => ({ exists: false }));
      if (!headAudio.exists) {
        uploadPromises.push(storage.uploadFile(normLinePath, b2Key, 'audio/wav'));
      }

      audioRecords.push({
        kind: 'speech',
        sceneId: scene.sceneId,
        speakerId: line.speakerId,
        voiceUsed: selectedVoice,
        cueName: `${line.speakerName} (${line.emotion})`,
        localPath: normLinePath,
        storageKey: b2Key,
        durationMs: lineDurMs,
        licenseType:
          mode === 'mock'
            ? 'Mock Tone Placeholder'
            : isGeminiTts
              ? 'Google Gemini API Native Hindi TTS'
              : 'Apache 2.0 (Kokoro-82M)',
        isOriginalOrRoyaltyFree: true,
        isMock: mode === 'mock',
        checksumSha256: lineSha,
      });

      lineWavPaths.push(normLinePath);
      lineMeta.push({ subtitleText: line.subtitleText || line.textHindi, durationMs: lineDurMs });
    }

    // Merge scene dialogue lines into one clean scene WAV
    const sceneWavPath = path.join(audioDir, `${scene.sceneId}_speech.wav`);
    if (lineWavPaths.length === 1) {
      const onlyBytes = await readFile(lineWavPaths[0]!);
      await writeFile(sceneWavPath, onlyBytes);
    } else {
      const inputs = lineWavPaths.flatMap((p) => ['-i', p]);
      const concatFilter = `${lineWavPaths.map((_, i) => `[${i}:a]`).join('')}concat=n=${lineWavPaths.length}:v=0:a=1[aout]`;
      const mergeRes = await runBinary(ffmpegPath, [
        '-y',
        ...inputs,
        '-filter_complex',
        concatFilter,
        '-map',
        '[aout]',
        '-ac',
        '2',
        '-ar',
        '48000',
        '-c:a',
        'pcm_s16le',
        sceneWavPath,
      ]);
      if (mergeRes.exitCode !== 0) {
        throw new Error(`Failed merging dialogue lines for ${scene.sceneId}: ${mergeRes.stderr}`);
      }
    }

    const sceneDurMs = await probeAudioDurationMs(ffprobePath, sceneWavPath);
    speechPerScenePaths.set(scene.sceneId, sceneWavPath);
    sceneDurationsMs.set(scene.sceneId, sceneDurMs);

    // Build synchronized Hindi subtitles inside each line's exact audio window
    let lineCursorMs = timelineCursorMs;
    for (const lm of lineMeta) {
      const cues = buildDurationProportionalCues(
        lm.subtitleText,
        lm.durationMs,
        lineCursorMs,
        subtitleCues.length + 1,
        5
      );
      subtitleCues.push(...cues);
      lineCursorMs += lm.durationMs;
    }

    // Synthesize procedural SFX cues for this scene
    for (const cue of scene.sfxCues.slice(0, 2)) {
      let sfxPath = sfxCache.get(cue);
      if (!sfxPath || !existsSync(sfxPath)) {
        sfxPath = path.join(audioDir, `sfx_${cue}.wav`);
        await generateProceduralSfxWav({ ffmpegPath, cue, outputPath: sfxPath });
        sfxCache.set(cue, sfxPath);
        const sfxDur = await probeAudioDurationMs(ffprobePath, sfxPath);
        const sfxSha = createHash('sha256').update(await readFile(sfxPath)).digest('hex');
        audioRecords.push({
          kind: 'sfx',
          sceneId: scene.sceneId,
          cueName: cue,
          localPath: sfxPath,
          durationMs: sfxDur,
          licenseType: 'Procedural Original Audio (FFmpeg Synthesized)',
          isOriginalOrRoyaltyFree: true,
          isMock: false,
          checksumSha256: sfxSha,
        });
      }
      sfxTracks.push({
        sceneId: scene.sceneId,
        startMs: timelineCursorMs + 150,
        path: sfxPath,
        cue,
      });
    }

    timelineCursorMs += sceneDurMs;
    totalSpeechDurationMs += sceneDurMs;
  }

  // Generate original procedural music stem covering the episode mood
  const primaryMood = sorted[0]?.musicCue ?? 'mystery_tension';
  const musicStemPath = path.join(audioDir, `ep${episodeNumber}_music.wav`);
  await generateProceduralMusicStemWav({
    ffmpegPath,
    mood: primaryMood,
    durationSec: Math.max(5, totalSpeechDurationMs / 1000 + 1.0),
    outputPath: musicStemPath,
  });
  const musicDur = await probeAudioDurationMs(ffprobePath, musicStemPath);
  const musicSha = createHash('sha256').update(await readFile(musicStemPath)).digest('hex');
  const musicB2Key = ObjectKeys.episodeSceneAudio(
    seriesKey,
    episodeNumber,
    renderVersion,
    'bgm_stem'
  );
  uploadPromises.push(storage.uploadFile(musicStemPath, musicB2Key, 'audio/wav'));
  await Promise.all(uploadPromises);
  void speechCount;

  const musicStat = await stat(musicStemPath);
  if (musicStat.size > 44) {
    audioRecords.push({
      kind: 'music',
      cueName: primaryMood,
      localPath: musicStemPath,
      storageKey: musicB2Key,
      durationMs: musicDur,
      licenseType: 'Procedural Original Music (Zero Content-ID)',
      isOriginalOrRoyaltyFree: true,
      isMock: false,
      checksumSha256: musicSha,
    });
  }

  return {
    speechPerScenePaths,
    sceneDurationsMs,
    subtitleCues,
    totalSpeechDurationMs,
    sfxTracks,
    musicStemPath,
    audioRecords,
  };
}
