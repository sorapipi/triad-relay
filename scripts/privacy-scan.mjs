#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BYTES = 2 * 1024 * 1024;
const excluded = /^(?:\.git|node_modules)$/i;
const runtime = /^(?:config\.json|config\..*\.local\.json|state\.json(?:\..*)?|.*\.corrupt\..*)$/i;
const images = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif|tiff?|heic)$/i;
const email = /(?:^|[^a-z0-9._%+-])([a-z0-9._%+-]+@([a-z0-9.-]+\.[a-z]{2,}))\b/gi;

function hasPrivateEmail(text) {
  for (const [, address, domain] of text.matchAll(email)) {
    if (!/^example\.(com|org)$/i.test(domain) && address.toLowerCase() !== 'noreply@github.com') {
      return true;
    }
  }
  return false;
}

const rules = [
  ['USER_PATH', /(?:[a-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)(?!(?:you|your-name|example|runner)\b)[a-z0-9._-]+/i],
  ['EMAIL', { test: hasPrivateEmail }],
  ['GITHUB_TOKEN', /gh[po]_|github[_]pat_/],
  ['API_KEY', /sk-[A-Za-z0-9]{20,}/],
  ['GOOGLE_KEY', /AIza[0-9A-Za-z_-]{35}/],
  ['AWS_ACCESS_KEY', /AKIA[0-9A-Z]{16}/],
  ['PRIVATE_KEY', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
];

function trackedFiles(root) {
  try {
    const output = execFileSync('git', ['ls-files', '-z', '--cached', '--', '.'], {
      cwd: root, shell: false, windowsHide: true, encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
    return output.split('\0').filter(Boolean);
  } catch (error) {
    if (error.status === 128 && /not a git repository/i.test(error.stderr)) return [];
    // Never silently skip an index that Git cannot read.
    throw new Error('Git index check failed. Check Git availability and repository access.');
  }
}

function displayName(file) {
  return rules.some(([, rule]) => rule.test(file)) ? '[redacted]' : file.replace(/[\x00-\x1f\x7f]/g, '?');
}

function decode(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString('utf16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return bytes.subarray(0, bytes.length - bytes.length % 2).swap16().toString('utf16le');
  }
  return bytes.includes(0) ? null : bytes.toString('utf8');
}

export async function scan(root, tracked = trackedFiles(root)) {
  let files = 0;
  const findings = [];
  // Check the index separately so a missing or oversized tracked file still fails.
  for (const file of tracked) {
    const parts = file.split('/');
    if (parts.some(name => excluded.test(name))) continue;
    if (parts.slice(0, -1).some(name => /^logs$/i.test(name)) || runtime.test(parts.at(-1))) {
      findings.push(`${displayName(file)}:1: CRITICAL TRACKED_RUNTIME_FILE`);
    }
  }

  async function visit(dir, prefix) {
    // Other test workers may finish and remove their temporary fixtures mid-scan.
    const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
      if (prefix && error.code === 'ENOENT') return [];
      throw error;
    });
    for (const item of entries) {
      const name = item.name;
      if (excluded.test(name) || item.isSymbolicLink()) continue;
      const fullPath = path.join(dir, name);
      const relative = prefix + name;
      if (item.isDirectory()) {
        if (!/^logs$/i.test(name)) await visit(fullPath, relative + '/');
        continue;
      }
      if (!item.isFile() || runtime.test(name) || images.test(name)) continue;
      let text;
      try {
        if ((await stat(fullPath)).size > MAX_BYTES) continue;
        text = decode(await readFile(fullPath));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (text === null) continue;
      files++;
      const lines = text.split(/\r\n?|\n/);
      for (const [index, line] of lines.entries()) {
        for (const [label, rule] of rules) {
          if (rule.test(line)) findings.push(`${displayName(relative)}:${index + 1}: ${label}`);
        }
      }
    }
  }
  await visit(root, '');
  return { files, findings };
}

async function main(args) {
  if (args.length && (args.length !== 2 || args[0] !== '--root' || !args[1])) {
    throw new Error('Usage: node scripts/privacy-scan.mjs [--root <dir>]');
  }
  const { files, findings } = await scan(path.resolve(args[1] ?? '.'));
  if (findings.length) {
    for (const finding of findings) console.error(finding);
    console.error(`Privacy scan FAILED: ${findings.length} finding(s), ${files} text file(s) scanned.`);
    process.exitCode = 1;
  } else {
    console.log(`Privacy scan PASSED: ${files} text file(s) scanned, 0 findings.`);
  }
}

if (import.meta.main ?? (process.argv[1] && path.relative(process.argv[1], fileURLToPath(import.meta.url)) === '')) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.code ? 'Privacy scan failed: ' + error.code : error.message);
    process.exitCode = 1;
  });
}
