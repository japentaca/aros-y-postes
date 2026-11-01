import * as THREE from 'three';
import { CONFIG } from '../Config.js';
import { GameState, BLOOM_LAYER } from '../Globals.js';

// =====================================================================
// LightBeacon: UN único faro animado que se reposiciona sobre el aro ACTIVE.
//
// - setTarget(post | null) lo llama setRingState() (World.js) al cambiar de
//   aro activo, igual que FireSystem.setEmitter.
// - Sólo visible de noche (CONFIG.isNight) y con target → si no, visible=false
//   y 0 costo.
// - ShaderMaterial: gradiente vertical (el de la textura original, que se
//   desvanece hacia arriba) multiplicado por bandas de energía que suben con
//   uTime, filamentos tenues que giran y un brillo extra en la base.
//   Pulso de opacidad (senoidal suave) y de escala.
//
// Calibración (aditivo + DoubleSide → frente y dorso suman ≈ ×2):
// la base saturaba a un bloque blanco que tapaba aro y fuego. Ahora, en el
// pico del pulso (uOpacity 0.5), cada cara aporta ≈ 0.3 de alpha en la base
// sin banda (azul 0x0088ff translúcido, luminancia ≈ 0.3 con las dos caras,
// en el umbral del bloom → casi no aporta glow) y ≈ 0.55 en las crestas de
// las bandas, con el color subiendo como mucho al 60% hacia uHotColor →
// los picos apenas llegan a blanco-azulado. Con bloom (PostFX.js) sólo
// brillan las crestas, así que las bandas se siguen leyendo y la base no se
// lava. Además la base arranca con un fundido de ~1.2 m (FOOT_FADE) en vez
// de un corte duro a la altura del centro del aro: deja leer la mitad
// superior del aro y el fuego.
// =====================================================================

const BEACON_COLOR = 0x0088ff;   // color del estado ACTIVE
const BEACON_HEIGHT = 200;
const FOOT_FADE = 1.2 / BEACON_HEIGHT; // fundido de entrada de la base (≈1.2 m, en altura normalizada)

const BEACON_VERT = /* glsl */`
  varying vec2 vUv;
  varying float vHeight;
  void main() {
    vUv = uv;
    vHeight = position.y / ${BEACON_HEIGHT.toFixed(1)}; // 0 abajo → 1 arriba (pivote abajo)
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const BEACON_FRAG = /* glsl */`
  uniform vec3 uColor;
  uniform vec3 uHotColor;
  uniform float uTime;
  uniform float uOpacity;

  varying vec2 vUv;
  varying float vHeight;

  const float TAU = 6.2831853;

  void main() {
    float h = clamp(vHeight, 0.0, 1.0);
    float ang = vUv.x * TAU; // todo término angular usa frecuencias enteras → sin costura en u=0/1

    // Gradiente vertical original: 1.0 abajo, 0.8 al 20%, 0.0 arriba
    float grad = h < 0.2 ? mix(1.0, 0.8, h / 0.2) : mix(0.8, 0.0, (h - 0.2) / 0.8);

    // Bandas de energía que suben (~14 bandas en 200 m, ~22 m/s), deformadas
    // por un "wobble" angular barato que hace las veces de ruido.
    float wob = sin(ang * 3.0 + uTime * 1.3) * 0.35 + sin(ang * 5.0 - uTime * 0.9 + h * 12.0) * 0.2;
    float s1 = max(0.0, 0.5 + 0.5 * sin((h * 14.0 - uTime * 1.6 + wob) * TAU));
    float s2 = max(0.0, 0.5 + 0.5 * sin((h * 31.0 - uTime * 2.7 - wob * 1.7) * TAU + ang * 2.0));
    float bands = (pow(s1, 6.0) * 0.9 + pow(s2, 10.0) * 0.5) * 0.55;

    // Filamentos verticales tenues que giran lentamente
    float fil = pow(max(0.0, 0.5 + 0.5 * sin(ang * 7.0 + uTime * 0.6 + h * 3.0)), 8.0) * 0.25;

    // Piso de energía (cuerpo del haz) + crestas de las bandas
    float energy = 0.4 + bands + fil;

    // Base algo más brillante (decae en los primeros ~5-10 m), con fundido
    // de entrada para no cortar en seco a la altura del centro del aro
    float foot = smoothstep(0.0, ${FOOT_FADE.toFixed(4)}, h);
    float base = exp(-h * 40.0);

    float a = (grad * energy + base * 0.2) * foot * uOpacity;
    if (a < 0.002) discard;
    // Siempre azulado: como mucho 60% hacia el color caliente (en las crestas)
    vec3 col = mix(uColor, uHotColor, clamp(base * 0.25 + bands * 0.45, 0.0, 0.6));
    gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
    #include <colorspace_fragment>
  }
`;

export class LightBeacon {
  constructor() {
    this.time = 0;       // reloj relativo (s) para el shader
    this.target = null;  // post activo o null

    // Geometría original: cilindro abierto, radio 4 arriba / 1.5 abajo, alto 200, pivote abajo
    this.geometry = new THREE.CylinderGeometry(4, 1.5, BEACON_HEIGHT, 16, 1, true);
    this.geometry.translate(0, BEACON_HEIGHT / 2, 0);

    this.material = new THREE.ShaderMaterial({
      vertexShader: BEACON_VERT,
      fragmentShader: BEACON_FRAG,
      uniforms: {
        uColor: { value: new THREE.Color(BEACON_COLOR) },
        uHotColor: { value: new THREE.Color(0xbfe6ff) },
        uTime: { value: 0 },
        uOpacity: { value: 0 }
      },
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.visible = false;
    this.mesh.layers.enable(BLOOM_LAYER); // fuente del bloom nocturno
    GameState.scene.add(this.mesh);
  }

  // Reposiciona el faro sobre el aro (o lo oculta con null)
  setTarget(post) {
    if (post === this.target) return;
    this.target = post || null;
    if (this.target) this.mesh.position.copy(this.target.center);
    else this.mesh.visible = false;
  }

  update(dt) {
    if (!this.target || !CONFIG.isNight) {
      this.mesh.visible = false;
      return;
    }
    this.time += dt;
    const t = this.time;
    this.mesh.visible = true;
    // Pulso de opacidad senoidal suave (antes |sin(2.5t)|: esquina dura en el
    // mínimo y ~0.8 pulsos/s, que con bloom se leía como estroboscópico).
    // Mismo rango 0.12–0.5, un pulso cada ~3.1 s. La escala no cambia.
    this.material.uniforms.uOpacity.value = 0.12 + (0.5 - 0.5 * Math.cos(t * 2.0)) * 0.38;
    this.material.uniforms.uTime.value = t;
    this.mesh.scale.setScalar(1.0 + Math.sin(t * 1.8) * 0.13);
  }

  dispose() {
    if (this.mesh) {
      GameState.scene.remove(this.mesh);
      this.geometry.dispose();
      this.material.dispose();
      this.mesh = null;
    }
    this.target = null;
  }
}
