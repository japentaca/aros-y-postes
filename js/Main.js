import * as THREE from 'three';
import { CONFIG } from './Config.js';
import { GameState, updateStatus, BLOOM_LAYER } from './Globals.js';
import { updateTheme } from './Theme.js';
import { generateWorld, startPlayerRound, resetFireflies, setRingState, updateWorldEffects } from './World.js';
import { updateSplineHelper } from './Spline.js';
import { Shockwave } from './effects/Shockwave.js';
import { renderWithBloom, resizePostFX } from './PostFX.js';

// --- CÁMARA: FOV KICK AL CRUZAR UN ARO ---
// Envolvente "impulso" f(x) = x * e^(1 - x), con x = t / FOV_KICK_PEAK:
// sube suave hasta 1 en FOV_KICK_PEAK y decae exponencialmente (continua y
// sin quiebres). A los ~0.5 s queda en ~3% del pico; en FOV_KICK_END se
// fija exactamente la base. Depende sólo del tiempo → independiente del fps.
const BASE_FOV = 75;
const FOV_KICK = 6;           // grados extra en el pico
const FOV_KICK_PEAK = 0.08;   // s hasta el pico (golpe suave)
const FOV_KICK_END = 0.7;     // s: corte (f ≈ 0.004 → < 0.03°)

// --- INITIALIZATION ---
GameState.statusEl = document.getElementById('status-pill');

// Scene Setup
GameState.scene = new THREE.Scene();

GameState.camera = new THREE.PerspectiveCamera(BASE_FOV, window.innerWidth / window.innerHeight, 0.1, 2000);
GameState.renderer = new THREE.WebGLRenderer({ antialias: true });
GameState.renderer.setSize(window.innerWidth, window.innerHeight);
GameState.renderer.shadowMap.enabled = true;
document.body.appendChild(GameState.renderer.domElement);

// Lights
const ambientLight = new THREE.AmbientLight(0xffffff, 0.6);
GameState.scene.add(ambientLight);
const playerLight = new THREE.PointLight(0x88ccff, 3, 50);
GameState.scene.add(playerLight);
const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
dirLight.position.set(100, 200, 100);
dirLight.castShadow = true;
// Frustum ajustado al tamaño del terreno (era ±1000 para 300m → 1 texel/unidad)
// Ajustamos a CONFIG.terrainSize * 0.6 para tener buena cobertura con margen
const shadowHalf = CONFIG.terrainSize * 0.6;
dirLight.shadow.camera.left = -shadowHalf;
dirLight.shadow.camera.right = shadowHalf;
dirLight.shadow.camera.top = shadowHalf;
dirLight.shadow.camera.bottom = -shadowHalf;
dirLight.shadow.mapSize.width = 2048;
dirLight.shadow.mapSize.height = 2048;
GameState.scene.add(dirLight);
// Las luces también en la capa del bloom: el pase de fuente (PostFX.js) ilumina
// los aros igual que el render normal y reutiliza los mismos programas.
ambientLight.layers.enable(BLOOM_LAYER);
playerLight.layers.enable(BLOOM_LAYER);
dirLight.layers.enable(BLOOM_LAYER);

// Groups
GameState.scene.add(GameState.postsGroup);

// Onda expansiva única (reutilizable): no depende del mundo, sobrevive a generateWorld()
GameState.shockwave = new Shockwave();

// --- VARIABLES FOR LOOP ---
let frameCount = 0;
let lastTime = performance.now();
let fps = 0;
let lastFrameTime = -1; // -1 forces initialization on first frame
let previousCameraPosition = new THREE.Vector3();
const MAX_DELTA = 0.1; // clamp deltaTime to avoid jumps when tab regains focus
let fovKickTime = -1;  // s desde el último kick; -1 = inactivo (FOV en la base)

// --- SCRATCH OBJECTS (reused every frame to avoid GC pressure) ---
const _scratchPos = new THREE.Vector3();
const _scratchLookAt = new THREE.Vector3();
const _scratchCurrentDist = new THREE.Vector3();
const _scratchPreviousDist = new THREE.Vector3();

// --- FPS COUNTER ---
function updateFPS() {
  frameCount++;
  const currentTime = performance.now();
  const deltaTime = currentTime - lastTime;

  if (deltaTime >= 1000) {
    fps = Math.round((frameCount * 1000) / deltaTime);
    const fpsEl = document.getElementById('fps-value');
    if (fpsEl) fpsEl.textContent = fps;
    frameCount = 0;
    lastTime = currentTime;
  }
}

// --- CAMERA TRAVERSAL (state machine sobre segmentos) ---
//
// Modelo: una vuelta es una secuencia de segmentos rectos
// (APPROACH / PASS_THROUGH / FLIGHT_UP / FLIGHT_DOWN). Cada segmento mira a
// un punto fijo (lookAt) o gira entre dos direcciones precalculadas (turn),
// así la dirección de mirada es continua y determinística por fase.
//
// Velocidad: CONFIG.speed se interpreta como "unidades de mundo recorridas
// por frame a 60fps" (mismo criterio que la versión basada en spline, que
// también avanzaba CONFIG.speed unidades por frame a 60fps). Multiplicar
// por (dt * 60) hace que la velocidad en m/s (= CONFIG.speed * 60) sea
// INDEPENDIENTE del segmento activo: no hay diferencias de escala entre
// APPROACH / PASS_THROUGH / FLIGHT_*.
function advancePlayer(dt) {
  const segs = GameState.playerSegments;
  if (!segs || segs.length === 0) return;

  // Avance por frame en unidades de mundo. CONFIG.speed se interpreta
  // como "unidades por frame a 60fps" (mismo criterio que la versión con
  // spline). El factor (dt * 60) independiza del framerate: a 60fps vale
  // 1, a 30fps vale 2, etc. La velocidad resultante en m/s es
  // CONFIG.speed * 60, IGUAL para todos los segmentos → no hay
  // diferencias de escala entre APPROACH / PASS_THROUGH / FLIGHT_*.
  const advanceUnits = CONFIG.speed * (dt * 60);
  GameState.playerSegmentProgress += advanceUnits;

  // Avanza segmentos si el progreso se pasa del actual
  while (GameState.playerSegmentProgress >= segs[GameState.playerSegmentIdx].length) {
    const overflow = GameState.playerSegmentProgress - segs[GameState.playerSegmentIdx].length;
    GameState.playerSegmentIdx++;
    GameState.playerSegmentProgress = overflow;
    if (GameState.playerSegmentIdx >= segs.length) {
      // Vuelta terminada: arranca la siguiente vuelta
      // desde la salida del último aro, sin teletransportar la cámara
      const last = segs[segs.length - 1];
      startPlayerRound(GameState.playerNextStartId, { after: last.end, straightAhead: last.lookAt });
      return;
    }
  }

  // Posición: interpolación lineal sobre el segmento actual
  const seg = segs[GameState.playerSegmentIdx];
  const t = GameState.playerSegmentProgress / seg.length;
  _scratchPos.lerpVectors(seg.start, seg.end, t);
  GameState.camera.position.copy(_scratchPos);

  // Mirada: punto fijo, o giro yaw/pitch con arranque y frenado suaves
  if (seg.turn) {
    const k = t * t * (3 - 2 * t);
    const yaw = seg.turn.yaw + seg.turn.dYaw * k;
    const pitch = seg.turn.pitch + seg.turn.dPitch * k;
    _scratchLookAt.set(
      Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)
    ).add(_scratchPos);
  } else {
    _scratchLookAt.copy(seg.lookAt);
  }
  GameState.camera.lookAt(_scratchLookAt);
}

// --- FOV KICK ---
function triggerFovKick() {
  fovKickTime = 0;
}

function updateFovKick(dt) {
  if (fovKickTime < 0) return; // inactivo: no toca la proyección
  fovKickTime += dt;
  const cam = GameState.camera;
  if (fovKickTime >= FOV_KICK_END) {
    fovKickTime = -1;
    cam.fov = BASE_FOV;
  } else {
    const x = fovKickTime / FOV_KICK_PEAK;
    cam.fov = BASE_FOV + FOV_KICK * x * Math.exp(1 - x);
  }
  cam.updateProjectionMatrix();
}

function detectRingCrossing() {
  if (GameState.playerCurrentTargetIdx >= GameState.playerPathIndices.length) return;
  const target = GameState.postsData[GameState.playerPathIndices[GameState.playerCurrentTargetIdx]];

  const currentDist = _scratchCurrentDist.subVectors(GameState.camera.position, target.center).dot(target.normal);
  const previousDist = _scratchPreviousDist.subVectors(previousCameraPosition, target.center).dot(target.normal);
  const crossedPlane = (currentDist * previousDist) < 0;
  if (!crossedPlane) return;

  const ringRadius = 1.5;
  const distanceToRing = GameState.camera.position.distanceTo(target.center);
  if (distanceToRing >= ringRadius * 1.2) return;

  // Cruce válido: marcar aro actual como pasado y activar el siguiente
  const flashEl = document.getElementById('ring-flash');
  if (flashEl) {
    flashEl.style.transition = 'none';
    flashEl.style.opacity = '1';
    requestAnimationFrame(() => {
      flashEl.style.transition = 'opacity 0.5s ease-out';
      flashEl.style.opacity = '0';
    });
  }
  // Ráfaga de chispas hacia el lado al que viaja la cámara (signo de currentDist)
  const dirSign = currentDist >= 0 ? 1 : -1;
  if (GameState.fireSystem) GameState.fireSystem.burst(target, 110, dirSign);
  // Onda expansiva + FOV kick
  if (GameState.shockwave) GameState.shockwave.trigger(target, dirSign);
  triggerFovKick();
  setRingState(target, 'PASSED');
  GameState.playerCurrentTargetIdx++;
  const left = GameState.playerPathIndices.length - GameState.playerCurrentTargetIdx;
  if (left > 0) {
    updateStatus(`PENDIENTES: ${left}`, "#44aaff");
    const nextId = GameState.playerPathIndices[GameState.playerCurrentTargetIdx];
    setRingState(GameState.postsData[nextId], 'ACTIVE');
  } else {
    updateStatus("¡VUELTA TERMINADA!", "#00ff00");
  }
}

// --- ANIMATION LOOP ---
function animate() {
  requestAnimationFrame(animate);

  // Calcular deltaTime para integración y para animaciones de partículas
  const currentTime = performance.now();
  let deltaTime;
  if (lastFrameTime < 0) {
    deltaTime = 1 / 60; // primer frame: valor razonable
  } else {
    deltaTime = (currentTime - lastFrameTime) / 1000;
  }
  lastFrameTime = currentTime;
  if (deltaTime > MAX_DELTA) deltaTime = MAX_DELTA; // clamp al cambiar pestaña

  // 1) Cámara: el orden importa.
  //    a) Guardar la posición actual como "anterior" (de este frame).
  //    b) Avanzar el segmento, que cambia la posición.
  //    c) Detectar cruce comparando la nueva posición con la guardada.
  previousCameraPosition.copy(GameState.camera.position);
  advancePlayer(deltaTime);
  detectRingCrossing();

  // 2) Bots
  GameState.ballsArray.forEach(b => b.update());

  // 3) Update player light position
  playerLight.position.copy(GameState.camera.position);

  // 4) Fuego (sistema único en GPU), faro único, onda expansiva y FOV kick
  if (GameState.fireSystem) GameState.fireSystem.update(deltaTime);
  if (GameState.beacon) GameState.beacon.update(deltaTime);
  if (GameState.shockwave) GameState.shockwave.update(deltaTime);
  updateFovKick(deltaTime);
  updateWorldEffects(deltaTime);

  // 5) Fireflies
  if (GameState.fireflies) GameState.fireflies.update(currentTime / 1000, deltaTime);

  // 6) FPS
  updateFPS();

  // 7) Render. Bloom sólo de noche y si está activado (composer perezoso,
  //    ver PostFX.js); si no, render directo al canvas como siempre: de día
  //    costo cero y MSAA nativo. Se decide en cada frame a partir de CONFIG,
  //    así que alternar día/noche o el toggle no deja estado colgado.
  if (CONFIG.isNight && CONFIG.bloom) renderWithBloom(deltaTime);
  else GameState.renderer.render(GameState.scene, GameState.camera);
}

// --- UI EVENT LISTENERS ---

// Helper to trigger reload
let timer;
const triggerReload = () => {
  clearTimeout(timer);
  timer = setTimeout(generateWorld, 500);
};

let firefliesTimer;
const triggerFirefliesUpdate = () => {
  clearTimeout(firefliesTimer);
  firefliesTimer = setTimeout(() => {
    resetFireflies();
  }, 300);
};

// Toggle Panel
const toggleBtn = document.getElementById('toggle-btn');
const toggleHeader = document.getElementById('toggle-header');
const controlsPanel = document.getElementById('controls');

if (toggleHeader && controlsPanel) {
  toggleHeader.addEventListener('click', () => {
    controlsPanel.classList.toggle('collapsed');
  });
}

// Sliders
document.getElementById('sl-speed').oninput = (e) => {
  CONFIG.speed = parseFloat(e.target.value);
  document.getElementById('v-speed').innerText = CONFIG.speed;
};
document.getElementById('sl-height').oninput = (e) => {
  CONFIG.height = parseFloat(e.target.value);
  document.getElementById('v-height').innerText = CONFIG.height;
};
document.getElementById('sl-terrain').oninput = (e) => {
  CONFIG.terrainSize = parseInt(e.target.value);
  document.getElementById('v-terrain').innerText = CONFIG.terrainSize;
  triggerReload();
};
document.getElementById('sl-posts').oninput = (e) => {
  CONFIG.numPosts = parseInt(e.target.value);
  document.getElementById('v-posts').innerText = CONFIG.numPosts;
  triggerReload();
};
document.getElementById('sl-balls').oninput = (e) => {
  CONFIG.numBalls = parseInt(e.target.value);
  document.getElementById('v-balls').innerText = CONFIG.numBalls;
  triggerReload();
};
document.getElementById('sl-preRingDistance').oninput = (e) => {
  CONFIG.preRingDistance = parseInt(e.target.value);
  document.getElementById('v-preRingDistance').innerText = CONFIG.preRingDistance;
  triggerReload();
};
document.getElementById('sl-maxPostHeight').oninput = (e) => {
  CONFIG.maxPostHeight = parseFloat(e.target.value);
  document.getElementById('v-maxPostHeight').innerText = CONFIG.maxPostHeight;
  triggerReload();
};
// Checkboxes
document.getElementById('chk-theme').onchange = (e) => {
  CONFIG.isNight = e.target.checked;
  updateTheme(ambientLight, dirLight);
};
// Bloom (sólo tiene efecto de noche; animate() elige composer o render directo)
const chkBloom = document.getElementById('chk-bloom');
chkBloom.checked = CONFIG.bloom; // sincroniza UI ← CONFIG (el navegador puede restaurar el form)
chkBloom.onchange = (e) => {
  CONFIG.bloom = e.target.checked;
};
document.getElementById('chk-spline').onchange = (e) => {
  CONFIG.showSpline = e.target.checked;
  updateSplineHelper();
};

document.getElementById('sl-fireflies').oninput = (e) => {
  CONFIG.firefliesCount = parseInt(e.target.value);
  document.getElementById('v-fireflies').innerText = CONFIG.firefliesCount;
  triggerFirefliesUpdate();
};

// Window Resize
window.onresize = () => {
  GameState.camera.aspect = window.innerWidth / window.innerHeight;
  GameState.camera.updateProjectionMatrix();
  GameState.renderer.setSize(window.innerWidth, window.innerHeight);
  // Las luciérnagas usan la altura del canvas para la atenuación por tamaño
  if (GameState.fireflies) GameState.fireflies.onResize();
  if (GameState.fireSystem) GameState.fireSystem.onResize();
  // Composer + bloom (sólo si ya fue creado; si no, se crea con el tamaño actual)
  resizePostFX(window.innerWidth, window.innerHeight);
};

// Start
updateTheme(ambientLight, dirLight); // cielo y luces
generateWorld();

// Init Display Values
document.getElementById('v-preRingDistance').innerText = CONFIG.preRingDistance;
document.getElementById('v-maxPostHeight').innerText = CONFIG.maxPostHeight;

animate();
