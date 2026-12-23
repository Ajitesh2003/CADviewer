// CAD Viewer - shows a pack made by cad2pack.py.
// RULE: every number shown comes from the exact CAD data in pack.json. Anything taken from the display
// mesh is marked "≈" in orange. Measurements on moved/exploded parts are marked "NOT design position".
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';

const $ = (id) => document.getElementById(id);
const D = 2;                                   // decimals for mm
const f2 = (x) => (Math.abs(x) < 0.5 * 10 ** -D ? 0 : x).toFixed(D);
const fa = (x) => x.toFixed(2);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const V = (a) => new THREE.Vector3(a[0], a[1], a[2]);
const store = { get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { } } };

// ---------------- state ----------------
let pack, base, sceneBox = new THREE.Box3(), sceneSize = 1;
const insts = [];          // {node, group, mesh, lines, part, pi, name, el(tree row), origin:{p,q,s}, center}
const nodeObjs = [];       // every tree node group (for move / reset)
let tool = 'select', picks = [], selInst = null, xray = false;
let datum = new THREE.Vector3(0, 0, 0), datumLabel = 'file origin';
let moved = new Set(), explodeK = 0;
let section = { on: false, axis: 'x', flip: false, t: 0.5 };
const clipPlane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0);

// ---------------- three setup ----------------
const canvas = $('cv');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.localClippingEnabled = true;
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xe9edf1);
const persp = new THREE.PerspectiveCamera(35, 1, 0.1, 1e6);
const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -1e6, 1e6);
let camera = persp;
let upAxis = store.get('cv_up', 'z');
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a96a3, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
scene.add(sun);
const world = new THREE.Group(); scene.add(world);
const overlay = new THREE.Group(); scene.add(overlay);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true; controls.dampingFactor = 0.15;
const tctl = new TransformControls(camera, canvas);
tctl.setSize(0.9);
tctl.addEventListener('dragging-changed', (e) => { controls.enabled = !e.value; });
tctl.addEventListener('objectChange', () => followPivot());
scene.add(tctl);
// The arrows sit on a pivot at the centre of the picked part (a part's own origin can be far from the part);
// the part follows every slide / turn of the pivot.
const pivot = new THREE.Object3D(); scene.add(pivot);
const pivot0 = new THREE.Matrix4(), grp0 = new THREE.Matrix4();
let moveObj = null;
function attachMove(group) {
  moveObj = group;
  world.updateMatrixWorld(true);
  new THREE.Box3().setFromObject(group).getCenter(pivot.position);
  pivot.quaternion.identity(); pivot.scale.set(1, 1, 1); pivot.updateMatrixWorld(true);
  pivot0.copy(pivot.matrixWorld).invert(); grp0.copy(group.matrixWorld);
  tctl.attach(pivot);
}
function detachMove() { tctl.detach(); moveObj = null; }
function followPivot() {
  const o = moveObj; if (!o) return;
  pivot.updateMatrixWorld(true); o.parent.updateMatrixWorld(true);
  const m = pivot.matrixWorld.clone().multiply(pivot0).multiply(grp0).premultiply(o.parent.matrixWorld.clone().invert());
  m.decompose(o.position, o.quaternion, o.scale);
  o.updateMatrixWorld(true);
  moved.add(o); markMoved();
}

function resize() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  renderer.setSize(w, h, false);
  persp.aspect = w / h; persp.updateProjectionMatrix();
  const hh = (ortho.top - ortho.bottom) / 2 || 1;
  ortho.left = -hh * w / h; ortho.right = hh * w / h; ortho.updateProjectionMatrix();
}
window.addEventListener('resize', resize);

// ---------------- loading ----------------
async function fetchProgress(url, label, part, total) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(label + ' not found (' + r.status + ')');
  const len = +r.headers.get('Content-Length') || 0;
  if (!r.body || !len) { const b = await r.arrayBuffer(); return b; }
  const reader = r.body.getReader(); const chunks = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    chunks.push(value); got += value.length;
    $('pbar').style.width = (100 * (part + got / len) / total) + '%';
    $('ptext').textContent = label + ' ' + (got / 1048576).toFixed(1) + ' / ' + (len / 1048576).toFixed(1) + ' MB';
  }
  const out = new Uint8Array(got); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
  return out.buffer;
}

async function load() {
  const id = new URLSearchParams(location.search).get('p') || location.hash.replace('#', '');
  if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) {
    $('title').textContent = 'No model in this link';
    $('ptext').textContent = 'Open the link that was shared with you (it ends with ?p=…).';
    return;
  }
  base = 'v/' + id + '/';
  const pj = await fetchProgress(base + 'pack.json', 'Model data', 0, 2);
  pack = JSON.parse(new TextDecoder().decode(pj));
  const bin = await fetchProgress(base + 'mesh.bin', 'Model shape', 1, 2);
  build(bin);
  $('progress').hidden = true;
}

// ---------------- scene build ----------------
function build(bin) {
  const m = pack.meta;
  document.title = m.title + ' - 3D check';
  $('title').textContent = m.title;
  $('sub').textContent = `${m.format} · file units: ${m.file_units} · shown in mm · ID ${m.fp} · ${m.converted}`;
  $('bDown').href = base + m.original;
  $('bDown').setAttribute('download', m.source);
  const nC = pack.checks.filter((c) => c.lvl !== 'info').length;
  $('nChecks').textContent = nC; $('nChecks').classList.toggle('zero', nC === 0);

  // geometry per part (shared by instances)
  pack.parts.forEach((p) => {
    const pos = new Float32Array(bin, p.bin.pos[0], p.bin.pos[1]);
    const idx = new Uint32Array(bin, p.bin.idx[0], p.bin.idx[1]);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeVertexNormals();
    g.computeBoundingBox(); g.computeBoundingSphere();
    p.geo = g;
    const lin = new Float32Array(bin, p.bin.lin[0], p.bin.lin[1]);
    const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.BufferAttribute(lin, 3));
    const li = [];   // draw real edges only (no seam lines on round faces)
    p.edges.forEach((e) => { if (!e.seam && e.seg) for (let k = e.seg[0]; k < e.seg[0] + e.seg[1]; k++) li.push(k); });
    lg.setIndex(li);
    p.lgeo = lg;
    p.faceStart = p.faces.map((f) => f.tri[0]);
    p.faceHole = {};
    p.holes.forEach((h, hi) => h.faces.forEach((fi) => { p.faceHole[fi] = hi; }));
  });

  const treeEl = $('tree');
  const mk = (node, parentObj, depth, parentEl) => {
    const g = new THREE.Group();
    const mm = new THREE.Matrix4().fromArray(node.m || new THREE.Matrix4().elements);
    mm.decompose(g.position, g.quaternion, g.scale);
    g.userData.origin = { p: g.position.clone(), q: g.quaternion.clone(), s: g.scale.clone() };
    g.userData.node = node;
    parentObj.add(g); nodeObjs.push(g);
    const row = document.createElement('div');
    row.className = 'tn'; row.style.paddingLeft = (8 + depth * 14) + 'px';
    row.innerHTML = `<input type="checkbox" checked aria-label="show"><span class="nm"></span><span class="ct"></span>`;
    row.querySelector('.nm').textContent = node.n;
    parentEl.appendChild(row);
    g.userData.row = row;
    row.querySelector('input').addEventListener('change', (e) => { g.visible = e.target.checked; });
    if (node.p !== undefined) {
      const p = pack.parts[node.p];
      const mat = new THREE.MeshStandardMaterial({ color: p.color || '#9aa8b6', metalness: 0.15, roughness: 0.65, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, clippingPlanes: [clipPlane], clipShadows: true });
      const mesh = new THREE.Mesh(p.geo, mat);
      const lines = new THREE.LineSegments(p.lgeo, new THREE.LineBasicMaterial({ color: 0x1b2530, transparent: true, opacity: 0.55, clippingPlanes: [clipPlane] }));
      g.add(mesh, lines);
      const inst = { node, group: g, mesh, lines, part: p, pi: node.p, name: node.n, el: row, baseColor: new THREE.Color(p.color || '#9aa8b6') };
      mesh.userData.inst = inst; insts.push(inst);
      const nh = p.holes.filter((h) => h.kind === 'hole').length;
      row.querySelector('.ct').textContent = nh ? nh + ' holes' : '';
      row.addEventListener('click', (e) => { if (e.target.tagName !== 'INPUT') { selectInst(inst); showPart(inst); } });
    } else {
      row.addEventListener('click', (e) => { if (e.target.tagName !== 'INPUT') { /* assembly row: toggle children */ } });
    }
    (node.c || []).forEach((c) => mk(c, g, depth + 1, parentEl));
  };
  pack.tree.forEach((n) => mk(n, world, 0, treeEl));
  world.updateMatrixWorld(true);
  sceneBox.setFromObject(world);
  sceneSize = sceneBox.getSize(new THREE.Vector3()).length() || 1;
  insts.forEach((i) => { i.center = new THREE.Box3().setFromObject(i.mesh).getCenter(new THREE.Vector3()); });
  section.on = false; applySection();
  setUp(upAxis, false);
  resize();
  view('iso');
  renderChecksBadge();
  animate();
}

function renderChecksBadge() {
  if (pack.checks.some((c) => c.lvl !== 'info')) $('bChecks').title = 'Points to confirm before making the parts';
}

// ---------------- camera / views ----------------
function setUp(ax, refit = true) {
  upAxis = ax; store.set('cv_up', ax);
  const up = ax === 'z' ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  persp.up.copy(up); ortho.up.copy(up);
  $('bUp').textContent = ax.toUpperCase() + ' up';
  if (refit) view('iso');
}
function viewDir(v) {
  const z = upAxis === 'z';
  switch (v) {
    case 'top': return z ? [0, -0.0001, 1] : [0, 1, 0.0001];
    case 'front': return z ? [0, -1, 0] : [0, 0, 1];
    case 'right': return [1, 0, 0];
    default: return z ? [1, -1, 0.8] : [1, 0.8, 1];
  }
}
function view(v) {
  const box = visibleBox();
  const c = box.getCenter(new THREE.Vector3());
  const r = box.getSize(new THREE.Vector3()).length() / 2 || 1;
  let dir = v === 'fit' ? camera.position.clone().sub(controls.target).normalize() : V(viewDir(v)).normalize();
  if (!isFinite(dir.x) || dir.lengthSq() === 0) dir = V(viewDir('iso')).normalize();
  const dist = r / Math.sin(THREE.MathUtils.degToRad(persp.fov / 2)) * 1.08;
  persp.position.copy(c).addScaledVector(dir, dist);
  persp.near = dist / 1000; persp.far = dist * 100; persp.updateProjectionMatrix();
  ortho.position.copy(c).addScaledVector(dir, r * 4);
  const asp = canvas.clientWidth / canvas.clientHeight || 1;
  ortho.top = r * 1.08; ortho.bottom = -r * 1.08; ortho.left = -r * 1.08 * asp; ortho.right = r * 1.08 * asp; ortho.zoom = 1;
  ortho.near = -r * 100; ortho.far = r * 100; ortho.updateProjectionMatrix();
  controls.target.copy(c); camera.lookAt(c); controls.update();
}
function visibleBox() {
  const b = new THREE.Box3();
  insts.forEach((i) => { if (isShown(i)) b.expandByObject(i.mesh); });
  return b.isEmpty() ? sceneBox.clone() : b;
}
function isShown(i) { let o = i.group; while (o) { if (!o.visible) return false; o = o.parent; } return true; }
function setCamera(o) {
  const t = controls.target.clone();
  const from = camera, to = o ? ortho : persp;
  if (from === to) return;
  const dir = from.position.clone().sub(t).normalize();
  if (o) {
    const d = from.position.distanceTo(t);
    const h = d * Math.tan(THREE.MathUtils.degToRad(persp.fov / 2));
    const asp = canvas.clientWidth / canvas.clientHeight;
    ortho.top = h; ortho.bottom = -h; ortho.left = -h * asp; ortho.right = h * asp; ortho.zoom = 1;
    ortho.position.copy(t).addScaledVector(dir, d); ortho.near = -sceneSize * 100; ortho.far = sceneSize * 100;
    ortho.updateProjectionMatrix();
  } else {
    const h = (ortho.top - ortho.bottom) / 2 / ortho.zoom;
    const d = h / Math.tan(THREE.MathUtils.degToRad(persp.fov / 2));
    persp.position.copy(t).addScaledVector(dir, d);
  }
  to.up.copy(from.up);
  camera = to; controls.object = to; tctl.camera = to; camera.lookAt(t); controls.update();
  $('bOrtho').textContent = o ? 'Flat' : 'Persp';
}
document.querySelectorAll('#views [data-v]').forEach((b) => b.addEventListener('click', () => view(b.dataset.v)));
$('bOrtho').addEventListener('click', () => setCamera(camera === persp));
$('bUp').addEventListener('click', () => setUp(upAxis === 'z' ? 'y' : 'z'));

// ---------------- render loop / labels ----------------
const labels = [];   // {el, pos:Vector3}
function addLabel(text, pos, cls) {
  const el = document.createElement('div'); el.className = 'lbl ' + (cls || ''); el.textContent = text;
  $('labels').appendChild(el); labels.push({ el, pos }); return el;
}
function clearOverlay() {
  overlay.children.slice().forEach((c) => { overlay.remove(c); c.geometry?.dispose(); });
  labels.splice(0).forEach((l) => l.el.remove());
}
function animate() {
  requestAnimationFrame(animate);
  controls.update();
  sun.position.copy(camera.position);
  renderer.render(scene, camera);
  const w = canvas.clientWidth, h = canvas.clientHeight;
  for (const l of labels) {
    const p = l.pos.clone().project(camera);
    l.el.style.display = p.z > 1 ? 'none' : '';
    l.el.style.left = ((p.x + 1) / 2 * w) + 'px'; l.el.style.top = ((1 - p.y) / 2 * h) + 'px';
  }
  scaleMarkers();
}
function pxToWorld(at) {
  if (camera.isOrthographicCamera) return (camera.top - camera.bottom) / camera.zoom / canvas.clientHeight;
  const d = camera.position.distanceTo(at);
  return 2 * d * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) / canvas.clientHeight;
}
const markers = [];
function marker(pos, color) {
  const m = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color, depthTest: false }));
  m.position.copy(pos); m.renderOrder = 10; overlay.add(m); markers.push(m); return m;
}
function scaleMarkers() { for (const m of markers) if (m.parent) m.scale.setScalar(pxToWorld(m.position) * 5); }
function segment(a, b, color) {
  const g = new THREE.BufferGeometry().setFromPoints([a, b]);
  const l = new THREE.Line(g, new THREE.LineBasicMaterial({ color, depthTest: false }));
  l.renderOrder = 9; overlay.add(l); return l;
}
function highlightFaces(inst, faceIdx, color) {
  const p = inst.part; const src = p.geo.index.array; const tris = [];
  for (const fi of faceIdx) { const [s, n] = p.faces[fi].tri; for (let k = s * 3; k < (s + n) * 3; k++) tris.push(src[k]); }
  const g = new THREE.BufferGeometry(); g.setAttribute('position', p.geo.attributes.position); g.setIndex(tris);
  const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.55, depthTest: true, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, clippingPlanes: [clipPlane] }));
  m.matrixAutoUpdate = false; m.matrix.copy(inst.mesh.matrixWorld); m.renderOrder = 5;
  overlay.add(m);
}

// ---------------- picking ----------------
const ray = new THREE.Raycaster();
let down = null, lastTap = null;
const DBL_MS = 400, DBL_PX = 30;   // double tap: second tap within 0.4 s and 30 px of the first
canvas.addEventListener('pointerdown', (e) => {
  down = { x: e.clientX, y: e.clientY, t: Date.now() };
  // finger drag on the part being moved: the arrows win if one was touched (tctl handles pointerdown before this)
  if (drag && drag.pending && drag.id === e.pointerId) {
    drag.pending = false;
    if (tctl.dragging) drag = null;
    else canvas.setPointerCapture(e.pointerId);
  }
});
canvas.addEventListener('pointerup', (e) => {
  if (!down || tctl.dragging || (drag && drag.live)) return;
  const moveD = Math.hypot(e.clientX - down.x, e.clientY - down.y);
  if (moveD > 6 || Date.now() - down.t > 600) return;
  const now = Date.now();
  if (lastTap && now - lastTap.t < DBL_MS && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < DBL_PX) {
    const snap = lastTap; lastTap = null;
    onDoubleTap(e.clientX, e.clientY, snap);
    return;
  }
  lastTap = { x: e.clientX, y: e.clientY, t: now, tool, datum: datum.clone(), datumLabel, hadAxes: !!datumObj };
  onTap(e.clientX, e.clientY);
});

// ---------------- double tap a part = pick it up and move it ----------------
// Works in every tool. The part is selected, the Move tool opens with the arrows on it, and the part follows the
// finger (or the mouse). Touching an arrow moves it in that one direction only; X / Y / Z locks the finger too.
const coarse = window.matchMedia && matchMedia('(pointer: coarse)').matches;
if (coarse) tctl.setSize(1.4);              // bigger arrows for fingers
let moveLock = 'free';                      // free | x | y | z
let drag = null;                            // {id, obj, plane, hit0, pos0, sx, sy, pending, live}
const fingers = new Set();
const AXES = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };
const under = (o, root) => { while (o) { if (o === root) return true; o = o.parent; } return false; };

function onDoubleTap(cx, cy, snap) {
  if (snap.tool === 'datum') {   // the first tap set a datum: undo it, a double tap is not a datum pick
    datum.copy(snap.datum); datumLabel = snap.datumLabel;
    if (snap.hadAxes) showDatum(); else if (datumObj) { scene.remove(datumObj); datumObj = null; }
  }
  const h = hitAt(cx, cy);
  if (h) { pickForMove(h.object.userData.inst); return; }
  if (tool === 'move') { detachMove(); selectInst(null); clearOverlay(); markers.length = 0; info(moveHint()); }
}
function pickForMove(inst) {
  if (tool !== 'move') setTool('move');
  clearOverlay(); markers.length = 0; picks = [];
  selectInst(inst); attachMove(inst.group); applyLock();
  showPart(inst);
  $('infoBody').insertAdjacentHTML('beforeend', '<p class="hint">Drag the part to move it. Drag an arrow, or pick X / Y / Z, to move it in one direction only. Reset puts it back.</p>');
}
function moveHint() {
  return '<h3>Move</h3><p class="hint">Double-tap a part (or tap it here) to pick it up, then drag it with your finger, or drag an arrow to move it in one direction. ' +
    'Reset puts every part back to the design position. Moving never changes the design.</p>';
}
function applyLock() {
  tctl.showX = moveLock === 'free' || moveLock === 'x';
  tctl.showY = moveLock === 'free' || moveLock === 'y';
  tctl.showZ = moveLock === 'free' || moveLock === 'z';
}
function rayAt(cx, cy) {
  const r = canvas.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1), camera);
  return ray.ray;
}
// capture phase: runs before OrbitControls, so touching the picked part drags it instead of turning the view
canvas.addEventListener('pointerdown', (e) => {
  if (e.isPrimary) fingers.clear();
  fingers.add(e.pointerId);
  if (fingers.size > 1 || drag || tool !== 'move' || !moveObj || !tctl.object || tctl.mode !== 'translate' || e.button !== 0) return;
  const h = hitAt(e.clientX, e.clientY);
  if (!h || !under(h.object, moveObj)) return;
  controls.enabled = false;
  drag = { id: e.pointerId, obj: moveObj, hit0: h.point.clone(), pos0: pivot.position.clone(),
    plane: new THREE.Plane().setFromNormalAndCoplanarPoint(camera.getWorldDirection(new THREE.Vector3()), h.point),
    sx: e.clientX, sy: e.clientY, pending: true, live: false };
}, true);
canvas.addEventListener('pointermove', (e) => {
  if (!drag || drag.pending || drag.id !== e.pointerId) return;
  if (!drag.live && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 5) return;
  drag.live = true;
  const r = rayAt(e.clientX, e.clientY);
  let d;
  if (moveLock === 'free') {           // in the screen plane through the touched point
    const p = r.intersectPlane(drag.plane, new THREE.Vector3()); if (!p) return;
    d = p.sub(drag.hit0);
  } else {                             // along one axis: point of the axis line closest to the finger ray
    const a = AXES[moveLock], w = drag.hit0.clone().sub(r.origin);
    const b = a.dot(r.direction), den = 1 - b * b; if (den < 1e-4) return;   // axis points at the eye
    const s = THREE.MathUtils.clamp((b * r.direction.dot(w) - a.dot(w)) / den, -sceneSize * 5, sceneSize * 5);
    d = a.clone().multiplyScalar(s);
  }
  pivot.position.copy(drag.pos0).add(d);   // pivot is in the scene (world) frame
  followPivot();
  const inst = insts.find((i) => i.group === drag.obj);
  info(`<h3>Moving ${esc(inst ? inst.name : 'part')}</h3><table class="xyz"><tr><td>Moved by</td><td>X</td><td class="n">${f2(d.x)}</td><td>Y</td><td class="n">${f2(d.y)}</td><td>Z</td><td class="n">${f2(d.z)}</td></tr></table>` +
    '<p class="warn">Moved: not the design position. Reset puts it back.</p>');
});
const endDrag = (e) => {
  fingers.delete(e.pointerId);
  if (drag && drag.id === e.pointerId) {
    if (drag.live) { const inst = insts.find((i) => i.group === drag.obj); if (inst) showPart(inst); }
    drag = null; if (!tctl.dragging) controls.enabled = true;
  }
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

function hitAt(cx, cy) {
  const r = canvas.getBoundingClientRect();
  const ndc = new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  const meshes = insts.filter(isShown).map((i) => i.mesh);
  const hits = ray.intersectObjects(meshes, false).filter((h) => !section.on || clipPlane.distanceToPoint(h.point) >= -1e-6);
  if (!hits.length) return null;
  const h = hits[0]; h.ndc = ndc; h.screen = { x: cx - r.left, y: cy - r.top };
  return h;
}
function faceOf(p, tri) {
  const a = p.faceStart; let lo = 0, hi = a.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (a[mid] <= tri) lo = mid; else hi = mid - 1; }
  return lo;
}
const toW = (inst, a) => V(a).applyMatrix4(inst.mesh.matrixWorld);
const dirW = (inst, a) => V(a).transformDirection(inst.mesh.matrixWorld);
function toScreen(p) {
  const v = p.clone().project(camera);
  return { x: (v.x + 1) / 2 * canvas.clientWidth, y: (1 - v.y) / 2 * canvas.clientHeight };
}

// Build an exact entity from a tap: vertex > circle edge > straight edge > face (plane / hole / pin / radius)
function entityAt(cx, cy) {
  const h = hitAt(cx, cy); if (!h) return null;
  const inst = h.object.userData.inst, p = inst.part;
  const fi = faceOf(p, h.faceIndex), f = p.faces[fi];
  const wpp = pxToWorld(h.point);
  const base = { inst, fi, hit: h.point.clone(), moved: instMoved(inst) };
  const holeEnt = (hi) => { const hd = p.holes[hi]; return { ...base, kind: hd.kind, h: hd, hi, p: toW(inst, hd.p0), p1: toW(inst, hd.p1), dir: dirW(inst, hd.a), r: hd.r }; };
  // a tap anywhere on a hole or pin wall = that hole / pin (its centre line), never a seam point
  const fh = p.faceHole[fi];
  if (fh !== undefined && (p.holes[fh].kind === 'hole' || p.holes[fh].kind === 'boss')) return holeEnt(fh);
  let best = null;
  for (const ei of f.e) {
    const e = p.edges[ei]; if (!e.p0 || e.seam || e.t === 'degen' || (e.t === 'circle' && e.full)) continue;   // real corners only
    for (const q of [e.p0, e.p1]) {
      const w = toW(inst, q), s = toScreen(w); const d = Math.hypot(s.x - h.screen.x, s.y - h.screen.y);
      if (d <= 12 && (!best || best.rank > 0 || d < best.d)) best = { rank: 0, d, ent: { ...base, kind: 'vertex', p: w } };
    }
  }
  if (!best) for (const ei of f.e) {
    const e = p.edges[ei];
    if (e.t === 'circle') {
      const c = toW(inst, e.c), n = dirW(inst, e.n); const w = h.point.clone().sub(c);
      const hh = w.dot(n); const rho = w.clone().addScaledVector(n, -hh).length();
      const d = Math.hypot(hh, rho - e.r) / wpp;
      if (d <= 10 && (!best || d < best.d)) {
        // rim of a hole / pin -> the hole / pin itself (centre line), so spacing is always centre to centre
        const hi = p.holes.findIndex((hd) => (hd.kind === 'hole' || hd.kind === 'boss') && Math.abs(hd.r - e.r) < 1e-3 &&
          new THREE.Vector3(...e.c).sub(V(hd.p0)).cross(V(hd.a)).length() < 1e-3);
        best = { rank: 1, d, ent: hi >= 0 ? holeEnt(hi) : { ...base, kind: 'circle', p: c, n, r: e.r, full: e.full, ei } };
      }
    }
  }
  if (!best) for (const ei of f.e) {
    const e = p.edges[ei];
    if (e.t === 'line' && !e.seam) {
      const a = toW(inst, e.p0), b = toW(inst, e.p1); const ab = b.clone().sub(a); const t = THREE.MathUtils.clamp(h.point.clone().sub(a).dot(ab) / ab.lengthSq(), 0, 1);
      const d = a.clone().addScaledVector(ab, t).distanceTo(h.point) / wpp;
      if (d <= 8 && (!best || d < best.d)) best = { rank: 2, d, ent: { ...base, kind: 'line', a, b, dir: ab.clone().normalize(), len: e.len, ei } };
    }
  }
  if (best) return best.ent;
  if (f.t === 'plane') return { ...base, kind: 'plane', o: toW(inst, f.o), n: dirW(inst, f.n), f };
  if (f.t === 'cyl') {
    if (fh !== undefined) return holeEnt(fh);
    return { ...base, kind: 'cyl', p: toW(inst, f.o), dir: dirW(inst, f.a), r: f.r, f };
  }
  if (f.t === 'cone') return { ...base, kind: 'cone', f, p: toW(inst, f.apex), dir: dirW(inst, f.a) };
  if (f.t === 'sphere') return { ...base, kind: 'sphere', f, p: toW(inst, f.o) };
  if (f.t === 'torus') return { ...base, kind: 'torus', f, p: toW(inst, f.o), dir: dirW(inst, f.a) };
  return { ...base, kind: 'point', p: h.point.clone(), approx: true };
}
function instMoved(inst) { let o = inst.group; while (o) { if (moved.has(o)) return true; o = o.parent; } return explodeK > 0; }

// ---------------- describing entities ----------------
const rel = (p) => p.clone().sub(datum);
const axisName = (d) => {
  const ax = [['X', d.x], ['Y', d.y], ['Z', d.z]].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))[0];
  return Math.abs(ax[1]) > 0.99999 ? (ax[1] > 0 ? '+' : '−') + ax[0] : `(${d.x.toFixed(4)}, ${d.y.toFixed(4)}, ${d.z.toFixed(4)})`;
};
function xyzRows(p, label) {
  const r = rel(p);
  return `<table class="xyz"><tr><td>${esc(label)}</td><td>X</td><td class="n">${f2(r.x)}</td><td>Y</td><td class="n">${f2(r.y)}</td><td>Z</td><td class="n">${f2(r.z)}</td></tr></table>`;
}
function partLine(inst) {
  const p = inst.part, s = p.size;
  return `<p class="mut">Part <b>${esc(inst.name)}</b>${p.inst > 1 ? ' (×' + p.inst + ' in model)' : ''} · size ${f2(s[0])} × ${f2(s[1])} × ${f2(s[2])}</p>`;
}
function holeText(h) {
  if (h.kind === 'hole') {
    const t = h.thru === true ? 'THRU' : h.thru === false ? 'blind, depth ' + f2(h.len) : 'depth ' + f2(h.len) + ' (ends not checked)';
    return `Ø${f2(h.d)} ${t}`;
  }
  if (h.kind === 'boss') return `${h.relieved ? 'Diamond / relieved pin' : 'Pin / round'} Ø${f2(h.d)}, length ${f2(h.len)}`;
  if (h.kind === 'arc_in') return `Inside radius R${f2(h.r)}`;
  return `Outside radius R${f2(h.r)}`;
}
function describe(ent) {
  const mv = ent.moved ? '<p class="warn">This part is moved. Positions are NOT the design position.</p>' : '';
  const dl = `<p class="mut">Positions from datum: ${esc(datumLabel)}</p>`;
  let s = '';
  switch (ent.kind) {
    case 'hole': case 'boss': case 'arc_in': case 'arc_out': {
      const h = ent.h; s += `<h3>${ent.kind === 'hole' ? 'Hole' : ent.kind === 'boss' ? 'Pin / round' : 'Radius'}</h3><div class="big">${holeText(h)}</div>`;
      if (h.tap) s += `<p class="warn">Same size as ${h.tap} tap drill. Threads are not in STEP/IGES files: check the drawing.</p>`;
      if (h.flags?.includes('not_round')) s += `<p class="warn">Not a round size: confirm it is intended.</p>`;
      if (h.rec !== undefined) s += `<p class="mut">Freeform surface recognised as a cylinder (deviation ${h.rec.toFixed(4)} mm).</p>`;
      if (h.coax) s += `<p>Same axis: ${h.coax.map((k) => esc(holeText(ent.inst.part.holes[k]))).join(' + ')} (counterbore / step)</p>`;
      if (ent.kind === 'hole' || ent.kind === 'boss') s += xyzRows(ent.p, ent.kind === 'hole' && h.thru === false ? 'Entry centre' : 'Centre (end 1)') + xyzRows(ent.p1, 'Centre (end 2)');
      s += `<p class="mut">Axis along ${axisName(ent.dir)}</p>`;
      break;
    }
    case 'plane': {
      s += `<h3>Flat face</h3>`;
      const t = thickness(ent);
      s += t ? `<div class="big ${t.approx ? 'approx' : ''}">${t.approx ? '≈ ' : ''}Thickness ${f2(t.d)}</div>` : '';
      s += `<p class="mut">Face area ${f2(ent.f.area)} mm² · normal ${axisName(ent.n)}</p>`;
      break;
    }
    case 'circle': s += `<h3>Round edge</h3><div class="big">Ø${f2(ent.r * 2)}${ent.full ? '' : ' (arc)'}</div>` + xyzRows(ent.p, 'Centre'); break;
    case 'line': s += `<h3>Straight edge</h3><div class="big">Length ${f2(ent.len)}</div>` + xyzRows(ent.a, 'End 1') + xyzRows(ent.b, 'End 2'); break;
    case 'vertex': s += `<h3>Corner point</h3>` + xyzRows(ent.p, 'Point'); break;
    case 'cyl': s += `<h3>Round face</h3><div class="big">R${f2(ent.r)}</div>`; break;
    case 'cone': s += `<h3>Cone face</h3><div class="big">Half angle ${fa(ent.f.ang)}°</div>` + xyzRows(ent.p, 'Apex'); break;
    case 'sphere': s += `<h3>Ball face</h3><div class="big">Ø${f2(ent.f.r * 2)}</div>` + xyzRows(ent.p, 'Centre'); break;
    case 'torus': s += `<h3>Torus face</h3><div class="big">R${f2(ent.f.r)} on R${f2(ent.f.ra)}</div>`; break;
    default: s += `<h3>Point on surface</h3><div class="big approx">≈ approximate</div>` + xyzRows(ent.p, '≈ Point') + `<p class="warn">Freeform surface: this point is from the display mesh, not exact.</p>`;
  }
  return s + partLine(ent.inst) + dl + mv;
}
// thickness: ray from the face into the material; exact if it lands on a parallel flat face
function thickness(ent) {
  const start = ent.hit.clone().addScaledVector(ent.n, -1e-4);
  const rc = new THREE.Raycaster(start, ent.n.clone().negate(), 0, sceneSize * 2);
  const hs = rc.intersectObject(ent.inst.mesh, false);
  for (const h of hs) {
    const f = ent.inst.part.faces[faceOf(ent.inst.part, h.faceIndex)];
    if (h.distance < 1e-5) continue;
    if (f.t === 'plane') {
      const n2 = dirW(ent.inst, f.n); const o2 = toW(ent.inst, f.o);
      if (n2.dot(ent.n) < -0.999999) return { d: Math.abs(o2.clone().sub(ent.o).dot(ent.n)) };
    }
    return { d: h.distance, approx: true };
  }
  return null;
}

// ---------------- measure between two entities ----------------
function asGeom(e) {
  switch (e.kind) {
    case 'vertex': case 'circle': case 'point': case 'sphere': return { t: 'pt', p: e.p, approx: !!e.approx };
    case 'hole': case 'boss': case 'arc_in': case 'arc_out': case 'cyl': case 'cone': case 'torus': return { t: 'ax', p: e.p, d: e.dir };
    case 'line': return { t: 'ln', p: e.a, d: e.dir };
    case 'plane': return { t: 'pl', p: e.o, n: e.n, hit: e.hit };
  }
}
const PAR = 1 - 1e-9;
function measure(a, b) {
  const A = asGeom(a), B = asGeom(b);
  const approx = A.approx || B.approx, mv = a.moved || b.moved;
  const out = { approx, moved: mv, rows: [] };
  const ptLineFoot = (p, o, d) => o.clone().addScaledVector(d, p.clone().sub(o).dot(d));
  const comp = (v) => out.rows.push(['dX', f2(v.x)], ['dY', f2(v.y)], ['dZ', f2(v.z)]);
  const T = [A.t, B.t].sort().join('-');
  const get = (t) => (A.t === t ? A : B), other = (t) => (A.t === t ? B : A);
  if (T === 'pt-pt') {
    const v = B.p.clone().sub(A.p); out.main = 'Distance ' + f2(v.length()); out.a = A.p; out.b = B.p; comp(v);
  } else if (T === 'pl-pt') {
    const P = get('pl'), Q = other('pl'); const d = Q.p.clone().sub(P.p).dot(P.n);
    out.main = 'Distance to face ' + f2(Math.abs(d)); out.a = Q.p; out.b = Q.p.clone().addScaledVector(P.n, -d);
  } else if (T === 'ax-pt' || T === 'ln-pt') {
    const L = A.t === 'pt' ? B : A, Q = A.t === 'pt' ? A : B; const f = ptLineFoot(Q.p, L.p, L.d); const v = Q.p.clone().sub(f);
    out.main = (L.t === 'ax' ? 'Distance to centre line ' : 'Distance to edge line ') + f2(v.length()); out.a = Q.p; out.b = f; comp(v);
  } else if (T === 'pl-pl') {
    const c = Math.abs(A.n.dot(B.n));
    if (c > PAR) { const d = B.p.clone().sub(A.p).dot(A.n); out.main = 'Gap between parallel faces ' + f2(Math.abs(d)); out.a = A.hit; out.b = A.hit.clone().addScaledVector(A.n, d); }
    else { const ang = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(A.n.dot(B.n), -1, 1))); out.main = 'Angle ' + fa(180 - ang) + '°'; out.rows.push(['Between face normals', fa(ang) + '°']); out.a = A.hit; out.b = B.hit; }
  } else if (T === 'ax-pl' || T === 'ln-pl') {
    const P = get('pl'), L = other('pl'); const s = Math.abs(L.d.dot(P.n));
    if (s < 1 - PAR) { const d = L.p.clone().sub(P.p).dot(P.n); out.main = (L.t === 'ax' ? 'Centre line to face ' : 'Edge to face ') + f2(Math.abs(d)); out.a = L.p; out.b = L.p.clone().addScaledVector(P.n, -d); }
    else { const ang = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(s, 0, 1))); out.main = (L.t === 'ax' ? 'Axis' : 'Edge') + ' to face angle ' + fa(ang) + '°'; out.a = L.p; out.b = P.hit; }
  } else { // ax/ln with ax/ln
    const c = Math.abs(A.d.dot(B.d));
    if (c > PAR) {
      const f = ptLineFoot(B.p, A.p, A.d); const v = B.p.clone().sub(f);
      out.main = (A.t === 'ax' && B.t === 'ax' ? 'Centre distance ' : 'Distance between parallel lines ') + f2(v.length()); out.a = f; out.b = B.p; comp(v);
    } else {
      const n = A.d.clone().cross(B.d).normalize(); const d = Math.abs(B.p.clone().sub(A.p).dot(n));
      const ang = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(c, 0, 1)));
      out.main = 'Angle ' + fa(ang) + '°'; out.rows.push(['Shortest distance between lines', f2(d)]); out.a = A.p; out.b = B.p;
    }
  }
  return out;
}

// ---------------- taps per tool ----------------
function onTap(cx, cy) {
  if (tool === 'move') {
    const h = hitAt(cx, cy);
    if (h) { const inst = h.object.userData.inst; selectInst(inst); attachMove(inst.group); applyLock(); showPart(inst); }
    else { detachMove(); }
    return;
  }
  const ent = entityAt(cx, cy);
  if (!ent) { if (tool === 'select') { clearOverlay(); markers.length = 0; selectInst(null); info('<p class="hint">Tap a part, a hole or a face to see its exact size. Double-tap a part to pick it up and move it.</p>'); } return; }
  if (tool === 'select') {
    clearOverlay(); markers.length = 0; selectInst(ent.inst, false);
    showEntity(ent, 0xff8a00);
    info(describe(ent));
  } else if (tool === 'measure') {
    if (picks.length === 2) { picks = []; clearOverlay(); markers.length = 0; }
    picks.push(ent); showEntity(ent, picks.length === 1 ? 0xff8a00 : 0x0b63ce);
    if (picks.length === 1) info('<h3>Measure</h3><p>First: ' + esc(shortName(ent)) + '</p><p class="hint">Now tap the second item.</p>');
    else {
      const r = measure(picks[0], picks[1]);
      const cls = r.approx || r.moved ? 'approx' : '';
      segment(r.a, r.b, r.approx || r.moved ? 0xc76a00 : 0x16202a);
      addLabel((r.approx ? '≈ ' : '') + r.main.replace(/^[^0-9]*?(?=[0-9−-])/, ''), r.a.clone().add(r.b).multiplyScalar(0.5), r.approx ? 'approx' : r.moved ? 'moved' : '');
      let s = `<h3>Measure</h3><div class="big ${cls}">${r.approx ? '≈ ' : ''}${esc(r.main)}</div>`;
      if (r.rows.length) s += '<table>' + r.rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="n">${esc(v)}</td></tr>`).join('') + '</table>';
      s += `<p class="mut">From: ${esc(shortName(picks[0]))}<br>To: ${esc(shortName(picks[1]))}</p>`;
      if (r.approx) s += '<p class="warn">≈ One item is a freeform surface point from the display mesh. Not exact.</p>';
      if (r.moved) s += '<p class="warn">A part is moved or exploded. This is NOT the design position. Press Reset.</p>';
      s += '<p class="hint">Tap again to start a new measurement.</p>';
      info(s);
    }
  } else if (tool === 'datum') {
    let p = ent.p || (ent.kind === 'line' ? ent.a : ent.kind === 'plane' ? ent.hit : null);
    if (ent.kind === 'plane') { info('<p class="warn">Tap a corner, a round edge or a hole for the datum (a flat face has no single point).</p>'); return; }
    datum = p.clone(); datumLabel = shortName(ent) + (ent.approx ? ' (≈)' : '');
    showDatum();
    info(`<h3>Datum set</h3><p>${esc(datumLabel)}</p><p class="mut">At X ${f2(datum.x)} Y ${f2(datum.y)} Z ${f2(datum.z)} from the file origin</p><p class="hint">All positions are now measured from this point. "File origin" goes back.</p>`);
  }
}
function shortName(e) {
  const n = e.inst.name;
  switch (e.kind) {
    case 'hole': case 'boss': case 'arc_in': case 'arc_out': return holeText(e.h) + ' in ' + n;
    case 'plane': return 'flat face of ' + n;
    case 'circle': return 'round edge Ø' + f2(e.r * 2) + ' of ' + n;
    case 'line': return 'edge ' + f2(e.len) + ' long of ' + n;
    case 'vertex': return 'corner of ' + n;
    default: return e.kind + ' of ' + n;
  }
}
function showEntity(ent, color) {
  const faces = ent.h ? ent.h.faces : (ent.kind === 'plane' || ent.kind === 'cyl' || ent.kind === 'cone' || ent.kind === 'sphere' || ent.kind === 'torus' || ent.kind === 'point') ? [ent.fi] : [];
  if (faces.length) highlightFaces(ent.inst, faces, color);
  if (ent.kind === 'line') segment(ent.a, ent.b, color);
  if (ent.kind === 'circle') ringAt(ent.p, ent.n, ent.r, color);
  if (ent.h && (ent.kind === 'hole' || ent.kind === 'boss')) { segment(ent.p, ent.p1, color); }
  const p = ent.p || ent.hit; if (p) marker(p, color);
}
function ringAt(c, n, r, color) {
  const pts = []; const u = new THREE.Vector3().crossVectors(n, Math.abs(n.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0)).normalize(); const v = n.clone().cross(u);
  for (let i = 0; i <= 64; i++) { const a = i / 64 * Math.PI * 2; pts.push(c.clone().addScaledVector(u, Math.cos(a) * r).addScaledVector(v, Math.sin(a) * r)); }
  const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color, depthTest: false })); l.renderOrder = 9; overlay.add(l);
}
let datumObj = null;
function showDatum() {
  if (datumObj) scene.remove(datumObj);
  datumObj = new THREE.AxesHelper(sceneSize * 0.06); datumObj.position.copy(datum); datumObj.material.depthTest = false; datumObj.renderOrder = 8;
  scene.add(datumObj);
}
function info(html) { $('infoBody').innerHTML = html; }
function showPart(inst) {
  const p = inst.part; const holes = p.holes.filter((h) => h.kind === 'hole');
  const groups = {};
  holes.forEach((h) => { const k = holeText(h); groups[k] = (groups[k] || 0) + 1; });
  let s = `<h3>${esc(inst.name)}</h3>` + partLine(inst);
  s += `<p class="mut">Volume ${Math.round(p.volume).toLocaleString('en-IN')} mm³${p.solids ? '' : ' · surfaces only'}</p>`;
  if (holes.length) s += '<table>' + Object.entries(groups).map(([k, n]) => `<tr><td>${n} ×</td><td>${esc(k)}</td></tr>`).join('') + '</table>';
  if (instMoved(inst)) s += '<p class="warn">Moved: not the design position.</p>';
  info(s);
}

// ---------------- selection / visibility ----------------
function selectInst(inst) {
  insts.forEach((i) => { i.mesh.material.emissive.setHex(0x000000); i.el.classList.remove('sel'); });
  selInst = inst;
  if (inst) { inst.mesh.material.emissive.setHex(0x3a2000); inst.el.classList.add('sel'); }
  applyXray();
}
function applyXray() {
  insts.forEach((i) => {
    const t = xray && i !== selInst; i.mesh.material.transparent = t; i.mesh.material.opacity = t ? 0.25 : 1; i.mesh.material.depthWrite = !t;
    i.mesh.material.needsUpdate = true;
  });
}
function setShown(inst, on) { inst.group.visible = on; inst.el.querySelector('input').checked = on; }
$('bIsolate').addEventListener('click', () => { if (!selInst) return; insts.forEach((i) => setShown(i, i === selInst)); view('fit'); });
$('bHide').addEventListener('click', () => { if (selInst) { setShown(selInst, false); selectInst(null); } });
$('bShowAll').addEventListener('click', () => { nodeObjs.forEach((g) => { g.visible = true; g.userData.row.querySelector('input').checked = true; }); });
$('bXray').addEventListener('click', (e) => { xray = !xray; e.target.classList.toggle('on', xray); applyXray(); });
$('bParts').addEventListener('click', () => { $('drawer').hidden = !$('drawer').hidden; });
$('bCloseParts').addEventListener('click', () => { $('drawer').hidden = true; });

// ---------------- tools ----------------
function setTool(t) {
  tool = t; picks = [];
  document.querySelectorAll('#tools [data-t]').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
  if (t !== 'move') detachMove();
  const o = $('toolOpts'); o.innerHTML = '';
  if (t === 'measure') info('<h3>Measure</h3><p class="hint">Tap two items: holes, faces, edges or corners. Distances come from the exact CAD data.</p>');
  if (t === 'datum') {
    o.innerHTML = '<button id="bDatum0">File origin</button>';
    $('bDatum0').addEventListener('click', () => { datum.set(0, 0, 0); datumLabel = 'file origin'; showDatum(); info('<p>Datum back to the file origin (0, 0, 0).</p>'); });
    info('<h3>Datum</h3><p class="hint">Tap a corner, a round edge or a hole. All X / Y / Z positions are then given from that point.</p><p class="mut">Now: ' + esc(datumLabel) + '</p>');
  }
  if (t === 'move') {
    o.innerHTML = '<div class="box"><button id="mT" class="on">Slide</button><button id="mR">Turn</button></div>' +
      '<div class="box" id="mLock">' + ['free', 'x', 'y', 'z'].map((a) => `<button data-lk="${a}" class="${moveLock === a ? 'on' : ''}">${a === 'free' ? 'Any' : a.toUpperCase()}</button>`).join('') + '</div>' +
      '<button id="mDone">Done</button>';
    $('mT').addEventListener('click', () => { tctl.setMode('translate'); $('mT').classList.add('on'); $('mR').classList.remove('on'); });
    $('mR').addEventListener('click', () => { tctl.setMode('rotate'); $('mR').classList.add('on'); $('mT').classList.remove('on'); });
    o.querySelectorAll('[data-lk]').forEach((b) => b.addEventListener('click', () => {
      moveLock = b.dataset.lk; o.querySelectorAll('[data-lk]').forEach((x) => x.classList.toggle('on', x === b)); applyLock();
    }));
    $('mDone').addEventListener('click', () => { selectInst(null); setTool('select'); });
    tctl.setMode('translate'); applyLock();
    info(moveHint());
  }
  if (t === 'section') {
    section.on = true;
    o.innerHTML = `<div class="box">${['x', 'y', 'z'].map((a) => `<button data-ax="${a}" class="${section.axis === a ? 'on' : ''}">${a.toUpperCase()}</button>`).join('')}
      <input id="secR" type="range" min="0" max="1000" value="${section.t * 1000}" aria-label="section position"><button id="secF">Flip</button><button id="secOff">Off</button></div>`;
    o.querySelectorAll('[data-ax]').forEach((b) => b.addEventListener('click', () => { section.axis = b.dataset.ax; o.querySelectorAll('[data-ax]').forEach((x) => x.classList.toggle('on', x === b)); applySection(); }));
    $('secR').addEventListener('input', (e) => { section.t = e.target.value / 1000; applySection(); });
    $('secF').addEventListener('click', () => { section.flip = !section.flip; applySection(); });
    $('secOff').addEventListener('click', () => { section.on = false; applySection(); setTool('select'); });
    applySection();
  }
  if (t === 'explode') {
    o.innerHTML = '<div class="box">Explode <input id="exR" type="range" min="0" max="100" value="' + explodeK * 100 + '" aria-label="explode"></div>';
    $('exR').addEventListener('input', (e) => { explodeK = e.target.value / 100; applyExplode(); });
  }
  if (t === 'select') info('<p class="hint">Tap a part, a hole or a face to see its exact size. Double-tap a part to pick it up and move it.</p>');
}
document.querySelectorAll('#tools [data-t]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.t)));

function applySection() {
  const ax = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) }[section.axis];
  if (!section.on) { clipPlane.set(new THREE.Vector3(0, 0, -1), 1e9); return; }
  const lo = sceneBox.min.dot(ax), hi = sceneBox.max.dot(ax); const c = lo + (hi - lo) * section.t;
  const n = ax.clone().multiplyScalar(section.flip ? 1 : -1);
  clipPlane.set(n, -n.dot(ax.clone().multiplyScalar(c)));
  const pos = ax.clone().multiplyScalar(c);
  info(`<h3>Section</h3><p>Cut at ${section.axis.toUpperCase()} = ${f2(pos.dot(ax))} (file origin)</p><p class="hint">Move the slider. Flip shows the other side.</p>`);
}
function applyExplode() {
  const c = sceneBox.getCenter(new THREE.Vector3());
  insts.forEach((i) => {
    const g = i.group, o = g.userData.origin;
    const dirW_ = i.center.clone().sub(c).multiplyScalar(explodeK * 1.2);
    const parentInv = new THREE.Matrix4().copy(g.parent.matrixWorld).invert();
    const p0 = new THREE.Vector3().setFromMatrixPosition(g.parent.matrixWorld);
    const local = dirW_.clone().add(p0).applyMatrix4(parentInv);
    g.position.copy(o.p).add(local);
  });
  world.updateMatrixWorld(true);
  markMoved();
}
function resetAll() {
  nodeObjs.forEach((g) => { const o = g.userData.origin; g.position.copy(o.p); g.quaternion.copy(o.q); g.scale.copy(o.s); });
  moved.clear(); explodeK = 0; detachMove();
  const r = document.getElementById('exR'); if (r) r.value = 0;
  world.updateMatrixWorld(true); markMoved();
  clearOverlay(); markers.length = 0; picks = [];
  info('<p>All parts are back in the design position.</p>');
}
function markMoved() {
  const any = moved.size > 0 || explodeK > 0;
  $('moved').hidden = !any;
  insts.forEach((i) => i.el.classList.toggle('mv', instMoved(i)));
}
$('bReset').addEventListener('click', resetAll);
$('bReset2').addEventListener('click', resetAll);

// ---------------- holes table / checks ----------------
let panelRows = [], panelHead = [];
function openPanel(title, head, rows, html) {
  $('panelTitle').textContent = title; panelHead = head; panelRows = rows;
  $('panel').hidden = false;
  $('bCsv').hidden = !rows.length; $('bCopy').hidden = !rows.length;
  $('panelBody').innerHTML = html;
}
$('bClosePanel').addEventListener('click', () => { $('panel').hidden = true; });
$('bHoles').addEventListener('click', () => {
  const rows = [], refs = [];
  insts.filter(isShown).forEach((i) => i.part.holes.forEach((h, hi) => {
    if (h.kind !== 'hole' && h.kind !== 'boss') return;
    const p = rel(toW(i, h.p0)); const d = dirW(i, h.a);
    rows.push([i.name, h.kind === 'hole' ? 'Hole' : 'Pin', f2(h.d), h.kind === 'hole' ? (h.thru === true ? 'THRU' : h.thru === false ? 'Blind' : '?') : '', f2(h.len), f2(p.x), f2(p.y), f2(p.z), axisName(d), (h.tap ? h.tap + ' tap size? ' : '') + (h.flags?.includes('not_round') ? 'not round' : '') + (instMoved(i) ? ' MOVED' : '')]);
    refs.push([i, hi]);
  }));
  const head = ['Part', 'Type', 'Ø', 'Thru/Blind', 'Depth/Len', 'X', 'Y', 'Z', 'Axis', 'Note'];
  const html = rows.length ? `<p class="mut" style="padding:6px 10px;margin:0">Centres from datum: ${esc(datumLabel)}. Exact CAD values, mm. Tap a row to show it.</p><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>` +
    rows.map((r, k) => `<tr class="click" data-k="${k}">${r.map((c, j) => `<td class="${j >= 2 && j <= 7 ? 'n' : ''}">${esc(c)}</td>`).join('')}</tr>`).join('') + '</tbody></table>' : '<p style="padding:10px">No holes or pins in the shown parts.</p>';
  openPanel('Holes and pins (' + rows.length + ')', head, rows, html);
  $('panelBody').querySelectorAll('tr.click').forEach((tr) => tr.addEventListener('click', () => {
    const [i, hi] = refs[+tr.dataset.k]; const h = i.part.holes[hi];
    clearOverlay(); markers.length = 0;
    const ent = { inst: i, kind: h.kind, h, hi, p: toW(i, h.p0), p1: toW(i, h.p1), dir: dirW(i, h.a), r: h.r, moved: instMoved(i) };
    showEntity(ent, 0xff8a00); info(describe(ent));
    if (window.innerWidth < 900) $('panel').hidden = true;
  }));
});
$('bChecks').addEventListener('click', () => {
  const cs = pack.checks;
  const html = (cs.length ? cs.map((c) => `<div class="chk ${c.lvl}">${esc(c.msg)}${c.n > 1 ? ' <b>(×' + c.n + ')</b>' : ''}</div>`).join('') : '<div class="chk">No points to check.</div>') +
    `<div class="chk info">File: ${esc(pack.meta.source)} · ${esc(pack.meta.format)} · file units ${esc(pack.meta.file_units)} · fingerprint ${esc(pack.meta.sha256)}</div>`;
  openPanel('Points to confirm (' + cs.filter((c) => c.lvl !== 'info').length + ')', [], [], html);
});
const csv = () => [panelHead, ...panelRows].map((r) => r.map((c) => /[",\n]/.test(c) ? '"' + String(c).replace(/"/g, '""') + '"' : c).join(',')).join('\r\n');
$('bCsv').addEventListener('click', () => {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv()], { type: 'text/csv' }));
  a.download = pack.meta.title + '_holes.csv'; a.click();
});
$('bCopy').addEventListener('click', async () => {
  const tsv = [panelHead, ...panelRows].map((r) => r.join('\t')).join('\n');
  try { await navigator.clipboard.writeText(tsv); $('bCopy').textContent = 'Copied'; setTimeout(() => { $('bCopy').textContent = 'Copy'; }, 1500); } catch { $('bCopy').textContent = 'Copy failed'; }
});

// ---------------- go ----------------
resize();
load().catch((e) => { $('ptext').textContent = 'Could not open the model: ' + e.message; $('pbar').style.background = '#c76a00'; console.error(e); });
// test hook (used by the automatic viewer test; harmless for users)
window.__cv = { get pack() { return pack; }, insts, measure, entityAt, onTap, onDoubleTap, pickForMove, get tctl() { return tctl; }, view, setTool, toScreen, setUp, resetAll, get datum() { return datum; }, get camera() { return camera; }, canvas };
