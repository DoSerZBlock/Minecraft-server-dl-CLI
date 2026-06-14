#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const USER_AGENT = 'mc-server-dl-cli/0.1.0';

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

function printHelp() {
  console.log(`
Usage:
  mc-server-dl <version> [options]

Options:
  -o, --output <path>    Output jar path. Default: server_<version>.jar
  --no-verify           Skip SHA1 verification
  --url-only            Print server.jar URL only, do not download
  -h, --help            Show help

Examples:
  mc-server-dl 1.21.8
  mc-server-dl 1.21.8 -o ./servers/1.21.8/server.jar
  mc-server-dl 1.21.8 --url-only
`.trim());
}

function parseArgs(argv) {
  const args = {
    version: null,
    output: null,
    verify: true,
    urlOnly: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (token === '-h' || token === '--help') {
      printHelp();
      process.exit(0);
    }

    if (token === '-o' || token === '--output') {
      const value = argv[i + 1];

      if (!value || value.startsWith('-')) {
        throw new CliError('Missing output path: -o <path>', 2);
      }

      args.output = value;
      i += 1;
      continue;
    }

    if (token === '--no-verify') {
      args.verify = false;
      continue;
    }

    if (token === '--url-only') {
      args.urlOnly = true;
      continue;
    }

    if (token.startsWith('-')) {
      throw new CliError(`Unknown option: ${token}`, 2);
    }

    if (args.version) {
      throw new CliError(`Only one Minecraft version can be specified. Extra argument: ${token}`, 2);
    }

    args.version = token;
  }

  if (!args.version) {
    throw new CliError('Please specify a Minecraft version, for example: mc-server-dl 1.21.8', 2);
  }

  return args;
}

async function getJson(url) {
  const response = await fetch(url, {
    headers: {
      // Make requests identifiable in server logs for easier troubleshooting.
      'User-Agent': USER_AGENT,
      Accept: 'application/json'
    }
  });

  if (!response.ok) {
    throw new CliError(`HTTP ${response.status}: ${url}`, 3);
  }

  try {
    return await response.json();
  } catch (error) {
    throw new CliError(`Failed to parse JSON response: ${url}`, 3);
  }
}

function findVersion(manifest, version) {
  const item = manifest.versions?.find((entry) => entry.id === version);

  if (!item) {
    const latestRelease = manifest.latest?.release ?? 'unknown';
    const latestSnapshot = manifest.latest?.snapshot ?? 'unknown';

    throw new CliError(
      [
        `Minecraft Java version not found: ${version}`,
        `latest release: ${latestRelease}`,
        `latest snapshot: ${latestSnapshot}`
      ].join('\n'),
      4
    );
  }

  return item;
}

async function resolveServerDownload(version) {
  const manifest = await getJson(MANIFEST_URL);
  const versionMeta = findVersion(manifest, version);
  const versionJson = await getJson(versionMeta.url);

  const server = versionJson.downloads?.server;

  if (!server?.url) {
    throw new CliError(`Version ${version} exists, but no official server.jar download is available.`, 5);
  }

  return {
    version,
    url: server.url,
    sha1: server.sha1 ?? '',
    size: Number(server.size ?? 0)
  };
}

async function downloadFile(url, outputPath) {
  const absoluteOutputPath = resolve(outputPath);
  const tempPath = `${absoluteOutputPath}.tmp-${process.pid}`;

  await mkdir(dirname(absoluteOutputPath), { recursive: true });

  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT
      }
    });

    if (!response.ok) {
      throw new CliError(`Download failed, HTTP ${response.status}: ${url}`, 6);
    }

    if (!response.body) {
      throw new CliError('Download failed: response body is empty', 6);
    }

    // Write to a temporary file first to avoid replacing an existing valid server.jar on failure.
    await pipeline(
      Readable.fromWeb(response.body),
      createWriteStream(tempPath)
    );

    await rename(tempPath, absoluteOutputPath);

    return absoluteOutputPath;
  } catch (error) {
    await rm(tempPath, { force: true });

    if (error instanceof CliError) {
      throw error;
    }

    throw new CliError(`Download failed: ${error.message}`, 6);
  }
}

async function sha1OfFile(path) {
  const hash = createHash('sha1');
  const fileStream = Readable.toWeb(
    await import('node:fs').then(({ createReadStream }) => createReadStream(path))
  );

  const reader = fileStream.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      hash.update(value);
    }
  } finally {
    reader.releaseLock();
  }

  return hash.digest('hex');
}

async function verifyFile(path, expectedSha1, expectedSize) {
  if (expectedSize > 0) {
    const fileStat = await stat(path);

    if (fileStat.size !== expectedSize) {
      throw new CliError(
        `File size mismatch: expected=${expectedSize}, actual=${fileStat.size}`,
        7
      );
    }
  }

  if (!expectedSha1) {
    return;
  }

  const actualSha1 = await sha1OfFile(path);

  if (actualSha1.toLowerCase() !== expectedSha1.toLowerCase()) {
    throw new CliError(
      [
        'SHA1 verification failed:',
        `expected: ${expectedSha1}`,
        `actual:   ${actualSha1}`
      ].join('\n'),
      7
    );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const server = await resolveServerDownload(args.version);

  if (args.urlOnly) {
    console.log(server.url);
    return;
  }

  console.log(`Version: ${server.version}`);
  console.log(`URL: ${server.url}`);

  const output = args.output ?? `server_${server.version}.jar`;
  const outputPath = await downloadFile(server.url, output);

  if (args.verify) {
    await verifyFile(outputPath, server.sha1, server.size);
  }

  console.log(`Downloaded: ${outputPath}`);
}

main().catch((error) => {
  if (error instanceof CliError) {
    console.error(`Error: ${error.message}`);
    process.exit(error.exitCode);
  }

  console.error(error);
  process.exit(1);
});