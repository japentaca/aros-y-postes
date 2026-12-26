import { GameState } from './Globals.js';
import { CONFIG } from './Config.js';
import { applyRingMaterialEmissive } from './World.js';
import { applySky } from './Sky.js';
import { setSceneryNight } from './Scenery.js';

// Aspecto de los objetos del mundo según CONFIG.isNight. También lo llama
// generateWorld(), porque los objetos recién creados nacen sin tema.
export function applyWorldTheme() {
  const night = CONFIG.isNight;

  setSceneryNight(night);
  if (GameState.gridHelper) GameState.gridHelper.visible = night; // círculo arcano

  // Postes: marfil de día, violeta luminoso de noche
  GameState.postMat.color.setHex(night ? 0x2a1a4a : 0xf3e3f5);
  GameState.postMat.emissive.setHex(night ? 0x5a22d0 : 0x000000);
  GameState.postMat.emissiveIntensity = 0.8;

  // Aros: emissive global del material compartido (los colores por instancia se mantienen)
  applyRingMaterialEmissive(night);

  // Drones (b.mesh es un Group: recorrer sus Mesh hijos)
  GameState.ballsArray.forEach(b => {
    b.mesh.traverse(child => {
      const m = child.material;
      if (!m || !m.emissive) return;
      if (night) {
        m.emissive.copy(m.color);
        m.emissiveIntensity = 2.0;
      } else {
        m.emissive.setHex(0x000000);
      }
    });
  });

  if (GameState.fireflies) GameState.fireflies.setNightMode(night);
  if (GameState.fireSystem) GameState.fireSystem.setNightMode(night);
}

export function updateTheme(ambientLight, dirLight) {
  const night = CONFIG.isNight;

  applySky(night);

  ambientLight.color.setHex(night ? 0x8f7bff : 0xe6dcff);
  ambientLight.intensity = night ? 0.5 : 1.7;
  dirLight.color.setHex(0xffe6cc);
  dirLight.intensity = night ? 0 : 2.2;
  // Con intensidad 0 la sombra no aporta nada: apagar castShadow evita
  // renderizar el shadow map 2048² cada frame. En three r160 el cambio de
  // castShadow altera el hash de luces (numDirLightShadows) → los materiales
  // con lights:true recompilan solos su programa en el próximo render.
  dirLight.castShadow = !night;

  applyWorldTheme();
}
