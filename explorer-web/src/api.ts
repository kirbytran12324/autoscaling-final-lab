import type {
  Bracket, MatchPage, MatchSort, RunDetail, RunSummary, SortDirection, StandingsPage, VerifiedReplay,
} from './types';

interface ErrorPayload {error?: {code?: string; message?: string}}

export class ApiRequestError extends Error {
  constructor(message: string, public readonly code: string, public readonly status: number) {
    super(message);
  }
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {headers: {accept: 'application/json'}, signal});
  if (!response.ok) {
    let payload: ErrorPayload = {};
    try { payload = await response.json() as ErrorPayload; } catch { /* safe fallback */ }
    throw new ApiRequestError(payload.error?.message || `Request failed (${response.status}).`,
      payload.error?.code || 'REQUEST_FAILED', response.status);
  }
  return response.json() as Promise<T>;
}

export async function loadReplay(runId: string, matchId: string, signal?: AbortSignal): Promise<VerifiedReplay> {
  const {replay} = await getJson<{replay: VerifiedReplay}>(
    `/api/runs/${encodeURIComponent(runId)}/matches/${encodeURIComponent(matchId)}/replay`, signal);
  if (replay?.verified !== true || replay.runId !== runId || replay.matchId !== matchId ||
      (replay.verification !== undefined && replay.verification !== 'spectator-log-digest' &&
        replay.verification !== 'deterministic-result') ||
      typeof replay.log !== 'string' || !replay.log.trim()) {
    throw new ApiRequestError('The replay response could not be verified.', 'REPLAY_INVALID_RESPONSE', 502);
  }
  return replay;
}

export interface RunCatalogPage {runs: RunSummary[]; nextCursor: string | null}

export async function listRuns(cursor: string | null, signal?: AbortSignal): Promise<RunCatalogPage> {
  const suffix = cursor ? `?${new URLSearchParams({cursor})}` : '';
  const {runs, nextCursor} = await getJson<{runs: RunSummary[]; nextCursor?: string | null}>(`/api/runs${suffix}`, signal);
  return {runs, nextCursor: nextCursor ?? null};
}

export async function loadRun(runId: string, signal?: AbortSignal) {
  const base = `/api/runs/${encodeURIComponent(runId)}`;
  const [run, bracket] = await Promise.all([
    getJson<{run: RunDetail}>(base, signal),
    getJson<{bracket: Bracket}>(`${base}/bracket`, signal),
  ]);
  return {run: run.run, bracket: bracket.bracket};
}

export async function listStandings(runId: string, options: {
  group: string; query: string; limit: number; cursor?: string | null;
}, signal?: AbortSignal): Promise<StandingsPage> {
  const parameters = new URLSearchParams({
    group: options.group,
    q: options.query,
    limit: String(options.limit),
  });
  if (options.cursor) parameters.set('cursor', options.cursor);
  return (await getJson<{standings: StandingsPage}>(
    `/api/runs/${encodeURIComponent(runId)}/standings?${parameters}`,
    signal
  )).standings;
}

export async function listMatches(runId: string, options: {
  cursor?: string | null;
  limit: number;
  query: string;
  stage: string;
  result: string;
  hostname: string;
  sort: MatchSort;
  direction: SortDirection;
}, signal?: AbortSignal): Promise<MatchPage> {
  const parameters = new URLSearchParams({
    limit: String(options.limit),
    sort: options.sort,
    direction: options.direction,
  });
  for (const [key, value] of Object.entries({
    q: options.query,
    stage: options.stage,
    result: options.result,
    hostname: options.hostname,
  })) if (value) parameters.set(key, value);
  if (options.cursor) parameters.set('cursor', options.cursor);
  return getJson<MatchPage>(
    `/api/runs/${encodeURIComponent(runId)}/matches?${parameters}`,
    signal
  );
}
