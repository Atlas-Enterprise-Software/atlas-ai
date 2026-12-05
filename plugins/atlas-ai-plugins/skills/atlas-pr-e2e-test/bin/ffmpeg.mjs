// ffmpeg for the GIFs and MP4s of the evidence: the one the machine has, else a private copy
// installed once per machine, without admin rights, in ~/.atlas/test-pr/tools/ffmpeg (the static
// build of the `ffmpeg-static` npm package, for Windows, macOS and Linux).
//
//   import { ensureFfmpeg } from './ffmpeg.mjs';
//   const ffmpeg = ensureFfmpeg();   // a path or command, or null when it could not be installed
//
//   node ffmpeg.mjs                  → prints the ffmpeg it uses, installing it when missing
//
// Order: TEST_PR_FFMPEG, then `ffmpeg` on the PATH, then the private copy.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// An exact version, at least weeks old: the binary it downloads is pinned with it.
const PACKAGE = 'ffmpeg-static@5.3.0';
const toolsDir = path.join(os.homedir(), '.atlas', 'test-pr', 'tools', 'ffmpeg');
const privateCopy = path.join(toolsDir, 'node_modules', 'ffmpeg-static', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');

const works = (cmd) => !!cmd && spawnSync(cmd, ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;

/** The ffmpeg to use, or null. Never installs. */
export function findFfmpeg() {
  if (works(process.env.TEST_PR_FFMPEG)) return process.env.TEST_PR_FFMPEG;
  if (works('ffmpeg')) return 'ffmpeg';
  if (fs.existsSync(privateCopy) && works(privateCopy)) return privateCopy;
  return null;
}

/** The ffmpeg to use, installing the private copy once when there is none. Null when that fails. */
export function ensureFfmpeg() {
  const found = findFfmpeg();
  if (found) return found;
  fs.mkdirSync(toolsDir, { recursive: true });
  const npm = spawnSync(`npm install --prefix "${toolsDir}" --no-audit --no-fund --silent ${PACKAGE}`,
    { shell: true, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (npm.status !== 0) {
    console.error(`could not install ffmpeg (${PACKAGE}): ${(npm.stderr || npm.stdout).slice(0, 400)}`);
    return null;
  }
  return works(privateCopy) ? privateCopy : null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ffmpeg = ensureFfmpeg();
  console.log(ffmpeg ?? 'ffmpeg not available');
  process.exit(ffmpeg ? 0 : 1);
}
