import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const run = promisify(execFile);

// Azure DevOps' Entra application id: the token audience for dev.azure.com.
const ADO_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const DEFAULT_WIN_AZ = 'C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd';

/**
 * How to run az without a shell. On Windows az is a .cmd wrapper around the CLI's bundled Python
 * (`python.exe -IBm azure.cli`), which we call directly; elsewhere az is a plain executable.
 */
function azInvocation(args) {
  const cmd = process.env.AZ_PATH ?? (process.platform === 'win32' && fs.existsSync(DEFAULT_WIN_AZ) ? DEFAULT_WIN_AZ : 'az');
  if (cmd.toLowerCase().endsWith('.cmd')) {
    const python = path.resolve(path.dirname(cmd), '..', 'python.exe');
    if (!fs.existsSync(python)) throw new Error(`Azure CLI's python.exe not found next to ${cmd}; set AZ_PATH to an az executable.`);
    return { file: python, args: ['-IBm', 'azure.cli', ...args], env: { ...process.env, AZ_INSTALLER: 'MSI' }, label: cmd };
  }
  return { file: cmd, args, env: process.env, label: cmd };
}

let cached = null;

/** An Entra access token for Azure DevOps, from the signed-in Azure CLI (or EA_ADO_TOKEN). */
export async function getToken() {
  if (process.env.EA_ADO_TOKEN) return process.env.EA_ADO_TOKEN;
  if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;

  const az = azInvocation(['account', 'get-access-token', '--resource', ADO_RESOURCE, '--output', 'json']);
  let stdout;
  try {
    ({ stdout } = await run(az.file, az.args, { env: az.env, windowsHide: true, timeout: 60_000 }));
  } catch (e) {
    throw new Error(`Could not get an Entra token from the Azure CLI (${az.label}). Run "az login" first.\n${(e.stderr || e.message).trim()}`);
  }
  const j = JSON.parse(stdout);
  const expiresAt = j.expires_on ? Number(j.expires_on) * 1000 : Date.parse(j.expiresOn);
  cached = { token: j.accessToken, expiresAt };
  return cached.token;
}

export class AzDo {
  constructor({ organization, project }) {
    this.base = `https://dev.azure.com/${encodeURIComponent(organization)}`;
    this.project = encodeURIComponent(project);
  }

  url(p) {
    return p.startsWith('https://') ? p : `${this.base}/${p}`;
  }

  async request(p) {
    const token = await getToken();
    const res = await fetch(this.url(p), { headers: { Authorization: `Bearer ${token}` }, redirect: 'follow' });
    if (!res.ok) {
      throw new Error(`Azure DevOps answered ${res.status} ${res.statusText} for ${this.url(p).split('?')[0]}`);
    }
    return res;
  }

  async json(p) {
    const res = await this.request(p);
    const type = res.headers.get('content-type') ?? '';
    if (!type.includes('json')) {
      throw new Error(`Expected JSON from ${this.url(p).split('?')[0]} but got ${type || 'no content type'}: the token was probably not accepted.`);
    }
    return res.json();
  }

  async bytes(p) {
    const res = await this.request(p);
    return new Uint8Array(await res.arrayBuffer());
  }

  repositories() {
    return this.json('_apis/git/repositories?api-version=7.1').then((r) => r.value);
  }

  /** Newest successful run of the definition that carries the named artifact (skips runs for other environments). */
  async latestBuildWithArtifact(definitionId, artifactName) {
    const builds = await this.json(
      `${this.project}/_apis/build/builds?definitions=${definitionId}&statusFilter=completed&resultFilter=succeeded&queryOrder=finishTimeDescending&$top=20&api-version=7.1`,
    );
    for (const build of builds.value) {
      const artifacts = await this.json(`${this.project}/_apis/build/builds/${build.id}/artifacts?api-version=7.1`);
      const artifact = artifacts.value.find((a) => a.name === artifactName);
      if (artifact) return { build, artifact };
    }
    throw new Error(`No successful run of pipeline ${definitionId} among the last ${builds.value.length} carries artifact "${artifactName}".`);
  }

  async downloadArtifact(artifact) {
    const url = artifact.resource.downloadUrl;
    if (!url) throw new Error(`Artifact "${artifact.name}" has no download URL.`);
    return this.bytes(url);
  }
}
