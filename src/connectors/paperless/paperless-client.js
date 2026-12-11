// Paperless-ngx REST client (API v10) for the Tier T connector.
// Evidence block (live discovery 2026-12-11, disposable v3.5.1 stack,
// project paperless-conn, port 18081; see README "Live discovery"):
// - Trash list route literal VERIFIED: GET /api/trash/ -> 200 paginated
//   {count,next,previous,results:[document...]} (deleted_at set on rows).
//   /api/trash/documents/ also answered 200 with the same list;
//   /api/documents/trash/ -> 404. DELETE /api/documents/{id}/ -> 204
//   soft-deletes into trash and does NOT bump `modified`.
// - Document list/detail (Accept: application/json;version=10): root
//   fields carry `content` (latest version) and `versions:[{id, added,
//   version_label, checksum, is_root}]`; no root checksum, no
//   archive_checksum on a text document's version entry. Permissions
//   field is `permissions` ({view,change}), `created` is a date only.
// - Webhook payload shape: see README (live run 2) or NOT RUN there.

export class PaperlessCredentialError extends Error {
  constructor(status) {
    super(`paperless credential failure (HTTP ${status}); connector must pause without tombstoning`);
    this.name = 'PaperlessCredentialError';
    this.status = status;
  }
}

export class PaperlessNotFoundError extends Error {
  constructor(message = 'paperless resource not found (HTTP 404)') {
    super(message);
    this.name = 'PaperlessNotFoundError';
    this.status = 404;
  }
}

export class PaperlessApiError extends Error {
  constructor(status, message) {
    super(message ?? `paperless request failed with status ${status}`);
    this.name = 'PaperlessApiError';
    this.status = status;
  }
}

// Default trash candidates, tried in order on HTTP 404 only. The primary
// entry is the configured trashPath; the rest are fallbacks. Primary
// verified live (see header); fallbacks retained for other versions.
export const DEFAULT_TRASH_CANDIDATES = [
  '/api/trash/',
  '/api/trash/documents/',
  '/api/documents/trash/'
];

function requireText(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be non-empty text`);
  }
}

function numericId(value) {
  const n = Number(value);
  return Number.isInteger(n) && String(value).trim() !== '' ? n : null;
}

// Resolve the effective version of a raw API v10 document.
// Versions entries may be objects ({id, checksum, archive_checksum, content?})
// or bare ids. Latest means the greatest numeric version id when ids are
// numeric, otherwise the last entry. Checksum/content fall back to the root
// fields for pre-v10 shapes.
export function resolveEffectiveVersion(raw, requestedVersion = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('document must be an object');
  }
  const entries = (Array.isArray(raw.versions) ? raw.versions : []).map((entry) => {
    if (entry && typeof entry === 'object') {
      return {
        version_id: entry.id ?? entry.version_id ?? entry.document_id ?? null,
        checksum: entry.checksum ?? null,
        archive_checksum: entry.archive_checksum ?? null,
        content: entry.content ?? null
      };
    }
    return { version_id: entry, checksum: null, archive_checksum: null, content: null };
  });

  let effective = null;
  if (requestedVersion !== null && requestedVersion !== undefined) {
    effective = entries.find((e) => String(e.version_id) === String(requestedVersion)) ??
      { version_id: requestedVersion, checksum: null, archive_checksum: null, content: null };
  } else if (entries.length > 0) {
    const allNumeric = entries.every((e) => numericId(e.version_id) !== null);
    effective = allNumeric
      ? entries.reduce((best, e) => (numericId(e.version_id) > numericId(best.version_id) ? e : best))
      : entries[entries.length - 1];
  } else {
    effective = { version_id: raw.id ?? null, checksum: null, archive_checksum: null, content: null };
  }

  return {
    version_id: effective.version_id ?? raw.id ?? null,
    checksum: effective.checksum ?? raw.checksum ?? null,
    archive_checksum: effective.archive_checksum ?? raw.archive_checksum ?? null,
    content: effective.content ?? raw.content ?? null
  };
}

export function createPaperlessClient({
  baseUrl,
  token,
  tokenEnv,
  fetch = globalThis.fetch,
  apiVersion = '10',
  trashPath = DEFAULT_TRASH_CANDIDATES[0],
  trashPathCandidates = DEFAULT_TRASH_CANDIDATES.slice(1),
  timeoutMs = 30000
} = {}) {
  requireText(baseUrl, 'baseUrl');
  if (typeof fetch !== 'function') throw new TypeError('fetch must be a function');
  const resolvedToken = token ?? (tokenEnv ? process.env[tokenEnv] : undefined);
  requireText(resolvedToken, 'token (or tokenEnv naming a set env var)');
  // The token is never logged and never included in error messages.
  const origin = baseUrl.replace(/\/+$/, '');

  function headers() {
    return {
      Authorization: `Token ${resolvedToken}`,
      Accept: `application/json;version=${apiVersion}`
    };
  }

  async function request(path, { allow404 = false } = {}) {
    let response;
    try {
      response = await fetch(`${origin}${path}`, {
        method: 'GET',
        headers: headers(),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new PaperlessApiError(0, 'paperless request timed out');
      }
      throw new PaperlessApiError(0, 'paperless request failed');
    }
    if (response.status === 401 || response.status === 403) {
      throw new PaperlessCredentialError(response.status);
    }
    if (response.status === 404) {
      if (allow404) return null;
      throw new PaperlessNotFoundError(`paperless resource not found: ${path}`);
    }
    if (!response.ok) {
      throw new PaperlessApiError(response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new PaperlessApiError(response.status, 'paperless response must be valid JSON');
    }
  }

  function listQuery({ page, pageSize, ordering, modifiedGte }) {
    const params = new URLSearchParams();
    if (ordering) params.set('ordering', ordering);
    if (pageSize) params.set('page_size', String(pageSize));
    if (page) params.set('page', String(page));
    if (modifiedGte) params.set('modified__gte', String(modifiedGte));
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  }

  return {
    async listDocuments({ modifiedGte, ordering = 'modified,id', pageSize = 1000, page = 1, fullPerms = true } = {}) {
      const params = new URLSearchParams();
      if (ordering) params.set('ordering', ordering);
      if (pageSize) params.set('page_size', String(pageSize));
      if (page) params.set('page', String(page));
      if (modifiedGte) params.set('modified__gte', String(modifiedGte));
      if (fullPerms) params.set('full_perms', 'true');
      return request(`/api/documents/?${params.toString()}`);
    },

    async getDocument(id, { version } = {}) {
      if (id === null || id === undefined || String(id) === '') {
        throw new TypeError('id must be provided');
      }
      const qs = version !== null && version !== undefined ? `?version=${encodeURIComponent(String(version))}` : '';
      return request(`/api/documents/${encodeURIComponent(String(id))}/${qs}`);
    },

    // Trash list route verified live at /api/trash/ (see header); tries
    // the configured path first, then candidates, advancing only on 404.
    async listTrash({ page = 1, pageSize = 1000 } = {}) {
      const suffix = listQuery({ page, pageSize });
      const tried = [];
      for (const candidate of [trashPath, ...trashPathCandidates]) {
        tried.push(candidate);
        const body = await request(`${candidate}${suffix}`, { allow404: true });
        if (body !== null) return body;
      }
      throw new PaperlessNotFoundError(`paperless trash route not found; tried: ${tried.join(', ')}`);
    }
  };
}
