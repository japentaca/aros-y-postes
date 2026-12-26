import * as THREE from 'three';
import { GameState } from '../Globals.js';
import { CONFIG } from '../Config.js';

function createFireflyTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
  grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
  grad.addColorStop(0.4, 'rgba(255, 255, 255, 0.5)');
  grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 32, 32);
  return new THREE.CanvasTexture(canvas);
}

// Altura máxima del volumen de luciérnagas (envoltura en Y dentro de [0, MAX_HEIGHT])
const MAX_HEIGHT = 50.0;
// Amplitud de la ondulación vertical. La versión CPU sumaba sin(...)*0.02 por
// frame; integrado a 60fps equivale a una oscilación de ~1.2 unidades.
const WAVE_AMPLITUDE = 1.2;

// Todo el movimiento ocurre en el vertex shader: la CPU sólo actualiza uniforms.
// position = posición base (t=0), aVelocity = velocidad (misma escala que la
// versión CPU: pos += vel * dt * 10), aTwinkle = (fase, frecuencia) del titileo.
const FIREFLY_VERT = /* glsl */`
  attribute vec3 aVelocity;
  attribute vec2 aTwinkle;
  uniform float uTime;
  uniform float uRange;
  uniform float uSize;
  uniform float uPixelRatio;
  uniform float uScale;
  varying float vTwinkle;
  varying float vHue;

  void main() {
    vHue = fract(aTwinkle.x * 1.7); // tono fijo por partícula
    vec3 p = position + aVelocity * (uTime * 10.0);

    // Envoltura X/Z en [-range/2, range/2). GLSL mod(x, y) = x - y*floor(x/y)
    // devuelve siempre [0, y) para y > 0, también con x negativo.
    float halfRange = uRange * 0.5;
    float wx = mod(p.x + halfRange, uRange) - halfRange;
    float wz = mod(p.z + halfRange, uRange) - halfRange;

    // Envoltura Y: el desplazamiento lineal se envuelve en [A, MAX-A] y la
    // ondulación (amplitud A) se suma después → resultado dentro de [0, MAX]
    // sin saltos de ida y vuelta cuando la onda cruza el borde.
    // La onda usa la X sin envolver para ser continua en el tiempo.
    float amp = ${WAVE_AMPLITUDE.toFixed(4)};
    float wy = amp + mod(p.y, ${MAX_HEIGHT.toFixed(4)} - 2.0 * amp)
             + sin(uTime + p.x * 0.05) * amp;

    // Titileo por partícula: 0..1
    float tw = 0.5 + 0.5 * sin(uTime * aTwinkle.y + aTwinkle.x);
    vTwinkle = 0.45 + 0.55 * tw;

    vec4 mvPosition = modelViewMatrix * vec4(wx, wy, wz, 1.0);
    // Misma atenuación que PointsMaterial con sizeAttenuation:
    // size * pixelRatio * (scale / -z), con scale = altura del canvas / 2
    gl_PointSize = uSize * (0.8 + 0.2 * tw) * uPixelRatio * (uScale / -mvPosition.z);
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const FIREFLY_FRAG = /* glsl */`
  uniform sampler2D uMap;
  uniform vec3 uColor;
  uniform vec3 uColor2;
  uniform float uOpacity;
  varying float vTwinkle;
  varying float vHue;

  void main() {
    vec4 tex = texture2D(uMap, gl_PointCoord);
    gl_FragColor = vec4(mix(uColor, uColor2, vHue), uOpacity * vTwinkle) * tex;
    // Conversión lineal → espacio de salida, igual que PointsMaterial
    #include <colorspace_fragment>
  }
`;

// Scratch (evita allocations en onResize)
const _scratchSize = new THREE.Vector2();

export class CyberFireflies {
  constructor(count, range) {
    this.count = count;
    this.range = range;
    this.startTime = -1; // se fija en el primer update() para mantener uTime chico (precisión float)

    const geometry = new THREE.BufferGeometry();
    const positions = new Float32Array(count * 3);
    const velocities = new Float32Array(count * 3);
    const twinkle = new Float32Array(count * 2); // fase, frecuencia

    for (let i = 0; i < count; i++) {
      positions[i * 3] = (Math.random() - 0.5) * range;
      positions[i * 3 + 1] = Math.random() * 40; // Altura inicial 0-40
      positions[i * 3 + 2] = (Math.random() - 0.5) * range;

      velocities[i * 3] = (Math.random() - 0.5) * 0.2;
      velocities[i * 3 + 1] = (Math.random() - 0.5) * 0.2;
      velocities[i * 3 + 2] = (Math.random() - 0.5) * 0.2;

      twinkle[i * 2] = Math.random() * Math.PI * 2;  // fase
      twinkle[i * 2 + 1] = 1.0 + Math.random() * 3.0; // frecuencia (rad/s)
    }

    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aVelocity', new THREE.BufferAttribute(velocities, 3));
    geometry.setAttribute('aTwinkle', new THREE.BufferAttribute(twinkle, 2));

    this.texture = createFireflyTexture();

    this.material = new THREE.ShaderMaterial({
      vertexShader: FIREFLY_VERT,
      fragmentShader: FIREFLY_FRAG,
      uniforms: {
        uTime: { value: 0 },
        uRange: { value: range },
        uColor: { value: new THREE.Color(0xffff00) },
        uColor2: { value: new THREE.Color(0xffffff) },
        uSize: { value: 0.5 },
        uOpacity: { value: 0.6 },
        uPixelRatio: { value: 1 },
        uScale: { value: 1 },
        uMap: { value: this.texture }
      },
      transparent: true,
      depthWrite: false, // Importante para la transparencia
      blending: THREE.AdditiveBlending
    });

    this.mesh = new THREE.Points(geometry, this.material);
    this.mesh.frustumCulled = false; // las posiciones reales viven en el shader
    this.onResize();
    GameState.scene.add(this.mesh);
  }

  // Recalcula los uniforms que dependen del canvas (llamar en window resize)
  onResize() {
    if (!this.material || !GameState.renderer) return;
    const renderer = GameState.renderer;
    renderer.getSize(_scratchSize);
    this.material.uniforms.uPixelRatio.value = renderer.getPixelRatio();
    this.material.uniforms.uScale.value = _scratchSize.y * 0.5;
  }

  update(time, deltaTime) {
    if (!this.mesh) return;
    if (this.startTime < 0) this.startTime = time;
    const u = this.material.uniforms;
    u.uTime.value = time - this.startTime;

    // Pulso global de opacidad (noche/día)
    u.uOpacity.value = (CONFIG.isNight ? 0.8 : 0.4) + Math.sin(time * 1.5) * 0.1;
  }

  setNightMode(isNight) {
    if (!this.mesh) return;
    const u = this.material.uniforms;
    if (isNight) {
      u.uColor.value.setHex(0x00ffff); // Cian / azul neón
      u.uColor2.value.setHex(0xff4fd8); // Magenta
      u.uSize.value = 0.8;
    } else {
      u.uColor.value.setHex(0xffffaa); // Amarillo / polen
      u.uColor2.value.setHex(0xffa8e0); // Pétalos rosados
      u.uSize.value = 0.4;
    }
  }

  dispose() {
    if (this.mesh) {
      GameState.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh.material.dispose();
      this.mesh = null;
    }
    if (this.texture) {
      this.texture.dispose();
      this.texture = null;
    }
  }
}
