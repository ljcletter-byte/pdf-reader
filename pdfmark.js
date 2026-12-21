/* 표시(형광펜·밑줄·메모)가 들어간 PDF 사본 만들기
 *
 * 원본 바이트는 한 글자도 고치지 않고, 파일 끝에 주석(annotation)과 새 xref 를 덧붙인다(PDF 표준의 "증분 저장").
 * 같은 리더에서 사본을 다시 열면 덧붙인 부분을 떼어 내고 표시를 다시 고칠 수 있도록,
 * 표시 원본(JSON)도 함께 넣고 startxref 바로 앞에 "%BSR1 <위치> <원본 길이>" 를 남긴다.
 */
window.PdfMark = (() => {
'use strict';

const latin = (b, s = 0, e = b.length) => {
  let r = '';
  for (let i = s; i < e; i += 8192) r += String.fromCharCode.apply(null, b.subarray(i, Math.min(e, i + 8192)));
  return r;
};
const bytesOf = (str) => { const u = new Uint8Array(str.length); for (let i = 0; i < str.length; i++) u[i] = str.charCodeAt(i) & 255; return u; };
const isWs = (c) => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;
const isDelim = (c) => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
const isNum = (c) => c >= 48 && c <= 57;
const fail = (code, msg) => Object.assign(new Error(msg || code), { code });

/* ---- 낱말 단위 읽기 (b = 바이트 배열, p = 위치) */
function ws(b, p) {
  for (;;) {
    while (p < b.length && isWs(b[p])) p++;
    if (b[p] !== 37) return p;
    while (p < b.length && b[p] !== 10 && b[p] !== 13) p++;
  }
}
function word(b, p) { let e = p; while (e < b.length && !isWs(b[e]) && !isDelim(b[e])) e++; return e; }
// 값 하나를 건너뛴 끝 위치
function skip(b, p) {
  p = ws(b, p);
  if (p >= b.length) throw fail('parse');
  const c = b[p];
  if (c === 60 && b[p + 1] === 60) {
    p = ws(b, p + 2);
    while (!(b[p] === 62 && b[p + 1] === 62)) { p = ws(b, skip(b, p)); if (p >= b.length) throw fail('parse'); }
    return p + 2;
  }
  if (c === 60) { while (b[p] !== 62) if (++p >= b.length) throw fail('parse'); return p + 1; }
  if (c === 91) { p = ws(b, p + 1); while (b[p] !== 93) { p = ws(b, skip(b, p)); if (p >= b.length) throw fail('parse'); } return p + 1; }
  if (c === 40) {
    let depth = 0;
    for (; p < b.length; p++) {
      if (b[p] === 92) p++;
      else if (b[p] === 40) depth++;
      else if (b[p] === 41 && --depth === 0) return p + 1;
    }
    throw fail('parse');
  }
  if (c === 47) return word(b, p + 1);
  const e = word(b, p);
  if (e === p) throw fail('parse');
  if (isNum(c)) {   // "12 0 R" 참조
    const m = /^\d+[\s\0]+\d+[\s\0]+R(?![A-Za-z0-9])/.exec(latin(b, p, Math.min(b.length, p + 40)));
    if (m) return p + m[0].length;
  }
  return e;
}
// 사전의 맨 위 항목들: { 이름: [시작, 끝] }
function dict(b, p) {
  p = ws(b, p);
  if (b[p] !== 60 || b[p + 1] !== 60) throw fail('parse', 'dict expected');
  const keys = {}; p = ws(b, p + 2);
  while (!(b[p] === 62 && b[p + 1] === 62)) {
    const ke = skip(b, p), k = latin(b, p + 1, ke), vs = ws(b, ke), ve = skip(b, vs);
    keys[k] = [vs, ve]; p = ws(b, ve);
  }
  return { keys, end: p + 2, raw: (k) => (keys[k] ? latin(b, keys[k][0], keys[k][1]) : null) };
}
const refOf = (s) => { const m = s && /^(\d+)\s+(\d+)\s+R$/.exec(s.trim()); return m ? +m[1] : 0; };

async function deflate(data) {       // 줄일 수 없는 브라우저에서는 null → 그대로 넣음
  if (typeof CompressionStream === 'undefined') return null;
  try { return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer()); } catch (_) { return null; }
}
async function inflate(data) {
  const out = [];
  const ds = new DecompressionStream('deflate');
  const w = ds.writable.getWriter();
  w.write(data).catch(() => {}); w.close().catch(() => {});
  const r = ds.readable.getReader();
  try { for (;;) { const { done, value } = await r.read(); if (done) break; out.push(value); } }
  catch (err) { if (!out.length) throw err; }     // 끝에 남은 줄바꿈 등은 무시
  return concat(out);
}
function concat(list) {
  let n = 0; for (const x of list) n += x.length;
  const u = new Uint8Array(n); n = 0;
  for (const x of list) { u.set(x, n); n += x.length; }
  return u;
}
function unpredict(d, pred, colors, bpc, cols) {
  if (pred < 10) return d;
  const bpp = Math.max(1, (colors * bpc) >> 3), row = (colors * bpc * cols + 7) >> 3, n = Math.floor(d.length / (row + 1));
  const o = new Uint8Array(n * row);
  for (let y = 0; y < n; y++) {
    const t = d[y * (row + 1)];
    for (let x = 0; x < row; x++) {
      const v = d[y * (row + 1) + 1 + x], i = y * row + x;
      const a = x >= bpp ? o[i - bpp] : 0, up = y ? o[i - row] : 0, ul = y && x >= bpp ? o[i - row - bpp] : 0;
      let q = 0;
      if (t === 1) q = a; else if (t === 2) q = up; else if (t === 3) q = (a + up) >> 1;
      else if (t === 4) { const p = a + up - ul, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - ul); q = pa <= pb && pa <= pc ? a : pb <= pc ? up : ul; }
      o[i] = v + q;
    }
  }
  return o;
}

/* ---- PDF 파일 구조 */
class Doc {
  constructor(b) {
    this.b = b; this.x = new Map(); this.stm = new Map(); this.trailer = {};
    const h = latin(b, 0, Math.min(1024, b.length)).indexOf('%PDF-');
    this.base = Math.max(0, h); this.rebuilt = false; this.table = true;
  }
  addTrailer(d) { for (const k of ['Root', 'Info', 'ID', 'Size', 'Encrypt']) if (!this.trailer[k] && d.keys[k]) this.trailer[k] = d.raw(k); }
  async open() {
    try {
      const n = Math.min(this.b.length, 2048), tail = latin(this.b, this.b.length - n);
      const m = [...tail.matchAll(/startxref\s+(\d+)/g)].pop();
      if (!m) throw fail('xref');
      this.prev = +m[1];
      await this.chain(this.prev);
      const root = refOf(this.trailer.Root);
      if (!root) throw fail('root');
      dict((await this.obj(root)).b, (await this.obj(root)).s);
    } catch (err) {
      if (err.code === 'encrypted') throw err;
      await this.rebuild();
    }
    if (this.trailer.Encrypt) throw fail('encrypted');
    return this;
  }
  async chain(off) {
    const todo = [off], seen = new Set(); let first = true;
    while (todo.length) {
      off = todo.shift();
      if (seen.has(off)) continue;
      seen.add(off);
      let p = ws(this.b, off + this.base), d;
      const isTable = latin(this.b, p, p + 4) === 'xref';
      if (isTable) {
        p = ws(this.b, p + 4);
        while (isNum(this.b[p])) {
          let e = word(this.b, p); const start = +latin(this.b, p, e);
          p = ws(this.b, e); e = word(this.b, p); const count = +latin(this.b, p, e);
          p = ws(this.b, e);
          for (let i = 0; i < count; i++) {
            e = word(this.b, p); const o = +latin(this.b, p, e); p = ws(this.b, e);
            e = word(this.b, p); const g = +latin(this.b, p, e); p = ws(this.b, e);
            const t = this.b[p]; p = ws(this.b, p + 1);
            if (!this.x.has(start + i)) this.x.set(start + i, t === 110 ? { t: 1, off: o, gen: g } : { t: 0 });
          }
        }
        if (latin(this.b, p, p + 7) !== 'trailer') throw fail('xref');
        d = dict(this.b, p + 7);
        if (d.keys.XRefStm) todo.unshift(+d.raw('XRefStm'));
      } else {
        const o = this.head(p); d = dict(this.b, o.s);
        if (!/XRef/.test(d.raw('Type') || '')) throw fail('xref');
        const data = await this.streamData({ b: this.b, s: o.s });
        const W = d.raw('W').match(/\d+/g).map(Number), size = +d.raw('Size');
        const idx = d.keys.Index ? d.raw('Index').match(/\d+/g).map(Number) : [0, size];
        let q = 0;
        const num = (w, def) => { if (!w) return def; let v = 0; for (let i = 0; i < w; i++) v = v * 256 + data[q++]; return v; };
        for (let k = 0; k + 1 < idx.length; k += 2) for (let i = 0; i < idx[k + 1] && q < data.length; i++) {
          const t = num(W[0], 1), a = num(W[1], 0), c = num(W[2], 0), n = idx[k] + i;
          if (!this.x.has(n)) this.x.set(n, t === 1 ? { t: 1, off: a, gen: c } : t === 2 ? { t: 2, stm: a, idx: c } : { t: 0 });
        }
      }
      if (first) { this.table = isTable; first = false; }
      this.addTrailer(d);
      if (d.keys.Prev) todo.push(parseInt(d.raw('Prev'), 10));
    }
  }
  // "12 0 obj" 머리글
  head(p) {
    p = ws(this.b, p);
    const m = /^(\d+)[\s\0]+(\d+)[\s\0]+obj/.exec(latin(this.b, p, p + 40));
    if (!m) throw fail('parse', 'obj expected');
    return { num: +m[1], gen: +m[2], s: ws(this.b, p + m[0].length) };
  }
  async obj(n) {
    const e = this.x.get(n);
    if (!e || !e.t) throw fail('missing', 'object ' + n);
    if (e.t === 1) {
      const h = this.head(e.off + this.base);
      if (h.num !== n) throw fail('parse', 'object number');
      return { b: this.b, s: h.s };
    }
    let st = this.stm.get(e.stm);
    if (!st) {
      const o = await this.obj(e.stm), d = dict(o.b, o.s), data = await this.streamData(o);
      const first = await this.int(d.raw('First')), head = latin(data, 0, first).match(/\d+/g).map(Number);
      st = { data, at: new Map() };
      for (let i = 0; i + 1 < head.length; i += 2) st.at.set(head[i], first + head[i + 1]);
      this.stm.set(e.stm, st);
    }
    if (!st.at.has(n)) throw fail('missing');
    return { b: st.data, s: ws(st.data, st.at.get(n)) };
  }
  async int(raw) {
    const r = refOf(raw);
    if (!r) return parseInt(raw, 10);
    const o = await this.obj(r); return parseInt(latin(o.b, o.s, o.s + 20), 10);
  }
  async streamData(o) {
    const d = dict(o.b, o.s); let p = ws(o.b, d.end);
    if (latin(o.b, p, p + 6) !== 'stream') throw fail('parse', 'stream expected');
    p += 6; if (o.b[p] === 13) p++; if (o.b[p] === 10) p++;
    let len = NaN;
    try { len = await this.int(d.raw('Length')); } catch (_) { /* 아래에서 찾음 */ }
    if (!(len >= 0) || latin(o.b, ws(o.b, p + len), ws(o.b, p + len) + 9) !== 'endstream') {
      let e = p; while (e < o.b.length && !(o.b[e] === 101 && latin(o.b, e, e + 9) === 'endstream')) e++;
      len = e - p;
    }
    let data = o.b.subarray(p, p + len);
    const f = (d.raw('Filter') || '').match(/\/\w+/g) || [];
    if (f.length > 1 || (f.length && !/^\/(FlateDecode|Fl)$/.test(f[0]))) throw fail('filter');
    if (f.length) {
      data = await inflate(data);
      const pr = d.raw('DecodeParms') || '', g = (k, v) => { const m = new RegExp('/' + k + '\\s+(\\d+)').exec(pr); return m ? +m[1] : v; };
      data = unpredict(data, g('Predictor', 1), g('Colors', 1), g('BitsPerComponent', 8), g('Columns', 1));
    }
    return data;
  }
  // xref 가 깨진 파일: 처음부터 훑어 "n g obj" 를 모두 찾음
  async rebuild() {
    const b = this.b; this.rebuilt = true; this.x.clear(); this.stm.clear(); this.trailer = {};
    const streams = [], trailers = [];
    for (let i = 4; i < b.length - 3; i++) {
      if (b[i] === 111 && b[i + 1] === 98 && b[i + 2] === 106 && isWs(b[i - 1])) {
        const from = Math.max(0, i - 24), m = /(\d+)\s+(\d+)\s+$/.exec(latin(b, from, i));
        if (!m) continue;
        const off = from + m.index;
        this.x.set(+m[1], { t: 1, off: off - this.base, gen: +m[2] });
        const s = latin(b, i + 3, i + 400);
        if (/\/Type\s*\/ObjStm/.test(s)) streams.push(+m[1]);
        else if (/\/Type\s*\/XRef/.test(s)) trailers.push(i + 3);
      } else if (b[i] === 116 && latin(b, i, i + 7) === 'trailer') trailers.push(i + 7);
    }
    for (const p of trailers.reverse()) { try { this.addTrailer(dict(b, p)); } catch (_) { /* 깨진 꼬리말 */ } }
    if (this.trailer.Encrypt) throw fail('encrypted');
    for (const n of streams) {
      try {
        const o = await this.obj(n), d = dict(o.b, o.s), data = await this.streamData(o);
        const head = latin(data, 0, await this.int(d.raw('First'))).match(/\d+/g).map(Number);
        for (let i = 0; i + 1 < head.length; i += 2) if (!this.x.has(head[i])) this.x.set(head[i], { t: 2, stm: n, idx: i / 2 });
      } catch (_) { /* 읽을 수 없는 묶음 */ }
    }
    if (!refOf(this.trailer.Root)) throw fail('root');
  }
}

/* ---- 주석 만들기 */
const num = (v) => String(+v.toFixed(3));
const rgb = (c) => c.map((v) => num(v / 255)).join(' ');
function text(s) {
  let h = 'FEFF';
  for (let i = 0; i < s.length; i++) h += s.charCodeAt(i).toString(16).padStart(4, '0');
  return '<' + h.toUpperCase() + '>';
}
function pdfDate(ms) {
  const d = new Date(ms || Date.now()), z = (n) => String(n).padStart(2, '0'), o = -d.getTimezoneOffset(), a = Math.abs(o);
  return `(D:${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}${o < 0 ? '-' : '+'}${z(Math.floor(a / 60))}'${z(a % 60)}')`;
}

/* pages: [{ ref:{num,gen}, marks:[{ id, kind:'hl'|'ul'|'memo'|'ink', color:[r,g,b], strokes:[[[x,y,굵기]…]…](ink), quads:[[왼위,오위,왼아래,오아래]…], pin:[x,y], note, time }] }]
 * payload: 다시 열 때 쓸 표시 원본(JSON 으로 저장) */
async function build(src, pages, payload) {
  const doc = await new Doc(src).open();
  let next = Math.max(parseInt(doc.trailer.Size, 10) || 0, ...doc.x.keys()) + 1;
  if (!Number.isFinite(next)) throw fail('size');
  const parts = [src], fresh = [];
  let pos = src.length;
  const put = (x) => { const u = typeof x === 'string' ? bytesOf(x) : x; parts.push(u); pos += u.length; };
  const obj = (n, gen, ...body) => { fresh.push({ n, gen, off: pos - doc.base }); put(`${n} ${gen} obj\n`); body.forEach(put); put('\nendobj\n'); };
  const stream = (n, head, data) => obj(n, 0, `<<${head}/Length ${data.length}>>\nstream\n`, data, '\nendstream');
  put('\n');
  for (const pg of pages) {
    const refs = [];
    for (const m of pg.marks) {
      const ap = next++, an = next++;
      const common = `/Type/Annot/NM${text(m.id)}/M${pdfDate(m.time)}/C[${rgb(m.color)}]${m.note ? '/Contents' + text(m.note) : ''}/AP<</N ${ap} 0 R>>`;
      if (m.kind === 'memo') {
        const [x, y] = m.pin, r = [x, y - 20, x + 20, y].map(num).join(' ');
        const art = `q ${rgb(m.color)} rg 0.35 0.3 0.2 RG 1 w 1 1 18 18 re B 0.8 w 4.5 14 m 15.5 14 l 4.5 10 m 15.5 10 l 4.5 6 m 11 6 l S Q`;
        stream(ap, '/Type/XObject/Subtype/Form/BBox[0 0 20 20]/Resources<<>>', bytesOf(art));
        obj(an, 0, `<<${common}/Subtype/Text/Name/Comment/F 28/Rect[${r}]>>`);
      } else if (m.kind === 'ink') {
        const f2 = (v) => String(+v.toFixed(2)), P2 = (p) => f2(p[0]) + ' ' + f2(p[1]);
        let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, was = '';
        const art = [`1 J 1 j ${rgb(m.color)} RG`];
        for (const s of m.strokes) {
          let open = false;
          for (let i = 0; i < s.length; i++) {
            const [x, y, w] = s[i], a = s[Math.max(0, i - 1)];
            x0 = Math.min(x0, x - w); y0 = Math.min(y0, y - w); x1 = Math.max(x1, x + w); y1 = Math.max(y1, y + w);
            if (!i && s.length > 1) continue;
            const wd = f2(Math.max(0.12, Math.round((w + a[2]) / 2 / 0.12) * 0.12));     // 굵기가 달라지는 곳에서만 선을 끊음
            if (wd !== was || !open) { if (open) art.push('S'); if (wd !== was) art.push(wd + ' w'); art.push(P2(a) + ' m'); was = wd; open = true; }
            art.push(P2(s[i]) + ' l');
          }
          art.push('S');
        }
        const r = [x0, y0, x1, y1].map(num).join(' '), plain = bytesOf(art.join('\n')), z = await deflate(plain);
        stream(ap, `/Type/XObject/Subtype/Form/BBox[${r}]/Resources<<>>${z ? '/Filter/FlateDecode' : ''}`, z || plain);
        // 모양은 위의 그림이 정하고, InkList 는 다른 프로그램이 획으로 알아보도록 성기게 적음
        const thin = (s) => (s.length > 1 ? s.filter((_, i) => i % 3 === 0 || i === s.length - 1) : [s[0], s[0]]);
        obj(an, 0, `<<${common}/Subtype/Ink/F 4/Rect[${r}]/BS<</W ${num(m.width)}/S/S>>/InkList[${m.strokes.map((s) => '[' + thin(s).map(P2).join(' ') + ']').join('')}]>>`);
      } else {
        const xs = m.quads.flat().map((p) => p[0]), ys = m.quads.flat().map((p) => p[1]);
        const pad = m.kind === 'ul' ? 2 : 0;
        const r = [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad].map(num).join(' ');
        const P = (p) => num(p[0]) + ' ' + num(p[1]);
        let art;
        if (m.kind === 'ul') {
          art = `${rgb(m.color)} RG `;
          for (const [a, , c, d] of m.quads) art += `${num(Math.max(0.8, Math.hypot(a[0] - c[0], a[1] - c[1]) * 0.08))} w ${P(c)} m ${P(d)} l S `;
        } else {
          art = `/G gs ${rgb(m.color)} rg `;
          for (const [a, b, c, d] of m.quads) art += `${P(a)} m ${P(b)} l ${P(d)} l ${P(c)} l h f `;
        }
        stream(ap, `/Type/XObject/Subtype/Form/BBox[${r}]/Resources<</ExtGState<</G<</Type/ExtGState/BM/Multiply>>>>>>`, bytesOf(art));
        obj(an, 0, `<<${common}/Subtype/${m.kind === 'ul' ? 'Underline' : 'Highlight'}/F 4/Rect[${r}]/QuadPoints[${m.quads.map((q) => q.map(P).join(' ')).join(' ')}]>>`);
      }
      refs.push(`${an} 0 R`);
    }
    // 쪽 정보를 새로 적되 /Annots 에만 우리 주석을 더함 (원래 있던 주석은 그대로)
    const o = await doc.obj(pg.ref.num), d = dict(o.b, o.s);
    let old = '';
    if (d.keys.Annots) {
      let raw = d.raw('Annots').trim();
      const r = refOf(raw);
      if (r) { try { const a = await doc.obj(r); raw = latin(a.b, a.s, skip(a.b, a.s)).trim(); } catch (_) { raw = ''; } }
      if (raw[0] === '[') old = raw.slice(1, -1) + ' ';
    }
    const body = Object.keys(d.keys).filter((k) => k !== 'Annots').map((k) => `/${k} ${d.raw(k)}`).join('\n');
    obj(pg.ref.num, pg.ref.gen || 0, `<<${body}\n/Annots [${old}${refs.join(' ')}]>>`);
  }
  const json = new TextEncoder().encode(JSON.stringify(payload));
  const keep = next++, keepAt = pos;
  stream(keep, '/Type/BookshelfMarks', json);

  // 새 xref: 원본과 같은 형식(표 또는 스트림)으로. 깨진 파일을 되살렸으면 전체 목록을 적음
  const xrefAt = pos - doc.base;
  const tail = doc.trailer, extra = `/Root ${tail.Root}${tail.Info ? '/Info ' + tail.Info : ''}${tail.ID ? '/ID ' + tail.ID : ''}${doc.rebuilt ? '' : '/Prev ' + doc.prev}`;
  const groups = (list) => {
    list.sort((a, b) => a.n - b.n);
    const g = [];
    for (const e of list) { const l = g[g.length - 1]; if (l && l[l.length - 1].n === e.n - 1) l.push(e); else g.push([e]); }
    return g;
  };
  if (doc.table && !doc.rebuilt) {
    let s = 'xref\n';
    for (const g of groups(fresh)) s += `${g[0].n} ${g.length}\n` + g.map((e) => `${String(e.off).padStart(10, '0')} ${String(e.gen).padStart(5, '0')} n\r\n`).join('');
    put(s + `trailer\n<</Size ${next}${extra}>>\n`);
  } else {
    const me = next++;
    const list = fresh.map((e) => ({ n: e.n, v: [1, e.off, e.gen] }));
    list.push({ n: me, v: [1, xrefAt, 0] });
    if (doc.rebuilt) {
      const done = new Set(list.map((e) => e.n));
      for (const [n, e] of doc.x) if (!done.has(n) && e.t) list.push({ n, v: e.t === 1 ? [1, e.off, e.gen] : [2, e.stm, e.idx] });
    }
    const gs = groups(list), rows = new Uint8Array(list.length * 8);
    let q = 0;
    for (const e of gs.flat()) {
      const [t, a, c] = e.v;
      rows[q++] = t; rows[q++] = Math.floor(a / 4294967296); rows[q++] = a >>> 24; rows[q++] = a >>> 16; rows[q++] = a >>> 8; rows[q++] = a; rows[q++] = c >>> 8; rows[q++] = c;
    }
    put(`${me} 0 obj\n<</Type/XRef/Size ${next}/W[1 5 2]/Index[${gs.map((g) => g[0].n + ' ' + g.length).join(' ')}]${extra}/Length ${rows.length}>>\nstream\n`);
    put(rows); put('\nendstream\nendobj\n');
  }
  put(`%BSR1 ${keepAt} ${src.length}\nstartxref\n${xrefAt}\n%%EOF\n`);
  return concat(parts);
}

/* 이 리더가 만든 사본이면 { data: 원본 바이트, payload } 를, 아니면 null */
function extract(b) {
  try {
    const m = /%BSR1 (\d+) (\d+)\nstartxref\n\d+\n%%EOF\s*$/.exec(latin(b, Math.max(0, b.length - 400)));
    if (!m) return null;
    const at = +m[1], len = +m[2];
    if (!(len > 0 && len < at && at < b.length)) return null;
    const p = b.indexOf(10, at) + 1, d = dict(b, p), s = b.indexOf(10, d.end + 1) + 1;
    const payload = JSON.parse(new TextDecoder().decode(b.subarray(s, s + parseInt(d.raw('Length'), 10))));
    return { data: b.slice(0, len), payload };
  } catch (_) { return null; }
}

return { build, extract };
})();
