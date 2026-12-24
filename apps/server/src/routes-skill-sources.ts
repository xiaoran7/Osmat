/**
 * Installing and updating skills from Git repositories (`routes-skill-sources.ts`).
 * - `GET  /v1/skill-sources`          installed skills with their repository; `?check=1` adds each repository's newest commit
 * - `POST /v1/skill-sources/preview`  skills found in a repository, with scan results
 * - `POST /v1/skill-sources/install`  installs or updates the chosen ones at the previewed commit
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProductStore } from './product-store.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import { SkillInstallError, SkillInstaller } from './skill-installer.js';

export async function handleSkillSourcesRoute(req: IncomingMessage, res: ServerResponse, reqUrl: URL, productStore: ProductStore): Promise<boolean> {
  const match = /^\/v1\/skill-sources(?:\/(preview|install))?$/.exec(reqUrl.pathname);
  if (!match) return false;
  const installer = new SkillInstaller({
    getSkill: (id) => productStore.getSkill(id),
    reload: () => productStore.syncDiskSkillsIfStaleAsync(true),
    patchSkill: (id, patch) => productStore.patchSkill(id, patch),
  }, productStore.skillsDir);
  try {
    if (!match[1] && req.method === 'GET') {
      const latest = reqUrl.searchParams.get('check') ? await installer.latestCommits() : undefined;
      sendJson(res, 200, { ok: true, origins: installer.origins(), latest });
    } else if (match[1] === 'preview' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, preview: await installer.preview((await readJsonBody(req)).repo) });
    } else if (match[1] === 'install' && req.method === 'POST') {
      const { repo, commit, paths } = await readJsonBody(req);
      const installed = await installer.install(repo, commit, paths);
      sendJson(res, 200, { ok: true, installed, origins: installer.origins(), skills: productStore.listSkills({ skipSync: true }) });
    } else {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
    }
  } catch (err) {
    if (!(err instanceof SkillInstallError)) throw err;
    sendJson(res, 400, { ok: false, error: 'skill_install_failed', message: err.message });
  }
  return true;
}
