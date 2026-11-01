import * as THREE from 'three';
import { GameState, BLOOM_LAYER } from '../Globals.js';
import { CONFIG } from '../Config.js';

// =====================================================================
// FireSystem: UN único sistema de partículas en GPU para el fuego de los
// aros y las chispas de la ráfaga al cruzar.
//
// - Pool fijo de POOL_SIZE partículas, UN THREE.Points (1 draw call).
// - Los atributos se escriben SOLO al spawnear (round-robin: el slot más
//   viejo se recicla). El movimiento, color, alpha y tamaño se calculan
//   analíticamente en el vertex shader a partir de (spawn, velocidad,
//   nacimiento, vida, semilla, tipo) y del uniform uTime.
// - CPU por frame: avanzar el reloj, spawnear las partículas nuevas del
//   emisor activo y subir sólo el rango del buffer que se escribió.
// =====================================================================

// Tamaño del pool. Noche: ~260 part/s * 1.5 s de vida máx ≈ 390 vivas,
// más margen para ráfagas (hasta BURST_MAX) sin reciclar llama viva.
const POOL_SIZE = 768;
const BURST_MAX = 160;

// Tasa de emisión de la llama (partículas por segundo, independiente del fps).
// Nota: el FireEffect anterior pedía 5/8 por frame pero su pool de 200 se
// agotaba, así que en la práctica mantenía ~200 vivas (~175 part/s).
// Estos valores conservan esa densidad de día y la suben algo de noche.
const FLAME_RATE_DAY = 180;
const FLAME_RATE_NIGHT = 260;

const RING_RADIUS = 1.5;
const TYPE_FLAME = 0.0;
const TYPE_SPARK = 1.0;

// Partículas "muertas": nacimiento muy en el pasado y vida 0 → el shader las descarta.
const DEAD_BIRTH = -1.0e4;

const FIRE_VERT = /* glsl */`
  uniform float uTime;
  uniform float uPixelRatio;
  uniform float uIntensity;
  uniform float uNight;

  attribute vec3 aVelocity;
  // x = nacimiento (s), y = vida máxima (s), z = semilla [0,1), w = tipo (0 llama / 1 chispa)
  attribute vec4 aParams;

  varying vec3 vColor;
  varying float vAlpha;
  varying float vSpark;

  // HSL → RGB (mismo resultado que THREE.Color.setHSL en espacio de trabajo)
  vec3 hsl2rgb(vec3 c) {
    vec3 rgb = clamp(abs(mod(c.x * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
    return c.z + c.y * (rgb - 0.5) * (1.0 - abs(2.0 * c.z - 1.0));
  }

  // Rampa de la llama: blanco-amarillo → naranja → rojo → humo oscuro
  // (misma rampa HSL por tramos que usaba FireEffect.update en CPU)
  vec3 flameColor(float t) {
    vec3 hsl;
    if (t < 0.2) {
      hsl = vec3(0.15, 1.0, 0.9 - t * 2.0);
    } else if (t < 0.5) {
      float k = (t - 0.2) / 0.3;
      hsl = vec3(0.08 - k * 0.05, 1.0, 0.6 - k * 0.2);
    } else if (t < 0.8) {
      float k = (t - 0.5) / 0.3;
      hsl = vec3(0.0, 1.0 - k * 0.3, 0.4 - k * 0.2);
    } else {
      float k = (t - 0.8) / 0.2;
      hsl = vec3(0.0, 0.7 - k * 0.7, 0.2 - k * 0.2);
    }
    return hsl2rgb(hsl);
  }

  // Rampa de las chispas: blanco → cian → azul del aro ACTIVE (0x0088ff).
  // De día se quedan más tiempo en blanco/cian pálido para contrastar con el cielo.
  vec3 sparkColor(float t) {
    vec3 hotWhite = vec3(1.0, 1.0, 1.0);
    vec3 cyan = mix(vec3(0.85, 0.97, 1.0), vec3(0.45, 0.9, 1.0), uNight);
    vec3 ringBlue = vec3(0.0, 0.533, 1.0);
    vec3 c = mix(hotWhite, cyan, smoothstep(0.0, mix(0.5, 0.3, uNight), t));
    return mix(c, ringBlue, smoothstep(0.35, 1.0, t) * mix(0.55, 1.0, uNight));
  }

  void main() {
    float birth = aParams.x;
    float life = aParams.y;
    float seed = aParams.z;
    float age = uTime - birth;

    if (age < 0.0 || age >= life) {
      // Descartada: tamaño 0 y fuera del volumen de recorte
      vColor = vec3(0.0);
      vAlpha = 0.0;
      vSpark = 0.0;
      gl_PointSize = 0.0;
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    float t = age / life;
    float spark = step(0.5, aParams.w);

    // Física analítica: arrastre lineal k y aceleración vertical g constantes.
    //   v(t) = g/k + (v0 - g/k) e^{-kt}
    //   x(t) = x0 + v0 * (1 - e^{-kt}) / k + (g/k) * (t - (1 - e^{-kt}) / k)
    // Llama: k ≈ 1.2 (equivale a *0.98 por frame a 60fps) y g = -0.5 como antes.
    float drag = mix(1.2, 1.5, spark);
    float grav = mix(-0.5, -4.0, spark);
    float damp = (1.0 - exp(-drag * age)) / drag;
    vec3 pos = position + aVelocity * damp;
    pos.y += (grav / drag) * (age - damp);

    // Turbulencia barata: suma de senos con fase por semilla; crece con la edad
    float ph = seed * 6.2831853;
    vec3 turb = vec3(
      sin(age * 5.3 + ph) + 0.5 * sin(age * 11.7 + ph * 2.3),
      0.4 * sin(age * 7.1 + ph * 1.7),
      cos(age * 4.7 + ph * 1.3) + 0.5 * cos(age * 10.3 + ph * 3.1)
    );
    pos += turb * (0.18 * t * (1.0 - 0.8 * spark));

    // Color, alpha y tamaño por t normalizada
    vec3 col = mix(flameColor(t), sparkColor(t), spark);
    float sparkBoost = mix(1.5, 1.2, uNight);
    vColor = col * uIntensity * mix(1.0, sparkBoost, spark);
    vAlpha = 1.0 - t * t;
    vSpark = spark;

    float flameSize = 1.2 * (1.0 - t * 0.5);
    float twinkle = 0.75 + 0.25 * sin(age * 40.0 + ph * 10.0);
    float sparkSize = mix(0.5, 0.42, uNight) * (1.0 - t * 0.6) * twinkle;
    float size = mix(flameSize, sparkSize, spark);

    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    // Atenuación por distancia (igual que el shader anterior) con tope para
    // que las partículas pegadas a la cámara (al cruzar el aro) no cubran la pantalla.
    float pointSize = size * uPixelRatio * (300.0 / max(-mvPosition.z, 0.001));
    gl_PointSize = clamp(pointSize, 0.0, 256.0 * uPixelRatio);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const FIRE_FRAG = /* glsl */`
  varying vec3 vColor;
  varying float vAlpha;
  varying float vSpark;

  void main() {
    // Sprite procedural: falloff radial a partir de gl_PointCoord (sin textura)
    vec2 uv = gl_PointCoord * 2.0 - 1.0;
    float r2 = dot(uv, uv);
    if (r2 >= 1.0 || vAlpha <= 0.0) discard;
    float r = sqrt(r2);

    // Halo suave (≈ gradiente del sprite de canvas anterior) + núcleo brillante.
    // Las chispas tienen un halo más cerrado para que se lean como puntos calientes.
    float halo = pow(1.0 - r, mix(2.0, 3.0, vSpark));
    float core = 1.0 - smoothstep(0.0, mix(0.45, 0.35, vSpark), r);

    float alpha = clamp(halo * 0.85 + core * 0.35, 0.0, 1.0) * vAlpha;
    if (alpha < 0.004) discard;

    // El núcleo empuja hacia el blanco (llama "viva")
    vec3 col = vColor * (0.75 + 0.75 * core) + vec3(core * core * 0.35);
    gl_FragColor = vec4(col, alpha);
  }
`;

// --- SCRATCH (nivel módulo, sin allocations por frame) ---
const _right = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _radial = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _vel = new THREE.Vector3();

export class FireSystem {
  constructor() {
    this.size = POOL_SIZE;
    this.cursor = 0;          // próximo slot a escribir (round-robin)
    this.time = 0;            // segundos desde la creación del sistema (precisión float32)
    this.emitter = null;      // post activo o null
    this.spawnAccum = 0;      // acumulador fraccional de spawns
    this.isNight = false;

    // Rango escrito desde el último upload
    this.dirtyStart = 0;
    this.dirtyCount = 0;

    const positions = new Float32Array(POOL_SIZE * 3);
    const velocities = new Float32Array(POOL_SIZE * 3);
    const params = new Float32Array(POOL_SIZE * 4);
    for (let i = 0; i < POOL_SIZE; i++) {
      params[i * 4] = DEAD_BIRTH;   // nacimiento
      params[i * 4 + 1] = 0;        // vida → descartada
    }

    const geometry = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage);
    this.velAttr = new THREE.BufferAttribute(velocities, 3).setUsage(THREE.DynamicDrawUsage);
    this.paramAttr = new THREE.BufferAttribute(params, 4).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', this.posAttr);
    geometry.setAttribute('aVelocity', this.velAttr);
    geometry.setAttribute('aParams', this.paramAttr);
    this.geometry = geometry;
    this.positions = positions;
    this.velocities = velocities;
    this.params = params;

    // Rangos de subida preasignados (2 por atributo: el rango puede envolver
    // el final del buffer). Se empujan a attribute.updateRanges a mano en
    // lugar de usar addUpdateRange(), que crea un objeto {start,count} por llamada.
    this.attrs = [this.posAttr, this.velAttr, this.paramAttr];
    this.ranges = this.attrs.map(() => [{ start: 0, count: 0 }, { start: 0, count: 0 }]);

    this.material = new THREE.ShaderMaterial({
      vertexShader: FIRE_VERT,
      fragmentShader: FIRE_FRAG,
      uniforms: {
        uTime: { value: 0 },
        uPixelRatio: { value: GameState.renderer.getPixelRatio() },
        uIntensity: { value: 2.0 },
        uNight: { value: 0.0 }
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    });

    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false; // las posiciones se calculan en GPU
    this.points.layers.enable(BLOOM_LAYER); // fuente del bloom nocturno
    GameState.scene.add(this.points);
  }

  // Cambia el aro que emite llama. NO mata las partículas vivas: se apagan solas.
  setEmitter(post) {
    if (post === this.emitter) return;
    this.emitter = post || null;
    this.spawnAccum = 0;
  }

  setNightMode(isNight) {
    this.isNight = !!isNight;
    this.material.uniforms.uIntensity.value = this.isNight ? 3.0 : 2.0;
    this.material.uniforms.uNight.value = this.isNight ? 1.0 : 0.0;
  }

  onResize() {
    this.material.uniforms.uPixelRatio.value = GameState.renderer.getPixelRatio();
  }

  // Escribe una partícula en el slot del cursor (recicla el más viejo)
  _write(px, py, pz, vx, vy, vz, birth, life, type) {
    const i = this.cursor;
    this.cursor = (i + 1) % this.size;

    const i3 = i * 3;
    this.positions[i3] = px;
    this.positions[i3 + 1] = py;
    this.positions[i3 + 2] = pz;
    this.velocities[i3] = vx;
    this.velocities[i3 + 1] = vy;
    this.velocities[i3 + 2] = vz;
    const i4 = i * 4;
    this.params[i4] = birth;
    this.params[i4 + 1] = life;
    this.params[i4 + 2] = Math.random();
    this.params[i4 + 3] = type;

    // Las escrituras son contiguas desde dirtyStart (round-robin)
    if (this.dirtyCount === 0) this.dirtyStart = i;
    if (this.dirtyCount < this.size) this.dirtyCount++;
  }

  // Partícula de llama en la circunferencia del aro (misma distribución y
  // velocidad inicial que FireEffect._spawnParticle)
  _spawnFlame(post, birth) {
    const c = post.center;
    const rotY = post.ringProxy.rotation.y;
    const angle = Math.random() * Math.PI * 2;
    const localX = Math.cos(angle) * RING_RADIUS;
    const localY = Math.sin(angle) * RING_RADIUS;
    const localZ = (Math.random() - 0.5) * 0.3; // grosor aleatorio ±0.15

    const cosR = Math.cos(rotY);
    const sinR = Math.sin(rotY);
    const rotatedX = localX * cosR + localZ * sinR;
    const rotatedZ = -localX * sinR + localZ * cosR;

    const spread = 0.5 + Math.random() * 1.5;
    this._write(
      c.x + rotatedX, c.y + localY, c.z + rotatedZ,
      (Math.random() - 0.5) * spread + rotatedX * 0.1,
      1.5 + Math.random() * 2.0,
      (Math.random() - 0.5) * spread + rotatedZ * 0.1,
      birth,
      0.8 + Math.random() * 0.7,
      TYPE_FLAME
    );
  }

  // Ráfaga de chispas al cruzar un aro.
  // dirSign: +1/-1 según hacia qué lado de la normal viaja la cámara.
  // La cámara atraviesa el centro a CONFIG.speed*60 m/s mirando hacia
  // adelante, así que las chispas puramente radiales quedan fuera de cuadro
  // casi al instante. Por eso la mayoría lleva una componente hacia adelante
  // MÁS RÁPIDA que la cámara (cono/túnel de chispas que se ve delante), y una
  // fracción sale estrictamente en el plano del aro.
  burst(post, count = 100, dirSign = 1) {
    if (!post) return;
    const n = Math.min(count | 0, BURST_MAX);
    const c = post.center;
    const rotY = post.ringProxy.rotation.y;
    // Base del aro: right (eje X local rotado), up (0,1,0), forward (normal * sentido)
    _right.set(Math.cos(rotY), 0, -Math.sin(rotY));
    _fwd.copy(post.normal).multiplyScalar(dirSign < 0 ? -1 : 1);
    const camSpeed = CONFIG.speed * 60;
    const birth = this.time;

    for (let s = 0; s < n; s++) {
      const angle = Math.random() * Math.PI * 2;
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);
      // radial = right*cos + up*sin
      _radial.set(_right.x * ca, sa, _right.z * ca);

      const kind = Math.random();
      let life;
      if (kind < 0.6) {
        // Cono: desde la circunferencia, hacia afuera y adelante
        _pos.copy(_radial).multiplyScalar(RING_RADIUS + (Math.random() - 0.5) * 0.2).add(c);
        _vel.copy(_radial).multiplyScalar(2.5 + Math.random() * 4.0)
          .addScaledVector(_fwd, camSpeed * (1.8 + Math.random() * 0.8) + 3.0);
        life = 0.4 + Math.random() * 0.3;
      } else if (kind < 0.8) {
        // Chorro: desde el interior del disco, casi en la dirección de la normal
        _pos.copy(_radial).multiplyScalar(0.6 + Math.random() * 0.7).add(c);
        _vel.copy(_radial).multiplyScalar(0.5 + Math.random() * 1.5)
          .addScaledVector(_fwd, camSpeed * (2.4 + Math.random() * 0.8) + 5.0);
        life = 0.5 + Math.random() * 0.2;
      } else {
        // Plano: radial puro en el plano del aro (anillo expansivo)
        _pos.copy(_radial).multiplyScalar(RING_RADIUS).add(c);
        _vel.copy(_radial).multiplyScalar(5.0 + Math.random() * 5.0)
          .addScaledVector(_fwd, Math.random() * 1.5);
        life = 0.4 + Math.random() * 0.2;
      }
      // Jitter para romper la simetría
      _vel.x += (Math.random() - 0.5) * 1.6;
      _vel.y += (Math.random() - 0.5) * 1.6;
      _vel.z += (Math.random() - 0.5) * 1.6;

      this._write(_pos.x, _pos.y, _pos.z, _vel.x, _vel.y, _vel.z, birth, life, TYPE_SPARK);
    }
  }

  // dt en segundos (ya clampeado por el bucle principal)
  update(dt) {
    const prevTime = this.time;
    this.time += dt;

    // Emisión de llama dependiente de dt (acumulador → independiente del fps).
    // Los nacimientos se reparten dentro del intervalo del frame para evitar "capas".
    if (this.emitter) {
      const rate = this.isNight ? FLAME_RATE_NIGHT : FLAME_RATE_DAY;
      this.spawnAccum += rate * dt;
      const n = Math.floor(this.spawnAccum);
      this.spawnAccum -= n;
      for (let s = 0; s < n; s++) {
        this._spawnFlame(this.emitter, prevTime + dt * ((s + 1) / n));
      }
    }

    this.material.uniforms.uTime.value = this.time;
    this._flush();
  }

  // Sube a la GPU sólo el rango escrito (uno o dos rangos si envuelve el final)
  _flush() {
    if (this.dirtyCount === 0) return;
    const start = this.dirtyStart;
    const count = this.dirtyCount;
    const end = start + count;
    const full = count >= this.size;

    for (let a = 0; a < this.attrs.length; a++) {
      const attr = this.attrs[a];
      const itemSize = attr.itemSize;
      // Rangos pendientes que la GPU no consumió (p.ej. antes del primer render,
      // cuando three sube el buffer completo al crearlo) ya no sirven.
      attr.clearUpdateRanges();
      if (!full) {
        const r = this.ranges[a];
        if (end <= this.size) {
          r[0].start = start * itemSize;
          r[0].count = count * itemSize;
          attr.updateRanges.push(r[0]);
        } else {
          r[0].start = start * itemSize;
          r[0].count = (this.size - start) * itemSize;
          r[1].start = 0;
          r[1].count = (end - this.size) * itemSize;
          attr.updateRanges.push(r[0], r[1]);
        }
      }
      // Sin rangos → three r160 sube el buffer completo
      attr.needsUpdate = true;
    }

    this.dirtyCount = 0;
  }

  dispose() {
    if (this.points) {
      GameState.scene.remove(this.points);
      this.geometry.dispose();
      this.material.dispose();
      this.points = null;
    }
    this.emitter = null;
  }
}
