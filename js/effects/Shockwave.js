import * as THREE from 'three';
import { GameState, BLOOM_LAYER } from '../Globals.js';
import { CONFIG } from '../Config.js';

// =====================================================================
// Shockwave: onda expansiva al cruzar un aro.
//
// - UN único mesh reutilizable (quad plano + ShaderMaterial). Si llega otro
//   cruce mientras anima, se reinicia.
// - El anillo es procedural en el fragment (gaussiana radial alrededor del
//   radio actual + estela interior tenue). El quad se escala al radio
//   exterior en cada frame para no rasterizar píxeles de más.
// - visible=false cuando no anima → 0 costo (ni draw call).
//
// Nota de visibilidad: la cámara atraviesa el centro del aro mirando hacia
// adelante, así que una onda fija en el plano del aro queda DETRÁS de la
// cámara al instante y nunca se ve (y cualquier onda que nazca en el centro y
// se adelante arranca a 90° del eje de visión: se vería "contraerse" en
// pantalla). Por eso la onda se centra en el eje del aro, orientada en su
// plano, pero desplazada SHOCK_AHEAD unidades hacia adelante (sentido de
// viaje) y avanzando a la velocidad de la cámara: queda a distancia ~constante
// delante del jugador y se ve expandirse en pantalla (~17° → ~55° de ángulo).
// SHOCK_AHEAD = 0 y SHOCK_FOLLOW = false la dejan literal en el plano del aro.
// =====================================================================

const SHOCK_DURATION = 0.5;       // s
const SHOCK_RADIUS_START = 1.5;   // radio del aro
const SHOCK_RADIUS_END = 7.0;
const SHOCK_WIDTH_START = 0.7;    // ancho (sigma aprox.) del borde brillante, en unidades de mundo
const SHOCK_WIDTH_END = 0.18;     // se adelgaza al expandirse
const SHOCK_AHEAD = 5.0;          // distancia por delante del aro / de la cámara (ver nota)
const SHOCK_FOLLOW = true;        // avanza a la velocidad de la cámara (CONFIG.speed * 60)
const SHOCK_INTENSITY_DAY = 1.6;  // de día más intenso: el aditivo sobre cielo claro satura poco
const SHOCK_INTENSITY_NIGHT = 1.0;
const SHOCK_EXTENT = 3.5;         // el quad cubre radio + SHOCK_EXTENT * ancho

// Scratch a nivel módulo (cero allocations por frame)
const _zAxis = new THREE.Vector3(0, 0, 1);

const SHOCK_VERT = /* glsl */`
  varying vec2 vLocal;
  void main() {
    vLocal = position.xy; // quad 2x2 → [-1, 1]
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SHOCK_FRAG = /* glsl */`
  uniform vec3 uEdgeColor;
  uniform vec3 uCoreColor;
  uniform float uRadius;   // radio actual (mundo)
  uniform float uWidth;    // ancho del borde (mundo)
  uniform float uExtent;   // escala del quad (mundo por unidad local)
  uniform float uOpacity;

  varying vec2 vLocal;

  void main() {
    float rl = length(vLocal);
    float d = rl * uExtent;              // distancia al centro en unidades de mundo
    float x = (d - uRadius) / uWidth;
    float band = exp(-x * x * 1.5);      // borde brillante (gaussiana)
    // Estela interior tenue que se apaga hacia el centro
    float inside = 1.0 - step(uRadius, d);
    float trail = inside * exp((d - uRadius) / (uWidth * 2.5)) * 0.35;
    // Fuerza 0 en el borde del quad (sin cortes visibles)
    float edgeFade = 1.0 - smoothstep(0.88, 1.0, rl);

    float a = (band + trail) * edgeFade * uOpacity;
    if (a < 0.002) discard;
    // Núcleo del borde casi blanco, exterior cian
    vec3 col = mix(uEdgeColor, uCoreColor, band * band);
    gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
    #include <colorspace_fragment>
  }
`;

export class Shockwave {
  constructor() {
    this.time = 0;
    this.active = false;
    this.intensity = SHOCK_INTENSITY_DAY;
    this.origin = new THREE.Vector3();
    this.dir = new THREE.Vector3(0, 0, 1);
    this.leadSpeed = 0;

    this.geometry = new THREE.PlaneGeometry(2, 2);
    this.material = new THREE.ShaderMaterial({
      vertexShader: SHOCK_VERT,
      fragmentShader: SHOCK_FRAG,
      uniforms: {
        uEdgeColor: { value: new THREE.Color(0x33ddff) },
        uCoreColor: { value: new THREE.Color(0xeefcff) },
        uRadius: { value: SHOCK_RADIUS_START },
        uWidth: { value: SHOCK_WIDTH_START },
        uExtent: { value: 1.0 },
        uOpacity: { value: 0.0 }
      },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.visible = false;
    this.mesh.renderOrder = 2; // después de halos/discos aditivos
    this.mesh.layers.enable(BLOOM_LAYER); // fuente del bloom nocturno
    GameState.scene.add(this.mesh);
  }

  // Dispara (o reinicia) la onda en el aro. dirSign: +1/-1 según hacia qué
  // lado de la normal viaja la cámara (mismo criterio que FireSystem.burst).
  trigger(post, dirSign = 1) {
    if (!post) return;
    this.origin.copy(post.center);
    this.dir.copy(post.normal).multiplyScalar(dirSign < 0 ? -1 : 1);
    // La normal del quad (+Z local) se alinea con la normal del aro
    this.mesh.quaternion.setFromUnitVectors(_zAxis, post.normal);
    this.origin.addScaledVector(this.dir, SHOCK_AHEAD);
    this.leadSpeed = SHOCK_FOLLOW ? CONFIG.speed * 60 : 0;
    this.intensity = CONFIG.isNight ? SHOCK_INTENSITY_NIGHT : SHOCK_INTENSITY_DAY;
    this.time = 0;
    this.active = true;
    this._apply();
    this.mesh.visible = true;
  }

  update(dt) {
    if (!this.active) return;
    this.time += dt;
    if (this.time >= SHOCK_DURATION) {
      this.active = false;
      this.mesh.visible = false;
      return;
    }
    this._apply();
  }

  _apply() {
    const p = this.time / SHOCK_DURATION;           // 0 → 1
    const q = 1 - p;
    const ease = 1 - q * q * q;                     // easeOutCubic para la expansión
    const radius = SHOCK_RADIUS_START + (SHOCK_RADIUS_END - SHOCK_RADIUS_START) * ease;
    const width = SHOCK_WIDTH_START + (SHOCK_WIDTH_END - SHOCK_WIDTH_START) * p;
    // Desvanecido: sostiene al principio y cae suave al final (smoothstep 0.3 → 1)
    const k = Math.min(Math.max((p - 0.3) / 0.7, 0), 1);
    const fade = 1 - k * k * (3 - 2 * k);
    const extent = radius + width * SHOCK_EXTENT;

    const u = this.material.uniforms;
    u.uRadius.value = radius;
    u.uWidth.value = width;
    u.uExtent.value = extent;
    u.uOpacity.value = fade * this.intensity;

    this.mesh.scale.set(extent, extent, 1);
    this.mesh.position.copy(this.origin).addScaledVector(this.dir, this.leadSpeed * this.time);
  }

  dispose() {
    if (this.mesh) {
      GameState.scene.remove(this.mesh);
      this.geometry.dispose();
      this.material.dispose();
      this.mesh = null;
    }
    this.active = false;
  }
}
