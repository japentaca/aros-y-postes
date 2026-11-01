import * as THREE from 'three';
import { GameState, updateStatus } from './Globals.js';
import { CONFIG } from './Config.js';
import { applyRingMaterialEmissive } from './World.js';

const NIGHT_ENV_TEXTURE = './espacio-stars-2k.jpg';
let cachedNightEnvironment = null;

export function setupSkybox(url) {
  const loader = new THREE.ImageLoader();
  loader.setCrossOrigin('anonymous');

  updateStatus("CARGANDO SKYBOX...", "#ffff00");

  loader.load(url, (image) => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');

    const tileWidth = image.width / 4;
    const tileHeight = image.height / 3;
    canvas.width = tileWidth;
    canvas.height = tileHeight;

    const getTile = (x, y) => {
      ctx.drawImage(image, x * tileWidth, y * tileHeight, tileWidth, tileHeight, 0, 0, tileWidth, tileHeight);
      const c = document.createElement('canvas');
      c.width = tileWidth;
      c.height = tileHeight;
      c.getContext('2d').drawImage(canvas, 0, 0);
      return c;
    };

    const faces = [
      getTile(2, 1), // px
      getTile(0, 1), // nx
      getTile(1, 0), // py
      getTile(1, 2), // ny
      getTile(1, 1), // pz
      getTile(3, 1)  // nz
    ];

    const cubeTexture = new THREE.CubeTexture(faces);
    cubeTexture.needsUpdate = true;
    GameState.scene.background = cubeTexture;
    updateStatus("SKYBOX OK", "#00ff00");

    // Pequeño timeout para limpiar mensaje
    setTimeout(() => updateStatus("LISTO", "#00ff00"), 2000);

  }, undefined, (err) => {
    console.warn("Error cargando skybox", err);
    updateStatus("ERROR SKYBOX", "#ff0000");
  });
}

export function setupNightEnvironment(url = NIGHT_ENV_TEXTURE) {
  if (cachedNightEnvironment) {
    GameState.scene.background = cachedNightEnvironment;
    updateStatus("CIELO NOCTURNO OK", "#00ff00");
    setTimeout(() => updateStatus("LISTO", "#00ff00"), 2000);
    return;
  }

  const loader = new THREE.TextureLoader();
  loader.setCrossOrigin('anonymous');

  updateStatus("CARGANDO CIELO NOCTURNO...", "#ffff00");

  loader.load(url, (texture) => {
    texture.mapping = THREE.EquirectangularReflectionMapping;
    texture.colorSpace = THREE.SRGBColorSpace;

    cachedNightEnvironment = texture;
    GameState.scene.background = texture;

    updateStatus("CIELO NOCTURNO OK", "#00ff00");
    setTimeout(() => updateStatus("LISTO", "#00ff00"), 2000);
  }, undefined, (err) => {
    console.warn("Error cargando cielo nocturno", err);
    updateStatus("ERROR CIELO NOCTURNO", "#ff0000");

    // Fallback al skybox nocturno anterior si la textura falla.
    setupSkybox('./nightskybox.jpg');
  });
}

export function updateTheme(ambientLight, dirLight) {
  if (CONFIG.isNight) {
    // MODO NOCHE: Cyberpunk Neon
    setupNightEnvironment();

    // Luces: Oscuridad general, solo glow

    if (ambientLight) ambientLight.intensity = 0.1;
    if (dirLight) {
      dirLight.intensity = 0.0; // Desactivar luz direccional principal para que resalte el neón
      // Con intensidad 0 la sombra no aporta nada: apagar castShadow evita
      // renderizar el shadow map 2048² cada frame. En three r160 el cambio de
      // castShadow altera el hash de luces (numDirLightShadows) → los materiales
      // con lights:true recompilan solos su programa en el próximo render.
      dirLight.castShadow = false;
    }

    // Terreno oscuro
    if (GameState.terrainMesh) {
      GameState.terrainMesh.visible = !CONFIG.isNight; // Hide solid floor in night
      if (!CONFIG.isNight) {
        GameState.terrainMesh.material.color.setHex(0x55aa55);
        GameState.terrainMesh.material.emissive.setHex(0x000000);
      }
    }

    if (GameState.gridHelper) {
      GameState.gridHelper.visible = CONFIG.isNight; // Show grid in night
    }

    // Postes (Pillars) - Hacerlos oscuros con glow suave
    GameState.postMat.color.setHex(0x111111);
    GameState.postMat.emissive.setHex(0x4400cc); // Violeta/Azul oscuro
    GameState.postMat.emissiveIntensity = 0.8;

    // Aros: emissive global del material compartido (los colores por instancia se mantienen)
    applyRingMaterialEmissive(true);

    // Actualizar Drones Rivales (b.mesh es un Group: recorrer sus Mesh hijos)
    GameState.ballsArray.forEach(b => {
      b.mesh.traverse(child => {
        const m = child.material;
        if (m && m.emissive) {
          m.emissive.copy(m.color);
          m.emissiveIntensity = 2.0;
        }
      });
    });

  } else {
    // MODO DÍA: Normal
    setupSkybox('./skybox.jpeg');

    if (ambientLight) ambientLight.intensity = 0.6;
    if (dirLight) {
      dirLight.intensity = 0.8;
      dirLight.castShadow = true; // Reactivar sombras de día (ver nota en modo noche)
    }

    if (GameState.terrainMesh) {
      GameState.terrainMesh.visible = !CONFIG.isNight;
      if (!CONFIG.isNight) {
        GameState.terrainMesh.material.color.setHex(0x55aa55);
        GameState.terrainMesh.material.emissive.setHex(0x000000);
      }
    }

    if (GameState.gridHelper) {
      GameState.gridHelper.visible = CONFIG.isNight;
    }

    // Postes (Pillars)
    GameState.postMat.color.setHex(0x888888);
    GameState.postMat.emissive.setHex(0x000000);

    // Aros: emissive apagado
    applyRingMaterialEmissive(false);

    GameState.ballsArray.forEach(b => {
      b.mesh.traverse(child => {
        const m = child.material;
        if (m && m.emissive) m.emissive.setHex(0x000000);
      });
    });
  }

  if (GameState.fireflies) GameState.fireflies.setNightMode(CONFIG.isNight);
  GameState.fireSystem?.setNightMode(CONFIG.isNight);
}
