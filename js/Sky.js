import * as THREE from 'three';
import { GameState } from './Globals.js';

// =====================================================================
// Sky: cielo de fantasía procedural (nubes, planeta con anillos, lunas,
// mar de nubes bajo la isla; de noche, estrellas, nebulosa y aurora).
//
// El shader es caro (varios fbm), pero se ejecuta UNA sola vez por modo:
// se hornea en un cubemap y en cada frame el fondo es sólo una lectura de
// textura, lo mismo que costaba el skybox de imagen.
// =====================================================================

const FACE_SIZE = 1024;
const cache = { day: null, night: null };

const SKY_VERT = /* glsl */`
  varying vec3 vDir;
  void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SKY_FRAG = /* glsl */`
  uniform float uNight;
  varying vec3 vDir;

  float hash(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.zyx + 31.32);
    return fract((p.x + p.y) * p.z);
  }
  float noise(vec3 x) {
    vec3 i = floor(x), f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(hash(i), hash(i + vec3(1,0,0)), f.x),
          mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
      mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x),
          mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z);
  }
  float fbm(vec3 p) {
    float a = 0.5, s = 0.0;
    for (int i = 0; i < 6; i++) { s += a * noise(p); p = p * 2.03 + 7.1; a *= 0.5; }
    return s;
  }
  float stars(vec3 d, float density, float amount) {
    vec3 p = d * density;
    vec3 c = floor(p);
    float h = hash(c + 3.7);
    vec3 o = 0.25 + 0.5 * vec3(hash(c + 11.0), hash(c + 23.0), hash(c + 31.0));
    return step(1.0 - amount, h) * smoothstep(0.24, 0.0, length(p - c - o)) * (0.4 + 0.6 * hash(c + 5.0));
  }

  // Astro con sombreado esférico, bandas y (opcional) anillos. Devuelve rgb + cobertura.
  vec4 planet(vec3 d, vec3 pos, float radius, vec3 ca, vec3 cb, float rings) {
    vec3 P = normalize(pos);
    if (dot(d, P) < 0.3) return vec4(0.0);
    vec3 U = normalize(cross(vec3(0.0, 1.0, 0.0), P));
    vec3 V = cross(P, U);
    vec2 q = vec2(dot(d, U), dot(d, V)) / radius;
    q = mat2(0.94, 0.34, -0.34, 0.94) * q; // eje inclinado
    float r = length(q);
    vec4 res = vec4(0.0);
    float body = smoothstep(1.0, 0.985, r);
    if (r < 1.0) {
      vec3 n = vec3(q, sqrt(1.0 - r * r));
      float bands = fbm(vec3(q.x * 1.2, (q.y + 0.12 * q.x * q.x) * 6.0, radius * 40.0));
      float lit = smoothstep(-0.35, 0.9, dot(n, normalize(vec3(-0.5, 0.6, 0.6))));
      res = vec4(mix(ca, cb, smoothstep(0.3, 0.7, bands)) * (0.35 + 0.75 * lit), body);
    }
    if (rings > 0.5) {
      float e = length(vec2(q.x, q.y / 0.24));
      float band = smoothstep(1.35, 1.42, e) * smoothstep(2.25, 2.1, e);
      band *= 0.45 + 0.55 * smoothstep(0.3, 0.6, noise(vec3(e * 14.0, 0.0, 0.0)));
      if (q.y > 0.0) band *= 1.0 - body; // mitad trasera: detrás del planeta
      res.rgb = mix(res.rgb, mix(cb, vec3(1.0, 0.93, 0.85), 0.6), band * 0.85);
      res.a = max(res.a, band * 0.8);
    }
    return res;
  }

  void main() {
    vec3 d = normalize(vDir);
    float y = d.y;
    float up = max(y, 0.0);

    // Gradiente base (valores sRGB, se convierten a lineal al final)
    vec3 day = mix(vec3(1.0, 0.84, 0.72), vec3(0.98, 0.68, 0.80), smoothstep(0.0, 0.16, up));
    day = mix(day, vec3(0.60, 0.62, 0.96), smoothstep(0.12, 0.45, up));
    day = mix(day, vec3(0.30, 0.38, 0.82), smoothstep(0.4, 1.0, up));
    vec3 night = mix(vec3(0.42, 0.16, 0.46), vec3(0.17, 0.09, 0.36), smoothstep(0.0, 0.22, up));
    night = mix(night, vec3(0.035, 0.03, 0.13), smoothstep(0.18, 0.75, up));

    // Nebulosa + estrellas (de día quedan unas pocas cerca del cenit)
    float neb = fbm(d * 2.4 + 4.0);
    night += vec3(0.42, 0.10, 0.45) * smoothstep(0.48, 0.8, neb) * 0.9;
    night += vec3(0.05, 0.28, 0.42) * smoothstep(0.5, 0.8, fbm(d * 3.1 + 19.0)) * 0.8;
    night += stars(d, 90.0, 0.10) * vec3(1.0, 0.92, 0.85) + stars(d, 45.0, 0.05) * vec3(0.75, 0.88, 1.0);
    day += stars(d, 60.0, 0.06) * smoothstep(0.35, 0.8, up) * 0.6;

    // Aurora
    vec3 ap = d / (up + 0.25);
    float ridge = 1.0 - abs(2.0 * fbm(vec3(ap.x * 0.9, 2.0, ap.z * 0.9)) - 1.0);
    float rays = 0.6 + 0.4 * noise(vec3(ap.x * 9.0, 1.0, ap.z * 9.0));
    float aur = pow(ridge, 9.0) * rays * smoothstep(0.08, 0.25, y) * smoothstep(0.85, 0.35, y);
    night += mix(vec3(0.10, 0.85, 0.60), vec3(0.55, 0.25, 0.95), smoothstep(0.15, 0.55, y)) * aur * 0.6;

    vec3 col = mix(day, night, uNight);

    // Astros
    float dim = mix(0.95, 0.8, uNight);
    vec4 p1 = planet(d, vec3(-0.75, 0.42, -0.6), 0.17, vec3(0.98, 0.62, 0.66), vec3(1.0, 0.86, 0.70), 1.0);
    vec4 p2 = planet(d, vec3(0.85, 0.50, -0.15), 0.075, vec3(0.62, 0.86, 0.93), vec3(0.88, 0.97, 1.0), 0.0);
    vec4 p3 = planet(d, vec3(0.25, 0.33, 0.9), 0.11, vec3(0.72, 0.58, 0.95), vec3(0.95, 0.82, 1.0), 0.0);
    float veil = mix(0.72, 1.0, uNight); // de día, velados por la atmósfera
    col = mix(col, p1.rgb * dim, p1.a * veil);
    col = mix(col, p2.rgb * dim, p2.a * veil);
    col = mix(col, p3.rgb * dim, p3.a * veil);

    // Nubes altas algodonosas
    vec3 cp = vec3(d.x, 0.0, d.z) / (up + 0.22);
    float c = fbm(cp * 1.5 + 2.0);
    float cover = smoothstep(0.52, 0.72, c) * smoothstep(0.02, 0.14, y);
    float shade = smoothstep(0.5, 0.85, fbm(cp * 1.5 + vec3(2.12, 0.1, 2.12)));
    vec3 cloudDay = mix(vec3(1.0, 0.97, 0.95), vec3(0.88, 0.74, 0.92), shade);
    vec3 cloudNight = mix(vec3(0.34, 0.20, 0.50), vec3(0.14, 0.09, 0.28), shade);
    col = mix(col, mix(cloudDay, cloudNight, uNight), cover * mix(0.85, 0.45, uNight));

    // Mar de nubes debajo del horizonte
    float down = max(-y, 0.0);
    vec3 sp = vec3(d.x, 0.0, d.z) / (down + 0.07);
    float s = fbm(sp * 1.1 + 31.0);
    vec3 seaDay = mix(vec3(0.74, 0.64, 0.92), vec3(1.0, 0.93, 0.92), smoothstep(0.3, 0.66, s));
    vec3 seaNight = mix(vec3(0.07, 0.05, 0.19), vec3(0.36, 0.20, 0.52), smoothstep(0.32, 0.72, s));
    vec3 haze = mix(vec3(1.0, 0.84, 0.72), vec3(0.42, 0.16, 0.46), uNight);
    vec3 sea = mix(haze, mix(seaDay, seaNight, uNight), smoothstep(0.0, 0.14, down));
    col = mix(col, sea, smoothstep(0.004, -0.004, y));

    gl_FragColor = vec4(pow(clamp(col, 0.0, 1.0), vec3(2.2)), 1.0);
  }
`;

function bakeSky(isNight) {
  // Textura sRGB: la GPU codifica al escribir y decodifica al leer (sin banding)
  const target = new THREE.WebGLCubeRenderTarget(FACE_SIZE, { colorSpace: THREE.SRGBColorSpace });
  const material = new THREE.ShaderMaterial({
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    uniforms: { uNight: { value: isNight ? 1 : 0 } },
    side: THREE.BackSide,
    depthWrite: false
  });
  const geometry = new THREE.BoxGeometry(10, 10, 10);
  const bakeScene = new THREE.Scene();
  bakeScene.add(new THREE.Mesh(geometry, material));
  new THREE.CubeCamera(0.1, 100, target).update(GameState.renderer, bakeScene);
  geometry.dispose();
  material.dispose();
  return target.texture;
}

export function applySky(isNight) {
  const key = isNight ? 'night' : 'day';
  if (!cache[key]) cache[key] = bakeSky(isNight);
  GameState.scene.background = cache[key];
}
