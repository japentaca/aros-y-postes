import * as THREE from 'three';

// Remolino mágico del interior de los aros (InstancedMesh de discos).
// El color de instancia trae la opacidad horneada (ver setRingState en
// World.js); el shader sólo la modula. Aditivo, sin texturas ni ruido.
export function createPortalMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 } },
    vertexShader: /* glsl */`
      varying vec2 vP;
      varying vec3 vTint;
      void main() {
        vP = position.xy / 1.4; // radio del disco → 1
        vTint = instanceColor;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform float uTime;
      varying vec2 vP;
      varying vec3 vTint;
      void main() {
        float r = length(vP);
        float a = atan(vP.y, vP.x);
        // Frecuencias angulares enteras → sin costura en ±PI
        float arms = 0.5 + 0.5 * sin(a * 3.0 + r * 9.0 - uTime * 2.2);
        float fine = 0.5 + 0.5 * sin(a * 7.0 - r * 16.0 + uTime * 3.1);
        float k = (0.35 + 1.3 * arms * arms + 0.6 * fine * arms) * smoothstep(0.05, 0.95, r);
        vec3 col = vTint * k;
        col += vTint.brg * arms * r * 0.35; // segundo tono en los brazos
        gl_FragColor = vec4(col, 1.0);
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
}
