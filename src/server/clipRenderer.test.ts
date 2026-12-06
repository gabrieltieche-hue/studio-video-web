import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { planFraming } from '../engine/clipFraming';
import {
  buildClipAudioGraph,
  buildClipVideoGraph,
  buildScrimBoxes,
  escapeFilterPath,
  gainToTarget,
  measureLufs,
  musicFilterChain,
  voiceFilterChain,
} from './clipRenderer';

test('la chaîne vidéo est plein cadre, sous-titrée et sans pad', () => {
  const graph = buildClipVideoGraph({
    framing: planFraming({ width: 1920, height: 1080 }, 'solo-center'),
    subtitlesPath: '/app/storage/subs.ass',
    fontsDir: '/app/public/fonts',
    accentHex: '#FFC531',
    durationSec: 68,
  });
  assert.match(graph, /crop=608:1080:656:0/);
  assert.match(graph, /scale=1080:1920/);
  assert.match(graph, /ass=filename='\/app\/storage\/subs\.ass'/);
  assert.match(graph, /fontsdir='\/app\/public\/fonts'/);
  assert.match(graph, /drawbox=x=56:y=1450/);
  assert.match(graph, /color=c=0xFFC531/);
  assert.match(graph, /geq=lum='if\(lt\(X,884\*T\/68\.000\),255,0\)'/);
  assert.doesNotMatch(graph, /pad=/);
  assert.doesNotMatch(graph, /1000:562/);
  assert.doesNotMatch(graph, /gblur|boxblur/);
});

test('le duo empile deux plans plein cadre', () => {
  const graph = buildClipVideoGraph({
    framing: planFraming({ width: 1920, height: 1080 }, 'duo-stack'),
    subtitlesPath: '/tmp/subs.ass',
    fontsDir: '/tmp/fonts',
    accentHex: '#29E0FF',
    durationSec: 70,
  });
  assert.match(graph, /split=2/);
  assert.match(graph, /vstack=inputs=2/);
});

test('les scrims couvrent le haut et le bas sans toucher la zone des sous-titres', () => {
  const boxes = buildScrimBoxes();
  assert.ok(boxes.length >= 18);
  assert.ok(boxes.some((box) => box.includes('y=0:')));
  assert.ok(boxes.some((box) => box.includes('y=1120:')));
});

test('le mix sépare la voix avant le sidechain (asplit obligatoire)', () => {
  const graph = buildClipAudioGraph({
    durationSec: 68,
    musicIndex: 1,
    impactIndex: 2,
    whooshIndex: 3,
  });
  assert.match(graph, /\[0:a\]asplit=2\[vmain\]\[vsc\]/);
  assert.match(graph, /\[1:a\]\[vsc\]sidechaincompress/);
  assert.match(graph, /amix=inputs=4:normalize=0/);
});

test('sans musique, les index SFX restent justes', () => {
  const graph = buildClipAudioGraph({ durationSec: 68, impactIndex: 1, whooshIndex: 2 });
  assert.match(graph, /\[1:a\]volume=0\.60/);
  assert.match(graph, /\[2:a\]volume=0\.30/);
  assert.match(graph, /amix=inputs=4/);
});

test('la musique est normalisée puis posée 8 dB sous la voix', () => {
  const chain = musicFilterChain(68);
  assert.match(chain, /loudnorm=I=-24/);
  assert.match(chain, /volume=-8dB/);
  assert.match(chain, /afade=t=in/);
  assert.match(chain, /afade=t=out/);
});

test('la voix de la source est nettoyée sans être écrasée', () => {
  const chain = voiceFilterChain(68);
  assert.match(chain, /highpass=f=85/);
  assert.match(chain, /loudnorm=I=-15/);
  assert.match(chain, /acompressor/);
});

test('le gain final vise -14,2 LUFS et reste borné', () => {
  assert.equal(Number(gainToTarget(-20.2).toFixed(1)), 6);
  assert.equal(gainToTarget(-40), 12);
  assert.equal(gainToTarget(-2), -12);
  assert.equal(Number(gainToTarget(-14.2).toFixed(1)), 0);
});

test('les chemins de filtres sont échappés', () => {
  assert.equal(escapeFilterPath('/tmp/a:b/subs.ass'), '/tmp/a\\:b/subs.ass');
  assert.equal(escapeFilterPath("/tmp/it's/subs.ass"), "/tmp/it\\'s/subs.ass");
});

test('ffmpeg exécute voiceFilterChain, musicFilterChain et buildClipAudioGraph sans erreur de layout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-audio-test-'));
  try {
    const srcMono = path.join(tmpDir, 'mono.m4a');
    const voiceWav = path.join(tmpDir, 'voice.wav');
    const musicWav = path.join(tmpDir, 'music.wav');
    const mixWav = path.join(tmpDir, 'mix.wav');

    execFileSync(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ac', '1', '-c:a', 'aac', srcMono],
      { stdio: 'pipe' }
    );
    execFileSync(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-y', '-t', '2', '-i', srcMono, '-vn', '-af', voiceFilterChain(2), '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', voiceWav],
      { stdio: 'pipe' }
    );
    execFileSync(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-y', '-t', '2', '-i', 'public/audio/music/upbeat.mp3', '-vn', '-af', musicFilterChain(2), '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', musicWav],
      { stdio: 'pipe' }
    );
    execFileSync(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-i', voiceWav,
        '-i', musicWav,
        '-i', 'public/audio/sfx/impact-boom.mp3',
        '-i', 'public/audio/sfx/riser.mp3',
        '-filter_complex', buildClipAudioGraph({ durationSec: 2, musicIndex: 1, impactIndex: 2, whooshIndex: 3 }),
        '-map', '[mix]', '-c:a', 'pcm_f32le', '-ar', '48000', '-ac', '2', mixWav,
      ],
      { stdio: 'pipe' }
    );

    const voiceLufs = await measureLufs(voiceWav);
    const musicLufs = await measureLufs(musicWav);
    assert.ok(voiceLufs < -5 && voiceLufs > -25, `voiceLufs inattendu: ${voiceLufs}`);
    assert.ok(musicLufs < -25 && musicLufs > -42, `musicLufs inattendu: ${musicLufs}`);
    assert.ok(voiceLufs - musicLufs >= 12, `écart voix/musique trop faible: ${voiceLufs - musicLufs}`);
    assert.ok(fs.statSync(mixWav).size > 10_000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
