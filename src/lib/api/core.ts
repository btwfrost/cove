export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
    ...options,
  });
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : 'Something went wrong.';
    throw new ApiError(response.status, message);
  }
  return payload as T;
}

export const json = (body: unknown) => JSON.stringify(body);

/** Sends any file as a download attachment. The server keeps the name. */
export const uploadFile = async (file: File) => {
  const name = encodeURIComponent(file.name.slice(0, 120));
  const response = await fetch(`/api/media?kind=file&name=${name}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': file.type || 'application/octet-stream' },
    body: file,
  });
  const text = await response.text();
  let payload: { media?: { id: string; url: string; name?: string; size?: number }; error?: string } = {};
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = {};
    }
  }
  if (!response.ok || !payload.media) {
    throw new ApiError(response.status, payload.error ?? 'Could not upload that file.');
  }
  return payload as { media: { id: string; url: string; name?: string; size?: number } };
};

/** Sends the raw image or video bytes. The server checks the type and the size. */
export const uploadImage = async (
  file: Blob,
  kind:
    | 'avatar'
    | 'banner'
    | 'server-banner'
    | 'icon'
    | 'message'
    | 'video'
    | 'background'
    | 'bot-avatar'
    | 'bot-banner'
    | 'emoji'
    | 'sticker'
    | 'sound',
) => {
  const response = await fetch(`/api/media?kind=${kind}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': file.type || 'application/octet-stream' },
    body: file,
  });
  const text = await response.text();
  let payload: { media?: { id: string; url: string }; error?: string } = {};
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = {};
    }
  }
  if (!response.ok || !payload.media) {
    throw new ApiError(response.status, payload.error ?? 'Could not upload that picture.');
  }
  return payload as { media: { id: string; url: string } };
};
