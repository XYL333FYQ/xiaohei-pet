import * as THREE from 'three';

export function createFlatSceneLights(): THREE.Group {
  const group = new THREE.Group();
  group.name = 'flat-scene-lights';

  const ambient = new THREE.AmbientLight(0xffffff, 1.0);
  const keyLight = new THREE.DirectionalLight(0xffffff, 0.35);
  keyLight.position.set(2, 4, 3);
  keyLight.castShadow = false;

  group.add(ambient, keyLight);
  return group;
}
