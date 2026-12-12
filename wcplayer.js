// WCPlayer — เล่นไฟล์ MP4 โดยถอดรหัสเองด้วย WebCodecs
// วิดีโอ: VideoDecoder -> วาด VideoFrame ลง <canvas> ทีละเฟรม
// เสียง : AudioDecoder -> AudioBuffer -> ตั้งเวลาเล่นผ่าน Web Audio (นาฬิกาหลักของการซิงก์ภาพ-เสียง)
// รองรับ MP4/MOV ทั้งแบบปกติ (moov) และแบบ fragmented (moof) — ไม่ใช้ไลบรารีภายนอก
(() => {
'use strict';

// ===================== MP4 demuxer =====================
const type4 = (dv, o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
const u64 = (dv, o) => dv.getUint32(o) * 2 ** 32 + dv.getUint32(o + 4);

function* boxes(dv, start, end) {
  let o = start;
  while (o + 8 <= end) {
    let size = dv.getUint32(o), hdr = 8;
    const type = type4(dv, o + 4);
    if (size === 1) { size = u64(dv, o + 8); hdr = 16; }
    else if (size === 0) size = end - o;
    if (size < hdr || o + size > end) break;
    yield { type, start: o, data: o + hdr, end: o + size };
    o += size;
  }
}
const find = (dv, box, type, skip = 0) => { for (const c of boxes(dv, box.data + skip, box.end)) if (c.type === type) return c; };
const findPath = (dv, box, path) => path.split('/').reduce((b, t) => b && find(dv, b, t), box);
const bytesOf = (dv, b, skip = 0) => new Uint8Array(dv.buffer, dv.byteOffset + b.data + skip, b.end - b.data - skip).slice();

async function scanTop(blob) {
  const out = [];
  let o = 0;
  while (o + 8 <= blob.size) {
    const h = new DataView(await blob.slice(o, o + 16).arrayBuffer());
    let size = h.getUint32(0), hdr = 8;
    const type = type4(h, 4);
    if (size === 1) { size = u64(h, 8); hdr = 16; }
    else if (size === 0) size = blob.size - o;
    if (size < hdr) break;
    out.push({ type, start: o, size, hdr });
    o += size;
  }
  return out;
}

const pad2 = n => String(n).padStart(2, '0');
const hex2 = n => n.toString(16).padStart(2, '0');

function videoConfig(dv, e) {
  const codedWidth = dv.getUint16(e.data + 24), codedHeight = dv.getUint16(e.data + 26);
  const kids = { data: e.data + 78, end: e.end };
  const child = t => find(dv, kids, t);
  let codec, description;
  if (e.type === 'avc1' || e.type === 'avc3') {
    description = bytesOf(dv, child('avcC'));
    codec = e.type + '.' + hex2(description[1]) + hex2(description[2]) + hex2(description[3]);
  } else if (e.type === 'hvc1' || e.type === 'hev1') {
    const d = description = bytesOf(dv, child('hvcC'));
    const space = d[1] >> 6, tier = (d[1] >> 5) & 1, prof = d[1] & 31;
    let compat = ((d[2] << 24) | (d[3] << 16) | (d[4] << 8) | d[5]) >>> 0, rev = 0;
    for (let i = 0; i < 32; i++) { rev = ((rev << 1) | (compat & 1)) >>> 0; compat >>>= 1; }
    const cons = [...d.slice(6, 12)];
    while (cons.length && !cons[cons.length - 1]) cons.pop();
    codec = [e.type, ['', 'A', 'B', 'C'][space] + prof, rev.toString(16).toUpperCase(), (tier ? 'H' : 'L') + d[12],
      ...cons.map(x => x.toString(16).toUpperCase())].join('.');
  } else if (e.type === 'av01') {
    const d = bytesOf(dv, child('av1C'));
    const bd = (d[2] >> 6) & 1 ? ((d[2] >> 5) & 1 ? '12' : '10') : '08';
    codec = `av01.${d[1] >> 5}.${pad2(d[1] & 31)}${d[2] >> 7 ? 'H' : 'M'}.${bd}`;
  } else if (e.type === 'vp09') {
    const d = bytesOf(dv, child('vpcC'));
    codec = `vp09.${pad2(d[4])}.${pad2(d[5])}.${pad2(d[6] >> 4)}`;
  } else return null;
  return { codec, description, codedWidth, codedHeight };
}

function parseEsds(u) {
  let p = 4;
  const desc = () => { const tag = u[p++]; let len = 0; for (let i = 0; i < 4; i++) { const b = u[p++]; len = (len << 7) | (b & 127); if (!(b & 128)) break; } return { tag, len }; };
  if (desc().tag !== 3) return null;
  p += 2; const fl = u[p++];
  if (fl & 128) p += 2; if (fl & 64) p += u[p] + 1; if (fl & 32) p += 2;
  if (desc().tag !== 4) return null;
  const oti = u[p]; p += 13;
  let asc = null;
  if (p < u.length) { const d = desc(); if (d.tag === 5) asc = u.slice(p, p + d.len); }
  return { oti, asc };
}

function audioConfig(dv, e) {
  const ver = dv.getUint16(e.data + 8);
  let numberOfChannels = dv.getUint16(e.data + 16), sampleRate = dv.getUint32(e.data + 24) >>> 16;
  const kids = { data: e.data + 28 + (ver === 1 ? 16 : ver === 2 ? 36 : 0), end: e.end };
  if (e.type === 'mp4a') {
    const esds = find(dv, kids, 'esds') || (find(dv, kids, 'wave') && find(dv, find(dv, kids, 'wave'), 'esds'));
    if (!esds) return null;
    const r = parseEsds(bytesOf(dv, esds));
    if (!r) return null;
    if (r.oti === 0x69 || r.oti === 0x6B) return { codec: 'mp3', sampleRate, numberOfChannels };
    let aot = r.asc ? r.asc[0] >> 3 : 2;
    if (aot === 31) aot = 32 + (((r.asc[0] & 7) << 3) | (r.asc[1] >> 5));
    return { codec: 'mp4a.40.' + aot, description: r.asc || undefined, sampleRate, numberOfChannels };
  }
  if (e.type === 'Opus') {
    const d = find(dv, kids, 'dOps');
    if (d) numberOfChannels = dv.getUint8(d.data + 1);
    return { codec: 'opus', sampleRate: 48000, numberOfChannels };
  }
  if (e.type === 'fLaC') return null;
  return null;
}

function tableSamples(dv, stbl) {
  const g = t => find(dv, stbl, t);
  let sizes = [];
  const stsz = g('stsz'), stz2 = g('stz2');
  if (stsz) {
    const fixed = dv.getUint32(stsz.data + 4), n = dv.getUint32(stsz.data + 8);
    for (let i = 0; i < n; i++) sizes.push(fixed || dv.getUint32(stsz.data + 12 + i * 4));
  } else if (stz2) {
    const fs = dv.getUint8(stz2.data + 7), n = dv.getUint32(stz2.data + 8), b0 = stz2.data + 12;
    for (let i = 0; i < n; i++) {
      if (fs === 8) sizes.push(dv.getUint8(b0 + i));
      else if (fs === 16) sizes.push(dv.getUint16(b0 + i * 2));
      else { const b = dv.getUint8(b0 + (i >> 1)); sizes.push(i & 1 ? b & 15 : b >> 4); }
    }
  }
  const n = sizes.length;
  if (!n) return [];
  const chunks = [];
  const stco = g('stco'), co64 = g('co64');
  if (stco) { const c = dv.getUint32(stco.data + 4); for (let i = 0; i < c; i++) chunks.push(dv.getUint32(stco.data + 8 + i * 4)); }
  else if (co64) { const c = dv.getUint32(co64.data + 4); for (let i = 0; i < c; i++) chunks.push(u64(dv, co64.data + 8 + i * 8)); }
  const stsc = g('stsc'), sc = [];
  for (let i = 0, c = dv.getUint32(stsc.data + 4); i < c; i++) { const p = stsc.data + 8 + i * 12; sc.push([dv.getUint32(p), dv.getUint32(p + 4)]); }
  const S = [];
  let s = 0;
  for (let e = 0; e < sc.length && s < n; e++) {
    const last = e + 1 < sc.length ? sc[e + 1][0] - 1 : chunks.length;
    for (let c = sc[e][0]; c <= last && s < n; c++) {
      let off = chunks[c - 1];
      for (let k = 0; k < sc[e][1] && s < n; k++, s++) { S.push({ offset: off, size: sizes[s], dts: 0, cts: 0, dur: 0, key: true }); off += sizes[s]; }
    }
  }
  const stts = g('stts');
  let t = 0; s = 0;
  for (let i = 0, c = dv.getUint32(stts.data + 4); i < c; i++) {
    const cnt = dv.getUint32(stts.data + 8 + i * 8), d = dv.getUint32(stts.data + 12 + i * 8);
    for (let k = 0; k < cnt && s < S.length; k++, s++) { S[s].dts = S[s].cts = t; S[s].dur = d; t += d; }
  }
  const ctts = g('ctts');
  if (ctts) {
    s = 0;
    for (let i = 0, c = dv.getUint32(ctts.data + 4); i < c; i++) {
      const cnt = dv.getUint32(ctts.data + 8 + i * 8), off = dv.getInt32(ctts.data + 12 + i * 8);
      for (let k = 0; k < cnt && s < S.length; k++, s++) S[s].cts = S[s].dts + off;
    }
  }
  const stss = g('stss');
  if (stss) {
    S.forEach(x => x.key = false);
    for (let i = 0, c = dv.getUint32(stss.data + 4); i < c; i++) { const k = dv.getUint32(stss.data + 8 + i * 4) - 1; if (S[k]) S[k].key = true; }
  }
  return S;
}

function parseTrak(dv, trak) {
  const tkhd = find(dv, trak, 'tkhd'), tv = dv.getUint8(tkhd.data);
  const id = dv.getUint32(tkhd.data + (tv ? 20 : 12));
  const mdia = find(dv, trak, 'mdia');
  const mdhd = find(dv, mdia, 'mdhd'), mv = dv.getUint8(mdhd.data);
  const timescale = dv.getUint32(mdhd.data + (mv ? 20 : 12));
  const handler = type4(dv, find(dv, mdia, 'hdlr').data + 8);
  const stbl = findPath(dv, mdia, 'minf/stbl');
  const stsd = find(dv, stbl, 'stsd');
  const entry = boxes(dv, stsd.data + 8, stsd.end).next().value;
  let shift = 0;
  const elst = findPath(dv, trak, 'edts/elst');
  if (elst) {
    const v = dv.getUint8(elst.data);
    let p = elst.data + 8;
    for (let i = 0, n = dv.getUint32(elst.data + 4); i < n; i++, p += v ? 20 : 12) {
      const mt = v ? Number(dv.getBigInt64(p + 8)) : dv.getInt32(p + 4);
      if (mt !== -1) { shift = mt; break; }
    }
  }
  let config = null;
  if (entry) {
    if (handler === 'vide') config = videoConfig(dv, entry);
    if (handler === 'soun') config = audioConfig(dv, entry);
  }
  return { id, handler, timescale, shift, config, fourcc: entry && entry.type, samples: tableSamples(dv, stbl), nextDts: 0 };
}

function parseMoof(dv, moofStart, tracks, trex) {
  const root = { data: 8, end: dv.byteLength };
  for (const traf of boxes(dv, root.data, root.end)) {
    if (traf.type !== 'traf') continue;
    const tfhd = find(dv, traf, 'tfhd');
    const flags = dv.getUint32(tfhd.data) & 0xffffff, id = dv.getUint32(tfhd.data + 4);
    const tr = tracks.find(t => t.id === id);
    if (!tr) continue;
    const dflt = trex[id] || { dur: 0, size: 0, flags: 0 };
    let p = tfhd.data + 8, base = moofStart, dd = dflt.dur, ds = dflt.size, df = dflt.flags;
    if (flags & 1) { base = u64(dv, p); p += 8; }
    if (flags & 2) p += 4;
    if (flags & 8) { dd = dv.getUint32(p); p += 4; }
    if (flags & 0x10) { ds = dv.getUint32(p); p += 4; }
    if (flags & 0x20) { df = dv.getUint32(p); p += 4; }
    const tfdt = find(dv, traf, 'tfdt');
    if (tfdt) tr.nextDts = dv.getUint8(tfdt.data) ? u64(dv, tfdt.data + 4) : dv.getUint32(tfdt.data + 4);
    let pos = base;
    for (const trun of boxes(dv, traf.data, traf.end)) {
      if (trun.type !== 'trun') continue;
      const fl = dv.getUint32(trun.data) & 0xffffff, count = dv.getUint32(trun.data + 4);
      let q = trun.data + 8, first = null;
      if (fl & 1) { pos = base + dv.getInt32(q); q += 4; }
      if (fl & 4) { first = dv.getUint32(q); q += 4; }
      for (let i = 0; i < count; i++) {
        let dur = dd, size = ds, sf = i === 0 && first !== null ? first : df, cto = 0;
        if (fl & 0x100) { dur = dv.getUint32(q); q += 4; }
        if (fl & 0x200) { size = dv.getUint32(q); q += 4; }
        if (fl & 0x400) { sf = dv.getUint32(q); q += 4; }
        if (fl & 0x800) { cto = dv.getInt32(q); q += 4; }
        tr.samples.push({ offset: pos, size, dts: tr.nextDts, cts: tr.nextDts + cto, dur,
          key: tr.handler === 'soun' || !(sf & 0x10000) });
        pos += size; tr.nextDts += dur;
      }
    }
  }
}

async function demux(blob) {
  const top = await scanTop(blob);
  const mb = top.find(b => b.type === 'moov');
  if (!mb) throw new Error('ไม่พบโครงสร้าง MP4 (moov)');
  const dv = new DataView(await blob.slice(mb.start, mb.start + mb.size).arrayBuffer());
  const moov = { data: mb.hdr, end: mb.size };
  const trex = {};
  const mvex = find(dv, moov, 'mvex');
  if (mvex) for (const b of boxes(dv, mvex.data, mvex.end)) if (b.type === 'trex')
    trex[dv.getUint32(b.data + 4)] = { dur: dv.getUint32(b.data + 12), size: dv.getUint32(b.data + 16), flags: dv.getUint32(b.data + 20) };
  const tracks = [];
  for (const b of boxes(dv, moov.data, moov.end)) if (b.type === 'trak') tracks.push(parseTrak(dv, b));
  for (const b of top) if (b.type === 'moof')
    parseMoof(new DataView(await blob.slice(b.start, b.start + b.size).arrayBuffer()), b.start, tracks, trex);
  return tracks;
}

// ===================== Player =====================
class WCPlayer {
  static get supported() { return 'VideoDecoder' in window && 'AudioDecoder' in window && 'AudioContext' in window; }

  constructor(blob, canvas) {
    this.blob = blob; this.canvas = canvas; this.ctx2d = canvas.getContext('2d');
    this.frames = []; this.sources = new Set(); this.gen = 0;
    this.vIdx = 0; this.aIdx = 0; this.base = 0; this.acBase = 0;
    this.playing = false; this.ended = false; this.needFirst = true; this.lastDrawn = null;
    this.stats = { drawn: 0, dropped: 0, audioChunks: 0 };
    this.notes = [];
    this.onupdate = null; this.onended = null; this.onerror = null;
  }

  async open() {
    if (!WCPlayer.supported) throw new Error('เบราว์เซอร์นี้ไม่รองรับ WebCodecs');
    const tracks = await demux(this.blob);
    const vt = tracks.find(t => t.handler === 'vide' && t.samples.length);
    const at = tracks.find(t => t.handler === 'soun' && t.samples.length);
    if (!vt) throw new Error('ไม่พบแทร็กวิดีโอ');
    if (!vt.config) throw new Error(`ไม่รองรับ codec วิดีโอ "${vt.fourcc}"`);
    const vs = await VideoDecoder.isConfigSupported(vt.config);
    if (!vs.supported) throw new Error(`เครื่องนี้ถอดรหัส ${vt.config.codec} ไม่ได้`);
    this.vt = vt;
    if (at) {
      const ok = at.config && (await AudioDecoder.isConfigSupported(at.config).catch(() => ({}))).supported;
      if (ok) this.at = at; else this.notes.push(`ไม่รองรับเสียง (${at.config ? at.config.codec : at.fourcc}) — เล่นเฉพาะภาพ`);
    }
    const end = t => { const s = t.samples[t.samples.length - 1]; return (Math.max(...t.samples.slice(-16).map(x => x.cts)) + s.dur - t.shift) / t.timescale; };
    this.duration = Math.max(end(vt), this.at ? end(this.at) : 0);

    this.ac = new AudioContext();
    this.gain = this.ac.createGain(); this.gain.connect(this.ac.destination);
    await this.ac.suspend();

    this.vdec = new VideoDecoder({ output: f => this.frames.push(f), error: e => this.fail(e) });
    this.vdec.configure(vt.config);
    if (this.at) {
      this.adec = new AudioDecoder({ output: d => this.onAudio(d), error: e => this.fail(e) });
      this.adec.configure(this.at.config);
    }
    this.info = { video: vt.config.codec, audio: this.at ? this.at.config.codec : '—',
      size: `${vt.config.codedWidth}×${vt.config.codedHeight}`, };
    this.seekTo(0);
    this.raf = requestAnimationFrame(this.loop);
    return this;
  }

  fail(e) { this.pause(); this.onerror && this.onerror(e); }

  get currentTime() { return Math.min(this.duration, this.base + (this.ac.currentTime - this.acBase)); }
  get volume() { return this.gain.gain.value; }
  set volume(v) { this.gain.gain.value = v; }

  async play() {
    if (this.ended || this.currentTime >= this.duration - 0.05) this.seekTo(0);
    this.ended = false; this.playing = true;
    await this.ac.resume();
    if (this.ac.state !== 'running') this.playing = false; // เบราว์เซอร์ไม่อนุญาตให้เล่นเสียงอัตโนมัติ — รอผู้ใช้กดเล่น
  }
  pause() { this.playing = false; if (this.ac && this.ac.state === 'running') this.ac.suspend(); }
  toggle() { return this.playing ? this.pause() : this.play(); }

  seekTo(t) {
    t = Math.max(0, Math.min(t, this.duration));
    this.gen++;
    for (const s of this.sources) { try { s.stop(); } catch {} }
    this.sources.clear();
    this.frames.forEach(f => f.close()); this.frames = [];
    if (this.vdec.state === 'configured') { this.vdec.reset(); }
    this.vdec.configure(this.vt.config);
    if (this.adec) { if (this.adec.state === 'configured') this.adec.reset(); this.adec.configure(this.at.config); }
    const vt = this.vt, tv = t * vt.timescale + vt.shift;
    let k = 0;
    for (let i = 0; i < vt.samples.length; i++) { const s = vt.samples[i]; if (s.key) { if (s.cts <= tv) k = i; else break; } }
    this.vIdx = k;
    if (this.at) {
      const at = this.at, ta = t * at.timescale + at.shift;
      let i = 0; while (i < at.samples.length && at.samples[i].cts + at.samples[i].dur <= ta) i++;
      this.aIdx = Math.max(0, i - 1);
    }
    this.base = t; this.acBase = this.ac.currentTime;
    this.skipUntil = Math.min(t, this.duration - 0.1) - 0.02; // เฟรมก่อนจุด seek: ถอดรหัสแต่ไม่วาด
    this.needFirst = true; this.lastDrawn = null; this.ended = false;
    this.pump();
  }

  read(s) { return this.blob.slice(s.offset, s.offset + s.size).arrayBuffer(); }

  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    const g = this.gen, vt = this.vt, at = this.at;
    try {
      while (g === this.gen) {
        let did = false;
        if (this.vIdx < vt.samples.length && this.vdec.decodeQueueSize < 4 && this.frames.length < 8) {
          const s = vt.samples[this.vIdx++], data = await this.read(s);
          if (g !== this.gen) break;
          this.vdec.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', data,
            timestamp: Math.round((s.cts - vt.shift) / vt.timescale * 1e6), duration: Math.round(s.dur / vt.timescale * 1e6) }));
          did = true;
        }
        if (at && this.aIdx < at.samples.length && this.adec.decodeQueueSize < 32 &&
            (at.samples[this.aIdx].cts - at.shift) / at.timescale < this.currentTime + 1.5) {
          const s = at.samples[this.aIdx++], data = await this.read(s);
          if (g !== this.gen) break;
          this.adec.decode(new EncodedAudioChunk({ type: 'key', data,
            timestamp: Math.round((s.cts - at.shift) / at.timescale * 1e6), duration: Math.round(s.dur / at.timescale * 1e6) }));
          this.stats.audioChunks++;
          did = true;
        }
        if (!did) break;
      }
    } catch (e) { this.fail(e); }
    finally { this.pumping = false; }
  }

  onAudio(d) {
    const n = d.numberOfFrames, ch = d.numberOfChannels, ts = d.timestamp / 1e6;
    const buf = this.ac.createBuffer(ch, n, d.sampleRate);
    for (let c = 0; c < ch; c++) {
      const arr = new Float32Array(n);
      d.copyTo(arr, { planeIndex: c, format: 'f32-planar' });
      buf.copyToChannel(arr, c);
    }
    d.close();
    const when = this.acBase + (ts - this.base), now = this.ac.currentTime;
    if (when + buf.duration <= now) return;
    const src = this.ac.createBufferSource();
    src.buffer = buf; src.connect(this.gain);
    if (when < now) src.start(now, now - when); else src.start(when);
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
  }

  draw(f) {
    const c = this.canvas;
    if (c.width !== f.displayWidth || c.height !== f.displayHeight) { c.width = f.displayWidth; c.height = f.displayHeight; }
    this.ctx2d.drawImage(f, 0, 0, c.width, c.height);
    this.lastDrawn = f; this.needFirst = false; this.stats.drawn++;
  }

  loop = () => {
    if (this.destroyed) return;
    const lat = this.playing ? (this.ac.outputLatency || this.ac.baseLatency || 0) : 0;
    const t = this.currentTime - lat;
    while (this.frames.length > 1 && this.frames[0].timestamp / 1e6 < this.skipUntil) { this.frames.shift().close(); this.stats.skipped = (this.stats.skipped || 0) + 1; }
    while (this.frames.length > 1 && this.frames[1].timestamp / 1e6 <= t) {
      const f = this.frames.shift();
      if (f !== this.lastDrawn && !this.needFirst) this.stats.dropped++;
      f.close();
    }
    const f = this.frames[0];
    if (f && f !== this.lastDrawn && (f.timestamp / 1e6 <= t || this.needFirst)) this.draw(f);
    if (this.playing && this.currentTime >= this.duration - 0.01 && this.vIdx >= this.vt.samples.length && this.frames.length <= 1) {
      this.pause(); this.ended = true; this.onended && this.onended();
    }
    this.pump();
    this.onupdate && this.onupdate();
    this.raf = requestAnimationFrame(this.loop);
  };

  destroy() {
    this.destroyed = true; this.gen++;
    cancelAnimationFrame(this.raf);
    this.frames.forEach(f => f.close()); this.frames = [];
    try { this.vdec && this.vdec.state !== 'closed' && this.vdec.close(); } catch {}
    try { this.adec && this.adec.state !== 'closed' && this.adec.close(); } catch {}
    try { this.ac && this.ac.close(); } catch {}
  }
}

window.WCPlayer = WCPlayer;
})();
