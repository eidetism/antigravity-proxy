'use strict';

const fs = require('fs');
const path = require('path');

function tokenizeDesktopExec(str) {
  const tokens = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function quoteDesktopArg(arg) {
  if (/^[A-Za-z0-9_./:=,%@+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function rewriteExecValue(execValue, launchShPath) {
  if (execValue.includes(launchShPath)) {
    return execValue;
  }

  const tokens = tokenizeDesktopExec(execValue.trim());
  if (tokens.length === 0) return execValue;

  const prefix = [];
  let idx = 0;
  if (tokens[0] === 'env' || path.basename(tokens[0]) === 'env') {
    prefix.push(tokens[0]);
    idx = 1;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      prefix.push(tokens[idx]);
      idx++;
    }
  }

  const cmd = tokens[idx];
  if (!cmd) return execValue;
  const rest = tokens.slice(idx + 1);

  const rebuilt = [
    ...prefix,
    launchShPath,
    '--exec',
    cmd,
    ...rest,
  ];
  return rebuilt.map(quoteDesktopArg).join(' ');
}

function rewriteDesktopContent(content, launchShPath) {
  const lines = content.split(/\r?\n/);
  let changed = false;
  const out = lines.map((line) => {
    if (line.startsWith('Exec=')) {
      const orig = line.slice(5);
      const updated = rewriteExecValue(orig, launchShPath);
      if (updated !== orig) changed = true;
      return `Exec=${updated}`;
    }
    return line;
  });
  return { content: out.join('\n'), changed };
}

if (require.main === module) {
  const [, , srcFile, dstFile, launchShPath] = process.argv;
  if (!srcFile || !dstFile || !launchShPath) {
    console.error('Usage: patch-desktop.js <src.desktop> <dst.desktop> <launch.sh>');
    process.exit(1);
  }
  const raw = fs.readFileSync(srcFile, 'utf8');
  const { content } = rewriteDesktopContent(raw, launchShPath);
  fs.mkdirSync(path.dirname(dstFile), { recursive: true });
  fs.writeFileSync(dstFile, content, 'utf8');
}

module.exports = { tokenizeDesktopExec, rewriteExecValue, rewriteDesktopContent };
