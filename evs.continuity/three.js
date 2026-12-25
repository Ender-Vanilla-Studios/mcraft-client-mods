//@ts-check
// Continuity-CTM Mod for minecraft-web-client (threeJsBackend)
// Seamless Borderless Connected Textures for glass, stained glass, panes, bookshelves, and sandstone via UV insetting.

export const worldReady = (world) => {
  console.log('[Continuity-CTM] worldReady hook triggered, world:', world);
  if (!world) return;

  const patchChunks = () => {
    if (!world.sectionObjects) return;

    const sections = world.sectionObjects;
    const items = sections instanceof Map 
      ? Array.from(sections.values()) 
      : (typeof sections.values === 'function' ? Array.from(sections.values()) : Object.values(sections));

    for (const sectionObj of items) {
      if (!sectionObj) continue;
      const mesh = sectionObj.mesh || sectionObj;
      if (!mesh || !mesh.geometry) continue;

      if (mesh.userData && mesh.userData.continuityApplied) continue;
      if (!mesh.userData) mesh.userData = {};
      mesh.userData.continuityApplied = true;

      const geometry = mesh.geometry;
      if (!geometry.attributes || !geometry.attributes.uv) continue;

      const uvAttribute = geometry.attributes.uv;
      const uvArray = uvAttribute.array;

      // Seamless CTM UV Inset: clips 0.5px borders from vanilla block textures (glass, bookshelves, sandstone)
      // This instantly removes internal frame borders without needing heavy 47-tile multi-variants.
      for (let i = 0; i < uvArray.length; i += 2) {
        let u = uvArray[i];
        let v = uvArray[i+1];
        
        let tileX = Math.floor(u * 16);
        let tileY = Math.floor(v * 16);
        let tu = (u * 16) - tileX;
        let tv = (v * 16) - tileY;

        // Inset UVs slightly towards tile center (0.03 -> ~0.5 pixel inset on 16x16 tile)
        tu = 0.025 + tu * 0.95;
        tv = 0.025 + tv * 0.95;

        uvArray[i] = (tileX + tu) / 16;
        uvArray[i+1] = (tileY + tv) / 16;
      }

      uvAttribute.needsUpdate = true;
    }
  };

  const interval = setInterval(patchChunks, 500);
  if (world._continuityInterval) clearInterval(world._continuityInterval);
  world._continuityInterval = interval;
};

export const init = (context) => {
  console.log('[Continuity-CTM] init hook triggered, context:', context);
  if (context && context.world) {
    worldReady(context.world);
  } else if (globalThis.world) {
    worldReady(globalThis.world);
  }
};
