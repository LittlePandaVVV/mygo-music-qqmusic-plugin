import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

execFileSync(process.execPath, ['build.mjs'], { stdio: 'inherit' });

const manifest = JSON.parse(readFileSync('plugin.json', 'utf8'));
const zipName = `mygo-music-qqmusic-plugin-v${manifest.version}.zip`;
const zipPath = resolve(zipName);
rmSync(zipPath, { force: true });

// Package dist/ contents at the root of the archive (excluding macOS metadata files),
// matching MyGo Music's plugin.FetchRelease cross-platform zip layout.
execFileSync('zip', ['-r', '-X', zipPath, '.', '-x', '.DS_Store', '*/.DS_Store', '__MACOSX/*'], {
  cwd: resolve('dist'),
  stdio: 'inherit',
});

console.log(`Packed ${zipName}`);
