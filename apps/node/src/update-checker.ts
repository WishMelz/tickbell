import type { CoreLogger, UpdateCheckResult } from '@tickbell/core';

export const DEFAULT_UPDATE_CHECK_URL = 'https://api.github.com/repos/WishMelz/tickbell/releases/latest';
const DEFAULT_RELEASE_FALLBACK_URL = 'https://github.com/WishMelz/tickbell/releases';
const FETCH_TIMEOUT_MS = 5_000;
const MAX_RELEASE_NOTES_LEN = 3_000;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = normalizeVersion(raw);
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
    prerelease: match[4] ?? '',
  };
}

/**
 * Returns > 0 if `latest` is strictly newer than `current`, 0 if equal, < 0 if older.
 */
export function compareSemver(latest: string, current: string): number {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  // Stable release is newer than a prerelease of the same version
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && !b.prerelease) return -1;
  return a.prerelease.localeCompare(b.prerelease);
}

interface GitHubReleaseResponse {
  tag_name?: unknown;
  html_url?: unknown;
  body?: unknown;
  published_at?: unknown;
  draft?: unknown;
  prerelease?: unknown;
}

export interface UpdateCheckerOptions {
  enabled: boolean;
  currentVersion: string;
  releaseApiUrl: string;
  cacheTtlMs: number;
  /** Dev-only mock version (ignored in production) to preview the upgrade dialog locally. */
  mockVersion?: string;
  logger?: CoreLogger;
  fetchImpl?: typeof fetch;
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function createGitHubReleaseChecker(options: UpdateCheckerOptions): (force: boolean) => Promise<UpdateCheckResult> {
  const currentVersion = normalizeVersion(options.currentVersion);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  let cached: { value: UpdateCheckResult; expiresAt: number } | null = null;
  let inflight: Promise<UpdateCheckResult> | null = null;

  const buildMockResult = (mockVer: string): UpdateCheckResult => {
    const latestVersion = normalizeVersion(mockVer);
    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
    const nowIso = new Date().toISOString();
    return {
      supported: true,
      currentVersion,
      latestVersion,
      hasUpdate,
      releaseUrl: `https://github.com/WishMelz/tickbell/releases/tag/v${latestVersion}`,
      releaseNotes: [
        `### TickBell v${latestVersion} 更新亮点`,
        '- 新增：Docker 自部署版本支持自动检测 GitHub Release 新版本并弹窗提示',
        '- 优化：主页提醒列表通知渠道改用品牌小图标，视觉识别更清晰',
        '- 优化：支持软删除仅被历史日志引用的通知渠道，完整保留历史投递记录',
        '- 优化：全量覆盖恢复简化为管理密码 + 二次确认弹窗，恢复后保持登录态',
      ].join('\n'),
      publishedAt: nowIso,
      checkedAt: nowIso,
    };
  };

  return async (force: boolean): Promise<UpdateCheckResult> => {
    if (!options.enabled) {
      return {
        supported: false,
        currentVersion,
        latestVersion: null,
        hasUpdate: false,
        releaseUrl: null,
        releaseNotes: null,
        publishedAt: null,
        checkedAt: null,
      };
    }

    if (options.mockVersion && options.mockVersion.trim()) {
      return buildMockResult(options.mockVersion);
    }

    const now = Date.now();
    if (!force && cached && now < cached.expiresAt) {
      return cached.value;
    }
    if (inflight) {
      return inflight;
    }

    inflight = (async (): Promise<UpdateCheckResult> => {
      const checkedAt = new Date().toISOString();
      try {
        const res = await fetchFn(options.releaseApiUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `TickBell/${currentVersion}`,
          },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }

        const payload = (await res.json()) as GitHubReleaseResponse;
        if (payload.draft === true || payload.prerelease === true) {
          const result: UpdateCheckResult = {
            supported: true,
            currentVersion,
            latestVersion: null,
            hasUpdate: false,
            releaseUrl: DEFAULT_RELEASE_FALLBACK_URL,
            releaseNotes: null,
            publishedAt: null,
            checkedAt,
          };
          cached = { value: result, expiresAt: Date.now() + options.cacheTtlMs };
          return result;
        }

        const rawTag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
        const latestVersion = rawTag ? normalizeVersion(rawTag) : null;
        const rawUrl = typeof payload.html_url === 'string' ? payload.html_url.trim() : '';
        const releaseUrl = rawUrl && isSafeHttpUrl(rawUrl) ? rawUrl : DEFAULT_RELEASE_FALLBACK_URL;
        const rawNotes = typeof payload.body === 'string' ? payload.body.trim() : '';
        const releaseNotes = rawNotes ? rawNotes.slice(0, MAX_RELEASE_NOTES_LEN) : null;
        const publishedAt = typeof payload.published_at === 'string' ? payload.published_at : null;
        const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);

        const result: UpdateCheckResult = {
          supported: true,
          currentVersion,
          latestVersion,
          hasUpdate,
          releaseUrl,
          releaseNotes,
          publishedAt,
          checkedAt,
        };
        cached = { value: result, expiresAt: Date.now() + options.cacheTtlMs };
        return result;
      } catch (error) {
        options.logger?.warn(
          { err: error instanceof Error ? error.message : String(error), url: options.releaseApiUrl },
          'Release update check failed',
        );
        const failureResult: UpdateCheckResult = {
          supported: true,
          currentVersion,
          latestVersion: cached?.value.latestVersion ?? null,
          hasUpdate: cached?.value.hasUpdate ?? false,
          releaseUrl: cached?.value.releaseUrl ?? DEFAULT_RELEASE_FALLBACK_URL,
          releaseNotes: cached?.value.releaseNotes ?? null,
          publishedAt: cached?.value.publishedAt ?? null,
          checkedAt,
          error: '暂时无法连接 GitHub 检查更新，请稍后重试',
        };
        // Short negative cache (10 min) on non-forced error to avoid hammering when offline
        if (!force && !cached) {
          cached = { value: failureResult, expiresAt: Date.now() + 10 * 60 * 1000 };
        }
        return failureResult;
      }
    })().finally(() => {
      inflight = null;
    });

    return inflight;
  };
}
