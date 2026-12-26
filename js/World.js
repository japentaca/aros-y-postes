import * as THREE from 'three';
import { GameState, updateStatus, BLOOM_LAYER } from './Globals.js';
import { CONFIG } from './Config.js';
import { shuffle } from './Utils.js';
import { createCameraPath, updateSplineHelper } from './Spline.js';
import { FireSystem } from './effects/FireSystem.js';
import { LightBeacon } from './effects/LightBeacon.js';
import { CyberFireflies } from './effects/CyberFireflies.js';
import { DroneBall } from './entities/DroneBall.js';
import { createPortalMaterial } from './effects/PortalMaterial.js';
import { Scenery, buildIslandGeometry, sceneryMaterial } from './Scenery.js';
import { applyWorldTheme } from './Theme.js';

// --- RING STATE CONSTANTS ---
const RING_STATE = {
  IDLE:    { color: 0xffaa00, emissive: 0x000000, glowOpacity: 0.06, discOpacity: 0.06 },
  ACTIVE:  { color: 0x0088ff, emissive: 0x004488, glowOpacity: 0.3, discOpacity: 0.12 },
  PASSED:  { color: 0xff0000, emissive: 0x550000, glowOpacity: 0.12, discOpacity: 0.02 }
};

// --- SHARED RESOURCES (kept at module level so we can dispose them on regenerate) ---
const sharedResources = {
  postGeometry: null,
  ringGeometry: null,
  glowRingGeometry: null,
  discGeometry: null,
  ringMaterial: null,
  glowRingMaterial: null,
  discMaterial: null,
  postsInstanced: null,
  ringsInstanced: null,
  glowInstanced: null,
  discInstanced: null
};

function ensureSharedResources() {
  if (!sharedResources.postGeometry) {
    sharedResources.postGeometry = new THREE.LatheGeometry([
      // Columna de 10 de alto (se escala en Y) con base y capitel acampanados
      [0.75, -5], [0.42, -4.6], [0.24, -3.6], [0.17, 0], [0.2, 3.8], [0.32, 4.6], [0.5, 5], [0, 5]
    ].map(([r, y]) => new THREE.Vector2(r, y)), 8);
  }
  if (!sharedResources.ringGeometry) {
    sharedResources.ringGeometry = new THREE.TorusGeometry(1.5, 0.15, 16, 36);
  }
  if (!sharedResources.glowRingGeometry) {
    sharedResources.glowRingGeometry = new THREE.TorusGeometry(1.68, 0.38, 8, 36);
  }
  if (!sharedResources.discGeometry) {
    sharedResources.discGeometry = new THREE.CircleGeometry(1.4, 32);
  }
  if (!sharedResources.ringMaterial) {
    sharedResources.ringMaterial = new THREE.MeshStandardMaterial({ color: 0xffffff });
  }
  // Halo y disco: material compartido en BLANCO con opacity=1. El color de
  // instancia (instanceColor) multiplica a material.color, y como el blending
  // es aditivo (SRC_ALPHA, ONE) la opacidad por estado se hornea en el color:
  // color*opacity con alpha=1 aporta exactamente lo mismo que color con alpha=opacity.
  if (!sharedResources.glowRingMaterial) {
    sharedResources.glowRingMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1.0,
      depthWrite: false,
      blending: THREE.AdditiveBlending
    });
  }
  if (!sharedResources.discMaterial) {
    sharedResources.discMaterial = createPortalMaterial();
  }
}

function disposeSharedResources() {
  // Dispose InstancedMesh (frees instance buffers); geometry is shared
  if (sharedResources.postsInstanced) {
    GameState.postsGroup.remove(sharedResources.postsInstanced);
    sharedResources.postsInstanced.dispose();
    sharedResources.postsInstanced = null;
  }
  if (sharedResources.ringsInstanced) {
    GameState.postsGroup.remove(sharedResources.ringsInstanced);
    sharedResources.ringsInstanced.dispose();
    sharedResources.ringsInstanced = null;
  }
  if (sharedResources.glowInstanced) {
    GameState.postsGroup.remove(sharedResources.glowInstanced);
    sharedResources.glowInstanced.dispose();
    sharedResources.glowInstanced = null;
  }
  if (sharedResources.discInstanced) {
    GameState.postsGroup.remove(sharedResources.discInstanced);
    sharedResources.discInstanced.dispose();
    sharedResources.discInstanced = null;
  }
  // Geometries (truly shared — only created/destroyed once per app lifetime)
  if (sharedResources.postGeometry) { sharedResources.postGeometry.dispose(); sharedResources.postGeometry = null; }
  if (sharedResources.ringGeometry) { sharedResources.ringGeometry.dispose(); sharedResources.ringGeometry = null; }
  if (sharedResources.glowRingGeometry) { sharedResources.glowRingGeometry.dispose(); sharedResources.glowRingGeometry = null; }
  if (sharedResources.discGeometry) { sharedResources.discGeometry.dispose(); sharedResources.discGeometry = null; }
  // Materials
  if (sharedResources.ringMaterial) { sharedResources.ringMaterial.dispose(); sharedResources.ringMaterial = null; }
  if (sharedResources.glowRingMaterial) { sharedResources.glowRingMaterial.dispose(); sharedResources.glowRingMaterial = null; }
  if (sharedResources.discMaterial) { sharedResources.discMaterial.dispose(); sharedResources.discMaterial = null; }
}

// --- SCRATCH (used by setRingState) ---
const _scratchColor = new THREE.Color();

export function setRingState(post, state) {
  const def = RING_STATE[state];
  post.ringState = state;
  post.ringColor.setHex(def.color);
  post.ringEmissive.setHex(def.emissive);

  // Update InstancedMesh color
  if (sharedResources.ringsInstanced) {
    _scratchColor.setHex(def.color);
    sharedResources.ringsInstanced.setColorAt(post.id, _scratchColor);
    sharedResources.ringsInstanced.instanceColor.needsUpdate = true;
  }

  // Halo (instanciado): opacidad horneada en el color de instancia
  if (sharedResources.glowInstanced) {
    _scratchColor.setHex(def.color).multiplyScalar(def.glowOpacity);
    sharedResources.glowInstanced.setColorAt(post.id, _scratchColor);
    sharedResources.glowInstanced.instanceColor.needsUpdate = true;
  }
  // Disco de energía (instanciado): idem
  if (sharedResources.discInstanced) {
    _scratchColor.setHex(def.color).multiplyScalar(def.discOpacity);
    sharedResources.discInstanced.setColorAt(post.id, _scratchColor);
    sharedResources.discInstanced.instanceColor.needsUpdate = true;
  }
  // El fuego sigue al aro ACTIVE. Cambiar de emisor no corta las llamas
  // vivas del aro anterior: se apagan solas al terminar su vida.
  const fire = GameState.fireSystem;
  if (fire) {
    if (state === 'ACTIVE') fire.setEmitter(post);
    else if (fire.emitter === post) fire.setEmitter(null);
  }
  // El faro único sigue al aro ACTIVE (mismo patrón que el fuego)
  const beacon = GameState.beacon;
  if (beacon) {
    if (state === 'ACTIVE') beacon.setTarget(post);
    else if (beacon.target === post) beacon.setTarget(null);
  }
}

// Ajusta el emissive del material compartido de los aros (modo día/noche)
export function applyRingMaterialEmissive(isNight) {
  if (!sharedResources.ringMaterial) return;
  if (isNight) {
    sharedResources.ringMaterial.emissive.setHex(0xffffff);
    sharedResources.ringMaterial.emissiveIntensity = 2.0;
  } else {
    sharedResources.ringMaterial.emissive.setHex(0x000000);
    sharedResources.ringMaterial.emissiveIntensity = 1.0;
  }
}

export function resetFireflies() {
  if (GameState.fireflies) GameState.fireflies.dispose();
  GameState.fireflies = new CyberFireflies(CONFIG.firefliesCount, CONFIG.terrainSize);
  GameState.fireflies.setNightMode(CONFIG.isNight);
}

// `from`: salida del último aro de la vuelta anterior (ver createCameraPath)
export function startPlayerRound(startId, from = null) {
  // Reset all posts to IDLE
  GameState.postsData.forEach(p => setRingState(p, 'IDLE'));

  const available = GameState.postsData.map(p => p.id).filter(id => id !== startId);
  GameState.playerPathIndices = shuffle(available);

  if (GameState.playerPathIndices.length === 0) {
    updateStatus("ERROR: NO HAY SUFICIENTES POSTES", "#ff0000");
    return;
  }

  // Mark first objective as ACTIVE
  GameState.playerCurrentTargetIdx = 0;
  const firstId = GameState.playerPathIndices[0];
  setRingState(GameState.postsData[firstId], 'ACTIVE');

  // Generar ruta de segmentos
  GameState.playerNextStartId = GameState.playerPathIndices[GameState.playerPathIndices.length - 1];
  GameState.playerSegments = createCameraPath(startId, GameState.playerPathIndices, from);
  GameState.playerSegmentIdx = 0;
  GameState.playerSegmentProgress = 0;

  // Actualizar helper visual de la ruta
  updateSplineHelper();

  updateStatus(`OBJETIVOS: ${GameState.playerPathIndices.length}`, "#44aaff");
}

export function generateWorld() {
  updateStatus("GENERANDO MUNDO...", "#ffff00");

  // --- DISPOSE PREVIOUS WORLD ---
  if (GameState.terrainMesh) {
    GameState.scene.remove(GameState.terrainMesh);
    GameState.terrainMesh.geometry.dispose();
    // material compartido (sceneryMaterial): no se dispone
  }
  if (GameState.gridHelper) {
    GameState.scene.remove(GameState.gridHelper);
    GameState.gridHelper.geometry.dispose();
    GameState.gridHelper.material.dispose();
  }
  GameState.postsData.forEach(post => {
    // Geometrías, materiales e InstancedMesh (aros/halos/discos) son compartidos;
    // se disponen una vez en disposeSharedResources()
    if (post.ringProxy && post.ringProxy.parent) post.ringProxy.parent.remove(post.ringProxy);
  });
  GameState.postsData = [];

  GameState.ballsArray.forEach(b => {
    if (b.dispose) b.dispose();
  });
  GameState.ballsArray = [];

  // Dispose previous InstancedMesh + shared resources
  disposeSharedResources();
  ensureSharedResources();

  // Reiniciar Fireflies
  resetFireflies();

  // Sistema de fuego único (pool GPU compartido por todos los aros).
  // Se crea antes de los postes porque startPlayerRound() → setRingState() lo usa.
  if (GameState.fireSystem) GameState.fireSystem.dispose();
  GameState.fireSystem = new FireSystem();
  GameState.fireSystem.setNightMode(CONFIG.isNight);

  // Faro único: se crea una sola vez y sobrevive a las regeneraciones
  // (sólo se suelta el target, que apuntaba a un post del mundo anterior).
  if (GameState.beacon) GameState.beacon.setTarget(null);
  else GameState.beacon = new LightBeacon();

  // --- TERRAIN ---
  // Isla flotante; superficie en y ∈ [-0.35, 0]
  GameState.terrainMesh = new THREE.Mesh(
    buildIslandGeometry(CONFIG.terrainSize * 0.5, 72, 18, 0.35), sceneryMaterial
  );
  GameState.terrainMesh.receiveShadow = true;
  GameState.scene.add(GameState.terrainMesh);

  // Círculo arcano luminoso (sólo de noche)
  GameState.gridHelper = new THREE.PolarGridHelper(CONFIG.terrainSize * 0.47, 24, 12, 96, 0x1fa8c8, 0x6a2fa8);
  GameState.gridHelper.position.y = 0.1;
  GameState.scene.add(GameState.gridHelper);

  // --- INSTANCED MESH: POSTES ---
  const postsInstanced = new THREE.InstancedMesh(
    sharedResources.postGeometry,
    GameState.postMat,
    CONFIG.numPosts
  );
  postsInstanced.castShadow = true;
  postsInstanced.receiveShadow = true;
  postsInstanced.frustumCulled = false; // bounding sphere no incluye matrices; evitamos pop-out
  sharedResources.postsInstanced = postsInstanced;
  GameState.postsGroup.add(postsInstanced);

  // --- INSTANCED MESH: AROS ---
  const ringsInstanced = new THREE.InstancedMesh(
    sharedResources.ringGeometry,
    sharedResources.ringMaterial,
    CONFIG.numPosts
  );
  ringsInstanced.castShadow = true;
  ringsInstanced.frustumCulled = false;
  ringsInstanced.layers.enable(BLOOM_LAYER); // fuente del bloom nocturno
  sharedResources.ringsInstanced = ringsInstanced;
  GameState.postsGroup.add(ringsInstanced);

  // --- INSTANCED MESH: HALOS Y DISCOS (1 draw call cada uno para todos los postes) ---
  const glowInstanced = new THREE.InstancedMesh(
    sharedResources.glowRingGeometry,
    sharedResources.glowRingMaterial,
    CONFIG.numPosts
  );
  glowInstanced.frustumCulled = false;
  glowInstanced.layers.enable(BLOOM_LAYER);
  sharedResources.glowInstanced = glowInstanced;
  GameState.postsGroup.add(glowInstanced);

  const discInstanced = new THREE.InstancedMesh(
    sharedResources.discGeometry,
    sharedResources.discMaterial,
    CONFIG.numPosts
  );
  discInstanced.frustumCulled = false;
  discInstanced.layers.enable(BLOOM_LAYER);
  sharedResources.discInstanced = discInstanced;
  GameState.postsGroup.add(discInstanced);

  // --- DISTRIBUCIÓN DE POSTES ---
  const minDistance = 10;
  const maxRadius = CONFIG.terrainSize * 0.45;
  const postPositions = [];
  // Scratch para composición de matrices (reusados en el loop)
  const _postMatrix = new THREE.Matrix4();
  const _postPos = new THREE.Vector3();
  const _postQuat = new THREE.Quaternion();
  const _postScale = new THREE.Vector3();
  const _ringMatrix = new THREE.Matrix4();
  const _ringPos = new THREE.Vector3();
  const _ringQuat = new THREE.Quaternion();
  const _ringEuler = new THREE.Euler();
  const _ringScale = new THREE.Vector3(1, 1, 1);
  const _initialColor = new THREE.Color(0xffaa00);
  // Colores iniciales (estado IDLE) con la opacidad horneada
  const _initialGlowColor = new THREE.Color(RING_STATE.IDLE.color).multiplyScalar(RING_STATE.IDLE.glowOpacity);
  const _initialDiscColor = new THREE.Color(RING_STATE.IDLE.color).multiplyScalar(RING_STATE.IDLE.discOpacity);

  for (let i = 0; i < CONFIG.numPosts; i++) {
    let x, z;
    let attempts = 0;
    const maxAttempts = 100;

    do {
      const radius = Math.random() * maxRadius;
      const angle = Math.random() * Math.PI * 2;
      x = Math.cos(angle) * radius;
      z = Math.sin(angle) * radius;
      attempts++;
    } while (attempts < maxAttempts && postPositions.some(pos => {
      const distance = Math.sqrt((x - pos.x) ** 2 + (z - pos.z) ** 2);
      return distance < minDistance;
    }));

    postPositions.push({ x, z });
    const h = 1 + Math.random() * (CONFIG.maxPostHeight - 1);
    const ringY = h + 1.5 + 0.15;
    const ringRotY = Math.random() * Math.PI * 2;

    // Post instance matrix (CylinderGeometry es 10 unidades de alto por defecto)
    _postPos.set(x, (h - 0.4) / 2, z); // hundido 0.4 por el relieve del suelo
    _postScale.set(1, (h + 0.4) / 10, 1);
    _postMatrix.compose(_postPos, _postQuat, _postScale);
    postsInstanced.setMatrixAt(i, _postMatrix);

    // Ring instance matrix (position + Y rotation)
    _ringPos.set(x, ringY, z);
    _ringEuler.set(0, ringRotY, 0);
    _ringQuat.setFromEuler(_ringEuler);
    _ringMatrix.compose(_ringPos, _ringQuat, _ringScale);
    ringsInstanced.setMatrixAt(i, _ringMatrix);
    ringsInstanced.setColorAt(i, _initialColor);

    // Halo y disco: misma matriz que el aro (posición + rotación Y)
    glowInstanced.setMatrixAt(i, _ringMatrix);
    glowInstanced.setColorAt(i, _initialGlowColor);
    discInstanced.setMatrixAt(i, _ringMatrix);
    discInstanced.setColorAt(i, _initialDiscColor);

    // Normal del aro (vector en plano XZ perpendicular al aro)
    const normal = new THREE.Vector3(Math.sin(ringRotY), 0, Math.cos(ringRotY)).normalize();
    const center = new THREE.Vector3(x, ringY, z);

    // Ancla lógica del aro (posición + rotation.y, leída por FireSystem).
    // InstancedMesh no expone transformaciones por instancia, así que usamos
    // un Object3D invisible.
    const ringProxy = new THREE.Object3D();
    ringProxy.position.set(x, ringY, z);
    ringProxy.rotation.y = ringRotY;
    GameState.postsGroup.add(ringProxy);

    GameState.postsData.push({
      id: i,
      center: center,
      normal: normal,
      entry: center.clone().add(normal.clone().multiplyScalar(4)),
      exit: center.clone().sub(normal.clone().multiplyScalar(4)),
      ringProxy: ringProxy,        // Object3D invisible usado por FireSystem
      ringState: 'IDLE',
      ringColor: new THREE.Color(0xffaa00),
      ringEmissive: new THREE.Color(0x000000)
    });
  }

  postsInstanced.instanceMatrix.needsUpdate = true;
  ringsInstanced.instanceMatrix.needsUpdate = true;
  if (ringsInstanced.instanceColor) ringsInstanced.instanceColor.needsUpdate = true;
  glowInstanced.instanceMatrix.needsUpdate = true;
  discInstanced.instanceMatrix.needsUpdate = true;
  if (glowInstanced.instanceColor) glowInstanced.instanceColor.needsUpdate = true;
  if (discInstanced.instanceColor) discInstanced.instanceColor.needsUpdate = true;

  // --- DECORACIÓN (después de los postes: despeja los corredores de cruce) ---
  if (GameState.scenery) GameState.scenery.dispose();
  GameState.scenery = new Scenery();

  if (GameState.postsData.length > 1) {
    const startNode = GameState.postsData[0];
    const startPos = startNode.center.clone().sub(startNode.normal.clone().multiplyScalar(15));
    startPos.y = CONFIG.height;
    GameState.camera.position.copy(startPos);
    GameState.camera.lookAt(startNode.center);

    startPlayerRound(0);
  }

  for (let i = 0; i < CONFIG.numBalls; i++) {
    const color = new THREE.Color().setHSL(Math.random(), 0.8, 0.5);
    const startId = (i + 1) % CONFIG.numPosts;
    GameState.ballsArray.push(new DroneBall(color, startId));
  }

  applyWorldTheme();
}

// Animaciones baratas del mundo (sólo uniforms y la matriz de un grupo)
export function updateWorldEffects(dt) {
  if (sharedResources.discMaterial) sharedResources.discMaterial.uniforms.uTime.value += dt;
  if (GameState.scenery) GameState.scenery.update(dt);
}
