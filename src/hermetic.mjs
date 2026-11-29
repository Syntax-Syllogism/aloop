import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { runCommand } from './command.mjs';

const DEFAULTS = {
  runtime: 'docker',
  image: null,
  networks: [],
  env: [],
  secrets: [],
};

function normalizeNames(value, field) {
  const names = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (names.some((name) => typeof name !== 'string' || !name)) {
    throw new Error(`Hermetic ${field} must contain non-empty strings.`);
  }
  return [...new Set(names)];
}

function normalizeNetworkNames(value) {
  const networks = normalizeNames(value, 'network names');
  if (networks.includes('none') && networks.length > 1) {
    throw new Error('Hermetic network policy cannot combine "none" with an allowed network.');
  }
  return networks;
}

/** Normalize the run-level defaults without enabling container execution. */
export function normalizeHermeticConfig(value) {
  if (value === undefined || value === null || value === false) return { ...DEFAULTS };
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('`hermetic` must be an object.');
  }
  const normalized = {
    ...DEFAULTS,
    ...value,
    networks: value.networks ?? value.network ?? DEFAULTS.networks,
  };
  if (typeof normalized.runtime !== 'string' || !normalized.runtime) {
    throw new Error('`hermetic.runtime` must be a non-empty command name.');
  }
  if (normalized.image !== null && (typeof normalized.image !== 'string' || !normalized.image)) {
    throw new Error('`hermetic.image` must be a non-empty image name or null.');
  }
  normalized.networks = normalizeNetworkNames(normalized.networks);
  normalized.env = normalizeNames(normalized.env, 'environment names');
  normalized.secrets = normalizeNames(normalized.secrets, 'secret names');
  delete normalized.network;
  return normalized;
}

/**
 * Resolve a phase's opt-in descriptor against run-level defaults.
 * `undefined` and `false` deliberately mean host execution.
 */
export function resolvePhaseHermetic(value, defaults, phaseKind) {
  if (value === undefined || value === false || value === null) return null;
  if (value !== true && (typeof value !== 'object' || Array.isArray(value))) {
    throw new Error('Phase hermetic execution must be true, false, or an object.');
  }
  const override = value === true ? {} : value;
  const resolved = normalizeHermeticConfig({
    ...defaults,
    ...override,
    ...(override.network !== undefined || override.networks !== undefined
      ? { networks: override.networks ?? override.network }
      : {}),
  });
  if (!resolved.image) {
    throw new Error('Hermetic phases require `hermetic.image` to be configured.');
  }
  if (resolved.secrets.length && phaseKind !== 'publish') {
    throw new Error('Hermetic secrets may only be declared by the publish phase.');
  }
  return resolved;
}

function mountArg(path, mode) {
  return `type=bind,src=${path},dst=${path}${mode === 'ro' ? ',readonly' : ''}`;
}

function uniqueMounts(mounts) {
  const byPath = new Map();
  for (const mount of mounts) {
    const current = byPath.get(mount.path);
    if (!current || (current.mode === 'ro' && mount.mode === 'rw')) byPath.set(mount.path, mount);
  }
  return [...byPath.values()];
}

/**
 * Build a runtime invocation around an adapter command. Paths intentionally
 * stay absolute: each host path is bind-mounted at the same path in the
 * container, so BYO adapters need no container-specific contract.
 */
export function hermeticInvocation({ settings, command, args, cwd, mounts = [], env = process.env }) {
  const container = { runtime: settings.runtime, name: `aloop-${randomUUID()}` };
  const runtimeArgs = ['run', '--rm', '--init', '-i', '--name', container.name, '--workdir', cwd];
  const networks = settings.networks.length ? settings.networks : ['none'];
  for (const network of networks) runtimeArgs.push('--network', network);
  for (const mount of uniqueMounts(mounts)) runtimeArgs.push('--mount', mountArg(mount.path, mount.mode));

  const forwarded = hermeticEnvironment(settings, env, { includePath: false });
  for (const name of Object.keys(forwarded)) runtimeArgs.push('--env', name);

  runtimeArgs.push(settings.image, command, ...args);
  return {
    command: settings.runtime,
    args: runtimeArgs,
    env,
    container,
    policy: {
      runtime: settings.runtime,
      image: settings.image,
      networks: [...settings.networks],
      env: [...settings.env],
      secrets: [...settings.secrets],
    },
  };
}

export function hermeticEnvironment(settings, source = process.env, { includePath = true } = {}) {
  const environment = includePath ? { PATH: source.PATH ?? '/usr/bin:/bin' } : {};
  for (const name of settings.secrets) {
    if (source[name] === undefined) throw new Error(`Hermetic secret "${name}" is not set in the host environment.`);
  }
  for (const name of [...settings.env, ...settings.secrets]) {
    if (source[name] !== undefined) environment[name] = source[name];
  }
  return environment;
}

/** @param {{ runtime: string, name: string }} container @param {{ env?: NodeJS.ProcessEnv, activeProcessPath?: string }} [options] */
export async function removeHermeticContainer(container, { env, activeProcessPath } = {}) {
  const { name, runtime } = container;
  if (!/^aloop-[0-9a-f-]{36}$/.test(name)) throw new Error('Invalid saved hermetic container name.');
  const options = { env, timeoutMs: 10_000 };

  // The runtime may have already removed the container with --rm. A separate
  // successful listing distinguishes that case from an unreachable daemon.
  const removal = await runCommand(runtime, ['rm', '-f', name], options).catch((error) => error);
  try {
    const { stdout } = await runCommand(
      runtime,
      ['ps', '-a', '--filter', `name=${name}`, '--format', '{{.Names}}'],
      options,
    );
    if (stdout.split(/\s+/).some((listed) => listed === name || listed === `/${name}`)) {
      throw new Error(`Container ${name} is still present.`, { cause: removal });
    }
    if (activeProcessPath) await rm(activeProcessPath, { force: true });
  } catch (cause) {
    const error = new Error(`Could not confirm removal of hermetic container ${name}: ${cause.message}`, { cause });
    throw Object.assign(error, { containerCleanupFailed: true });
  }
}

export async function runPhaseCommand(execution, options) {
  const { command, args, env, container } = execution;
  try {
    return await runCommand(command, args, { ...options, env, container });
  } finally {
    if (container) await removeHermeticContainer(container, { env, activeProcessPath: options.activeProcessPath });
  }
}

export function hermeticRuntimes(config) {
  return new Set([
    config.hermetic.runtime,
    ...config.resolvedPhases
      .flatMap((phase) => [phase, ...(phase.reviewers ?? []), ...(phase.repair ?? [])])
      .map((phase) => phase.hermetic?.runtime)
      .filter(Boolean),
  ]);
}

export function assertConfiguredRuntime(container, allowed) {
  if (!allowed.has(container.runtime)) {
    throw new Error(
      'Saved hermetic container runtime is not configured. Use the original loop config to recover this run.',
    );
  }
}

export function hermeticSnapshot(config) {
  const phases = config.resolvedPhases
    .flatMap((phase) => [phase, ...(phase.reviewers ?? []), ...(phase.repair ?? [])])
    .map((phase) => ({
      name: phase.name,
      enabled: Boolean(phase.hermetic),
      ...(phase.hermetic
        ? {
            runtime: phase.hermetic.runtime,
            image: phase.hermetic.image,
            networks: [...phase.hermetic.networks],
            env: [...phase.hermetic.env],
            secrets: [...phase.hermetic.secrets],
          }
        : {}),
    }));
  return {
    runtime: config.hermetic.runtime,
    image: config.hermetic.image,
    phases,
  };
}
