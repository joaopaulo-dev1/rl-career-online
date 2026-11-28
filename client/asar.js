'use strict';
// Minimal asar reader/writer. Writing keeps every original file byte-for-byte
// (same data region, same offsets) and appends new or replaced files at the end.

// Inside Electron, plain 'fs' treats .asar files as folders; 'original-fs' sees the real file.
const fs = process.versions.electron ? require('original-fs') : require('fs');
const crypto = require('crypto');

const BLOCK = 4 * 1024 * 1024;
const align4 = (n) => (n + 3) & ~3;

function readHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(16);
    fs.readSync(fd, b, 0, 16, 0);
    const headerSize = b.readUInt32LE(4);
    const jsonLen = b.readUInt32LE(12);
    const hb = Buffer.alloc(jsonLen);
    fs.readSync(fd, hb, 0, jsonLen, 16);
    return { header: JSON.parse(hb.toString('utf8')), base: 8 + headerSize, size: fs.fstatSync(fd).size };
  } finally { fs.closeSync(fd); }
}

function findEntry(header, p) {
  let node = header;
  for (const part of p.split('/')) {
    node = node.files?.[part];
    if (!node) return null;
  }
  return node;
}

function readFile(file, p) {
  const { header, base } = readHeader(file);
  const e = findEntry(header, p);
  if (!e || e.files || e.unpacked) throw new Error(`not a packed file in asar: ${p}`);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(e.size);
    fs.readSync(fd, buf, 0, e.size, base + Number(e.offset));
    return buf;
  } finally { fs.closeSync(fd); }
}

function integrity(buf) {
  const blocks = [];
  for (let i = 0; i < buf.length; i += BLOCK) blocks.push(crypto.createHash('sha256').update(buf.subarray(i, i + BLOCK)).digest('hex'));
  if (!blocks.length) blocks.push(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  return { algorithm: 'SHA256', hash: crypto.createHash('sha256').update(buf).digest('hex'), blockSize: BLOCK, blocks };
}

// files: { 'dir/name.js': Buffer } — added or replacing existing entries.
function writeWithFiles(src, dest, files) {
  const { header, base, size } = readHeader(src);
  const dataLen = size - base;
  let offset = dataLen;
  const appended = [];
  for (const [p, buf] of Object.entries(files)) {
    const parts = p.split('/');
    let node = header;
    for (const dir of parts.slice(0, -1)) {
      node.files ??= {};
      node.files[dir] ??= { files: {} };
      node = node.files[dir];
      if (!node.files) throw new Error(`path collides with a file: ${p}`);
    }
    node.files ??= {};
    node.files[parts.at(-1)] = { size: buf.length, offset: String(offset), integrity: integrity(buf) };
    appended.push(buf);
    offset += buf.length;
  }
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const headerPickle = Buffer.alloc(8 + align4(json.length));
  headerPickle.writeUInt32LE(4 + align4(json.length), 0);
  headerPickle.writeUInt32LE(json.length, 4);
  json.copy(headerPickle, 8);
  const sizePickle = Buffer.alloc(8);
  sizePickle.writeUInt32LE(4, 0);
  sizePickle.writeUInt32LE(headerPickle.length, 4);

  const out = fs.openSync(dest, 'w');
  const inp = fs.openSync(src, 'r');
  try {
    fs.writeSync(out, sizePickle);
    fs.writeSync(out, headerPickle);
    const chunk = Buffer.alloc(BLOCK);
    for (let pos = 0; pos < dataLen;) {
      const n = fs.readSync(inp, chunk, 0, Math.min(BLOCK, dataLen - pos), base + pos);
      if (n <= 0) throw new Error('short read copying asar data');
      fs.writeSync(out, chunk, 0, n);
      pos += n;
    }
    for (const buf of appended) fs.writeSync(out, buf);
    fs.fsyncSync(out);
  } finally {
    fs.closeSync(inp);
    fs.closeSync(out);
  }
}

module.exports = { readHeader, findEntry, readFile, writeWithFiles };
