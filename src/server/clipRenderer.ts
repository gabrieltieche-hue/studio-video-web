/**
 * Rendu d'un clip vertical : cadrage plein écran, scrims, sous-titres ASS,
 * barre de progression, voix de la source prioritaire, musique duckée et SFX.
 *
 * Toutes les chaînes de filtres sont construites par des fonctions pures
 * (`buildClipVideoGraph`, `buildClipAudioGraph`) pour être testables sans
 * lancer ffmpeg.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildFramingChain, type FramingPlan } from '../engine/clipFraming';
import {
  CLIP_CANVAS,
  CLIP_LAYOUT,
  CLIP_SAFE_ZONE,
} from '../engine/clipRules';
import {
  buildClipAss,
  type SubtitleCue,
} from '../engine/clipSubtitles';

export interface RenderClipInput {
  sourcePath: string;
  outDir: string;
  slug: string;
  start: number;
  end: number;
  framing: FramingPlan;
  cues: SubtitleCue[];
  hookLines: string[];
  accentHex: string;
  credit?: string;
  cta?: string;
  fontsDir: string;
  musicPath?: string;
  impactPath?: string;
  whooshPath?: string;
  /** Expression crop x(t) pour suivre le visage qui parle. */
  cropXExpression?: string;
}

export interface RenderClipResult {
  socialPath: string;
  coverPath: string;
  durationSec: number;
  mixLufs: number;
  gainDb: number;
  voiceLufs: number;
  musicLufs: number;
  voiceToMusicDb: number;
  sizeMb: number;
}

export const MUSIC_TARGET_LUFS = -32;
export const VOICE_TARGET_LUFS = -15;
export const MASTER_TARGET_LUFS = -14.2;
export const TRUE_PEAK_LIMIT = 0.84; // environ -1,5 dBFS

function run(args: string[], timeoutMs = 900_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('ffmpeg a dépassé le temps de rendu imparti.'));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`ffmpeg a échoué (${code}) : ${stderr.slice(-1400)}`));
    });
  });
}

export function escapeFilterPath(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:');
}

/** Dégradés haut/bas simulés par bandes : libass n'a pas de gradient natif. */
export function buildScrimBoxes(): string[] {
  const boxes: string[] = [];
  const topBands = 8;
  for (let i = 0; i < topBands; i += 1) {
    const h = 62;
    const y = i * h;
    const alpha = 0.46 - (i / (topBands - 1)) * 0.4;
    boxes.push(`drawbox=x=0:y=${y}:w=iw:h=${h}:color=black@${alpha.toFixed(2)}:t=fill`);
  }
  const bottomStart = 1120;
  const bottomBands = 11;
  const bandH = Math.ceil((CLIP_CANVAS.height - bottomStart) / bottomBands);
  for (let i = 0; i < bottomBands; i += 1) {
    const y = bottomStart + i * bandH;
    const alpha = 0.04 + (i / (bottomBands - 1)) * 0.56;
    boxes.push(`drawbox=x=0:y=${y}:w=iw:h=${bandH}:color=black@${alpha.toFixed(2)}:t=fill`);
  }
  return boxes;
}

export function hexToFfmpeg(hex: string): string {
  return `0x${hex.replace('#', '').toUpperCase()}`;
}

export interface VideoGraphOptions {
  framing: FramingPlan;
  subtitlesPath: string;
  fontsDir: string;
  accentHex: string;
  durationSec: number;
  cropXExpression?: string;
}

/**
 * Chaîne vidéo complète, de `[0:v]` au label `[v]`.
 * Le cadrage couvre 100 % du canvas, aucune bande noire.
 */
export function buildClipVideoGraph(options: VideoGraphOptions): string {
  const framing = buildFramingChain(options.framing, {
    cropXExpression: options.cropXExpression,
  });
  const scrims = buildScrimBoxes().join(',');
  const progressWidth = CLIP_LAYOUT.progress.width;
  const progressX = CLIP_LAYOUT.progress.x;
  const progressY = CLIP_LAYOUT.progress.y;
  const duration = Math.max(0.1, options.durationSec).toFixed(3);
  const subs = escapeFilterPath(options.subtitlesPath);
  const fonts = escapeFilterPath(options.fontsDir);
  const accent = hexToFfmpeg(options.accentHex);

  // Barre de progression : drawbox n'anime pas `w` avec le temps (t = épaisseur),
  // donc on masque une barre pleine avec un geq qui avance seconde par seconde.
  return (
    `${framing};` +
    `[base]eq=contrast=1.05:saturation=1.08:brightness=0.005,` +
    `unsharp=5:5:0.35:5:5:0.0[graded];` +
    `[graded]${scrims}[scrimmed];` +
    `[scrimmed]ass=filename='${subs}':fontsdir='${fonts}'[subbed];` +
    `[subbed]drawbox=x=${progressX}:y=${progressY}:w=${progressWidth}:` +
    `h=${CLIP_LAYOUT.progress.height}:color=black@0.28:t=fill[tracked];` +
    `color=c=${accent}:s=${progressWidth}x${CLIP_LAYOUT.progress.height}:r=30:d=${duration},` +
    `format=rgb24[bar];` +
    `color=c=black:s=${progressWidth}x${CLIP_LAYOUT.progress.height}:r=30:d=${duration},` +
    `format=gray,geq=lum='if(lt(X,${progressWidth}*T/${duration}),255,0)'[barmask];` +
    `[bar][barmask]alphamerge[baranim];` +
    `[tracked][baranim]overlay=x=${progressX}:y=${progressY}:shortest=1:eval=frame[v]`
  );
}

export function voiceFilterChain(durationSec: number): string {
  return (
    `atrim=0:${durationSec.toFixed(3)},asetpts=N/SR/TB,` +
    `aformat=sample_rates=48000:channel_layouts=stereo,highpass=f=85,` +
    `equalizer=f=160:t=q:w=1:g=-2,equalizer=f=3000:t=q:w=1.4:g=2,` +
    `loudnorm=I=${VOICE_TARGET_LUFS}:TP=-2:LRA=7,` +
    `acompressor=threshold=0.35:ratio=2.5:attack=8:release=160:makeup=1.2,` +
    `aformat=sample_rates=48000:channel_layouts=stereo`
  );
}

export function musicFilterChain(durationSec: number): string {
  const fadeOutStart = Math.max(0, durationSec - 1.6);
  return (
    `atrim=0:${durationSec.toFixed(3)},asetpts=N/SR/TB,` +
    `aformat=sample_rates=48000:channel_layouts=stereo,` +
    `loudnorm=I=-24:TP=-6:LRA=6,` +
    `volume=${MUSIC_TARGET_LUFS + 24}dB,` +
    `afade=t=in:st=0:d=1.2,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=1.6,` +
    `aformat=sample_rates=48000:channel_layouts=stereo`
  );
}

export function voiceChain(durationSec: number): string {
  return `[0:a]${voiceFilterChain(durationSec)}[voice]`;
}

export function musicChain(durationSec: number): string {
  return `[1:a]${musicFilterChain(durationSec)}[music]`;
}

export interface AudioGraphOptions {
  durationSec: number;
  musicIndex?: number;
  impactIndex?: number;
  whooshIndex?: number;
}

/**
 * Mix : voix de la source en clair (jamais écrasée), musique à −32 LUFS
 * sidechain-duckée par la voix, SFX courts. `asplit` est obligatoire : un
 * label audio réutilisé deux fois disparaît du graphe ffmpeg.
 */
export function buildClipAudioGraph(options: AudioGraphOptions): string {
  const duration = Math.max(0.1, options.durationSec);
  const parts: string[] = [];
  const inputs: string[] = [];

  parts.push(`[0:a]asplit=2[vmain][vsc]`);
  inputs.push('[vmain]');

  if (typeof options.musicIndex === 'number') {
    parts.push(
      `[${options.musicIndex}:a][vsc]sidechaincompress=threshold=0.02:ratio=10:attack=6:release=260:makeup=1[duck]`
    );
    inputs.push('[duck]');
  } else {
    parts.push('[vsc]anull[vscopy]');
    inputs.push('[vscopy]');
  }

  if (typeof options.impactIndex === 'number') {
    parts.push(
      `[${options.impactIndex}:a]volume=0.60,adelay=90:all=1,aformat=sample_rates=48000:channel_layouts=stereo[impact]`
    );
    inputs.push('[impact]');
  }
  if (typeof options.whooshIndex === 'number') {
    parts.push(
      `[${options.whooshIndex}:a]volume=0.30,adelay=40:all=1,aformat=sample_rates=48000:channel_layouts=stereo[whoosh]`
    );
    inputs.push('[whoosh]');
  }

  parts.push(
    `${inputs.join('')}amix=inputs=${inputs.length}:normalize=0:dropout_transition=0:duration=longest,` +
      `atrim=0:${duration.toFixed(3)},aformat=sample_rates=48000:channel_layouts=stereo[mix]`
  );
  return parts.join(';');
}

export async function measureLufs(filePath: string): Promise<number> {
  const args = [
    '-hide_banner',
    '-nostats',
    '-i',
    filePath,
    '-af',
    'ebur128',
    '-f',
    'null',
    '-',
  ];
  const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  const done = new Promise<number>((resolve) => {
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', () => {
      resolve(-23);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        resolve(-23);
        return;
      }
      const summaryMatch = stderr.match(/Summary:[\s\S]*?I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/);
      if (summaryMatch) {
        resolve(Number(summaryMatch[1]));
        return;
      }
      const matches = [...stderr.matchAll(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/g)];
      const last = matches[matches.length - 1];
      resolve(last ? Number(last[1]) : -23);
    });
  });
  return done;
}

export function gainToTarget(measuredLufs: number, target = MASTER_TARGET_LUFS): number {
  return Math.max(-12, Math.min(12, target - measuredLufs));
}

export async function renderClip(input: RenderClipInput): Promise<RenderClipResult> {
  fs.mkdirSync(input.outDir, { recursive: true });
  const duration = Math.max(0.5, input.end - input.start);
  const socialPath = path.join(input.outDir, 'social.mp4');
  const coverPath = path.join(input.outDir, 'cover.jpg');
  const subsPath = path.join(input.outDir, 'subs.ass');
  const voicePath = path.join(input.outDir, 'voice.wav');
  const musicPath = path.join(input.outDir, 'music.wav');
  const mixPath = path.join(input.outDir, 'mix.wav');

  fs.writeFileSync(
    subsPath,
    buildClipAss({
      clipDuration: duration,
      cues: input.cues,
      hookLines: input.hookLines,
      accentHex: input.accentHex,
      credit: input.credit,
      cta: input.cta,
    }),
    'utf-8'
  );

  // 1. Stems séparés : la voix de la source et la musique, mesurables.
  await run([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    input.start.toFixed(3),
    '-t',
    duration.toFixed(3),
    '-i',
    input.sourcePath,
    '-vn',
    '-af',
    voiceFilterChain(duration),
    '-c:a',
    'pcm_s16le',
    '-ar',
    '48000',
    '-ac',
    '2',
    voicePath,
  ]);

  const hasMusic = Boolean(input.musicPath && fs.existsSync(input.musicPath));
  if (hasMusic && input.musicPath) {
    await run([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-t',
      duration.toFixed(3),
      '-i',
      input.musicPath,
      '-vn',
      '-af',
      musicFilterChain(duration),
      '-c:a',
      'pcm_s16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      musicPath,
    ]);
  }

  const voiceLufs = await measureLufs(voicePath);
  const musicLufs = hasMusic ? await measureLufs(musicPath) : MUSIC_TARGET_LUFS;

  // 2. Mix avec ducking + SFX.
  const impact = input.impactPath && fs.existsSync(input.impactPath) ? input.impactPath : null;
  const whoosh = input.whooshPath && fs.existsSync(input.whooshPath) ? input.whooshPath : null;
  const mixArgs = ['-hide_banner', '-loglevel', 'error', '-y', '-i', voicePath];
  let inputCursor = 1;
  let musicIndex: number | undefined;
  let impactIndex: number | undefined;
  let whooshIndex: number | undefined;
  if (hasMusic) {
    mixArgs.push('-i', musicPath);
    musicIndex = inputCursor;
    inputCursor += 1;
  }
  if (impact) {
    mixArgs.push('-i', impact);
    impactIndex = inputCursor;
    inputCursor += 1;
  }
  if (whoosh) {
    mixArgs.push('-i', whoosh);
    whooshIndex = inputCursor;
  }
  mixArgs.push(
    '-filter_complex',
    buildClipAudioGraph({
      durationSec: duration,
      musicIndex,
      impactIndex,
      whooshIndex,
    }),
    '-map',
    '[mix]',
    '-c:a',
    'pcm_f32le',
    '-ar',
    '48000',
    '-ac',
    '2',
    mixPath
  );
  await run(mixArgs);

  const mixLufs = await measureLufs(mixPath);
  const gainDb = gainToTarget(mixLufs);

  // 3. Rendu vidéo + audio final, peak limité.
  const videoGraph = buildClipVideoGraph({
    framing: input.framing,
    subtitlesPath: subsPath,
    fontsDir: input.fontsDir,
    accentHex: input.accentHex,
    durationSec: duration,
    cropXExpression: input.cropXExpression,
  });
  const finalGraph =
    `${videoGraph};` +
    `[1:a]volume=${gainDb.toFixed(2)}dB,alimiter=limit=${TRUE_PEAK_LIMIT}:level=0[a]`;

  await run([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    input.start.toFixed(3),
    '-t',
    duration.toFixed(3),
    '-i',
    input.sourcePath,
    '-i',
    mixPath,
    '-filter_complex',
    finalGraph,
    '-map',
    '[v]',
    '-map',
    '[a]',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-r',
    '30',
    '-profile:v',
    'high',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-movflags',
    '+faststart',
    '-t',
    duration.toFixed(3),
    socialPath,
  ]);

  await run([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    '1.2',
    '-i',
    socialPath,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    coverPath,
  ]);

  fs.rmSync(voicePath, { force: true });
  fs.rmSync(musicPath, { force: true });
  fs.rmSync(mixPath, { force: true });

  return {
    socialPath,
    coverPath,
    durationSec: duration,
    mixLufs,
    gainDb,
    voiceLufs,
    musicLufs,
    voiceToMusicDb: voiceLufs - musicLufs,
    sizeMb: Number((fs.statSync(socialPath).size / (1024 * 1024)).toFixed(2)),
  };
}

/** Résumé lisible pour les logs et le QC. */
export function describeRender(result: RenderClipResult): string {
  return (
    `${result.durationSec.toFixed(1)} s · ${result.sizeMb} Mo · ` +
    `mix ${result.mixLufs.toFixed(1)} LUFS → gain ${result.gainDb.toFixed(1)} dB · ` +
    `voix ${result.voiceLufs.toFixed(1)} / musique ${result.musicLufs.toFixed(1)} LUFS ` +
    `(${result.voiceToMusicDb.toFixed(1)} dB d’écart)`
  );
}

export const CLIP_OUTPUT_GUARD = {
  width: CLIP_CANVAS.width,
  height: CLIP_CANVAS.height,
  bottomSafe: CLIP_SAFE_ZONE.bottom,
};
