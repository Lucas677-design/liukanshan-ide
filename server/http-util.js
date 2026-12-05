'use strict';

/** 极简 HTTP 工具：JSON 读写、SSE、静态文件（带白名单，防止把 .env / state.json 暴露出去）。 */

const fs = require('fs');
const path = require('path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json'
};

// 只允许公开这些目录/后缀，其余一律 404
const PUBLIC_DIRS = ['vendor', 'web', 'assets'];
const DENY_FILES = new Set(['.env', 'keys.json', 'state.json', 'package.json', 'package-lock.json', 'main.py']);

function readJsonBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const limit = limitBytes || 12 * 1024 * 1024;
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (err) {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendText(res, status, text, contentType) {
  res.writeHead(status, {
    'Content-Type': contentType || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

function applyCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

/** SSE：返回 send/close，并自动维持心跳 */
function openSSE(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let closed = false;
  const heartbeat = setInterval(() => {
    if (closed) return;
    try { res.write(': keep-alive\n\n'); } catch (err) { /* 客户端已断开 */ }
  }, 15000);
  if (heartbeat.unref) heartbeat.unref();

  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    try { res.end(); } catch (err) { /* 忽略 */ }
  };

  req.on('close', close);

  return {
    send(event, data) {
      if (closed) return;
      try {
        res.write('event: ' + event + '\ndata: ' + JSON.stringify(data == null ? null : data) + '\n\n');
      } catch (err) {
        close();
      }
    },
    close: close,
    get closed() { return closed; }
  };
}

function isSafeRelPath(relPath) {
  if (!relPath || relPath.includes('\0')) return false;
  if (relPath.indexOf('..') !== -1) return false;
  const segments = relPath.split(/[\\/]+/).filter(Boolean);
  if (!segments.length) return false;
  if (segments.some((segment) => segment.startsWith('.'))) return false;
  if (segments.some((segment) => segment === 'server' || segment === 'node_modules' || segment === '_test' || segment === '_pdf')) return false;
  if (segments.length > 1 && PUBLIC_DIRS.indexOf(segments[0]) === -1) return false;
  if (DENY_FILES.has(segments[segments.length - 1])) return false;
  return true;
}

function serveStatic(root, urlPath, res) {
  const relPath = decodeURIComponent(urlPath).replace(/^\/+/, '') || 'index.html';
  if (!isSafeRelPath(relPath)) return false;

  const ext = path.extname(relPath).toLowerCase();
  const type = MIME[ext];
  if (!type) return false;

  const filePath = path.join(root, relPath);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(path.resolve(root))) return false;

  let stat = null;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    return false;
  }
  if (!stat.isFile()) return false;

  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
  });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

module.exports = {
  MIME,
  PUBLIC_DIRS,
  readJsonBody,
  sendJson,
  sendText,
  applyCors,
  openSSE,
  serveStatic,
  isSafeRelPath
};
