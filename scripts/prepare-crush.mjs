import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const version = '0.102.0';
const release = `https://github.com/charmbracelet/crush/releases/download/v${version}`;
const asset = `crush_${version}_Windows_x86_64.zip`;
const digest = 'd9e60f2003210b54946b840dc1ef20a266ff633bdf67b43b8b8d155eadfd2f13';
const binaries = fileURLToPath(new URL('../src-tauri/binaries/', import.meta.url));
const binaryDigest = 'a454e73d201e4965d6a4e8db71b26dbf6218de1055acc4ef39013efc49b3a757';
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const executable = join(binaries, 'crush-x86_64-pc-windows-msvc.exe');
const provenance = join(binaries, 'Crush-LICENSE.md');

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('目前打包目标为 Windows x64');
}

const versionOf = path => execFileSync(path, ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
const versionMatches = path => versionOf(path).split(/\s+/).some(part => part === version || part === 'v' + version);
// A previously prepared binary also needs the original upstream notice.
if (existsSync(executable) && existsSync(provenance) && hash(executable) === binaryDigest) {
  console.log(versionOf(executable));
} else {
  const scratch = mkdtempSync(join(tmpdir(), 'xiaohei-crush-'));
  try {
    const downloaded = join(scratch, asset);
    if (process.argv[2]) {
      copyFileSync(process.argv[2], downloaded);
    } else {
      execFileSync('curl.exe', ['--fail', '--location', '--retry', '2', '--connect-timeout', '15',
        '--max-time', '180', '--output', downloaded, `${release}/${asset}`],
      { stdio: 'inherit', windowsHide: true });
    }
    const archiveDigest = hash(downloaded);
    if (archiveDigest !== digest) throw new Error('Crush 发布资产 SHA-256 与官方发布记录不符');
    const list = execFileSync('tar.exe', ['-tf', downloaded], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/);
    const exe = list.find(path => basename(path).toLowerCase() === 'crush.exe');
    const license = list.find(path => /^license(?:\.md|\.txt)?$/i.test(basename(path)));
    if (!exe || !license) throw new Error('官方发布包缺少 Crush 或许可证');
    execFileSync('tar.exe', ['-xf', downloaded, '-C', scratch, exe, license], { windowsHide: true });
    if (hash(join(scratch, exe)) !== binaryDigest || !versionMatches(join(scratch, exe))) throw new Error('Crush 可执行文件版本与打包版本不匹配');
    mkdirSync(binaries, { recursive: true });
    copyFileSync(join(scratch, exe), executable);
    copyFileSync(join(scratch, license), provenance);
    console.log(versionOf(executable));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
