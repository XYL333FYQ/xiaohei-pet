import * as THREE from 'three';

export function createFlatSceneLights(): THREE.Group {
  const group = new THREE.Group();
  group.name = 'flat-scene-lights';

  // three.js r155+ uses physically based light units, so the old 1.0 ambient +
  // 0.35 key left MToon in its shade colour (grey-blue skin and shirt). A strong
  // front-right key keeps the lit colours true, a low ambient keeps the toon
  // shading readable, and a soft cool fill lifts the shadow side.
  const ambient = new THREE.AmbientLight(0xffffff, 0.35);
  ambient.name = 'ambient';
  const keyLight = new THREE.DirectionalLight(0xfff6ec, 2.6);
  keyLight.name = 'key';
  keyLight.position.set(1.2, 2, 2.5);
  keyLight.castShadow = false;
  const fillLight = new THREE.DirectionalLight(0xdfe8ff, 0.35);
  fillLight.name = 'fill';
  fillLight.position.set(-1.5, 0.8, 2);

  group.add(ambient, keyLight, fillLight);
  return group;
}
