/* 책장 PDF 리더 — PDF.js + WebGL 원통 말림(page curl) 렌더러
 *
 * 좌표계("책 좌표"): 단위는 CSS 픽셀. x=0 은 책등(spine), 오른쪽 페이지는 x∈[0,W],
 * 왼쪽 페이지는 x∈[-W,0]. y=0 은 페이지 위쪽, 아래로 증가. z 는 화면 앞쪽(독자 쪽)으로 증가.
 *
 * 넘어가는 페이지는 항상 "로컬 좌표"(오른쪽 페이지가 왼쪽으로 넘어가는 방향)로 계산하고,
 * 뒤로 넘길 때는 x 를 거울 반전(uMirror=-1)해서 그린다.
 * 접힘: 방향 D(단위벡터)로 d=dot(p,D) 가 a 보다 큰 부분은 반지름 R 의 원통에 감기고,
 * 원통을 따라 각도 θmax 까지 감긴 뒤에는 곧게 뻗어(종이가 일어선 모습) 이어진다. θmax=π 이면 뒤집혀 눕는다.
 */
(() => {
'use strict';

const $ = (s) => document.querySelector(s);
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
/* PDF.js 는 lib/pdfjs 폴더에 함께 들어 있다 (인터넷 불필요).
 * index.html 을 더블클릭해 file:// 로 열면 브라우저가 Worker·fetch 를 막으므로
 *  - 워커 코드는 <script> 로 불러와 메인 스레드에서 실행하고
 *  - cmaps / 표준 글꼴 / 샘플 PDF 는 base64 로 담긴 .js 파일을 <script> 로 불러온다. */
const PDFJS_DIR = 'lib/pdfjs/';
const IS_FILE = location.protocol === 'file:';
// 아이패드는 자신을 Mac 이라고 알리므로 터치 지원 여부로 구분
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// 웹에 올린 판에만 들어 있는 버전 표시(tools/build_web.py 가 넣음). 없으면 오프라인 저장·새 버전 알림을 쓰지 않음
const WEB_VER = (document.querySelector('meta[name="app-version"]') || {}).content || '';
const pdfjsLib = window.pdfjsLib;
if (pdfjsLib && !IS_FILE) pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_DIR + 'pdf.worker.min.js';

const scriptCache = new Map();
function loadScript(src) {
  if (!scriptCache.has(src)) {
    scriptCache.set(src, new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.onload = res;
      s.onerror = () => { scriptCache.delete(src); rej(new Error('파일을 불러오지 못했습니다: ' + src)); };
      document.head.appendChild(s);
    }));
  }
  return scriptCache.get(src);
}
function b64ToBytes(b64) {
  const bin = atob(b64), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
async function pdfAsset(kind, name) {
  const key = kind + '/' + name;
  const store = (window.__pdfAssets = window.__pdfAssets || {});
  if (!store[key]) await loadScript(`${PDFJS_DIR}${kind}/${encodeURIComponent(name)}.js`);
  const b = store[key];
  if (!b) throw new Error('missing asset ' + key);
  delete store[key];                 // 한 번 쓰면 PDF.js 가 자체 캐시함
  return b64ToBytes(b);
}
class LocalCMapReaderFactory {
  async fetch({ name }) {
    return { cMapData: await pdfAsset('cmaps', name + '.bcmap'), compressionType: 1 /* BINARY */ };
  }
}
class LocalStandardFontDataFactory {
  async fetch({ filename }) { return pdfAsset('standard_fonts', filename); }
}

/* ------------------------------------------------------------- 설정 (저장됨) */
const CFG = { theme: 'paper', ui: 1, reduceMotion: false,
  slowClick: false, rightToggle: false, lensFollow: true, keepBars: false, notes: true, penOnly: null, annPos: null, shelf: !!WEB_VER };   // penOnly: 펜으로만 칠하기 (null = 펜을 처음 쓰면 켜짐)
    // annPos: 형광펜 막대 자리 left|top|right (null = 자동)
try { Object.assign(CFG, JSON.parse(localStorage.getItem('reader.cfg') || '{}')); } catch (_) { /* 무시 */ }
function saveCfg() { try { localStorage.setItem('reader.cfg', JSON.stringify(CFG)); } catch (_) {} }
const ov = $('#ov'), octx = ov.getContext('2d');


/* file:// 에서도 PDF 처리를 별도 스레드(Worker)에서 돌린다:
 * 워커 코드를 문자열로 담은 pdf.worker.str.js 를 <script> 로 읽고 Blob 주소로 Worker 를 만든다.
 * 실패하면 예전처럼 메인 스레드에서 실행(느리지만 동작). */
let workerReady = null;
function ensurePdfWorker() {
  if (!IS_FILE) return Promise.resolve();
  if (!workerReady) workerReady = (async () => {
    try {
      if (!window.__pdfWorkerSrc) await loadScript(PDFJS_DIR + 'pdf.worker.str.js');
      const url = URL.createObjectURL(new Blob([window.__pdfWorkerSrc], { type: 'text/javascript' }));
      const w = new Worker(url);
      const ok = await new Promise((res) => {
        const t = setTimeout(() => res(true), 250);
        w.addEventListener('error', () => { clearTimeout(t); res(false); }, { once: true });
      });
      if (!ok) throw new Error('worker failed');
      pdfjsLib.GlobalWorkerOptions.workerPort = w;
      delete window.__pdfWorkerSrc;
    } catch (err) {
      console.warn('Blob Worker 사용 불가 → 메인 스레드에서 실행', err);
      if (!window.pdfjsWorker) await loadScript(PDFJS_DIR + 'pdf.worker.min.js');
    }
  })();
  return workerReady;
}

const stage = $('#stage');
const canvas = $('#gl');
const sheetL = $('#sheetL'), sheetR = $('#sheetR'), spineEl = $('#spine');

const GL_OPTS = { alpha: true, antialias: true, premultipliedAlpha: true, stencil: true };
let gl = canvas.getContext('webgl2', GL_OPTS);
const GL2 = !!gl;
if (!gl) gl = canvas.getContext('webgl', GL_OPTS);
if (!gl) {
  $('#empty .card').innerHTML = '<h1>WebGL을 사용할 수 없습니다</h1><p>최신 Chrome, Edge, Firefox, Safari에서 열어 주세요.</p>';
  return;
}

/* ------------------------------------------------------------------ GLSL */
const GLSL_PROJECT = `
uniform vec2 uSize;     // 페이지 W,H (CSS px)
uniform vec3 uView;     // 책등 화면 x, 책 중앙 화면 y, 원근 거리 F
uniform vec2 uCanvas;   // 캔버스 CSS 크기
uniform vec3 uZoom;     // 쪽 확대: 배율, 이동 x, 이동 y
vec4 project(vec3 p) {
  float s = uView.z / (uView.z - p.z);
  vec2 sp = vec2(uView.x + p.x * s, uView.y + (p.y - uSize.y * 0.5) * s);
  sp = (sp - uCanvas * 0.5) * uZoom.x + uCanvas * 0.5 + uZoom.yz;
  return vec4(sp.x / uCanvas.x * 2.0 - 1.0, 1.0 - sp.y / uCanvas.y * 2.0, -p.z / (uSize.y * 4.0), 1.0);
}`;

// 접힘: 접힌 선(a)에서 반지름 R 원통으로 감기다가, 각도 uThMax 에 이르면 곧게 뻗는다.
// uThMax 가 π/2 근처면 종이가 거의 수직으로 일어서고, π 이면 뒤집혀 평평하게 눕는다.
const GLSL_CURL = `
uniform vec2 uDir; uniform float uA; uniform float uR; uniform float uThMax;
const float PI = 3.14159265;
vec3 bend(float d) {
  if (d <= uA) return vec3(d, 0.0, 0.0);
  float th = (d - uA) / uR;
  if (th < uThMax) return vec3(uA + uR * sin(th), uR * (1.0 - cos(th)), th);
  float s = d - uA - uThMax * uR;
  return vec3(uA + uR * sin(uThMax) + s * cos(uThMax), uR * (1.0 - cos(uThMax)) + s * sin(uThMax), uThMax);
}`;

// 종이 색 테마 (흰 종이 / 세피아 / 야간 / 고대비) + 옅은 종이 결
const GLSL_TONE = `
uniform vec3 uInk; uniform vec3 uTone; uniform float uMap; uniform float uGrain; uniform float uDark;
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
vec3 tone(vec4 t, vec2 q) {
  vec3 c = t.rgb;
  if (uMap > 0.5) {
    float l = dot(c, vec3(0.299, 0.587, 0.114));
    vec3 o = mix(uInk, uTone, l);
    // 형광펜을 칠한 자리(알파 < 1): 글자 밝기는 종이 색을 따르고 형광 색만 얹음
    float k = clamp((1.0 - t.a) * 18.0, 0.0, 1.0);
    if (k > 0.01) {
      float hi = max(max(c.r, c.g), max(c.b, 0.02)), lo = min(c.r, min(c.g, c.b));
      vec3 m = mix(uInk, uTone, hi);
      vec3 hue = (c - lo) / max(hi - lo, 0.02);
      // 밝게 보이는 색(노랑)일수록 옅게 얹어 글자가 또렷하게
      m = uDark > 0.5 ? m + hue * (0.5 - 0.32 * dot(hue, vec3(0.299, 0.587, 0.114))) * hi : m * (c / hi);
      o = mix(o, clamp(m, 0.0, 1.0), k);
      // 색 손글씨(알파 0.6): 색을 그대로, 어두운 종이에서는 밝게
      o = mix(o, uDark > 0.5 ? mix(c, vec3(1.0), 0.5) : c * uTone, clamp((0.88 - t.a) / 0.24, 0.0, 1.0));
    }
    c = o;
  }
  else c *= uTone;
  return c * (1.0 - uGrain * hash(floor(q * 0.8)));
}
// 책등 쪽 그늘 + 그늘 바로 바깥의 볼록한 빛 + 바깥 가장자리 살짝 어둡게
float pageShade(float x, float W, float gut) {
  float g = 1.0 - (0.20 * exp(-x / (W * 0.03)) + 0.07 * exp(-x / (W * 0.18)))
          + 0.035 * exp(-pow((x - W * 0.09) / (W * 0.04), 2.0));
  return mix(1.0, g, gut) * (1.0 - 0.03 * exp(-(W - x) / (W * 0.02)));
}`;

const VS_CURL = `precision highp float;
attribute vec2 aUV;
uniform float uMirror;
varying vec2 vUV; varying float vD;
${GLSL_PROJECT}
${GLSL_CURL}
void main() {
  vec2 p = aUV * uSize;
  float d = dot(p, uDir);
  vec3 b = bend(d);
  vec3 pos = vec3(p - uDir * d + uDir * b.x, b.y);
  pos.x *= uMirror;
  vUV = aUV; vD = d;
  gl_Position = project(pos);
}`;

const FS_CURL = `precision highp float;
uniform sampler2D uFront; uniform sampler2D uBack;
uniform float uMirror; uniform float uFace; uniform float uFrontST; uniform float uBackST;
uniform float uAlpha; uniform float uGutter; uniform float uLift;
uniform vec2 uSize; uniform vec3 uPaper;
${GLSL_CURL}
${GLSL_TONE}
varying vec2 vUV; varying float vD;
void main() {
  vec2 fuv = vec2(uMirror < 0.0 ? 1.0 - vUV.x : vUV.x, vUV.y);
  vec2 buv = vec2(1.0 - fuv.x, vUV.y);
  // 법선은 픽셀마다 다시 계산 (반지름이 작을 때 줄무늬가 생기지 않도록)
  float thr = vD > uA ? (vD - uA) / uR : 0.0;
  float th = min(thr, uThMax);
  vec3 n = vec3(-uDir * sin(th), cos(th));
  n.x *= uMirror;
  bool front = gl_FrontFacing == (uFace > 0.0);
  vec4 c4;
  if (front) {
    c4 = uFrontST > 0.5 ? vec4(mix(uPaper, texture2D(uFront, buv).rgb, 0.09), 1.0) : texture2D(uFront, fuv);
    if (n.z < 0.0) n = -n;
  } else {
    c4 = uBackST > 0.5 ? vec4(mix(uPaper, texture2D(uBack, fuv).rgb, 0.09), 1.0) : texture2D(uBack, buv);
    n = -n; if (n.z < 0.0) n = -n;
  }
  vec3 c = tone(c4, vUV * uSize);
  float W = uSize.x;
  float x = vUV.x * W;
  c *= pageShade(x, W, uGutter);
  float ex = min((1.0 - vUV.x) * W, min(vUV.y, 1.0 - vUV.y) * uSize.y);
  c *= mix(0.82, 1.0, clamp(ex / 1.3, 0.0, 1.0));
  if (front) {
    // 들린 부분이 같은 종이의 평평한 부분에 드리우는 그림자
    if (vD < uA) c *= 1.0 - 0.26 * uLift * exp(-(uA - vD) / (uR * 1.2 + W * 0.05));
  } else {
    // 말린 안쪽은 빛이 덜 들어 어둡다
    c *= 0.97 * (1.0 - 0.16 * smoothstep(1.3, 3.0, thr) * step(thr, uThMax));
  }
  // 무광 종이: 넓고 약한 반사광. 평평한 종이는 원래 색 그대로 나오도록 정규화
  vec3 L = normalize(vec3(-0.35, -0.55, 1.0));
  float flatD = 0.42 + 0.58 * L.z;
  float diff = (0.42 + 0.58 * max(dot(n, L), 0.0)) / flatD;
  vec3 H = normalize(L + vec3(0.0, 0.0, 1.0));
  float spec = max(pow(max(dot(n, H), 0.0), 10.0) - pow(H.z, 10.0), 0.0) * 0.06;
  vec3 col = clamp(c * diff + spec, 0.0, 1.0);
  gl_FragColor = vec4(col * uAlpha, uAlpha);
}`;

// 넘어가는 종이의 그림자: 같은 말림 모양을 빛 방향으로 바닥(z=0)에 눌러 그린다
const VS_SHADOW = `precision highp float;
attribute vec2 aUV;
uniform float uMirror; uniform vec2 uLight;
varying float vZ;
${GLSL_PROJECT}
${GLSL_CURL}
void main() {
  vec2 p = aUV * uSize;
  float d = dot(p, uDir);
  vec3 b = bend(d);
  vec3 pos = vec3(p - uDir * d + uDir * b.x, b.y);
  pos.x *= uMirror;
  vZ = pos.z;
  pos.xy += uLight * pos.z;
  gl_Position = project(vec3(pos.xy, 0.0));
}`;
const FS_SHADOW = `precision highp float;
uniform float uStrength; uniform vec2 uSize;
varying float vZ;
void main() {
  float a = uStrength * smoothstep(0.0, uSize.x * 0.04, vZ) * exp(-vZ / (uSize.x * 0.6));
  if (a < 0.004) discard;
  gl_FragColor = vec4(0.0, 0.0, 0.0, a);
}`;

const VS_FLAT = `precision highp float;
attribute vec2 aUV;
uniform float uSide;
varying vec2 vUV; varying vec2 vW;
${GLSL_PROJECT}
void main() {
  vec3 pos = vec3(uSide * aUV.x * uSize.x, aUV.y * uSize.y, 0.0);
  vUV = aUV; vW = pos.xy;
  gl_Position = project(pos);
}`;

const FS_FLAT = `precision highp float;
uniform sampler2D uTex;
uniform float uSide; uniform float uGutter; uniform float uTurn; uniform float uMirror;
uniform float uA; uniform float uR; uniform float uDmax;
uniform vec2 uSize; uniform vec2 uDir;
${GLSL_TONE}
varying vec2 vUV; varying vec2 vW;
void main() {
  vec2 tuv = vec2(uSide > 0.0 ? vUV.x : 1.0 - vUV.x, vUV.y);
  vec3 c = tone(texture2D(uTex, tuv), tuv * uSize);
  float W = uSize.x;
  c *= pageShade(vUV.x * W, W, uGutter);
  if (uTurn > 0.5) {
    vec2 lp = vec2(vW.x * uMirror, vW.y);
    float d = dot(lp, uDir);
    // 접힌 선 바로 옆, 종이가 들린 틈의 어두운 그늘
    float curl = clamp((uDmax - uA) / (W * 0.05), 0.0, 1.0);
    if (d > uA) c *= 1.0 - 0.38 * curl * exp(-max(d - uA - uR * 0.6, 0.0) / (uR * 1.2 + W * 0.02));
  }
  gl_FragColor = vec4(c, 1.0);
}`;

function compile(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
  return s;
}
function makeProgram(vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(p));
  const u = {};
  const nu = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0;
  for (let i = 0; i < nu; i++) { const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name); }
  return { p, u, aUV: gl.getAttribLocation(p, 'aUV') };
}

function makeGrid(nx, ny) {
  const v = new Float32Array((nx + 1) * (ny + 1) * 2);
  let k = 0;
  for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) { v[k++] = i / nx; v[k++] = j / ny; }
  const idx = new Uint16Array(nx * ny * 6);
  k = 0;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const a = j * (nx + 1) + i, b = a + 1, c = a + nx + 1, d = c + 1;
    idx[k++] = a; idx[k++] = c; idx[k++] = b; idx[k++] = b; idx[k++] = c; idx[k++] = d;
  }
  const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW);
  const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  return { vb, ib, count: idx.length };
}

const PAPER = [0.992, 0.988, 0.972];
let progCurl, progFlat, progShadow, meshCurl, meshFlat, paperTex, aniso = null, MAX_TEX = 4096;
let glLost = false;
// 텍스처 올리기: WebGL2 에서는 밉맵 + 비등방 필터로 넘길 때 글자가 반짝이지 않게
function uploadTex(t, src) {
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
  if (GL2) {
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 4);
  }
}
function makeTex(src) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (src) uploadTex(t, src);
  return t;
}
function initGL() {
  progCurl = makeProgram(VS_CURL, FS_CURL);
  progFlat = makeProgram(VS_FLAT, FS_FLAT);
  progShadow = makeProgram(VS_SHADOW, FS_SHADOW);
  meshCurl = makeGrid(90, 120);
  meshFlat = makeGrid(1, 1);
  paperTex = makeTex(null);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
    new Uint8Array([PAPER[0] * 255, PAPER[1] * 255, PAPER[2] * 255, 255]));
  aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  MAX_TEX = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096, 4096);
}
initGL();
// 그래픽 장치가 재시작되면(절전 복귀·드라이버 문제) 모든 것을 다시 만든다
canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); glLost = true; });
canvas.addEventListener('webglcontextrestored', () => {
  glLost = false;
  initGL();
  for (const e of cache.values()) { e.tex = null; e.key = ''; e.pending = false; e.bytes = 0; }
  want.clear();
  requestDraw(); prefetch();
});

/* 종이 색 테마. map=0: 색을 곱함, map=1: 밝기를 잉크색↔종이색으로 바꿈(어두운 배경용) */
const THEMES = {
  paper:    { name: '흰 종이', map: 0, tone: [0.988, 0.978, 0.955], ink: [0, 0, 0], grain: 0.02, dark: false },
  sepia:    { name: '세피아', map: 1, tone: [0.957, 0.925, 0.847], ink: [0.357, 0.275, 0.212], grain: 0.025, dark: false },
  night:    { name: '야간', map: 1, tone: [0.141, 0.125, 0.106], ink: [0.839, 0.796, 0.722], grain: 0.0, dark: true },
  contrast: { name: '고대비', map: 1, tone: [0, 0, 0], ink: [1, 0.93, 0.25], grain: 0.0, dark: true },
};
function setTone(P) {
  const t = THEMES[CFG.theme] || THEMES.paper;
  gl.uniform3fv(P.u.uInk, t.ink); gl.uniform3fv(P.u.uTone, t.tone);
  gl.uniform1f(P.u.uMap, t.map); gl.uniform1f(P.u.uGrain, t.grain);
  gl.uniform1f(P.u.uDark, t.dark ? 1 : 0);
}

/* ----------------------------------------------------------------- 상태 */
const S = {
  pdf: null, n: 0, docId: 0, name: '', key: '',
  aspect: 1 / 1.414, aspect0: 1 / 1.414,
  userMode: ['single', 'double'].includes(localStorage.getItem('reader.mode')) ? localStorage.getItem('reader.mode') : null,
  mode: 'double',
  spread: 0,   // 두 쪽 모드: 펼침 번호 (0 = 표지만 오른쪽)
  page: 1,     // 한 쪽 모드: 현재 쪽
  W: 300, H: 424, cx: 0, cy: 0, cw: 0, ch: 0, dpr: 1,
  texKey: '', texW: 0, texH: 0, baseKey: '',
  turn: null,
  bm: new Set(),   // 책갈피
};
// 쪽 확대: k = 배율(1 = 화면에 맞춤), x/y = 화면 이동량(px)
const Z = { k: 1, x: 0, y: 0 };

const pg = (n) => (n >= 1 && n <= S.n ? n : 0);
const L = (s) => pg(2 * s);
const Rp = (s) => pg(2 * s + 1);
const lastSpread = () => Math.floor(S.n / 2);

function view() {
  if (S.mode === 'double') return { left: L(S.spread), right: Rp(S.spread) };
  return { left: 0, right: pg(S.page) };
}
function firstVisible() { const v = view(); return v.left || v.right || 1; }

function canTurn(dir) {
  if (!S.pdf) return false;
  if (S.mode === 'double') return dir > 0 ? (Rp(S.spread) && S.spread < lastSpread()) : S.spread > 0;
  return dir > 0 ? S.page < S.n : S.page > 1;
}
// 넘기는 동안 필요한 페이지 배치
function turnPages(dir) {
  if (S.mode === 'double') {
    const s = S.spread;
    if (dir > 0) return { front: Rp(s), back: L(s + 1), underL: L(s), underR: Rp(s + 1), fST: 0, bST: 0 };
    return { front: L(s), back: Rp(s - 1), underL: L(s - 1), underR: Rp(s), fST: 0, bST: 0 };
  }
  const i = S.page;
  if (dir > 0) return { front: i, back: i, underL: 0, underR: pg(i + 1), fST: 0, bST: 1 };
  return { front: i - 1, back: i - 1, underL: 0, underR: i, fST: 1, bST: 0 };
}

/* 책 좌표 ↔ 화면 좌표 (쪽 확대 포함) */
function bookToScreen(bx, by) {
  const sx = S.cx + bx, sy = S.cy - S.H / 2 + by;
  return [(sx - S.cw / 2) * Z.k + S.cw / 2 + Z.x, (sy - S.ch / 2) * Z.k + S.ch / 2 + Z.y];
}
function screenToBook(sx, sy) {
  const ux = (sx - S.cw / 2 - Z.x) / Z.k + S.cw / 2, uy = (sy - S.ch / 2 - Z.y) / Z.k + S.ch / 2;
  return { x: ux - S.cx, y: uy - (S.cy - S.H / 2) };
}

/* -------------------------------------------------------- 말림 기하 계산 */
function curlGeometry(T) {
  const W = S.W, H = S.H, g = T.g, p = T.p;
  const t = clamp((g.x - p.x) / (2 * g.x));
  // 반지름: 막 들어 올릴 때는 작게, 중간에서 가장 크게, 내려놓을 때 다시 작게
  const R = W * (0.04 * (1 - t) + 0.15 * Math.sin(Math.PI * t) + 0.015);
  // 종이가 일어서는 각도: 처음 약 70° → 중간에 수직을 조금 넘고 → 끝에서 180°(평평)
  const thMax = Math.PI * (0.38 + 0.62 * Math.pow(t, 1.6));
  const vx = g.x - p.x + W * 0.08, vy = g.y - p.y;
  const len = Math.hypot(vx, vy) || 1;
  const Dx = vx / len, Dy = vy / len;
  const dist = Math.hypot(g.x - p.x, g.y - p.y);
  const dg = g.x * Dx + g.y * Dy;
  // 집은 모서리가 손가락 위치에 보이도록 접힌 선 a 를 정한다
  let a;
  const c = Math.cos(thMax), s = Math.sin(thMax), q = dist / R;
  if (q <= thMax - s) {
    // 모서리가 아직 원통 위: φ − sin φ = dist/R
    let phi = Math.cbrt(6 * q);
    for (let i = 0; i < 8; i++) {
      const fp = 1 - Math.cos(phi);
      if (fp < 1e-7) break;
      phi = clamp(phi - (phi - Math.sin(phi) - q) / fp, 0, thMax);
    }
    a = dg - phi * R;
  } else {
    a = ((dg - dist) - R * s - (dg - thMax * R) * c) / (1 - c);
  }
  a = Math.max(a, 0, H * Dy);                     // 책등에서 종이가 찢어지지 않도록
  const dmax = Math.max(0, H * Dy, W * Dx, W * Dx + H * Dy);
  const lift = clamp((dmax - a) / (W * 0.05)) * smooth(1.6, 2.6, thMax);
  return { Dx, Dy, a, R, t, dmax, thMax, lift };
}

/* --------------------------------------------------------------- 텍스처 */
const cache = new Map();   // page -> { tex, key, pending, bytes }
const want = new Set();
let pumping = false;
const rc = document.createElement('canvas');
const TEX_BUDGET = (IS_IOS ? 130 : 200) * 1024 * 1024;   // 그래픽 메모리 한도(대략)

function entry(n) { let e = cache.get(n); if (!e) { e = { tex: null, key: '', pending: false, bytes: 0 }; cache.set(n, e); } return e; }
function texFor(n) {
  if (!n || !S.pdf) return paperTex;
  const e = entry(n);
  if ((e.key !== S.texKey || annStale(n, e)) && !e.pending && S.texKey) { e.pending = true; want.add(n); pump(); }
  return e.tex || paperTex;
}
function prefetch() {
  if (!S.pdf) return;
  const f = firstVisible();
  const [a, b] = Z.k > 1 ? [-1, 2] : [-2, 4];
  for (let d = a; d <= b; d++) texFor(pg(f + d));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (want.size) {
      const f = firstVisible();
      // 이미 멀리 지나간 쪽은 대기열에서 뺀다 (슬라이더를 빨리 끌었을 때)
      const reach = Z.k > 1 ? 2 : 6;
      for (const n of [...want]) if (Math.abs(n - f) > reach) { want.delete(n); const e = cache.get(n); if (e) e.pending = false; }
      // 넘기는 동안에는 지금 넘기는 데 필요한 쪽만 그린다 (넘김이 끊기지 않도록)
      const T = S.turn && S.turn.kind !== 'peek' ? S.turn : null;
      const need = T ? [T.pages.front, T.pages.back, T.pages.underL, T.pages.underR] : null;
      let best = 0, bd = 1e9;
      for (const n of want) {
        if (need && !need.includes(n)) continue;
        const d = Math.abs(n - f - 0.5); if (d < bd) { bd = d; best = n; }
      }
      if (!best) { if (want.size) await sleep(90); continue; }
      want.delete(best);
      await renderPage(best);
      evict();
    }
  } finally { pumping = false; }
}
async function renderPage(num) {
  const doc = S.pdf, id = S.docId, key = S.texKey, tw = S.texW, th = S.texH;
  const e = entry(num);
  try {
    const page = await doc.getPage(num);
    if (id !== S.docId || key !== S.texKey) return;
    rc.width = tw; rc.height = th;
    if (e.base && e.baseKey === key) rc.getContext('2d').drawImage(e.base, 0, 0);
    else {
      await renderInto(page, rc);
      if (id !== S.docId || glLost) return;
      keepBase(num, e, key);
    }
    const ver = annVer(num);
    const baked = new Set(marksOn(num).filter((m) => !erased(m)).map((m) => m.id));
    paintMarks(rc.getContext('2d'), num, tw, th);
    if (!e.tex) e.tex = makeTex(rc); else uploadTex(e.tex, rc);
    e.ver = ver; e.baked = baked;
    e.key = key; e.bytes = tw * th * 4 * (GL2 ? 1.34 : 1);
    requestDraw();
  } catch (err) {
    console.warn('page render failed', num, err);
  } finally {
    e.pending = false;
  }
}
// 필기하는 동안에는 표시 없는 쪽 그림을 남겨 두어, PDF 를 다시 그리지 않고 획만 빠르게 합친다
function freeBase(e) { if (e.base) { e.base.width = 0; e.base = null; } }
function keepBase(num, e, key) {
  const vis = visiblePages();
  for (const [n, x] of cache) if (x.base && (n === num || !isInk(ANN.tool) || !vis.includes(n))) freeBase(x);
  if (!isInk(ANN.tool) || !vis.includes(num) || rc.width * rc.height > (IS_IOS ? 7e6 : 14e6)) return;
  const c = document.createElement('canvas'); c.width = rc.width; c.height = rc.height;
  const cx = c.getContext('2d'); if (!cx) return;
  cx.drawImage(rc, 0, 0); e.base = c; e.baseKey = key;
}
// 페이지를 캔버스 크기에 맞춰(여백은 흰색) 그린다
async function renderInto(page, cv) {
  const tw = cv.width, th = cv.height, n = page.pageNumber;
  await cropCheck(page);
  if (cropped(n)) {
    const f = pageFit(page.getViewport({ scale: 1 }), n), k = Math.min(tw / f.bw, th / f.bh), c = cv.getContext('2d');
    c.fillStyle = '#ffffff'; c.fillRect(0, 0, tw, th);
    await page.render({ canvasContext: c, viewport: page.getViewport({ scale: k }), transform: [1, 0, 0, 1, Math.round(f.ox * k), Math.round(f.oy * k)] }).promise;
    if (cropped(n)) return;          // 그리는 사이 통째로 보일 쪽으로 바뀌었으면 다시
  }
  const vp1 = page.getViewport({ scale: 1 });
  const sc = Math.min(tw / vp1.width, th / vp1.height);
  const vp = page.getViewport({ scale: sc });
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, tw, th);
  const ox = Math.round((tw - vp.width) / 2), oy = Math.round((th - vp.height) / 2);
  await page.render({ canvasContext: ctx, viewport: vp, transform: [1, 0, 0, 1, ox, oy] }).promise;
}
function evict() {
  let total = 0;
  for (const e of cache.values()) total += e.bytes || 0;
  if (total <= TEX_BUDGET && cache.size <= 40) return;
  const f = firstVisible();
  const list = [...cache.entries()].filter(([, e]) => !e.pending).sort((a, b) => Math.abs(b[0] - f) - Math.abs(a[0] - f));
  for (const [n, e] of list) {
    if ((total <= TEX_BUDGET * 0.8 && cache.size <= 30) || Math.abs(n - f) <= 1) break;
    if (e.tex) gl.deleteTexture(e.tex);
    freeBase(e);
    total -= e.bytes || 0;
    cache.delete(n);
  }
}
function clearCache() {
  for (const e of cache.values()) { if (e.tex) gl.deleteTexture(e.tex); freeBase(e); }
  cache.clear(); want.clear();
}

/* ------------------------------------------------------------- 레이아웃 */
let texTimer = 0;
function layout() {
  // 막대가 넘치지 않도록 실제 폭(큰 화면 배율 반영)에 따라 버튼 일부를 숨김
  const ew = window.innerWidth / (CFG.ui || 1);
  document.body.classList.toggle('narrow', ew < 900);
  document.body.classList.toggle('xnarrow', ew < 580);
  const r = stage.getBoundingClientRect();
  S.cw = r.width; S.ch = r.height;
  S.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  canvas.width = Math.round(S.cw * S.dpr);
  canvas.height = Math.round(S.ch * S.dpr);
  ov.width = canvas.width; ov.height = canvas.height;
  inkCv.width = canvas.width; inkCv.height = canvas.height; inkKey = '';

  const auto = S.cw > S.ch * 1.05 && S.cw > 640 ? 'double' : 'single';
  setMode(S.userMode || auto, true);

  const m = isFs() ? 6 : S.cw < 600 ? 10 : 30;   // 전체화면에서는 여백 최소
  // 메모 상자 자리: 책을 열 때·창 크기가 바뀔 때만 정함 (메모를 달았다고 쪽 크기가 바뀌지 않도록)
  const rk = [S.docId, S.cw, S.ch, CFG.notes, CFG.ui].join();
  if (rk !== ANN.reserveKey) { ANN.reserveKey = rk; ANN.reserve = noteReserve(); }
  const ah = S.ch - 2 * m - (RD.on ? ttsReserve() : 0), aw = S.cw - 2 * Math.max(m, ANN.reserve);
  const H = S.mode === 'double' ? Math.min(ah, aw / 2 / S.aspect) : Math.min(ah, aw / S.aspect);
  // 화면 픽셀 경계에 맞춰 두면 멈춰 있을 때 글자가 번지지 않는다
  const snap = (v) => Math.round(v * S.dpr) / S.dpr;
  S.H = snap(Math.max(50, H));
  S.W = snap(S.H * S.aspect);
  S.cx = snap(S.mode === 'double' ? S.cw / 2 : S.cw / 2 - S.W / 2);
  const top = snap(S.ch / 2 - (RD.on ? ttsReserve() / 2 : 0) - S.H / 2);
  S.cy = top + S.H / 2;
  clampPan();

  S.baseKey = Math.round(S.W * S.dpr) + 'x' + Math.round(S.H * S.dpr);
  updateTexKey();
  sheetKey = '';
  placeAnnBar();
  requestDraw();
}
// 페이지 텍스처 해상도 = 화면 크기 × 확대 배율 (바뀌면 잠시 뒤 다시 그림)
function updateTexKey() {
  let tw = Math.round(S.W * S.dpr * Z.k), th = Math.round(S.H * S.dpr * Z.k);
  const f = Math.min(1, MAX_TEX / Math.max(tw, th));
  tw = Math.round(tw * f); th = Math.round(th * f);
  const key = tw + 'x' + th;
  if (key !== S.texKey) {
    clearTimeout(texTimer);
    const apply = () => { S.texW = tw; S.texH = th; S.texKey = key; requestDraw(); prefetch(); };
    if (!S.texKey) apply(); else texTimer = setTimeout(apply, 220);
  }
}

function setMode(mode, fromLayout) {
  if (mode === S.mode) { updateUI(); return; }
  if (S.turn) S.turn = null;
  const f = firstVisible();
  S.mode = mode;
  if (mode === 'double') S.spread = Math.floor(f / 2);
  else S.page = clamp(f, 1, Math.max(1, S.n));
  if (!fromLayout) layout();
  updateUI();
  if (S.pdf) onViewChange();
}

// 종이 아래 깔린 책 더미(옆면)와 그림자 — 값이 바뀔 때만 DOM 을 고친다
let sheetKey = '';
function updateSheets() {
  const v = S.turn ? S.turn.pages : null;
  const left = S.turn ? v.underL : view().left;
  const right = S.turn ? v.underR : view().right;
  const f = firstVisible();
  const cl = Math.max(0, f - 1), cr = Math.max(0, S.n - f - (S.mode === 'double' ? 1 : 0));
  const showL = !!left && !!S.pdf, showR = (!!right || S.mode === 'single') && !!S.pdf;
  const key = [showL, showR, cl, cr, S.mode, S.cx, S.cy, S.W, S.H, Z.k, Z.x, Z.y].join();
  if (key === sheetKey) return;
  sheetKey = key;
  const place = (el, show, bx, count) => {
    el.style.display = show ? 'block' : 'none';
    if (!show) return;
    const [sx, sy] = bookToScreen(bx, 0);
    el.style.left = sx + 'px'; el.style.top = sy + 'px';
    el.style.width = S.W * Z.k + 'px'; el.style.height = S.H * Z.k + 'px';
    el.style.setProperty('--stack', (count ? clamp(count * 0.05, 1.5, 7) : 0) * Z.k + 'px');
  };
  place(sheetL, showL, -S.W, cl);
  place(sheetR, showR, 0, cr);
  const spine = S.mode === 'double' && showL && showR;
  spineEl.style.display = spine ? 'block' : 'none';
  if (spine) {
    const [sx, sy] = bookToScreen(0, 0);
    spineEl.style.left = sx - 14 * Z.k + 'px'; spineEl.style.top = sy - 4 * Z.k + 'px';
    spineEl.style.width = 28 * Z.k + 'px'; spineEl.style.height = (S.H + 10) * Z.k + 'px';
  }
}

/* ------------------------------------------------------------------ 그리기 */
let rafId = 0;
function requestDraw() { if (!rafId) rafId = requestAnimationFrame(frame); }

function commonUniforms(P) {
  gl.uniform2f(P.u.uSize, S.W, S.H);
  gl.uniform3f(P.u.uView, S.cx, S.cy, S.H * 3.2);
  gl.uniform2f(P.u.uCanvas, S.cw, S.ch);
  gl.uniform3f(P.u.uZoom, Z.k, Z.x, Z.y);
}
function bindMesh(P, mesh) {
  gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vb);
  gl.enableVertexAttribArray(P.aUV);
  gl.vertexAttribPointer(P.aUV, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.ib);
}
function curlUniforms(P, T, G) {
  gl.uniform1f(P.u.uMirror, T.dir);
  gl.uniform2f(P.u.uDir, G.Dx, G.Dy);
  gl.uniform1f(P.u.uA, G.a); gl.uniform1f(P.u.uR, G.R); gl.uniform1f(P.u.uThMax, G.thMax);
}
const gutterAmt = () => (S.mode === 'double' ? 1 : 0.45);

function drawFlat(page, side, T, G) {
  if (!page) return;
  const P = progFlat;
  gl.useProgram(P.p); commonUniforms(P); setTone(P); bindMesh(P, meshFlat);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texFor(page));
  gl.uniform1i(P.u.uTex, 0);
  gl.uniform1f(P.u.uSide, side);
  gl.uniform1f(P.u.uGutter, gutterAmt());
  gl.uniform1f(P.u.uTurn, G ? 1 : 0);
  if (G) {
    gl.uniform1f(P.u.uMirror, T.dir);
    gl.uniform2f(P.u.uDir, G.Dx, G.Dy);
    gl.uniform1f(P.u.uA, G.a); gl.uniform1f(P.u.uR, G.R); gl.uniform1f(P.u.uDmax, G.dmax);
  }
  gl.drawElements(gl.TRIANGLES, meshFlat.count, gl.UNSIGNED_SHORT, 0);
}

const FACE = 1;   // 삼각형 감김 방향 → 앞면 판정
function curlAlpha(T, G) {
  if (S.mode !== 'single') return 1;
  return T.dir > 0 ? 1 - smooth(0.55, 1.0, G.t) : smooth(0.0, 0.45, G.t);
}
// 들린 종이가 아래 페이지와 책상에 드리우는 그림자 (높이 들릴수록 넓고 옅게)
function drawShadow(T, G, alpha) {
  const P = progShadow;
  gl.useProgram(P.p); commonUniforms(P); bindMesh(P, meshCurl); curlUniforms(P, T, G);
  gl.uniform2f(P.u.uLight, 0.16, 0.26);
  gl.uniform1f(P.u.uStrength, 0.34 * alpha);
  gl.clearStencil(0); gl.clear(gl.STENCIL_BUFFER_BIT);
  gl.enable(gl.STENCIL_TEST);
  gl.stencilFunc(gl.EQUAL, 0, 0xff);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);   // 겹친 부분을 두 번 칠하지 않도록
  gl.drawElements(gl.TRIANGLES, meshCurl.count, gl.UNSIGNED_SHORT, 0);
  gl.disable(gl.STENCIL_TEST);
}
function drawCurl(T, G, alpha) {
  const P = progCurl, pages = T.pages;
  gl.useProgram(P.p); commonUniforms(P); setTone(P); bindMesh(P, meshCurl); curlUniforms(P, T, G);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texFor(pages.front));
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texFor(pages.back));
  gl.uniform1i(P.u.uFront, 0); gl.uniform1i(P.u.uBack, 1);
  gl.uniform1f(P.u.uFace, FACE * T.dir);
  gl.uniform1f(P.u.uFrontST, pages.fST); gl.uniform1f(P.u.uBackST, pages.bST);
  gl.uniform1f(P.u.uAlpha, alpha);
  gl.uniform1f(P.u.uLift, G.lift);
  gl.uniform1f(P.u.uGutter, gutterAmt());
  gl.uniform3f(P.u.uPaper, PAPER[0], PAPER[1], PAPER[2]);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
  if (alpha < 1) {
    // 반투명일 때: 먼저 깊이만 기록해서 종이 자신의 가려진 면이 비치지 않게
    gl.colorMask(false, false, false, false);
    gl.drawElements(gl.TRIANGLES, meshCurl.count, gl.UNSIGNED_SHORT, 0);
    gl.colorMask(true, true, true, true);
  }
  gl.drawElements(gl.TRIANGLES, meshCurl.count, gl.UNSIGNED_SHORT, 0);
  gl.disable(gl.DEPTH_TEST);
}
function smooth(a, b, x) { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); }

function draw() {
  if (glLost) return;
  gl.viewport(0, 0, canvas.width, canvas.height);
  gl.clearColor(0, 0, 0, 0);
  gl.clearDepth(1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.disable(gl.DEPTH_TEST);
  if (S.pdf) {
    const T = S.turn;
    if (T) {
      const G = curlGeometry(T);
      const alpha = curlAlpha(T, G);
      drawFlat(T.pages.underL, -1, T, G);
      drawFlat(T.pages.underR, 1, T, G);
      if (alpha > 0.002) { drawShadow(T, G, alpha); drawCurl(T, G, alpha); }
    } else {
      const v = view();
      drawFlat(v.left, -1, null, null);
      drawFlat(v.right, 1, null, null);
    }
  }
  updateSheets();
  drawOverlay();
  drawInk();
  drawLens();
  updateNotes();
  if (ANN.edit) placePop();
}

/* -------------------------------------------------------------- 애니메이션 */
const easeOutCubic = (x) => 1 - Math.pow(1 - x, 3);
const easeInOut = (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

function frame(now) {
  rafId = 0;
  let again = stepGlide(now);
  const T = S.turn;
  if (T) {
    if (T.kind === 'anim') {
      const e = clamp((now - T.t0) / T.dur);
      T.p = T.path(T.ease(e));
      if (e >= 1) finishTurn(T); else again = true;
    } else if (T.kind === 'peek') {
      // 프레임 속도와 무관하게 같은 빠르기로 따라감
      const dt = T.lastT ? Math.min(100, now - T.lastT) : 16;
      T.lastT = now;
      const k = 1 - Math.exp(-dt / 60);
      T.p.x += (T.target.x - T.p.x) * k;
      T.p.y += (T.target.y - T.p.y) * k;
      const close = Math.hypot(T.target.x - T.p.x, T.target.y - T.p.y) < 0.4;
      if (close && T.leaving) S.turn = null;
      else if (!close) again = true;
    }
  }
  draw();
  if (again) requestDraw();
}

function finishTurn(T) {
  if (S.turn !== T) return;
  S.turn = null;
  if (T.commit) {
    if (S.mode === 'double') S.spread += T.dir; else S.page += T.dir;
    stopGlide();
    if (Z.k > 1) { Z.y = 1e6; clampPan(); }     // 확대 중이면 새 쪽의 맨 위부터
  }
  updateUI();
  prefetch();
  requestDraw();
  if (T.commit) onViewChange();
}
function finishNow() {
  const T = S.turn;
  if (T && T.kind === 'anim') finishTurn(T);
  else if (T && T.kind === 'peek') S.turn = null;
}

function newTurn(dir, kind, gy) {
  const g = { x: S.W, y: gy };
  ANN.at = 0;        // 방금 쓴 것도 종이와 함께 넘어가도록 바로 합침
  return { dir, kind, pages: turnPages(dir), g, p: { x: g.x, y: g.y } };
}

// 버튼·키·탭으로 자동 넘김: 모서리를 집어 호를 그리며 넘기는 손동작을 흉내
function autoFlip(dir, y) {
  if (S.turn && S.turn.kind === 'drag') return;
  let p0 = null, g = null;
  if (S.turn && S.turn.kind === 'peek' && S.turn.dir === dir) { p0 = { ...S.turn.p }; g = S.turn.g; }
  finishNow();
  if (!canTurn(dir)) { edgeNotice(dir); return; }
  const H = S.H, W = S.W;
  const gy = g ? g.y : clamp(y == null ? H * 0.84 : y, H * 0.04, H * 0.96);
  const T = newTurn(dir, 'anim', gy);
  T.commit = true;
  if (CFG.reduceMotion) { S.turn = T; finishTurn(T); return; }
  if (p0) T.p = p0;
  const s = { ...T.p };
  const lift = (gy > H / 2 ? 1 : -1) * H * 0.13;
  T.t0 = performance.now();
  T.dur = 760;
  T.ease = easeInOut;
  T.path = (k) => ({ x: s.x + (-W - s.x) * k, y: s.y + (gy - s.y) * k - lift * Math.sin(Math.PI * k) });
  S.turn = T;
  requestDraw();
}
let edgeAt = 0;
function edgeNotice(dir) {
  if (!S.pdf || performance.now() - edgeAt < 1500) return;
  edgeAt = performance.now();
  toast(dir > 0 ? '마지막 쪽입니다.' : '첫 쪽입니다.', 1600);
}

function releaseTo(T, commit, vx) {
  const W = S.W;
  const s = { ...T.p };
  const target = commit ? { x: -W, y: T.g.y } : { x: T.g.x, y: T.g.y };
  const G = curlGeometry(T);
  const remain = commit ? 1 - G.t : G.t;
  T.kind = 'anim';
  T.commit = commit;
  T.t0 = performance.now();
  const speed = Math.abs(vx || 0);
  T.dur = CFG.reduceMotion ? 90 : clamp(180 + 520 * remain - speed * 120, 140, 700);
  T.ease = easeOutCubic;
  // 놓은 뒤에도 손으로 넘길 때처럼 살짝 위로 호를 그림
  const lift = commit ? (T.g.y > S.H / 2 ? 1 : -1) * S.H * 0.06 * remain : 0;
  T.path = (k) => ({ x: s.x + (target.x - s.x) * k, y: s.y + (target.y - s.y) * k - lift * Math.sin(Math.PI * k) });
  requestDraw();
}

/* ------------------------------------------------------------ 입력 처리 */
let ptr = null;
const touches = new Map();   // 두 손가락 확대용
let pinch = null;

function stageXY(e) { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
function toBook(e) { const [x, y] = stageXY(e); return screenToBook(x, y); }
// 누른 위치에서 넘길 방향 판단
function zoneDir(b) {
  const W = S.W, H = S.H;
  if (b.y < -H * 0.04 || b.y > H * 1.04) return 0;
  if (S.mode === 'double') {
    if (b.x > W * 0.3 && b.x < W * 1.08) return 1;
    if (b.x < -W * 0.3 && b.x > -W * 1.08) return -1;
    return 0;
  }
  if (b.x < -W * 0.05 || b.x > W * 1.08) return 0;
  return b.x > W * 0.5 ? 1 : -1;
}
const dragGain = () => (S.mode === 'single' ? 2 : 1);
const isTouch = (e) => e.pointerType !== 'mouse';
const isPen = (e) => e.pointerType === 'pen';
const isFinger = (e) => e.pointerType === 'touch';
/* 손바닥 무시: 펜으로 칠하는 동안과 뗀 직후에 닿은 손가락은 palms 에 넣어 두고 모른 척한다.
 * 펜보다 먼저 닿아 있던 손(손바닥)은 펜이 닿는 순간 하던 일을 취소한다. */
const palms = new Set();
let penId = null, penAt = -1e9;
const penBusy = () => !!ANN.tool && (penId !== null || performance.now() - penAt < 400);
function cancelPress() {
  if (ptr) {
    clearTimeout(ptr.lpTimer);
    if (ptr.turn && S.turn === ptr.turn) S.turn = null;
    ptr = null;
  }
  if (lens.holding) { lens.holding = false; lens.show = lens.latched; }
  dropDrag();
  canvas.classList.remove('grabbing', 'panning');
}
function penDown(e) {
  penId = e.pointerId;
  if (touches.size) {
    for (const id of touches.keys()) palms.add(id);
    touches.clear(); pinch = null;
    cancelPress(); requestDraw();
  }
  if (ANN.tool && CFG.penOnly === null) {
    CFG.penOnly = true; saveCfg(); syncSettings();
    toast('이제 펜으로 쓰거나 칠하고, 손가락으로는 넘기거나 확대합니다 (설정에서 바꿀 수 있습니다)', 6000);
  }
}
for (const ev of ['pointerup', 'pointercancel']) window.addEventListener(ev, (e) => {
  if (e.pointerId === penId) { penId = null; penAt = performance.now(); }
}, true);
window.addEventListener('blur', () => { penId = null; });
const dblMs = () => (CFG.slowClick ? 750 : 500);

canvas.addEventListener('pointerdown', (e) => {
  if (!S.pdf) return;
  if (isFinger(e) && penBusy()) { palms.add(e.pointerId); return; }
  closePopups();
  if (document.activeElement === pageInput) pageInput.blur();
  if (isPen(e)) penDown(e);
  // 마우스 오른쪽 버튼 = 돋보기
  if (!isTouch(e) && e.button === 2) { lensRightDown(e); return; }
  if (e.button > 0 && !(e.button === 5 && isInk(ANN.tool))) return;   // 5 = 펜 뒤쪽 지우개
  if (glide && glide.kind === 'pan') stopGlide();   // 잡으면 그 자리에 멈춤
  if (isFinger(e)) {
    touches.set(e.pointerId, stageXY(e));
    if (touches.size === 2) { startPinch(); return; }
    if (touches.size > 2) return;
  }
  // 손가락으로 돋보기를 고정해 둔 동안에는 손가락이 돋보기를 움직임
  if (isTouch(e) && lens.latched) { lensPointer(e, 'down'); return; }
  const nav = !!ANN.tool && isFinger(e) && !!CFG.penOnly;   // 도구를 켰어도 손가락은 넘기기·이동
  if (ANN.edit && (!ANN.tool || nav)) { closePop(); return; }   // 메모 창 바깥을 누르면 닫기만
  if (ANN.tool && !nav) { annDown(e); return; }
  const b = toBook(e);
  const dir = zoneDir(b);
  try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* 합성 이벤트 등 */ }
  ptr = { id: e.pointerId, dir, nav, touch: isTouch(e), start: b, sxy: stageXY(e), last: e, t0: performance.now(), moved: false, hist: [{ x: b.x, y: b.y, t: e.timeStamp }], turn: null };
  if (ptr.touch && !nav) {
    // 움직이지 않고 0.45초 길게 누르면 돋보기
    const P = ptr;
    P.lpTimer = setTimeout(() => {
      if (ptr !== P || P.moved) return;
      if (P.turn && S.turn === P.turn) S.turn = null;
      ptr = null;
      lens.holding = true; lens.pid = P.id;
      lensPointer(P.last, 'move');
      requestDraw();
    }, 450);
  }
  // 확대 중에는 끌기 = 화면 이동
  if (Z.k > 1.001) { ptr.pan = { x: Z.x, y: Z.y }; canvas.classList.add('panning'); return; }
  if (!dir && !isTouch(e)) { ptr.blocked = true; return; }
  const peek = dir && S.turn && S.turn.kind === 'peek' && S.turn.dir === dir ? S.turn : null;
  if (S.turn && !peek) finishNow();
  if (!dir || !canTurn(dir)) { ptr.blocked = true; return; }
  let T;
  if (peek) { T = peek; T.kind = 'drag'; }
  else T = newTurn(dir, 'drag', clamp(b.y, 0, S.H));
  T.p0 = { ...T.p };
  ptr.turn = T;
  S.turn = T;
  canvas.classList.add('grabbing');
  requestDraw();
});

canvas.addEventListener('pointermove', (e) => {
  if (palms.has(e.pointerId)) return;
  if (pinch && touches.has(e.pointerId)) { touches.set(e.pointerId, stageXY(e)); movePinch(); return; }
  if (touches.has(e.pointerId)) touches.set(e.pointerId, stageXY(e));
  if (ANN.drag && ANN.drag.id === e.pointerId) { annMove(e); return; }
  if (lensActive() && !ptr) { lensPointer(e, 'move'); return; }
  const b = toBook(e);
  if (ptr && ptr.id === e.pointerId) {
    ptr.last = e;
    ptr.hist.push({ x: b.x, y: b.y, t: e.timeStamp });
    if (ptr.hist.length > 8) ptr.hist.shift();
    const [sx, sy] = stageXY(e);
    if (Math.hypot(sx - ptr.sxy[0], sy - ptr.sxy[1]) > (ptr.touch ? 14 : 6)) ptr.moved = true;
    if (ptr.pan) {
      Z.x = ptr.pan.x + sx - ptr.sxy[0]; Z.y = ptr.pan.y + sy - ptr.sxy[1];
      clampPan(); requestDraw();
      return;
    }
    const T = ptr.turn;
    if (T && S.turn === T) {
      const m = T.dir, k = dragGain();
      const dx = (b.x - ptr.start.x) * m * k, dy = b.y - ptr.start.y;
      T.p = { x: Math.min(T.g.x, T.p0.x + dx), y: clamp(T.p0.y + dy, -S.H * 0.4, S.H * 1.4) };
      requestDraw();
    }
    return;
  }
  if (e.pointerType === 'mouse' && S.pdf && e.buttons === 0) hover(b);
});

function endPointer(e, cancelled) {
  if (!ptr || ptr.id !== e.pointerId) return;
  const P = ptr; ptr = null;
  clearTimeout(P.lpTimer);
  canvas.classList.remove('grabbing', 'panning');
  const T = P.turn;
  const tap = !P.moved && performance.now() - P.t0 < 450;
  if (tap && !cancelled) {
    if (T && S.turn === T) S.turn = null;
    const link = !ANN.tool && linkHit(P.start, P.touch ? 7 : 2);
    if (link) { followLink(link); requestDraw(); return; }
    const hit = annHit(P.start);                  // 칠한 곳을 누르면 넘기지 않고 메모 창
    if (hit) { openPop(hit.id); requestDraw(); return; }
    // 전체화면에서 페이지 가운데를 톡 = 메뉴 보이기/숨기기 (터치)
    const center = S.mode === 'double' ? Math.abs(P.start.x) < S.W * 0.3 : Math.abs(P.start.x - S.W / 2) < S.W * 0.17;
    if (P.touch && isFs() && center) { if (document.body.classList.contains('bars')) hideBars(); else showBars(4000); }
    else if (P.dir && !P.nav) autoFlip(P.dir, clamp(P.start.y, 0, S.H));
    requestDraw();
    return;
  }
  if (P.pan) return;
  if (!T || S.turn !== T) return;
  // 손을 놓을 때의 속도(로컬 x, px/ms; 음수 = 넘기는 방향)
  let vx = 0;
  const h = P.hist, last = h[h.length - 1];
  for (let i = h.length - 2; i >= 0; i--) {
    if (last.t - h[i].t > 30 || i === 0) { const dt = Math.max(1, last.t - h[i].t); vx = (last.x - h[i].x) * T.dir * dragGain() / dt; break; }
  }
  const G = curlGeometry(T);
  let commit = G.t > 0.5;
  if (Math.abs(vx) > 0.45 && G.t > 0.02) commit = vx < 0;
  if (cancelled) commit = false;
  releaseTo(T, commit, vx);
}
function pointerEnd(e, cancelled) {
  if (palms.delete(e.pointerId)) return;
  touches.delete(e.pointerId);
  if (pinch) { if (touches.size < 2) pinch = null; return; }
  if (ANN.drag && ANN.drag.id === e.pointerId && e.button !== 2) { annUp(e, cancelled); return; }
  if (!isTouch(e) && e.button === 2) { lensRightUp(e); return; }
  if (ptr && ptr.id === e.pointerId) { endPointer(e, cancelled); return; }
  if (lensActive()) lensPointer(e, 'up');
}
canvas.addEventListener('pointerup', (e) => pointerEnd(e, false));
canvas.addEventListener('pointercancel', (e) => pointerEnd(e, true));
canvas.addEventListener('pointerleave', (e) => {
  if (e.pointerType !== 'mouse') return;
  if (lensActive()) {
    // 조절 버튼으로 갈 때는 돋보기를 그대로 둠
    if (e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('#lensCtl')) return;
    lens.show = false; drawLens(); return;
  }
  if (!ptr) hover(null);
});
// 왼쪽 버튼을 누른 채 오른쪽 버튼을 누르는 경우(버튼 변화는 pointermove로만 옴)
canvas.addEventListener('pointermove', (e) => {
  if (isTouch(e)) return;
  const right = (e.buttons & 2) !== 0;
  if (right && !lens.rightDown && e.button === 2) lensRightDown(e);
  else if (!right && lens.rightDown && e.button === 2) lensRightUp(e);
});
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
// 아이패드: 길게 눌렀을 때의 글자 선택 돋보기와 화면 전체 확대를 막음
canvas.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
document.addEventListener('gesturestart', (e) => e.preventDefault());

// 두 손가락: 벌리면 쪽 확대, 함께 움직이면 화면 이동
function startPinch() {
  stopGlide();
  cancelPress();
  const [a, b] = [...touches.values()];
  if (lens.latched) { pinch = { lens: lens.scale, d0: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1 }; return; }   // 돋보기가 켜져 있으면 돋보기 글자 크기
  pinch = { d0: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, k0: Z.k, m0: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], z0: { x: Z.x, y: Z.y } };
  requestDraw();
}
function movePinch() {
  const [a, b] = [...touches.values()];
  const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
  if (pinch.lens) { setLensScale(pinch.lens * d / pinch.d0); return; }
  const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  Z.x = pinch.z0.x + m[0] - pinch.m0[0]; Z.y = pinch.z0.y + m[1] - pinch.m0[1];
  setZoom(pinch.k0 * d / pinch.d0, m[0], m[1], true);
}

// 마우스를 바깥 모서리에 가져가면 종이 모서리가 살짝 들림
function hover(b) {
  const W = S.W, H = S.H;
  let found = null;
  if (b && !ANN.tool && !CFG.reduceMotion && Z.k <= 1.001) {
    const dirs = S.mode === 'double' ? [1, -1] : [1];
    for (const dir of dirs) {
      if (!canTurn(dir)) continue;
      const lx = b.x * dir;
      for (const cy of [0, H]) {
        const d = Math.hypot(W - lx, cy - b.y);
        if (d < W * 0.16 && lx <= W * 1.04) found = { dir, cy, lx, ly: b.y, d };
      }
    }
  }
  canvas.classList.toggle('grab', !!(b && Z.k <= 1.001 && zoneDir(b) && canTurn(zoneDir(b))));
  canvas.classList.toggle('pan', Z.k > 1.001);
  canvas.classList.toggle('onmark', !!(b && !ANN.tool && (annHit(b) || linkHit(b))));
  const T = S.turn;
  if (found) {
    if (T && T.kind !== 'peek') return;
    let P = T;
    if (!P || P.dir !== found.dir || P.g.y !== found.cy) { P = newTurn(found.dir, 'peek', found.cy); S.turn = P; }
    const amt = W * (0.09 + 0.07 * (1 - found.d / (W * 0.16)));
    const sy = found.cy === 0 ? 1 : -1;
    P.target = { x: W - amt, y: found.cy + sy * amt * 0.55 };
    P.leaving = false;
    requestDraw();
  } else if (T && T.kind === 'peek' && !T.leaving) {
    T.target = { x: T.g.x, y: T.g.y };
    T.leaving = true;
    requestDraw();
  }
}

// 휠: 돋보기가 켜져 있으면 언제나 글자 크기 · 확대 중이면 화면 이동 · 그 밖에는 한 번 굴림에 한 쪽
let wheelLast = 0, wheelUsed = false, wheelLock = 0, wheelLinesLock = 0;
stage.addEventListener('wheel', (e) => {
  if (!S.pdf) return;
  if (e.target.closest && e.target.closest('#side, #settings, #help, #empty, #findCtl, #tts, #lensCtl, #zoomCtl, #annCtl, #annPop')) return;
  e.preventDefault();
  const now = performance.now();
  const d = e.deltaY || e.deltaX;
  const px = e.deltaMode === 1 ? d * 33 : e.deltaMode === 2 ? d * 400 : d;
  if (e.ctrlKey) {   // Ctrl+휠 · 터치패드 두 손가락 벌리기
    const [sx, sy] = stageXY(e);
    zoomTo(zoomGoal() * clamp(Math.pow(1.0025, -px), 0.7, 1.4), sx, sy);
    return;
  }
  if (lensActive()) {
    if (Math.abs(d) < 2) return;
    if (e.shiftKey) { if (now > wheelLinesLock) { wheelLinesLock = now + 160; setLensLines(lens.lines + (d > 0 ? 1 : -1)); } }
    else setLensScale(lens.scale * clamp(Math.pow(1.0014, -px), 0.6, 1.6));
    return;
  }
  if (Z.k > 1.001) {
    const k = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
    if (e.shiftKey && !e.deltaX) panBy(-e.deltaY * k, 0); else panBy(-e.deltaX * k, -e.deltaY * k);
    return;
  }
  // 터치패드는 한 번 쓸 때 관성으로 이벤트가 길게 이어짐 → 잠잠해질 때까지 한 쪽만
  const quiet = now - wheelLast > 260;
  wheelLast = now;
  if (quiet) wheelUsed = false;
  if (Math.abs(d) < 4) return;
  const notch = e.deltaMode !== 0 || Math.abs(d) >= 100;   // 마우스 휠 한 칸
  if (wheelUsed && !(notch && now > wheelLock)) return;
  wheelUsed = true; wheelLock = now + 320;
  go(d > 0 ? 1 : -1);
}, { passive: false });

window.addEventListener('keydown', (e) => {
  const t = e.target, tag = t && t.tagName;
  const k = e.key;
  if (e.isComposing) return;                       // 한글 조합 중
  if (k === 'Escape' && escape()) { e.preventDefault(); return; }
  if (k === 'Escape' && softFs) { e.preventDefault(); toggleFs(); return; }
  if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'f' && S.pdf && $('#help').hidden) { e.preventDefault(); openFind(); return; }
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;   // 입력칸·슬라이더·목록은 자기 키를 씀
  if ((tag === 'BUTTON' || tag === 'SUMMARY') && (k === ' ' || k === 'Enter')) return;
  if (!$('#help').hidden) return;
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && k.toLowerCase() === 'o') { e.preventDefault(); openDialog(); return; }
  if (k === '?' || k === 'F1') { e.preventDefault(); showHelp(true); return; }
  if (!S.pdf) return;
  if (k === 'F3') { e.preventDefault(); if (FIND.q) findStep(e.shiftKey ? -1 : 1); else openFind(); return; }
  if (!$('#empty').hidden) return;                 // 책장이 열려 있으면 쪽 넘김 키를 쓰지 않음
  if (ctrl && (k === '=' || k === '+')) { e.preventDefault(); zoomStep(1); return; }
  if (ctrl && k === '-') { e.preventDefault(); zoomStep(-1); return; }
  if (ctrl && k === '0') { e.preventDefault(); zoomTo(1); return; }
  if (ctrl && (k === 'z' || k === 'Z')) { e.preventDefault(); annUndo(e.shiftKey); return; }
  if (ctrl && (k === 'y' || k === 'Y')) { e.preventDefault(); annUndo(true); return; }
  if (ctrl && k.toLowerCase() === 'c' && !String(getSelection())) { e.preventDefault(); setTool('cp'); return; }
  if (ctrl || e.altKey) return;
  if (k === 'Delete' && ANN.edit) { e.preventDefault(); $('#annDel').click(); return; }
  if (k === 'ArrowDown' || k === 'ArrowUp') {
    e.preventDefault();
    const dir = k === 'ArrowDown' ? 1 : -1;
    if (lens.latched) lensMoveLine(dir);
    else if (Z.k > 1.001) panBy(0, -dir * S.ch * 0.18);
    else go(dir);
  }
  else if (k === 'ArrowRight' || k === 'PageDown') { e.preventDefault(); go(1); }
  else if (k === 'ArrowLeft' || k === 'PageUp') { e.preventDefault(); go(-1); }
  else if (k === ' ') { e.preventDefault(); if (RD.on) toggleReading(); else go(e.shiftKey ? -1 : 1); }
  else if (k === 'Home') { e.preventDefault(); jump(1); }
  else if (k === 'End') { e.preventDefault(); jump(S.n); }
  else if (k === 'f' || k === 'F') toggleFs();
  else if (k === 'z' || k === 'Z') setLens(!lens.latched);
  else if (k === 'r' || k === 'R') toggleReading();
  else if (k === 'b' || k === 'B') toggleBookmark();
  else if (k === 't' || k === 'T') toggleSide();
  else if (k === 'h' || k === 'H') setTool(ANN.tool ? null : 'hl');
  else if (k === 'p' || k === 'P') setTool(ANN.tool === 'pen' ? null : 'pen');
  else if (k === 'e' || k === 'E') setTool(ANN.tool === 'er' ? 'pen' : 'er');
  else if (k === 'm' || k === 'M') setTool(ANN.tool === 'memo' ? null : 'memo');
  else if (k === 'c' || k === 'C') setTool(ANN.tool === 'cp' ? null : 'cp');
  else if (k === 'w' || k === 'W') setCrop(!CROP);
  else if (k === ',') sentenceStep(-1);
  else if (k === '.') sentenceStep(1);
  else if (k === '+' || k === '=') { if (lensActive()) setLensScale(lens.scale * 1.15); else zoomStep(1); }
  else if (k === '-') { if (lensActive()) setLensScale(lens.scale / 1.15); else zoomStep(-1); }
  else if (k === ']') { if (lensActive()) setLensLines(lens.lines + 1); }
  else if (k === '[') { if (lensActive()) setLensLines(lens.lines - 1); }
});
// Esc: 열린 것부터 하나씩 닫음
function escape() {
  if (!$('#help').hidden) { showHelp(false); return true; }
  if (!$('#settings').hidden) { showSettings(false); return true; }
  if (S.pdf && !$('#empty').hidden) { showShelf(false); return true; }
  if (ANN.edit) { closePop(); return true; }
  if (!$('#side').hidden) { toggleSide(false); return true; }
  if (document.activeElement === pageInput) return false;
  if (FIND.i >= 0) { findIn.value = ''; findReset(); return true; }
  if (ANN.tool) { setTool(null); return true; }
  if (lensActive()) { setLens(false); return true; }
  if (zoomGoal() > 1.001) { zoomTo(1); return true; }
  if (RD.on) { stopReading(); return true; }
  return false;
}

function go(dir) { autoFlip(dir); }
function jump(n) {
  if (!S.pdf) return;
  finishNow(); S.turn = null;
  n = clamp(Math.round(n) || 1, 1, S.n);
  const before = firstVisible();
  if (S.mode === 'double') S.spread = Math.floor(n / 2); else S.page = n;
  stopGlide();
  if (Z.k > 1) { Z.y = 1e6; clampPan(); }
  updateUI(); prefetch(); requestDraw();
  if (firstVisible() !== before) onViewChange();
}

/* ------------------------------------------------------------- 쪽 확대 */
const ZOOMS = [1, 1.5, 2, 3, 4];
function clampPan() {
  if (Z.k <= 1.001) { Z.k = 1; Z.x = 0; Z.y = 0; return; }
  const x0 = S.mode === 'double' ? S.cx - S.W : S.cx, x1 = S.cx + S.W;
  const y0 = S.cy - S.H / 2, y1 = y0 + S.H, m = 14;
  const ax = (x0 - S.cw / 2) * Z.k + S.cw / 2, bx = (x1 - S.cw / 2) * Z.k + S.cw / 2;
  const ay = (y0 - S.ch / 2) * Z.k + S.ch / 2, by = (y1 - S.ch / 2) * Z.k + S.ch / 2;
  Z.x = bx - ax <= S.cw - 2 * m ? S.cw / 2 - (ax + bx) / 2 : clamp(Z.x, S.cw - m - bx, m - ax);
  Z.y = by - ay <= S.ch - 2 * m ? S.ch / 2 - (ay + by) / 2 : clamp(Z.y, S.ch - m - by, m - ay);
}
/* 부드러운 확대·이동: 목표까지 매 화면마다 남은 거리의 일정 비율만큼 다가간다(프레임 속도와 무관).
 * 움직이는 도중 휠을 더 굴리면 목표만 바뀌므로 끊기지 않고 이어진다. */
let glide = null;
const ease = (dt, tau) => 1 - Math.exp(-dt / tau);
function stopGlide() { glide = null; }
function panBy(dx, dy) {
  const from = { x: Z.x, y: Z.y }, at = glide && glide.kind === 'pan' ? glide : from;
  Z.x = at.x + dx; Z.y = at.y + dy; clampPan();
  if (!CFG.reduceMotion) {
    glide = { kind: 'pan', x: Z.x, y: Z.y, t: glide && glide.kind === 'pan' ? glide.t : 0 };
    Z.x = from.x; Z.y = from.y;
  } else stopGlide();
  requestDraw();
}
function zoomTo(k, sx = S.cw / 2, sy = S.ch / 2) {
  if (!S.pdf) return;
  k = clamp(k, 1, 4); if (Math.abs(k - 1) < 0.04) k = 1;
  if (CFG.reduceMotion) { stopGlide(); setZoom(k, sx, sy); return; }
  const on = glide && glide.kind === 'zoom';
  glide = { kind: 'zoom', k: on ? glide.k : Z.k, to: k, sx, sy, t: on ? glide.t : 0 };
  requestDraw();
}
const zoomGoal = () => (glide && glide.kind === 'zoom' ? glide.to : Z.k);
function stepGlide(now) {
  const g = glide; if (!g) return false;
  const dt = g.t ? Math.min(60, now - g.t) : 16; g.t = now;
  if (g.kind === 'pan') {
    const f = ease(dt, 75);
    Z.x += (g.x - Z.x) * f; Z.y += (g.y - Z.y) * f;
    if (Math.hypot(g.x - Z.x, g.y - Z.y) < 0.3) { Z.x = g.x; Z.y = g.y; glide = null; }
  } else {
    g.k *= Math.pow(g.to / g.k, ease(dt, 80));
    const end = Math.abs(g.to / g.k - 1) < 0.002;
    if (end) glide = null;
    setZoom(end ? g.to : g.k, g.sx, g.sy);
  }
  return !!glide;
}
function setZoom(k, sx = S.cw / 2, sy = S.ch / 2, keepPan) {
  if (!S.pdf) return;
  k = clamp(k, 1, 4);
  if (Math.abs(k - 1) < 0.04) k = 1;
  finishNow(); if (S.turn) S.turn = null;
  const b = screenToBook(sx, sy);
  Z.k = k;
  if (k === 1) { Z.x = 0; Z.y = 0; }
  else { const [nx, ny] = bookToScreen(b.x, b.y); Z.x += sx - nx; Z.y += sy - ny; }
  clampPan();
  updateTexKey();
  updateZoomUi();
  hover(null);
  requestDraw();
}
function zoomStep(dir) {
  const cur = zoomGoal();
  const next = dir > 0 ? ZOOMS.find((z) => z > cur + 0.01) : [...ZOOMS].reverse().find((z) => z < cur - 0.01);
  zoomTo(next == null ? cur : next);
}
function updateZoomUi() {
  const on = Z.k > 1.001;
  $('#zoomCtl').hidden = !on;
  $('#zoomPct').textContent = Math.round(Z.k * 100) + '%';
  setPressed($('#zoomBtn'), on);
  canvas.classList.toggle('pan', on);
}
$('#zoomCtl').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.z === '+') zoomStep(1); else if (b.dataset.z === '-') zoomStep(-1); else zoomTo(1);
});
$('#zoomBtn').addEventListener('click', () => zoomTo(zoomGoal() > 1.001 ? 1 : 2));

/* ------------------------------------------------------------------- UI */
const pageInput = $('#pageInput'), scrub = $('#scrub');
function setPressed(el, on) { el.classList.toggle('on', !!on); el.setAttribute('aria-pressed', on ? 'true' : 'false'); }
function viewLabel() {
  const v = view();
  return v.left && v.right ? `${v.left}-${v.right}` : String(v.left || v.right || '');
}
let liveTimer = 0;
function updateUI() {
  setPressed($('#mode1'), S.mode === 'single');
  setPressed($('#mode2'), S.mode === 'double');
  $('#pageTotal').textContent = '/ ' + S.n;
  if (document.activeElement !== pageInput) pageInput.value = S.pdf ? viewLabel() : '';
  scrub.max = Math.max(1, S.n); scrub.value = firstVisible();
  scrub.style.setProperty('--p', (S.n > 1 ? (firstVisible() - 1) / (S.n - 1) * 100 : 0) + '%');
  $('#prev').disabled = !canTurn(-1);
  $('#next').disabled = !canTurn(1);
  updateRibbon();
  for (const b of document.querySelectorAll('#modeRow button')) b.classList.toggle('on', (S.userMode || 'auto') === b.dataset.mode);
  if (S.pdf) {
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => { $('#live').textContent = `${viewLabel()}쪽 / 전체 ${S.n}쪽`; }, 400);
  }
}
pageInput.addEventListener('focus', () => pageInput.select());
pageInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { const n = parseInt(pageInput.value, 10); pageInput.blur(); if (n) jump(n); else updateUI(); }
  if (e.key === 'Escape') { pageInput.blur(); updateUI(); }
});
pageInput.addEventListener('blur', updateUI);
const scrubTip = $('#scrubTip');
function showScrubTip() {
  const r = scrub.getBoundingClientRect(), fr = $('#foot').getBoundingClientRect();
  const p = S.n > 1 ? (scrub.value - 1) / (S.n - 1) : 0;
  scrubTip.textContent = `${scrub.value}쪽`;
  scrubTip.style.left = (r.left - fr.left + 8 + p * (r.width - 16)) / (CFG.ui || 1) + 'px';
  scrubTip.hidden = false;
}
scrub.addEventListener('input', () => { jump(+scrub.value); showScrubTip(); });
scrub.addEventListener('pointerdown', showScrubTip);
for (const ev of ['pointerup', 'blur', 'pointerleave']) scrub.addEventListener(ev, () => { scrubTip.hidden = true; });
$('#prev').addEventListener('click', () => go(-1));
$('#next').addEventListener('click', () => go(1));
function chooseMode(m) {
  S.userMode = m === 'auto' ? null : m;
  if (S.userMode) localStorage.setItem('reader.mode', S.userMode); else localStorage.removeItem('reader.mode');
  layout(); savePos();
}
$('#mode1').addEventListener('click', () => chooseMode('single'));
$('#mode2').addEventListener('click', () => chooseMode('double'));
$('#fs').addEventListener('click', toggleFs);
// 아이패드의 전체화면은 아래로 쓸면 풀려 버려 책장 넘기기와 부딪힌다 → 메뉴만 숨기는 방식(softFs)을 씀
let softFs = false;
function isFs() { return softFs || !!document.fullscreenElement; }
function toggleFs() {
  if (softFs) { softFs = false; fsChanged(); }
  else if (isFs()) document.exitFullscreen();
  else if (IS_IOS || !document.documentElement.requestFullscreen) { softFs = true; fsChanged(); }
  else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => toast('이 브라우저에서는 전체화면을 쓸 수 없습니다.'));
}
// 전체화면: 위·아래 막대를 숨기고, 마우스를 화면 위/아래 끝으로 가져가거나(터치는 가운데 톡) 하면 잠깐 보여 줌
let barsTimer = 0, barsHover = false;
function showBars(ms = 2500) {
  document.body.classList.add('bars');
  clearTimeout(barsTimer);
  if (CFG.keepBars) return;
  barsTimer = setTimeout(() => {
    if (!barsHover && document.activeElement !== pageInput && !$('#bar').contains(document.activeElement) && $('#settings').hidden) document.body.classList.remove('bars');
  }, ms);
}
function hideBars() { if (CFG.keepBars) return; clearTimeout(barsTimer); document.body.classList.remove('bars'); }
document.addEventListener('fullscreenchange', fsChanged);
function fsChanged() {
  document.body.classList.toggle('fs', isFs());
  if (isFs()) {
    showBars(2200);
    toast(matchMedia('(pointer: coarse)').matches
      ? '전체화면 · 페이지 가운데를 톡 치면 메뉴가 나타납니다'
      : '전체화면 · 마우스를 화면 맨 위/아래로 가져가면 메뉴 · F 또는 Esc로 나가기', 3000);
  } else { clearTimeout(barsTimer); document.body.classList.remove('bars'); }
  layout();
}
for (const el of [$('#bar'), $('#foot')]) {
  el.addEventListener('pointerenter', () => { barsHover = true; clearTimeout(barsTimer); });
  el.addEventListener('pointerleave', () => { barsHover = false; if (isFs()) showBars(1500); });
  // 키보드로 막대에 들어오면 보이게
  el.addEventListener('focusin', () => { if (isFs()) showBars(4000); });
}
window.addEventListener('pointermove', (e) => {
  if (!isFs() || e.pointerType !== 'mouse') return;
  if (e.clientY < 70 || e.clientY > window.innerHeight - 60) showBars();
});
pageInput.addEventListener('blur', () => { if (isFs()) showBars(1200); });

let toastTimer = 0;
function toast(msg, ms = 3500, action) {
  const t = $('#toast'), btn = $('#toastAct');
  $('#toastMsg').textContent = msg; t.hidden = false;
  btn.hidden = !action;
  btn.onclick = action ? () => { t.hidden = true; action.fn(); } : null;
  if (action) btn.textContent = action.label;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function loading(on, text) { $('#loading').hidden = !on; if (text) $('#loadingText').textContent = text; }

/* ------------------------------------------------- 도움말 · 설정 · 옆 패널 */
function showHelp(on) {
  $('#help').hidden = !on;
  if (on) { showSettings(false); $('#helpClose').focus(); }
}
$('#helpBtn').addEventListener('click', () => showHelp(true));
$('#helpClose').addEventListener('click', () => showHelp(false));
$('#help').addEventListener('click', (e) => { if (e.target.id === 'help') showHelp(false); });

function showSettings(on) {
  $('#settings').hidden = !on;
  $('#setBtn').setAttribute('aria-expanded', on ? 'true' : 'false');
  $('#setBtn').classList.toggle('on', on);
  if (on) { syncSettings(); if (isFs()) showBars(60000); }
}
function closePopups() { if (!$('#settings').hidden) showSettings(false); }
$('#setBtn').addEventListener('click', (e) => { e.stopPropagation(); showSettings($('#settings').hidden); });
$('#setClose').addEventListener('click', () => showSettings(false));
$('#setHelp').addEventListener('click', () => showHelp(true));
function syncSettings() {
  for (const b of document.querySelectorAll('[data-theme]')) b.classList.toggle('on', b.dataset.theme === CFG.theme);
  for (const b of document.querySelectorAll('[data-ui]')) b.classList.toggle('on', +b.dataset.ui === CFG.ui);
  for (const c of document.querySelectorAll('[data-cfg]')) c.checked = !!CFG[c.dataset.cfg];
  updateUI(); syncCrop(); backupUi();
}
$('#settings').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.theme) { CFG.theme = b.dataset.theme; saveCfg(); applyCfg(); }
  else if (b.dataset.ui) { CFG.ui = +b.dataset.ui; saveCfg(); applyCfg(); }
  else if (b.dataset.mode) chooseMode(b.dataset.mode);
  else if (b.dataset.crop) setCrop(b.dataset.crop === '1');
  syncSettings();
});
$('#settings').addEventListener('change', (e) => {
  const c = e.target.closest('[data-cfg]'); if (!c) return;
  CFG[c.dataset.cfg] = c.checked; saveCfg(); applyCfg();
  if (c.dataset.cfg === 'shelf') shelfSwitched();
});
// 설정 바깥을 누르면 닫힘
document.addEventListener('pointerdown', (e) => {
  if (!$('#settings').hidden && !e.target.closest('#settings, #setBtn')) showSettings(false);
});

function applyCfg() {
  const b = document.body, th = THEMES[CFG.theme] || THEMES.paper;
  for (const k of Object.keys(THEMES)) b.classList.toggle('theme-' + k, k === CFG.theme);
  b.classList.toggle('dark', th.dark);
  b.classList.toggle('calm', !!CFG.reduceMotion);
  document.documentElement.style.setProperty('--ui', CFG.ui || 1);
  // 돋보기 화면에도 같은 종이 색을 입히는 색 변환 행렬
  const m = [];
  for (let i = 0; i < 3; i++) {
    if (th.map) { const kk = th.tone[i] - th.ink[i]; m.push(kk * 0.299, kk * 0.587, kk * 0.114, 0, th.ink[i]); }
    else m.push(i === 0 ? th.tone[0] : 0, i === 1 ? th.tone[1] : 0, i === 2 ? th.tone[2] : 0, 0, 0);
  }
  m.push(0, 0, 0, 1, 0);
  $('#toneM').setAttribute('values', m.map((v) => +v.toFixed(4)).join(' '));
  if (CFG.keepBars && isFs()) b.classList.add('bars');
  sheetKey = '';
  requestDraw();
  setTimeout(layout, 0);   // 큰 화면 설정으로 막대 높이가 바뀜
}

// 목차 · 책갈피
function toggleSide(on) {
  const side = $('#side');
  if (on === undefined) on = side.hidden;
  if (on && !S.pdf) return;
  side.hidden = !on;
  setPressed($('#tocBtn'), on);
  if (on) { renderBookmarks(); renderAnnList(); markTocCurrent(); }
}
$('#tocBtn').addEventListener('click', () => toggleSide());
$('#sideClose').addEventListener('click', () => toggleSide(false));
function sideTab(which) {
  for (const [k, tab, list] of [['toc', '#tabToc', '#tocList'], ['bm', '#tabBm', '#bmList'], ['ann', '#tabAnn', '#annList'], ['find', '#tabFind', '#findList']]) {
    $(tab).classList.toggle('on', k === which); $(tab).setAttribute('aria-selected', k === which);
    $(list).hidden = k !== which;
  }
  if (which === 'ann') renderAnnList();
}
$('#tabToc').addEventListener('click', () => sideTab('toc'));
$('#tabBm').addEventListener('click', () => sideTab('bm'));
$('#tabAnn').addEventListener('click', () => sideTab('ann'));
function sideItem(text, page, onDel, delLabel = '책갈피 빼기') {
  const b = document.createElement('button');
  b.className = 'item'; b.dataset.page = page || '';
  const t = document.createElement('span'); t.className = 't'; t.textContent = text;
  const n = document.createElement('span'); n.className = 'n'; n.textContent = page ? page + '쪽' : '';
  b.append(t, n);
  if (onDel) {
    const d = document.createElement('span'); d.className = 'del'; d.title = delLabel; d.setAttribute('aria-label', delLabel);
    d.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    d.addEventListener('click', (e) => { e.stopPropagation(); onDel(); });
    b.append(d);
  }
  b.addEventListener('click', () => { if (page) { jump(page); if (matchMedia('(max-width: 860px)').matches) toggleSide(false); markTocCurrent(); } });
  return b;
}
async function buildToc(doc, id) {
  const box = $('#tocList');
  box.innerHTML = '<div class="empty">목차를 읽는 중…</div>';
  let outline = null;
  try { outline = await doc.getOutline(); } catch (_) { /* 목차 없음 */ }
  if (id !== S.docId) return;
  if (!outline || !outline.length) {
    box.innerHTML = '<div class="empty">이 PDF에는 목차 정보가 없습니다.<br>책갈피(B 키)로 원하는 쪽을 표시해 두세요.</div>';
    if ($('#annList').hidden && $('#findList').hidden) sideTab(S.bm.size ? 'bm' : 'toc');
    return;
  }
  const pageOf = (dest) => destPage(doc, dest);
  const build = async (items, depth) => {
    const ul = document.createElement('ul');
    for (const it of items) {
      const li = document.createElement('li');
      li.append(sideItem(it.title || '(제목 없음)', await pageOf(it.dest)));
      if (it.items && it.items.length && depth < 4) li.append(await build(it.items, depth + 1));
      ul.append(li);
    }
    return ul;
  };
  const ul = await build(outline, 0);
  if (id !== S.docId) return;
  box.innerHTML = ''; box.append(ul);
  markTocCurrent();
}
function markTocCurrent() {
  const f = firstVisible();
  let best = null;
  for (const b of document.querySelectorAll('#tocList .item')) {
    b.classList.remove('cur');
    const p = +b.dataset.page;
    if (p && p <= f + (S.mode === 'double' ? 1 : 0) && (!best || p >= +best.dataset.page)) best = b;
  }
  if (best) best.classList.add('cur');
}
function renderBookmarks() {
  const box = $('#bmList');
  box.innerHTML = '';
  const add = document.createElement('button');
  add.className = 'btn bmadd';
  add.textContent = visiblePages().some((p) => S.bm.has(p)) ? '지금 보는 쪽 책갈피 빼기' : '지금 보는 쪽에 책갈피 꽂기 (B)';
  add.addEventListener('click', toggleBookmark);
  box.append(add);
  const list = [...S.bm].sort((a, b) => a - b);
  if (!list.length) { box.insertAdjacentHTML('beforeend', '<div class="empty">아직 책갈피가 없습니다.</div>'); return; }
  const ul = document.createElement('ul');
  for (const p of list) {
    const li = document.createElement('li');
    li.append(sideItem(`${p}쪽`, p, () => { S.bm.delete(p); savePos(); renderBookmarks(); updateRibbon(); }));
    ul.append(li);
  }
  box.append(ul);
}
function visiblePages() { const v = view(); return [v.left, v.right].filter(Boolean); }
function toggleBookmark() {
  if (!S.pdf) return;
  const vis = visiblePages();
  const has = vis.filter((p) => S.bm.has(p));
  if (has.length) { has.forEach((p) => S.bm.delete(p)); toast('책갈피를 뺐습니다.', 1800); }
  else { const p = vis[vis.length - 1] || firstVisible(); S.bm.add(p); toast(`${p}쪽에 책갈피를 꽂았습니다. (T 키 → 책갈피 목록)`, 2600); }
  savePos(); updateRibbon(); renderBookmarks();
}
$('#bmBtn').addEventListener('click', toggleBookmark);
function updateRibbon() {
  const rb = $('#ribbon');
  const busy = S.turn && S.turn.kind !== 'peek';
  const v = view();
  const p = [v.right, v.left].find((n) => n && S.bm && S.bm.has(n));
  setPressed($('#bmBtn'), !!p);
  if (!p || busy || !S.pdf) { rb.hidden = true; return; }
  const bx = p === v.right ? S.W * 0.84 : -S.W * 0.84 - 18 / Z.k;
  const [sx, sy] = bookToScreen(bx, 0);
  rb.hidden = false;
  rb.style.left = sx + 'px'; rb.style.top = sy - 2 + 'px';
  rb.style.transform = `scale(${Math.min(Z.k, 2)})`; rb.style.transformOrigin = 'top left';
}

/* ---------------------------------------------- 읽던 곳 기억 (책마다) */
function posKey() { return 'reader.pos:' + S.key; }
function loadPos() { try { return JSON.parse(localStorage.getItem(posKey()) || 'null'); } catch (_) { return null; } }
let posTimer = 0;
function savePos() {
  if (!S.pdf || !S.key) return;
  clearTimeout(posTimer);
  posTimer = setTimeout(() => {
    try {
      localStorage.setItem(posKey(), JSON.stringify({ p: firstVisible(), m: S.userMode, bm: [...S.bm], t: Date.now(), cr: CROP ? { l: CROP.l, t: CROP.t, w: CROP.w, h: CROP.h } : undefined }));
      pruneBooks();
    } catch (_) { /* 저장 공간 부족 등 */ }
  }, 300);
}
// 기억하는 책이 너무 많아지면 오래된 것부터 지움
function pruneBooks() {
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith('reader.pos:')) keys.push(k); }
  if (keys.length <= 80) return;
  const rows = keys.map((k) => { try { return [k, JSON.parse(localStorage.getItem(k)).t || 0]; } catch (_) { return [k, 0]; } });
  rows.sort((a, b) => a[1] - b[1]);
  for (const [k] of rows.slice(0, rows.length - 80)) localStorage.removeItem(k);
}

/* ------------------------------------------------------------- PDF 열기 */
function pdfError(err) {
  const n = err && err.name;
  if (n === 'PasswordException') return '암호가 맞지 않거나 입력하지 않아 열 수 없습니다.';
  if (n === 'InvalidPDFException') return '올바른 PDF 파일이 아니거나 파일이 손상되었습니다.';
  if (n === 'MissingPDFException') return 'PDF 파일을 찾을 수 없습니다.';
  return 'PDF를 열 수 없습니다. (' + (err && err.message ? err.message : err) + ')';
}
async function openPdf(data, name, size, opt) {
  if (!pdfjsLib) { toast('PDF 엔진(lib/pdfjs 폴더)을 찾지 못했습니다. 프로그램 폴더를 통째로 복사했는지 확인해 주세요.', 7000); return; }
  loading(true, '불러오는 중…');
  // 이 리더가 만든 "표시" 사본이면 원본과 표시로 나눔 → 표시를 다시 고칠 수 있음
  const packed = window.PdfMark ? PdfMark.extract(data) : null;
  if (packed) data = packed.data;
  // 엔진에 넘기면 비워지므로 책장에 둘 것은 먼저 담아 둠
  const bytes = data.length, held = opt && opt.keep && !opt.kept && CFG.shelf ? new Blob([data]) : null;
  let locked = false;
  try {
    await ensurePdfWorker();
    const task = pdfjsLib.getDocument({
      data,
      isEvalSupported: false,      // PDF 안의 내용을 코드로 실행하지 않음 (CVE-2024-4367 대비, 지우지 말 것)
      cMapUrl: PDFJS_DIR + 'cmaps/', cMapPacked: true,
      standardFontDataUrl: PDFJS_DIR + 'standard_fonts/',
      CMapReaderFactory: LocalCMapReaderFactory,
      StandardFontDataFactory: LocalStandardFontDataFactory,
    });
    // 암호가 걸린 PDF
    task.onPassword = (update, reason) => {
      locked = true;
      loading(false);
      const pw = window.prompt(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD
        ? '암호가 맞지 않습니다. 다시 입력해 주세요.' : '암호가 걸린 PDF입니다. 암호를 입력해 주세요.');
      if (pw == null) { task.destroy(); return; }
      loading(true, '불러오는 중…');
      update(pw);
    };
    const doc = await task.promise;
    stopReading(); closePop();
    textCache.clear(); textData.clear(); clearHi(); findReset(true); findIn.value = '';
    const p1 = await doc.getPage(1);
    const vp = p1.getViewport({ scale: 1 });
    const fp = (doc.fingerprints && doc.fingerprints[0]) || name || '', saved = await Marks.load(annKey(fp, bytes, doc.numPages));
    if (S.pdf) S.pdf.destroy();
    clearCache();
    S.docId++;
    S.pdf = doc; S.n = doc.numPages; S.name = name || '';
    S.key = `${name || ''}|${size || 0}|${doc.numPages}`;
    S.aspect = S.aspect0 = vp.width / vp.height; CROP = null; LINKS.clear();
    S.spread = 0; S.page = 1; S.turn = null; S.texKey = '';
    stopGlide(); Z.k = 1; Z.x = 0; Z.y = 0; updateZoomUi();
    const rec = loadPos();
    S.bm = new Set(rec && Array.isArray(rec.bm) ? rec.bm.filter((p) => p >= 1 && p <= S.n) : []);
    CROP = rec && savedCrop(rec.cr);
    if (CROP) S.aspect = S.aspect0 * CROP.w / CROP.h;
    if (rec && (rec.m === 'single' || rec.m === 'double')) S.userMode = rec.m;
    document.title = (name ? name + ' — ' : '') + '책장 PDF 리더';
    $('#docTitle').textContent = name || '';
    $('#empty').hidden = true;
    document.body.classList.add('loaded');
    annLoad(fp, bytes, saved);
    if (packed && packed.payload && Array.isArray(packed.payload.marks)) {
      const ops = mergeMarks(packed.payload.marks);
      if (ops.length) annDo(ops, true);
    }
    layout(); updateUI();
    const resume = rec && rec.p > 1 && rec.p <= S.n ? rec.p : 0;
    if (resume) {
      jump(resume);
      toast(`지난번에 보던 ${resume}쪽부터 이어서 엽니다.`, 6000, { label: '처음부터', fn: () => jump(1) });
    }
    prefetch(); syncCrop();
    setTimeout(() => { if (S.pdf === doc) backupNudge(); }, 7000);
    if (opt && opt.keep) {
      Lib.keep({ id: annKey(fp, bytes, doc.numPages), name: name || '', size: size || 0, n: doc.numPages, bytes, locked }, held)
        .then((r) => { if (r && !r.thumb && !locked) setTimeout(() => { if (S.pdf === doc) makeThumb(doc, r.id); }, 700); });
    }
    buildToc(doc, S.docId);
    renderBookmarks();
  } catch (err) {
    console.error(err);
    toast(pdfError(err), 6000);
  } finally { loading(false); }
}
async function openFile(file) {
  if (!file) return;
  if (/\.json$/i.test(file.name)) { importMarks(file); return; }
  try {
    loading(true, '불러오는 중…');
    const buf = await file.arrayBuffer();
    await openPdf(new Uint8Array(buf), file.name, file.size, { keep: true });
  } catch (err) {
    loading(false);
    toast('파일을 읽지 못했습니다: ' + file.name, 6000);
  }
}
async function openUrl(url, name) {
  // 남이 만든 링크로 바깥의 PDF가 열리지 않도록 같은 곳의 파일만 허용
  if (!IS_FILE && new URL(url, location.href).origin !== location.origin) { toast('다른 사이트의 PDF는 주소로 열 수 없습니다. 파일로 받은 뒤 열어 주세요.', 7000); return; }
  try {
    loading(true, '불러오는 중…');
    const res = await fetch(url);
    if (!res.ok) throw new Error(res.status);
    const buf = new Uint8Array(await res.arrayBuffer());
    openPdf(buf, name || decodeURIComponent(url.split('/').pop()), buf.length);
  } catch (err) {
    loading(false);
    toast(location.protocol === 'file:'
      ? '파일을 직접 연 상태에서는 주소로 PDF를 불러올 수 없습니다. "PDF 열기"로 파일을 선택해 주세요.'
      : 'PDF를 불러오지 못했습니다: ' + url, 7000);
  }
}
function openDialog() { $('#file').click(); }
$('#openBtn').addEventListener('click', () => { if (S.pdf && Lib.rows().length) showShelf($('#empty').hidden); else openDialog(); });
$('#openBtn2').addEventListener('click', () => $('#file2').click());
for (const id of ['#file', '#file2']) {
  $(id).addEventListener('change', (e) => { openFile(e.target.files[0]); e.target.value = ''; });
}
// 샘플은 file:// 에서도 열리도록 base64 로 담긴 스크립트에서 읽는다
$('#sampleBtn').addEventListener('click', async () => {
  try {
    loading(true, '불러오는 중…');
    if (!window.__samplePdf) await loadScript('lib/sample-data.js');
    const bytes = b64ToBytes(window.__samplePdf);
    openPdf(bytes, '샘플 책.pdf', bytes.length);
  } catch (err) {
    loading(false);
    toast('샘플 책 파일(lib/sample-data.js)을 찾지 못했습니다.', 6000);
  }
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragover'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragover'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragover');
  const f = [...(e.dataTransfer.files || [])].find((x) => /\.pdf$/i.test(x.name) || x.type === 'application/pdf' || /\.json$/i.test(x.name));
  if (f) openFile(f); else toast('PDF 파일만 열 수 있습니다.');
});

/* ------------------------------------------------------- 여백 줄이기
 * 좌표는 두 가지. "원래" = 여백까지 포함한 쪽 기준(저장·내보내기는 언제나 이것), "보기" = 지금 화면에 보이는 칸 기준(ANN.list·글자·링크).
 * CROP = { l:[짝수쪽, 홀수쪽 왼쪽 끝], t, w, h } 는 원래 기준의 0..1. 여백 밖에 내용이나 표시가 있는 쪽(full)은 자르지 않고 통째로 보여 준다. */
let CROP = null;
const fitIn = (vp, asp) => {
  const wide = vp.width / vp.height >= asp, bw = wide ? vp.width : vp.height * asp, bh = wide ? vp.width / asp : vp.height;
  return { bw, bh, ox: (bw - vp.width) / 2, oy: (bh - vp.height) / 2 };
};
const cropped = (n) => !!CROP && !CROP.full.has(n);
// 쪽을 책 칸에 맞추는 방법: 칸 크기(bw×bh)와 그 안에서 쪽이 놓이는 자리(ox, oy). 자른 쪽은 oy, ox 가 음수
function pageFit(vp, n) {
  if (!cropped(n)) return fitIn(vp, S.aspect);
  const g = fitIn(vp, S.aspect0), C = CROP;
  return { bw: g.bw * C.w, bh: g.bh * C.h, ox: g.ox - C.l[n & 1] * g.bw, oy: g.oy - C.t * g.bh };
}
// 원래 → 보기: u' = u·a + b, v' = v·c + d
function viewMap(n) {
  const C = CROP;
  if (!C) return null;
  if (!C.full.has(n)) return { a: 1 / C.w, b: -C.l[n & 1] / C.w, c: 1 / C.h, d: -C.t / C.h };
  const p = C.full.get(n), g = fitIn(p, S.aspect0), k = fitIn(p, S.aspect);
  return { a: g.bw / k.bw, b: (k.ox - g.ox) / k.bw, c: g.bh / k.bh, d: (k.oy - g.oy) / k.bh };
}
function mapMark(m, M, round) {
  const X = (u) => u * M.a + M.b, Y = (v) => v * M.c + M.d, f = round ? (x) => +clamp(x).toFixed(5) : (x) => x, o = { ...m };
  if (m.r) o.r = m.r.map((r) => [f(X(r[0])), f(Y(r[1])), f(X(r[2])), f(Y(r[3]))]);
  if (m.t === 'memo') { o.x = f(X(m.x)); o.y = f(Y(m.y)); }
  if (m.s) {
    const q = round ? (x) => Math.round(clamp(x, 0, IQ)) : (x) => x;
    o.w = round ? +(m.w * M.a).toFixed(6) : m.w * M.a;
    o.s = m.s.map((v, i) => (i % 3 === 2 ? v : q(i % 3 ? v * M.c + M.d * IQ : v * M.a + M.b * IQ)));
  }
  return o;
}
const toView = (m) => { const M = viewMap(m.p); return M ? mapMark(m, M) : m; };
const toFull = (m) => { const M = viewMap(m.p); return M ? mapMark(m, { a: 1 / M.a, b: -M.b / M.a, c: 1 / M.c, d: -M.d / M.c }, true) : m; };
// 보기 기준이 바뀔 때: 표시와 되돌리기 기록을 원래 기준으로 옮겼다가(change 실행) 새 기준으로
function remap(only, change) {
  const each = (fn) => {
    const g = (m) => (m && (!only || m.p === only) ? fn(m) : m), op = (ops) => ops.map((o) => ({ id: o.id, a: g(o.a), b: g(o.b) }));
    ANN.list = ANN.list.map(g); ANN.undo = ANN.undo.map(op); ANN.redo = ANN.redo.map(op);
    if (ANN.edit) ANN.edit.before = g(ANN.edit.before);
  };
  each(toFull); change(); each(toView);
}
function makeFull(n, vp) {
  if (!cropped(n)) return;
  remap(n, () => CROP.full.set(n, { width: vp.width, height: vp.height }));
  textCache.delete(n); textData.delete(n); FIND.hi.delete(n); LINKS.delete(n);
  const e = cache.get(n), h = hiCache.get(n);
  if (e) { e.key = ''; freeBase(e); }
  if (h) h.key = '';
  annChanged([n], true);
}
// 쪽을 처음 그리거나 읽기 전에 한 번: 잘릴 내용이 있는 쪽인지
async function cropCheck(page) {
  const C = CROP, n = page.pageNumber;
  if (!C || C.full.has(n) || C.ok.has(n)) return;
  if (!C.wait.has(n)) C.wait.set(n, (async () => {
    let out = false;
    try {
      const b = await inkBox(page), l = C.l[n & 1], e = 0.004;
      out = !!b && (b[0] < l - e || b[2] > l + C.w + e || b[1] < C.t - e || b[3] > C.t + C.h + e);
    } catch (_) { out = true; }
    if (C !== CROP) return;
    if (out) makeFull(n, page.getViewport({ scale: 1 })); else C.ok.add(n);
  })());
  await C.wait.get(n);
}
// 여백 밖에 표시가 있는 쪽도 통째로 보여 줌
async function cropMarks() {
  const C = CROP, doc = S.pdf;
  if (!C) return;
  const bad = (x) => x < -0.003 || x > 1.003, pages = new Set();
  for (const m of ANN.list) {
    if (C.full.has(m.p) || pages.has(m.p)) continue;
    if (m.t === 'memo' ? bad(m.x) || bad(m.y) : m.t === 'ink' ? m.s.some((v, i) => i % 3 !== 2 && bad(v / IQ)) : m.r.some((r) => r.some(bad))) pages.add(m.p);
  }
  for (const n of pages) {
    try { const pg = await doc.getPage(n); if (C !== CROP || doc !== S.pdf) return; makeFull(n, pg.getViewport({ scale: 1 })); } catch (_) { /* 못 읽는 쪽 */ }
  }
}
// 내용이 있는 범위를 원래 기준 [왼, 위, 오른, 아래]로. 빈 쪽은 null. 작게 그려서 바탕색과 다른 점을 찾음
async function inkBox(page) {
  const v1 = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale: 360 / Math.max(v1.width, v1.height * 0.7) });
  const c = document.createElement('canvas'), w = c.width = Math.max(1, Math.round(vp.width)), h = c.height = Math.max(1, Math.round(vp.height));
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#fff'; x.fillRect(0, 0, w, h);
  await page.render({ canvasContext: x, viewport: vp }).promise;
  const d = x.getImageData(0, 0, w, h).data; c.width = 0;
  // 바탕색: 가장자리에서 가장 흔한 색
  const votes = new Map(); let bg = [255, 255, 255], top = 0;
  const vote = (i) => { const k = (d[i] >> 3 << 10) | (d[i + 1] >> 3 << 5) | d[i + 2] >> 3, n = (votes.get(k) || 0) + 1; votes.set(k, n); if (n > top) { top = n; bg = [d[i], d[i + 1], d[i + 2]]; } };
  for (let i = 0; i < w; i++) { vote(i * 4); vote(((h - 1) * w + i) * 4); }
  for (let j = 0; j < h; j++) { vote(j * w * 4); vote((j * w + w - 1) * 4); }
  let a = w, b = h, r = -1, t = -1;
  for (let j = 0, i = 0; j < h; j++) for (let k = 0; k < w; k++, i += 4) {
    if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) < 60) continue;
    if (k < a) a = k; if (k > r) r = k; if (j < b) b = j; if (j > t) t = j;
  }
  if (r < 0) return null;
  const g = fitIn(v1, S.aspect0), U = (k) => (g.ox + k / w * v1.width) / g.bw, V = (j) => (g.oy + j / h * v1.height) / g.bh;
  return [U(a), V(b), U(r + 1), V(t + 1)];
}
const newCrop = (o) => ({ l: o.l, t: o.t, w: o.w, h: o.h, full: new Map(), ok: new Set(), wait: new Map() });
// 저장해 둔 값은 형식을 확인하고 씀
function savedCrop(o) {
  const n = (x, a, b) => Number.isFinite(x) && x >= a && x <= b;
  return o && Array.isArray(o.l) && n(o.w, 0.2, 1) && n(o.h, 0.2, 1) && n(o.t, 0, 1.001 - o.h) && n(o.l[0], 0, 1.001 - o.w) && n(o.l[1], 0, 1.001 - o.w) ? newCrop(o) : null;
}
// 책 전체에서 몇 쪽을 골라 여백을 잼. 줄일 것이 없으면 null
async function measureCrop(doc) {
  const N = doc.numPages, pick = new Set(), from = N > 3 ? 2 : 1, to = N > 3 ? N - 1 : N, k = Math.min(14, to - from + 1);
  for (let i = 0; i < k; i++) { let n = Math.round(from + (to - from) * (k > 1 ? i / (k - 1) : 0)); if (pick.has(n) && n < to) n++; pick.add(n); }
  const box = [[], []]; let whole = 0, bad = 0;
  for (const n of pick) {
    const b = await inkBox(await doc.getPage(n)).catch(() => null);
    if (doc !== S.pdf) return null;
    if (!b) continue;
    if (b[2] - b[0] > 0.97 && b[3] - b[1] > 0.97) { bad++; continue; }      // 쪽 가득한 그림
    whole++; box[n & 1].push(b);
  }
  if (!whole || bad > whole) return null;
  // 몇 쪽(15%까지)만 유난히 가장자리로 나가 있으면 그 쪽은 빼고 잼 (그런 쪽은 통째로 보여 주므로 잘리지 않음)
  const edge = (a, i, s) => { const v = a.map((b) => b[i] * s).sort((x, y) => x - y), k = Math.max(v.length >= 5 ? 1 : 0, Math.floor(v.length * 0.15)); let j = 0; while (j < k && v[k] - v[j] > 0.025) j++; return v[j] * s; };
  const lo = (a, i) => edge(a, i, 1), hi = (a, i) => edge(a, i, -1), all = [...box[0], ...box[1]];
  const side = box.map((a) => (a.length ? [lo(a, 0), hi(a, 2)] : [lo(all, 0), hi(all, 2)]));
  const w = Math.min(1, Math.max(0.3, ...side.map((s) => s[1] - s[0] + 0.036))), t0 = lo(all, 1), t1 = hi(all, 3), h = Math.min(1, Math.max(0.3, t1 - t0 + 0.03));
  if (w > 0.95 && h > 0.95) return null;
  const f = (x) => +x.toFixed(4);
  return newCrop({ w: f(w), h: f(h), t: f(clamp((t0 + t1) / 2 - h / 2, 0, 1 - h)), l: side.map((s) => f(clamp((s[0] + s[1]) / 2 - w / 2, 0, 1 - w))) });
}
function applyCrop(C) {
  closePop(); finishNow(); S.turn = null; stopGlide();
  if (ANN.drag && ANN.drag.kind) annUp(null, true);
  if (lens.latched) setLens(false);
  remap(0, () => { CROP = C; S.aspect = C ? S.aspect0 * C.w / C.h : S.aspect0; });
  S.docId++;                          // 그리던 것을 모두 버림
  textCache.clear(); textData.clear(); LINKS.clear(); FIND.hi.clear(); clearHi(); clearCache();
  S.texKey = ''; Z.k = 1; Z.x = Z.y = 0; updateZoomUi();
  layout(); updateUI(); annChanged(null, true);
  for (const p of visiblePages()) getText(p).then(requestDraw).catch(() => {});
  prefetch(); cropMarks(); savePos(); buildToc(S.pdf, S.docId);
}
let cropBusy = false;
async function setCrop(on) {
  if (!S.pdf || cropBusy || on === !!CROP) { syncCrop(); return; }
  if (!on) { applyCrop(null); toast('쪽을 원래대로 보여 줍니다.', 2200); return; }
  const doc = S.pdf;
  cropBusy = true; loading(true, '여백을 재는 중…');
  let C = null;
  try { C = await measureCrop(doc); } catch (err) { console.warn('crop', err); } finally { cropBusy = false; loading(false); }
  if (doc !== S.pdf) return;
  if (!C) { syncCrop(); toast('이 책은 줄일 여백이 거의 없습니다.', 3500); return; }
  applyCrop(C);
  toast('여백을 줄여 글자를 크게 보여 줍니다. 가장자리에 내용이 있는 쪽은 그대로 둡니다.', 5000, { label: '원래대로', fn: () => setCrop(false) });
}
function syncCrop() { for (const b of document.querySelectorAll('[data-crop]')) { b.classList.toggle('on', (b.dataset.crop === '1') === !!CROP); b.disabled = !S.pdf; } }

/* --------------------------------------------------- PDF 안의 링크 */
const LINKS = new Map();       // 쪽 → [{ r, dest, act, url }] (읽는 중이면 null)
async function loadLinks(n) {
  const doc = S.pdf, id = S.docId;
  LINKS.set(n, null);
  try {
    const pg = await doc.getPage(n);
    await cropCheck(pg);
    const as = await pg.getAnnotations();
    if (id !== S.docId) return;
    const vp = pg.getViewport({ scale: 1 }), g = pageFit(vp, n), out = [];
    for (const a of as) {
      if (a.subtype !== 'Link' || !(a.dest || a.url || a.action) || !Array.isArray(a.rect)) continue;
      const [x0, y0, x1, y1] = vp.convertToViewportRectangle(a.rect);
      const r = [(g.ox + Math.min(x0, x1)) / g.bw, (g.oy + Math.min(y0, y1)) / g.bh, (g.ox + Math.max(x0, x1)) / g.bw, (g.oy + Math.max(y0, y1)) / g.bh];
      if (r[2] > r[0] && r[3] > r[1]) out.push({ r, dest: a.dest, act: a.action, url: a.url });
    }
    LINKS.set(n, out);
    if (out.length) requestDraw();
  } catch (_) { if (id === S.docId) LINKS.set(n, []); }
}
function linkHit(b, pad) {
  const at = pageAt(b), list = at && LINKS.get(at.p), k = (pad || 2) / Z.k;
  return (list && list.find(({ r }) => b.x >= at.x0 + r[0] * S.W - k && b.x <= at.x0 + r[2] * S.W + k && b.y >= r[1] * S.H - k && b.y <= r[3] * S.H + k)) || null;
}
// 누를 수 있는 곳을 옅은 밑줄로 알림
function drawLinks(c) {
  if (!S.pdf || ANN.tool || (S.turn && S.turn.kind !== 'peek')) return;
  const v = view();
  c.fillStyle = annDark() ? 'rgba(120, 175, 255, .75)' : 'rgba(40, 95, 215, .5)';
  for (const [p, x0] of [[v.left, -S.W], [v.right, 0]]) {
    if (!p) continue;
    if (!LINKS.has(p)) { loadLinks(p); continue; }
    for (const { r } of LINKS.get(p) || []) {
      const [ax] = bookToScreen(x0 + clamp(r[0]) * S.W, 0), [bx, by] = bookToScreen(x0 + clamp(r[2]) * S.W, clamp(r[3]) * S.H);
      c.fillRect(ax, by - 1, bx - ax, 1.4);
    }
  }
}
async function destPage(doc, dest) {
  try {
    if (typeof dest === 'string') dest = await doc.getDestination(dest);
    if (!Array.isArray(dest)) return 0;
    return typeof dest[0] === 'number' ? dest[0] + 1 : (await doc.getPageIndex(dest[0])) + 1;
  } catch (_) { return 0; }
}
async function followLink(L) {
  const doc = S.pdf, from = firstVisible();
  if (L.url) {
    let u = null; try { u = new URL(L.url); } catch (_) { /* 잘못된 주소 */ }
    if (!u || !['http:', 'https:', 'mailto:'].includes(u.protocol)) { toast('열 수 없는 링크입니다.', 2500); return; }
    const s = u.href;
    toast('바깥으로 나가는 링크: ' + (s.length > 110 ? s.slice(0, 110) + '…' : s), 12000, { label: '열기', fn: () => window.open(s, '_blank', 'noopener,noreferrer') });
    return;
  }
  const n = L.dest ? await destPage(doc, L.dest) : { NextPage: from + (S.mode === 'double' ? 2 : 1), PrevPage: from - 1, FirstPage: 1, LastPage: S.n }[L.act] || 0;
  if (doc !== S.pdf) return;
  if (n < 1 || n > S.n) { toast('이 링크가 가리키는 쪽을 찾지 못했습니다.', 2500); return; }
  if (visiblePages().includes(n)) { toast(`${n}쪽은 지금 보고 있는 쪽입니다.`, 2000); return; }
  jump(n);
  toast(`${n}쪽으로 왔습니다.`, 12000, { label: `${from}쪽으로 돌아가기`, fn: () => jump(from) });
}

/* --------------------------------------------------------- 글자 복사 */
const tidy = (s) => s.replace(/\s+/g, ' ').trim();
async function copyText(text, done) {
  if (!text) return;
  const fine = () => toast(done, 3500);
  const again = async () => { try { await navigator.clipboard.writeText(text); fine(); } catch (_) { if (oldCopy(text)) fine(); else toast('이 브라우저에서는 복사할 수 없습니다.', 3000); } };
  try { await navigator.clipboard.writeText(text); fine(); }
  catch (_) { if (oldCopy(text)) fine(); else toast('[복사하기]를 한 번 더 눌러 주세요.', 12000, { label: '복사하기', fn: again }); }   // 아이패드는 누른 직후에만 복사를 허락함
}
function oldCopy(text) {
  const t = document.createElement('textarea'), was = document.activeElement;
  t.value = text; t.readOnly = true; t.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
  document.body.append(t); t.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch (_) { /* 막힌 브라우저 */ }
  t.remove(); if (was && was.focus) was.focus({ preventScroll: true });
  return ok;
}
const brief = (s) => (s.length > 40 ? s.slice(0, 40) + '…' : s);
function copyMarks() {
  const rows = ANN.list.filter((m) => m.t !== 'ink' && (m.q || m.n)).sort(byPos);
  if (!rows.length) { toast('복사할 글이 없습니다.', 2000); return; }
  copyText(rows.map((m) => `[${m.p}쪽] ${m.q || '(' + KINDS[m.t] + ')'}` + (m.n ? `\n  → ${m.n.replace(/\n/g, '\n    ')}` : '')).join('\n'), `표시한 글 ${rows.length}개를 복사했습니다. 메모장이나 문서에 붙여 넣으세요.`);
}

/* ---------------------------------------------------- 책장: 연 책 보관
 * 이 기기의 브라우저 저장소(IndexedDB)에 PDF 를 담아 두고 첫 화면에서 바로 연다. 밖으로 보내지 않는다.
 * meta = 제목·날짜·첫 쪽 그림(작아서 한꺼번에 읽음), files = PDF 원본. 표시와 읽던 곳은 여기와 상관없이 따로 남는다. */
const LIB_BOOKS = 30, LIB_ONE = 300e6, LIB_ALL = 1500e6;
const Lib = (() => {
  let dbp = null, rows = [], told = false, first = null;
  const open = () => dbp || (dbp = new Promise((res) => {
    let t = 0;
    const end = (db) => { clearTimeout(t); if (!db) dbp = null; res(db); };
    try {
      const q = indexedDB.open('bookshelf-books', 1);
      t = setTimeout(() => end(null), 5000);
      q.onupgradeneeded = () => { q.result.createObjectStore('meta', { keyPath: 'id' }); q.result.createObjectStore('files'); };
      q.onsuccess = () => { const db = q.result; db.onversionchange = () => { db.close(); dbp = null; }; db.onclose = () => { dbp = null; }; end(db); };
      q.onerror = () => end(null);
    } catch (_) { end(null); }
  }));
  async function tx(mode, fn) {
    for (let i = 0; ; i++) {
      const db = await open();
      if (!db) throw new Error('no db');
      try {
        return await new Promise((res, rej) => {
          const t = db.transaction(['meta', 'files'], mode), q = fn(t.objectStore('meta'), t.objectStore('files'));
          t.oncomplete = () => res(q && q.result);
          t.onabort = t.onerror = () => rej(t.error || new Error('abort'));
        });
      } catch (err) {
        if (i || (err && err.name === 'QuotaExceededError')) throw err;
        try { db.close(); } catch (_) { /* 이미 끊김 */ }
        dbp = null;
      }
    }
  }
  async function refresh() {
    try { rows = (await tx('readonly', (m) => m.getAll())).sort((a, b) => b.t - a.t); } catch (_) { rows = []; }
    renderShelf();
  }
  const put = (r) => tx('readwrite', (m) => { m.put(r); });
  const drop = (ids) => tx('readwrite', (m, f) => { for (const id of ids) { m.delete(id); f.delete(id); } });
  const live = () => rows.filter((r) => !r.gone);
  return {
    rows: live,
    // 시작할 때: 지난번에 빼기만 하고 끝난 책을 마저 지움
    start: () => first || (first = (async () => {
      await refresh();
      const ids = rows.filter((r) => r.gone).map((r) => r.id);
      if (ids.length) { await drop(ids).catch(() => {}); await refresh(); }
    })()),
    refresh,
    async read(id) { const b = await tx('readonly', (m, f) => f.get(id)); if (!b) throw new Error('no file'); return new Uint8Array(await b.arrayBuffer()); },
    async keep(row, blob) {
      try {
        const old = await tx('readonly', (m) => m.get(row.id));
        if (!old && !blob) return null;
        if (!old && row.bytes > LIB_ONE) { toast('300MB가 넘는 책은 책장에 보관하지 않습니다. 읽는 데는 문제가 없습니다.', 5000); return null; }
        const r = { ...old, ...row, t: Date.now(), gone: false };
        const save = () => tx('readwrite', (m, f) => { m.put(r); if (blob) f.put(blob, r.id); });
        try { await save(); } catch (err) {
          // 자리가 없으면 가장 오래된 책을 하나 빼고 한 번 더
          const last = err && err.name === 'QuotaExceededError' && live().filter((x) => x.id !== r.id).pop();
          if (!last) throw err;
          await drop([last.id]); await save();
        }
        if (WEB_VER && !ANN.kept && navigator.storage && navigator.storage.persist) { ANN.kept = true; navigator.storage.persist().catch(() => {}); }
        await refresh();
        let sum = 0; const out = [];
        live().forEach((x, i) => { sum += x.bytes; if (i && (i >= LIB_BOOKS || sum > LIB_ALL)) out.push(x.id); });
        if (out.length) { await drop(out); await refresh(); }
        return r;
      } catch (err) {
        console.warn('book not kept', err);
        if (!told) { told = true; toast('이 책을 책장에 보관하지 못했습니다(저장 공간 부족 등). 지금 읽는 데는 문제가 없습니다.', 6000); }
        return null;
      }
    },
    async setThumb(id, thumb) { const r = await tx('readonly', (m) => m.get(id)); if (r) { r.thumb = thumb; await put(r); await refresh(); } },
    async mark(id, gone) { const r = rows.find((x) => x.id === id); if (r) { r.gone = gone; renderShelf(); await put(r); } },
    async purge(id) { const r = rows.find((x) => x.id === id); if (r && r.gone) { await drop([id]); await refresh(); } },
    async clear() { await tx('readwrite', (m, f) => { m.clear(); f.clear(); }); await refresh(); },
  };
})();
// 첫 쪽을 작은 그림으로. 암호가 걸린 책은 내용이 드러나지 않게 그림을 만들지 않는다
async function makeThumb(doc, id) {
  try {
    const pg = await doc.getPage(1), v1 = pg.getViewport({ scale: 1 }), vp = pg.getViewport({ scale: 220 / Math.max(v1.width, v1.height * 0.72) });
    const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(vp.width)); c.height = Math.max(1, Math.round(vp.height));
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
    await pg.render({ canvasContext: x, viewport: vp }).promise;
    await Lib.setThumb(id, c.toDataURL('image/jpeg', 0.72)); c.width = 0;
  } catch (_) { /* 그림이 없으면 제목만 보임 */ }
}
function renderShelf() {
  const rows = Lib.rows(), box = $('#shelfList');
  $('#shelf').hidden = !rows.length; $('#empty').classList.toggle('has', !!rows.length);
  box.innerHTML = '';
  for (const r of rows) {
    const li = document.createElement('li'), b = document.createElement('button'), pic = document.createElement('span'), x = document.createElement('button');
    let pos = 0; try { pos = JSON.parse(localStorage.getItem(`reader.pos:${r.name}|${r.size}|${r.n}`)).p; } catch (_) { /* 처음 */ }
    b.className = 'book'; pic.className = 'pic';
    if (r.thumb) { const im = new Image(); im.alt = ''; im.src = r.thumb; pic.append(im); } else pic.textContent = r.locked ? '암호가 걸린 책' : 'PDF';
    const t = document.createElement('span'); t.className = 't'; t.textContent = r.name.replace(/\.pdf$/i, '');
    const n = document.createElement('span'); n.className = 'n'; n.textContent = pos > 1 ? `${pos} / ${r.n}쪽` : `${r.n}쪽`;
    b.append(pic, t, n); b.addEventListener('click', () => openKept(r));
    x.className = 'out'; x.title = '책장에서 빼기'; x.setAttribute('aria-label', r.name + ' 책장에서 빼기');
    x.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    x.addEventListener('click', () => {
      Lib.mark(r.id, true).catch(() => {});
      const timer = setTimeout(() => Lib.purge(r.id).catch(() => {}), 9000);
      toast('책장에서 뺐습니다. 표시와 읽던 곳은 남아 있습니다.', 8000, { label: '되돌리기', fn: () => { clearTimeout(timer); Lib.mark(r.id, false).catch(() => {}); } });
    });
    li.append(b, x); box.append(li);
  }
  const mb = rows.reduce((a, r) => a + r.bytes, 0) / 1e6;
  $('#shelfInfo').textContent = `${rows.length}권 · ${mb < 10 ? mb.toFixed(1) : Math.round(mb)}MB · 이 기기 안에만 보관 (최근 ${LIB_BOOKS}권까지)`;
}
async function openKept(r) {
  loading(true, '불러오는 중…');
  let data;
  try { data = await Lib.read(r.id); } catch (_) {
    loading(false); toast('보관해 둔 파일을 읽지 못했습니다. [PDF 파일 열기]로 다시 골라 주세요. 표시와 읽던 곳은 남아 있습니다.', 7000); return;
  }
  await openPdf(data, r.name, r.size, { keep: true, kept: true });
}
function showShelf(on) {
  if (!S.pdf || $('#empty').hidden === !on) return;
  $('#empty').hidden = !on;
  if (on) { closePop(); showSettings(false); toggleSide(false); renderShelf(); Lib.refresh(); $('#shelfClose').focus({ preventScroll: true }); }
}
$('#shelfClose').addEventListener('click', () => showShelf(false));
$('#empty').addEventListener('click', (e) => { if (e.target === e.currentTarget) showShelf(false); });
async function shelfSwitched() {
  const n = Lib.rows().length;
  if (CFG.shelf) toast('이제부터 여는 책을 이 기기의 책장에 보관합니다.', 3500);
  else if (n && window.confirm(`책장에 보관한 책 ${n}권을 이 기기에서 지울까요?\n(표시와 읽던 곳, 원본 파일은 그대로 남습니다)`)) {
    try { await Lib.clear(); } catch (_) { toast('지우지 못했습니다. 다시 해 주세요.'); }
  }
}

/* ---------------------------------------------------------- 본문 찾기
 * 띄어쓰기·줄바꿈·대소문자를 무시하고 찾는다. 쪽마다 글자만 모아 두고(FIND.text), 자리는 보이는 쪽만 계산한다 */
const FIND = { q: '', hits: [], i: -1, tok: 0, text: new Map(), hi: new Map(), busy: false, want: false };
const FIND_MAX = 500, findIn = $('#findIn'), findCtl = $('#findCtl');
function foldText(str, at) {
  let out = '';
  const re = /[\u1100-\u115f][\u1160-\u11a7]?[\u11a8-\u11ff]?|[\s\S]/g;      // 자모로 풀어 쓴 한글도 한 글자로
  for (let m; (m = re.exec(str));) {
    const x = m[0] < '\u0080' ? m[0].toLowerCase() : m[0].normalize('NFKC').toLowerCase();
    for (let k = 0; k < x.length; k++) if (!/[\s\u00ad\u200b-\u200d\ufeff]/.test(x[k])) { out += x[k]; if (at) at.push([m.index, m.index + m[0].length]); }
  }
  return out;
}
function findHits(str, q) {
  const at = [], f = foldText(str, at), out = [];
  for (let i = f.indexOf(q); i >= 0; i = f.indexOf(q, i + q.length)) out.push([at[i][0], at[i + q.length - 1][1]]);
  return out;
}
async function findText(doc, n) {
  const tc = await (await doc.getPage(n)).getTextContent();
  let s = '';
  for (const it of tc.items) if (typeof it.str === 'string') s += it.str + (it.hasEOL ? '\n' : '');     // extractText 와 같은 글자 순서
  return s;
}
function findReset(all) {
  FIND.tok++; FIND.q = ''; FIND.hits = []; FIND.i = -1; FIND.busy = FIND.want = false; FIND.hi.clear();
  if (all) FIND.text.clear();
  $('#findOut').innerHTML = ''; $('#findMsg').textContent = '찾을 말을 넣어 주세요. 띄어쓰기는 달라도 됩니다.';
  updateFindUi(); requestDraw();
}
function updateFindUi() {
  const on = FIND.i >= 0;
  findCtl.hidden = !on; document.body.classList.toggle('find-on', on);
  if (on) $('#findNo').textContent = `${FIND.i + 1} / ${FIND.hits.length}${FIND.busy ? '…' : ''}`;
  const old = $('#findOut .cur'), now = $('#findOut').children[FIND.i];
  if (old && old !== now) old.classList.remove('cur');
  if (now) now.classList.add('cur');
}
function findItem(str, h, i) {
  const b = document.createElement('button'), t = document.createElement('span'), n = document.createElement('span'), mk = document.createElement('mark');
  const cut = (s) => s.replace(/\s+/g, ' ');
  b.className = 'item'; t.className = 't'; n.className = 'n'; n.textContent = h.p + '쪽'; mk.textContent = cut(str.slice(h.a, h.b));
  t.append((h.a > 16 ? '…' : '') + cut(str.slice(Math.max(0, h.a - 16), h.a)), mk, cut(str.slice(h.b, h.b + 40)));
  b.append(t, n); b.addEventListener('click', () => findPick(i));
  return b;
}
async function findRun(go) {
  if (!S.pdf) return;
  const q = foldText(findIn.value);
  if (!q) { findReset(); return; }
  if (q === FIND.q) { if (go) { if (FIND.i >= 0) findStep(1); else findFirst(); } return; }
  findReset();
  const tok = FIND.tok, doc = S.pdf, msg = $('#findMsg'), out = $('#findOut');
  FIND.q = q; FIND.busy = true; FIND.want = !!go;
  let blank = 0, last = performance.now();
  for (let n = 1; n <= S.n && FIND.hits.length < FIND_MAX; n++) {
    let s = FIND.text.get(n);
    if (s === undefined) {
      try { s = await findText(doc, n); } catch (_) { s = ''; }
      if (tok !== FIND.tok || doc !== S.pdf) return;
      FIND.text.set(n, s);
    }
    if (!s.trim()) blank++;
    for (const [a, b] of findHits(s, q)) {
      if (FIND.hits.length >= FIND_MAX) break;
      const h = { p: n, a, b }; FIND.hits.push(h); out.append(findItem(s, h, FIND.hits.length - 1));
    }
    if (FIND.want && FIND.hits.length && FIND.hits[FIND.hits.length - 1].p >= firstVisible()) findFirst();
    if (performance.now() - last > 120) {
      msg.textContent = `찾는 중… ${n} / ${S.n}쪽 · ${FIND.hits.length}곳`; updateFindUi();
      await new Promise((r) => setTimeout(r)); last = performance.now();
      if (tok !== FIND.tok) return;
    }
  }
  FIND.busy = false;
  const c = FIND.hits.length;
  msg.textContent = c >= FIND_MAX ? `너무 많아 앞의 ${FIND_MAX}곳만 보여 줍니다. 더 긴 말로 찾아 보세요.`
    : c ? `${c}곳에서 찾았습니다.`
    : blank === S.n ? '글자 정보가 없는 PDF(사진으로 스캔한 책 등)라 찾을 수 없습니다.' : '찾는 말이 없습니다.';
  if (blank < S.n && blank > S.n * 0.2) msg.textContent += ` (글자 정보가 없는 ${blank}쪽은 빼고 찾았습니다)`;
  if (FIND.want) findFirst(); else updateFindUi();
  requestDraw();
}
// 지금 보는 쪽부터 뒤로 처음 나오는 곳. 없으면 맨 앞
function findFirst() {
  const f = firstVisible(), i = FIND.hits.findIndex((h) => h.p >= f);
  if (i < 0 && FIND.busy) { FIND.want = true; return; }      // 아직 찾는 중이면 나올 때까지 기다림
  FIND.want = false;
  if (FIND.hits.length) findPick(Math.max(0, i));
}
function findStep(d) {
  const n = FIND.hits.length;
  if (n) findPick(FIND.i < 0 ? 0 : (FIND.i + d + n) % n); else if (!FIND.busy) toast('찾는 말이 없습니다.', 1800);
}
async function findPick(i) {
  const h = FIND.hits[i], tok = FIND.tok;
  if (!h) return;
  FIND.want = false; FIND.i = i; updateFindUi();
  if (!visiblePages().includes(h.p) || S.turn) jump(h.p);
  requestDraw();
  let d; try { d = await getText(h.p); } catch (_) { return; }
  if (tok !== FIND.tok || FIND.i !== i || !visiblePages().includes(h.p)) return;
  const r = rectsFor(d, h.a, h.b)[0];
  if (!r) return;
  const bx = (h.p === view().right ? 0 : -S.W) + (r[0] + r[2]) / 2 * S.W, by = (r[1] + r[3]) / 2 * S.H;
  if (lens.latched) { lens.bx = bx; lens.by = by; lens.show = true; placeLensWindow(); drawLens(); }
  let [x, y] = bookToScreen(bx, by);
  if (Z.k > 1.001 && (x < S.cw * 0.15 || x > S.cw * 0.85 || y < S.ch * 0.15 || y > S.ch * 0.8)) { panBy(S.cw / 2 - x, S.ch / 2 - y); x = S.cw / 2; y = S.ch / 2; }
  // 옆 패널이 찾은 곳을 덮으면 패널을 닫음 (아래 막대의 [목록]으로 다시 엶)
  const side = $('#side');
  if (!side.hidden && x - (r[2] - r[0]) * S.W * Z.k / 2 < side.getBoundingClientRect().width + 8) { findIn.blur(); toggleSide(false); }
  const it = $('#findOut').children[i];
  if (it && !side.hidden) it.scrollIntoView({ block: 'nearest' });
}
function drawFind(c, toScreen) {
  if (!FIND.hits.length || !S.pdf || (S.turn && S.turn.kind !== 'peek')) return;
  const v = view(), dark = (THEMES[CFG.theme] || THEMES.paper).dark, cur = FIND.hits[FIND.i];
  for (const [p, x0] of [[v.left, -S.W], [v.right, 0]]) {
    if (!p) continue;
    let hi = FIND.hi.get(p);
    if (!hi || hi.n !== FIND.hits.length) {
      const hs = FIND.hits.filter((h) => h.p === p), d = textData.get(p);
      if (hs.length && !d) { getText(p).then(requestDraw).catch(() => {}); continue; }
      FIND.hi.set(p, hi = { n: FIND.hits.length, list: hs.map((h) => ({ h, r: rectsFor(d, h.a, h.b) })) });
    }
    for (const { h, r } of hi.list) for (const q of r) {
      const [ax, ay] = toScreen(x0 + q[0] * S.W, q[1] * S.H), [bx, by] = toScreen(x0 + q[2] * S.W, q[3] * S.H);
      c.fillStyle = dark ? 'rgba(165, 80, 0, .85)' : 'rgba(255, 150, 40, .5)'; c.fillRect(ax - 1, ay, bx - ax + 2, by - ay);
      if (h === cur) { c.strokeStyle = dark ? '#ffd9a0' : '#d0241c'; c.lineWidth = 2.5; c.strokeRect(ax - 3, ay - 2, bx - ax + 6, by - ay + 4); }
    }
  }
}
function openFind() {
  if (!S.pdf) return;
  showShelf(false); showSettings(false);
  if ($('#side').hidden) toggleSide(true);
  sideTab('find'); findIn.focus({ preventScroll: true }); findIn.select();
}
let findTimer = 0;
findIn.addEventListener('input', () => { clearTimeout(findTimer); findTimer = setTimeout(() => { if (foldText(findIn.value).length !== 1) findRun(); }, 350); });   // 한 글자는 [찾기]를 눌러야 찾음
$('#findForm').addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(findTimer); findRun(true); });
$('#findClear').addEventListener('click', () => { findIn.value = ''; clearTimeout(findTimer); findReset(); findIn.focus(); });
$('#tabFind').addEventListener('click', openFind);
findCtl.addEventListener('click', (e) => {
  const b = e.target.closest('button'), a = b && b.dataset.f;
  if (a === 'prev') findStep(-1); else if (a === 'next') findStep(1);
  else if (a === 'list') { if ($('#side').hidden) toggleSide(true); sideTab('find'); const it = $('#findOut .cur'); if (it) it.scrollIntoView({ block: 'center' }); }
  else if (a === 'x') { findIn.value = ''; findReset(); }
});

/* --------------------------------------------------------------- 돋보기 */
const lensEl = $('#lens'), lensCv = $('#lensCanvas'), lensHl = $('#lensHl'), lensZoomEl = $('#lensZoom');
// latched: 고정(두 번 클릭/버튼/Z) · holding: 오른쪽 버튼이나 손가락을 누르고 있는 동안
const LENS_LINES = 10;
const lens = { latched: false, holding: false, show: false, sx: 0, sy: 0, bx: 0, by: 0, touch: false, placed: false, z: 2,
  lines: clamp(parseInt(localStorage.getItem('reader.lensLines'), 10) || 4, 1, LENS_LINES),
  scale: clamp(parseFloat(localStorage.getItem('reader.lensScale')) || 1, 0.5, 3) };   // scale 1 = 한 줄이 꼭 맞는 글자 크기
const lensActive = () => lens.latched || lens.holding;
const hiCache = new Map();          // page -> { canvas, key, pending }
let lastMouse = null;
stage.addEventListener('pointermove', (e) => { if (!isTouch(e)) lastMouse = { clientX: e.clientX, clientY: e.clientY, pointerType: 'mouse', buttons: 0 }; });

// 돋보기 배율에 맞는 만큼만 고해상도로 그림 (메모리 절약)
function hiFactor() { return clamp(Math.ceil(lens.z / Math.max(1, Z.k) + 0.25), 2, 4); }
function hiFor(n) {
  if (!n || !S.pdf || !S.baseKey) return null;
  let e = hiCache.get(n);
  if (!e) { e = { canvas: null, key: '', pending: false, hi: 0 }; hiCache.set(n, e); }
  const f = hiFactor(), key = S.baseKey + '@' + f;
  if (e.key !== key && !e.pending) { e.pending = true; renderHi(n, e, key, f); }
  return e.canvas;
}
async function renderHi(n, e, key, hi) {
  const id = S.docId;
  const bw = Math.round(S.W * S.dpr), bh = Math.round(S.H * S.dpr);
  const f = Math.min(1, (IS_IOS ? 3072 : 4096) / Math.max(bw * hi, bh * hi));
  try {
    const page = await S.pdf.getPage(n);
    if (id !== S.docId) return;
    const c = document.createElement('canvas');
    c.width = Math.round(bw * hi * f); c.height = Math.round(bh * hi * f);
    await renderInto(page, c);
    if (id !== S.docId) { c.width = 0; return; }
    if (e.canvas) e.canvas.width = 0;    // 예전 캔버스 메모리 즉시 해제
    e.canvas = c; e.key = key;
    drawLens();
    if (hiCache.size > 3) {
      const f0 = firstVisible();
      const far = [...hiCache.entries()].filter(([, x]) => !x.pending).sort((a, b) => Math.abs(b[0] - f0) - Math.abs(a[0] - f0));
      while (hiCache.size > 3 && far.length) { const [k, x] = far.shift(); if (x.canvas) x.canvas.width = 0; hiCache.delete(k); }
    }
  } catch (err) { console.warn('hi-res render failed', err); }
  finally { e.pending = false; }
}
function clearHi() { for (const e of hiCache.values()) if (e.canvas) e.canvas.width = 0; hiCache.clear(); }

// 버튼 / Z 키 / Esc: 고정 켜기·끄기
function setLens(on) {
  if (on && ANN.tool) setTool(null);
  lens.latched = on && !!S.pdf;
  lens.holding = false;
  if (lens.latched) {
    if (lastMouse) lensPointer(lastMouse, 'move');
    if (!lens.show) {   // 마우스 위치를 모르면 보이는 쪽 위쪽 본문에 둠
      const [n, x0] = lensTarget();
      lens.bx = x0 + S.W / 2;
      const Lo = pageLayout(n);
      lens.by = Lo && Lo.lines && Lo.lines.length ? Lo.lines[0] * S.H : S.H * 0.3;
      placeLensWindow();
      lens.show = true;
    }
  } else lens.show = false;
  lensLatchedUi(lens.latched);
  drawLens(); requestDraw();
}
function placeLensWindow() { lens.exact = true; const [sx, sy] = bookToScreen(lens.bx, lens.by); lens.sx = sx; lens.sy = sy; }
function lensLatchedUi(on) {
  setPressed($('#lensBtn'), on);
  lensCtl.hidden = !on;
  document.body.classList.remove('lens-low');
  if (on) lens.barH = lensCtl.getBoundingClientRect().height + 16;
  if (!on) return;
  if (S.turn && S.turn.kind === 'peek') S.turn = null;
  const v = view(); hiFor(v.left); hiFor(v.right);
  toast(lens.touch
    ? '돋보기 고정 · 한 손가락 = 움직이기 · 두 손가락 벌리기 = 글자 크기 · 막대의 − + 로 줄 수'
    : '돋보기 고정 · 휠 = 글자 크기 · ↑↓ = 한 줄씩 · Esc 또는 Z = 끄기', 3600);
}
function setLensLines(n) {
  n = clamp(Math.round(n), 1, LENS_LINES);
  if (n > lens.lines && lens.room && n > lens.room) { toast('화면에 줄이 더 들어가지 않습니다. 글자를 작게 하면 더 많이 보입니다.', 3500); return; }
  lens.lines = n; updateLensUi();
  localStorage.setItem('reader.lensLines', lens.lines);
  drawLens();
}
function setLensScale(s) {
  lens.scale = clamp(s, 0.5, 3);
  if (Math.abs(lens.scale - 1) < 0.04) lens.scale = 1;   // 한 줄 맞춤 크기에 살짝 붙게
  localStorage.setItem('reader.lensScale', lens.scale.toFixed(3)); updateLensUi();
  drawLens();
}
function updateLensUi() {
  for (const el of document.querySelectorAll('.lens-pct')) el.textContent = Math.round(lens.scale * 100) + '%';
  for (const el of document.querySelectorAll('.lens-n')) el.textContent = lens.lines + '줄';
}
updateLensUi();
$('#lensSet').addEventListener('click', (e) => {
  const b = e.target.closest('button'), a = b && b.dataset.lens;
  if (a === 's+' || a === 's-') setLensScale(lens.scale * (a === 's+' ? 1.15 : 1 / 1.15));
  else if (a === 'l+' || a === 'l-') setLensLines(lens.lines + (a === 'l+' ? 1 : -1));
  else if (a === 'fit') { setLensScale(1); setLensLines(4); }
});
// 고정했을 때 나타나는 조절 막대 (터치에서도 쓸 수 있도록 쪽 넘김 포함)
const lensCtl = $('#lensCtl');
lensCtl.addEventListener('click', (e) => {
  const a = e.target.closest('button') && e.target.closest('button').dataset.a;
  if (a === 's+') setLensScale(lens.scale * 1.15);
  else if (a === 's-') setLensScale(lens.scale / 1.15);
  else if (a === 'fit') setLensScale(1);
  else if (a === 'l+') setLensLines(lens.lines + 1);
  else if (a === 'l-') setLensLines(lens.lines - 1);
  else if (a === 'prev') { lens.after = 'first'; go(-1); }
  else if (a === 'next') { lens.after = 'first'; go(1); }
  else if (a === 'x') setLens(false);
});
lensCtl.addEventListener('contextmenu', (e) => e.preventDefault());
// 마우스 오른쪽 버튼: 누르는 동안 켜짐 · 두 번 = 고정 · 고정 중 한 번 = 끄기
// (설정 "오른쪽 클릭 한 번으로" 를 켜면 한 번 누를 때마다 켜기/끄기)
function lensRightDown(e) {
  lens.rightDown = true;
  lens.touch = false;
  const t = performance.now();
  if (lens.latched) { lens.rightAt = 0; setLens(false); return; }
  if (CFG.rightToggle) { lensPointer(e, 'move'); setLens(true); return; }
  if (t - (lens.rightAt || 0) < dblMs()) { lens.rightAt = 0; lens.latched = true; lens.holding = false; lensLatchedUi(true); }
  else { lens.rightAt = t; lens.holding = true; }
  if (S.turn && S.turn.kind === 'peek') S.turn = null;
  try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
  lensPointer(e, 'move');
  requestDraw();
}
function lensRightUp() {
  lens.rightDown = false;
  if (lens.holding) { lens.holding = false; lens.show = lens.latched; drawLens(); requestDraw(); }
}
function lensPointer(e, kind) {
  const [sx, sy] = stageXY(e);
  lens.touch = isTouch(e);
  if (kind === 'up') {
    if (lens.touch && lens.holding) {
      lens.holding = false; lens.show = lens.latched;
      if (!lens.told) { lens.told = true; toast('돋보기의 글자 크기와 줄 수를 바꿀 수 있습니다.', 6000, { label: '조절하기', fn: () => { const { bx, by } = lens; setLens(true); lens.bx = bx; lens.by = by; lens.show = true; placeLensWindow(); drawLens(); } }); }
    }
    drawLens(); return;
  }
  if (kind === 'down') {
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
  } else if (lens.touch && e.buttons === 0) return;
  lens.sx = sx; lens.sy = sy;
  const b = screenToBook(sx, sy);
  lens.bx = b.x; lens.by = b.y; lens.exact = false;
  const W = S.W, H = S.H, m = 40;
  const minX = S.mode === 'double' ? -W : 0;
  lens.show = b.x > minX - m && b.x < W + m && b.y > -m && b.y < H + m;
  lens.placed = true;
  drawLens();
}
// 커서가 있는 쪽(두 쪽 모드에서는 왼쪽/오른쪽)
function lensTarget() {
  const v = view();
  if (S.mode === 'double' && ((lens.bx < 0 && v.left) || !v.right)) return [v.left, -S.W];
  return [v.right, 0];
}
// 본문 글줄의 가로 범위, 줄 간격, 줄마다의 세로 위치(0..1 비율)를 글자 정보에서 구함
function pageLayout(n) {
  const d = textData.get(n);
  if (!d) { if (n && S.pdf) getText(n).then(() => drawLens()).catch(() => {}); return null; }
  if (d.layout !== undefined) return d.layout;
  const its = d.items.filter((it) => it.u1 - it.u0 > 0.004 && it.v1 > it.v0);
  if (its.length < 3) return (d.layout = null);
  let u0 = 1, u1 = 0;
  for (const it of its) { u0 = Math.min(u0, it.u0); u1 = Math.max(u1, it.u1); }
  const hs = its.map((it) => it.v1 - it.v0).sort((a, b) => a - b);
  const h = hs[hs.length >> 1];
  const cs = its.map((it) => (it.v0 + it.v1) / 2).sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < cs.length; i++) { const g = cs[i] - cs[i - 1]; if (g > h * 0.5 && g < h * 3) gaps.push(g); }
  gaps.sort((a, b) => a - b);
  const lh = gaps.length ? gaps[gaps.length >> 1] : h * 1.7;
  // 줄 묶기: 세로 위치가 글자 높이의 절반 안쪽이면 같은 줄
  const lines = [];
  let grp = [cs[0]];
  for (let i = 1; i <= cs.length; i++) {
    if (i < cs.length && cs[i] - grp[grp.length - 1] < h * 0.5) { grp.push(cs[i]); continue; }
    lines.push(grp.reduce((a, b) => a + b, 0) / grp.length);
    if (i < cs.length) grp = [cs[i]];
  }
  return (d.layout = { u0: clamp(u0 - 0.008), u1: clamp(u1 + 0.008), lh, lines });
}
// ↑ ↓ : 돋보기를 한 줄씩 움직임. 쪽 끝에 닿으면 옆 쪽 / 다음 쪽으로
function lensMoveLine(dir) {
  const v = view();
  const [n] = lensTarget();
  const Lo = pageLayout(n);
  const cur = lens.by / S.H;
  const lines = Lo && Lo.lines;
  if (!lines || !lines.length) { lens.by = clamp(lens.by + dir * (Lo ? Lo.lh : 0.034) * S.H, 0, S.H); }
  else {
    const t = dir > 0 ? lines.find((y) => y > cur + 0.003) : [...lines].reverse().find((y) => y < cur - 0.003);
    if (t != null) lens.by = t * S.H;
    else if (S.mode === 'double' && dir > 0 && n === v.left && v.right) { lens.bx = S.W / 2; lensToLine('first'); }
    else if (S.mode === 'double' && dir < 0 && n === v.right && v.left) { lens.bx = -S.W / 2; lensToLine('last'); }
    else if (canTurn(dir)) { lens.after = dir > 0 ? 'first' : 'last'; go(dir); return; }
    else { edgeNotice(dir); return; }
  }
  lens.show = true;
  placeLensWindow();
  drawLens();
}
function lensToLine(which) {
  const [n] = lensTarget();
  const Lo = pageLayout(n);
  const lines = Lo && Lo.lines;
  lens.by = lines && lines.length ? (which === 'last' ? lines[lines.length - 1] : lines[0]) * S.H : (which === 'last' ? S.H * 0.85 : S.H * 0.12);
}
// 쪽을 넘긴 뒤 돋보기를 새 쪽의 첫 줄(또는 마지막 줄)에 놓음
function lensAfterTurn() {
  if (!lens.after || !lensActive()) { lens.after = null; return; }
  const which = lens.after; lens.after = null;
  const v = view();
  if (S.mode === 'double') lens.bx = (which === 'first' ? (v.left ? -S.W / 2 : S.W / 2) : (v.right ? S.W / 2 : -S.W / 2));
  else lens.bx = S.W / 2;
  const [n] = lensTarget();
  if (!textData.get(n) && n) getText(n).then(() => { lensToLine(which); placeLensWindow(); drawLens(); }).catch(() => {});
  lensToLine(which);
  lens.show = true;
  placeLensWindow();
}
function drawLens() {
  const busy = S.turn && S.turn.kind !== 'peek';
  const visible = lensActive() && lens.show && !!S.pdf && !busy;
  canvas.classList.toggle('lens', visible && !lens.touch);
  if (!visible) { lensEl.hidden = true; return; }
  const [n, x0] = lensTarget();
  if (!n) { lensEl.hidden = true; return; }
  const W = S.W, H = S.H, dpr = S.dpr, zk = Z.k;
  const Lo = pageLayout(n) || { u0: 0.07, u1: 0.93, lh: 0.034, lines: null };
  // 가로: 한 줄 전체가 들어가도록 배율을 정함 · 세로: 지정한 줄 수만큼
  const pad = W * 0.012;
  const contentW = (Lo.u1 - Lo.u0) * W + pad * 2;
  const maxW = S.cw - 16;
  // 기본 배율 = 한 줄이 꼭 맞는 크기. 글자 크기(lens.scale)로 더 키우거나 줄임
  const fitZ = clamp(maxW / contentW, 1.15 * zk, 4.5 * zk);
  const zGoal = clamp(fitZ * lens.scale, 1.05, 12);
  lens.z = zGoal;
  // 처음 켰을 때·쪽이 바뀌었을 때·움직임 줄이기에서는 바로, 그 밖에는 부드럽게
  const wasHidden = lensEl.hidden, now = performance.now(), vw = view();
  const vkey = [S.docId, vw.left, vw.right, S.W, S.H, zk].join();
  const glued = !wasHidden && !CFG.reduceMotion && lens.vis && lens.vis.key === vkey;
  if (!glued) lens.vis = { key: vkey, z: zGoal, t: 0 };
  const dt = lens.vis.t ? Math.min(60, now - lens.vis.t) : 16;
  lens.vis.t = now;
  const z = (lens.vis.z *= Math.pow(zGoal / lens.vis.z, ease(dt, 70)));
  const lw = Math.min(maxW, contentW * fitZ);
  const lineH = Lo.lh * H * z;
  lens.room = Math.max(1, Math.floor(S.ch * 0.75 / (Lo.lh * H * zGoal) - 0.35));
  const lh = clamp(lens.lines * lineH + lineH * 0.35, 48, S.ch * 0.75);
  // 가로: 한 줄이 다 들어가면 가운데 고정, 넘치면 마우스 좌우 위치를 따라 줄을 훑음
  const cL = x0 + Lo.u0 * W - pad;
  const hv = lw / 2 / z;
  let cxB = cL + contentW / 2;
  if (contentW > hv * 2) cxB = cL + hv + clamp((lens.bx - cL) / contentW) * (contentW - 2 * hv);
  const goalX = cxB;
  // 세로: 마우스를 그대로 따라가되, 손 떨림(몇 px)은 무시함. 글줄에 억지로 맞추지 않아 글이 튀지 않는다
  const slack = lens.exact ? 0 : 2.5 / zk;
  if (!glued) lens.ty = lens.by;
  else lens.ty = clamp(lens.ty, lens.by - slack, lens.by + slack);
  // 목표 위치로 미끄러지듯 다가감
  const fp = glued ? ease(dt, lens.exact ? 110 : 55) : 1;
  const V = lens.vis;
  V.cx = glued ? V.cx + (cxB - V.cx) * fp : cxB;
  V.cy = glued ? V.cy + (lens.ty - V.cy) * fp : lens.ty;
  cxB = V.cx;
  const cyB = V.cy;
  // 손가락으로 쓸 때는 손가락에 가리지 않도록 위쪽에 띄움
  const sy = bookToScreen(0, cyB)[1];
  const top = clamp(sy - lh / 2 - (lens.touch ? lh / 2 + 50 : 0), 4, S.ch - lh - 4);
  const moving = Math.abs(lens.ty - V.cy) * zk > 0.15 || Math.abs(goalX - V.cx) * z > 0.3 || Math.abs(zGoal / z - 1) > 0.002;
  if (moving) { if (!lens.raf) lens.raf = requestAnimationFrame(() => { lens.raf = 0; drawLens(); }); } else V.t = 0;
  lensEl.hidden = false;
  lensEl.style.width = lw + 'px'; lensEl.style.height = lh + 'px';
  lensEl.style.left = (S.cw - lw) / 2 + 'px';
  lensEl.style.top = top + 'px';
  // 조절 막대가 돋보기 글을 가리지 않게 위·아래로 비켜남
  if (lens.latched) {
    const low = document.body.classList.contains('lens-low'), h = lens.barH || 66;
    if (!low && top < h) document.body.classList.add('lens-low'); else if (low && top > h + 12 && top + lh > S.ch - h) document.body.classList.remove('lens-low');
  }
  // 배율/줄 수 표시는 바뀔 때만 잠깐 보여 줌 (글자를 가리지 않도록)
  const label = `${lens.lines}줄 · ${z.toFixed(1)}×`;
  if (wasHidden || lensZoomEl.textContent !== label) {
    lensZoomEl.textContent = label;
    lensZoomEl.classList.add('show');
    clearTimeout(lens.labelTimer);
    lens.labelTimer = setTimeout(() => lensZoomEl.classList.remove('show'), 1300);
  }
  const pw = Math.round(lw * dpr), ph = Math.round(lh * dpr);
  for (const cv of [lensCv, lensHl]) if (cv.width !== pw || cv.height !== ph) { cv.width = pw; cv.height = ph; }
  const c = lensCv.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.fillStyle = '#3a2c21'; c.fillRect(0, 0, lw, lh);
  c.imageSmoothingQuality = 'high';
  const v = view();
  const toL = (bx, by) => [(bx - cxB) * z + lw / 2, (by - cyB) * z + lh / 2];
  for (const [pn, px0] of [[v.left, -W], [v.right, 0]]) {
    if (!pn) continue;
    const [lx, ly] = toL(px0, 0);
    const src = hiFor(pn);
    if (src) c.drawImage(src, lx, ly, W * z, H * z);
    else { c.fillStyle = '#fdfcf8'; c.fillRect(lx, ly, W * z, H * z); }
  }
  if (S.mode === 'double' && v.left && v.right) {
    const [sx] = toL(0, 0);
    const g = c.createLinearGradient(sx - 30 * z, 0, sx + 30 * z, 0);
    g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(0.5, 'rgba(0,0,0,.22)'); g.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = g; c.fillRect(sx - 30 * z, 0, 60 * z, lh);
  }
  const hc = lensHl.getContext('2d');
  hc.setTransform(1, 0, 0, 1, 0, 0); hc.clearRect(0, 0, pw, ph);
  hc.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawMarks(hc, toL, true);
  drawFind(hc, toL);
  drawHighlight(hc, (bx, by) => toL(bx, by));
}
$('#lensBtn').addEventListener('click', () => setLens(!lens.latched));

/* ------------------------------------------------------- 소리 내어 읽기 */
const synth = window.speechSynthesis;
const textCache = new Map();   // page -> Promise<data>
const textData = new Map();    // page -> data (동기 접근용)
const RD = { on: false, paused: false, queue: [], idx: 0, token: 0, current: null, rate: 1, voice: null };
const ttsEl = $('#tts'), ttsText = $('#ttsText'), ttsPlay = $('#ttsPlay');
const ICON_PAUSE = '<svg viewBox="0 0 24 24"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';
const ICON_PLAY = '<svg viewBox="0 0 24 24"><path d="M7 5l12 7-12 7z"/></svg>';
const ttsReserve = () => 62 * (CFG.ui || 1);

function getText(n) {
  let p = textCache.get(n);
  if (!p) { p = extractText(n); textCache.set(n, p); p.catch(() => textCache.delete(n)); }
  return p;
}
async function extractText(n) {
  const id = S.docId;
  const page = await S.pdf.getPage(n);
  const tc = await page.getTextContent();
  const vp = page.getViewport({ scale: 1 });
  // 페이지가 책 칸 안에 어떻게 맞춰졌는지(여백) 계산 → 0..1 좌표로 정규화
  await cropCheck(page);
  const { bw, bh, ox, oy } = pageFit(vp, n);
  let str = '';
  const items = [];
  for (const it of tc.items) {
    if (typeof it.str !== 'string') continue;
    const s = str.length;
    str += it.str;
    if (it.str.trim()) {
      const tx = pdfjsLib.Util.transform(vp.transform, it.transform);
      const fh = Math.hypot(tx[2], tx[3]);
      const x = tx[4], y = tx[5];
      const w = it.width * (vp.scale || 1);
      items.push({ s, e: str.length,
        u0: (ox + x) / bw, u1: (ox + x + w) / bw,
        v0: (oy + y - fh * 0.92) / bh, v1: (oy + y + fh * 0.22) / bh });
    }
    if (it.hasEOL) str += '\n';
  }
  const data = { str, items, sents: splitSentences(str) };
  if (id === S.docId) textData.set(n, data);
  return data;
}
function splitSentences(str) {
  const out = [];
  let s = 0, lineStart = 0;
  const push = (e) => {
    const text = str.slice(s, e).replace(/\s+/g, ' ').trim();
    // 쪽 번호처럼 숫자뿐인 줄은 건너뜀
    if (text && /[\p{L}\p{N}]/u.test(text) && !/^[\d\s\-–—./]+$/.test(text)) out.push({ s, e, text });
    s = e;
  };
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const numDot = ch === '.' && /\d/.test(str[i - 1] || '') && i + 1 < str.length && str[i + 1] !== '\n';
    if (!numDot && /[.!?。！？…]/.test(ch) && (i + 1 >= str.length || /[\s"'”’)\]」』]/.test(str[i + 1]))) {
      let j = i + 1;
      while (j < str.length && /["'”’)\]」』]/.test(str[j])) j++;
      push(j); i = j - 1;
    } else if (ch === '\n') {
      // 짧은 한 줄(제목, 쪽 번호 등)은 따로 읽음
      if (s >= lineStart && i - lineStart < 30) push(i + 1);
      lineStart = i + 1;
    } else if (i - s > 200 && /\s/.test(ch)) push(i + 1);
  }
  push(str.length);
  return out;
}

function pickVoices() {
  if (!synth) return;
  const voices = synth.getVoices();
  if (!voices.length) return;
  const sel = $('#ttsVoice');
  const ko = voices.filter((v) => /^ko/i.test(v.lang));
  const rest = voices.filter((v) => !/^ko/i.test(v.lang));
  const saved = localStorage.getItem('reader.voice');
  sel.innerHTML = '';
  for (const v of [...ko, ...rest]) {
    const o = document.createElement('option');
    o.value = v.name;
    o.textContent = v.name.replace(/^Microsoft\s+/, '').replace(/\s*-\s*Korean.*$/i, '') + (ko.includes(v) ? '' : ` (${v.lang})`);
    sel.appendChild(o);
  }
  const best = voices.find((v) => v.name === saved)
    || ko.find((v) => /natural|online/i.test(v.name)) || ko.find((v) => /google/i.test(v.name)) || ko[0] || voices[0];
  RD.voice = best; sel.value = best.name;
}
if (synth) { pickVoices(); synth.addEventListener('voiceschanged', pickVoices); }
RD.rate = parseFloat(localStorage.getItem('reader.rate')) || 1;
$('#ttsRate').value = String(RD.rate);

function setCaption(t) { ttsText.textContent = t; }
function updateTtsUi() {
  if (ttsEl.hidden === RD.on) { ttsEl.hidden = !RD.on; document.body.classList.toggle('tts-on', RD.on); layout(); }
  setPressed($('#readBtn'), RD.on);
  ttsPlay.innerHTML = RD.paused ? ICON_PLAY : ICON_PAUSE;
}
function toggleReading() {
  if (!S.pdf) return;
  if (!synth) { toast('이 브라우저는 음성 읽기를 지원하지 않습니다.'); return; }
  if (!RD.on) startReading();
  else if (RD.paused) resumeReading();
  else pauseReading();
}
function startReading() {
  RD.on = true; RD.paused = false;
  if (!RD.voice) pickVoices();
  updateTtsUi();
  readView();
}
function stopReading() {
  if (!RD.on) return;
  RD.on = false; RD.paused = false; RD.token++; RD.current = null;
  synth && synth.cancel();
  updateTtsUi(); requestDraw();
}
function pauseReading() { RD.paused = true; RD.token++; synth.cancel(); updateTtsUi(); }
function resumeReading() { RD.paused = false; updateTtsUi(); speakNext(RD.token); }
function restartSentence() { if (RD.on && !RD.paused) { RD.token++; synth.cancel(); speakNext(RD.token); } }
// , . : 앞 / 다음 문장
function sentenceStep(d) {
  if (!RD.on || !RD.queue.length) return;
  RD.idx = clamp(RD.idx + d, 0, RD.queue.length - 1);
  RD.paused = false; RD.token++; synth.cancel(); updateTtsUi();
  speakNext(RD.token);
}

function onViewChange() {
  closePop();
  if (ANN.tool) for (const p of visiblePages()) getText(p).catch(() => {});
  lensAfterTurn();
  if (RD.on) { RD.paused = false; updateTtsUi(); readView(); }
  if (lensActive()) drawLens();
  if (!$('#side').hidden) { markTocCurrent(); renderBookmarks(); }
  savePos();
}
async function readView() {
  const tok = ++RD.token;
  synth.cancel();
  RD.current = null; RD.queue = []; RD.idx = 0;
  setCaption('글자를 찾는 중…');
  const v = view();
  const q = [];
  for (const p of [v.left, v.right]) {
    if (!p) continue;
    let d;
    try { d = await getText(p); } catch (err) { console.warn(err); continue; }
    if (tok !== RD.token) return;
    for (const s of d.sents) q.push({ page: p, ...s });
  }
  if (tok !== RD.token) return;
  RD.queue = q; RD.idx = 0;
  if (!q.length) {
    // 앞쪽 몇 쪽을 미리 살펴 글자가 전혀 없으면(스캔 PDF) 넘기지 않고 바로 알림
    const f = firstVisible();
    let any = false;
    for (let p = f + 1; p <= Math.min(S.n, f + 6) && !any; p++) {
      const d = await getText(p).catch(() => null);
      if (tok !== RD.token) return;
      if (d && d.sents.length) any = true;
    }
    if (!any) {
      stopReading();
      toast('이 쪽부터는 읽을 글자가 없습니다. 스캔한 이미지로만 된 PDF는 소리 내어 읽을 수 없습니다.', 7000);
      return;
    }
    setCaption('(읽을 글자가 없는 쪽입니다 · 다음 쪽으로 넘깁니다)');
    setTimeout(() => { if (tok === RD.token && RD.on && !RD.paused) advanceView(tok); }, 900);
    return;
  }
  speakNext(tok);
}
function speakNext(tok) {
  if (tok !== RD.token || !RD.on || RD.paused) return;
  if (RD.idx >= RD.queue.length) { advanceView(tok); return; }
  const it = RD.queue[RD.idx];
  RD.current = it;
  setCaption(it.text);
  lensFollow(it);
  requestDraw();
  const u = new SpeechSynthesisUtterance(it.text);
  if (RD.voice) { u.voice = RD.voice; u.lang = RD.voice.lang; } else u.lang = 'ko-KR';
  u.rate = RD.rate;
  u.onend = () => { if (tok !== RD.token) return; RD.idx++; speakNext(tok); };
  u.onerror = (ev) => {
    if (tok !== RD.token || ev.error === 'interrupted' || ev.error === 'canceled') return;
    console.warn('speech error', ev.error);
    if (ev.error === 'not-allowed') { stopReading(); toast('브라우저가 음성 재생을 막았습니다. 읽기 버튼을 다시 눌러 주세요.'); return; }
    RD.idx++; speakNext(tok);
  };
  synth.speak(u);
}
// 돋보기가 켜져 있으면 읽는 문장의 첫 줄로 따라감
function lensFollow(it) {
  if (!CFG.lensFollow || !lensActive() || lens.holding) return;
  const d = textData.get(it.page);
  const v = view();
  if (!d) return;
  const first = d.items.find((x) => x.e > it.s && x.s < it.e);
  if (!first) return;
  const x0 = it.page === v.left ? -S.W : 0;
  lens.bx = x0 + ((first.u0 + first.u1) / 2) * S.W;
  lens.by = ((first.v0 + first.v1) / 2) * S.H;
  lens.show = true;
  placeLensWindow();
  drawLens();
}
function advanceView(tok) {
  if (tok !== RD.token || !RD.on) return;
  RD.current = null; requestDraw();
  if (!canTurn(1)) { stopReading(); toast('끝까지 읽었습니다.'); return; }
  if (S.turn && S.turn.kind === 'drag') { setTimeout(() => advanceView(tok), 400); return; }
  setCaption('다음 쪽으로 넘깁니다…');
  autoFlip(1);   // 넘김이 끝나면 onViewChange()가 다음 쪽을 읽기 시작
}

// 지금 읽는 문장을 형광펜처럼 칠함 (화면 / 돋보기 공용)
function drawHighlight(c, toScreen) {
  const cur = RD.current;
  if (!RD.on || !cur || (S.turn && S.turn.kind !== 'peek')) return;
  const d = textData.get(cur.page);
  const v = view();
  const x0 = cur.page === v.right ? 0 : cur.page === v.left ? -S.W : null;
  if (!d || x0 === null) return;
  const dark = (THEMES[CFG.theme] || THEMES.paper).dark;
  c.save();
  c.fillStyle = dark ? 'rgba(150, 105, 20, 0.85)' : 'rgba(255, 205, 60, 0.55)';
  for (const it of d.items) {
    if (it.e <= cur.s || it.s >= cur.e) continue;
    const len = Math.max(1, it.e - it.s);
    const a = clamp((cur.s - it.s) / len), b = clamp((cur.e - it.s) / len);
    const u0 = it.u0 + (it.u1 - it.u0) * a, u1 = it.u0 + (it.u1 - it.u0) * b;
    const [sx0, sy0] = toScreen(x0 + u0 * S.W, it.v0 * S.H);
    const [sx1, sy1] = toScreen(x0 + u1 * S.W, it.v1 * S.H);
    c.fillRect(sx0, sy0, sx1 - sx0, sy1 - sy0);
  }
  c.restore();
}
function drawOverlay() {
  octx.setTransform(1, 0, 0, 1, 0, 0);
  octx.clearRect(0, 0, ov.width, ov.height);
  octx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0);
  drawMarks(octx, bookToScreen, false);
  drawFind(octx, bookToScreen);
  drawLinks(octx);
  drawHighlight(octx, bookToScreen);
  updateRibbon();
}

$('#readBtn').addEventListener('click', toggleReading);
ttsPlay.addEventListener('click', toggleReading);
$('#ttsPrev').addEventListener('click', () => sentenceStep(-1));
$('#ttsNext').addEventListener('click', () => sentenceStep(1));
$('#ttsStop').addEventListener('click', stopReading);
$('#ttsRate').addEventListener('change', (e) => {
  RD.rate = parseFloat(e.target.value) || 1;
  localStorage.setItem('reader.rate', RD.rate);
  restartSentence();
});
$('#ttsVoice').addEventListener('change', (e) => {
  RD.voice = synth.getVoices().find((v) => v.name === e.target.value) || RD.voice;
  localStorage.setItem('reader.voice', e.target.value);
  restartSentence();
});
window.addEventListener('beforeunload', () => synth && synth.cancel());

/* ------------------------------------------------ 형광펜 · 밑줄 · 메모 ---
 * 표시 하나 = { id, p:쪽, t:'hl'|'ul'|'box'|'memo'|'ink'(손글씨: 아래 따로 설명), c:'y'|'g'|'p'|'b', r:[[u0,v0,u1,v1]…], x,y(메모 핀), q:칠한 글, n:메모, d:만든 때, m:고친 때 }
 * 좌표는 글자 정보(textData)와 같은 0..1 비율. 종이 텍스처에 직접 칠하므로(paintMarks) 넘길 때도 종이와 함께 말린다.
 * 새로 칠한 표시는 텍스처가 다시 그려질 때까지 위에 겹친 캔버스(#ov)에 먼저 보인다. */
const COLORS = {
  y: { name: '노랑', hl: [255, 226, 80], ul: [222, 150, 0], scr: 'rgba(62,50,0,1)' },
  g: { name: '초록', hl: [160, 238, 140], ul: [40, 150, 60], scr: 'rgba(15,98,35,.95)' },
  p: { name: '분홍', hl: [255, 168, 204], ul: [222, 50, 130], scr: 'rgba(125,20,72,.95)' },
  b: { name: '파랑', hl: [150, 210, 255], ul: [30, 110, 215], scr: 'rgba(10,70,135,.95)' },
};
const KINDS = { hl: '형광펜', ul: '밑줄', box: '영역', memo: '메모', ink: '손글씨' };
const css = (c) => `rgb(${c.join(',')})`;
const ANN = { list: [], key: '', fp: '', tool: null, color: COLORS[localStorage.getItem('reader.annColor')] ? localStorage.getItem('reader.annColor') : 'y',
  ink: ['k', 'b', 'r'].includes(localStorage.getItem('reader.inkColor')) ? localStorage.getItem('reader.inkColor') : 'k',
  inkW: +localStorage.getItem('reader.inkW') || 0.0028, last: localStorage.getItem('reader.annTool') || 'hl',
  drag: null, edit: null, undo: [], redo: [], ver: new Map(), rev: 0, at: 0, timer: 0, reserve: 0, hinted: false, full: false };
const annCtl = $('#annCtl'), annPop = $('#annPop'), annText = $('#annText'), notesEl = $('#notes');
const markOf = (id) => ANN.list.find((m) => m.id === id);
const marksOn = (n) => ANN.list.filter((m) => m.p === n);
const topOf = (m) => (m.t === 'memo' ? m.y : m.t === 'ink' ? 0 : Math.min(...m.r.map((r) => r[1])));
const byPos = (a, b) => a.p - b.p || topOf(a) - topOf(b);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const annDark = () => (THEMES[CFG.theme] || THEMES.paper).dark;

/* 표시 보관함(IndexedDB): 쪽마다 한 묶음 { k:책, p:쪽, marks:[…] }.
 * 손글씨는 양이 많아 localStorage(약 5MB, 같은 주소의 다른 앱과 나눠 씀)에 담을 수 없다.
 * 쓰는 도중 창이 닫힐 때를 대비해, 아직 못 쓴 묶음은 잠깐 localStorage(reader.annWal:…)에 적어 두었다가 다음에 옮긴다. */
const Marks = (() => {
  let dbp = null, running = null, writing = [];
  const pend = new Map(), WAL = 'reader.annWal:', mine = WAL + newId();
  const open = () => dbp || (dbp = new Promise((res) => {
    let t = 0;
    const end = (db) => { clearTimeout(t); res(db); };
    try {
      const q = indexedDB.open('bookshelf-marks', 1);
      t = setTimeout(() => end(null), 5000);
      q.onupgradeneeded = () => q.result.createObjectStore('pages', { keyPath: ['k', 'p'] });
      q.onsuccess = () => { const db = q.result; db.onversionchange = () => { db.close(); dbp = null; }; db.onclose = () => { dbp = null; }; end(db); };
      q.onerror = () => end(null);
    } catch (_) { end(null); }
  }));
  // 아이패드는 뒤로 보낸 사이 연결이 끊기는 일이 있어 한 번 다시 열어 봄
  async function tx(mode, fn) {
    for (let i = 0; ; i++) {
      const db = await open();
      if (!db) { dbp = null; api.down = true; throw new Error('no db'); }
      try {
        const out = await new Promise((res, rej) => {
          const t = db.transaction('pages', mode), q = fn(t.objectStore('pages'));
          t.oncomplete = () => res(q && q.result);
          t.onabort = t.onerror = () => rej(t.error || new Error('abort'));
        });
        api.down = false;
        return out;
      } catch (err) {
        if (i || (err && err.name === 'QuotaExceededError')) throw err;
        try { db.close(); } catch (_) { /* 이미 끊김 */ }
        dbp = null;
      }
    }
  }
  const write = (st, r) => { if (r.marks.length) st.put(r); else st.delete([r.k, r.p]); };
  async function run() {
    let ok = true;
    while (pend.size && ok) {
      writing = [...pend.entries()]; pend.clear();
      try {
        await tx('readwrite', (st) => { for (const [, r] of writing) write(st, r); });
        const by = {};
        for (const [, r] of writing) (by[r.k] = by[r.k] || []).push(r.p);
        for (const k of Object.keys(by)) try { localStorage.setItem('reader.annPing', JSON.stringify({ k, p: by[k], t: newId() })); } catch (_) { /* 다른 탭 알림일 뿐 */ }
      } catch (err) {
        ok = false; console.warn('marks save failed', err);
        for (const [id, r] of writing) if (!pend.has(id)) pend.set(id, r);     // 다음에 다시 시도
      }
      writing = [];
    }
    running = null;
    if (ok) try { localStorage.removeItem(mine); } catch (_) { /* 무시 */ }
    api.onresult(ok);
    return ok;
  }
  const flush = () => running || (pend.size ? (running = run()) : Promise.resolve(true));
  async function recover() {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(WAL) && k !== mine) keys.push(k); }
    for (const k of keys) {
      let a = null;
      try { a = JSON.parse(localStorage.getItem(k)); } catch (_) { /* 깨진 기록은 버림 */ }
      if (Array.isArray(a)) await tx('readwrite', (st) => { for (const r of a) if (r && typeof r.k === 'string' && r.p > 0 && Array.isArray(r.marks)) write(st, r); });
      localStorage.removeItem(k);
    }
  }
  const api = {
    down: false, onresult() {},
    put(k, p, marks) { pend.set(k + '\n' + p, { k, p, marks }); flush(); },
    flush,
    async load(k) {
      await flush();
      try {
        await recover();
        return (await tx('readonly', (st) => st.getAll(IDBKeyRange.bound([k, 0], [k, 1e9])))).flatMap((r) => r.marks);
      } catch (err) { console.warn('marks load failed', err); api.down = true; return []; }
    },
    async all() { await recover(); return tx('readonly', (st) => st.getAll()).then((a) => a || []); },
    guard() {
      const a = [...new Map([...writing, ...pend]).values()];
      if (a.length) try { localStorage.setItem(mine, JSON.stringify(a)); } catch (_) { /* 자리가 없으면 어쩔 수 없음 */ }
    },
  };
  window.addEventListener('beforeunload', () => api.guard());
  return api;
})();
Marks.onresult = (ok) => {
  if (ok) { ANN.full = false; return; }
  if (Marks.down) { saveOld(); return; }
  if (!ANN.full) toast('저장 공간이 부족해 표시를 저장하지 못했습니다. 목록에서 "표시 파일로 저장"을 눌러 주세요.', 8000);
  ANN.full = true;
};
/* 저장: 바뀔 때마다 바로, 바뀐 쪽만 */
function annSave(pages) {
  if (!ANN.key) return;
  if (WEB_VER && !ANN.kept && navigator.storage && navigator.storage.persist) { ANN.kept = true; navigator.storage.persist().catch(() => {}); }   // 브라우저가 임의로 지우지 않게 부탁
  if (Marks.down) saveOld();
  else for (const p of pages) Marks.put(ANN.key, p, marksOn(p).map(toFull));
  if (!stamp(BK_NEED)) setStamp(BK_NEED, Date.now());
}
// 보관함을 쓸 수 없는 브라우저: 예전처럼 localStorage 에 (다음에 보관함이 열리면 옮겨짐)
function saveOld() {
  try {
    if (ANN.list.length) localStorage.setItem(ANN.key, JSON.stringify(ANN.list.map(toFull)));
    else localStorage.removeItem(ANN.key);
    ANN.full = false;
  } catch (_) {
    if (!ANN.full) toast('브라우저 저장 공간이 부족해 표시를 저장하지 못했습니다. 목록에서 "표시 파일로 저장"을 눌러 주세요.', 8000);
    ANN.full = true;
  }
}
// 다른 곳에서 온 표시(파일·저장소)는 형식을 확인하고 받아들임
function cleanMark(m, pages = S.n) {
  if (!m || typeof m !== 'object' || !Object.hasOwn(KINDS, m.t)) return null;
  const set = m.t === 'ink' ? INKS : COLORS;
  const f = (v) => (Number.isFinite(v) ? clamp(v) : null);
  const o = { id: String(m.id || newId()).slice(0, 40), p: Math.round(m.p), t: m.t, c: Object.hasOwn(set, m.c) ? m.c : Object.keys(set)[0],
    n: String(m.n || '').slice(0, 5000), q: String(m.q || '').slice(0, 1000), d: +m.d || Date.now(), m: +m.m || +m.d || Date.now() };
  if (!(o.p >= 1 && o.p <= pages)) return null;
  if (m.t === 'memo') { o.x = f(m.x); o.y = f(m.y); return o.x == null || o.y == null ? null : o; }
  if (m.t === 'ink') {
    const s = Array.isArray(m.s) ? m.s.slice(0, INK_MAX + 6) : [];
    if (!s.length || s.length % 3 || !s.every(Number.isFinite)) return null;
    o.w = Number.isFinite(m.w) ? clamp(m.w, 0.0004, 0.03) : INK_W[1];
    o.s = s.map((v, i) => Math.round(i % 3 === 2 ? clamp(v, 10, 300) : clamp(v, 0, IQ)));
    return o;
  }
  o.r = (Array.isArray(m.r) ? m.r : []).slice(0, 400).map((r) => (Array.isArray(r) ? r.slice(0, 4).map(f) : []))
    .filter((r) => r.length === 4 && !r.includes(null) && r[2] > r[0] && r[3] > r[1]);
  return o.r.length ? o : null;
}
const annKey = (fp, size, n) => `reader.ann:${fp}|${size || 0}|${n}`;
const cleanAll = (a) => a.map((m) => cleanMark(m)).filter(Boolean);
function annLoad(fp, size, saved) {
  ANN.key = annKey(fp, size, S.n);
  ANN.fp = fp; ANN.undo = []; ANN.redo = []; ANN.ver.clear(); ANN.drag = null;
  ANN.list = cleanAll(saved).map(toView);
  // 예전 판(또는 보관함을 못 쓰던 때)이 localStorage 에 남긴 표시를 옮김. 옮겨진 것을 확인한 뒤에만 지움
  let old = [];
  try { old = JSON.parse(localStorage.getItem(ANN.key) || '[]'); } catch (_) { /* 깨진 기록 */ }
  if (!Array.isArray(old)) old = [];
  const ops = mergeMarks(old);
  if (ops.length) annDo(ops, true); else annChanged(null, true);
  if (old.length && !Marks.down) moveOld(ANN.key, cleanAll(old).map((m) => m.id));
  cropMarks();
}
async function moveOld(key, ids) {
  if (!(await Marks.flush())) return;
  const have = new Set((await Marks.load(key)).map((m) => m.id));
  if (!Marks.down && ids.every((id) => have.has(id))) localStorage.removeItem(key);
}
// 다른 탭에서 같은 책을 고쳤을 때
window.addEventListener('storage', (e) => { if (e.key === 'reader.annPing' && e.newValue) annSync(e.newValue); });
async function annSync(ping) {
  let j = null;
  try { j = JSON.parse(ping); } catch (_) { return; }
  if (!j || j.k !== ANN.key) return;
  const busy = () => ANN.edit || ANN.drag, later = () => setTimeout(() => annSync(ping), 700);
  if (busy()) { later(); return; }
  const got = await Marks.load(j.k);
  if (j.k !== ANN.key || Marks.down) return;
  if (busy()) { later(); return; }
  const pages = new Set(ANN.list.map((m) => m.p));
  ANN.list = cleanAll(got).map(toView); ANN.undo = []; ANN.redo = [];
  for (const m of ANN.list) pages.add(m.p);
  annChanged(pages, true); cropMarks();
}

const bumpPage = (p) => ANN.ver.set(p, (ANN.ver.get(p) || 0) + 1);
const annVer = (p) => ANN.ver.get(p) || 0;
// 텍스처를 다시 그릴 때인지: 연달아 칠하는 동안에는 잠깐 미룸 (느린 쪽에서 끊기지 않도록)
function annStale(n, e) {
  if (ANN.drag && ANN.drag.kind === 'ink') return false;      // 쓰는 도중에는 합치지 않음 (끊김 방지)
  return (e.ver || 0) !== annVer(n) && performance.now() >= ANN.at;
}
function annChanged(pages, soon) {
  ANN.rev++;
  for (const p of pages || []) bumpPage(p);
  ANN.at = soon ? 0 : performance.now() + 700;
  clearTimeout(ANN.timer);
  if (!soon) ANN.timer = setTimeout(requestDraw, 720);
  updateAnnUi();
  requestDraw();
}
/* 바꾸기(되돌리기 가능): ops = [{ id, a:이전, b:이후 }] */
function annDo(ops, keep) {
  const pages = new Set(); let soon = false;
  const all = new Map(ANN.list.map((m) => [m.id, m]));        // 획이 수천 개여도 느려지지 않게
  for (const { id, a, b } of ops) {
    if (b) all.set(id, JSON.parse(JSON.stringify(b))); else all.delete(id);
    if (a) { pages.add(a.p); soon = true; }
    if (b) pages.add(b.p);
  }
  ANN.list = [...all.values()];
  if (!keep) { ANN.undo.push(JSON.parse(JSON.stringify(ops))); if (ANN.undo.length > 200) ANN.undo.shift(); ANN.redo = []; }
  annSave(pages); annChanged(pages, soon);
}
const invert = (ops) => ops.map(({ id, a, b }) => ({ id, a: b, b: a })).reverse();
function annUndo(redo) {
  closePop();
  const from = redo ? ANN.redo : ANN.undo, to = redo ? ANN.undo : ANN.redo;
  const ops = from.pop();
  if (!ops) { toast(redo ? '다시 할 표시가 없습니다.' : '되돌릴 표시가 없습니다.', 1600); return; }
  to.push(ops);
  annDo(redo ? ops : invert(ops), true);
  const p = (ops[0].b || ops[0].a).p;
  if (!visiblePages().includes(p)) jump(p);
}
function annDelete(id) {
  const m = markOf(id); if (!m) return;
  if (ANN.edit && ANN.edit.id === id) { ANN.edit = null; annPop.hidden = true; clearTimeout(ANN.saveTimer); }
  annDo([{ id, a: m, b: null }]);
  toast('표시를 지웠습니다.', 4000, { label: '되돌리기', fn: () => annUndo() });
}

/* 종이에 칠하기: 텍스처 캔버스(크기 w×h)에 곱하기로 칠하고,
 * 어두운 종이에서도 색이 살도록 칠한 자리를 알파값으로 표시해 둔다 (셰이더 tone 참고) */
function paintMarks(ctx, n, w, h) {
  const on = marksOn(n), ms = on.filter((m) => m.t !== 'memo' && m.t !== 'ink' && !erased(m)), ink = on.filter((m) => m.t === 'ink' && !erased(m));
  if (ms.length) {
    const each = (m) => { for (const r of markRects(m)) ctx.fillRect(r[0], r[1], r[2] - r[0], r[3] - r[1]); };
    ctx.save(); ctx.setTransform(w, 0, 0, h, 0, 0);
    ctx.globalCompositeOperation = 'multiply';
    for (const m of ms) { ctx.fillStyle = css(markColor(m)); each(m); }
    ctx.globalCompositeOperation = 'destination-out'; ctx.fillStyle = 'rgba(0,0,0,.07)';
    for (const m of ms) each(m);
    ctx.restore();
  }
  if (ink.length) paintInk(ctx, ink, w, h);
}
const markColor = (m) => (m.t === 'ul' ? COLORS[m.c].ul : COLORS[m.c].hl);
// 밑줄은 글줄 아래쪽의 가는 네모
function markRects(m) {
  if (m.t !== 'ul') return m.r;
  return m.r.map(([a, t, b, d]) => { const h = Math.max(0.0016, (d - t) * 0.1); return [a, d - h * 0.6, b, d + h * 0.4]; });
}
// 화면/돋보기 위에 겹쳐 그리기. all=false 면 아직 종이에 칠해지지 않은 것만
function drawMarks(c, toScreen, all) {
  if (!S.pdf || (S.turn && S.turn.kind !== 'peek')) return;
  const v = view(), dark = annDark();
  const list = ANN.drag && ANN.drag.mark ? [...ANN.list, ANN.drag.mark] : ANN.list;
  for (const m of list) {
    if (m.t === 'memo' || m.t === 'ink' || erased(m) || (m.p !== v.left && m.p !== v.right)) continue;
    const e = cache.get(m.p);
    if (!all && e && e.tex && e.baked && e.baked.has(m.id)) continue;
    const x0 = m.p === v.right ? 0 : -S.W;
    c.fillStyle = dark ? COLORS[m.c].scr : css(markColor(m));
    for (const r of markRects(m)) {
      const [ax, ay] = toScreen(x0 + r[0] * S.W, r[1] * S.H), [bx, by] = toScreen(x0 + r[2] * S.W, r[3] * S.H);
      c.fillRect(ax, ay, bx - ax, by - ay);
    }
  }
  if (!all) return;        // 화면의 손글씨는 drawInk 가 맡음. 여기는 돋보기
  for (const [p, x0] of [[v.left, -S.W], [v.right, 0]]) {
    const ink = p ? marksOn(p).filter((m) => m.t === 'ink' && !erased(m)) : [];
    if (!ink.length) continue;
    c.save(); inkSpace(c, toScreen, x0);
    for (const m of ink) { c.fillStyle = inkCss(m.c); c.fill(inkPath(m)); }
    c.restore();
  }
}

/* ---- 손글씨 -----------------------------------------------------------
 * 획 하나 = { t:'ink', c:색, w:굵기(쪽 폭에 대한 비율), s:[u,v,f, u,v,f, …] }  u,v = 0..20000, f = 필압에 따른 굵기(%)
 * 쓰는 동안에는 가벼운 층(#ink)에 새로 생긴 부분만 덧그리고, 손을 멈추면 종이(텍스처)에 합친다. */
const INKS = { k: { name: '검정', c: [28, 28, 32] }, b: { name: '파랑', c: [24, 78, 205] }, r: { name: '빨강', c: [214, 38, 38] } };
const INK_W = [0.0016, 0.0028, 0.0052], IQ = 20000, IU = 1000, INK_MAX = 6000;
const isInk = (t) => t === 'pen' || t === 'er';
const inkCv = $('#ink'), ictx = inkCv.getContext('2d');
const erased = (m) => !!(ANN.drag && ANN.drag.gone && ANN.drag.gone.has(m.id));
// 화면 위에 바로 그릴 때의 색 (종이에 합친 뒤의 색은 셰이더 tone 이 정함)
function inkCss(c) {
  const th = THEMES[CFG.theme] || THEMES.paper;
  if (c === 'k') return th.map ? css(th.ink.map((x) => Math.round(x * 255))) : css(INKS.k.c);
  return css(th.dark ? INKS[c].c.map((x) => Math.round((x + 255) / 2)) : INKS[c].c);
}
// 점들을 부드러운 곡선으로 잇고 촘촘한 점 [x, y, 반지름] 으로 (쪽 폭 = 1000)
const inkPt = (s, i, w) => [s[i * 3] / IQ * IU, s[i * 3 + 1] / IQ * IU / S.aspect, w * IU / 2 * s[i * 3 + 2] / 100];
const inkMid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
function inkQuad(out, a, c, b) {
  const n = clamp(Math.ceil(Math.sqrt(Math.hypot(a[0] - 2 * c[0] + b[0], a[1] - 2 * c[1] + b[1]) / 0.2)), 1, 12);
  for (let i = 1; i <= n; i++) { const t = i / n, k = 1 - t; out.push([0, 1, 2].map((j) => k * k * a[j] + 2 * k * t * c[j] + t * t * b[j])); }
}
function inkCurve(s, w) {
  const n = s.length / 3, out = [inkPt(s, 0, w)];
  let a = out[0];
  for (let i = 1; i < n - 1; i++) { const c = inkPt(s, i, w), b = inkMid(c, inkPt(s, i + 1, w)); inkQuad(out, a, c, b); a = b; }
  if (n > 1) out.push(inkPt(s, n - 1, w));
  return out;
}
// 촘촘한 점들의 겉모양. 모든 조각의 도는 방향을 같게 해 겹친 곳에 구멍이 나지 않게 함
function inkOutline(q) {
  const P = new Path2D();
  const dot = (p) => { P.moveTo(p[0] + p[2], p[1]); P.arc(p[0], p[1], p[2], 0, Math.PI * 2, true); };
  const N = [], Q = [q[0]];
  for (let i = 1; i < q.length; i++) {
    const a = Q[Q.length - 1], dx = q[i][0] - a[0], dy = q[i][1] - a[1], l = Math.hypot(dx, dy);
    if (l > 1e-4) { N.push([-dy / l, dx / l]); Q.push(q[i]); }
  }
  dot(q[0]);
  // 이음매: 조금 꺾이면 두 조각이 같은 모서리를 나눠 쓰고(틈 없음), 많이 꺾이면 동그라미로 메움
  let n0 = N[0];
  for (let i = 0; i < N.length; i++) {
    const a = Q[i], b = Q[i + 1], n = N[i], m = N[i + 1];
    let n1 = n, next = m;
    if (m) {
      const c = n[0] * m[0] + n[1] * m[1];
      if (c > 0.9) { const k = 1 / (1 + c); n1 = next = [(n[0] + m[0]) * k, (n[1] + m[1]) * k]; } else dot(b);
    }
    P.moveTo(a[0] + n0[0] * a[2], a[1] + n0[1] * a[2]); P.lineTo(b[0] + n1[0] * b[2], b[1] + n1[1] * b[2]);
    P.lineTo(b[0] - n1[0] * b[2], b[1] - n1[1] * b[2]); P.lineTo(a[0] - n0[0] * a[2], a[1] - n0[1] * a[2]); P.closePath();
    n0 = next;
  }
  dot(q[q.length - 1]);
  return P;
}
const inkGeo = new WeakMap();
function inkShape(m) {
  let g = inkGeo.get(m);
  if (!g || g.asp !== S.aspect) {
    const q = inkCurve(m.s, m.w), box = [1e9, 1e9, -1e9, -1e9];
    for (const [x, y, r] of q) { box[0] = Math.min(box[0], x - r); box[1] = Math.min(box[1], y - r); box[2] = Math.max(box[2], x + r); box[3] = Math.max(box[3], y + r); }
    g = { asp: S.aspect, q, box, path: null }; inkGeo.set(m, g);
  }
  return g;
}
const inkPath = (m) => { const g = inkShape(m); return g.path || (g.path = inkOutline(g.q)); };
// toScreen 을 따라 쪽 왼위를 원점, 쪽 폭을 1000 으로 하는 좌표로 맞춤
function inkSpace(c, toScreen, x0) {
  const [ax, ay] = toScreen(x0, 0), [bx, by] = toScreen(x0 + S.W, S.H);
  c.translate(ax, ay); c.scale((bx - ax) / IU, (by - ay) / (IU / S.aspect));
}
function paintInk(ctx, ms, w, h) {
  ctx.save(); ctx.setTransform(w / IU, 0, 0, h / (IU / S.aspect), 0, 0);
  for (const m of ms) {
    const P = inkPath(m);
    if (m.c === 'k') { ctx.fillStyle = css(INKS.k.c); ctx.fill(P); continue; }
    // 색 글씨는 알파 0.6 으로 표시해 두어 야간·고대비에서 셰이더가 밝은 색으로 바꾸게 함
    ctx.globalCompositeOperation = 'destination-out'; ctx.fillStyle = '#000'; ctx.fill(P);
    ctx.globalCompositeOperation = 'source-over'; ctx.fillStyle = `rgba(${INKS[m.c].c.join(',')},.6)`; ctx.fill(P);
  }
  ctx.restore();
}
// 아직 종이에 합쳐지지 않은 획 + 지금 쓰는 획
let inkKey = '';
function drawInk() {
  const v = view(), busy = !S.pdf || (S.turn && S.turn.kind !== 'peek');
  const live = !busy && ANN.drag && ANN.drag.kind === 'ink' ? ANN.drag : null;
  const list = busy ? [] : ANN.list.filter((m) => {
    if (m.t !== 'ink' || (m.p !== v.left && m.p !== v.right) || erased(m)) return false;
    const e = cache.get(m.p);
    return !(e && e.tex && e.baked && e.baked.has(m.id));
  });
  const key = !list.length && !live ? '' : [S.docId, v.left, v.right, S.W, S.H, S.cx, S.cy, S.dpr, Z.k, Z.x, Z.y, CFG.theme, live && live.mid, ...list.map((m) => m.id)].join();
  if (key === inkKey) return;
  inkKey = key;
  ictx.setTransform(1, 0, 0, 1, 0, 0); ictx.clearRect(0, 0, inkCv.width, inkCv.height);
  if (!key) return;
  for (const [p, x0] of [[v.left, -S.W], [v.right, 0]]) {
    if (!p) continue;
    ictx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0); inkSpace(ictx, bookToScreen, x0);
    for (const m of list) if (m.p === p) { ictx.fillStyle = inkCss(m.c); ictx.fill(inkPath(m)); }
    if (live && live.p === p) { ictx.fillStyle = inkCss(live.c); ictx.fill(inkOutline(inkCurve(live.tail ? [...live.s, ...live.tail] : live.s, live.w))); }
  }
}
function inkDown(e) {
  if (ANN.drag) annUp(null, true);
  const b = toBook(e), at = pageAt(b);
  if (!at || b.y < -20 || b.y > S.H + 20 || b.x < at.x0 - 20 || b.x > at.x0 + S.W + 20) return;
  try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* 합성 이벤트 등 */ }
  if (ANN.tool === 'er' || (isPen(e) && (e.buttons & 32))) ANN.drag = { id: e.pointerId, kind: 'er', ...at, gone: new Set(), last: null };   // 32 = 펜 뒤쪽 지우개
  else ANN.drag = { id: e.pointerId, kind: 'ink', ...at, mid: newId(), c: ANN.ink, w: ANN.inkW, s: [], tail: null, f: null, end: null };
  inkMove(e);
}
function inkMove(e) {
  let evs = e.getCoalescedEvents ? e.getCoalescedEvents() : null;      // 한 화면 사이에 지나간 점까지 모두
  if (!evs || !evs.length) evs = [e];
  const D = ANN.drag;
  if (D.kind === 'er') { for (const x of evs) eraseTo(D, toUV(toBook(x), D.x0)); return; }
  for (const x of evs) inkAdd(ANN.drag, x);
  inkLive(ANN.drag);
}
function inkAdd(D, e) {
  const q = toUV(toBook(e), D.x0);
  // 필압 → 굵기. 마우스와 손가락은 늘 같은 굵기
  const f = isPen(e) ? clamp(45 + 110 * Math.pow(e.pressure || 0, 0.8), 45, 155) : 100;
  D.f = D.f === null ? f : D.f + (f - D.f) * 0.35;
  const pt = [Math.round(q.u * IQ), Math.round(q.v * IQ), Math.round(D.f)], n = D.s.length;
  if (!n) { D.s.push(...pt); return; }
  const du = (pt[0] - D.s[n - 3]) / IQ, dv = (pt[1] - D.s[n - 2]) / IQ / S.aspect;
  if (Math.hypot(du, dv) < Math.max(0.0005, Math.min(0.0012, 1.2 / (S.W * Z.k)))) { D.tail = pt; return; }
  D.s.push(...pt); D.tail = null;
  if (D.s.length >= INK_MAX) {      // 아주 긴 획은 나눠 담음
    const next = { ...D, mid: newId(), s: D.s.slice(-3), tail: null, end: null };
    inkCommit(D); ANN.drag = next;
  }
}
// 새로 생긴 부분만 덧그림 (화면 전체를 다시 그리지 않음)
function inkLive(D) {
  const n = D.s.length / 3;
  if (!D.end) D.end = { i: 1, a: inkPt(D.s, 0, D.w) };
  const q = [D.end.a];
  for (; D.end.i < n - 1; D.end.i++) {
    const c = inkPt(D.s, D.end.i, D.w), b = inkMid(c, inkPt(D.s, D.end.i + 1, D.w));
    inkQuad(q, D.end.a, c, b); D.end.a = b;
  }
  if (n > 1) q.push(inkPt(D.s, n - 1, D.w));
  if (D.tail) q.push(inkPt(D.tail, 0, D.w));
  ictx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0); inkSpace(ictx, bookToScreen, D.x0);
  ictx.fillStyle = inkCss(D.c); ictx.fill(inkOutline(q));
}
function inkCommit(D) {
  if (D.tail) D.s.push(...D.tail);
  ANN.drag = null;
  annDo([{ id: D.mid, a: null, b: { id: D.mid, p: D.p, t: 'ink', c: D.c, w: D.w, s: D.s, n: '', q: '', d: Date.now(), m: Date.now() } }]);
}
/* 지우개: 지나간 자리에 닿은 획이나 형광펜·밑줄·영역을 통째로 (메모 핀은 빼고).
 * 형광펜 위에 쓴 글씨를 지우려는 때가 많으므로, 한 번 문지르는 동안 글씨에 닿으면 형광펜은 그대로 둔다 */
function eraseTo(D, q) {
  const b = [q.u * IU, q.v * IU / S.aspect], a = D.last || b, R0 = 9 / (S.W * Z.k) * IU;
  D.last = b;
  const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (R0 * 0.7)));
  let hit = false;
  const cand = [];
  for (const m of ANN.list) {
    if (m.t !== 'ink' && m.t !== 'memo' && m.p === D.p && !D.ink && !D.gone.has(m.id)) cand.push(m);
    if (m.t !== 'ink' || m.p !== D.p || D.gone.has(m.id)) continue;
    const { q: pts, box } = inkShape(m);
    for (let i = 0; i <= n && !D.gone.has(m.id); i++) {
      const x = a[0] + (b[0] - a[0]) * i / n, y = a[1] + (b[1] - a[1]) * i / n;
      if (x < box[0] - R0 || x > box[2] + R0 || y < box[1] - R0 || y > box[3] + R0) continue;
      for (let j = 0; j < pts.length; j++) {
        const s = pts[Math.max(0, j - 1)], t = pts[j], dx = t[0] - s[0], dy = t[1] - s[1];
        const k = clamp(((x - s[0]) * dx + (y - s[1]) * dy) / (dx * dx + dy * dy || 1));
        if (Math.hypot(x - s[0] - dx * k, y - s[1] - dy * k) < R0 + t[2]) { D.gone.add(m.id); hit = true; if (!D.ink) { D.ink = true; for (const id of [...D.gone]) if (markOf(id).t !== 'ink') D.gone.delete(id); } break; }
      }
    }
  }
  if (!D.ink) for (const m of cand) for (let i = 0; i <= n; i++) {
    const u = (a[0] + (b[0] - a[0]) * i / n) / IU, v = (a[1] + (b[1] - a[1]) * i / n) / IU * S.aspect;
    if (m.r.some((r) => u >= r[0] && u <= r[2] && v >= r[1] && v <= r[3])) { D.gone.add(m.id); hit = true; break; }
  }
  if (hit) { bumpPage(D.p); ANN.at = 0; requestDraw(); }
}
function inkUp(e, cancelled) {
  const D = ANN.drag;
  if (e && !cancelled) {
    if (D.kind === 'er') eraseTo(D, toUV(toBook(e), D.x0));
    else if (!isPen(e) || e.pressure > 0) inkAdd(D, e);
  }
  const C = ANN.drag;                                            // 긴 획이 나뉘었으면 뒤쪽 조각
  if (C.kind === 'ink') { inkCommit(C); return; }                // 도중에 끊겨도 쓴 만큼은 남김
  ANN.drag = null;
  const ops = [...D.gone].map((id) => ({ id, a: markOf(id), b: null })).filter((o) => o.a);
  if (ops.length) annDo(ops); else requestDraw();
  if (ops.some((o) => o.a.n)) toast('메모가 달린 표시도 함께 지웠습니다.', 6000, { label: '되돌리기', fn: () => annUndo() });
}
// 쓰던 것을 없던 일로 (손바닥이 먼저 닿았던 경우)
function dropDrag() {
  const D = ANN.drag; ANN.drag = null;
  if (D && D.gone && D.gone.size) { bumpPage(D.p); requestDraw(); }
}

/* ---- 글자 고르기 */
const measureCtx = document.createElement('canvas').getContext('2d');
measureCtx.font = '20px "Malgun Gothic", sans-serif';
// 글자 폭 비율로 글 조각 안의 글자 경계 위치(0..1)를 구함
function charStops(d, it) {
  if (!it.stops) {
    const s = d.str.slice(it.s, it.e), a = [0];
    for (let i = 1; i <= s.length; i++) a.push(measureCtx.measureText(s.slice(0, i)).width);
    const w = a[a.length - 1] || 1; it.stops = a.map((x) => x / w);
  }
  return it.stops;
}
function pageAt(b) {
  const v = view();
  const left = S.mode === 'double' && b.x < 0;
  const p = left ? v.left : v.right;
  return p ? { p, x0: left ? -S.W : 0 } : null;
}
const toUV = (b, x0) => ({ u: clamp((b.x - x0) / S.W), v: clamp(b.y / S.H) });
// 가장 가까운 글자. far = 글자에서 떨어진 정도(글자 높이 단위)
function charAt(d, q) {
  let best = null, bd = 1e9;
  for (const it of d.items) {
    const h = (it.v1 - it.v0) * S.H || 1;
    const dy = Math.max(it.v0 - q.v, 0, q.v - it.v1) * S.H, dx = Math.max(it.u0 - q.u, 0, q.u - it.u1) * S.W;
    const s = dy * 4 + dx;
    if (s < bd) { bd = s; best = { it, far: Math.max(dy, dx / 3) / h }; }
  }
  if (!best) return null;
  const st = charStops(d, best.it), f = clamp((q.u - best.it.u0) / (best.it.u1 - best.it.u0 || 1));
  let i = 0;
  while (i < st.length - 2 && f > st[i + 1]) i++;
  return { i: best.it.s + i, edge: best.it.s + (f > (st[i] + st[i + 1]) / 2 ? i + 1 : i), far: best.far };
}
// 글 범위 [a,b) → 줄마다 하나로 이어 붙인 네모
function rectsFor(d, a, b) {
  const out = [];
  for (const it of d.items) {
    if (it.e <= a || it.s >= b) continue;
    const st = charStops(d, it), w = it.u1 - it.u0;
    const u0 = it.u0 + w * st[Math.max(0, a - it.s)], u1 = it.u0 + w * st[Math.min(it.e, b) - it.s];
    const l = out[out.length - 1], h = it.v1 - it.v0;
    if (l && Math.abs((l[1] + l[3]) / 2 - (it.v0 + it.v1) / 2) < h * 0.45 && (u0 - l[2]) * S.W < h * S.H * 1.6 && u0 >= l[0] - 0.002) {
      l[2] = Math.max(l[2], u1); l[1] = Math.min(l[1], it.v0); l[3] = Math.max(l[3], it.v1);
    } else out.push([u0, it.v0, u1, it.v1]);
  }
  return out.filter((r) => r[2] - r[0] > 0.0005).map((r) => r.map((x) => +clamp(x).toFixed(5)));
}

/* ---- 끌어서 칠하기 */
function annDown(e) {
  closePop();
  finishNow(); S.turn = null;
  if (isInk(ANN.tool)) { inkDown(e); return; }
  const b = toBook(e), at = pageAt(b);
  if (!at || b.y < -20 || b.y > S.H + 20 || b.x < at.x0 - 20 || b.x > at.x0 + S.W + 20) return;
  try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* 합성 이벤트 등 */ }
  ANN.drag = { id: e.pointerId, ...at, a: toUV(b, at.x0), b: toUV(b, at.x0), sxy: stageXY(e), moved: false, mark: null, mid: newId(), start: b };
  if (!textData.get(at.p)) getText(at.p).then(() => annMove(null)).catch(() => {});
}
function annMove(e) {
  const D = ANN.drag; if (!D) return;
  if (D.kind) { if (e) inkMove(e); return; }
  if (e) {
    D.b = toUV(toBook(e), D.x0);
    const [x, y] = stageXY(e);
    if (Math.hypot(x - D.sxy[0], y - D.sxy[1]) > (e.pointerType === 'mouse' ? 5 : 8)) D.moved = true;     // 펜으로 누를 때의 작은 흔들림은 누르기로 봄
  }
  if (D.moved) { D.mark = annBuild(D); requestDraw(); }
}
function annBuild(D) {
  const base = { id: D.mid, p: D.p, c: ANN.color, n: '', q: '', d: Date.now(), m: Date.now() };
  const d = textData.get(D.p);
  if (ANN.tool !== 'box') {
    if (!d) return null;
    D.text = '';
    const s = charAt(d, D.a);
    if (s && s.far < 0.9) {
      const t = charAt(d, D.b);
      let a = s.edge, b = t.edge;
      if (a > b) [a, b] = [b, a];
      if (a === b) { a = s.i; b = s.i + 1; }
      const r = rectsFor(d, a, b); D.text = tidy(d.str.slice(a, b));
      return r.length ? { ...base, t: ANN.tool === 'ul' ? 'ul' : 'hl', r, q: d.str.slice(a, b).replace(/\s+/g, ' ').trim().slice(0, 1000) } : null;
    }
  }
  if (ANN.tool === 'cp') return null;
  // 글자가 없는 곳(스캔한 쪽·그림): 네모로
  const r = [Math.min(D.a.u, D.b.u), Math.min(D.a.v, D.b.v), Math.max(D.a.u, D.b.u), Math.max(D.a.v, D.b.v)].map((x) => +x.toFixed(5));
  return r[2] - r[0] > 0.004 && r[3] - r[1] > 0.002 ? { ...base, t: 'box', r: [r] } : null;
}
async function annUp(e, cancelled) {
  const D = ANN.drag; if (!D) return;
  if (D.kind) { inkUp(e, cancelled); return; }
  if (cancelled) { ANN.drag = null; requestDraw(); return; }
  if (!D.moved) {
    ANN.drag = null;
    if (ANN.tool === 'cp') {              // 톡 누르면 그 문장 전체
      const d = await getText(D.p).catch(() => null), c = d && charAt(d, D.a), s = c && c.far < 0.9 && d.sents.find((x) => c.i >= x.s && c.i < x.e);
      if (s) copyText(tidy(s.text), `한 문장을 복사했습니다: ${brief(tidy(s.text))}`); else toast('복사할 글자 위를 끌거나 문장을 눌러 주세요.', 2500);
      requestDraw(); return;
    }
    const hit = annHit(D.start);
    if (hit) openPop(hit.id);
    else if (ANN.tool === 'memo') {
      ANN.list.push({ id: D.mid, p: D.p, t: 'memo', c: ANN.color, x: +D.a.u.toFixed(5), y: +D.a.v.toFixed(5), n: '', q: '', d: Date.now(), m: Date.now() });
      ANN.rev++;
      openPop(D.mid, true);
    }
    requestDraw();
    return;
  }
  const id = S.docId;
  if (!textData.get(D.p)) await getText(D.p).catch(() => null);
  if (ANN.drag === D) ANN.drag = null;
  if (id !== S.docId || !ANN.tool) return;
  const m = annBuild(D);
  if (ANN.tool === 'cp') {
    requestDraw();
    if (m) copyText(D.text, `복사했습니다: ${brief(D.text)}`);
    else toast((textData.get(D.p) || { items: [] }).items.length ? '글자 위에서 끌어 주세요.' : '이 쪽은 글자 정보가 없어(스캔한 쪽 등) 복사할 수 없습니다.', 3500);
    return;
  }
  if (!m) { requestDraw(); return; }
  // 이미 칠한 곳을 또 칠하면 겹쳐 쌓지 않음 (겹치면 하나를 지워도 남아 보임)
  const near = marksOn(m.p).filter((x) => x.t === m.t);
  const inside = (x, y) => x.r.every((r) => y.r.some((q) => r[0] >= q[0] - 0.004 && r[2] <= q[2] + 0.004 && r[1] >= q[1] - 0.004 && r[3] <= q[3] + 0.004));
  const had = near.find((x) => x.c === m.c && inside(m, x));
  if (had) { openPop(had.id); requestDraw(); return; }
  annDo([...near.filter((x) => !x.n && inside(x, m)).map((x) => ({ id: x.id, a: x, b: null })), { id: m.id, a: null, b: m }]);
  if (ANN.tool === 'memo') openPop(m.id);
}
// 책 좌표 위치에 있는 표시 (나중에 칠한 것이 먼저)
function annHit(b) {
  const at = pageAt(b); if (!at) return null;
  const px = 3 / Z.k;
  for (let i = ANN.list.length - 1; i >= 0; i--) {
    const m = ANN.list[i];
    if (m.p !== at.p || m.t === 'memo' || m.t === 'ink') continue;
    if (m.r.some((r) => b.x >= at.x0 + r[0] * S.W - px && b.x <= at.x0 + r[2] * S.W + px && b.y >= r[1] * S.H - px && b.y <= r[3] * S.H + px)) return m;
  }
  return null;
}

/* ---- 도구 막대 */
function setTool(t) {
  if (t && !S.pdf) return;
  closePop();
  const was = !!ANN.tool, wasInk = isInk(ANN.tool);
  if (ANN.drag && ANN.drag.kind) annUp(null, true);
  ANN.tool = t; ANN.drag = null;
  if (!isInk(t)) for (const e of cache.values()) freeBase(e);
  if (t) {
    if (lens.latched) setLens(false);
    hover(null);
    for (const p of visiblePages()) getText(p).catch(() => {});
    ANN.last = t; localStorage.setItem('reader.annTool', t);
    if (isInk(t)) {
      if (!ANN.inkHinted) { ANN.inkHinted = true; toast('쪽 위에 그대로 쓰면 됩니다 · 지우개는 닿은 글씨나 형광펜을 통째로 지웁니다 · 저절로 저장됩니다', 5000); }
    } else if (t === 'cp') toast('복사할 글자 위를 끌거나, 문장을 한 번 누르세요 · Esc = 끝내기', 4000);
    else if (!ANN.hinted) { ANN.hinted = true; toast('글자 위를 끌면 칠해집니다 · 칠한 곳을 누르면 색 바꾸기·메모·지우기 · Esc = 끝내기', 5000); }
  }
  annCtl.hidden = !t;
  document.body.classList.toggle('ann-on', !!t);
  canvas.classList.toggle('mark', !!t && !isInk(t));
  canvas.classList.toggle('pen', isInk(t));
  document.body.classList.toggle('ink-on', isInk(t));
  updateAnnUi();
  if (was !== !!t || wasInk !== isInk(t)) placeAnnBar();   // 막대는 쪽 위에 떠 있음: 쪽 크기는 그대로
  requestDraw();
}
function setColor(c) { ANN.color = c; localStorage.setItem('reader.annColor', c); updateAnnUi(); }
function setInk(c, w) {
  if (c) { ANN.ink = c; localStorage.setItem('reader.inkColor', c); }
  if (w) { ANN.inkW = w; localStorage.setItem('reader.inkW', w); }
  if (ANN.tool !== 'pen') setTool('pen'); else updateAnnUi();
}
function updateAnnUi() {
  setPressed($('#hlBtn'), !!ANN.tool);
  for (const b of annCtl.querySelectorAll('[data-tool]')) setPressed(b, b.dataset.tool === ANN.tool);
  for (const b of annCtl.querySelectorAll('[data-color]')) setPressed(b, b.dataset.color === ANN.color);
  for (const b of annCtl.querySelectorAll('[data-ink]')) setPressed(b, b.dataset.ink === ANN.ink);
  for (const b of annCtl.querySelectorAll('[data-w]')) setPressed(b, +b.dataset.w === ANN.inkW);
  $('#annUndo').disabled = !ANN.undo.length; $('#annRedo').disabled = !ANN.redo.length;
  if (!$('#side').hidden && !$('#annList').hidden) renderAnnList();
}
$('#hlBtn').addEventListener('click', () => {
  if (!S.pdf) { toast('먼저 PDF를 열어 주세요.', 2000); return; }
  setTool(ANN.tool ? null : isInk(ANN.last) ? 'pen' : Object.hasOwn(KINDS, ANN.last) && ANN.last !== 'ink' ? ANN.last : 'hl');
});
annCtl.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.tool) setTool(b.dataset.tool);
  else if (b.dataset.color) setColor(b.dataset.color);
  else if (b.dataset.ink) setInk(b.dataset.ink);
  else if (b.dataset.w) setInk(null, +b.dataset.w);
  else if (b.id === 'annUndo') annUndo();
  else if (b.id === 'annRedo') annUndo(true);
  else if (b.id === 'annListBtn') { closePop(); sideTab('ann'); toggleSide(true); }
  else if (b.id === 'annClose') setTool(null);
});

/* ---- 표시를 누르면 뜨는 작은 창: 색 · 메모 · 지우기 */
function openPop(id, fresh) {
  closePop();
  const m = markOf(id); if (!m) return;
  ANN.edit = { id, before: JSON.parse(JSON.stringify(m)), fresh: !!fresh };
  annText.value = m.n; $('#annCopy').hidden = !m.q;
  $('#annKind').textContent = KINDS[m.t];
  annPop.hidden = false;
  syncPop(); placePop(); requestDraw();
  // 터치에서 칠한 곳을 눌렀을 때는 글자판이 불쑥 올라오지 않게
  if (fresh || ANN.tool === 'memo' || (!m.n && !matchMedia('(pointer: coarse)').matches)) annText.focus({ preventScroll: true });
}
function syncPop() {
  const m = ANN.edit && markOf(ANN.edit.id); if (!m) return;
  for (const b of annPop.querySelectorAll('[data-color]')) setPressed(b, b.dataset.color === m.c);
}
function markAnchor(m) {
  const x0 = m.p === view().right ? 0 : -S.W;
  if (m.t === 'memo') return [bookToScreen(x0 + m.x * S.W, m.y * S.H), bookToScreen(x0 + m.x * S.W, m.y * S.H + 14)];
  const l = m.r[m.r.length - 1], f = m.r[0];
  return [bookToScreen(x0 + f[0] * S.W, f[1] * S.H), bookToScreen(x0 + (l[0] + l[2]) / 2 * S.W, l[3] * S.H)];
}
function placePop() {
  const m = ANN.edit && markOf(ANN.edit.id); if (!m) return;
  const [a, b] = markAnchor(m), w = annPop.offsetWidth, h = annPop.offsetHeight;
  const vv = window.visualViewport, st = stage.getBoundingClientRect().top;
  const top = vv ? Math.max(0, vv.offsetTop - st) : 0, ch = vv ? Math.min(S.ch, vv.offsetTop + vv.height - st) : S.ch;   // 화면 글자판을 뺀 보이는 범위
  const below = b[1] + 14 + h < ch;
  annPop.style.left = clamp(b[0] - w / 2, 6, Math.max(6, S.cw - w - 6)) + 'px';
  annPop.style.top = clamp(below ? b[1] + 14 : a[1] - h - 14, top + 6, Math.max(top + 6, ch - h - 6)) + 'px';
}
if (window.visualViewport) for (const ev of ['resize', 'scroll']) visualViewport.addEventListener(ev, () => { if (ANN.edit) placePop(); });
if (IS_IOS) document.addEventListener('focusout', () => setTimeout(() => window.scrollTo(0, 0), 50));   // 글자판이 닫힌 뒤 밀린 화면 되돌리기
function closePop() {
  const E = ANN.edit; if (!E) return;
  ANN.edit = null; annPop.hidden = true; clearTimeout(ANN.saveTimer);
  if (document.activeElement === annText) annText.blur();
  const m = markOf(E.id); if (!m) return;
  m.n = annText.value.trim().slice(0, 5000);
  if (m.t === 'memo' && !m.n) {       // 빈 메모는 남기지 않음
    ANN.list = ANN.list.filter((x) => x !== m);
    if (!E.fresh) { ANN.undo.push([{ id: m.id, a: E.before, b: null }]); ANN.redo = []; }
    annSave([m.p]); annChanged(null, true);
    return;
  }
  if (E.fresh || m.n !== E.before.n || m.c !== E.before.c) { m.m = Date.now(); annDo([{ id: m.id, a: E.fresh ? null : E.before, b: m }]); }
  else requestDraw();
}
annText.addEventListener('input', () => {
  const m = ANN.edit && markOf(ANN.edit.id); if (!m) return;
  m.n = annText.value; ANN.rev++; requestDraw();
  clearTimeout(ANN.saveTimer); ANN.saveTimer = setTimeout(() => annSave([m.p]), 400);
});
annText.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); closePop(); } });
annPop.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b || !ANN.edit) return;
  const m = markOf(ANN.edit.id); if (!m) return;
  if (b.dataset.color) { m.c = b.dataset.color; setColor(m.c); syncPop(); annSave([m.p]); annChanged([m.p], true); }
  else if (b.id === 'annDel') {
    if (ANN.edit.fresh) { annText.value = ''; closePop(); }
    else { Object.assign(m, ANN.edit.before); annDelete(m.id); }
  }
  else if (b.id === 'annCopy') copyText(m.q, `복사했습니다: ${brief(m.q)}`);
  else if (b.id === 'annOk') closePop();
});
window.addEventListener('pagehide', () => { if (ANN.drag && ANN.drag.kind) annUp(null, true); closePop(); Marks.guard(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { if (ANN.drag && ANN.drag.kind) annUp(null, true); Marks.guard(); } });

/* ---- 쪽 옆 메모 상자 + 종이 위 메모 표시 */
const hasNotes = () => ANN.list.some((m) => m.n);
// 메모가 있으면 쪽 양옆에 메모 상자 자리를 남김 (넓은 화면에서만)
function noteReserve() { return !CROP && CFG.notes && S.pdf && S.cw >= 900 * (CFG.ui || 1) && hasNotes() ? 190 * (CFG.ui || 1) : 0; }
/* 도구 막대 자리: 왼쪽·위·오른쪽. 정하지 않았으면 쪽 왼쪽에 빈자리가 있을 때 왼쪽, 없으면(휴대폰) 위쪽 */
const ANN_POS = ['left', 'top', 'right'];
function placeAnnBar() {
  if (!ANN.tool) return;
  const ui = CFG.ui || 1, edge = S.mode === 'double' ? S.cx - S.W : S.cx;
  const pos = ANN.pos = ANN_POS.includes(CFG.annPos) ? CFG.annPos : edge >= 66 * ui ? 'left' : 'top';
  for (const p of ANN_POS) annCtl.classList.toggle(p, p === pos);
  document.body.classList.toggle('ann-top', pos === 'top');
  annCtl.classList.remove('two');
  annCtl.style.top = annCtl.style.zoom = '';
  ANN.barZoom = ui;
  if (pos === 'top') return;
  // 한 줄로 세우고, 화면이 낮으면 두 줄로
  const head = isFs() ? $('#bar').getBoundingClientRect().height : 0;
  const room = S.ch - 16 - head - (RD.on ? ttsReserve() : 0) - (pos === 'right' ? 62 * ui : 0);
  if (annCtl.getBoundingClientRect().height > room) annCtl.classList.add('two');
  let h = annCtl.getBoundingClientRect().height;
  if (h > room) { ANN.barZoom = Math.max(0.6, ui * room / h); annCtl.style.zoom = ANN.barZoom; h = annCtl.getBoundingClientRect().height; }   // 그래도 넘치면 조금 작게
  annCtl.style.top = (8 + head + Math.max(0, (room - h) / 2)) / ANN.barZoom + 'px';
}
// 도구 막대가 위쪽에서 차지하는 높이 · 옆에서 차지하는 폭 (메모 상자가 피해 가도록)
function annBar() { return ANN.tool && ANN.pos === 'top' ? Math.round(annCtl.getBoundingClientRect().height) + 14 : 0; }
function annSide(side) { return ANN.tool && ANN.pos === (side < 0 ? 'left' : 'right') ? Math.round(annCtl.getBoundingClientRect().width) + 8 : 0; }
function setAnnPos(p) { CFG.annPos = p; saveCfg(); placeAnnBar(); requestDraw(); }
// 손잡이: 끌어서 놓으면 가까운 쪽에 붙고, 그냥 누르면 왼쪽 → 위 → 오른쪽 차례로 옮김
{
  const grip = $('#annGrip');
  let g = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    g = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    try { grip.setPointerCapture(e.pointerId); } catch (_) {}
  });
  grip.addEventListener('pointermove', (e) => {
    if (!g || g.id !== e.pointerId) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y, ui = ANN.barZoom || 1;
    if (Math.hypot(dx, dy) > 8) g.moved = true;
    if (g.moved) annCtl.style.transform = `translate(${dx / ui}px, ${dy / ui}px)`;
  });
  const end = (e) => {
    if (!g || g.id !== e.pointerId) return;
    const moved = g.moved; g = null; annCtl.style.transform = '';
    if (!moved) return;
    ANN.gripped = performance.now();     // 끌기 뒤에 따라오는 click 은 무시
    if (e.type === 'pointercancel') return;
    const [x] = stageXY(e), f = x / S.cw;
    setAnnPos(f < 0.3 ? 'left' : f > 0.7 ? 'right' : 'top');
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('click', () => {
    if (performance.now() - (ANN.gripped || -1e9) < 400) return;
    setAnnPos(ANN_POS[(ANN_POS.indexOf(ANN.pos) + 1) % 3]);
  });
}
let notesKey = '';
function updateNotes() {
  const busy = !S.pdf || (S.turn && S.turn.kind !== 'peek');
  const v = view();
  const key = busy ? '' : [ANN.rev, S.docId, v.left, v.right, S.W, S.H, S.cx, S.cy, S.cw, S.ch, Z.k, Z.x, Z.y, CFG.notes, CFG.ui, RD.on, ANN.edit && ANN.edit.id, ANN.tool && ANN.pos].join();
  if (key === notesKey) return;
  notesKey = key;
  notesEl.textContent = '';
  if (busy) return;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  notesEl.append(svg);
  const ui = CFG.ui || 1, gap = 14;
  for (const [n, side] of [[v.left, -1], [v.right, 1]]) {
    if (!n) continue;
    const ms = marksOn(n).filter((m) => m.n || m.t === 'memo').sort(byPos);
    if (!ms.length) continue;
    const x0 = side < 0 ? -S.W : 0;
    const [edge] = bookToScreen(side < 0 ? -S.W : S.W, 0);
    const bar = annSide(side), room = (side < 0 ? edge : S.cw - edge) - bar;
    const boxes = CFG.notes && Z.k <= 1.001 && room >= (bar ? 115 : 150) * ui;
    const bw = Math.min(250 * ui, room - gap - 12), bx = side < 0 ? edge - gap - bw : edge + gap;
    const rows = [];
    for (const m of ms) {
      const pin = m.t === 'memo' ? [m.x, m.y] : [m.r[0][2], m.r[0][1]];
      const [px, py] = bookToScreen(x0 + pin[0] * S.W, pin[1] * S.H);
      const k = document.createElement('button');
      k.className = 'pin' + (m.t === 'memo' ? '' : ' on-hl'); k.dataset.id = m.id;
      k.style.left = px + 'px'; k.style.top = py + 'px'; k.style.setProperty('--c', css(COLORS[m.c].hl));
      k.title = m.n || '메모'; k.setAttribute('aria-label', '메모: ' + (m.n || '새 메모'));
      k.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 4h16v11l-5 5H4z"/><path d="M8 9h8M8 13h5"/></svg>';
      notesEl.append(k);
      if (!boxes || !m.n) continue;
      const d = document.createElement('button');
      d.className = 'note' + (ANN.edit && ANN.edit.id === m.id ? ' cur' : ''); d.dataset.id = m.id;
      d.style.width = bw + 'px'; d.style.left = bx + 'px';
      d.style.setProperty('--c', css(COLORS[m.c].hl));
      const t = document.createElement('span'); t.textContent = m.n; d.append(t);
      notesEl.append(d);
      rows.push({ d, px, py });
    }
    if (!rows.length) continue;
    // 겹치지 않게 아래로 밀고, 넘치면 위로 당김
    const lo = 8 + annBar(), hi = S.ch - 8 - (RD.on ? ttsReserve() : 0);
    let y = lo;
    for (const r of rows) { r.h = r.d.offsetHeight; r.y = Math.max(y, r.py - 10); y = r.y + r.h + 8; }
    let max = hi;
    for (let i = rows.length - 1; i >= 0; i--) { const r = rows[i]; r.y = Math.min(r.y, max - r.h); max = r.y - 8; }
    // 그래도 넘치면 위에서부터 들어가는 만큼만 보이고 나머지는 목록으로
    let shown = rows;
    if (rows[0].y < lo - 1) {
      y = lo + 38; shown = [];
      for (const r of rows) { if (y + r.h > hi) { r.d.remove(); continue; } r.y = y; y += r.h + 8; shown.push(r); }
      const more = document.createElement('button'); more.className = 'more'; more.textContent = `메모 ${rows.length - shown.length}개 더 보기`;
      more.style.left = bx + 'px'; more.style.top = lo + 'px'; more.style.width = bw + 'px';
      notesEl.append(more);
    }
    for (const r of shown) {
      r.d.style.top = r.y + 'px';
      const l = document.createElementNS(NS, 'polyline');
      l.setAttribute('points', `${r.px},${r.py} ${edge},${r.y + 14} ${side < 0 ? edge - gap : edge + gap},${r.y + 14}`);
      svg.append(l);
    }
  }
}
notesEl.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.id) { const same = ANN.edit && ANN.edit.id === b.dataset.id; closePop(); if (!same) openPop(b.dataset.id); }
  else { sideTab('ann'); toggleSide(true); }
});

/* ---- 표시 목록(옆 패널) */
function renderAnnList() {
  const box = $('#annRows'), keep = $('#annList').scrollTop;
  box.innerHTML = '';
  const ink = new Map();       // 손글씨는 쪽마다 한 줄로 묶음
  for (const m of ANN.list) if (m.t === 'ink') ink.set(m.p, (ink.get(m.p) || 0) + 1);
  const list = [...ANN.list.filter((m) => m.t !== 'ink' && (m.t !== 'memo' || m.n)), ...[...ink].map(([p, k]) => ({ t: 'ink', p, k }))].sort(byPos);
  for (const id of ['#savePdf', '#saveMarks']) $(id).disabled = !list.length;
  $('#copyMarks').disabled = !ANN.list.some((m) => m.t !== 'ink' && (m.q || m.n));
  if (!list.length) { box.innerHTML = '<div class="empty">아직 표시가 없습니다.<br>위쪽 연필 버튼을 켜고 손글씨를 쓰거나 형광펜으로 글자 위를 끌어 보세요.</div>'; return; }
  const ul = document.createElement('ul');
  for (const m of list) {
    const li = document.createElement('li');
    if (m.t === 'ink') {
      const it = sideItem(`손글씨 ${m.k}획`, m.p, () => inkClear(m.p), '이 쪽의 손글씨 모두 지우기');
      it.classList.add('ann'); it.style.setProperty('--c', '#8d8378');
      li.append(it); ul.append(li); continue;
    }
    const it = sideItem(m.t === 'memo' ? '' : m.q || '(네모 영역)', m.p, () => annDelete(m.id), '표시 지우기');
    it.classList.add('ann'); it.style.setProperty('--c', css(markColor(m)));
    if (m.n) { const s = document.createElement('span'); s.className = 'memo'; s.textContent = m.n; it.querySelector('.t').append(s); }
    it.addEventListener('click', () => { if (markOf(m.id)) openPop(m.id); });
    li.append(it); ul.append(li);
  }
  box.append(ul); $('#annList').scrollTop = keep;
}

function inkClear(p) {
  const ops = marksOn(p).filter((m) => m.t === 'ink').map((m) => ({ id: m.id, a: m, b: null }));
  if (!ops.length) return;
  annDo(ops);
  toast(`${p}쪽의 손글씨를 모두 지웠습니다.`, 6000, { label: '되돌리기', fn: () => annUndo() });
}

/* ---- 내보내기 · 가져오기 */
const bookName = () => (S.name || '문서').replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]/g, '_');
function saveBlob(data, name, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type })); a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
// 아이패드·아이폰: 공유 창 → "파일에 저장". 공유 창은 누른 직후에만 열 수 있어 단추를 한 번 더 누르게 함
function deliver(data, name, type, done, after = () => {}) {
  let file = null;
  try { if (IS_IOS && navigator.canShare) file = new File([data], name, { type }); } catch (_) { /* 아래에서 내려받기 */ }
  if (!file || !navigator.canShare({ files: [file] })) { saveBlob(data, name, type); toast(done, 7000); after(); return; }
  const share = async () => {
    try { await navigator.share({ files: [file] }); after(); toast('파일을 보냈습니다. "파일에 저장"을 골랐다면 파일 앱에 있습니다.', 6000); }
    catch (err) {
      if (err && err.name === 'AbortError') toast('저장하지 않고 닫았습니다.', 8000, { label: '다시 저장', fn: share });
      else { saveBlob(data, name, type); after(); }
    }
  };
  toast('파일이 준비되었습니다. [저장하기]를 누르고 "파일에 저장"을 고르세요.', 120000, { label: '저장하기', fn: share });
}
const marksPayload = () => ({ app: 'bookshelf-pdf-reader', v: 1, name: S.name, fp: ANN.fp, pages: S.n, marks: ANN.list.map(toFull) });
function exportMarks() {
  closePop();
  if (!ANN.list.length) { toast('저장할 표시가 없습니다.'); return; }
  deliver(JSON.stringify(marksPayload()), bookName() + '.표시.json', 'application/json',
    '표시 파일을 저장했습니다(다운로드 폴더). 다른 기기에서 같은 PDF를 열고 "불러오기"로 여세요.');
}
// 합치기: 같은 표시는 나중에 고친 쪽을 남김
function mergeMarks(arr) {
  const ops = [], seen = new Set(), now = new Map(ANN.list.map((m) => [m.id, m]));
  for (const raw of arr) {
    let m = cleanMark(raw); if (!m || seen.has(m.id)) continue;
    m = toView(m);
    seen.add(m.id);
    const old = now.get(m.id);
    if (!old) ops.push({ id: m.id, a: null, b: m });
    else if (m.m > old.m) ops.push({ id: m.id, a: old, b: m });
  }
  return ops;
}
async function importMarks(file) {
  closePop();
  let j = null;
  try { j = JSON.parse(await file.text()); } catch (_) { /* 아래에서 안내 */ }
  if (j && j.app === 'bookshelf-pdf-reader' && j.kind === 'backup') { await restoreBackup(j); return; }
  if (!S.pdf) { toast('먼저 표시를 넣을 PDF를 열어 주세요.'); return; }
  if (!j || j.app !== 'bookshelf-pdf-reader' || !Array.isArray(j.marks)) { toast('이 리더에서 저장한 표시 파일이 아닙니다.', 5000); return; }
  if (j.fp !== ANN.fp && !window.confirm(`이 표시 파일은 다른 PDF("${j.name || '이름 없음'}")에서 만든 것 같습니다.\n지금 연 PDF에 넣으면 위치가 맞지 않을 수 있습니다. 그래도 넣을까요?`)) return;
  const ops = mergeMarks(j.marks);
  if (!ops.length) { toast('새로 넣을 표시가 없습니다(이미 모두 들어 있습니다).', 4000); return; }
  annDo(ops); cropMarks();
  toast(`표시 ${ops.length}개를 불러왔습니다.`, 5000, { label: '되돌리기', fn: () => annUndo() });
}
async function buildPdf() {
  const list = ANN.list.filter((m) => m.t !== 'memo' || m.n), nums = [...new Set(list.map((m) => m.p))].sort((a, b) => a - b);
  const doc = S.pdf, src = await doc.getData(), pages = [];
  for (const p of nums) {
    const page = await doc.getPage(p), vp = page.getViewport({ scale: 1 }), g = pageFit(vp, p);
    const at = (u, v) => vp.convertToPdfPoint(u * g.bw - g.ox, v * g.bh - g.oy);
    pages.push({ ref: page.ref, marks: list.filter((m) => m.p === p && m.t !== 'ink').sort(byPos).map((m) => ({
      id: m.id, kind: m.t === 'box' ? 'hl' : m.t, color: markColor(m), note: m.n, time: m.m,
      pin: m.t === 'memo' ? at(m.x, m.y) : null,
      quads: m.r ? m.r.map((r) => [at(r[0], r[1]), at(r[2], r[1]), at(r[0], r[3]), at(r[2], r[3])]) : null })) });
    // 손글씨: 같은 색·굵기끼리 PDF 표준 잉크 주석 하나로 묶음 (획마다 하나씩이면 파일이 무거워짐)
    const groups = new Map();
    for (const m of list) if (m.p === p && m.t === 'ink') { const k = m.c + '-' + m.w; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(m); }
    for (const [k, ms] of groups) pages[pages.length - 1].marks.push({
      id: `ink-${p}-${k}`, kind: 'ink', color: INKS[ms[0].c].c, note: '', time: Math.max(...ms.map((m) => m.m)), width: ms[0].w * g.bw,
      strokes: ms.map((m) => inkShape(m).q.map(([x, y, r]) => [...at(x / IU, y / IU * S.aspect), r * 2 / IU * g.bw])) });
  }
  const out = await PdfMark.build(src, pages, marksPayload());
  // 내보내기 전에 실제로 열리고 표시가 들어 있는지 확인
  const test = await pdfjsLib.getDocument({ data: out.slice(), isEvalSupported: false }).promise;
  try {
    const got = await (await test.getPage(nums[0])).getAnnotations();
    if (test.numPages !== doc.numPages || got.length < pages[0].marks.length) throw new Error('verify failed');
  } finally { test.destroy(); }
  return out;
}
async function exportPdf() {
  closePop();
  if (!ANN.list.length) { toast('저장할 표시가 없습니다.'); return; }
  const id = S.docId, name = bookName() + ' (표시).pdf';
  loading(true, 'PDF 사본을 만드는 중…');
  try {
    const out = await buildPdf();
    if (id !== S.docId) return;
    deliver(out, name, 'application/pdf', '필기와 형광펜, 메모가 들어간 PDF 사본을 저장했습니다(다운로드 폴더). 원본은 그대로입니다.');
  } catch (err) {
    console.error(err);
    toast(err && err.code === 'encrypted'
      ? '암호나 보안이 걸린 PDF는 사본으로 저장할 수 없습니다. 대신 "표시 파일로 저장"을 이용해 주세요.'
      : '이 PDF는 구조가 특이해 사본을 만들지 못했습니다. 대신 "표시 파일로 저장"을 이용해 주세요.', 8000);
  } finally { loading(false); }
}
$('#savePdf').addEventListener('click', exportPdf);
$('#saveMarks').addEventListener('click', exportMarks);
$('#copyMarks').addEventListener('click', copyMarks);
$('#loadMarks').addEventListener('click', () => $('#marksFile').click());
$('#marksFile').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importMarks(f); });

/* ------------------------------------------------------------- 백업
 * 모든 책의 표시와 읽던 곳·책갈피를 파일 하나로. PDF 원본은 넣지 않는다. 불러올 때는 지우지 않고 합친다 */
const BK_AT = 'reader.backupAt', BK_NEED = 'reader.backupNeed', BK_ASK = 'reader.backupAsk', DAY = 864e5;
const stamp = (k) => { try { return +localStorage.getItem(k) || 0; } catch (_) { return 0; } };
const setStamp = (k, v) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch (_) { /* 자리 없음 */ } };
const ymd = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const goodKey = (k) => typeof k === 'string' && k.length < 600 && /^reader\.ann:.*\|\d+\|[1-9]\d*$/s.test(k);
function backupUi() { const t = stamp(BK_AT); $('#bkInfo').textContent = t ? `마지막 백업: ${ymd(t)}` : '아직 백업한 적이 없습니다.'; }
async function gatherBackup() {
  const books = {}, pos = {};
  await Marks.flush();
  for (const r of await Marks.all()) if (goodKey(r.k)) (books[r.k] = books[r.k] || []).push(...r.marks);
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    try {
      if (k.startsWith('reader.pos:')) pos[k.slice(11)] = JSON.parse(localStorage.getItem(k));
      else if (goodKey(k)) (books[k] = books[k] || []).push(...JSON.parse(localStorage.getItem(k)));      // 보관함을 못 쓰는 브라우저
    } catch (_) { /* 깨진 기록 */ }
  }
  return { app: 'bookshelf-pdf-reader', kind: 'backup', v: 1, at: Date.now(), books, pos };
}
async function runBackup() {
  closePop();
  loading(true, '백업 파일을 만드는 중…');
  let j = null;
  try { j = await gatherBackup(); } catch (err) { console.warn('backup', err); } finally { loading(false); }
  if (!j) { toast('보관해 둔 표시를 읽지 못해 백업하지 못했습니다. 앱을 다시 연 뒤 해 보세요.', 6000); return; }
  const n = Object.values(j.books).filter((a) => a.length).length;
  if (!n && !Object.keys(j.pos).length) { toast('아직 백업할 것이 없습니다.', 2500); return; }
  deliver(JSON.stringify(j), `책장 백업 ${ymd(j.at)}.json`, 'application/json', `표시가 있는 책 ${n}권과 읽던 곳을 백업했습니다(다운로드 폴더). 다른 곳에도 복사해 두면 안전합니다.`,
    () => { setStamp(BK_AT, j.at); if (stamp(BK_NEED) <= j.at) setStamp(BK_NEED, 0); backupUi(); });
}
async function restoreBackup(j) {
  if (!j.books || typeof j.books !== 'object' || !j.pos || typeof j.pos !== 'object') { toast('백업 파일이 손상되었습니다.', 4000); return; }
  const keys = Object.keys(j.books).filter((k) => goodKey(k) && Array.isArray(j.books[k]));
  if (!window.confirm(`${j.at ? ymd(j.at) + '에 만든 ' : ''}백업을 불러올까요?\n표시가 있는 책 ${keys.length}권. 지금 있는 표시는 지우지 않고 합칩니다.\n(백업한 뒤에 지운 표시는 다시 나타날 수 있습니다)`)) return;
  loading(true, '백업을 불러오는 중…');
  let add = 0, places = 0, ok = true;
  try {
    for (const k of keys) {
      const n = +k.slice(k.lastIndexOf('|') + 1), have = new Map((await Marks.load(k)).map((m) => [m.id, m])), touched = new Set();
      if (Marks.down) { ok = false; break; }
      for (const raw of j.books[k]) {
        const m = cleanMark(raw, n), old = m && have.get(m.id);
        if (!m || (old && old.m >= m.m)) continue;
        if (old) touched.add(old.p);
        have.set(m.id, m); touched.add(m.p); add++;
      }
      for (const p of touched) Marks.put(k, p, [...have.values()].filter((m) => m.p === p));
      if (touched.size && !(await Marks.flush())) { ok = false; break; }
    }
    for (const [k, r] of Object.entries(j.pos)) {
      if (k.length > 600 || !r || !(r.p >= 1) || !Number.isFinite(r.t)) continue;
      const key = 'reader.pos:' + k; let old = null;
      try { old = JSON.parse(localStorage.getItem(key)); } catch (_) { /* 깨진 기록 */ }
      if (old && old.t >= r.t) continue;
      const bm = [...new Set([...(old && Array.isArray(old.bm) ? old.bm : []), ...(Array.isArray(r.bm) ? r.bm : [])])].filter((x) => Number.isInteger(x) && x > 0);
      localStorage.setItem(key, JSON.stringify({ p: Math.round(r.p), m: r.m === 'single' || r.m === 'double' ? r.m : null, bm, t: r.t, cr: r.cr })); places++;
    }
  } catch (err) { console.warn('restore', err); ok = false; } finally { loading(false); }
  if (S.pdf && ANN.key) annSync(JSON.stringify({ k: ANN.key }));
  renderShelf();
  toast(ok ? `백업을 불러왔습니다. 표시 ${add}개, 읽던 곳 ${places}권. 같은 PDF를 열면 나타납니다.` : '일부만 불러왔습니다. 저장 공간을 확인한 뒤 다시 해 주세요.', 7000);
}
// 백업하지 않은 표시가 2주 넘게 쌓이면 책을 열 때 알림 (일주일에 한 번까지)
function backupNudge() {
  const need = stamp(BK_NEED), now = Date.now();
  if (!need) { if (ANN.list.length && !stamp(BK_AT)) setStamp(BK_NEED, now); return; }
  if (now - need < 14 * DAY || now - stamp(BK_ASK) < 7 * DAY) return;
  setStamp(BK_ASK, now);
  const at = stamp(BK_AT);
  toast(at ? `백업한 지 ${Math.floor((now - at) / DAY)}일이 지났습니다. 필기와 메모는 이 기기에만 있습니다.` : '필기와 메모는 이 기기에만 있습니다. 파일로 백업해 두세요.', 12000, { label: '지금 백업', fn: runBackup });
}
$('#bkSave').addEventListener('click', runBackup);
$('#bkLoad').addEventListener('click', () => $('#marksFile').click());
backupUi();

applyCfg();
Lib.start();
new ResizeObserver(() => layout()).observe(stage);
layout(); updateUI();

const qs = new URLSearchParams(location.search).get('file');
if (qs) openUrl(qs);

/* ------------------------------------------- 웹에 올린 판: 오프라인 · 새 버전 */
if (WEB_VER) {
  $('#ver').textContent = '버전 ' + WEB_VER; $('#ver').hidden = false;
  const alone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  $('#iosHint').hidden = !IS_IOS || !!alone;
  if ('serviceWorker' in navigator) {
    const bar = $('#upd');
    let reg = null, asked = false, checked = Date.now();
    const offer = () => {
      if (!reg || !reg.waiting || !navigator.serviceWorker.controller) return;
      $('#updMsg').textContent = S.pdf && CFG.shelf ? '새 버전이 있습니다. 바꾼 뒤 책장에서 책을 누르면 이어서 볼 수 있습니다.' : S.pdf ? '새 버전이 있습니다. 바꾸면 PDF를 다시 골라 열어야 합니다(표시와 읽던 쪽은 남습니다).' : '새 버전이 있습니다.';
      bar.hidden = false;
    };
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((r) => {
      reg = r; offer();
      r.addEventListener('updatefound', () => {
        const w = r.installing;
        if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') offer(); });
      });
    }).catch((err) => console.warn('오프라인 저장을 쓸 수 없습니다', err));
    $('#updGo').addEventListener('click', () => { closePop(); asked = true; bar.hidden = true; if (reg && reg.waiting) reg.waiting.postMessage('update'); });
    $('#updLater').addEventListener('click', () => { bar.hidden = true; });
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (asked) location.reload(); });   // 직접 누른 때에만 다시 엶
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && reg && Date.now() - checked > 3600e3) { checked = Date.now(); reg.update().catch(() => {}); }
    });
  }
}

// 디버깅/테스트용
window.__reader = { S, Z, CFG, curlGeometry, go, jump, cache, lens, RD, textData, getText, setZoom, applyCfg, hiCache, pageLayout, lensMoveLine, ANN, zoomTo, panBy, setTool, annDo, annUndo, bookToScreen, buildPdf, importMarks, openPdf, marksPayload, crop: () => CROP, setCrop, LINKS, gatherBackup, restoreBackup, backupNudge, Marks, Lib, FIND, findRun, findStep, openFile, setInk };
})();
