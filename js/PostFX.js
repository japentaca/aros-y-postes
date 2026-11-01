import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { Pass } from 'three/addons/postprocessing/Pass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { CopyShader } from 'three/addons/shaders/CopyShader.js';
import { GameState, BLOOM_LAYER } from './Globals.js';

// =====================================================================
// PostFX: bloom nocturno SELECTIVO sobre un EffectComposer perezoso.
//
// Uso (Main.js → animate()):
//   if (CONFIG.isNight && CONFIG.bloom) renderWithBloom(dt);
//   else renderer.render(scene, camera);   // de día: costo cero, MSAA nativo
//
// El composer y sus render targets se crean la PRIMERA vez que se llama a
// renderWithBloom(). Si nunca se usa de noche, no se paga nada.
//
// Cadena (2 pases del composer):
//   RenderPass ─────────► escena completa → sceneRT (MSAA ×4, resolución completa)
//   SelectiveBloomPass ─► 1) fuente: SÓLO la capa BLOOM_LAYER (aros, halos,
//                            discos, fuego/chispas, faro, onda, estelas) sin
//                            fondo → sourceRT (MSAA ×4, media resolución)
//                         2) UnrealBloomPass sobre sourceRT; su copia a
//                            pantalla usa sceneRT y le suma el glow.
//
// --- Por qué selectivo (parpadeo estroboscópico) ---
// Con bloom sobre la escena entera, todo lo brillante y chiquito entraba al
// high-pass: estrellas del fondo, líneas de 1 px de la grilla, luciérnagas
// que titilan. A media resolución esos elementos sub-píxel aparecen y
// desaparecen entre frames y la cadena de mips amplifica cada cambio. Ahora
// esos objetos no están en la capa del bloom → nunca brillan. El pase de
// fuente dibuja sólo un puñado de draw calls (todo instanciado / un único
// Points), así que es barato. Limitación aceptada: objetos fuera de la capa
// (drones, postes) no ocluyen el glow de lo que tienen detrás.
//
// --- Decisión 1: los buffers guardan sRGB "codificado", igual que el canvas ---
// El render directo (NoToneMapping + outputColorSpace sRGB) codifica a sRGB
// en cada shader y el blending ocurre sobre valores YA codificados. Casi todo
// lo nocturno es aditivo y FireSystem ni siquiera incluye
// <colorspace_fragment>. El camino estándar (target lineal + OutputPass)
// mezcla en lineal y codifica al final: un aditivo tenue de 0.1 pasaría a
// verse como 0.35 → el neón se vería más gordo/lavado que sin bloom. Para
// que el resultado sea idéntico al render directo salvo el glow:
//   - los targets se marcan isXRRenderTarget = true con colorSpace sRGB: en
//     three r160 eso hace que los materiales codifiquen a sRGB (y apliquen
//     renderer.toneMapping) exactamente como al dibujar en el canvas. Bonus:
//     mismo programCacheKey que en el canvas → cero recompilaciones.
//   - HalfFloat (RGBA16F): con UnsignedByte el renderbuffer MSAA (RGBA8,
//     forzado por el flag XR) y la textura de resolución (SRGB8_ALPHA8) no
//     coincidirían → el blit del MSAA falla. Con HalfFloat ambos son RGBA16F.
//     Contra: no clampea a 1 y el fuego aditivo (×3, cientos de partículas)
//     acumula valores de 10+ que en el canvas se clampean a blanco. Si el
//     bloom los viera tal cual, el glow del aro activo parpadea frame a frame
//     según nacen/mueren partículas (medido en el navegador: 80 ↔ 240 de
//     luminancia en el centro del aro). Por eso el high-pass clampea su
//     entrada a 1.0 (BLOOM_INPUT_MAX): brilla "lo que se ve", estable.
//   - NO se usa OutputPass: volvería a codificar (doble sRGB). La salida a
//     pantalla la hace el UnrealBloomPass (renderToScreen) con una copia
//     cruda (SceneCopyMaterial) + la suma aditiva del glow.
//
// --- Decisión 2: MSAA ×4 en ambos targets (WebGL2) ---
// three resuelve el MSAA (blit) al terminar cada render en el target e
// invalida el renderbuffer multisample: cualquier dibujo POSTERIOR en ese
// target partiría de contenido inválido. Por eso cada target se dibuja una
// sola vez por frame y después sólo se LEE; el bloom es el último pase y
// escribe en pantalla. Ningún pase hace swap → del composer sólo se usa
// renderTarget2 (readBuffer); renderTarget1 nunca se bindea ni se aloca.
// El MSAA de la fuente además estabiliza los bordes de aros lejanos.
//
// --- Decisión 3: media resolución ---
// UnrealBloomPass.setSize(w, h) ya divide por 2 internamente: recibe el
// tamaño completo y su mip 0 (high-pass + primer blur) queda a la MITAD del
// canvas; los mips siguientes a 1/4, 1/8... La fuente se dibuja directamente
// a esa mitad (con MSAA ×4 ≈ supermuestreo 2×2), así el high-pass lee 1:1.
// FireSystem calcula gl_PointSize en píxeles: durante el pase de fuente su
// uPixelRatio se multiplica por 0.5 para que las partículas cubran lo mismo.
// =====================================================================

// --- Parámetros del bloom (espacio sRGB codificado, 0..1 = negro..blanco de pantalla) ---
// Luminancias de referencia (0.299 R + 0.587 G + 0.114 B) de la capa BLOOM:
//   discos ≈ 0.05–0.1, halo IDLE ≈ 0.18 → bajo el umbral (no brillan)
//   halo ACTIVE ≈ 0.27 (≈0.5 donde se superponen sus caras) → glow parcial
//   estelas (cabeza, opacity 0.8) ≈ 0.25–0.6 según tono → glow parcial
//   onda (borde) ≈ 0.8, crestas del faro ≈ 0.7 → glow
//   aros de noche (emissive blanco ×2) y fuego/chispas (×3) → glow pleno
//     (entrada clampeada a BLOOM_INPUT_MAX)
// Strength/radius bajados desde 0.8/0.4 tras medir en el navegador: a ~10 m
// del aro activo el glow del tubo + halo + fuego llenaba el interior del aro
// de blanco (+61 niveles de luminancia en el centro con 0.7/0.4). Con
// 0.5/0.2 el aro y el fuego se siguen leyendo y el glow queda pegado a los
// neones (radius bajo = más peso en los mips chicos, menos neblina amplia).
const BLOOM_STRENGTH = 0.5;
const BLOOM_RADIUS = 0.2;
const BLOOM_THRESHOLD = 0.3;
// Rodilla suave: aporte parcial entre 0.3 y 0.6 (sin "pop" al cruzar el
// umbral). El default de UnrealBloomPass es 0.01 (corte duro).
const BLOOM_SMOOTH_WIDTH = 0.3;
// Tope de la entrada del high-pass (ver Decisión 1: HDR del fuego → parpadeo)
const BLOOM_INPUT_MAX = 1.0;
const MSAA_SAMPLES = 4;
const BLOOM_LAYER_MASK = 1 << BLOOM_LAYER;

let composer = null;
let bloomPass = null;
const _size = new THREE.Vector2(); // scratch (init / resize)

// Target sRGB "codificado" (Decisión 1) con MSAA (Decisión 2)
function createEncodedTarget(width, height, samples, name) {
  const rt = new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType, samples });
  rt.texture.name = name;
  rt.texture.colorSpace = THREE.SRGBColorSpace;
  rt.isXRRenderTarget = true;
  return rt;
}

// Copia cruda de la ESCENA a pantalla. UnrealBloomPass, cuando es el último
// pase, copia su entrada con `this.basic` (`basic.map = readBuffer.texture`).
// Acá su entrada es la fuente selectiva, pero lo que hay que mostrar es la
// escena completa: este material ignora el `map` que le asignan (setter
// vacío; el getter devuelve null para que el renderer no defina USE_MAP) y
// copia tDiffuse = textura de la escena, sin conversión de color (un
// MeshBasicMaterial volvería a codificar a sRGB).
class SceneCopyMaterial extends THREE.ShaderMaterial {
  constructor() {
    super({
      name: 'PostFX.SceneCopy',
      uniforms: THREE.UniformsUtils.clone(CopyShader.uniforms),
      vertexShader: CopyShader.vertexShader,
      fragmentShader: CopyShader.fragmentShader,
      depthTest: false,
      depthWrite: false
    });
  }
  get map() { return null; }
  set map(_texture) { /* ignorado: ver comentario de la clase */ }
}

// Pase final: fuente selectiva (capa BLOOM_LAYER) + UnrealBloomPass.
// Debe ser el ÚLTIMO pase (el bloom dibuja en pantalla; ver Decisión 2).
class SelectiveBloomPass extends Pass {
  constructor(scene, camera, bloom, samples) {
    super();
    this.scene = scene;
    this.camera = camera;
    this.bloom = bloom;
    this.needsSwap = false;
    this.sourceTarget = createEncodedTarget(1, 1, samples, 'PostFX.bloomSource');
    this.copyMaterial = new SceneCopyMaterial();
    bloom.basic.dispose();
    bloom.basic = this.copyMaterial;
    this._clearColor = new THREE.Color();
  }

  setSize(width, height) {
    // width/height en px físicos (el composer ya aplicó pixelRatio)
    this.sourceTarget.setSize(Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2)));
    this.bloom.setSize(width, height);
  }

  render(renderer, writeBuffer, readBuffer, deltaTime, maskActive) {
    const scene = this.scene;
    const camera = this.camera;

    // 1) Fuente: sólo la capa del bloom, sin fondo, sobre negro
    const savedMask = camera.layers.mask;
    const savedBackground = scene.background;
    const savedAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this._clearColor);
    const fire = GameState.fireSystem;
    const firePR = fire ? fire.material.uniforms.uPixelRatio : null;
    const savedFirePR = firePR ? firePR.value : 0;

    camera.layers.mask = BLOOM_LAYER_MASK;
    scene.background = null;
    if (firePR) firePR.value = savedFirePR * 0.5; // target a media resolución (Decisión 3)
    renderer.setClearColor(0x000000, 1);
    renderer.setRenderTarget(this.sourceTarget);
    renderer.clear();
    renderer.render(scene, camera);

    camera.layers.mask = savedMask;
    scene.background = savedBackground;
    if (firePR) firePR.value = savedFirePR;
    renderer.setClearColor(this._clearColor, savedAlpha);

    // 2) Bloom sobre la fuente; la copia a pantalla usa la escena completa
    this.copyMaterial.uniforms.tDiffuse.value = readBuffer.texture;
    this.bloom.renderToScreen = this.renderToScreen;
    this.bloom.render(renderer, writeBuffer, this.sourceTarget, deltaTime, maskActive);
  }

  dispose() {
    this.sourceTarget.dispose();
    this.bloom.dispose();
  }
}

// Inserta un min() en la lectura del LuminosityHighPassShader (r160) antes de
// la primera compilación. Si el texto no coincide (otra versión de three) se
// avisa y se sigue sin clamp.
function clampHighPassInput(material, maxValue) {
  const src = 'vec4 texel = texture2D( tDiffuse, vUv );';
  if (!material.fragmentShader.includes(src)) {
    console.warn('PostFX: no se pudo clampear la entrada del bloom (shader distinto)');
    return;
  }
  material.fragmentShader = material.fragmentShader.replace(
    src, `vec4 texel = min( texture2D( tDiffuse, vUv ), vec4( ${maxValue.toFixed(2)} ) );`
  );
  material.needsUpdate = true;
}

function initComposer() {
  const renderer = GameState.renderer;
  renderer.getSize(_size);
  const pr = renderer.getPixelRatio();
  const samples = renderer.capabilities.isWebGL2 ? MSAA_SAMPLES : 0;

  const sceneTarget = createEncodedTarget(
    Math.round(_size.x * pr), Math.round(_size.y * pr), samples, 'PostFX.scene'
  );
  composer = new EffectComposer(renderer, sceneTarget);
  // renderTarget2 es un clone(): copia samples y colorSpace, pero no el flag.
  // Es el readBuffer, o sea el target donde realmente dibuja el RenderPass.
  composer.renderTarget2.isXRRenderTarget = true;
  // Con un target propio el composer toma su tamaño en px físicos como si
  // fueran CSS: reajustar con el tamaño CSS (aplica pixelRatio una sola vez).
  composer.setSize(_size.x, _size.y);

  composer.addPass(new RenderPass(GameState.scene, GameState.camera));

  bloomPass = new UnrealBloomPass(
    new THREE.Vector2(_size.x * pr * 0.5, _size.y * pr * 0.5),
    BLOOM_STRENGTH, BLOOM_RADIUS, BLOOM_THRESHOLD
  );
  bloomPass.highPassUniforms.smoothWidth.value = BLOOM_SMOOTH_WIDTH;
  clampHighPassInput(bloomPass.materialHighPassFilter, BLOOM_INPUT_MAX);

  // Último pase → renderToScreen (addPass llama setSize con el tamaño físico)
  composer.addPass(new SelectiveBloomPass(GameState.scene, GameState.camera, bloomPass, samples));
}

// Render del frame con bloom. Sin allocations: el composer se crea una vez.
export function renderWithBloom(deltaTime) {
  if (!composer) initComposer();
  composer.render(deltaTime);
}

// Llamar desde window.onresize DESPUÉS de renderer.setSize().
// Si el composer todavía no existe no hace nada (se crea con el tamaño actual).
export function resizePostFX(width, height) {
  if (!composer) return;
  composer.setSize(width, height); // → SelectiveBloomPass.setSize → fuente + bloom
  const pr = GameState.renderer.getPixelRatio();
  bloomPass.resolution.set(width * pr * 0.5, height * pr * 0.5); // informativo (ver Decisión 3)
}

// Para ajustar en vivo desde la consola:
//   (await import('./js/PostFX.js')).getBloomPass().strength = 0.7
export function getBloomPass() {
  return bloomPass;
}
