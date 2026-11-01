import * as THREE from 'three';
import { GameState, BLOOM_LAYER } from '../Globals.js';
import { CONFIG } from '../Config.js';

// Scratch vectors (compartidos por todas las instancias para evitar GC)
const _scratchUp = new THREE.Vector3(0, 1, 0);
const _scratchRight = new THREE.Vector3();

export class TrailRibbon {
  constructor(color) {
    this.maxPoints = 40;
    this.width = 0.6;

    // Historial como ring buffer preasignado (sin allocations por frame).
    // Por punto: posX, posY, posZ, rightX, rightY, rightZ (6 floats).
    // histHead apunta al punto más reciente; histCount = puntos válidos.
    this.history = new Float32Array(this.maxPoints * 6);
    this.histHead = 0;
    this.histCount = 0;
    this.fadeCount = -1; // histCount con el que se escribieron los colores de fade

    // Initialize BufferGeometry
    // 2 vertices per point (Left, Right)
    // (maxPoints) * 2 vertices
    const vertexCount = this.maxPoints * 2;
    const indices = [];

    // Construct triangle strip indices
    // 0 1
    // 2 3 ...
    for (let i = 0; i < this.maxPoints - 1; i++) {
      const base = i * 2;
      // Triangle 1: 0, 1, 2
      indices.push(base, base + 1, base + 2);
      // Triangle 2: 1, 3, 2
      indices.push(base + 1, base + 3, base + 2);
    }

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setIndex(indices);
    this.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vertexCount * 3), 3));
    // Color por vértice = factor de desvanecimiento (gris 1 en la cabeza → 0 en la cola).
    // Multiplica a material.color; con AdditiveBlending, color*fade equivale a
    // bajar la opacidad hacia la cola sin necesitar alpha por vértice.
    this.geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(vertexCount * 3), 3));

    this.material = new THREE.MeshBasicMaterial({
      color: color,
      vertexColors: true,
      transparent: true,
      opacity: 0.6,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);

    // Hide until we have data
    this.mesh.frustumCulled = false; // Always draw if visible
    this.mesh.visible = false;
    this.mesh.layers.enable(BLOOM_LAYER); // fuente del bloom nocturno

    GameState.scene.add(this.mesh);
  }

  update(position, direction) {
    // Add new point to history (reused scratch vector to avoid GC)
    _scratchRight.crossVectors(direction, _scratchUp).normalize();
    if (_scratchRight.lengthSq() < 0.1) {
      _scratchRight.set(1, 0, 0);
    }
    _scratchRight.multiplyScalar(this.width);

    // Insertar al frente del ring buffer (el más viejo se pisa al llenarse)
    const max = this.maxPoints;
    this.histHead = (this.histHead + max - 1) % max;
    const hist = this.history;
    const h = this.histHead * 6;
    hist[h]     = position.x;
    hist[h + 1] = position.y;
    hist[h + 2] = position.z;
    hist[h + 3] = _scratchRight.x;
    hist[h + 4] = _scratchRight.y;
    hist[h + 5] = _scratchRight.z;
    if (this.histCount < max) this.histCount++;

    const histLen = this.histCount;
    if (histLen < 2) return;

    this.mesh.visible = true;

    // Update Geometry (i = 0 es la cabeza, i = histLen-1 la cola)
    const positions = this.geometry.attributes.position.array;

    for (let i = 0; i < histLen; i++) {
      const n = ((this.histHead + i) % max) * 6;
      // Taper width at the tail for smoothness
      const life = 1.0 - (i / histLen); // 1.0 at head, ~0 at tail
      const wX = hist[n + 3] * life;
      const wY = hist[n + 4] * life;
      const wZ = hist[n + 5] * life;

      const idx = i * 6; // 2 vertices * 3 coords

      // Left vertex
      positions[idx]     = hist[n]     - wX;
      positions[idx + 1] = hist[n + 1] - wY;
      positions[idx + 2] = hist[n + 2] - wZ;
      // Right vertex
      positions[idx + 3] = hist[n]     + wX;
      positions[idx + 4] = hist[n + 1] + wY;
      positions[idx + 5] = hist[n + 2] + wZ;
    }
    // Los vértices sin usar quedan fuera del drawRange: no hace falta colapsarlos.

    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.setDrawRange(0, (histLen - 1) * 6);

    // Fade hacia la cola: sólo depende de histLen, así que se reescribe
    // únicamente mientras el buffer se está llenando (luego queda fijo).
    if (this.fadeCount !== histLen) {
      const colors = this.geometry.attributes.color.array;
      const last = histLen - 1;
      for (let i = 0; i < histLen; i++) {
        const fade = 1.0 - i / last; // 1 en la cabeza, 0 exacto en la cola
        const idx = i * 6;
        colors[idx] = colors[idx + 1] = colors[idx + 2] = fade;
        colors[idx + 3] = colors[idx + 4] = colors[idx + 5] = fade;
      }
      this.geometry.attributes.color.needsUpdate = true;
      this.fadeCount = histLen;
    }

    // Night Mode Logic
    this.material.opacity = CONFIG.isNight ? 0.8 : 0.4;
  }

  dispose() {
    GameState.scene.remove(this.mesh);
    this.geometry.dispose();
    this.material.dispose();
  }
}
