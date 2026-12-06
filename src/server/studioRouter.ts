import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {
  PROJECTS_DIR,
  TAKES_DIR,
  deleteProject,
  getAllProjects,
  getProject,
  getWorkspaceState,
  resolveProjectMp4Path,
  saveProject,
  setActiveProjectAndVersion,
  withProjectMediaStatus,
} from './storageManager';
import {
  assignBeatTimingsAndTranscript,
  resolveBeatLayout,
  sanitizeScriptText,
} from '../engine/batchShortBuilder';
import { renderDynamicProjectToMp4 } from './batchRenderer';
import { synthesizeVoiceoverForProject } from './batchService';
import {
  EDGE_FR_VOICES,
  previewVoiceSample,
  probeVoiceStudio,
  readVoiceConfig,
  saveVoiceConfig,
} from './voiceEngineService';
import { triggerAutoSyncInBackground } from './syncManager';
import type { LookId } from '../data/shortSpec';
import type { BatchBeatSpec } from '../types/batch';
import { finalizeUploadedVideoFile, saveUploadedVideo } from './ffmpegEngine';
import {
  buildFeedbackPromptMarkdown,
  type FeedbackItem,
  type ShortProject,
} from '../types/studio';
import { MCP_TOOLS, buildStructuredShortAssets, executeToolCall } from './mcpTools';

export { MCP_TOOLS, buildStructuredShortAssets, executeToolCall };

export function createStudioRouter(): express.Router {
  const router = express.Router();

  router.get('/healthz', (_req: Request, res: Response) => res.json({ status: 'ok' }));

  router.get('/api/studio/status', async (_req: Request, res: Response) => {
    try {
      res.json(await executeToolCall('studio_status'));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur statut studio' });
    }
  });

  router.get('/api/studio/videos', async (_req: Request, res: Response) => {
    try {
      res.json(await executeToolCall('list_source_videos'));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur lecture rushs' });
    }
  });

  router.post('/api/studio/videos/download', async (req: Request, res: Response) => {
    try {
      res.json(await executeToolCall('download_source_video', req.body || {}));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur téléchargement' });
    }
  });

  router.post(
    '/api/studio/videos/upload',
    express.raw({ type: ['application/octet-stream', 'video/*'], limit: '250mb' }),
    (req: Request, res: Response) => {
      try {
        if (Buffer.isBuffer(req.body)) {
          const rawName = String(req.header('x-file-name') || req.query.filename || `take-${Date.now()}.mp4`);
          const video = saveUploadedVideo(rawName, req.body);
          res.json({ success: true, video });
          return;
        }
        const { filename, base64 } = (req.body || {}) as { filename?: string; base64?: string };
        if (!filename || !base64) {
          res.status(400).json({ error: 'Fichier ou contenu base64 requis.' });
          return;
        }
        const video = saveUploadedVideo(filename, base64);
        res.json({ success: true, video });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur import vidéo' });
      }
    }
  );

  router.post('/api/studio/videos/upload/init', (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as { name?: unknown; size?: unknown };
      const original = String(body.name || `take-${Date.now()}.mp4`);
      if (!/\.(mp4|mov|webm)$/i.test(original)) {
        res.status(400).json({ error: 'Extension invalide. Formats acceptés : MP4, MOV et WebM.' });
        return;
      }
      const size = Number(body.size || 0);
      const maxBytes = Number(process.env.MAX_VIDEO_UPLOAD_BYTES) || 500 * 1024 * 1024;
      if (size > maxBytes) {
        res.status(400).json({ error: `Fichier trop volumineux (limite ${Math.round(maxBytes / 1024 / 1024)} Mo).` });
        return;
      }
      fs.mkdirSync(TAKES_DIR, { recursive: true });
      const uploadId = `take-up-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      fs.writeFileSync(path.join(TAKES_DIR, `${uploadId}.part`), Buffer.alloc(0));
      fs.writeFileSync(
        path.join(TAKES_DIR, `${uploadId}.upload.json`),
        JSON.stringify({ original }, null, 2),
        'utf-8'
      );
      res.json({ uploadId });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur init import vidéo' });
    }
  });

  router.post(
    '/api/studio/videos/upload/chunk',
    express.raw({ type: ['application/octet-stream', 'video/*'], limit: '25mb' }),
    (req: Request, res: Response) => {
      try {
        const uploadId = String(req.query.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const offset = Number(req.query.offset ?? 0);
        const buffer = req.body;
        if (!uploadId || !Number.isFinite(offset) || offset < 0) {
          res.status(400).json({ error: 'Identifiant ou offset invalide.' });
          return;
        }
        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
          res.status(400).json({ error: 'Fragment vidéo vide.' });
          return;
        }
        const sessionPath = path.join(TAKES_DIR, `${uploadId}.upload.json`);
        const partPath = path.join(TAKES_DIR, `${uploadId}.part`);
        if (!fs.existsSync(sessionPath) || !fs.existsSync(partPath)) {
          res.status(404).json({ error: 'Session d’import introuvable.' });
          return;
        }
        const fd = fs.openSync(partPath, 'r+');
        try {
          fs.writeSync(fd, buffer, 0, buffer.length, offset);
        } finally {
          fs.closeSync(fd);
        }
        res.json({ receivedBytes: offset + buffer.length });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur fragment vidéo' });
      }
    }
  );

  router.post('/api/studio/videos/upload/complete', (req: Request, res: Response) => {
    const body = (req.body || {}) as { uploadId?: unknown };
    const uploadId = String(body.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uploadId) {
      res.status(400).json({ error: 'Identifiant d’import manquant.' });
      return;
    }
    const sessionPath = path.join(TAKES_DIR, `${uploadId}.upload.json`);
    const partPath = path.join(TAKES_DIR, `${uploadId}.part`);
    try {
      if (!fs.existsSync(sessionPath) || !fs.existsSync(partPath)) {
        res.status(404).json({ error: 'Session d’import introuvable.' });
        return;
      }
      const meta = JSON.parse(fs.readFileSync(sessionPath, 'utf-8')) as { original?: string };
      fs.rmSync(sessionPath, { force: true });
      const video = finalizeUploadedVideoFile(meta.original || `take-${Date.now()}.mp4`, partPath);
      res.json({ success: true, video });
    } catch (err) {
      fs.rmSync(partPath, { force: true });
      fs.rmSync(sessionPath, { force: true });
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur finalisation vidéo' });
    }
  });

  router.get('/api/studio/workspace', (_req: Request, res: Response) => {
    const state = getWorkspaceState();
    const projects = getAllProjects().map((p) => withProjectMediaStatus(p));
    const activeProject =
      projects.find((p) => p.id === state.activeProjectId) || projects[0] || null;
    res.json({
      activeProjectId: state.activeProjectId,
      activeVersion: state.activeVersion,
      activeProject,
      updatedAt: state.updatedAt,
      projects,
    });
  });

  router.post('/api/studio/workspace/active', async (req: Request, res: Response) => {
    try {
      const { projectId, version } = (req.body || {}) as {
        projectId?: string;
        version?: string;
      };
      res.json(
        await executeToolCall('activate_project', {
          project_id: projectId,
          version,
        })
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Activation impossible' });
    }
  });

  router.get('/api/studio/projects', (_req: Request, res: Response) => {
    res.json({ projects: getAllProjects().map((p) => withProjectMediaStatus(p)) });
  });

  router.post('/api/studio/projects/from-topic', async (req: Request, res: Response) => {
    try {
      const result = await executeToolCall('create_project_from_topic', req.body || {});
      res.json(result);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Erreur création projet depuis veille',
      });
    }
  });

  router.post('/api/studio/projects', async (req: Request, res: Response) => {
    try {
      const result = await executeToolCall('create_short_project', req.body || {});
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur création projet' });
    }
  });

  router.get('/api/studio/projects/:id', (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    res.json({ project: withProjectMediaStatus(proj) });
  });

  router.patch('/api/studio/projects/:id', async (req: Request, res: Response) => {
    try {
      const result = await executeToolCall('update_short_project', {
        project_id: req.params.id,
        ...(req.body || {}),
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur mise à jour projet' });
    }
  });

  router.post('/api/studio/projects/:id/generate-storyboard', async (req: Request, res: Response) => {
    try {
      const result = await executeToolCall('generate_short_storyboard', {
        project_id: req.params.id,
        ...(req.body || {}),
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur génération storyboard' });
    }
  });

  router.delete('/api/studio/projects/:id', (req: Request, res: Response) => {
    const ok = deleteProject(req.params.id);
    if (!ok) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    res.json({ success: true });
  });

  router.patch('/api/studio/projects/:id/platform', (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    const { platform } = (req.body || {}) as { platform?: ShortProject['platform'] };
    if (!platform || !['instagram', 'tiktok', 'youtube_shorts'].includes(platform)) {
      res.status(400).json({ error: 'Plateforme invalide' });
      return;
    }
    proj.platform = platform;
    saveProject(proj);
    res.json({ success: true, project: proj });
  });

  router.get('/api/studio/projects/:id/feedbacks', (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    res.json({ feedbacks: proj.feedbacks || [] });
  });

  router.post('/api/studio/projects/:id/feedbacks', (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    const { timestamp, timeFormatted, quoteText, text, targetElement, drawingSnapshot, type } =
      (req.body || {}) as {
        timestamp?: number;
        timeFormatted?: string;
        quoteText?: string;
        text?: string;
        targetElement?: string;
        drawingSnapshot?: string;
        type?: FeedbackItem['type'];
      };

    if (typeof text !== 'string' || !text.trim() || text.length > 3000) {
      res.status(400).json({ error: 'Le commentaire doit contenir entre 1 et 3000 caractères.' });
      return;
    }

    const safeTimestamp = Number(timestamp);
    const newFeedback: FeedbackItem = {
      id: `fb-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      version: proj.currentVersion,
      timestamp: Number.isFinite(safeTimestamp) && safeTimestamp >= 0 ? safeTimestamp : 0,
      timeFormatted: typeof timeFormatted === 'string' ? timeFormatted.slice(0, 20) : '00:00.00',
      quoteText: typeof quoteText === 'string' ? quoteText.slice(0, 500) : undefined,
      text: text.trim(),
      author: 'Créateur',
      resolved: false,
      targetElement: typeof targetElement === 'string' ? targetElement.slice(0, 300) : undefined,
      drawingSnapshot:
        typeof drawingSnapshot === 'string' && drawingSnapshot.length <= 2_000_000
          ? drawingSnapshot
          : undefined,
      createdAt: new Date().toISOString(),
      type: type && ['comment', 'cut', 'idea'].includes(type) ? type : 'comment',
    };

    if (!proj.feedbacks) proj.feedbacks = [];
    proj.feedbacks.unshift(newFeedback);
    saveProject(proj);
    res.json({ success: true, feedback: newFeedback });
  });

  router.patch('/api/studio/projects/:id/feedbacks/:fId', (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    const fb = proj.feedbacks.find((f) => f.id === req.params.fId);
    if (!fb) {
      res.status(404).json({ error: 'Feedback introuvable' });
      return;
    }
    if (typeof req.body?.resolved === 'boolean') {
      fb.resolved = req.body.resolved;
    }
    if (typeof req.body?.text === 'string' && req.body.text.trim()) {
      fb.text = req.body.text.trim();
    }
    saveProject(proj);
    res.json({ success: true, feedback: fb });
  });

  router.delete('/api/studio/projects/:id/feedbacks/:fId', (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    proj.feedbacks = proj.feedbacks.filter((f) => f.id !== req.params.fId);
    saveProject(proj);
    res.json({ success: true });
  });

  router.patch('/api/studio/projects/:id/words/:wId/cut', (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    const word = proj.transcript.find((w) => w.id === req.params.wId);
    if (!word) {
      res.status(404).json({ error: 'Mot introuvable' });
      return;
    }
    word.isCut = !word.isCut;
    saveProject(proj);
    res.json({ success: true, word });
  });

  router.get('/api/studio/projects/:id/copy-prompt', (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    const promptMarkdown = buildFeedbackPromptMarkdown(proj);
    res.json({
      projectId: proj.id,
      slug: proj.slug,
      version: proj.currentVersion,
      openFeedbacksCount: (proj.feedbacks || []).filter((f) => !f.resolved).length,
      promptMarkdown,
    });
  });

  router.get('/api/studio/projects/:id/versions', async (req: Request, res: Response) => {
    try {
      res.json(await executeToolCall('get_version_history', { project_id: req.params.id }));
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Erreur versions' });
    }
  });

  router.post('/api/studio/projects/:id/versions', async (req: Request, res: Response) => {
    try {
      res.json(
        await executeToolCall('create_project_version', {
          project_id: req.params.id,
          ...(req.body || {}),
        })
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur création version' });
    }
  });

  router.patch('/api/studio/projects/:id/versions/:version', (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    const ver = (proj.versions || []).find((v) => v.version === req.params.version);
    if (!ver) {
      res.status(404).json({ error: `Version ${req.params.version} introuvable` });
      return;
    }
    const body = (req.body || {}) as {
      activate?: boolean;
      notes?: string;
      status?: 'draft' | 'done' | 'current' | 'failed' | 'rendering';
      outputMp4?: string;
      contactSheetUrl?: string;
      duration?: number;
    };
    if (typeof body.notes === 'string') ver.notes = body.notes;
    if (body.status) ver.status = body.status;
    if (typeof body.outputMp4 === 'string') ver.outputMp4 = body.outputMp4;
    if (typeof body.contactSheetUrl === 'string') ver.contactSheetUrl = body.contactSheetUrl;
    if (typeof body.duration === 'number' && body.duration > 0) ver.duration = body.duration;
    if (body.activate !== false) {
      proj.currentVersion = ver.version;
      if (ver.duration > 0) proj.duration = ver.duration;
      saveProject(proj);
      setActiveProjectAndVersion(proj.id, ver.version);
    } else {
      saveProject(proj);
    }
    res.json({ success: true, project: proj, version: ver });
  });

  router.get('/api/studio/projects/:id/download', (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    const targetVersion =
      typeof req.query.version === 'string' && req.query.version
        ? req.query.version
        : proj.currentVersion;
    const foundPath = resolveProjectMp4Path(proj, targetVersion);
    if (!foundPath) {
      res.status(404).json({
        error: `Aucun MP4 rendu disponible pour ${proj.title} (${targetVersion}).`,
      });
      return;
    }
    const stat = fs.statSync(foundPath);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${proj.slug}-${targetVersion}-hd.mp4"`
    );
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(foundPath).pipe(res);
  });

  router.post('/api/studio/projects/:id/render-now', async (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    try {
      const body = (req.body || {}) as { version?: string; lookId?: LookId };
      const targetVersion = body.version || proj.currentVersion || 'v1';
      const lookId: LookId =
        body.lookId === 'pop' || body.lookId === 'poster'
          ? body.lookId
          : ((proj.editSpec?.lookId as LookId) || 'papier');

      const projectDir = path.join(PROJECTS_DIR, proj.id);
      fs.mkdirSync(projectDir, { recursive: true });

      let voiceMp3Path: string | undefined;
      if (proj.audioTrackUrl) {
        const candidateVoice = path.join(projectDir, path.basename(proj.audioTrackUrl));
        if (fs.existsSync(candidateVoice) && fs.statSync(candidateVoice).size >= 1024) {
          voiceMp3Path = candidateVoice;
        }
      }

      const rawBeats = Array.isArray(proj.editSpec?.beats)
        ? (proj.editSpec.beats as BatchBeatSpec[])
        : [];
      if (!voiceMp3Path && rawBeats.length > 0) {
        const spokenText = rawBeats
          .map((b) => sanitizeScriptText(b.spokenLine || ''))
          .filter(Boolean)
          .join(' ');
        if (spokenText) {
          const speed = Math.min(1.25, Math.max(0.95, Number(proj.editSpec?.speed) || 1.10));
          const voice = await synthesizeVoiceoverForProject({
            projectDir,
            fullText: spokenText,
            speed,
            voiceFilename: `voice_${targetVersion}.mp3`,
          });
          voiceMp3Path = voice.voiceMp3Path;
          proj.voiceProvider = voice.providerUsed;
          if (voice.audioTrackUrl) {
            proj.audioTrackUrl = voice.audioTrackUrl;
          }
          const timed = assignBeatTimingsAndTranscript(rawBeats, voice.words, voice.durationSec);
          proj.duration = timed.durationSec;
          proj.transcript = voice.words;
          proj.motionTrack = timed.motionTrack;
          proj.sfxTrack = timed.sfxTrack;
          proj.layoutTrack = timed.beats.map((b, bIdx) => ({
            id: `layout-${b.id}`,
            layout: resolveBeatLayout(b, bIdx, timed.beats.length),
            start: b.from,
            end: b.to,
          }));
          proj.editSpec = {
            ...(proj.editSpec || {}),
            beats: timed.beats.map((b, idx) => ({
              ...b,
              layout: proj.layoutTrack[idx]?.layout || b.layout,
            })),
          };
          saveProject(proj, { skipMirror: true });
        }
      }

      const port = Number(process.env.PORT) || 3000;
      const rendered = await renderDynamicProjectToMp4({
        project: proj,
        version: targetVersion,
        lookId,
        port,
        voiceMp3Path,
      });

      proj.status = 'ready';
      proj.duration = rendered.duration;
      proj.hasMp4 = true;
      const vIdx = (proj.versions || []).findIndex((v) => v.version === targetVersion);
      if (vIdx >= 0) {
        proj.versions[vIdx] = {
          ...proj.versions[vIdx],
          status: 'done',
          duration: rendered.duration,
          outputMp4: rendered.outputMp4Url,
          contactSheetUrl: rendered.contactSheetUrl,
          hasMp4: true,
        };
      }
      saveProject(proj);
      triggerAutoSyncInBackground(proj.id);

      res.json({
        success: true,
        project: withProjectMediaStatus(proj),
        outputMp4Url: rendered.outputMp4Url,
        contactSheetUrl: rendered.contactSheetUrl,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Erreur lors du rendu MP4 du Short.',
      });
    }
  });

  // Voice Engine status, configuration, preview & per-project voiceover synthesis
  router.get('/api/studio/voice/status', async (_req: Request, res: Response) => {
    const config = readVoiceConfig();
    const voicestudio = await probeVoiceStudio(config.voicestudioUrl);
    res.json({
      success: true,
      config,
      voicestudio,
      edgeVoices: EDGE_FR_VOICES,
      elevenlabsConfigured: Boolean(process.env.ELEVENLABS_API_KEY?.trim()),
    });
  });

  router.post('/api/studio/voice/config', async (req: Request, res: Response) => {
    try {
      const next = saveVoiceConfig((req.body || {}) as Record<string, unknown>);
      const voicestudio = await probeVoiceStudio(next.voicestudioUrl);
      res.json({
        success: true,
        config: next,
        voicestudio,
        edgeVoices: EDGE_FR_VOICES,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Impossible d’enregistrer la configuration vocale.',
      });
    }
  });

  router.post('/api/studio/voice/preview', async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as {
        text?: string;
        engine?: 'auto' | 'voicestudio' | 'edge_neural' | 'elevenlabs';
        edgeVoice?: string;
        voicestudioUrl?: string;
        voicestudioVoice?: string;
        voicestudioModel?: string;
      };
      if (
        body.engine !== undefined ||
        body.edgeVoice !== undefined ||
        body.voicestudioUrl !== undefined ||
        body.voicestudioVoice !== undefined ||
        body.voicestudioModel !== undefined
      ) {
        saveVoiceConfig({
          ...(body.engine ? { engine: body.engine } : {}),
          ...(body.edgeVoice ? { edgeVoice: body.edgeVoice } : {}),
          ...(body.voicestudioUrl ? { voicestudioUrl: body.voicestudioUrl } : {}),
          ...(body.voicestudioVoice ? { voicestudioVoice: body.voicestudioVoice } : {}),
          ...(body.voicestudioModel ? { voicestudioModel: body.voicestudioModel } : {}),
        });
      }
      const sample = await previewVoiceSample(body.text);
      res.json({ success: true, ...sample });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Erreur lors de la génération de l’aperçu vocal.',
      });
    }
  });

  router.post('/api/studio/projects/:id/synthesize-voice', async (req: Request, res: Response) => {
    const proj = getProject(req.params.id);
    if (!proj) {
      res.status(404).json({ error: 'Projet introuvable' });
      return;
    }
    try {
      const targetVersion = String((req.body as { version?: string })?.version || proj.currentVersion || 'v1');
      const projectDir = path.join(PROJECTS_DIR, proj.id);
      fs.mkdirSync(projectDir, { recursive: true });

      const rawBeats = Array.isArray(proj.editSpec?.beats)
        ? (proj.editSpec.beats as BatchBeatSpec[])
        : [];
      const spokenText =
        rawBeats
          .map((b) => sanitizeScriptText(b.spokenLine || ''))
          .filter(Boolean)
          .join(' ') ||
        (proj.transcript || [])
          .filter((w) => !w.isCut)
          .map((w) => w.word)
          .join(' ');

      if (!spokenText.trim()) {
        throw new Error('Aucun texte parlé disponible pour générer la voix off.');
      }

      const speed = Math.min(1.25, Math.max(0.95, Number(proj.editSpec?.speed) || 1.10));
      const voice = await synthesizeVoiceoverForProject({
        projectDir,
        fullText: spokenText,
        speed,
        voiceFilename: `voice_${targetVersion}.mp3`,
      });

      if (!voice.audioTrackUrl) {
        throw new Error('La synthèse vocale n’a pas produit de fichier audio.');
      }

      proj.audioTrackUrl = voice.audioTrackUrl;
      proj.voiceProvider = voice.providerUsed;

      if (rawBeats.length > 0) {
        const timed = assignBeatTimingsAndTranscript(rawBeats, voice.words, voice.durationSec);
        proj.duration = timed.durationSec;
        proj.transcript = voice.words;
        proj.motionTrack = timed.motionTrack;
        proj.sfxTrack = timed.sfxTrack;
        proj.layoutTrack = timed.beats.map((b, bIdx) => ({
          id: `layout-${b.id}`,
          layout: resolveBeatLayout(b, bIdx, timed.beats.length),
          start: b.from,
          end: b.to,
        }));
        proj.editSpec = {
          ...(proj.editSpec || {}),
          beats: timed.beats.map((b, idx) => ({
            ...b,
            layout: proj.layoutTrack[idx]?.layout || b.layout,
          })),
        };
      }

      saveProject(proj);
      triggerAutoSyncInBackground(proj.id);

      res.json({
        success: true,
        providerUsed: voice.providerUsed,
        voiceUsed: voice.voiceUsed,
        project: withProjectMediaStatus(proj),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Erreur synthèse voix du projet.',
      });
    }
  });

  router.post('/api/studio/projects/:id/transcribe', async (req: Request, res: Response) => {
    try {
      res.json(
        await executeToolCall('transcribe_short', {
          project_id: req.params.id,
          ...(req.body || {}),
        })
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur transcription' });
    }
  });

  router.get('/api/studio/projects/:id/transcript', async (req: Request, res: Response) => {
    try {
      res.json(await executeToolCall('read_short_transcript', { project_id: req.params.id }));
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Erreur transcript' });
    }
  });

  router.post('/api/studio/projects/:id/prepare', async (req: Request, res: Response) => {
    try {
      res.json(
        await executeToolCall('prepare_short', {
          project_id: req.params.id,
          ...(req.body || {}),
        })
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur préparation' });
    }
  });

  router.post('/api/studio/projects/:id/spec', async (req: Request, res: Response) => {
    try {
      res.json(
        await executeToolCall('save_edit_spec', {
          project_id: req.params.id,
          edit_spec: req.body,
        })
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur spec' });
    }
  });

  router.post('/api/studio/components', async (req: Request, res: Response) => {
    try {
      res.json(await executeToolCall('write_motion_component', req.body || {}));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur composant' });
    }
  });

  router.post('/api/studio/components/:id/capture', async (req: Request, res: Response) => {
    try {
      res.json(
        await executeToolCall('capture_motion_component', {
          component_name: req.params.id,
          ...(req.body || {}),
        })
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur capture' });
    }
  });

  router.post('/api/studio/projects/:id/render', async (req: Request, res: Response) => {
    try {
      res.json(
        await executeToolCall('render_short', {
          project_id: req.params.id,
          ...(req.body || {}),
        })
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur rendu' });
    }
  });

  router.get('/api/studio/jobs/:id', async (req: Request, res: Response) => {
    try {
      res.json(await executeToolCall('job_status', { job_id: req.params.id }));
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Job introuvable' });
    }
  });

  router.get('/api/studio/projects/:id/outputs', async (req: Request, res: Response) => {
    try {
      res.json(
        await executeToolCall('get_short_outputs', {
          project_id: req.params.id,
          version: typeof req.query.version === 'string' ? req.query.version : undefined,
        })
      );
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Outputs introuvables' });
    }
  });

  router.post('/api/studio/projects/:id/contact-sheet', async (req: Request, res: Response) => {
    try {
      res.json(
        await executeToolCall('make_reference_contact_sheet', {
          project_id: req.params.id,
          ...(req.body || {}),
        })
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur planche contact' });
    }
  });

  router.post('/api/studio/styles', async (req: Request, res: Response) => {
    try {
      res.json(await executeToolCall('save_style_profile', req.body || {}));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur style' });
    }
  });

  router.post('/api/studio/execute-tool', async (req: Request, res: Response) => {
    const { toolName, args } = (req.body || {}) as {
      toolName?: string;
      args?: Record<string, unknown>;
    };
    try {
      const result = await executeToolCall(String(toolName || ''), args || {});
      res.json({ success: true, result });
    } catch (err) {
      res.status(400).json({
        success: false,
        error: err instanceof Error ? err.message : 'Erreur outil',
      });
    }
  });

  // MCP JSON-RPC 2.0 endpoint
  router.post(['/api/mcp', '/mcp'], async (req: Request, res: Response) => {
    const { id, method, params } = (req.body || {}) as {
      id?: string | number | null;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };

    if (method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: true }, resources: { subscribe: false, listChanged: false } },
          serverInfo: { name: 'studio-short-feedback', version: '2.0.0' },
        },
      });
      return;
    }

    if (method === 'notifications/initialized') {
      res.status(200).send();
      return;
    }

    if (method === 'tools/list') {
      res.json({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      try {
        const output = await executeToolCall(String(params?.name || ''), params?.arguments || {});
        res.json({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] },
        });
      } catch (err) {
        res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: `ERREUR : ${err instanceof Error ? err.message : 'Erreur inconnue'}`,
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    if (method === 'ping') {
      res.json({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    res.json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Méthode non implémentée: ${method}` },
    });
  });

  router.get(['/api/mcp/sse', '/mcp/sse', '/sse'], (req: Request, res: Response) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const sessionId = `mcp-session-${Date.now()}`;
    res.write(`event: endpoint\ndata: /api/mcp/messages?sessionId=${sessionId}\n\n`);
    req.on('close', () => {
      // client disconnected
    });
  });

  router.post(['/api/mcp/messages', '/mcp/messages', '/messages'], (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  // OpenAPI 3.1 Specification for Custom GPT / Remote Agents
  router.get(['/api/openapi.json', '/openapi.json', '/.well-known/openapi.json'], (req, res) => {
    const host = req.get('host') || 'localhost:3000';
    const protocol =
      req.protocol === 'https' || req.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
    const serverUrl = `${protocol}://${host}`;
    res.json({
      openapi: '3.1.0',
      info: {
        title: 'Studio Short — API Feedback & Montage Vidéo',
        description:
          'API REST & MCP pour gérer les projets Shorts, retours horodatés, versions, composants animés window.setT(t), planches QC et rendus FFmpeg.',
        version: '2.0.0',
      },
      servers: [{ url: serverUrl, description: 'Serveur Studio' }],
      paths: {
        '/api/studio/status': {
          get: {
            operationId: 'studio_status',
            summary: "Vérifier l'état du studio",
            responses: { '200': { description: 'OK' } },
          },
        },
        '/api/studio/projects': {
          get: {
            operationId: 'list_projects',
            summary: 'Lister les projets Shorts',
            responses: { '200': { description: 'OK' } },
          },
          post: {
            operationId: 'create_short_project',
            summary: 'Créer un nouveau projet Short',
            responses: { '200': { description: 'OK' } },
          },
        },
        '/api/studio/projects/{id}': {
          get: {
            operationId: 'get_project',
            summary: "Charger les détails complets d'un projet",
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/api/studio/projects/{id}/feedbacks': {
          get: {
            operationId: 'list_feedbacks',
            summary: 'Lister les retours horodatés du projet',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
          post: {
            operationId: 'add_feedback',
            summary: 'Ajouter un retour horodaté',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/api/studio/projects/{id}/contact-sheet': {
          post: {
            operationId: 'make_reference_contact_sheet',
            summary: 'Générer une planche contact QC 12 images',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
        '/api/studio/projects/{id}/render': {
          post: {
            operationId: 'render_short',
            summary: 'Lancer un rendu vidéo FFmpeg',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    });
  });

  return router;
}
