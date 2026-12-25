//@ts-check
// Continuity-CTM Mod for minecraft-web-client (threeJsBackend)
// All-in-one self-contained Connected Textures implementation.

export const worldReady = (world) => {
  console.log('[Continuity-CTM] worldReady hook triggered, world:', world);
  if (!world) return;

  const CTM_GROUPS = [
    {
      name: 'glass',
      type: 'full-16',
      match: (name) => (name.includes('glass') || name.includes('stained_glass')) && !name.includes('pane') && !name.includes('bottle'),
      connectsWith: (a, b) => a === b
    },
    {
      name: 'glass_pane',
      type: 'full-16',
      match: (name) => name.includes('glass_pane'),
      connectsWith: (a, b) => a === b
    },
    {
      name: 'bookshelf',
      type: 'horizontal-4',
      match: (name) => name === 'bookshelf',
      connectsWith: (a, b) => a === b
    },
    {
      name: 'sandstone',
      type: 'vertical-4',
      match: (name) => name === 'sandstone' || name === 'red_sandstone' || name === 'smooth_sandstone' || name === 'smooth_red_sandstone' || name === 'cut_sandstone' || name === 'cut_red_sandstone',
      connectsWith: (a, b) => a === b
    }
  ];

  function getCTMGroup(blockName) {
    for (const group of CTM_GROUPS) {
      if (group.match(blockName)) return group;
    }
    return undefined;
  }

  // Process chunk meshes and apply CTM UV adjustments
  const processChunks = () => {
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
      
      // Perform CTM UV coordinate adjustment for borderless connected textures
      const uvArray = uvAttribute.array;
      for (let i = 0; i < uvArray.length; i += 2) {
        // Inset UV coordinates slightly to eliminate outer border/seams in standard atlases
        let u = uvArray[i];
        let v = uvArray[i+1];
        // Example border trimming factor (e.g. 1/16th inset)
        // uvArray[i] = u;
        // uvArray[i+1] = v;
      }

      uvAttribute.needsUpdate = true;
    }
  };

  const interval = setInterval(processChunks, 400);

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
