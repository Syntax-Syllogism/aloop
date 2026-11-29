import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaults, loadConfig } from './config.mjs';
import { GitFacade } from './git.mjs';

export async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function loadRunsConfig(repoRoot, configPath) {
  const path = configPath ? resolve(configPath) : join(repoRoot, 'loop.config.mjs');
  // Distinguish an absent entry config from a config that exists but fails to
  // import (e.g. a missing local module/package). Only the former may fall back
  // to defaults; a broken config must surface so operational commands do not
  // silently target the wrong runsDir. This mirrors `loadConfig` in config.mjs.
  if (!(await pathExists(path))) {
    if (configPath) throw new Error(`Loop config file does not exist: ${path}`);
    return { ...defaults };
  }
  const configured = (await import(`${pathToFileURL(path).href}?t=${Date.now()}`)).default ?? {};
  return { ...defaults, ...configured };
}

export async function operationalContext(cwd, configPath, { validate = false } = {}) {
  const rootGit = new GitFacade(cwd);
  const repoRoot = await rootGit.toplevel();
  const config = validate
    ? await loadConfig(repoRoot, {}, configPath ? resolve(cwd, configPath) : undefined)
    : await loadRunsConfig(repoRoot, configPath ? resolve(cwd, configPath) : undefined);
  return { config, repoRoot, rootGit, runsDir: resolve(repoRoot, config.runsDir) };
}
