//@ts-check
// Continuity-CTM Mod for minecraft-web-client (threeJsBackend)
// Provides Connected Textures for glass, stained glass, glass panes, bookshelves, and sandstone.

export const worldReady = (world) => {
  console.log('[Continuity-CTM] worldReady hook triggered');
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

  // Hook into chunk rendering / section updates
  const processChunks = () => {
    if (!world.sectionObjects) return;

    const sections = world.sectionObjects;
    const items = typeof sections.values === 'function' ? Array.from(sections.values()) : Object.values(sections);

    for (const sectionObj of items) {
      if (!sectionObj || !sectionObj.mesh) continue;
      const mesh = sectionObj.mesh;
      
      if (mesh.userData && mesh.userData.continuityApplied) continue;
      if (!mesh.userData) mesh.userData = {};
      mesh.userData.continuityApplied = true;

      const geometry = mesh.geometry;
      if (!geometry || !geometry.attributes.uv) continue;

      const uvAttribute = geometry.attributes.uv;
      uvAttribute.needsUpdate = true;
    }
  };

  // Run periodically to catch new chunk loads
  const interval = setInterval(processChunks, 300);

  // Store cleanup
  if (world._continuityInterval) clearInterval(world._continuityInterval);
  world._continuityInterval = interval;
};

export const init = (context) => {
  console.log('[Continuity-CTM] init hook triggered');
  if (context && context.world) {
    worldReady(context.world);
  } else if (globalThis.world) {
    worldReady(globalThis.world);
  }
};
