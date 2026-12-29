import { appendFile, stat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { hermeticInvocation } from './hermetic.mjs';

export async function fileExists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function tee(path, text) {
  await appendFile(path, text);
}

export function networkError(ctx, phase, error) {
  const reason = ctx.network.failure(phase, ctx.state.data.phaseStartedAt);
  if (!reason) return error;
  return Object.assign(new Error(reason, { cause: error }), {
    ...error,
    networkStall: { phase, reason },
  });
}

export function phaseInvocation(phase, ctx, { command, args, cwd, mounts }) {
  if (!phase.hermetic) {
    return { command, args, env: undefined, policy: { mode: 'host' } };
  }
  return hermeticInvocation({
    settings: phase.hermetic,
    command,
    args,
    cwd,
    mounts: [
      ...mounts,
      ...(ctx.dryRun
        ? []
        : [
            { path: ctx.activeProcessPath, mode: 'ro' },
            { path: ctx.state.lockPath, mode: 'ro' },
          ]),
    ],
  });
}

export function gitMetadataDirs(ctx) {
  if (!ctx.gitCommonDir) return [];
  const relativePath = relative(ctx.worktree, ctx.gitCommonDir);
  const isInsideWorktree = relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath));
  return isInsideWorktree ? [] : [ctx.gitCommonDir];
}

export function gitMetadataMount(ctx, mode) {
  return gitMetadataDirs(ctx).map((path) => ({ path, mode }));
}

function manifestRole(phase) {
  if (phase.verdict) return 'verdict';
  if (phase.kind === 'gate') return 'gate';
  if (phase.kind === 'evidence') return 'evidence';
  if (phase.kind === 'publish') return 'publish';
  if (phase.role === 'repair') return 'repair';
  return 'agent';
}

/** @returns {import('./types.js').ManifestEntry} */
export function manifestEntry(phase, ctx, values = {}) {
  return {
    phase: phase.name,
    kind: phase.kind,
    role: manifestRole(phase),
    inputSha: null,
    outputSha: null,
    promptHash: null,
    configHash: ctx.configHash,
    artifacts: [],
    gateReceipts: [],
    engine: null,
    engineInvoked: false,
    status: 'completed',
    durationMs: 0,
    ...values,
  };
}

export async function recordManifest(ctx, entry) {
  if (ctx.dryRun) return;
  ctx.state.manifest.append(entry);
  await ctx.state.save();
}
