import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const statePath = process.env.RELEASE_FIXTURE_STATE;
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
const api = 'repos/example/neo';
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const output = (value) => console.log(JSON.stringify(value));
const log = (event) => {
  state.events.push(event);
  writeFileSync(statePath, JSON.stringify(state));
};
const option = (flag) => {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
};
const fields = (flag) => args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
const pages = (items) => {
  if (!args.includes('--paginate') || !args.includes('--slurp')) fail('expected paginated listing');
  output([items.slice(0, 1), items.slice(1)]);
};
const assetUrl = (name) => `https://github.com/example/neo/releases/download/${state.tag}/${name}`;
const releaseUrl = (id) => `https://uploads.github.com/${api}/releases/${id}/assets`;
const assets = () =>
  Object.entries(state.assets).map(([name, bytes], index) => ({
    id: 100 + index,
    name,
    size: Buffer.from(bytes, 'base64').length,
    state: 'uploaded',
    browser_download_url: state.release.draft
      ? `https://github.com/example/neo/releases/download/untagged-42/${name}`
      : assetUrl(name),
  }));

switch (basename(process.argv[1])) {
  case 'pre-push': {
    const [, , remoteRef] = readFileSync(0, 'utf8').trim().split(' ');
    if (remoteRef !== 'refs/heads/main') fail('publisher must push only official main');
    const race = state.raceTips.shift();
    if (race) execFileSync('git', ['--git-dir', state.remote, 'update-ref', remoteRef, race]);
    log('push');
    break;
  }
  case 'gh': {
    if (args[0] !== 'api') fail('unexpected gh invocation');
    const method = option('--method') || 'GET';
    const endpoint = args.find((arg) => arg.startsWith('repos/') || arg.startsWith('https://'));
    const data = Object.fromEntries(
      [...fields('-f'), ...fields('-F')].map((field) => {
        const split = field.indexOf('=');
        return [field.slice(0, split), field.slice(split + 1)];
      }),
    );
    if (method === 'POST' && endpoint === `${api}/releases`) {
      if (
        state.release ||
        data.tag_name !== state.tag ||
        data.target_commitish !== state.commit ||
        data.draft !== 'true'
      ) {
        fail('invalid draft creation');
      }
      state.release = {
        id: 42,
        tag_name: data.tag_name,
        body: data.body,
        draft: true,
        prerelease: data.prerelease === 'true',
        upload_url: `${releaseUrl(42)}{?name,label}`,
      };
      log('create-draft');
      output(state.release);
    } else if (method === 'POST' && endpoint?.startsWith('https://uploads.github.com/')) {
      const url = new URL(endpoint);
      const name = url.searchParams.get('name');
      const bytes = readFileSync(option('--input'));
      const mediaType = name.endsWith('.xpi') ? 'application/zip' : 'text/plain; charset=utf-8';
      if (
        !state.release ||
        `${url.origin}${url.pathname}` !== releaseUrl(state.release.id) ||
        !fields('-H').includes(`Content-Type: ${mediaType}`) ||
        !fields('-H').includes(`Content-Length: ${bytes.length}`) ||
        Object.hasOwn(state.assets, name)
      ) {
        fail('invalid or duplicate upload');
      }
      // GitHub accepts uploads even after publication. That boundary is enforced by the publisher.
      if (state.corruptUpload === name) bytes[0] ^= 1;
      state.assets[name] = bytes.toString('base64');
      log(`upload:${name}`);
      output(assets().find((asset) => asset.name === name));
    } else if (method === 'PATCH' && endpoint === `${api}/releases/${state.release?.id}`) {
      if (data.draft !== 'false' || !state.release.draft) fail('invalid publication request');
      state.release.draft = false;
      log('publish');
      output(state.release);
    } else if (method !== 'GET') {
      fail('unexpected GitHub mutation');
    } else if (endpoint === `${api}/releases?per_page=100`) {
      pages(state.release ? [state.release] : []);
    } else if (endpoint === `${api}/releases/${state.release?.id}`) {
      output(state.release);
    } else if (endpoint === `${api}/releases/${state.release?.id}/assets`) {
      pages(assets());
    } else if (endpoint?.startsWith(`${api}/releases/assets/`)) {
      const asset = assets().find(({ id }) => id === Number(endpoint.split('/').at(-1)));
      if (!asset || !fields('-H').includes('Accept: application/octet-stream'))
        fail('invalid asset API download');
      log(`api:${asset.name}`);
      process.stdout.write(Buffer.from(state.assets[asset.name], 'base64'));
    } else {
      fail(`unsupported fixture API endpoint: ${endpoint}`);
    }
    break;
  }
  case 'curl': {
    if (
      args[0] !== '--disable' ||
      !args.includes('--fail') ||
      !args.includes('--location') ||
      option('--proto') !== '=https' ||
      option('--proto-redir') !== '=https' ||
      args.some((arg) => ['--user', '--header', '--cookie', '-H', '-u', '-b'].includes(arg))
    ) {
      fail('public download must be unauthenticated over HTTPS');
    }
    if (!state.release || state.release.draft) fail('the unauthenticated URL is not public');
    const asset = assets().find(({ browser_download_url }) => browser_download_url === args.at(-1));
    if (!asset || state.publicUnavailable === asset.name) fail('curl: public URL unavailable');
    const bytes = Buffer.from(state.assets[asset.name], 'base64');
    if (state.corruptPublic === asset.name) bytes[0] ^= 1;
    if (state.replaceTagOnPublic) {
      execFileSync('git', [
        '--git-dir',
        state.remote,
        'update-ref',
        `refs/tags/${state.tag}`,
        state.replaceTagOnPublic,
      ]);
      delete state.replaceTagOnPublic;
    }
    log(`public:${asset.name}`);
    process.stdout.write(bytes);
    break;
  }
  default:
    fail(`unsupported fixture program: ${process.argv[1]}`);
}
