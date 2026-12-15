import { execFile } from 'node:child_process';
import { join, posix } from 'node:path';

// The renderer only receives markup on stdin. It never receives a project directory or a file URL.
export function staticPage(files, path) {
  const html = files.readText(path);
  let budget = 1024 * 1024;
  let remaining = 16;
  return html.replace(/<link\b[^>]{0,2048}>/gi, (tag) => {
    const href = tag.match(/\shref\s*=\s*["']([^"'?#]+\.css)(?:[?#][^"']*)?["']/i)?.[1];
    if (!href || !/\srel\s*=\s*["']stylesheet["']/i.test(tag) || --remaining < 0 ||
        href.startsWith('/') || href.includes('..') || /[\\:]/.test(href)) return '';
    try {
      const css = files.readText(posix.join(posix.dirname(path), href));
      if ((budget -= Buffer.byteLength(css)) < 0) return '';
      return '<style>' + css.replace(/<\/style/gi, '<\\/style') + '</style>';
    } catch {
      return '';
    }
  });
}

export function renderPreview(html, signal) {
  const packaged = import.meta.dirname === join(process.execPath, '..', '..', 'companion');
  const command = packaged ? join(process.execPath, '..', 'ProjectPreview') : '/usr/bin/swift';
  const args = packaged ? [] : [join(import.meta.dirname, 'packaging', 'ProjectPreview.swift')];
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd: '/', signal, timeout: packaged ? 12000 : 45000, encoding: 'buffer',
      maxBuffer: 4 * 1024 * 1024, env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PATH: '/usr/bin:/bin' },
    }, (error, png) => {
      if (error || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') reject(new Error('预览失败。'));
      else resolve(png);
    });
    child.stdin.on('error', reject);
    child.stdin.end(html);
  });
}
