import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { GameState } from './Globals.js';
import { CONFIG } from './Config.js';
import { pointToSegmentDistance } from './Utils.js';

// =====================================================================
// Scenery: isla flotante low-poly + decoración (hongos, cristales, árboles
// e islotes que orbitan). Presupuesto: 1 draw call por tipo (InstancedMesh),
// sin texturas y con UN material compartido. El brillo propio se define por
// vértice (aGlow) y se escala con uGlow según día/noche.
// =====================================================================

const glowUniform = { value: 0 };
export const sceneryMaterial = new THREE.MeshLambertMaterial({ vertexColors: true });
sceneryMaterial.onBeforeCompile = (shader) => {
  shader.uniforms.uGlow = glowUniform;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nuniform float uGlow;\nvarying float vGlow;')
    .replace('#include <emissivemap_fragment>',
      '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vColor.rgb * vGlow * uGlow;');
};

export function setSceneryNight(isNight) {
  glowUniform.value = isNight ? 1.0 : 0.25;
}

// --- GEOMETRÍA ---

// Caras planas de un solo color, con los atributos que espera sceneryMaterial
function paint(geometry, color, glow) {
  const geo = geometry.index ? geometry.toNonIndexed() : geometry;
  geo.deleteAttribute('uv');
  geo.computeVertexNormals();
  const n = geo.attributes.position.count;
  const c = new THREE.Color(color);
  const colors = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) c.toArray(colors, i * 3);
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('aGlow', new THREE.BufferAttribute(new Float32Array(n).fill(glow), 1));
  return geo;
}

const MEADOW = [0x3fb59a, 0x62cfa0, 0x8fdcae, 0xb79be0, 0xf0a6cf].map(c => new THREE.Color(c));
const ROCK_TOP = new THREE.Color(0xa886b8);
const ROCK_BOTTOM = new THREE.Color(0x4b3a78);

// Isla: superficie facetada con y ∈ [-relief, 0] y roca que se afina abajo
export function buildIslandGeometry(radius, segments, topRings, relief) {
  const profile = [];
  for (let i = 0; i <= topRings; i++) profile.push([i / topRings, 0]);
  profile.push([0.97, -0.05], [0.8, -0.12], [0.5, -0.22], [0.24, -0.33], [0, -0.4]);

  const rows = profile.map(([r, y], i) => {
    const row = [];
    const onTop = i <= topRings;
    const isTip = r === 0;
    const tipJitter = Math.random();
    for (let j = 0; j < segments; j++) {
      const a = (j / segments) * Math.PI * 2;
      const edge = 1 + (0.03 * Math.sin(a * 5 + 1) + 0.03 * Math.sin(a * 9)) * r ** 4;
      const jitter = onTop || isTip ? 1 : 0.9 + Math.random() * 0.2;
      const rr = r * radius * edge * jitter;
      const yy = onTop
        ? -(isTip ? tipJitter : Math.random()) * relief
        : y * radius * (isTip ? 1 : 0.85 + Math.random() * 0.3);
      row.push(new THREE.Vector3(Math.cos(a) * rr, yy, Math.sin(a) * rr));
    }
    return row;
  });

  const positions = [];
  const colors = [];
  const color = new THREE.Color();
  const pushFace = (a, b, c, onTop) => {
    if (onTop) {
      // Manchones grandes de pradera + variación por cara
      const x = (a.x + b.x + c.x) / 3 / radius, z = (a.z + b.z + c.z) / 3 / radius;
      const n = 0.5 + 0.25 * (Math.sin(x * 7 + z * 3) + Math.sin(z * 8 - x * 4 + 2));
      const f = Math.min(0.999, Math.max(0, n * 0.85 + Math.random() * 0.15)) * (MEADOW.length - 1);
      color.lerpColors(MEADOW[Math.floor(f)], MEADOW[Math.floor(f) + 1], f % 1);
    } else {
      const depth = -(a.y + b.y + c.y) / 3 / (radius * 0.4);
      color.lerpColors(ROCK_TOP, ROCK_BOTTOM, Math.min(1, depth)).multiplyScalar(0.85 + Math.random() * 0.3);
    }
    for (const v of [a, b, c]) {
      positions.push(v.x, v.y, v.z);
      colors.push(color.r, color.g, color.b);
    }
  };
  for (let i = 0; i < rows.length - 1; i++) {
    const onTop = i < topRings;
    for (let j = 0; j < segments; j++) {
      const k = (j + 1) % segments;
      const a = rows[i][j], b = rows[i + 1][j], c = rows[i + 1][k], d = rows[i][k];
      if (i > 0) pushFace(a, d, b, onTop);
      if (i < rows.length - 2) pushFace(d, c, b, onTop);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setAttribute('aGlow', new THREE.BufferAttribute(new Float32Array(positions.length / 3).fill(0.1), 1));
  geo.computeVertexNormals();
  return geo;
}

// Decoración: altura ≈ 1, base en y=0. El color de instancia tiñe todo.
function buildMushroom() {
  const stem = new THREE.CylinderGeometry(0.07, 0.12, 0.75, 6).translate(0, 0.375, 0);
  const cap = new THREE.SphereGeometry(0.45, 9, 4, 0, Math.PI * 2, 0, Math.PI / 2)
    .scale(1, 0.8, 1).translate(0, 0.64, 0);
  const gills = new THREE.ConeGeometry(0.45, 0.12, 9, 1, true).rotateX(Math.PI).translate(0, 0.58, 0);
  return mergeGeometries([paint(stem, 0xfff2e4, 0.15), paint(cap, 0xffffff, 0.6), paint(gills, 0xfff0c8, 1.0)]);
}

function buildCrystal() {
  const shard = (h, r, x, z, tiltX, tiltZ, glow) => mergeGeometries([
    paint(new THREE.CylinderGeometry(0, r, h * 0.3, 5).translate(0, h * 0.85, 0), 0xffffff, glow),
    paint(new THREE.CylinderGeometry(r, r * 0.6, h * 0.7, 5).translate(0, h * 0.35, 0), 0xd8d0ff, glow * 0.7)
  ]).rotateX(tiltX).rotateZ(tiltZ).translate(x, 0, z);
  return mergeGeometries([
    shard(1.0, 0.15, 0, 0, 0.05, -0.05, 0.9),
    shard(0.65, 0.11, 0.16, 0.06, 0.15, -0.4, 0.8),
    shard(0.5, 0.09, -0.15, 0.08, 0.3, 0.45, 0.8)
  ]);
}

function buildTree() {
  const trunk = new THREE.CylinderGeometry(0.04, 0.08, 0.55, 5).translate(0, 0.27, 0);
  const puff = (r, x, y, z) => paint(new THREE.IcosahedronGeometry(r, 1).translate(x, y, z), 0xffffff, 0.22);
  return mergeGeometries([
    paint(trunk, 0x9a7088, 0.05), puff(0.27, 0, 0.73, 0), puff(0.18, 0.22, 0.6, 0.05), puff(0.17, -0.18, 0.58, -0.1)
  ]);
}

// Islote completo en una sola geometría: isla + árbol + hongo + cristal
function buildIslet() {
  const parts = [buildIslandGeometry(1, 12, 3, 0.05)];
  parts[0].scale(1, 1.7, 1);
  const tint = (geo, hex) => {
    const c = new THREE.Color(hex), attr = geo.attributes.color;
    for (let i = 0; i < attr.count; i++) attr.setXYZ(i, attr.getX(i) * c.r, attr.getY(i) * c.g, attr.getZ(i) * c.b);
    return geo;
  };
  parts.push(tint(buildTree(), 0xff9ecb).scale(1.1, 1.1, 1.1).translate(-0.3, -0.05, 0.2));
  parts.push(tint(buildMushroom(), 0xffa26b).scale(0.6, 0.6, 0.6).translate(0.4, -0.05, 0.35));
  parts.push(tint(buildCrystal(), 0x6fe0ff).scale(0.8, 0.8, 0.8).translate(0.25, -0.05, -0.4));
  return mergeGeometries(parts);
}

// --- DISTRIBUCIÓN ---

const DECOR = [
  { build: buildMushroom, colors: [0xff7f8f, 0xffa26b, 0xb58cff, 0x5fd8e8], share: 0.35 },
  { build: buildCrystal, colors: [0x6fe0ff, 0xc08cff, 0xff8fd8, 0x8dffcf], share: 0.3 },
  { build: buildTree, colors: [0xff9ecb, 0xffc2a1, 0xc7a3ff, 0x8fe3d0], share: 0.35 }
];
const ISLET_COUNT = 14;

export class Scenery {
  constructor() {
    this.group = new THREE.Group();
    this.islets = new THREE.Group();
    this.group.add(this.islets);
    this.time = 0;
    this._placeDecor();
    this._placeIslets();
    GameState.scene.add(this.group);
  }

  _placeDecor() {
    const size = CONFIG.terrainSize;
    const total = Math.min(700, Math.round(size * size * 0.0022)); // 300 m → ~200
    // Corredores por donde la cámara cruza cada aro a baja altura
    const corridors = GameState.postsData.map(p => ({
      a: p.center.clone().addScaledVector(p.normal, -CONFIG.preRingDistance).setY(0),
      b: p.center.clone().addScaledVector(p.normal, CONFIG.preRingDistance).setY(0)
    }));
    // Pendiente mínima con la que la cámara gana altura al salir de un
    // corredor: limita la altura de la decoración para no atravesarla.
    const slope = Math.max(0, CONFIG.height - 4) / (size * 0.45) * 0.8;

    const dummy = new THREE.Object3D();
    const pos = new THREE.Vector3();
    const color = new THREE.Color();
    for (const kind of DECOR) {
      const count = Math.round(total * kind.share);
      const mesh = new THREE.InstancedMesh(kind.build(), sceneryMaterial, count);
      let placed = 0;
      for (let tries = 0; placed < count && tries < count * 6; tries++) {
        const r = Math.sqrt(Math.random()) * size * 0.46;
        const a = Math.random() * Math.PI * 2;
        pos.set(Math.cos(a) * r, 0, Math.sin(a) * r);
        let clearance = Infinity;
        for (const c of corridors) clearance = Math.min(clearance, pointToSegmentDistance(pos, c.a, c.b));
        if (clearance < 3) continue;
        const maxHeight = Math.min(6.5, 1.6 + clearance * slope);
        dummy.position.set(pos.x, -0.4, pos.z);
        dummy.rotation.y = Math.random() * Math.PI * 2;
        dummy.scale.setScalar(maxHeight * (0.5 + Math.random() * 0.5));
        dummy.updateMatrix();
        mesh.setMatrixAt(placed, dummy.matrix);
        mesh.setColorAt(placed, color.setHex(kind.colors[Math.floor(Math.random() * kind.colors.length)]));
        placed++;
      }
      mesh.count = placed;
      mesh.castShadow = true;
      mesh.frustumCulled = false;
      this.group.add(mesh);
    }
  }

  _placeIslets() {
    const size = CONFIG.terrainSize;
    const mesh = new THREE.InstancedMesh(buildIslet(), sceneryMaterial, ISLET_COUNT);
    const dummy = new THREE.Object3D();
    for (let i = 0; i < ISLET_COUNT; i++) {
      // Fuera del alcance de la cámara (que llega a ~0.45·size + preRingDistance)
      const a = ((i + Math.random() * 0.6) / ISLET_COUNT) * Math.PI * 2;
      const r = size * (0.68 + Math.random() * 0.5) + 10;
      dummy.position.set(Math.cos(a) * r, -15 + Math.random() * 65, Math.sin(a) * r);
      dummy.rotation.y = Math.random() * Math.PI * 2;
      dummy.scale.setScalar(size * (0.025 + Math.random() * 0.045));
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    mesh.frustumCulled = false;
    this.islets.add(mesh);
  }

  // Órbita lenta y vaivén: sólo cambia la matriz del grupo
  update(dt) {
    this.time += dt;
    this.islets.rotation.y = this.time * 0.006;
    this.islets.position.y = Math.sin(this.time * 0.35) * 2.5;
  }

  dispose() {
    GameState.scene.remove(this.group);
    this.group.traverse(o => {
      if (o.isInstancedMesh) { o.geometry.dispose(); o.dispose(); }
    });
  }
}
