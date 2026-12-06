import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempClipRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-clip-test-'));
process.env.STORAGE_DIR = path.join(tempClipRoot, 'storage');
process.env.YTDLP_PATH = '';
process.env.YTDLP_COOKIES_FILE = '';

const clipService = await import('./clipService');
const { auditClipQuality } = await import('../engine/clipQuality');
const { planFraming } = await import('../engine/clipFraming');
const { assessFreshness } = await import('../engine/clipRules');

test('parseVtt gère le BOM UTF-8 et les timestamps SRT à virgule', () => {
  const srtWithBom = [
    '\uFEFF1',
    '00:00:01,250 --> 00:00:03,500',
    'Première phrase importante.',
    '',
    '2',
    '00:00:03,600 --> 00:00:06,100',
    'Deuxième phrase claire.',
  ].join('\n');

  const cues = clipService.parseVtt(srtWithBom);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1.25);
  assert.equal(cues[0].end, 3.5);
  assert.equal(cues[0].text, 'Première phrase importante.');
  assert.equal(cues[1].start, 3.6);
  assert.equal(cues[1].text, 'Deuxième phrase claire.');
});

test('downloadSource résout un fichier local et son SRT sans yt-dlp', async () => {
  fs.mkdirSync(clipService.CLIP_SOURCES_DIR, { recursive: true });
  const localId = 'local-test-123';
  const mp4Path = path.join(clipService.CLIP_SOURCES_DIR, `${localId}.mp4`);
  const srtPath = path.join(clipService.CLIP_SOURCES_DIR, `${localId}.fr.srt`);
  fs.writeFileSync(mp4Path, Buffer.alloc(2048, 1));
  fs.writeFileSync(srtPath, '1\n00:00:00,000 --> 00:00:02,000\nBonjour\n', 'utf-8');

  const resolved = await clipService.downloadSource(
    {
      url: `local:${localId}`,
      id: localId,
      title: 'Test local',
      channel: 'Fichier importé',
      durationSec: 65,
      isLocal: true,
      freshness: assessFreshness(undefined),
    },
    () => {}
  );

  assert.equal(resolved.videoPath, mp4Path);
  assert.equal(resolved.vttPath, srtPath);
});

test('saveClipCookies valide le format Netscape, rejette le HTML et supprime proprement', () => {
  assert.throws(
    () => clipService.saveClipCookies('<!doctype html><html><body>Login</body></html>'),
    /HTML/
  );
  assert.throws(() => clipService.saveClipCookies('not-a-cookie-file'), /Format cookies invalide/);

  const netscape = [
    '# Netscape HTTP Cookie File',
    '.youtube.com\tTRUE\t/\tTRUE\t1893456000\tVISITOR_INFO1_LIVE\tabcdef123',
    '.google.com\tTRUE\t/\tTRUE\t1893456000\tNID\txyz987',
  ].join('\n');

  const saved = clipService.saveClipCookies(netscape);
  assert.equal(saved.configured, true);
  assert.equal(saved.source, 'uploaded');
  assert.equal(saved.count, 2);
  assert.equal(saved.hasYouTubeAuth, true);
  assert.equal(clipService.resolveYtDlpCookiesFile(), clipService.CLIP_COOKIES_FILE);

  const cleared = clipService.clearClipCookies();
  assert.equal(cleared.configured, false);
  assert.equal(clipService.resolveYtDlpCookiesFile(), null);
});

test('resolveYtDlp détecte le binaire géré dans storage/bin/yt-dlp', () => {
  fs.mkdirSync(clipService.STORAGE_BIN_DIR, { recursive: true });
  fs.writeFileSync(clipService.MANAGED_YTDLP_PATH, Buffer.alloc(4096, 0x7f), { mode: 0o755 });
  const found = clipService.resolveYtDlp();
  assert.ok(found);
});

test('auditClipQuality refuse un écart voix/musique négatif sans le masquer', () => {
  const report = auditClipQuality({
    freshness: assessFreshness(undefined),
    framing: planFraming({ width: 1920, height: 1080 }, 'solo-center'),
    durationSec: 65,
    wantsTikTokRewards: true,
    subtitles: { maxWordsPerCue: 3, singleLine: true, boxesInsideSafeZone: true },
    hook: 'TEST HOOK',
    caption: 'Texte propre #extrait',
    hashtags: ['#extrait'],
    voiceToMusicDb: -15,
  });
  const audioCheck = report.checks.find((c) => c.id === 'audio_priority');
  assert.equal(audioCheck?.passed, false);
  assert.equal(report.passed, false);
});
