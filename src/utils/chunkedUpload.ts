export async function safeReadJson<T = Record<string, unknown>>(res: Response): Promise<T> {
  const raw = await res.text();
  const trimmed = raw.trim();
  if (!trimmed) {
    return {} as T;
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    if (res.status === 413) {
      throw new Error(
        'Le fichier dépasse la taille maximale autorisée pour une requête (HTTP 413). Réessaie avec l’envoi fragmenté ou un fichier plus léger.'
      );
    }
    if (trimmed.startsWith('<')) {
      throw new Error(
        `Réponse HTML inattendue du serveur (HTTP ${res.status || 502}). Vérifie la connexion ou réessaie.`
      );
    }
    throw new Error(`Réponse serveur invalide (HTTP ${res.status || 500}).`);
  }
}

export interface ChunkedUploadEndpoints {
  initUrl: string;
  chunkUrl: string;
  completeUrl: string;
}

export interface ChunkedUploadOptions {
  chunkSize?: number;
  onProgress?: (percent: number) => void;
}

const DEFAULT_CHUNK_SIZE = 6 * 1024 * 1024; // 6 Mo : passe largement sous le plafond 32 Mo de Cloud Run / proxies

export async function uploadFileInChunks<T>(
  file: File,
  endpoints: ChunkedUploadEndpoints,
  options: ChunkedUploadOptions = {}
): Promise<T> {
  const chunkSize = Math.max(256 * 1024, options.chunkSize || DEFAULT_CHUNK_SIZE);
  options.onProgress?.(0);

  const initRes = await fetch(endpoints.initUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({
      name: file.name,
      size: file.size,
    }),
  });
  const initData = await safeReadJson<{ uploadId?: string; error?: string }>(initRes);
  if (!initRes.ok || !initData.uploadId) {
    throw new Error(initData.error || 'Impossible de démarrer l’envoi du fichier.');
  }

  const uploadId = initData.uploadId;
  const totalBytes = Math.max(1, file.size);
  let offset = 0;

  while (offset < file.size) {
    const end = Math.min(file.size, offset + chunkSize);
    const slice = file.slice(offset, end);
    const separator = endpoints.chunkUrl.includes('?') ? '&' : '?';
    const chunkRes = await fetch(
      `${endpoints.chunkUrl}${separator}id=${encodeURIComponent(uploadId)}&offset=${offset}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        credentials: 'same-origin',
        body: slice,
      }
    );
    const chunkData = await safeReadJson<{ receivedBytes?: number; error?: string }>(chunkRes);
    if (!chunkRes.ok) {
      throw new Error(chunkData.error || `Échec d’envoi du fragment à ${Math.round((offset / totalBytes) * 100)} %.`);
    }
    offset = end;
    options.onProgress?.(Math.min(99, Math.round((offset / totalBytes) * 100)));
  }

  const completeRes = await fetch(endpoints.completeUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ uploadId, name: file.name }),
  });
  const completeData = await safeReadJson<T & { error?: string }>(completeRes);
  if (!completeRes.ok) {
    throw new Error(completeData.error || 'Finalisation de l’import impossible.');
  }
  options.onProgress?.(100);
  return completeData;
}
