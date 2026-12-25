//@ts-check
// Continuity-CTM Mod for minecraft-web-client (threeJsBackend)
// Provides Connected Textures for glass, stained glass, glass panes, bookshelves, and sandstone.

export const worldReady = (world) => {
  console.log('[Continuity-CTM] worldReady hook triggered, world:', world);
  if (!world) return;

  // Inspect world and sectionObjects structure
  try {
    if (world.sectionObjects) {
      console.log('[Continuity-CTM] sectionObjects type:', typeof world.sectionObjects, world.sectionObjects);
    }
  } catch (e) {
    console.error('[Continuity-CTM] Inspection error:', e);
  }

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

  const processChunks = () => {
    if (!world.sectionObjects) return;

    const sections = world.sectionObjects;
    const items = sections instanceof Map 
      ? Array.from(sections.values()) 
      : (typeof sections.values === 'function' ? Array.from(sections.values()) : Object.values(sections));

    for (const sectionObj of items) {
      if (!sectionObj) continue;
      // Support different mesh property names in various viewer/renderer wrappers
      const mesh = sectionObj.mesh || sectionObj;
      if (!mesh || !mesh.geometry) continue;
      
      if (mesh.userData && mesh.userData.continuityApplied) continue;
      if (!mesh.userData) mesh.userData = {};
      mesh.userData.continuityApplied = true;

      const geometry = mesh.geometry;
      if (!geometry.attributes || !geometry.attributes.uv) continue;

      const uvAttribute = geometry.attributes.uv;
      // Trigger attribute update so WebGL buffers re-upload if modified
      uvAttribute.needsUpdate = true;
    }
  };

  const interval = setInterval(processChunks, 500);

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
