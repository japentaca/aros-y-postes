import * as THREE from 'three';
import { CONFIG } from './Config.js';
import { GameState } from './Globals.js';
import { pointToSegmentDistance } from './Utils.js';

// Distancia virtual "recto hacia adelante" usada como lookAt fijo durante
// un PASS_THROUGH: la cámara apunta a un punto muy lejano en la dirección
// del normal del aro, lo que equivale (en la práctica) a mirar paralelo al
// plano del aro. Mantener este valor grande reduce el cambio aparente de
// dirección de mirada cuando la cámara se mueve dentro del segmento.
const LOOK_AHEAD = 50;

// Construye la lista de segmentos de cámara para una vuelta.
// Cada segmento es un objeto con:
//   type:       'APPROACH' | 'PASS_THROUGH' | 'FLIGHT_UP' | 'FLIGHT_DOWN'
//   start, end: THREE.Vector3 (puntos inicial y final del segmento recto)
//   length:     distancia start→end (precomputada para integrar velocidad)
//   lookAt:     THREE.Vector3, punto fijo al que se mira (todos menos FLIGHT_UP)
//   turn:       { yaw, pitch, dYaw, dPitch }, giro de la mirada (sólo FLIGHT_UP)
//   ringId:     id del aro asociado (solo APPROACH y PASS_THROUGH)
//
// `from` ({ after, straightAhead }) es la salida del último aro de la vuelta
// anterior: la nueva vuelta continúa desde ahí sin saltos. Sin `from` (mundo
// recién generado) se parte en altura, detrás del poste de inicio.
//
// SENTIDO DE CRUCE: un aro se puede atravesar por cualquiera de sus dos caras.
// Se entra por la que mira hacia el punto del que viene la cámara (la salida
// del aro anterior), así nunca hay que rodear el aro para cruzarlo.
export function createCameraPath(startId, targetIds, from = null) {
  const startPost = GameState.postsData[startId];
  if (!startPost) return [];
  const segments = [];

  let prev = from;
  let origin;
  if (prev) {
    origin = prev.after;
  } else {
    origin = startPost.center.clone().addScaledVector(startPost.normal, -CONFIG.preRingDistance);
    origin.y = CONFIG.height;
  }

  for (const id of targetIds) {
    const post = GameState.postsData[id];
    if (!post) continue;
    const ring = orientRing(post, origin);

    if (prev) {
      // Vuelo entre aros en 2 tramos rectos, por un ápice a altura de vuelo
      // (evita atravesar postes altos). La mirada es continua: FLIGHT_UP gira
      // desde el "recto" del aro anterior hasta el aro siguiente, y
      // FLIGHT_DOWN lo mantiene centrado; al llegar a `before`, mirar al
      // centro ya equivale a mirar recto a través del aro.
      const apex = new THREE.Vector3().addVectors(prev.after, ring.before).multiplyScalar(0.5);
      apex.y = CONFIG.height;
      segments.push({
        type: 'FLIGHT_UP',
        start: prev.after,
        end: apex,
        length: prev.after.distanceTo(apex),
        turn: createTurn(prev.after, prev.straightAhead, apex, post.center),
        ringId: null
      });
      segments.push({
        type: 'FLIGHT_DOWN',
        start: apex,
        end: ring.before,
        length: apex.distanceTo(ring.before),
        lookAt: post.center.clone(),
        ringId: null
      });
    } else {
      segments.push({
        type: 'APPROACH',
        start: origin,
        end: ring.before,
        length: origin.distanceTo(ring.before),
        lookAt: post.center.clone(),
        ringId: post.id
      });
    }

    // Cruce en línea recta, con la mirada fija muy adelante → sin cabeceo
    segments.push({
      type: 'PASS_THROUGH',
      start: ring.before,
      end: ring.after,
      length: ring.before.distanceTo(ring.after),
      lookAt: ring.straightAhead,
      ringId: post.id
    });

    prev = ring;
    origin = ring.after;
  }

  return segments;
}

// Puntos de entrada/salida del aro según desde dónde viene la cámara
function orientRing(post, origin) {
  const side = (post.center.x - origin.x) * post.normal.x + (post.center.z - origin.z) * post.normal.z;
  const direction = post.normal.clone().multiplyScalar(side < 0 ? -1 : 1);
  const along = (d) => post.center.clone().addScaledVector(direction, d);
  return {
    before: along(-CONFIG.preRingDistance),
    after: along(CONFIG.preRingDistance),
    straightAhead: along(LOOK_AHEAD)
  };
}

// Giro de mirada entre (posA → targetA) y (posB → targetB) en yaw/pitch, por
// el lado más corto. Interpolar ángulos (y no el punto mirado) evita el
// latigazo que se producía cuando el punto pasaba cerca de la cámara.
function createTurn(posA, targetA, posB, targetB) {
  const angles = (pos, target) => {
    const dx = target.x - pos.x, dy = target.y - pos.y, dz = target.z - pos.z;
    return { yaw: Math.atan2(dx, dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)) };
  };
  const a = angles(posA, targetA);
  const b = angles(posB, targetB);
  const d = b.yaw - a.yaw;
  return { yaw: a.yaw, pitch: a.pitch, dYaw: Math.atan2(Math.sin(d), Math.cos(d)), dPitch: b.pitch - a.pitch };
}

// --- DRONE BALL: ruta con spline Catmull-Rom (mantiene tangente suave
//     para el trail ribbon). Es independiente del state machine del
//     jugador, ya que las bolas decorativas no necesitan la semántica
//     "approach / pass-through / flight" del gameplay. ---

// Detecta postes cercanos al segmento entre dos puntos
function findNearbyPostsOnPath(startPoint, endPoint, threshold = 3.0) {
  const nearbyPosts = [];
  for (const post of GameState.postsData) {
    const distance = pointToSegmentDistance(post.center, startPoint, endPoint);
    if (distance < threshold && distance > 0.1) {
      nearbyPosts.push({ post, distance, closestPoint: post.center.clone() });
    }
  }
  return nearbyPosts.sort((a, b) => a.distance - b.distance);
}

export function createSimpleSplinePath(startId, targetIds) {
  if (!GameState.postsData[startId]) return null;

  const points = [];
  const startPost = GameState.postsData[startId];

  const startPoint = startPost.center.clone();
  startPoint.y = CONFIG.height;
  points.push(startPoint);

  for (const id of targetIds) {
    const post = GameState.postsData[id];
    if (!post) continue;

    const lastPoint = points[points.length - 1];

    const approachMidPoint = new THREE.Vector3(
      (lastPoint.x + post.center.x) / 2,
      (lastPoint.y + post.center.y) / 2,
      (lastPoint.z + post.center.z) / 2
    );
    points.push(approachMidPoint);

    const nearbyPosts = findNearbyPostsOnPath(lastPoint, post.center, 4.0);
    for (const nearby of nearbyPosts) {
      if (nearby.post.id !== id && nearby.post.id !== startId) {
        const avoidancePoint = nearby.post.center.clone();
        avoidancePoint.y += Math.max(2, nearby.post.center.y + 2);
        points.push(avoidancePoint);
      }
    }

    const approachVector = new THREE.Vector3().subVectors(post.center, lastPoint);
    approachVector.y = 0;
    let direction = post.normal.clone();
    if (approachVector.normalize().dot(direction) < 0) direction.negate();

    const beforePoint = post.center.clone()
      .add(direction.clone().multiplyScalar(-CONFIG.preRingDistance));
    beforePoint.y = post.center.y;
    points.push(beforePoint);

    points.push(post.center.clone());

    const afterPoint = post.center.clone()
      .add(direction.clone().multiplyScalar(CONFIG.preRingDistance));
    afterPoint.y = post.center.y;
    points.push(afterPoint);

    const exitTransitionPoint = afterPoint.clone();
    exitTransitionPoint.y = CONFIG.height;
    points.push(exitTransitionPoint);
  }

  if (points.length < 2) return null;

  const curve = new THREE.CatmullRomCurve3(points);
  curve.curveType = 'chordal';
  curve.tension = CONFIG.splineTension;
  curve._cachedLength = curve.getLength();
  return curve;
}

// Helper visual: dibuja los segmentos como polilínea + esferas en los
// extremos. Se llama cuando CONFIG.showSpline está activo.
export function updateSplineHelper() {
  if (GameState.splineHelper) {
    GameState.scene.remove(GameState.splineHelper);
    GameState.splineHelper.geometry.dispose();
    GameState.splineHelper.material.dispose();
    GameState.splineHelper = null;
  }
  if (GameState.splinePoints) {
    GameState.splinePoints.forEach(sphere => {
      GameState.scene.remove(sphere);
      sphere.geometry.dispose();
      sphere.material.dispose();
    });
    GameState.splinePoints = [];
  }

  if (!CONFIG.showSpline) return;
  const segs = GameState.playerSegments;
  if (!segs || segs.length === 0) return;

  const points = [];
  segs.forEach((seg, i) => {
    if (i === 0) points.push(seg.start);
    points.push(seg.end);
  });
  const geometry = new THREE.BufferGeometry().setFromPoints(points);
  const material = new THREE.LineBasicMaterial({ color: 0xff0000, linewidth: 2 });
  GameState.splineHelper = new THREE.Line(geometry, material);
  GameState.scene.add(GameState.splineHelper);

  GameState.splinePoints = [];
  const sphereGeometry = new THREE.SphereGeometry(0.3, 16, 16);
  const sphereMaterial = new THREE.MeshBasicMaterial({ color: 0xffff00 });
  points.forEach(pt => {
    const sphere = new THREE.Mesh(sphereGeometry, sphereMaterial);
    sphere.position.copy(pt);
    GameState.scene.add(sphere);
    GameState.splinePoints.push(sphere);
  });
}
