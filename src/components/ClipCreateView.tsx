import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Download,
  Film,
  FolderDown,
  KeyRound,
  Loader2,
  Scissors,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
  XCircle,
  Youtube,
} from 'lucide-react';
import type { ClipJobRecord, ClipJobStep, ClipSourceInfo } from '../types/clip';
import { safeReadJson, uploadFileInChunks } from '../utils/chunkedUpload';

interface ClipCookiesStatus {
  configured: boolean;
  source: 'env' | 'uploaded' | 'none';
  count: number;
  hasYouTubeAuth: boolean;
  updatedAt?: string;
}

interface ClipCreateViewProps {
  onOpenPublish: () => void;
  onOpenProjectInPlayer: (projectId: string) => Promise<void>;
}

const STEP_PROGRESS: Record<ClipJobStep, number> = {
  queued: 4,
  probing: 10,
  downloading: 26,
  transcribing: 42,
  planning: 56,
  rendering: 78,
  packaging: 92,
  done: 100,
  error: 100,
  cancelled: 100,
};

const FRAMING_LABELS: Array<{ value: string; label: string }> = [
  { value: 'auto', label: 'Auto (visages)' },
  { value: 'solo-center', label: 'Solo — zoom centré' },
  { value: 'solo-left', label: 'Solo — zoom à gauche' },
  { value: 'solo-right', label: 'Solo — zoom à droite' },
  { value: 'duo-stack', label: 'Duo — split empilé' },
  { value: 'vertical', label: 'Source déjà verticale' },
];

const RULES = [
  'Plein écran 9:16, zéro bande vide',
  'Textes hors zones d’UI (bas 450 px)',
  'Mots sensibles censurés + hashtags propres',
  'Durée > 60 s pour TikTok Rewards',
  'Voix de la source prioritaire sur la musique',
  'Sous-titres 3 mots max, une ligne',
];

function formatDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

function freshnessTone(level: string): string {
  if (level === 'fresh') return 'border-[#059669]/40 bg-[#059669]/10 text-[#047857]';
  if (level === 'warm') return 'border-[#D97706]/40 bg-[#D97706]/10 text-[#B45309]';
  if (level === 'stale') return 'border-[#DC2626]/40 bg-[#DC2626]/10 text-[#B91C1C]';
  return 'border-[#E3DED3] bg-[#F6F5F1] text-[#5C5F68]';
}

export const ClipCreateView: React.FC<ClipCreateViewProps> = ({
  onOpenPublish,
  onOpenProjectInPlayer,
}) => {
  const [url, setUrl] = useState('');
  const [source, setSource] = useState<ClipSourceInfo | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadedId, setUploadedId] = useState<string | null>(null);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const subsInputRef = useRef<HTMLInputElement | null>(null);
  const cookiesInputRef = useRef<HTMLInputElement | null>(null);

  const [cookiesStatus, setCookiesStatus] = useState<ClipCookiesStatus | null>(null);
  const [cookiesOpen, setCookiesOpen] = useState(false);
  const [cookiesText, setCookiesText] = useState('');
  const [cookiesBusy, setCookiesBusy] = useState(false);
  const [cookiesMsg, setCookiesMsg] = useState<string | null>(null);
  const [cookiesErr, setCookiesErr] = useState<string | null>(null);

  const [count, setCount] = useState(3);
  const [wantsRewards, setWantsRewards] = useState(true);
  const [framingMode, setFramingMode] = useState('auto');

  const [jobs, setJobs] = useState<ClipJobRecord[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadCookiesStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/clip/cookies', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await safeReadJson<{ cookies?: ClipCookiesStatus }>(res);
      if (data.cookies) setCookiesStatus(data.cookies);
    } catch {
      // ignore transient error
    }
  }, []);

  const loadJobs = useCallback(async () => {
    try {
      const res = await fetch('/api/clip/jobs', { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await safeReadJson<{ jobs?: ClipJobRecord[] }>(res);
      const list = data.jobs || [];
      setJobs(list);
      setSelectedJobId((previous) => {
        if (previous && list.some((job) => job.id === previous)) return previous;
        return list[0]?.id || null;
      });
    } catch {
      // erreur réseau transitoire : le prochain tick réessaie
    }
  }, []);

  useEffect(() => {
    void loadJobs();
    void loadCookiesStatus();
  }, [loadJobs, loadCookiesStatus]);

  const hasRunningJob = jobs.some((job) => job.status === 'running');
  useEffect(() => {
    if (!hasRunningJob) return;
    const timer = window.setInterval(() => void loadJobs(), 2500);
    return () => window.clearInterval(timer);
  }, [hasRunningJob, loadJobs]);

  const selectedJob = useMemo(
    () => jobs.find((job) => job.id === selectedJobId) || jobs[0] || null,
    [jobs, selectedJobId]
  );

  const activeLocalId = useMemo(() => {
    if (uploadedId) return uploadedId;
    if (source?.isLocal && source.id) return source.id;
    const trimmed = url.trim();
    if (trimmed.startsWith('local:')) {
      return trimmed.slice('local:'.length).replace(/[^a-zA-Z0-9_-]/g, '') || null;
    }
    return null;
  }, [uploadedId, source, url]);

  const handleProbe = async () => {
    if (!url.trim()) return;
    setProbing(true);
    setProbeError(null);
    setSource(null);
    try {
      const res = await fetch('/api/clip/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ url: url.trim() }),
      });
      const data = await safeReadJson<{ source?: ClipSourceInfo; error?: string }>(res);
      if (!res.ok || !data.source) throw new Error(data.error || 'Source illisible.');
      setSource(data.source);
      if (data.source.isLocal && data.source.id) {
        setUploadedId(data.source.id);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Source illisible.';
      setProbeError(msg);
      if (/cookies|anti-bot/i.test(msg)) setCookiesOpen(true);
    } finally {
      setProbing(false);
    }
  };

  const handleVideoUpload = async (file: File) => {
    setUploading(true);
    setUploadProgress(0);
    setProbeError(null);
    setUploadNote(null);
    try {
      const data = await uploadFileInChunks<{ source?: ClipSourceInfo }>(
        file,
        {
          initUrl: '/api/clip/upload/init',
          chunkUrl: '/api/clip/upload/chunk',
          completeUrl: '/api/clip/upload/complete',
        },
        {
          onProgress: (pct) => setUploadProgress(pct),
        }
      );
      if (!data.source) throw new Error('Import impossible.');
      setSource(data.source);
      setUrl(data.source.url);
      setUploadedId(data.source.id || null);
      setUploadNote(
        'Fichier importé. Tu peux ajouter un fichier .vtt/.srt ou laisser la transcription audio automatique.'
      );
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : 'Import impossible.');
    } finally {
      setUploading(false);
      setUploadProgress(null);
      if (videoInputRef.current) videoInputRef.current.value = '';
    }
  };

  const handleSubtitlesUpload = async (file: File) => {
    if (!activeLocalId) return;
    setUploading(true);
    setProbeError(null);
    try {
      const text = await file.text();
      const res = await fetch(
        `/api/clip/upload-subtitles?video=${encodeURIComponent(activeLocalId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'text/vtt' },
          credentials: 'same-origin',
          body: text,
        }
      );
      const data = await safeReadJson<{ error?: string }>(res);
      if (!res.ok) throw new Error(data.error || 'Sous-titres refusés.');
      setUploadNote('Sous-titres liés : la transcription utilisera ces timings.');
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : 'Sous-titres refusés.');
    } finally {
      setUploading(false);
      if (subsInputRef.current) subsInputRef.current.value = '';
    }
  };

  const handleSaveCookies = async (rawContent: string) => {
    if (!rawContent.trim()) return;
    setCookiesBusy(true);
    setCookiesErr(null);
    setCookiesMsg(null);
    try {
      const res = await fetch('/api/clip/cookies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ content: rawContent }),
      });
      const data = await safeReadJson<{ cookies?: ClipCookiesStatus; error?: string }>(res);
      if (!res.ok || !data.cookies) {
        throw new Error(data.error || 'Import cookies impossible.');
      }
      setCookiesStatus(data.cookies);
      setCookiesText('');
      setCookiesMsg(
        data.cookies.hasYouTubeAuth
          ? `${data.cookies.count} cookies YouTube enregistrés sur le serveur.`
          : `${data.cookies.count} cookies enregistrés (aucun domaine YouTube détecté).`
      );
    } catch (err) {
      setCookiesErr(err instanceof Error ? err.message : 'Cookies invalides.');
    } finally {
      setCookiesBusy(false);
      if (cookiesInputRef.current) cookiesInputRef.current.value = '';
    }
  };

  const handleClearCookies = async () => {
    setCookiesBusy(true);
    setCookiesErr(null);
    setCookiesMsg(null);
    try {
      const res = await fetch('/api/clip/cookies', {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      const data = await safeReadJson<{ cookies?: ClipCookiesStatus }>(res);
      if (data.cookies) setCookiesStatus(data.cookies);
      setCookiesMsg('Cookies YouTube effacés.');
    } catch {
      setCookiesErr('Impossible de supprimer les cookies.');
    } finally {
      setCookiesBusy(false);
    }
  };

  const handleStart = async () => {
    if (!url.trim()) return;
    setStarting(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/clip/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          url: url.trim(),
          count,
          wantsTikTokRewards: wantsRewards,
          framingMode,
        }),
      });
      const data = await safeReadJson<{ job?: ClipJobRecord; error?: string }>(res);
      if (!res.ok || !data.job) throw new Error(data.error || 'Démarrage impossible.');
      setSelectedJobId(data.job.id);
      await loadJobs();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Démarrage impossible.');
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = async (jobId: string) => {
    setCancellingId(jobId);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/clip/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const data = await safeReadJson<{ error?: string }>(res).catch(() => ({ error: undefined }));
        throw new Error(data.error || 'Annulation impossible.');
      }
      await loadJobs();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Annulation impossible.');
    } finally {
      setCancellingId(null);
    }
  };

  const handleDelete = async (jobId: string) => {
    setDeletingId(jobId);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/clip/jobs/${encodeURIComponent(jobId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const data = await safeReadJson<{ error?: string }>(res).catch(() => ({ error: undefined }));
        throw new Error(data.error || 'Suppression impossible.');
      }
      await loadJobs();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Suppression impossible.');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="w-full max-w-[1160px] mx-auto px-4 sm:px-6 py-6">
      <div className="flex items-start justify-between gap-3 flex-wrap mb-5">
        <div>
          <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-[#14161B] text-white text-[11px] font-bold uppercase tracking-wide">
            <Scissors className="w-3.5 h-3.5" aria-hidden="true" />
            Clipping one shot
          </div>
          <h1 className="mt-2 text-2xl sm:text-3xl font-extrabold tracking-tight text-[#14161B]">
            Un lien long. Des shorts verticaux prêts à publier.
          </h1>
          <p className="mt-1 text-sm text-[#5C5F68] max-w-[680px]">
            Téléchargement, transcription, sélection, cadrage plein écran, sous-titres 3 mots,
            censure de modération, QC et fiche de publication : tout est appliqué automatiquement.
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenPublish}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E3DED3] bg-white hover:border-[#059669] text-xs font-bold text-[#14161B] cursor-pointer"
        >
          <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          Publication
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <section className="lg:col-span-5 flex flex-col gap-4">
          <div className="rounded-2xl border border-[#E3DED3] bg-[#FCFBF8] p-4">
            <label htmlFor="clip-url" className="block text-xs font-bold text-[#14161B] mb-1.5">
              Lien de la vidéo source
            </label>
            <div className="flex gap-2">
              <input
                id="clip-url"
                type="text"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://youtu.be/…"
                className="flex-1 min-w-0 h-10 px-3 rounded-xl border border-[#E3DED3] bg-white text-sm text-[#14161B] focus:outline-none focus:border-[#258EFF]"
              />
              <button
                type="button"
                onClick={() => void handleProbe()}
                disabled={probing || !url.trim()}
                className="h-10 px-3 rounded-xl bg-[#14161B] text-white text-xs font-bold disabled:opacity-40 cursor-pointer inline-flex items-center gap-1.5"
              >
                {probing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Youtube className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                Analyser
              </button>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <input
                ref={videoInputRef}
                type="file"
                accept="video/mp4,video/quicktime,.mp4,.mov,.mkv,.webm"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void handleVideoUpload(file);
                }}
              />
              <input
                ref={subsInputRef}
                type="file"
                accept=".vtt,.srt,text/vtt"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void handleSubtitlesUpload(file);
                }}
              />
              <input
                ref={cookiesInputRef}
                type="file"
                accept=".txt,text/plain"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) {
                    void file.text().then((raw) => handleSaveCookies(raw));
                  }
                }}
              />
              <button
                type="button"
                onClick={() => videoInputRef.current?.click()}
                disabled={uploading}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#E3DED3] bg-white text-[10px] font-bold text-[#14161B] disabled:opacity-40 cursor-pointer"
              >
                {uploading ? (
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                ) : (
                  <FolderDown className="w-3 h-3" aria-hidden="true" />
                )}
                {uploading && uploadProgress !== null
                  ? `Import ${uploadProgress} %`
                  : 'Importer un fichier'}
              </button>
              {activeLocalId && (
                <button
                  type="button"
                  onClick={() => subsInputRef.current?.click()}
                  disabled={uploading}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#E3DED3] bg-white text-[10px] font-bold text-[#14161B] disabled:opacity-40 cursor-pointer"
                >
                  Ajouter sous-titres (.vtt/.srt)
                </button>
              )}
              <button
                type="button"
                onClick={() => setCookiesOpen((prev) => !prev)}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[10px] font-bold cursor-pointer ${
                  cookiesStatus?.configured
                    ? 'border-[#059669]/40 bg-[#059669]/10 text-[#047857]'
                    : 'border-[#E3DED3] bg-white text-[#5C5F68] hover:text-[#14161B]'
                }`}
              >
                <KeyRound className="w-3 h-3" aria-hidden="true" />
                {cookiesStatus?.configured
                  ? `Cookies YouTube (${cookiesStatus.count})`
                  : 'Cookies YouTube'}
              </button>
            </div>
            <p className="mt-1 text-[10px] text-[#8A8D95]">
              YouTube bloque le serveur ? Importe tes cookies YouTube ou la vidéo (MP4/MOV/MKV/WebM) et son fichier VTT/SRT.
            </p>

            {cookiesOpen && (
              <div className="mt-2.5 rounded-xl border border-[#E3DED3] bg-white p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold text-[#14161B]">
                    Cookies YouTube (contournement anti-bot serveur)
                  </span>
                  {cookiesStatus?.configured && cookiesStatus.source === 'uploaded' && (
                    <button
                      type="button"
                      onClick={() => void handleClearCookies()}
                      disabled={cookiesBusy}
                      className="text-[10px] font-bold text-[#DC2626] hover:underline cursor-pointer"
                    >
                      Effacer
                    </button>
                  )}
                </div>
                <p className="text-[10px] text-[#5C5F68] leading-snug">
                  Exporte tes cookies au format Netscape depuis youtube.com (extension « Get cookies.txt LOCALLY »), puis importe le fichier .txt ou colle le contenu ci-dessous.
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => cookiesInputRef.current?.click()}
                    disabled={cookiesBusy}
                    className="px-2.5 py-1 rounded-lg bg-[#14161B] text-white text-[10px] font-bold cursor-pointer disabled:opacity-50"
                  >
                    Charger cookies.txt
                  </button>
                  {cookiesStatus?.configured && (
                    <span className="text-[10px] font-semibold text-[#047857]">
                      Actif ({cookiesStatus.count} entrées ·{' '}
                      {cookiesStatus.source === 'env' ? 'variable serveur' : 'fichier importé'})
                    </span>
                  )}
                </div>
                <textarea
                  rows={3}
                  value={cookiesText}
                  onChange={(event) => setCookiesText(event.target.value)}
                  placeholder="# Netscape HTTP Cookie File&#10;.youtube.com	TRUE	/	TRUE	..."
                  className="w-full rounded-lg border border-[#E3DED3] bg-[#FCFBF8] p-2 font-mono text-[10px] text-[#14161B] focus:outline-none focus:border-[#258EFF]"
                />
                {cookiesText.trim() && (
                  <button
                    type="button"
                    onClick={() => void handleSaveCookies(cookiesText)}
                    disabled={cookiesBusy}
                    className="px-3 py-1 rounded-lg bg-[#258EFF] text-white text-[10px] font-bold cursor-pointer disabled:opacity-50"
                  >
                    Enregistrer les cookies collés
                  </button>
                )}
                {cookiesMsg && <p className="text-[10px] font-semibold text-[#047857]">{cookiesMsg}</p>}
                {cookiesErr && <p className="text-[10px] font-semibold text-[#B91C1C]">{cookiesErr}</p>}
              </div>
            )}

            {uploadNote && (
              <p className="mt-2 text-[11px] text-[#047857]">{uploadNote}</p>
            )}

            {probeError && (
              <p className="mt-2 text-xs text-[#B91C1C] flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                {probeError}
              </p>
            )}

            {source && (
              <div className="mt-3 rounded-xl border border-[#E3DED3] bg-white p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-bold text-[#14161B] leading-snug line-clamp-2">
                      {source.title}
                    </p>
                    <p className="mt-0.5 text-[11px] text-[#5C5F68]">
                      {source.channel || 'chaîne inconnue'} · {formatDuration(source.durationSec)}
                      {typeof source.viewCount === 'number'
                        ? ` · ${source.viewCount.toLocaleString('fr-FR')} vues`
                        : ''}
                    </p>
                  </div>
                  {source.thumbnailUrl && (
                    <img
                      src={source.thumbnailUrl}
                      alt=""
                      className="w-20 h-11 rounded-lg object-cover shrink-0"
                    />
                  )}
                </div>
                <div
                  className={`mt-2 inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] font-bold ${freshnessTone(source.freshness.level)}`}
                >
                  <Clock className="w-3 h-3" aria-hidden="true" />
                  {source.freshness.label}
                </div>
                <p className="mt-1.5 text-[11px] text-[#5C5F68]">{source.freshness.advice}</p>
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-[#E3DED3] bg-[#FCFBF8] p-4">
            <p className="text-xs font-bold text-[#14161B] mb-2">Réglages</p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="clip-count" className="block text-[11px] font-semibold text-[#5C5F68] mb-1">
                  Nombre de clips
                </label>
                <select
                  id="clip-count"
                  value={count}
                  onChange={(event) => setCount(Number(event.target.value))}
                  className="w-full h-9 px-2 rounded-lg border border-[#E3DED3] bg-white text-xs font-bold cursor-pointer"
                >
                  {[1, 2, 3, 4, 5, 6, 8].map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="clip-framing" className="block text-[11px] font-semibold text-[#5C5F68] mb-1">
                  Cadrage
                </label>
                <select
                  id="clip-framing"
                  value={framingMode}
                  onChange={(event) => setFramingMode(event.target.value)}
                  className="w-full h-9 px-2 rounded-lg border border-[#E3DED3] bg-white text-xs font-bold cursor-pointer"
                >
                  {FRAMING_LABELS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <label className="mt-3 flex items-start gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={wantsRewards}
                onChange={(event) => setWantsRewards(event.target.checked)}
                className="mt-0.5"
              />
              <span className="text-[11px] text-[#5C5F68] leading-snug">
                <span className="font-bold text-[#14161B]">TikTok Creator Rewards</span> — force
                chaque clip à dépasser 60 s, sinon il ne rapporte rien.
              </span>
            </label>

            <button
              type="button"
              onClick={() => void handleStart()}
              disabled={starting || !url.trim()}
              className="mt-3 w-full h-11 rounded-xl bg-[#258EFF] hover:bg-[#1C6FD1] text-white text-sm font-extrabold disabled:opacity-40 cursor-pointer inline-flex items-center justify-center gap-2"
            >
              {starting ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <Sparkles className="w-4 h-4" aria-hidden="true" />
              )}
              Lancer le clipping
            </button>
            {errorMsg && (
              <p className="mt-2 text-xs text-[#B91C1C] flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                {errorMsg}
              </p>
            )}
          </div>

          <div className="rounded-2xl border border-[#E3DED3] bg-white p-4">
            <p className="text-xs font-bold text-[#14161B] mb-2 flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-[#059669]" aria-hidden="true" />
              Appliqué sans intervention
            </p>
            <ul className="grid grid-cols-1 gap-1.5">
              {RULES.map((rule) => (
                <li key={rule} className="flex items-start gap-1.5 text-[11px] text-[#5C5F68]">
                  <Check className="w-3.5 h-3.5 text-[#059669] shrink-0 mt-0.5" aria-hidden="true" />
                  {rule}
                </li>
              ))}
            </ul>
          </div>
        </section>

        <section className="lg:col-span-7 flex flex-col gap-3">
          {jobs.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-[#E3DED3] bg-[#FCFBF8] p-10 text-center">
              <FolderDown className="w-8 h-8 text-[#B9B3A6] mx-auto" aria-hidden="true" />
              <p className="mt-2 text-sm font-bold text-[#14161B]">Aucun clipping pour l’instant</p>
              <p className="mt-1 text-xs text-[#5C5F68]">
                Colle un lien, lance, et récupère des clips verticaux avec leur QC.
              </p>
            </div>
          ) : (
            jobs.map((job) => {
              const progress = STEP_PROGRESS[job.step] ?? 0;
              const isSelected = job.id === selectedJob?.id;
              return (
                <article
                  key={job.id}
                  className={`rounded-2xl border bg-[#FCFBF8] p-4 transition-colors ${
                    isSelected ? 'border-[#258EFF]' : 'border-[#E3DED3]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedJobId(job.id)}
                    className="w-full text-left cursor-pointer"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-[#14161B] truncate">
                          {job.source?.title || 'Source en cours d’analyse'}
                        </p>
                        <p className="text-[11px] text-[#5C5F68] mt-0.5">
                          {job.currentStepLabel}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 text-[10px] font-extrabold uppercase px-2 py-1 rounded-lg ${
                          job.status === 'completed'
                            ? 'bg-[#059669]/10 text-[#047857]'
                            : job.status === 'failed'
                              ? 'bg-[#DC2626]/10 text-[#B91C1C]'
                              : job.status === 'partial'
                                ? 'bg-[#D97706]/10 text-[#B45309]'
                                : 'bg-[#258EFF]/10 text-[#1C6FD1]'
                        }`}
                      >
                        {job.status === 'running' ? 'en cours' : job.status}
                      </span>
                    </div>

                    <div className="mt-2 h-1.5 rounded-full bg-[#EAE7DF] overflow-hidden">
                      <div
                        className={`h-full rounded-full ${
                          job.status === 'failed' ? 'bg-[#DC2626]' : 'bg-[#258EFF]'
                        }`}
                        style={{ width: `${progress}%` }}
                      />
                    </div>
                  </button>

                  {job.error && (
                    <p className="mt-2 text-xs text-[#B91C1C] flex items-start gap-1.5">
                      <XCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                      {job.error}
                    </p>
                  )}

                  {job.warnings.length > 0 && (
                    <ul className="mt-2 flex flex-col gap-1">
                      {job.warnings.map((warning, idx) => (
                        <li
                          key={`${job.id}-warn-${idx}`}
                          className="text-[11px] text-[#B45309] flex items-start gap-1.5"
                        >
                          <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" aria-hidden="true" />
                          {warning}
                        </li>
                      ))}
                    </ul>
                  )}

                  {isSelected && job.items.length > 0 && (
                    <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {job.items.map((item) => (
                        <div
                          key={item.slug}
                          className="rounded-xl border border-[#E3DED3] bg-white overflow-hidden"
                        >
                          <div className="flex gap-2 p-2">
                            <div className="w-[68px] h-[121px] rounded-lg bg-[#14161B] overflow-hidden shrink-0 flex items-center justify-center">
                              {item.coverUrl ? (
                                <img
                                  src={item.coverUrl}
                                  alt=""
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <Film className="w-5 h-5 text-white/40" aria-hidden="true" />
                              )}
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="text-[11px] font-bold text-[#14161B] leading-snug line-clamp-2">
                                {item.title}
                              </p>
                              <p className="text-[10px] text-[#5C5F68] mt-0.5">
                                {item.duration.toFixed(0)} s · {item.framingMode || 'cadrage…'}
                              </p>
                              {item.quality && (
                                <p
                                  className={`mt-0.5 text-[10px] font-bold ${
                                    item.quality.passed ? 'text-[#047857]' : 'text-[#B91C1C]'
                                  }`}
                                >
                                  QC {item.quality.score}/{item.quality.maxScore}
                                </p>
                              )}
                              <div className="mt-1 flex flex-wrap gap-1">
                                {item.quality?.checks.map((check) => (
                                  <span
                                    key={check.id}
                                    title={`${check.label} — ${check.details}`}
                                    className={`inline-flex items-center gap-0.5 px-1 py-0.5 rounded text-[9px] font-bold ${
                                      check.passed
                                        ? 'bg-[#059669]/10 text-[#047857]'
                                        : check.blocking
                                          ? 'bg-[#DC2626]/10 text-[#B91C1C]'
                                          : 'bg-[#D97706]/10 text-[#B45309]'
                                    }`}
                                  >
                                    {check.passed ? (
                                      <Check className="w-2.5 h-2.5" aria-hidden="true" />
                                    ) : (
                                      <X className="w-2.5 h-2.5" aria-hidden="true" />
                                    )}
                                    {check.id.replace(/_/g, ' ')}
                                  </span>
                                ))}
                              </div>
                            </div>
                          </div>

                          {item.outputUrl && (
                            <div className="px-2 pb-2 flex items-center gap-1.5">
                              <a
                                href={item.outputUrl}
                                download
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#14161B] text-white text-[10px] font-bold"
                              >
                                <Download className="w-3 h-3" aria-hidden="true" />
                                MP4
                              </a>
                              {item.captionUrl && (
                                <a
                                  href={item.captionUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#E3DED3] text-[10px] font-bold text-[#14161B]"
                                >
                                  Légende
                                </a>
                              )}
                              {item.postUrl && (
                                <a
                                  href={item.postUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#E3DED3] text-[10px] font-bold text-[#14161B]"
                                >
                                  Post
                                </a>
                              )}
                              {item.projectId && (
                                <button
                                  type="button"
                                  onClick={() => void onOpenProjectInPlayer(item.projectId as string)}
                                  className="ml-auto inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#258EFF]/10 text-[#1C6FD1] text-[10px] font-bold cursor-pointer"
                                >
                                  <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                  Lecteur
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="text-[10px] text-[#8A8D95]">
                      {job.completedCount}/{job.totalCount || '?'} prêt(s) ·{' '}
                      {new Date(job.createdAt).toLocaleString('fr-FR')}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {job.status === 'running' && (
                        <button
                          type="button"
                          onClick={() => void handleCancel(job.id)}
                          disabled={cancellingId === job.id}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-bold text-[#B45309] hover:bg-[#D97706]/10 disabled:opacity-40 cursor-pointer"
                        >
                          <XCircle className="w-3 h-3" aria-hidden="true" />
                          Annuler
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleDelete(job.id)}
                        disabled={job.status === 'running' || deletingId === job.id}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-bold text-[#8A8D95] hover:text-[#B91C1C] disabled:opacity-40 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" aria-hidden="true" />
                        Supprimer
                      </button>
                    </div>
                  </div>
                </article>
              );
            })
          )}
        </section>
      </div>
    </div>
  );
};
